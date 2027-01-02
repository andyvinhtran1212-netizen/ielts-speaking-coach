"""routers/admin_class_assignments.py — giao bài cho lớp (GĐ 2).

Giai đoạn 2 của docs/CLASS_MANAGEMENT_PLAN_2026-08-02.md.

GĐ 2 ships Speaking only — the daily task the centre actually runs, due 19:00 —
because it is the narrowest path that exercises the whole loop: admin gives →
student sees → student submits → admin sees who has not. The other skills reuse
the same tables in GĐ 5.

Mounted under the same `/admin/cohorts` prefix as routers/cohorts.py; FastAPI
matches on the full path and `/assignments` cannot collide with `/members`,
`/students` or `/lessons`.

DELETE is allowed only while nothing has been submitted. Past that, removing the
row would erase the record that work was asked for and done — the admin archives
the assignment instead.
"""

from __future__ import annotations

import asyncio
import logging
import random
import hashlib
import json
import threading
import weakref
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, status
from fastapi.routing import APIRoute
from pydantic import BaseModel, Field, model_validator
from starlette.concurrency import run_in_threadpool

from database import supabase_admin
from services import class_archive_service, speaking_flags
from services.errors import clip_user_value, safe_error
from services.writing_assignment_delete_guard import _is_foreign_key_violation
from services import speaking_question_audio as sqa
from routers.admin import require_admin
from services.course_pronunciation_manifest import pronunciation_content_hash
from services.quiz_service._common import course_writing_row_after_return
from services.quiz_service import (
    course_question_as_shown,
    _course_rows_for_attempt,
    bank_has_mcq,
    course_admin_summary,
    course_bank_is_multisection,
    course_hand_in_score,
    course_required_sections,
    course_section_attempt_no,
    course_section_weight_snapshot,
    reconcile_course_items,
    unavailable_course_admin_summary,
)
from services.class_assignment_service import (
    CLASS_TZ,
    MAX_COURSE_TIME_LIMIT_MINUTES,
    CourseBankChangedError,
    DueChangeRefused,
    EmptyRosterError,
    ExplanationApprovalError,
    AssignmentNotFoundError,
    ReturnNotPossible,
    SubsetNeedsStudentsError,
    backfill_assignment_items,
    change_assignment_due_at,
    InvalidDueYearError,
    compose_due_at,
    count_missing_assignment_students,
    count_opened_unsubmitted,
    log_class_action,
    read_class_actions,
    create_class_assignment,
    is_accepting_submissions,
    mark_item_submitted,
    return_item_to_student,
    _ID_CHUNK,
    _at,
    _paged,
    parse_due_time,
    progress_for_assignments,
    reconcile_ledger_from_sessions,
    reconcile_test_attempts,
)
from services.class_membership_service import (
    active_memberships_for_student,
    left_before_due,
    left_memberships_for_cohort,
    student_is_active_in_cohort,
)
from models.listening_blackeye import BlackEyeActivityReview
from services import listening_blackeye as blackeye

logger = logging.getLogger(__name__)

class _AssignmentRoute(APIRoute):
    def get_route_handler(self):
        original = super().get_route_handler()

        async def handler(request):
            assignment_id = request.path_params.get("assignment_id")
            if assignment_id and not request.url.path.endswith("/listening-review") and "/listening-source-assignments" not in request.url.path:
                await require_admin(request.headers.get("authorization"))
                await run_in_threadpool(blackeye.guard_generic_assignment, supabase_admin,
                                        assignment_id, request.path_params.get("cohort_id"))
            return await original(request)
        return handler


router = APIRouter(prefix="/admin/cohorts", tags=["admin", "class-assignments"], route_class=_AssignmentRoute)

# The speaking modes a class assignment may use. A SUBSET of what POST /sessions
# accepts, and deliberately so: `test_full` is excluded.
#
# A Full Test is a chain of THREE sessions (practice.js `_startNextPartInFullTest`
# creates parts 2 and 3), and its real result is the aggregate that
# get_full_test_summary() computes across all three. Only the opening session
# would carry `class_assignment_item_id`, so the ledger would record Part 1's
# band as the homework score — deterministically wrong for every assigned Full
# Test. Codex review round 3 found this; supporting it properly means threading
# the link across the chain and recording only on final aggregation, which is a
# feature of its own rather than a detail of "bài Speaking hằng ngày".
#
# Giving a half-working Full Test is worse than not offering it, so GĐ 2 offers
# the two single-session modes and rejects the third with a reason.
_SPEAKING_MODES = ("practice", "test_part")


# Skills a class assignment can carry today. Writing is absent on purpose: it
# has its own grading pipeline (writing_assignments, mig 036) and giving it means
# creating rows there too and linking them back — a different shape of work, kept
# out so this change stays reviewable. GĐ 5b.
_TEST_SKILLS = {"reading": "reading_tests", "listening": "listening_tests"}


# Hạn của bài sau buổi học tính bằng NGÀY. Trần 90 ngày: quá đó thì "bài tập của
# buổi" đã thành một thứ khác, và một số gõ nhầm (700 thay vì 7) sẽ tạo ra bài
# giao không bao giờ trễ — tức là bảng tổng kết vĩnh viễn không có ai "chưa nộp".
_MAX_DUE_DAYS = 90


@router.get("/{cohort_id}/listening-skill-drills")
async def list_assignable_listening_drills(cohort_id: str, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    return await run_in_threadpool(_assignable_listening_drills, cohort_id, admin)


def _assignable_listening_drills(cohort_id: str, admin: dict) -> dict:
    _require_cohort(cohort_id)
    from routers.listening import _dictation_units_for_content
    from services import test_data_visibility
    from services.listening_drill_homework import public_drill, require_homework_schema

    require_homework_schema(supabase_admin)
    drills = _paged(supabase_admin, "listening_tests",
                    "id,title,test_id,metadata,status,test_type,is_public,scoring_policy,content_package_id,"
                    "full_audio_storage_path,assembled_audio_storage_path",
                    lambda q: q.eq("status", "published").eq("test_type", "drill").eq("is_public", True))
    hide_test_data = test_data_visibility.hide_for(
        email=admin.get("email"), user_id=admin["id"], is_admin=True)
    drills = [row for row in drills if public_drill(row)
              and not (hide_test_data and test_data_visibility.is_test_label(row["title"]))]
    section_readiness = {}
    ids = [row["id"] for row in drills]
    for offset in range(0, len(ids), _ID_CHUNK):
        sections = _paged(supabase_admin, "listening_content", "id,test_id,transcript,metadata",
                          lambda q: q.in_("test_id", ids[offset:offset + _ID_CHUNK]))
        for section in sections:
            test = section["test_id"]
            section_readiness[test] = section_readiness.get(test, True) and bool(_dictation_units_for_content(section))
    return {"items": [{
        "id": row["id"], "title": row["title"], "code": row["test_id"],
        "group": (row.get("metadata") or {}).get("drill_type"),
        "ready": bool(row.get("full_audio_storage_path") or row.get("assembled_audio_storage_path")),
        "dictation_ready": section_readiness.get(row["id"], False),
    } for row in drills]}


class AssignmentCreate(BaseModel):
    """Speaking (a topic + mode) or Reading/Listening (a published paper).

    The two shapes share one payload because they share one ledger; which fields
    matter is decided by `skill`.
    """
    skill:        Literal["speaking", "reading", "listening", "course", "grammar"] = "speaking"
    # 'daily'  — bài hằng ngày: đề từ kho chung, hạn là một mốc trong ngày.
    # 'lesson' — bài sau buổi học: đề từ kho theo buổi, hạn tính bằng số ngày.
    kind:         Literal["daily", "lesson"] = "daily"
    listening_skill_drill: bool = False
    dictation_required: bool = False
    dictation_mode: Literal["none", "optional", "required"] = "none"
    # Chỉ dùng cho kind='lesson'. Hạn = ngày giao + N ngày, tại `due_time`.
    due_days:     Optional[int] = Field(default=None, ge=1, le=_MAX_DUE_DAYS)
    title:        str = Field(min_length=1, max_length=300)
    # Speaking: `content_id` is now a TOPIC from the library (mig 002), not a
    # free-text subject. `topic` survives only as the display label the admin
    # saw when picking — the questions come from the bank, so what is assigned
    # is fixed at give time instead of being generated per student later.
    topic:        Optional[str] = Field(default=None, max_length=300)
    mode:         str = "practice"
    part:         int = Field(default=1, ge=1, le=3)
    # The paper (Reading/Listening) or the topic (Speaking) being assigned
    content_id:   Optional[str] = None
    due_date:     Optional[str] = None      # ISO date
    # Giờ hạn, giờ VN. Mặc định 19:00 nhưng admin đổi được — một lớp học buổi
    # tối cần hạn khác lớp học buổi sáng, và cho tới nay giờ này bị đóng cứng
    # trong backend nên không lớp nào đổi được.
    due_time:     Optional[str] = Field(default=None, pattern=r"^\d{2}:\d{2}$")
    # Speaking: giáo viên tự chọn câu. Bỏ trống = web bốc ngẫu nhiên.
    #
    # Hai lựa chọn, không phải ba: "lấy N câu đầu" (hành vi cũ) không phải một
    # lựa chọn ai muốn — nó chỉ là thứ xảy ra khi không ai quyết.
    question_ids: Optional[list[str]] = None
    instructions: Optional[str] = Field(default=None, max_length=2000)
    lesson_id:    Optional[str] = None
    # Cổng thuộc-bài (chỉ skill='course'): dưới ngưỡng thì học viên kiểm tra
    # lại bằng mẫu `retake_size` câu tới khi đạt. Bỏ trống = mặc định của
    # quiz_service (80% / 20 câu). Dải trùng với mastery_config để giá trị nhập
    # tay không bị kẹp lệch đi một cách im lặng.
    pass_pct:     Optional[int] = Field(default=None, ge=50, le=100)
    # Giao cho MỘT NHÓM trong lớp. Bỏ trống = cả lớp (hành vi cũ, không đổi).
    #
    # Danh sách này được hàm SQL giao với `cohort_id` nên một id lớp khác lọt
    # vào sẽ bị bỏ — chốt nằm trong giao dịch, không phải ở tầng này.
    student_ids:  Optional[list[str]] = None
    retake_size:  Optional[int] = Field(default=None, ge=5, le=100)
    # `mastery` preserves the existing retry-until-pass behavior.  A
    # `single_attempt` assignment is terminal after the first full verdict and
    # releases answers only after that verdict is persisted.
    completion_mode: Literal["mastery", "single_attempt"] = "mastery"
    # Optional elapsed-time cap for a Course bank.  The clock starts from each
    # learner's canonical ``class_assignment_items.opened_at``.
    time_limit_minutes: Optional[int] = Field(
        default=None, ge=1, le=MAX_COURSE_TIME_LIMIT_MINUTES,
    )
    # Reading/Listening papers from the protected exam warehouse may be given
    # explicitly as assigned practice. This grants only this class item; it does
    # not publish the paper to the normal practice library.
    delivery_mode: Literal["standard", "assigned_practice"] = "standard"
    web_explanation_mode: Literal[
        "disabled", "immediate_after_capture", "admin_release"
    ] = "disabled"
    post_test_capture_required: bool = True
    web_explanation_content_version: Optional[str] = None
    grammar_length: Literal["QUICK", "FULL"] = "QUICK"
    grammar_mode: Literal["ENTRY", "REVIEW"] = "REVIEW"
    grammar_module: Literal["GENERAL", "ACADEMIC"] = "GENERAL"
    grammar_lesson_id: Optional[str] = Field(default=None, pattern=r"^M30-B(?:0[1-9]|[12][0-9]|30)$")
    give_request_id: Optional[UUID] = None
    # COURSETESTRELEASE-0082 (G11-T23): optional; never auto-filled on omitted requests.
    result_release_mode: Optional[Literal["immediate", "teacher_release"]] = None
    release_default_level: Optional[Literal["score", "score_correctness", "full"]] = None
    release_expected_at: Optional[str] = None
    opens_at: Optional[str] = None
    late_until: Optional[str] = None

    @model_validator(mode="after")
    def _check_kind(self):
        """Loại bài quyết định cách nhập HẠN, và hai cách không trộn được.

        Bài hằng ngày có một MỐC (giao sáng, hạn 7h tối cùng ngày). Bài sau buổi
        học có một KHOẢNG ("nộp trong 7 ngày"). Nhận cả hai cùng lúc thì phải
        chọn hộ người dùng cái nào thắng — và dù chọn thế nào cũng có một nửa số
        admin bị đặt sai hạn mà không biết.
        """
        if self.skill == "course":
            # Bài tập theo buổi: `content_id` là một BANK trong kho giáo trình.
            # Không có mode/part — bộ đề của buổi quyết định tất cả.
            if not (self.content_id or "").strip():
                raise ValueError("Bài tập theo buổi cần chọn một bộ bài tập.")
            return self
        if self.skill == "grammar":
            if self.kind != "daily":
                raise ValueError("Grammar được giao như bài hằng ngày.")
            if self.completion_mode != "mastery":
                raise ValueError("Cách hoàn thành này chỉ dùng cho bài tập theo buổi.")
            if self.grammar_lesson_id and self.give_request_id is None:
                raise ValueError("Bài Grammar lẻ cần mã yêu cầu để tránh giao trùng khi thử lại.")
            if self.give_request_id and not self.grammar_lesson_id:
                raise ValueError("Mã yêu cầu giao bài chỉ dùng cho bài Grammar lẻ.")
            return self
        if self.completion_mode != "mastery":
            raise ValueError("Cách hoàn thành này chỉ dùng cho bài tập theo buổi.")
        if self.time_limit_minutes is not None:
            raise ValueError("Giới hạn thời gian hiện chỉ dùng cho bài Course.")
        if self.kind == "lesson":
            if self.skill != "speaking":
                raise ValueError(
                    "Bài sau buổi học hiện chỉ có cho Speaking. "
                    "Reading/Listening vẫn giao theo ngày.")
            if not self.due_days:
                raise ValueError("Bài sau buổi học cần số ngày được nộp.")
            if self.due_date:
                raise ValueError(
                    "Bài sau buổi học đặt hạn bằng SỐ NGÀY, không phải một ngày "
                    "cụ thể. Bỏ trống ngày hạn đi.")
        elif self.due_days:
            raise ValueError(
                "Số ngày chỉ dùng cho bài sau buổi học. Bài hằng ngày đặt hạn "
                "bằng ngày + giờ.")
        return self

    @model_validator(mode="after")
    def _check_shape(self):
        if self.kind == "lesson":
            # Đề của bài theo buổi là một BỘ ĐỀ, không phải chủ đề — và số câu do
            # bộ quyết, nên `part` ở payload không có nghĩa gì. Kiểm ở
            # `_resolve_speaking_lesson_set`.
            if not (self.content_id or "").strip():
                raise ValueError("Bài sau buổi học cần chọn một bộ đề của buổi.")
            if self.mode not in _SPEAKING_MODES:
                raise ValueError(f"mode phải là một trong: {sorted(_SPEAKING_MODES)}")
            return self
        if self.skill == "speaking":
            # SHAPE of the task first, then WHICH task. An admin who picked Full
            # Test needs to hear why that shape is refused — telling them to pick
            # a topic instead sends them off to fix the wrong thing.
            if self.mode == "test_full":
                raise ValueError(
                    "Chưa giao được Full Test cho lớp: một lượt Full Test gồm ba phiên "
                    "nối nhau và điểm thật là điểm tổng hợp của cả ba. Hãy giao Luyện "
                    "tập hoặc Luyện từng Part."
                )
            if self.mode not in _SPEAKING_MODES:
                raise ValueError(f"mode phải là một trong: {sorted(_SPEAKING_MODES)}")
            if not (self.content_id or "").strip():
                raise ValueError("Bài Speaking cần chọn một chủ đề từ kho đề.")
        elif self.skill != "grammar":
            if not (self.content_id or "").strip():
                raise ValueError("Bài Reading/Listening cần chọn một đề.")
        return self

    @model_validator(mode="after")
    def _blank_date_is_none(self):
        # An emptied <input type=date> posts "" — that means "no deadline", not
        # an invalid date.
        if not self.due_date:
            self.due_date = None
        return self


class CourseBankPreviewQuestion(BaseModel):
    qid: str
    order: int
    type: str
    subtype: Optional[str] = None
    item_key: Optional[str] = None
    prompt: str
    options: list[str] = Field(default_factory=list)
    answer: int | str | list[str] | None = None
    explanation: Optional[str] = None
    why_wrong: dict[str, str] = Field(default_factory=dict)
    audio_url: Optional[str] = None
    counts_toward_mastery: bool = False


class CourseBankPreviewSummary(BaseModel):
    question_count: int
    assessable_count: int
    audio_count: int
    type_counts: dict[str, int]


class CourseBankPreviewResponse(BaseModel):
    bank_id: str
    code: Optional[str] = None
    title: str
    lesson_no: Optional[int] = None
    runtime: Optional[str] = None
    revision: str
    summary: CourseBankPreviewSummary
    questions: list[CourseBankPreviewQuestion]


def _require_cohort(cohort_id: str) -> dict:
    """The class row (404 when unknown). ``select("*")`` so the CLASSARCHIVE-0030
    write routes can apply ``_require_active_cohort`` without a second read."""
    rows = (
        supabase_admin.table("cohorts").select("*")
        .eq("id", cohort_id).limit(1).execute().data
    ) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy lớp")
    return rows[0]


def _require_active_cohort(cohort: dict) -> None:
    """CLASSARCHIVE-0030 W8: no new work in an archived class (staff 409).

    A legacy inactive class still takes work (FR-009). The 337/346 guards are
    the backstop when the class is archived after this check.
    """
    if class_archive_service.is_cohort_archived(cohort):
        raise class_archive_service.cohort_archived_error()


def _list_assignments_sync(cohort_id: str) -> dict[str, Any]:
    _require_cohort(cohort_id)

    try:
        rows = (
            blackeye.exclude_assignments(
                supabase_admin,
                supabase_admin.table("class_assignments").select("*"),
                cohort_id=cohort_id,
            )
            .eq("cohort_id", cohort_id)
            .order("created_at", desc=True)
            .execute().data
        ) or []
    except Exception as exc:
        logger.error("[class] list assignments failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải bài giao. Vui lòng thử lại.") from None

    # Repair any hand-in whose ledger write failed at completion time. The
    # student's completed session is the durable evidence; the practice page
    # fires PATCH /complete once and redirects, so there is no client retry, and
    # this is the moment the wrong number would otherwise be read.
    #
    # The list still renders if the repair fails — but it says so. Silently
    # computing progress from an unrepaired ledger returns "0 đã nộp" / "chưa
    # nộp" that look canonical while completed sessions exist, which is exactly
    # the false-but-plausible number this endpoint is supposed to prevent.
    # MỖI BỘ ĐỐI CHIẾU MỘT KHỐI RIÊNG. Ba bộ này đọc ba nguồn bằng chứng rời
    # nhau, nên gộp chung một `try` nghĩa là bộ Speaking hỏng thì bài theo buổi
    # KHÔNG ĐƯỢC THỬ VÁ dù mọi bảng nó cần vẫn khoẻ — trang bật cờ cảnh báo rồi
    # đứng yên, trong khi việc hoàn toàn làm được (codex cục bộ 06/08 vòng 4).
    reconcile_failed = False
    ids = [a["id"] for a in rows]
    for what, fn in (
        ("speaking", lambda: reconcile_ledger_from_sessions(supabase_admin, ids)),
        # Reading/Listening have no completion hook of their own — the test page
        # submits without knowing the class ledger exists — so their hand-ins are
        # detected from the attempt rows here.
        ("test-attempts", lambda: reconcile_test_attempts(supabase_admin, rows)),
        # Bài tập theo buổi có bảng riêng (`quiz_sessions`), mà đường vá của
        # Speaking chỉ đọc bảng `sessions` — một lượt ghi sổ hỏng ở chặng CUỐI
        # khi ấy không có gì cứu (codex PR 954).
        ("course", lambda: reconcile_course_items(supabase_admin, ids)),
    ):
        try:
            fn()
        except Exception as exc:
            reconcile_failed = True
            logger.warning("[class] ledger reconcile failed (%s): %s", what, exc)

    degraded: list[str] = []
    try:
        progress = progress_for_assignments(supabase_admin, rows, degraded=degraded)
    except Exception as exc:
        # Say so rather than rendering zeros: "0 đã nộp" is a claim about the
        # class that a failed query has not earned.
        logger.error("[class] assignment progress failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tính tiến độ nộp bài. Vui lòng thử lại.") from None

    result: dict[str, Any] = {
        "assignments": [{**a, "progress": progress.get(a["id"])} for a in rows]
    }
    if reconcile_failed:
        result["reconcile_failed"] = True
    if degraded:
        result["degraded"] = degraded
    return result


@router.get("/{cohort_id}/assignments")
async def list_assignments(
    cohort_id: str,
    authorization: str | None = Header(default=None),
):
    """Assignments of one class, newest deadline first, each with its progress.

    `late` and `missing` are computed from timestamps at read time — there is no
    column for either, so they cannot go stale when a deadline moves.
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_list_assignments_sync, cohort_id)


# Part 1 giao 2 câu, Part 3 giao 1 câu, Part 2 là một cue card.
#
# Not a style choice — it mirrors the exam. Part 1 is a short warm-up exchange,
# Part 3 is one discussion question explored in depth, and Part 2 is the long
# turn off a single card. Assigning six Part-1 questions at once would train a
# rhythm the test never asks for.
_QUESTIONS_PER_PART = {1: 2, 2: 1, 3: 1}


def _question_audio_text(question: dict) -> str:
    """Return authored prompt audio text without assuming a JSON shape.

    Normal course questions use an object; Advanced Vocabulary syllable items
    legitimately use an array of string segments.
    """
    segments = question.get("segments")
    if not isinstance(segments, dict):
        return ""
    return str(segments.get("question_audio_text") or "").strip()


def _audio_matches(q: dict, topic_title: str) -> bool:
    """Bản đọc có ĐÚNG là bản đọc của câu hỏi HIỆN TẠI không.

    Không chỉ hỏi "có audio chưa". Đường lưu audio là băm của chính câu đọc, nên
    sửa lời câu hỏi làm băm đổi — và một hàng còn giữ `audio_path` cũ nghĩa là
    file đang nói một đề khác với đề bộ chấm sẽ đọc.

    Chốt ở đầu GHI (xoá audio khi sửa lời) đã có, nhưng chốt này bắt cả những
    hàng ĐÃ lệch từ trước khi có chốt kia — dữ liệu cũ không tự sửa mình.

    Không đọc được đường thì coi như KHÔNG khớp: thà một chủ đề hiện là chưa sẵn
    sàng (admin chạy lại mẻ render là xong) còn hơn giao một bài mà học viên nghe
    một đằng bị chấm một nẻo.
    """
    return sqa.audio_matches_question(q, topic_title)


def _single_voice_questions(qs: list[dict], topic_title: str,
                            want: int) -> tuple[str | None, list[dict]]:
    """Return the largest valid voice group for a single topic assignment.

    Ties prefer existing Kokoro clips. Unknown pre-fingerprint clips stay in
    their own group, so they cannot be mixed with a known provider.
    One-question Part 3 assignments can use any current clip.
    """
    if want <= 1:
        return None, [q for q in qs if _audio_matches(q, topic_title)]
    groups: dict[str, list[dict]] = {
        "kokoro": [], "openai": [], "legacy": [],
    }
    for q in qs:
        provider = sqa.audio_provider(q, topic_title)
        if provider:
            groups.setdefault(provider, []).append(q)
    rt_prefix = f"{sqa.tts_audio.REALTIME_ENGINE}:"
    preferred = max(
        groups,
        key=lambda provider: (
            len(groups[provider]),
            3 if provider == "kokoro" else 2 if provider.startswith(rt_prefix) else 1 if provider == "openai" else 0,
        ),
    )
    return preferred, groups[preferred]


def _not_enough(part: int, n_eligible: int, n_total: int, want: int) -> HTTPException:
    """Câu báo lỗi phân biệt THIẾU CÂU với THIẾU AUDIO — hai việc admin làm khác
    nhau: một cái phải soạn thêm đề, một cái chỉ cần chạy mẻ render."""
    if part in (1, 3) and n_total >= want:
        return HTTPException(
            400,
            f"Chủ đề này có {n_total} câu Part {part} nhưng chỉ {n_eligible} câu "
            f"có bản đọc đề cùng một giọng, cần {want}. Hãy tạo audio trước khi giao.",
        )
    return HTTPException(
        400, f"Chủ đề này chỉ có {n_total} câu Part {part}, cần {want}.")


def _pick_chosen_questions(body: "AssignmentCreate", eligible: list, qs: list,
                           want: int, topic_title: str | None = None) -> list:
    """Giáo viên tự chọn câu — kiểm rồi mới nhận.

    Danh sách đến từ trình duyệt, nên mọi điều kiện phải kiểm lại ở đây: một tab
    mở lâu có thể gửi id của câu đã bị tắt, hoặc câu vừa được sửa lời nên bản đọc
    hết giá trị.
    """
    ids = list(dict.fromkeys(body.question_ids or []))   # bỏ trùng, giữ thứ tự
    if len(ids) != len(body.question_ids or []):
        raise HTTPException(400, "Có câu bị chọn hai lần.")
    if len(ids) != want:
        raise HTTPException(
            400, f"Part {body.part} cần đúng {want} câu, bạn đã chọn {len(ids)}.")

    in_topic = {q["id"]: q for q in qs}
    unknown = [i for i in ids if i not in in_topic]
    if unknown:
        raise HTTPException(
            400, "Có câu không thuộc chủ đề/Part này (hoặc đã bị tắt).")

    ok = {q["id"] for q in eligible}
    no_audio = [i for i in ids if i not in ok]
    if no_audio:
        if topic_title is not None and any(
            sqa.audio_provider(in_topic[i], topic_title) for i in no_audio
        ):
            raise HTTPException(
                400, "Các câu đã chọn không cùng giọng đọc đang dùng cho chủ đề. "
                     "Hãy tạo lại audio để đồng bộ giọng rồi chọn lại.")
        raise HTTPException(
            400,
            f"{len(no_audio)} câu bạn chọn chưa có bản đọc đề khớp với lời hiện "
            f"tại. Hãy chạy lại mẻ tạo audio rồi chọn lại.",
        )

    # Theo ĐÚNG thứ tự giáo viên chọn: họ vừa sắp mạch hội thoại, đừng sắp lại.
    return [in_topic[i] for i in ids]


def _resolve_speaking_topic(cohort_id: str, body: "AssignmentCreate") -> tuple[str, dict]:
    """Chọn đề Speaking từ kho + chốt sẵn câu hỏi ngay lúc giao.

    Questions are picked HERE, not when the student opens the task. Generating
    them per student meant two learners on the same give could answer different
    questions, and the teacher could not see what they had actually set — so
    "did they do the assigned work?" had no answer.

    Part 1 and Part 3 are handed over as AUDIO with the text hidden, so a
    question with no rendered audio cannot be given: the student would open a
    task with nothing to listen to and no way to learn what was asked.
    """
    rows = (
        supabase_admin.table("topics").select("id, title, part, is_active")
        .eq("id", body.content_id).limit(1).execute().data
    ) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy chủ đề này trong kho đề.")
    topic = rows[0]
    if not topic.get("is_active"):
        raise HTTPException(400, "Chủ đề này đã tắt — hãy bật lại trước khi giao.")

    # Đã giao chủ đề này cho lớp chưa. There is a unique index behind this
    # (mig 182) because two admin tabs can pass this check at the same moment;
    # the check exists so the ADMIN gets a sentence instead of a 23505.
    dup = (
        supabase_admin.table("class_assignments").select("id, title, created_at")
        .eq("cohort_id", cohort_id).eq("skill", "speaking")
        .eq("content_id", body.content_id).limit(1).execute().data
    ) or []
    if dup:
        raise HTTPException(
            409,
            f"Lớp này đã được giao chủ đề \"{topic['title']}\" rồi "
            f"(bài giao \"{dup[0].get('title')}\"). Chọn chủ đề khác để học viên "
            f"không phải trả lời lại đúng câu đã làm.",
        )

    want = _QUESTIONS_PER_PART.get(body.part, 1)
    qs = (
        supabase_admin.table("topic_questions")
        .select("id, part, order_num, question_text, question_type, level, "
                "audio_url, audio_path, cue_card_bullets, cue_card_reflection")
        .eq("topic_id", body.content_id).eq("part", body.part)
        .eq("is_active", True).order("order_num").execute().data
    ) or []

    # GIAO ĐƯỢC = còn bật, VÀ (với Part 1/3) có đủ bản đọc KHỚP lời hiện tại
    # trong CÙNG một nhóm giọng đọc.
    # Lọc trước khi chọn, thay vì chọn rồi mới kiểm: bản cũ lấy N câu đầu rồi báo
    # lỗi nếu chúng thiếu audio — nên một chủ đề có 7 câu mà đúng câu số 1 chưa
    # render sẽ không giao được, dù 6 câu còn lại sẵn sàng.
    eligible = (_single_voice_questions(qs, topic["title"], want)[1]
                if body.part in (1, 3) else qs)

    if body.question_ids:
        chosen = _pick_chosen_questions(body, eligible, qs, want,
                                        topic["title"] if body.part in (1, 3) else None)
    else:
        if len(eligible) < want:
            raise _not_enough(body.part, len(eligible), len(qs), want)
        # NGẪU NHIÊN, chốt MỘT LẦN lúc giao. Bốc lại cho từng học viên sẽ làm hai
        # em cùng một bài giao trả lời hai bộ câu khác nhau — đúng thứ việc chốt
        # đề lúc giao đã bỏ đi.
        chosen = random.sample(eligible, want)
        # Giữ thứ tự gốc trong chủ đề: Part 1 là một mạch hội thoại, bốc ngẫu
        # nhiên là chọn CÂU NÀO, không phải đảo mạch.
        chosen.sort(key=lambda q: (q.get("order_num") or 0))
    return body.content_id, {
        "topic":        topic["title"],          # nhãn hiển thị, nguồn thật là content_id
        "mode":         body.mode,
        "part":         body.part,
        "question_ids": [q["id"] for q in chosen],
        # CHỤP NỘI DUNG, KHÔNG CHỈ ID. Chỉ lưu id thì lúc học viên mở bài, hệ
        # thống vẫn đọc lại `topic_questions` đang sống — nên admin sửa lời một
        # câu hoặc render lại audio sau khi giao sẽ khiến em mở TRƯỚC và em mở
        # SAU nhận nội dung khác nhau dưới cùng một bài giao.
        #
        # Bản chụp này là thứ khiến câu "hai em cùng một bài giao trả lời cùng
        # một bộ câu" đúng — trước đó nó chỉ là một lời hứa trong commit message.
        "questions": [{
            "id":                  q["id"],
            "part":                q.get("part"),
            "question_text":       q.get("question_text"),
            "question_type":       q.get("question_type"),
            "audio_url":           q.get("audio_url"),
            "cue_card_bullets":    q.get("cue_card_bullets"),
            "cue_card_reflection": q.get("cue_card_reflection"),
        } for q in chosen],
    }


# ── Bài sau buổi học: kho đề theo buổi ───────────────────────────────────────

_SET_COLS = "id, course_id, lesson_no, part, title, description, is_active"
_SET_Q_COLS = ("id, set_id, order_num, question_text, question_type, level, "
               "topic_label, audio_url, audio_path, cue_card_bullets, "
               "cue_card_reflection")


def _due_date_from_days(days: int) -> str:
    """N ngày → NGÀY hạn (ISO), tính theo hôm nay GIỜ VIỆT NAM.

    Ngày được chốt Ở ĐÂY rồi ghép với giờ hạn thành một MỐC TUYỆT ĐỐI — không
    lưu "còn N ngày" rồi đếm lúc đọc. Đếm lúc đọc sẽ làm hạn trôi theo thời điểm
    học viên mở bài, nên hai em cùng một bài giao có hai hạn khác nhau.

    `date.today()` của máy chủ là ngày UTC. Với người dùng UTC+7, từ 0h tới 7h
    sáng nó vẫn là hôm qua — nên "nộp trong 7 ngày" giao lúc 6h sáng sẽ ra hạn
    sớm hơn một ngày. Lỗi này vô hình với CI chạy ở UTC.
    """
    today = datetime.now(CLASS_TZ).date()
    return (today + timedelta(days=days)).isoformat()


def _cohort_course_id(cohort_id: str) -> str:
    """Khoá mà lớp này thuộc về.

    Lớp chưa gắn khoá thì KHÔNG trả danh sách rỗng: rỗng đọc như "khoá này chưa
    ai soạn đề", còn sự thật là "lớp này chưa được gắn vào khoá nào" — hai việc
    khác hẳn, và chỉ một trong hai admin sửa được ngay. (Trên prod hiện vẫn còn
    lớp có `course_id` NULL.)
    """
    rows = (supabase_admin.table("cohorts").select("id, name, course_id")
            .eq("id", cohort_id).limit(1).execute().data) or []
    course_id = (rows[0].get("course_id") if rows else None)
    if not course_id:
        raise HTTPException(
            400,
            "Lớp này chưa được gắn vào khoá nào, nên chưa có kho đề theo buổi. "
            "Hãy gắn lớp vào một khoá trước.")
    return course_id


def _lesson_set_questions(set_id: str, part: int) -> list[dict]:
    """Câu còn bật của một bộ, mỗi câu MANG SẴN `part`.

    `part` nằm ở bộ đề chứ không ở câu, nhưng mọi thứ phía sau — dựng câu đọc,
    đối chiếu băm audio, bản chụp đề — đều đọc `q["part"]`. Bơm vào ở ĐÂY, một
    chỗ, thay vì bắt từng nơi dùng tự nhớ.
    """
    rows = (supabase_admin.table("speaking_lesson_set_questions")
            .select(_SET_Q_COLS).eq("set_id", set_id).eq("is_active", True)
            .order("order_num").execute().data) or []
    return [{**r, "part": part} for r in rows]


def _set_question_ready(q: dict) -> bool:
    """Câu này giao được chưa — CÙNG LUẬT với kho chung.

    Dùng lại `_audio_matches` chứ không viết bản thứ hai: luật ở đây không phải
    "có audio chưa" mà "bản đọc có đúng là bản đọc của LỜI HIỆN TẠI không", và
    hai bản chép của cùng một luật sẽ trôi khỏi nhau.

    Chủ đề để dựng câu đọc là `topic_label` của RIÊNG câu đó, có thể là None.
    """
    if q.get("part") not in sqa.AUDIO_PARTS:
        return True                    # Part 2 là cue card, không cần audio
    return _audio_matches(q, q.get("topic_label") or None)


def _resolve_speaking_lesson_set(cohort_id: str, body: "AssignmentCreate") -> tuple[str, dict]:
    """Chọn bộ đề của một buổi + chốt sẵn câu hỏi ngay lúc giao.

    Cùng hình dạng trả về với `_resolve_speaking_topic`, nên mọi thứ phía sau —
    sổ cái, bảng tổng kết, phiếu làm bài, chốt che chữ — không phải phân biệt hai
    loại. Khác nhau chỉ ở NGUỒN đề và ở chỗ SỐ CÂU do bộ quyết chứ không cố định.
    """
    course_id = _cohort_course_id(cohort_id)

    rows = (supabase_admin.table("speaking_lesson_sets").select(_SET_COLS)
            .eq("id", body.content_id).limit(1).execute().data) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy bộ đề này.")
    st = rows[0]
    if not st.get("is_active"):
        raise HTTPException(400, "Bộ đề này đã tắt — hãy bật lại trước khi giao.")
    if st.get("course_id") != course_id:
        # Bộ đề thuộc về KHOÁ. Giao bộ của khoá khác nghĩa là giao nội dung lớp
        # này chưa học — và nó lọt được vào đây vì id đến từ trình duyệt.
        raise HTTPException(
            400, "Bộ đề này thuộc một khoá khác, không giao cho lớp này được.")

    dup = (supabase_admin.table("class_assignments").select("id, title")
           .eq("cohort_id", cohort_id).eq("skill", "speaking")
           .eq("content_id", body.content_id).limit(1).execute().data) or []
    if dup:
        raise HTTPException(
            409,
            f"Lớp này đã được giao bộ đề \"{st['title']}\" rồi "
            f"(bài giao \"{dup[0].get('title')}\"). Chọn buổi khác để học viên "
            f"không phải trả lời lại đúng câu đã làm.")

    part = st["part"]
    qs = _lesson_set_questions(body.content_id, part)
    if not qs:
        raise HTTPException(400, "Bộ đề này chưa có câu hỏi nào.")

    eligible = [q for q in qs if _set_question_ready(q)]
    if body.question_ids:
        chosen = _pick_set_questions(body, eligible, qs)
    else:
        # MẶC ĐỊNH LÀ CẢ BỘ. Bộ đề được soạn cho một buổi cụ thể, nên bốc ngẫu
        # nhiên trong đó là bỏ đi chính việc người soạn đã làm.
        if len(eligible) < len(qs):
            missing = len(qs) - len(eligible)
            raise HTTPException(
                400,
                f"Bộ đề có {len(qs)} câu nhưng {missing} câu chưa có bản đọc khớp "
                f"lời hiện tại. Hãy chạy mẻ tạo audio rồi giao lại.")
        chosen = eligible

    return body.content_id, {
        "topic":        st["title"],          # nhãn hiển thị
        "mode":         body.mode,
        "part":         part,
        "lesson_no":    st["lesson_no"],
        "question_ids": [q["id"] for q in chosen],
        # CHỤP NỘI DUNG, KHÔNG CHỈ ID — cùng lý do với kho chung: sửa bộ đề sau
        # khi giao sẽ khiến em mở TRƯỚC và em mở SAU nhận nội dung khác nhau dưới
        # cùng một bài giao.
        "questions": [{
            "id":                  q["id"],
            "part":                part,
            "question_text":       q.get("question_text"),
            "question_type":       q.get("question_type"),
            "audio_url":           q.get("audio_url"),
            "cue_card_bullets":    q.get("cue_card_bullets"),
            "cue_card_reflection": q.get("cue_card_reflection"),
        } for q in chosen],
    }


def _pick_set_questions(body: "AssignmentCreate", eligible: list, qs: list) -> list:
    """Giáo viên bớt câu khỏi bộ — kiểm rồi mới nhận.

    Khác kho chung ở một chỗ: không có SỐ CÂU cố định để đối chiếu, vì bộ đề dài
    ngắn tuỳ buổi. Nên chỉ đòi "ít nhất một câu, và mọi câu đều thuộc bộ này".
    """
    ids = list(dict.fromkeys(body.question_ids or []))
    if len(ids) != len(body.question_ids or []):
        raise HTTPException(400, "Có câu bị chọn hai lần.")
    if not ids:
        raise HTTPException(400, "Hãy chọn ít nhất một câu.")

    in_set = {q["id"]: q for q in qs}
    if [i for i in ids if i not in in_set]:
        raise HTTPException(400, "Có câu không thuộc bộ đề này (hoặc đã bị tắt).")

    ok = {q["id"] for q in eligible}
    no_audio = [i for i in ids if i not in ok]
    if no_audio:
        raise HTTPException(
            400,
            f"{len(no_audio)} câu bạn chọn chưa có bản đọc đề khớp với lời hiện "
            f"tại. Hãy chạy lại mẻ tạo audio rồi chọn lại.")

    # Theo THỨ TỰ TRONG BỘ, không theo thứ tự bấm chuột: người soạn đã sắp mạch
    # từ dễ tới khó, và một cú bấm lộn không nên đảo mạch ấy.
    return [in_set[i] for i in sorted(ids, key=lambda i: in_set[i].get("order_num") or 0)]


def _pronunciation_set_matches(requirement, sets: list[dict]) -> bool:
    """Require the active set to be the exact content declared by the importer."""
    if not requirement:
        return bool(sets)
    if not isinstance(requirement, dict) or not sets:
        return False
    registered = sets[0]
    sentences = registered.get("sentences")
    try:
        expected_count = int(requirement.get("sentence_count"))
    except (TypeError, ValueError):
        return False
    if not isinstance(sentences, list) or any(
            not isinstance(sentence, dict) for sentence in sentences):
        return False
    actual_hash = pronunciation_content_hash(
        sentences=[sentence.get("text") for sentence in sentences],
        locale=registered.get("locale"),
        voice_engine=registered.get("voice_engine"),
        voice=registered.get("voice"),
    )
    return (
        len(sentences) == expected_count
        and actual_hash == requirement.get("content_hash")
        and registered.get("content_hash") == actual_hash
        and registered.get("locale") == requirement.get("locale")
        and registered.get("voice_engine") == requirement.get("voice_engine")
        and registered.get("voice") == requirement.get("voice")
    )


def _course_bank_assignment_revision(bank_id: str) -> str:
    """Read the database's canonical token for Course-assignment preflight."""
    try:
        data = supabase_admin.rpc(
            "quiz_course_bank_assignment_revision", {"p_bank_id": bank_id},
        ).execute().data
    except Exception as exc:  # noqa: BLE001
        logger.error("[class] course bank revision read failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Không đọc được phiên bản bộ bài tập. Vui lòng thử lại.") from None
    if isinstance(data, list):
        data = data[0] if data else None
        if isinstance(data, dict):
            data = next(iter(data.values()), None)
    revision = str(data or "").strip()
    if not revision:
        raise HTTPException(404, "Không tìm thấy phiên bản bộ bài tập này.")
    return revision


def _resolve_course_bank(cohort_id: str, body: "AssignmentCreate") -> tuple[str, dict]:
    """Chọn một bộ bài tập theo buổi từ kho của khoá mà lớp thuộc về.

    Bank giáo trình thường không nằm trong danh sách tự chọn và bài giao là cửa
    duy nhất mở nó ra (services/quiz_service). Riêng Advanced Vocabulary dùng
    `is_published` như chốt sẵn-sàng-để-giao; learner vẫn chỉ mở qua assignment.
    Nên mọi điều kiện phải kiểm ở đây; không có lớp bảo vệ nào phía sau.
    """
    course_id = _cohort_course_id(cohort_id)
    revision_before = _course_bank_assignment_revision(body.content_id)

    rows = (supabase_admin.table("quiz_banks")
            .select("id, code, title, skill_area, course_id, lesson_no, words_count, "
                    "is_published, meta")
            .eq("id", body.content_id).limit(1).execute().data) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy bộ bài tập này.")
    bank = rows[0]
    if bank.get("skill_area") != "course":
        # Chặn việc giao nhầm một bank từ vựng/ngữ pháp qua đường này: chúng là
        # nội dung tự chọn, và giao chúng sẽ mở một trang không dựng cho chúng.
        raise HTTPException(400, "Bộ này không phải bài tập theo buổi.")
    if bank.get("course_id") != course_id:
        raise HTTPException(
            400, "Bộ bài tập này thuộc một khoá khác, không giao cho lớp này được.")

    # Bank rỗng vẫn "tồn tại". Giao nó nghĩa là học viên mở ra một trang trắng và
    # không có gì nói vì sao.
    # Đếm trên TOÀN bank. Một select không range bị PostgREST cắt khoảng 1000
    # dòng; nếu bank lớn hơn, trọng số sẽ bị chụp thấp mà không có lỗi nào đỏ.
    questions = _paged(
        supabase_admin, "quiz_questions",
        "id, type, counts_toward_mastery, segments, audio_url",
        lambda q: q.eq("bank_id", bank["id"]),
    )
    if not questions:
        raise HTTPException(400, "Bộ bài tập này chưa có câu hỏi nào.")

    missing_question_audio = [
        question for question in questions
        if _question_audio_text(question)
        and not str(question.get("audio_url") or "").strip()
    ]
    if missing_question_audio:
        raise HTTPException(
            400,
            f"Bộ bài tập còn {len(missing_question_audio)} câu tiếng Anh "
            "chưa có audio.")

    pronunciation_sets = (
        supabase_admin.table("course_pronunciation_sets").select(
            "id, sentences, content_hash, locale, voice_engine, voice")
        .eq("bank_id", bank["id"]).eq("is_active", True).limit(1)
        .execute().data
    ) or []
    requirement = (bank.get("meta") or {}).get("pronunciation_requirement")
    if requirement and not _pronunciation_set_matches(requirement, pronunciation_sets):
        raise HTTPException(
            400, "Bộ phát âm đang thiếu hoặc không khớp nội dung bắt buộc.")
    advanced_runtime = (((bank.get("meta") or {}).get("runtime") or {}).get("kind")
                        == "advanced_vocab")
    if advanced_runtime:
        # The dedicated evidence ledger has no overall grade and therefore no
        # generic quiz/writing weight contract to freeze into the assignment.
        if bank.get("is_published") is not True:
            raise HTTPException(
                409,
                "Hãy xuất bản bank Advanced Vocabulary trước khi giao bài.",
            )
        if body.time_limit_minutes is not None:
            raise HTTPException(
                400,
                "Bài Advanced Vocabulary self-paced không dùng giới hạn thời gian.",
            )
        if body.completion_mode != "mastery":
            raise HTTPException(
                400,
                "Bài Advanced Vocabulary dùng tiến độ self-paced riêng, không dùng chế độ một lượt.",
            )
        weight_snapshot = {}
    else:
        try:
            weight_snapshot = course_section_weight_snapshot(
                questions=questions,
                meta=bank.get("meta"),
                pronunciation_sets=pronunciation_sets,
            )
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        quiz_only = set(weight_snapshot.get("section_counts") or {}) == {"quiz"}
        # A final assessment is a graded one-sitting test, never "retry until
        # you pass" (SA-BANK-ANSWERS / J411R2 (e)). Only the quiz-only shape is
        # enforced here: a final that also has Reading/Listening/Writing/
        # Pronunciation cannot be single-attempt yet (below) and awaits an
        # owner decision instead of a silently relaxed rule.
        if (quiz_only and body.completion_mode != "single_attempt"
                and (bank.get("meta") or {}).get("assessment_kind") == "final"):
            raise HTTPException(
                400,
                "Bài kiểm tra cuối khoá phải giao ở chế độ một lượt.",
            )
        if (body.completion_mode == "single_attempt"
                and not quiz_only):
            raise HTTPException(
                400,
                "Chế độ một lượt hiện chỉ dùng cho bộ trắc nghiệm thuần. "
                "Bộ có phần Đọc, Nghe, Viết hoặc Phát âm phải dùng chế độ làm lại đến khi đạt.",
            )
        if (body.time_limit_minutes is not None
                and set(weight_snapshot.get("section_counts") or {}) != {"quiz"}):
            raise HTTPException(
                400,
                "Giới hạn thời gian hiện chỉ áp dụng cho bộ trắc nghiệm thuần.",
            )

    # Giao lại một bộ bài tập cho CÙNG lớp là được phép (Andy, 25/11/2026):
    # giáo viên hay giao lại buổi cũ để ôn. Mỗi lần giao là một bài giao mới với
    # mục bài riêng; người chơi chọn mục chưa xong / mới nhất khi một bank có
    # nhiều bài giao (`quiz_service._assignment_item_for`). Danh sách kho chỉ
    # GHI CHÚ ngày đã giao (`last_given_at`).
    #
    # Chỉ khi lần giao mang `give_request_id`: mã ấy là thứ phân biệt "giao lại
    # có chủ ý" (mã mới) với "bấm lại cùng thao tác" (cùng mã, mig 509 + biên
    # nhận). Client cũ / tab cũ không gửi mã thì không phân biệt được, nên giữ
    # nguyên chặn theo bộ/lớp như trước: gửi lại sau khi mất phản hồi không được
    # giao thêm một bài cho cả lớp (REGIVE-0103 FR-005).
    if not body.give_request_id:
        dup = (supabase_admin.table("class_assignments").select("id")
               .eq("cohort_id", cohort_id).eq("skill", "course")
               .eq("content_id", body.content_id).limit(1).execute().data) or []
        if dup:
            raise HTTPException(
                409,
                "Lớp này đã được giao bộ bài tập này rồi. Muốn giao lại, hãy "
                "tải lại trang rồi giao lại từ trình giao bài mới.")

    cfg = {
        # Không chụp NỘI DUNG câu hỏi — đề vẫn có đúng một nguồn. Chỉ chụp hình
        # dạng + trọng số tại lúc giao để một lần re-import sau đó không đổi luật
        # tính điểm của bài học viên đang làm.
        "test_title": bank["title"],
        "lesson_no":  bank.get("lesson_no"),
        "bank_code":  bank.get("code"),
        # The assignment keeps the renderer/content-version decision that was
        # true when it was issued.  It must not silently switch player after a
        # later bank import.
        **({"runtime": (bank.get("meta") or {}).get("runtime")}
           if (bank.get("meta") or {}).get("runtime") else {}),
        **weight_snapshot,
        "completion_mode": body.completion_mode,
    }
    # Cổng thuộc-bài: pass/revision chỉ ghi khi admin đặt. Riêng trọng số luôn
    # chụp ở trên vì luật chấm không được tiến hoá giữa một bài đã giao.
    if (body.pass_pct is not None and not advanced_runtime
            and body.completion_mode == "mastery"):
        cfg["pass_pct"] = body.pass_pct
    if (body.retake_size is not None and not advanced_runtime
            and body.completion_mode == "mastery"):
        cfg["retake_size"] = body.retake_size
    if body.time_limit_minutes is not None:
        cfg["time_limit_minutes"] = body.time_limit_minutes
    revision_after = _course_bank_assignment_revision(bank["id"])
    if revision_after != revision_before:
        raise HTTPException(
            409, "Bộ bài tập vừa được cập nhật. Hãy tải lại và giao bản mới nhất.",
        )
    # The atomic creation RPC locks quiz_banks and recomputes this exact token
    # before inserting.  A replacement between this preflight and that lock is
    # therefore rejected instead of combining old shape with new questions.
    cfg["bank_revision"] = revision_after
    return bank["id"], cfg


def _last_given_at(cohort_id: str, skill: str) -> dict[str, str | None]:
    """content_id → thời điểm giao GẦN NHẤT của nội dung ấy cho lớp này."""
    out: dict[str, str | None] = {}
    for r in _paged(
        supabase_admin, "class_assignments", "content_id, created_at",
        lambda q: q.eq("cohort_id", cohort_id).eq("skill", skill),
    ):
        cid = r.get("content_id")
        if not cid:
            continue
        at = r.get("created_at")
        prev = out.get(cid)
        out[cid] = at if (prev is None or (at and str(at) > str(prev))) else prev
    return out


def _list_course_banks_sync(cohort_id: str) -> dict[str, Any]:
    _require_cohort(cohort_id)
    course_id = _cohort_course_id(cohort_id)

    banks = (supabase_admin.table("quiz_banks")
             .select("id, code, title, lesson_no, words_count, is_published, meta")
             .eq("skill_area", "course").eq("course_id", course_id)
             .order("lesson_no").execute().data) or []
    if not banks:
        return {"items": []}
    # Numbered banks own the canonical class-session order. Supplementary
    # Advanced Vocabulary banks intentionally have lesson_no=NULL to avoid the
    # unique (course_id, lesson_no) slot; keep their T01…T30 order deterministic.
    banks.sort(key=lambda bank: (
        bank.get("lesson_no") is None,
        bank.get("lesson_no") or 0,
        str((((bank.get("meta") or {}).get("runtime") or {}).get("lesson_id"))
            or bank.get("code") or ""),
    ))

    given = _last_given_at(cohort_id, "course")
    counts: dict = {}
    questions_by_bank: dict[str, list[dict]] = {}
    audio_required: dict = {}
    missing_audio: dict = {}
    ids = [b["id"] for b in banks]
    for chunk in (ids[i:i + _ID_CHUNK] for i in range(0, len(ids), _ID_CHUNK)):
        for q in _paged(supabase_admin, "quiz_questions",
                        "id, bank_id, type, counts_toward_mastery, segments, audio_url",
                        lambda q2, c=chunk: q2.in_("bank_id", c)):
            bank_id = q["bank_id"]
            questions_by_bank.setdefault(bank_id, []).append(q)
            counts[bank_id] = counts.get(bank_id, 0) + 1
            text = _question_audio_text(q)
            if text:
                audio_required[bank_id] = audio_required.get(bank_id, 0) + 1
                if not str(q.get("audio_url") or "").strip():
                    missing_audio[bank_id] = missing_audio.get(bank_id, 0) + 1

    pronunciation_sets = {}
    for chunk in (ids[i:i + _ID_CHUNK] for i in range(0, len(ids), _ID_CHUNK)):
        rows = (supabase_admin.table("course_pronunciation_sets").select(
                    "bank_id, sentences, content_hash, locale, voice_engine, voice")
                .in_("bank_id", chunk).eq("is_active", True).execute().data) or []
        pronunciation_sets.update({
            row["bank_id"]: row for row in rows if row.get("bank_id")})

    items = []
    for bank in banks:
        bank_id = bank["id"]
        pronunciation_required = bool(
            (bank.get("meta") or {}).get("pronunciation_requirement"))
        pronunciation_is_ready = _pronunciation_set_matches(
            (bank.get("meta") or {}).get("pronunciation_requirement"),
            [pronunciation_sets[bank_id]] if bank_id in pronunciation_sets else [],
        )
        runtime = ((bank.get("meta") or {}).get("runtime") or {}).get("kind")
        publication_ready = (
            runtime != "advanced_vocab" or bank.get("is_published") is True
        )
        single_attempt_ready = False
        if runtime != "advanced_vocab":
            try:
                snapshot = course_section_weight_snapshot(
                    questions=questions_by_bank.get(bank_id, []),
                    meta=bank.get("meta"),
                    pronunciation_sets=(
                        [pronunciation_sets[bank_id]]
                        if bank_id in pronunciation_sets else []
                    ),
                )
                single_attempt_ready = (
                    set(snapshot.get("section_counts") or {}) == {"quiz"}
                )
            except ValueError:
                single_attempt_ready = False
        items.append({
            "id":                    bank_id,
            "code":                  bank.get("code"),
            "lesson_no":             bank.get("lesson_no"),
            "title":                 bank.get("title"),
            "question_count":        counts.get(bank_id, 0),
            "question_audio_count":  audio_required.get(bank_id, 0),
            "missing_audio":         missing_audio.get(bank_id, 0),
            "pronunciation_required": pronunciation_required,
            "pronunciation_ready":   pronunciation_is_ready,
            "already_given":         bank_id in given,
            # Chỉ là ghi chú: bộ bài tập giao lại được (xem `_resolve_course_bank`).
            "last_given_at":         given.get(bank_id),
            "can_regive":            True,
            "runtime": runtime,
            "is_published": bank.get("is_published") is True,
            "single_attempt_ready": single_attempt_ready,
            "ready": (
                counts.get(bank_id, 0) > 0
                and missing_audio.get(bank_id, 0) == 0
                and (not pronunciation_required or pronunciation_is_ready)
                and publication_ready
            ),
        })
    return {"items": items}


@router.get("/{cohort_id}/course-banks")
async def list_course_banks(
    cohort_id: str,
    authorization: str | None = Header(default=None),
):
    """Kho bài tập theo buổi của khoá mà lớp này thuộc về.

    Trả CẢ bộ không giao được kèm lý do. `already_given` + `last_given_at` chỉ
    là ghi chú (lớp đã từng nhận bộ này, vẫn giao lại được — `can_regive`), còn
    `question_count = 0` là việc CHƯA làm (nạp tệp JSONL của buổi ấy).
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_list_course_banks_sync, cohort_id)


def _preview_course_bank_sync(cohort_id: str, bank_id: str) -> dict[str, Any]:
    _require_cohort(cohort_id)
    course_id = _cohort_course_id(cohort_id)
    banks = (
        supabase_admin.table("quiz_banks")
        .select("id, code, title, lesson_no, skill_area, course_id, meta")
        .eq("id", bank_id).limit(1).execute().data
    ) or []
    if not banks:
        raise HTTPException(404, "Không tìm thấy bộ bài tập này.")
    bank = banks[0]
    if bank.get("skill_area") != "course" or bank.get("course_id") != course_id:
        raise HTTPException(404, "Không tìm thấy bộ bài tập này trong khoá của lớp.")

    rows = _paged(
        supabase_admin,
        "quiz_questions",
        "qid, order, type, subtype, item_key, prompt, options, answer, explain, "
        "why_wrong, audio_url, counts_toward_mastery",
        lambda query: query.eq("bank_id", bank_id),
    )
    rows.sort(key=lambda row: (int(row.get("order") or 0), str(row.get("qid") or "")))
    if not rows:
        raise HTTPException(409, "Bộ bài tập này chưa có nội dung để xem trước.")

    questions = []
    type_counts: dict[str, int] = {}
    assessable_count = 0
    audio_count = 0
    for index, row in enumerate(rows):
        row = course_question_as_shown(row)
        question_type = str(row.get("type") or "unknown")
        type_counts[question_type] = type_counts.get(question_type, 0) + 1
        counts_toward_mastery = row.get("counts_toward_mastery") is not False
        if counts_toward_mastery:
            assessable_count += 1
        audio_url = str(row.get("audio_url") or "").strip() or None
        if audio_url:
            audio_count += 1
        raw_options = row.get("options") or []
        options = [str(value) for value in raw_options] if isinstance(raw_options, list) else []
        raw_why_wrong = row.get("why_wrong") or {}
        why_wrong = ({str(key): str(value) for key, value in raw_why_wrong.items()}
                     if isinstance(raw_why_wrong, dict) else {})
        questions.append({
            "qid": str(row.get("qid") or f"question-{index + 1}"),
            "order": int(row.get("order") or index + 1),
            "type": question_type,
            "subtype": str(row.get("subtype") or "").strip() or None,
            "item_key": str(row.get("item_key") or "").strip() or None,
            "prompt": str(row.get("prompt") or ""),
            "options": options,
            "answer": row.get("answer"),
            "explanation": str(row.get("explain") or "").strip() or None,
            "why_wrong": why_wrong,
            "audio_url": audio_url,
            "counts_toward_mastery": counts_toward_mastery,
        })

    return {
        "bank_id": str(bank["id"]),
        "code": bank.get("code"),
        "title": str(bank.get("title") or "Bộ bài tập"),
        "lesson_no": bank.get("lesson_no"),
        "runtime": (((bank.get("meta") or {}).get("runtime") or {}).get("kind")),
        "revision": _course_bank_assignment_revision(bank_id),
        "summary": {
            "question_count": len(questions),
            "assessable_count": assessable_count,
            "audio_count": audio_count,
            "type_counts": type_counts,
        },
        "questions": questions,
    }


@router.get(
    "/{cohort_id}/course-banks/{bank_id}/preview",
    response_model=CourseBankPreviewResponse,
)
async def preview_course_bank(
    cohort_id: str,
    bank_id: str,
    authorization: str | None = Header(default=None),
):
    """Read the canonical Course bank before assignment without mutating it."""
    await require_admin(authorization)
    return await asyncio.to_thread(_preview_course_bank_sync, cohort_id, bank_id)


def _list_speaking_lesson_sets_sync(cohort_id: str) -> dict[str, Any]:
    _require_cohort(cohort_id)
    course_id = _cohort_course_id(cohort_id)

    sets = (supabase_admin.table("speaking_lesson_sets").select(_SET_COLS)
            .eq("course_id", course_id).eq("is_active", True)
            .order("lesson_no").execute().data) or []
    if not sets:
        return {"items": []}

    given = _last_given_at(cohort_id, "speaking")

    part_of = {s["id"]: s["part"] for s in sets}
    by_set: dict[str, list] = {}
    ids = [s["id"] for s in sets]
    for chunk in (ids[i:i + _ID_CHUNK] for i in range(0, len(ids), _ID_CHUNK)):
        for q in (supabase_admin.table("speaking_lesson_set_questions")
                  .select(_SET_Q_COLS).in_("set_id", chunk).eq("is_active", True)
                  .order("order_num").execute().data or []):
            by_set.setdefault(q["set_id"], []).append(
                {**q, "part": part_of.get(q["set_id"])})

    items = []
    for s in sets:
        rows = by_set.get(s["id"], [])
        ready_n = sum(1 for q in rows if _set_question_ready(q))
        items.append({
            "id":             s["id"],
            "lesson_no":      s["lesson_no"],
            "part":           s["part"],
            "title":          s["title"],
            "description":    s.get("description"),
            "question_count": len(rows),
            "already_given":  s["id"] in given,
            "last_given_at":  given.get(s["id"]),
            # Speaking vẫn một lần mỗi lớp: chỉ mục duy nhất của mig 182.
            "can_regive":     False,
            # CẢ BỘ phải sẵn sàng: mặc định là giao trọn bộ, nên thiếu một câu là
            # chưa giao được. Nói ra số câu còn thiếu để admin biết việc còn bao xa.
            "ready":          bool(rows) and ready_n == len(rows),
            "missing_audio":  len(rows) - ready_n,
        })
    return {"items": items}


@router.get("/{cohort_id}/speaking-lesson-sets")
async def list_speaking_lesson_sets(
    cohort_id: str,
    authorization: str | None = Header(default=None),
):
    """Bộ đề theo buổi của khoá mà lớp này thuộc về.

    Trả CẢ bộ không giao được kèm lý do, đúng như danh sách chủ đề: `already_given`
    là việc đã xong, `ready: false` là việc CHƯA làm (chạy mẻ render).
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_list_speaking_lesson_sets_sync, cohort_id)


def _list_lesson_set_questions_sync(cohort_id: str, set_id: str) -> dict[str, Any]:
    _require_cohort(cohort_id)
    course_id = _cohort_course_id(cohort_id)

    rows = (supabase_admin.table("speaking_lesson_sets").select(_SET_COLS)
            .eq("id", set_id).limit(1).execute().data) or []
    if not rows or rows[0].get("course_id") != course_id:
        raise HTTPException(404, "Không tìm thấy bộ đề này trong khoá của lớp.")
    st = rows[0]

    qs = _lesson_set_questions(set_id, st["part"])
    return {
        "set": {"id": st["id"], "lesson_no": st["lesson_no"], "part": st["part"],
                "title": st["title"], "description": st.get("description")},
        "items": [{
            "id":                  q["id"],
            "order_num":           q.get("order_num"),
            "question_text":       q.get("question_text"),
            "question_type":       q.get("question_type"),
            "level":               q.get("level"),
            "topic_label":         q.get("topic_label"),
            "cue_card_bullets":    q.get("cue_card_bullets"),
            "cue_card_reflection": q.get("cue_card_reflection"),
            # Đường nghe thử. Admin ĐƯỢC xem chữ — chốt che chữ áp cho học viên,
            # còn người giao bài phải biết mình đang giao gì.
            "audio_url":     q.get("audio_url"),
            "ready":         _set_question_ready(q),
        } for q in qs],
    }


@router.get("/{cohort_id}/speaking-lesson-sets/{set_id}/questions")
async def list_lesson_set_questions(
    cohort_id: str,
    set_id: str,
    authorization: str | None = Header(default=None),
):
    """Câu trong một bộ, để giáo viên xem và nghe thử trước khi giao."""
    await require_admin(authorization)
    return await asyncio.to_thread(_list_lesson_set_questions_sync, cohort_id, set_id)


def _list_speaking_topics_sync(cohort_id: str, part: int) -> dict[str, Any]:
    _require_cohort(cohort_id)

    topics = (
        supabase_admin.table("topics").select("id, title, part, category")
        .eq("part", part).eq("is_active", True).order("title").execute().data
    ) or []
    if not topics:
        return {"items": [], "part": part}

    given = _last_given_at(cohort_id, "speaking")

    want = _QUESTIONS_PER_PART.get(part, 1)
    # Dùng cùng nhóm giọng với lệnh giao. Đủ audio rải giữa Kokoro và OpenAI
    # vẫn CHƯA sẵn sàng cho một lượt Part 1 cần hai câu cùng giọng.
    by_topic: dict[str, list] = {}
    titles = {t["id"]: t["title"] for t in topics}
    ids = [t["id"] for t in topics]
    for chunk in (ids[i:i + 100] for i in range(0, len(ids), 100)):
        for q in (
            supabase_admin.table("topic_questions")
            .select("topic_id, part, order_num, question_text, audio_url, audio_path")
            .eq("part", part)
            .eq("is_active", True).in_("topic_id", chunk)
            .order("order_num").execute().data or []
        ):
            by_topic.setdefault(q["topic_id"], []).append(q)

    counts: dict[str, int] = {}
    audio_ok: dict[str, int] = {}
    current_audio: dict[str, int] = {}
    for tid, rows in by_topic.items():
        # Sắp lại ở Python: `.order()` áp cho cả truy vấn, còn ta gom theo chủ đề
        # nên thứ tự trong mỗi nhóm chỉ đúng nếu không có chủ đề nào xen kẽ —
        # một giả định không cần thiết phải tin.
        rows.sort(key=lambda r: (r.get("order_num") or 0))
        counts[tid] = len(rows)
        # Đếm trên cả chủ đề, sau khi chọn nhóm giọng; lệnh giao dùng cùng hàm.
        audio_ok[tid] = len(_single_voice_questions(rows, titles.get(tid, ""), want)[1])
        current_audio[tid] = sum(_audio_matches(q, titles.get(tid, "")) for q in rows)

    needs_audio = part in (1, 3)
    items = []
    for t in topics:
        enough = counts.get(t["id"], 0) >= want
        voiced = (not needs_audio) or audio_ok.get(t["id"], 0) >= want
        voice_conflict = (needs_audio and enough and not voiced
                          and current_audio.get(t["id"], 0) >= want)
        items.append({
            "id": t["id"],
            "title": t["title"],
            "category": t.get("category") or "",
            "question_count": counts.get(t["id"], 0),
            "already_given": t["id"] in given,
            "last_given_at": given.get(t["id"]),
            "can_regive": False,
            "ready": enough and voiced,
            "missing_audio": needs_audio and enough and not voiced and not voice_conflict,
            "voice_conflict": voice_conflict,
        })
    return {"items": items, "part": part, "questions_per_give": want}


@router.get("/{cohort_id}/speaking-topics")
async def list_speaking_topics(
    cohort_id: str,
    part: int = 1,
    authorization: str | None = Header(default=None),
):
    """Chủ đề Speaking giao được cho lớp này, ở một Part.

    Trả CẢ những chủ đề không giao được, kèm lý do — chứ không lặng lẽ bỏ đi.
    Hai lý do khác hẳn nhau và admin làm được hai việc khác nhau:

      * `already_given` — lớp này đã làm rồi. Việc đã xong, chọn chủ đề khác.
      * `missing_audio` — chưa đủ bản đọc đề hợp lệ.
      * `voice_conflict` — đã đủ bản đọc nhưng chưa đủ câu cùng một giọng.
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_list_speaking_topics_sync, cohort_id, part)


def _list_topic_questions_sync(cohort_id: str, topic_id: str, part: int) -> dict[str, Any]:
    _require_cohort(cohort_id)

    topics = (
        supabase_admin.table("topics").select("id, title, part, is_active")
        .eq("id", topic_id).limit(1).execute().data
    ) or []
    if not topics:
        raise HTTPException(404, "Không tìm thấy chủ đề này trong kho đề.")
    topic = topics[0]

    rows = (
        supabase_admin.table("topic_questions")
        .select("id, part, order_num, question_text, question_type, level, "
                "audio_url, audio_path, cue_card_bullets, cue_card_reflection")
        .eq("topic_id", topic_id).eq("part", part)
        .eq("is_active", True).order("order_num").execute().data
    ) or []

    needs_audio = part in (1, 3)
    want = _QUESTIONS_PER_PART.get(part, 1)
    _, eligible = (_single_voice_questions(rows, topic["title"], want)
                   if needs_audio else (None, rows))
    giveable_ids = {q["id"] for q in eligible} if len(eligible) >= want else set()
    providers = ({q["id"]: sqa.audio_provider(q, topic["title"]) for q in rows}
                 if needs_audio else {})
    mixed_voices = len({provider for provider in providers.values() if provider}) > 1
    items = []
    for q in rows:
        voiced = q["id"] in giveable_ids
        has_current_audio = providers.get(q["id"])
        items.append({
            "id":            q["id"],
            "order_num":     q.get("order_num"),
            "question_text": q.get("question_text"),
            "question_type": q.get("question_type"),
            "level":         q.get("level"),
            "giveable":      voiced,
            # Giáo viên ĐƯỢC xem chữ — đây là màn admin. Chỉ học viên bị giấu.
            "blocked_by":    None if voiced else "voice" if has_current_audio and mixed_voices else "audio",
            "audio_url":     q.get("audio_url") if voiced else None,
            "cue_card_bullets": q.get("cue_card_bullets"),
            "cue_card_reflection": q.get("cue_card_reflection"),
        })
    return {
        "topic": {"id": topic["id"], "title": topic["title"]},
        "part": part,
        "questions_per_give": _QUESTIONS_PER_PART.get(part, 1),
        "items": items,
    }


@router.get("/{cohort_id}/speaking-topics/{topic_id}/questions")
async def list_topic_questions(
    cohort_id: str,
    topic_id: str,
    part: int = 1,
    authorization: str | None = Header(default=None),
):
    """Câu hỏi của MỘT chủ đề, để giáo viên tự chọn.

    Trả CẢ câu chưa giao được, kèm `giveable` + lý do — chứ không lặng lẽ giấu.
    Giáo viên cần thấy "chủ đề này có 7 câu, 5 câu chọn được, 2 câu chờ tạo
    audio"; giấu đi thì họ chỉ thấy một danh sách ngắn không rõ vì sao ngắn.

    Với Part 1/3, `giveable` đòi bản đọc KHỚP lời hiện tại — không chỉ "có audio".
    Sửa lời câu hỏi làm bản đọc cũ hết giá trị, và giao nó nghĩa là học viên nghe
    một đằng bị chấm một nẻo.
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_list_topic_questions_sync, cohort_id, topic_id, part)


def _response_flags_for(items: list[dict]) -> dict[str, list]:
    """Cờ kỹ thuật cho từng phiên, gom về theo `artifact_id`.

    MỘT lượt đọc cho cả lớp, không phải một lượt cho mỗi học viên: một lớp 40 em
    sẽ thành 40 request và bảng tổng kết mở mất vài giây.

    Chỉ đọc phiên của những mục ĐÃ NỘP. Mục chưa nộp không có gì để gắn cờ, và
    `artifact_id` của chúng thường là None.
    """
    sids = list({
        it["artifact_id"] for it in items
        if it.get("artifact_id") and (it.get("artifact_kind") or "session") == "session"
        and it.get("submitted_at")
    })
    if not sids:
        return {}

    rows: list[dict] = []
    for chunk in (sids[i:i + _ID_CHUNK] for i in range(0, len(sids), _ID_CHUNK)):
        rows.extend(_paged(
            supabase_admin, "responses",
            "id, session_id, overall_band, duration_seconds, transcript, "
            "grading_status, score_confidence",
            lambda q, c=chunk: q.in_("session_id", c),
        ))

    out: dict[str, list] = {}
    for r in rows:
        # `submitted=True`: những phiên này thuộc mục ĐÃ NỘP, nên "chưa có điểm"
        # ở đây là chấm hỏng chứ không phải bài đang làm dở.
        for f in speaking_flags.flag_response({**r, "submitted": True}):
            out.setdefault(r["session_id"], []).append(f)
    return out


def _course_writing_count(bank_id: str | None) -> tuple[int, bool]:
    """(số câu TỰ LUẬN, đọc-được-hay-không) của một bộ đề theo buổi.

    Bảng tổng kết cần con số này để nói được câu "em ấy CHƯA nộp tự luận". Không
    có nó thì chỗ đáng lẽ là một lời nhắc lại là một ô trống — đúng thứ khiến
    giáo viên tưởng tính năng hỏng chứ không phải học viên chưa làm.

    Trả kèm cờ ĐỌC ĐƯỢC chứ không nuốt lỗi thành `0`: đọc hỏng mà trả 0 thì mọi
    dòng mang `writing_expected: false` và lời nhắc biến mất y như thể bộ đề
    không có phần viết — tức là hỏng đúng mục tiêu của chính bản vá này (codex
    cục bộ, 05/08).
    """
    if not bank_id:
        return 0, True
    try:
        n = (supabase_admin.table("quiz_questions").select("id", count="exact")
             .eq("bank_id", bank_id).eq("type", "writing").limit(1).execute()).count or 0
        return n, True
    except Exception as exc:  # noqa: BLE001
        logger.warning("[class] writing count failed bank=%s: %s", bank_id, exc)
        return 0, False


def _hand_in_status(
    item: dict,
    student: dict,
    due,
    sealed: bool,
    *,
    left_at=None,
) -> str:
    """Một lượt nộp đang ở trạng thái nào — MỘT luật cho mọi mặt đọc.

    Bảng tổng kết và ngăn kéo học viên trả lời cùng một câu hỏi về cùng một
    dòng, nên chúng phải trả lời giống nhau. Để mỗi bên tự tính là dựng sẵn hai
    chỗ trôi khỏi nhau, và cái trôi ở đây không kêu: hai màn cùng nói về em ấy,
    một màn bảo "chưa nộp", màn kia bảo "nộp trễ".

    `no-account` đứng trước missing/pending: em ấy CHƯA TỪNG thấy bài. Lẫn nó vào
    "chưa nộp" là nhắc nhầm người. Học viên đã rời/chuyển lớp (hoặc bị lưu trữ)
    trước hạn — hay ở bài không có hạn — mà chưa nộp thì trả `left` (D-315);
    rời sau hạn vẫn giữ `missing`/`no-account`; đã nộp vẫn giữ `submitted`/`late`.
    """
    is_left = bool(left_at) and left_before_due(left_at, due)
    if not student.get("user_id"):
        return "left" if is_left else "no-account"
    submitted_at = _at(item.get("submitted_at"))
    if submitted_at:
        return "late" if (due and submitted_at > due) else "submitted"
    if is_left:
        return "left"
    return "missing" if sealed else "pending"


def _advanced_vocab_assignment_tally(
    assignment: dict,
    *,
    report: dict | None = None,
    left_map: dict[str, str] | None = None,
    degraded: list[str] | None = None,
) -> dict:
    """Project the dedicated six-part ledger into the shared tally contract."""
    if report is None:
        from services import advanced_vocab_service

        report = advanced_vocab_service.assignment_results(
            assignment_id=str(assignment["id"]),
        )
    local_degraded = list(degraded or [])
    if left_map is None:
        cohort_id = str(assignment.get("cohort_id") or "")
        sids = [
            str(e["item"]["student_id"])
            for e in report["students"]
            if e.get("item", {}).get("student_id")
        ]
        try:
            left_map = left_memberships_for_cohort(supabase_admin, cohort_id, sids)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[class] advanced vocab left membership lookup failed asg=%s: %s",
                           assignment.get("id"), exc)
            left_map = {}
            if "membership" not in local_degraded:
                local_degraded.append("membership")
    labels = {
        "vocabulary": "Từ vựng",
        "practice_1": "Luyện nhận diện",
        "practice_2": "Luyện vận dụng",
        "reading": "Reading",
        "controlled_rewrite": "Controlled rewrite",
        "listening": "Listening",
    }
    due = _at(assignment.get("due_at"))
    sealed = bool(due and datetime.now(timezone.utc) > due)
    rows = []
    for evidence in report["students"]:
        item = evidence["item"]
        student = evidence["student"]
        sid = str(item.get("student_id") or "")
        row_left_at = left_map.get(sid) if sid else None
        status_ = _hand_in_status(item, student, due, sealed, left_at=row_left_at)
        completed = {
            row.get("stage") for row in evidence["stages"]
            if row.get("status") == "completed"
        }
        completed.update(row.get("section") for row in evidence["sections"])
        started = bool(completed or evidence["practice_attempts"]
                       or evidence.get("listening_attempts") or item.get("opened_at"))
        course_state = ("left" if status_ == "left" else
                        "no_account" if not student.get("user_id") else
                        "completed" if item.get("submitted_at") else
                        "in_progress" if started else "untouched")
        rows.append({
            "student_id": item.get("student_id"),
            "name": student.get("full_name") or "",
            "student_code": student.get("student_code"),
            "status": status_,
            "left_at": row_left_at if status_ == "left" else None,
            "submitted_at": item.get("submitted_at"),
            "score": None,
            "flags": [],
            "flag_level": None,
            "course_state": course_state,
            "next_action": (None if course_state in ("completed", "no_account", "left") else
                            "Tiếp tục bài self-paced" if started else "Mở bài"),
            "pass_pct": None,
            "near_pass_pct": None,
            "sections_done": len(completed),
            "sections_total": len(labels),
            "missing_sections": [
                {"key": key, "label": label}
                for key, label in labels.items() if key not in completed
            ],
            "passed_at": item.get("passed_at"),
            "retakes": 0,
            "verdicts": 1 if item.get("submitted_at") else 0,
            "artifact_kind": item.get("artifact_kind"),
            "artifact_id": item.get("artifact_id"),
            "has_writing": False,
            "writing_expected": False,
        })
    order = {"missing": 0, "pending": 1, "no-account": 2,
             "late": 3, "submitted": 4, "left": 5}
    rows.sort(key=lambda row: (order.get(row["status"], 9), row["name"].lower()))
    out_payload: dict[str, Any] = {
        "advanced_vocab": True,
        "score_policy": "none",
        "writing_total": 0,
        "assignment": {
            "id": assignment["id"], "title": assignment.get("title"),
            "skill": assignment.get("skill"), "due_at": assignment.get("due_at"),
        },
        "sealed": sealed,
        "students": rows,
        "counts": {
            "total": sum(row["status"] != "left" for row in rows),
            "submitted": sum(row["status"] in ("submitted", "late") for row in rows),
            "late": sum(row["status"] == "late" for row in rows),
            "missing": sum(row["status"] == "missing" for row in rows),
            "no_account": sum(row["status"] == "no-account" for row in rows),
            "left": sum(row["status"] == "left" for row in rows),
            "flagged": 0,
            "completed": sum(row["course_state"] == "completed" for row in rows),
            "near_pass": 0,
            "retry_full": 0,
            "in_progress": sum(row["course_state"] == "in_progress" for row in rows),
            "untouched": sum(row["course_state"] == "untouched" for row in rows),
        },
    }
    if local_degraded:
        out_payload["degraded"] = local_degraded
    return out_payload


@router.get("/{cohort_id}/assignments/{assignment_id}/tally")
async def assignment_tally(
    cohort_id: str,
    assignment_id: str,
    authorization: str | None = Header(default=None),
):
    """Bảng tổng kết nộp bài của MỘT bài giao — từng học viên một dòng.

    KHÔNG có bảng lưu sẵn. Sau hạn hệ thống không nhận bài nữa (mig 182 +
    `is_accepting_submissions`), nên trạng thái suy ra từ `submitted_at` vs
    `due_at` ĐÃ đứng yên — "chốt" là một sự thật về thời gian, không phải một
    bản ghi phải chụp lại. Chụp thêm một bản chỉ tạo ra thứ có thể lệch với sổ
    cái, đúng cái quy tắc "trễ hạn/bỏ bài là SUY RA, không lưu" (mig 177) đã bỏ.

    `sealed` cho giao diện biết vẽ trạng thái nào: trước hạn con số còn đổi, sau
    hạn thì không. Hai thứ đó phải phân biệt được bằng mắt.
    """
    await require_admin(authorization)
    return await run_in_threadpool(_assignment_tally_sync, cohort_id, assignment_id)
def _assignment_tally_sync(cohort_id: str, assignment_id: str) -> dict:
    _require_cohort(cohort_id)

    rows = (
        supabase_admin.table("class_assignments").select("*")
        .eq("id", assignment_id).eq("cohort_id", cohort_id)
        .limit(1).execute().data
    ) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    assignment = rows[0]
    runtime = ((assignment.get("content_config") or {}).get("runtime") or {})
    if runtime.get("kind") == "advanced_vocab":
        # Do not run the generic course reconciler or infer a one-section quiz
        # from imported practice rows.  This task is complete only when its
        # dedicated six-part evidence ledger says so.
        from services import advanced_vocab_service

        report = advanced_vocab_service.assignment_results(
            assignment_id=str(assignment["id"]),
        )
        av_sids = [
            str(e["item"]["student_id"])
            for e in report["students"]
            if e.get("item", {}).get("student_id")
        ]
        av_degraded: list[str] = []
        try:
            av_left = left_memberships_for_cohort(supabase_admin, cohort_id, av_sids)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[class] advanced vocab left membership lookup failed asg=%s: %s",
                           assignment_id, exc)
            av_left = {}
            av_degraded.append("membership")
        return _advanced_vocab_assignment_tally(
            assignment, report=report, left_map=av_left, degraded=av_degraded,
        )

    # Vá sổ trước khi đếm: Reading/Listening không có móc hoàn thành, nên bài đã
    # nộp chỉ vào sổ khi có ai đó đọc. Đây chính là lúc con số sai sẽ bị nhìn.
    stale = False
    # Một khối cho mỗi bộ: xem chú thích ở `list_assignments`.
    for what, fn in (
        ("speaking", lambda: reconcile_ledger_from_sessions(supabase_admin, [assignment_id])),
        ("test-attempts", lambda: reconcile_test_attempts(supabase_admin, [assignment])),
        ("course", lambda: reconcile_course_items(supabase_admin, [assignment_id])),
    ):
        try:
            fn()
        except Exception as exc:
            stale = True
            logger.warning("[class] tally reconcile failed (%s) asg=%s: %s",
                           what, assignment_id, exc)

    items = _paged(
        supabase_admin, "class_assignment_items",
        "id, student_id, submitted_at, score, state, artifact_kind, artifact_id, "
        "passed_at, mastery",
        lambda q: q.eq("assignment_id", assignment_id),
    )
    release_by_item: dict[str, dict] = {}
    if assignment.get("skill") == "course" and assignment.get("result_release_mode"):
        from services import course_result_release as _release_mod
        try:
            _rels = _release_mod.load_releases_for_items(
                [str(r["id"]) for r in items if r.get("id")],
                db=supabase_admin,
            )
            for _iid, _rows in _rels.items():
                if _rows:
                    release_by_item[_iid] = max(
                        _rows,
                        key=lambda x: (int(x.get("level_rank") or 0), str(x.get("created_at") or "")),
                    )
        except Exception as exc:  # noqa: BLE001
            stale = True
            logger.warning("[class] tally release read failed asg=%s: %s", assignment_id, exc)
    from services.listening_drill_homework import drill_config, report_by_item

    skill_drill = drill_config(assignment)
    drill_reports = report_by_item(supabase_admin, items, skill_drill) if skill_drill else {}
    listening_fields = _listening_item_score_fields(items)
    grammar_attempts: dict[str, dict] = {}
    grammar_attempts_failed = False
    if (assignment.get("skill") == "grammar"
            and (assignment.get("content_config") or {}).get("assignment_type") == "grammar_lesson"):
        item_ids = [str(row["id"]) for row in items]
        try:
            for offset in range(0, len(item_ids), _ID_CHUNK):
                for attempt in _paged(
                    supabase_admin, "grammar_lesson_attempts",
                    "id, class_assignment_item_id, answers, correct_count, question_count, content_snapshot",
                    lambda q, ids=item_ids[offset:offset + _ID_CHUNK]:
                        q.in_("class_assignment_item_id", ids),
                ):
                    from services.grammar_lesson_full_content import question_counts
                    snapshot = attempt.get("content_snapshot") or {}
                    attempt.update(question_counts(snapshot, attempt.get("answers"))
                                   if snapshot.get("questions") else {
                                       "objective_count": attempt.get("question_count"),
                                       "writing_count": 0, "writing_answered_count": 0,
                                   })
                    grammar_attempts[str(attempt["class_assignment_item_id"])] = attempt
        except Exception as exc:
            grammar_attempts_failed = True
            stale = True
            logger.warning("[class] grammar lesson tally failed asg=%s: %s", assignment_id, exc)
    # Tra theo ĐÚNG những học viên có mục trong bài giao này, không theo sĩ số
    # lớp hiện tại. Mục bài tập CỐ Ý sống sót khi học viên chuyển lớp — lọc theo
    # `cohort_id` thì em đã chuyển đi hiện ra tên trống và trạng thái "chưa kích
    # hoạt", kể cả khi em có tài khoản và đã nộp bài. Bảng tổng kết khi đó nói
    # khác sổ cái.
    sids = list({i["student_id"] for i in items if i.get("student_id")})
    students: dict = {}
    for chunk in (sids[i:i + _ID_CHUNK] for i in range(0, len(sids), _ID_CHUNK)):
        for s in _paged(supabase_admin, "students",
                        "id, full_name, student_code, user_id",
                        lambda q, c=chunk: q.in_("id", c)):
            students[s["id"]] = s

    degraded: list[str] = []
    try:
        left_map = left_memberships_for_cohort(supabase_admin, cohort_id, sids)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[class] tally left membership lookup failed asg=%s: %s",
                       assignment_id, exc)
        left_map = {}
        degraded.append("membership")

    due = _at(assignment.get("due_at"))
    now = datetime.now(timezone.utc)
    sealed = bool(due and now > due)

    flags_by_session = _response_flags_for(items) if assignment.get("skill") == "speaking" else {}

    # Mục nào ĐÃ có bài tự luận. Một lượt đọc cho cả bảng, không hỏi từng dòng.
    # mục → bản nộp tự luận (id, giờ chấm, số câu sạch/tổng). Lấy đủ NGAY từ
    # đầu vì lượt vá sổ bên dưới cần chúng: đóng dấu bằng giờ MỞ BẢNG sẽ biến
    # một bài nộp đúng hạn thành nộp trễ chỉ vì giáo viên mở muộn.
    writing_total, writing_ok = _course_writing_count(assignment.get("content_id"))
    if not writing_ok:
        stale = True
    # Có câu TRẮC NGHIỆM không — quyết định điểm của mục là kết quả trắc nghiệm
    # hay độ sạch bài viết (`course_hand_in_score`). Đọc một lần cho cả bảng.
    # `bank_has_mcq` tự lo chiều an toàn khi đọc hỏng — `_course_bank_shape`
    # KHÔNG ném, nên một `try/except` ở đây không bắt được gì (codex #994).
    has_mcq = False
    course_is_multisection = False
    if assignment.get("skill") == "course":
        has_mcq = bank_has_mcq(assignment.get("content_id"))
        course_is_multisection = course_bank_is_multisection(
            assignment.get("content_id"), supabase_admin)
    course_sections: list[str] = []
    sections_shape_unknown = False
    if assignment.get("skill") == "course":
        try:
            course_sections = course_required_sections(assignment)
        except Exception as exc:  # noqa: BLE001
            stale = True
            sections_shape_unknown = True
            logger.warning("[class] course section shape failed asg=%s: %s",
                           assignment_id, exc)
    writing_by_item: dict = {}
    if assignment.get("skill") == "course":
        ids = [i["id"] for i in items]
        items_by_id = {i["id"]: i for i in items}
        for chunk in (ids[i:i + _ID_CHUNK] for i in range(0, len(ids), _ID_CHUNK)):
            try:
                for r in ((supabase_admin.table("course_writing_submissions")
                           .select("id, class_assignment_item_id, graded_at, clean, total, "
                                   "attempt_no")
                           .in_("class_assignment_item_id", chunk).execute().data) or []):
                    item_id = r.get("class_assignment_item_id")
                    item = items_by_id.get(item_id)
                    if (item_id and item
                            and int(r.get("attempt_no") or 1)
                            == course_section_attempt_no(item)):
                        writing_by_item[r["class_assignment_item_id"]] = r
            except Exception as exc:  # noqa: BLE001
                # Đọc hỏng thì KHÔNG hiện nút — nhưng phải NÓI RA. Im lặng ở đây
                # biến "chưa đọc được" thành "em ấy chưa nộp gì": bảng trông vẫn
                # đầy đủ, còn đường vào bài tự luận thì biến mất mà không ai
                # biết vì sao (codex #940).
                stale = True
                logger.warning("[class] đọc bài tự luận hỏng asg=%s: %s", assignment_id, exc)

        # VÁ SỔ, không vá hiển thị. Lượt chốt sổ lúc nộp là best-effort và có
        # nuốt lỗi, nên một bài tự luận ĐÃ CHẤM vẫn có thể thiếu `submitted_at`.
        # Không vá thì dòng ấy hiện "chưa nộp" mà lại có nút "Xem tự luận" —
        # hai thứ mâu thuẫn trên cùng một dòng — và số đếm ở dưới đếm thiếu.
        # Bản thân bài tự luận đã chấm LÀ bằng chứng của một lượt nộp.
        for it in items:
            w = writing_by_item.get(it["id"])
            if not w:
                continue
            # Với bài nhiều phần, submission writing chỉ là MỘT phần. Điểm và
            # dấu thu bài phải do sổ hợp nhất ghi sau khi quiz/reading/listening/
            # pronunciation đều xong; bảng admin không được tự suy ngược.
            if course_is_multisection:
                continue
            if it.get("submitted_at"):
                # ĐIỀN BÙ. Đã chốt sổ nhưng ô điểm còn trống nghĩa là lượt chốt
                # trước đó KHÔNG đọc được hình dạng bộ đề nên giữ điểm lại theo
                # chiều an toàn. Với bộ đề chỉ-có-viết thì không có
                # `course_verdict` nào sẽ điền, mà cả hai đường vá đều bỏ qua
                # dòng đã có `submitted_at` — ô ấy trống VĨNH VIỄN, và cả trang
                # học viên lẫn bảng giáo viên đọc đúng cột ấy (codex #994 vòng 2).
                #
                # `mark_item_submitted` không dùng được: nó chỉ ghi khi
                # `submitted_at` còn trống. Ghi thẳng cột điểm.
                if it.get("score") is None:
                    pct = course_hand_in_score(has_mcq=has_mcq,
                                               clean=w.get("clean"), total=w.get("total"))
                    if pct is not None:
                        try:
                            res = (supabase_admin.table("class_assignment_items")
                                   .update({"score": pct}).eq("id", it["id"])
                                   .is_("score", "null").execute())
                            if res.data:
                                it["score"] = pct
                            else:
                                # Lượt ghi KHÔNG thắng: `course_verdict` đã điền
                                # ô ấy giữa lúc đọc và lúc ghi. Chép `pct` vào
                                # bản trong bộ nhớ khi ấy là bảng nói điểm bài
                                # viết trong khi sổ giữ điểm trắc nghiệm — hai
                                # thứ lệch nhau cho tới khi tải lại trang
                                # (codex #994 vòng 3). Hỏi lại sổ.
                                back = (supabase_admin.table("class_assignment_items")
                                        .select("score").eq("id", it["id"])
                                        .limit(1).execute().data) or []
                                if back:
                                    it["score"] = back[0].get("score")
                        except Exception as exc:  # noqa: BLE001
                            stale = True
                            logger.warning("[class] điền bù điểm tự luận hỏng "
                                           "item=%s: %s", it["id"], exc)
                continue
            # Bộ chỉ có phần viết: `reconcile_course_items` ở đầu hàm vừa ghi kết
            # luận và thu bài nếu đạt. Còn trống ở đây nghĩa là chưa đạt hoặc lượt
            # vá hỏng (đã bật `stale`); thu tiếp là thu nhầm bài chưa đạt (1170).
            # Bài giao chụp nhiều phần cũng vậy, kể cả khi đề nay chỉ còn một phần
            # nên `course_is_multisection` sai. Không đọc được các phần bắt buộc
            # thì không đủ căn cứ để thu.
            if (sections_shape_unknown or len(course_sections) > 1
                    or "writing" in course_sections):
                continue
            # Đóng dấu bằng GIỜ CHẤM của chính bản nộp, không phải giờ mở bảng:
            # lượt vá này chạy bất kỳ lúc nào giáo viên mở bảng, nên lấy "bây
            # giờ" sẽ ghi một bài nộp đúng hạn thành nộp TRỄ. Cùng lý do
            # `_record_class_hand_in` so với giờ phiên hoàn thành.
            when = _at(w.get("graded_at")) or datetime.now(timezone.utc)
            # MỘT luật cho cả hai đường chốt sổ. Đường kia là
            # `reconcile_course_items`; hai chỗ tự tính độ sạch bài viết thành
            # điểm của mục là hai chỗ để trôi khỏi nhau — và cái trôi ở đây xoá
            # mất kết quả trắc nghiệm mà không kêu.
            # `writing_total > 0` + `mcq_total > 0` là hình dạng bộ đề, đọc một
            # lần cho cả bảng ở trên.
            pct = course_hand_in_score(has_mcq=has_mcq,
                                       clean=w.get("clean"), total=w.get("total"))
            try:
                # `artifact_id` trỏ vào BẢN NỘP, không phải vào chính dòng mục —
                # nó là thứ nói cho mọi mặt đọc biết phải mở cái gì.
                if mark_item_submitted(
                    supabase_admin, item_id=it["id"],
                    artifact_kind="course_writing", artifact_id=w["id"],
                    score=pct, now=when,
                ):
                    # Sửa luôn dòng đang cầm trên tay: đọc lại cả bảng chỉ để
                    # lấy vài cột là một vòng gọi mạng không cần thiết.
                    it["submitted_at"] = when.isoformat()
                    it["state"] = "graded" if pct is not None else "submitted"
                    if pct is not None and it.get("score") is None:
                        it["score"] = pct
                    it["artifact_kind"] = "course_writing"
                    it["artifact_id"] = w["id"]
                else:
                    # 651 (D-785): lượt mở bảng khác vừa ghi `submitted_at` giữa
                    # lúc đọc và lúc ghi. Đọc lại đúng mục này như đoạn điền bù
                    # điểm ở trên để cả hai thân trả về đều ghi đã nộp.
                    back = (supabase_admin.table("class_assignment_items")
                            .select("submitted_at, state, score, artifact_kind, artifact_id")
                            .eq("id", it["id"])
                            .limit(1).execute().data) or []
                    if back:
                        for col in ("submitted_at", "state", "score", "artifact_kind", "artifact_id"):
                            it[col] = back[0].get(col)
            except Exception as exc:  # noqa: BLE001
                stale = True
                logger.warning("[class] vá sổ tự luận hỏng item=%s: %s", it["id"], exc)

    out = []
    for it in items:
        s = students.get(it["student_id"]) or {}
        row_left_at = left_map.get(str(it["student_id"])) if it.get("student_id") else None
        status_ = _hand_in_status(it, s, due, sealed, left_at=row_left_at)
        is_left = status_ == "left"
        course_summary = None
        if assignment.get("skill") == "course":
            try:
                course_summary = course_admin_summary(
                    it, assignment, required_sections=course_sections)
            except Exception as exc:  # noqa: BLE001
                stale = True
                logger.warning("[class] course summary shape failed item=%s: %s",
                               it.get("id"), exc)
                # Dữ liệu hỏng ở MỘT học viên không được làm sập bảng cả lớp.
                # Dựng shape rỗng an toàn rồi gắn cờ kỹ thuật có hành động rõ;
                # không gọi lại với chính payload hỏng vì lỗi pct/duration sẽ
                # ném lần hai y hệt và thoát khỏi khối except.
                course_summary = unavailable_course_admin_summary(
                    it, assignment, required_sections=course_sections)
            if is_left:
                course_summary = {**course_summary, "state": "left", "flags": [], "next_action": None}
            elif not s.get("user_id"):
                # Chưa kích hoạt = chưa từng có quyền mở bài. Đếm em ấy vào
                # "chưa mở" sẽ biến vấn đề tài khoản thành vấn đề học tập.
                course_summary = {**course_summary, "state": "no_account", "flags": []}
        flags = [] if is_left else (
            (course_summary or {}).get("flags")
            if course_summary is not None
            else flags_by_session.get(it.get("artifact_id"))
        ) or []
        _rel_row = release_by_item.get(str(it["id"]))
        _course_test_state = None
        if assignment.get("skill") == "course" and assignment.get("result_release_mode"):
            from services import course_result_release as _release_mod
            _course_test_state = _release_mod.course_test_state(
                it, assignment, [_rel_row] if _rel_row else [], now=now,
            )
        out.append({
            "student_id":   it["student_id"],
            "name":         s.get("full_name") or "",
            "student_code": s.get("student_code"),
            "status":       status_,
            "left_at":      row_left_at if is_left else None,
            "submitted_at": it.get("submitted_at"),
            "score":        it.get("score"),
            "course_test_state": _course_test_state,
            "late_minutes": None,
            "release_level": (_rel_row or {}).get("level"),
            "released_at": (_rel_row or {}).get("created_at"),
            # Cờ đi KÈM DÒNG, không nằm ở một bảng thứ hai: giáo viên đang đọc
            # danh sách này để biết ai cần mình, nên "bài của em này có vấn đề"
            # phải nằm ngay cạnh tên em ấy.
            "flags":        flags,
            "flag_level":   speaking_flags.worst(flags),
            "course_state": (course_summary or {}).get("state"),
            "next_action":  (course_summary or {}).get("next_action"),
            "completion_mode": (course_summary or {}).get("completion_mode"),
            "pass_pct":     (course_summary or {}).get("pass_pct"),
            "near_pass_pct": (course_summary or {}).get("near_pass_pct"),
            "sections_done": (course_summary or {}).get("sections_done", 0),
            "sections_total": (course_summary or {}).get("sections_total", 0),
            "missing_sections": (course_summary or {}).get("missing_sections", []),
            # Cổng thuộc bài (chỉ bài course có): đạt/chưa + số lần kiểm tra
            # lại. "Trượt 2 lần rồi mới đạt" là tín hiệu cần kèm cặp — nó phải
            # tới mắt giáo viên, không nằm im trong jsonb.
            "passed_at":    it.get("passed_at"),
            "retakes":      ((course_summary or {}).get("retakes")
                               if course_summary is not None else 0),
            # Số lượt ĐÃ XÉT. mark_item_submitted đóng dấu submitted ngay chặng
            # đầu, nên "đã nộp mà chưa passed_at" chưa chắc là trượt — có thể
            # em ấy đang làm dở. Chỉ khi đã có ít nhất một lượt xét mới được
            # nói "chưa đạt" (codex R6).
            "verdicts":     ((course_summary or {}).get("attempts")
                               if course_summary is not None else 0),
            # Đường mở thẳng bài làm: nghe audio + đọc nhận xét. Không có nó thì
            # giáo viên phải tự mò trong danh sách phiên toàn hệ thống, nên trên
            # thực tế không ai nghe bài của học viên mình cả. `artifact_kind` đi
            # kèm vì mỗi kỹ năng mở ở một trang khác — đoán từ id là đoán sai.
            "artifact_kind": it.get("artifact_kind"),
            "artifact_id":   it.get("artifact_id"),
            **listening_fields.get(it["id"], {}),
            **({"skill_drill": drill_reports[it["id"]]} if skill_drill else {}),
            "grammar_attempt_id": (grammar_attempts.get(str(it["id"])) or {}).get("id"),
            "grammar_answered": None if grammar_attempts_failed and str(it["id"]) not in grammar_attempts
                else len((grammar_attempts.get(str(it["id"])) or {}).get("answers") or {}),
            "grammar_correct": (grammar_attempts.get(str(it["id"])) or {}).get("correct_count"),
            "grammar_question_count": (grammar_attempts.get(str(it["id"])) or {}).get("question_count",
                (assignment.get("content_config") or {}).get("question_count"))
                if (assignment.get("content_config") or {}).get("assignment_type") == "grammar_lesson" else None,
            "grammar_objective_count": (grammar_attempts.get(str(it["id"])) or {}).get("objective_count"),
            "grammar_writing_count": (grammar_attempts.get(str(it["id"])) or {}).get("writing_count"),
            "grammar_writing_answered_count": (grammar_attempts.get(str(it["id"])) or {}).get("writing_answered_count"),
            # Có bài tự luận để đọc không. Chỉ hiện nút khi THẬT SỰ có — một
            # liên kết mở ra "chưa nộp gì" tệ hơn không có liên kết.
            "has_writing":   it["id"] in writing_by_item,
            # Bộ đề này CÓ phần tự luận hay không — đi theo TỪNG DÒNG chứ không
            # nằm ở một biến toàn cục của trang: bộ vẽ một dòng phải tự đủ để
            # vẽ dòng ấy. Thiếu nó thì trang không phân biệt được "bài này không
            # có phần viết" với "em ấy chưa nộp phần viết", và cả hai hiện ra
            # như nhau: một ô trống không giải thích gì.
            "writing_expected": writing_total > 0,
        })
    # Chưa nộp lên đầu: đó là danh sách việc cần làm của giáo viên.
    # Học viên đã rời lớp trước hạn xếp cuối (D-315).
    _ORDER = {"missing": 0, "pending": 1, "no-account": 2, "late": 3, "submitted": 4, "left": 5}
    out.sort(key=lambda r: (_ORDER.get(r["status"], 9), r["name"].lower()))

    result = {
        "writing_total": writing_total,
        "assignment": {
            "id": assignment_id, "title": assignment.get("title"),
            "skill": assignment.get("skill"), "due_at": assignment.get("due_at"),
        },
        "sealed": sealed,
        "students": out,
        "counts": {
            "total":     sum(1 for r in out if r["status"] != "left"),
            "submitted": sum(1 for r in out if r["status"] in ("submitted", "late")),
            "late":      sum(1 for r in out if r["status"] == "late"),
            "missing":   sum(1 for r in out if r["status"] == "missing"),
            "no_account": sum(1 for r in out if r["status"] == "no-account"),
            "left":      sum(1 for r in out if r["status"] == "left"),
            # Đếm riêng, KHÔNG cộng vào "đã nộp": một bài nộp rồi mà chấm hỏng
            # vẫn là đã nộp. Trộn hai con số sẽ khiến giáo viên tưởng em ấy chưa
            # làm bài, trong khi lỗi nằm ở phía hệ thống.
            "flagged":   sum(1 for r in out if r["flags"]),
            "passed": sum(1 for r in out if r.get("course_state") == "passed"),
            "completed": sum(1 for r in out if r.get("course_state") == "completed"),
            "timed_out": sum(1 for r in out if r.get("course_state") == "timed_out"),
            "near_pass": sum(1 for r in out if r.get("course_state") == "near_pass"),
            "retry_full": sum(1 for r in out if r.get("course_state") == "retry_full"),
            "in_progress": sum(1 for r in out if r.get("course_state") == "in_progress"),
            "untouched": sum(1 for r in out if r.get("course_state") == "untouched"),
            "awaiting_release": sum(1 for r in out if r.get("course_test_state") == "awaiting_release"),
            "released": sum(1 for r in out if r.get("course_test_state") == "released"),
            "absent": 0,
        },
    }
    if stale:
        result["homework_stale"] = True
    if sections_shape_unknown:
        result["sections_shape_unknown"] = True
    if degraded:
        result["degraded"] = degraded
    return result


def _student_course_writing_sync(cohort_id: str, assignment_id: str, student_id: str) -> dict[str, Any]:
    _require_cohort(cohort_id)

    rows = (supabase_admin.table("class_assignments")
            .select("id, cohort_id, title, skill")
            .eq("id", assignment_id).limit(1).execute().data) or []
    # Bài giao phải thuộc CHÍNH lớp trên đường dẫn — thiếu chốt này thì id của
    # một lớp khác vẫn đọc được qua đường của lớp mình.
    if not rows or rows[0].get("cohort_id") != cohort_id:
        raise HTTPException(404, "Không tìm thấy bài giao của lớp này")

    items = (supabase_admin.table("class_assignment_items")
             .select("id, student_id, mastery")
             .eq("assignment_id", assignment_id).eq("student_id", student_id)
             .limit(1).execute().data) or []
    if not items:
        raise HTTPException(404, "Học viên này không có mục trong bài giao")

    st = (supabase_admin.table("students")
          .select("id, full_name, student_code")
          .eq("id", student_id).limit(1).execute().data) or []

    all_subs = (supabase_admin.table("course_writing_submissions")
            .select("items, total, clean, model, graded_at, attempt_no")
            .eq("class_assignment_item_id", items[0]["id"])
            .execute().data) or []
    subs = _course_rows_for_attempt(
        all_subs, course_section_attempt_no(items[0]),
    )[:1]

    return {
        "student": {
            "id":   student_id,
            "name": (st[0].get("full_name") if st else "") or "",
            "code": (st[0].get("student_code") if st else None),
        },
        "assignment": {"id": assignment_id, "title": rows[0].get("title")},
        # None = CHƯA NỘP. Khác hẳn "đã nộp mà rỗng" — trang phải nói được hai
        # chuyện ấy bằng hai câu khác nhau.
        "submission": (subs[0] if subs else None),
    }


@router.get("/{cohort_id}/assignments/{assignment_id}/writing/{student_id}")
async def student_course_writing(
    cohort_id: str,
    assignment_id: str,
    student_id: str,
    authorization: str | None = Header(default=None),
):
    """Bài TỰ LUẬN của MỘT học viên trong một bài giao theo buổi.

    Dữ liệu vốn đã được ghi đủ từ lúc chấm (`course_writing_submissions.items`
    giữ nguyên văn đề, bài học viên viết, bản sửa, danh sách lỗi, đáp án mẫu) —
    thứ thiếu là một mặt ĐỌC. Trước đó giáo viên chỉ thấy MỘT con số phần trăm
    trên bảng tổng kết và không có cách nào biết em ấy viết gì, sai gì.

    Đọc theo MỤC BÀI GIAO chứ không theo (bank, học viên): giao lại cùng bộ bài
    là một lượt khác, và trộn hai lượt vào nhau sẽ cho giáo viên đọc bài của
    lần giao trước (cùng lý do mig 192).
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_student_course_writing_sync, cohort_id, assignment_id, student_id)


def _return_student_work_sync(
    cohort_id: str,
    assignment_id: str,
    student_id: str,
    actor: dict[str, Any],
) -> dict[str, Any]:
    cohort = _require_cohort(cohort_id)

    rows = (supabase_admin.table("class_assignments")
            .select("id, cohort_id, title, skill, content_id, content_config, "
                    "status, due_at, publish_at")
            .eq("id", assignment_id).limit(1).execute().data) or []
    # Bài giao phải thuộc CHÍNH lớp trên đường dẫn — thiếu chốt này thì id của
    # một lớp khác vẫn mở được qua đường của lớp mình.
    if not rows or rows[0].get("cohort_id") != cohort_id:
        raise HTTPException(404, "Không tìm thấy bài giao của lớp này")
    asg = rows[0]

    # Bước 4: lớp đã lưu trữ → 409 cohort_archived (không đọc thêm lần nào).
    # Lớp tắt kiểu cũ (archived_at IS NULL) vẫn trả bài được như hôm nay.
    _require_active_cohort(cohort)

    if not is_accepting_submissions(asg):
        raise HTTPException(
            409, "Bài giao đã quá hạn nhận bài. Dời hạn nộp trước, rồi mới trả "
                 "bài được — trả bây giờ thì em ấy viết xong vẫn không nộp được.")

    # Bước 6 (Mục 1285 · D-1685): không mở lại bài cho học viên đã rời lớp.
    # Dùng active_memberships_for_student (không dùng student_is_active_in_cohort
    # vì hàm đó nuốt lỗi đọc thành "đã rời lớp"). Lỗi đọc trả 500, không ghi gì.
    try:
        memberships = active_memberships_for_student(supabase_admin, student_id)
    except Exception as exc:  # noqa: BLE001
        logger.error("[class] return membership read failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Không kiểm tra được thành viên lớp. Vui lòng thử lại.") from None
    active_ids = {
        str(m["cohort_id"])
        for m in memberships
        if isinstance(m, dict) and m.get("cohort_id")
    }
    if str(cohort_id) in active_ids:
        still_member = True
    elif not active_ids:
        try:
            st_rows = (
                supabase_admin.table("students").select("cohort_id")
                .eq("id", student_id).limit(1).execute().data
            ) or []
        except Exception as exc:  # noqa: BLE001
            logger.error("[class] return student cohort read failed: %s", exc, exc_info=True)
            raise HTTPException(500, "Không kiểm tra được thành viên lớp. Vui lòng thử lại.") from None
        legacy_cid = (
            st_rows[0].get("cohort_id")
            if st_rows and isinstance(st_rows[0], dict)
            else None
        )
        still_member = bool(legacy_cid and str(legacy_cid) == str(cohort_id))
    else:
        still_member = False
    if not still_member:
        raise HTTPException(
            409,
            "Học viên đã rời lớp này nên không mở lại bài được. Thêm em vào lại lớp rồi trả bài.",
        )

    items = (supabase_admin.table("class_assignment_items")
             .select("id, artifact_kind, artifact_id, submitted_at")
             .eq("assignment_id", assignment_id).eq("student_id", student_id)
             .limit(1).execute().data) or []
    if not items:
        raise HTTPException(404, "Học viên này không có mục trong bài giao")
    item = items[0]

    # Chỉ bài tự luận thuần mới được trả (kiểm trong `return_item_to_student`
    # trước mọi lượt ghi), nên `clear_score=True` không bao giờ xoá điểm trắc nghiệm.
    try:
        out = return_item_to_student(
            supabase_admin,
            item_id=item["id"],
            clear_score=True,
            assignment=asg,
            expected_artifact_kind=item.get("artifact_kind"),
            expected_artifact_id=item.get("artifact_id"),
            # Lần đọc đầu chưa nộp thì gửi "": None nghĩa là không so, và bài học
            # viên vừa nộp chen vào sẽ bị trả lại nhầm.
            expected_submitted_at=item.get("submitted_at") or "",
        )
    except ReturnNotPossible as exc:
        raise HTTPException(409, str(exc))
    except Exception as exc:  # noqa: BLE001
        logger.error("[class] return student work failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi trả bài. Vui lòng thử lại.") from None

    logger.info("[class] admin trả bài lớp=%s bài giao=%s học viên=%s",
                cohort_id, assignment_id, student_id)
    # Tên học viên đọc THÊM một lượt chỉ để chép vào nhật ký. Hỏng thì thôi:
    # thiếu tên còn hơn hỏng cả lượt trả bài đã xong.
    student_name = None
    try:
        st = (supabase_admin.table("students").select("full_name")
              .eq("id", student_id).limit(1).execute().data) or []
        student_name = (st[0].get("full_name") if st else None)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[class] nhật ký: không đọc được tên học viên %s: %s",
                       student_id, exc)
    logged = log_class_action(
        supabase_admin, action="return_work", cohort_id=cohort_id, actor=actor,
        assignment_id=assignment_id, assignment_title=asg.get("title"),
        student_id=student_id, student_name=student_name,
        details={k: out.get(k) for k in
                 ("artifact_kind", "artifact_id", "score_cleared", "draft_restored")},
        at=out.get("changed_at"),
    )
    return {"returned": True, **out, "audit_logged": logged}


@router.post("/{cohort_id}/assignments/{assignment_id}/return/{student_id}")
async def return_student_work(
    cohort_id: str,
    assignment_id: str,
    student_id: str,
    authorization: str | None = Header(default=None),
):
    """TRẢ BÀI: mở lại một mục đã nộp để học viên làm tiếp.

    ── Vì sao có đường này ──────────────────────────────────────────────────
    Ngày 07/08 em Lê Ngọc Hà Linh lưu nháp lúc 08:22:02 và nộp lúc 08:22:06.
    Bốn giây — một cú bấm nhầm. Phần tự luận chỉ nộp được MỘT lần, và trong sản
    phẩm không có đường lùi: phải chạy SQL tay trên máy chủ thật mới mở lại
    được cho em ấy. Một việc sư phạm bình thường không nên cần tới đó.

    ── Ba chốt, và cả ba đều từ chối thành LỜI ─────────────────────────────
    · Quá hạn thì KHÔNG trả. `_assignment_item_for` đòi bài giao còn nhận bài,
      nên trả bài sau hạn là mở ra một khung viết bấm Nộp sẽ ăn 404 — tệ hơn cả
      không trả. Dời hạn trước đã.
    · Dạng bài chưa gỡ được bằng chứng thì KHÔNG trả (`_RETURNABLE_KINDS`).
    · Chưa nộp thì không có gì để trả.

    Điểm chỉ xoá khi CHÍNH lượt nộp ấy ghi nó — cùng một luật với lúc chốt sổ
    (`course_hand_in_score`). Bộ đề có trắc nghiệm thì điểm của mục là kết quả
    trắc nghiệm; xoá nó ở đây là xoá đúng thứ em ấy đã làm được (#994).
    """
    actor = await require_admin(authorization)
    return await asyncio.to_thread(
        _return_student_work_sync, cohort_id, assignment_id, student_id, actor,
    )


def _longest_missing_run(cells: list[dict]) -> int:
    """Quãng BỎ BÀI liên tiếp dài nhất.

    Tổng số bài bỏ không phân biệt được hai em rất khác nhau: bỏ 3 bài rải rác
    là quên, bỏ 3 bài liên tiếp là đã rời đi. Câu hỏi của giáo viên ("ba tuần
    qua em nào ĐỨT QUÃNG") hỏi đúng con số này.

    Ô "không được giao" KHÔNG cắt quãng: em không có bài để bỏ thì đó không
    phải một lần quay lại. Nhưng cũng không kéo dài quãng.
    """
    best = run = 0
    for c in cells:
        st = c.get("state")
        if st == "missing":
            run += 1
            best = max(best, run)
        elif st == "none":
            continue
        else:
            run = 0
    return best


def _listening_item_score_fields(items):
    """Read grading flags without changing the frozen class submission ledger.

    Also reads raw/max scores for Reading attempts (mục 1293 · D-1700), without
    emitting Listening-only ``score_mode`` / ``self_check_count`` keys.
    """
    from services.listening_test_grader import score_fields
    linked_listening = {str(it["artifact_id"]): it["id"] for it in items
                        if it.get("artifact_kind") == "listening_attempt" and it.get("artifact_id")}
    linked_reading = {str(it["artifact_id"]): it["id"] for it in items
                      if it.get("artifact_kind") == "reading_attempt" and it.get("artifact_id")}
    out = {}
    ids = list(linked_listening)
    for start in range(0, len(ids), _ID_CHUNK):
        for attempt in _paged(supabase_admin, "listening_test_attempts", "id,score,grading_details",
                              lambda q, chunk=ids[start:start + _ID_CHUNK]: q.in_("id", chunk)):
            fields = score_fields(attempt.get("score"), attempt.get("grading_details") or [])
            out[linked_listening[str(attempt["id"])]] = {
                "raw_score": fields["score"],
                "max_score": fields["max_score"],
                "score_mode": fields["score_mode"],
                "self_check_count": fields["self_check_count"],
            }
    reading_ids = list(linked_reading)
    for start in range(0, len(reading_ids), _ID_CHUNK):
        for attempt in _paged(supabase_admin, "reading_test_attempts", "id,score,grading_details",
                              lambda q, chunk=reading_ids[start:start + _ID_CHUNK]: q.in_("id", chunk)):
            score = attempt.get("score")
            details = attempt.get("grading_details")
            if score is None or not isinstance(details, list) or not details:
                continue
            out[linked_reading[str(attempt["id"])]] = {
                "raw_score": score,
                "max_score": len(details),
            }
    return out


def _student_work_sync(cohort_id: str, student_id: str) -> dict[str, Any]:
    _require_cohort(cohort_id)

    students = (supabase_admin.table("students")
                .select("id, full_name, student_code, user_id, cohort_id")
                .eq("id", student_id).limit(1).execute().data) or []
    if not students or not student_is_active_in_cohort(
        supabase_admin, student_id, cohort_id, students[0].get("cohort_id")
    ):
        raise HTTPException(404, "Không tìm thấy học viên trong lớp này")
    student = students[0]

    assignments = _paged(
        supabase_admin, "class_assignments",
        "id, title, skill, due_at, status, content_id, content_config, created_at",
        lambda q: q.eq("cohort_id", cohort_id),
    )
    if not assignments:
        return {"student": _student_brief(student), "items": []}

    # Vá sổ trước khi đọc, ĐÚNG bộ ba và đúng phạm vi `list_assignments` dùng.
    # Không vá thì một lượt ghi sổ hỏng biến thành "em ấy chưa làm bài", và đây
    # là màn giáo viên mở ra để kết luận đúng điều đó.
    stale = False
    asg_ids = [a["id"] for a in assignments]
    for what, fn in (
        ("speaking", lambda: reconcile_ledger_from_sessions(supabase_admin, asg_ids)),
        ("test-attempts", lambda: reconcile_test_attempts(supabase_admin, assignments)),
        ("course", lambda: reconcile_course_items(supabase_admin, asg_ids)),
    ):
        try:
            fn()
        except Exception as exc:  # noqa: BLE001
            stale = True
            logger.warning("[class] student-work reconcile failed (%s) sid=%s: %s",
                           what, student_id, exc)

    # Khoá theo bài giao là AN TOÀN, không phải phép đoán: mig 177 khai
    # `UNIQUE (assignment_id, student_id)` — mỗi em đúng một mục mỗi bài, để
    # chạy lại lượt phát bài là việc không-làm-gì chứ không phải bản sao thứ hai.
    items_by_asg: dict[str, dict] = {}
    for chunk in (asg_ids[i:i + _ID_CHUNK] for i in range(0, len(asg_ids), _ID_CHUNK)):
        for it in _paged(
            supabase_admin, "class_assignment_items",
            "id, assignment_id, student_id, submitted_at, score, state, "
            "artifact_kind, artifact_id, passed_at, mastery",
            lambda q, c=chunk: q.eq("student_id", student_id).in_("assignment_id", c),
        ):
            items_by_asg[it["assignment_id"]] = it

    listening_fields = _listening_item_score_fields(list(items_by_asg.values()))

    # Mục nào có bài TỰ LUẬN đã chấm — một lượt đọc cho cả danh sách.
    item_by_id = {it["id"]: it for it in items_by_asg.values()}
    item_ids = list(item_by_id)
    writing_items: set = set()
    for chunk in (item_ids[i:i + _ID_CHUNK] for i in range(0, len(item_ids), _ID_CHUNK)):
        try:
            for r in ((supabase_admin.table("course_writing_submissions")
                       .select("class_assignment_item_id, attempt_no")
                       .in_("class_assignment_item_id", chunk).execute().data) or []):
                iid = r.get("class_assignment_item_id")
                if iid and course_writing_row_after_return(r, item_by_id.get(iid)):
                    writing_items.add(iid)
        except Exception as exc:  # noqa: BLE001
            # Nói ra. Im lặng ở đây biến "chưa đọc được" thành "em ấy chưa nộp
            # tự luận", và đường vào bài viết biến mất mà không ai biết vì sao.
            stale = True
            logger.warning("[class] student-work đọc tự luận hỏng sid=%s: %s",
                           student_id, exc)

    now = datetime.now(timezone.utc)
    out = []
    for a in assignments:
        it = items_by_asg.get(a["id"])
        if it is None:
            # Bài giao KHÔNG có phần của em ấy: bỏ hẳn, không vẽ dòng trống.
            # Bài giao chỉ THÊM người nhận, nên thiếu mục nghĩa là em ấy vào lớp
            # sau khi bài được giao — nói "chưa nộp" ở đây là buộc tội oan.
            continue
        due = _at(a.get("due_at"))
        out.append({
            "assignment_id": a["id"],
            "title":         a.get("title"),
            "skill":         a.get("skill"),
            "due_at":        a.get("due_at"),
            # Đi kèm vì nhóm KHÔNG HẠN xếp theo nó. Không mang ra thì phép xếp
            # bên dưới đọc `None` cho mọi dòng và trở thành một lệnh rỗng —
            # xanh mà không làm gì.
            "created_at":    a.get("created_at"),
            "archived":      a.get("status") == "archived",
            "status":        _hand_in_status(it, student, due, bool(due and now > due)),
            **listening_fields.get(it["id"], {}),
            "submitted_at":  it.get("submitted_at"),
            "score":         it.get("score"),
            # `artifact_kind` đi kèm vì mỗi kỹ năng mở ở một trang khác — đoán
            # từ hình dạng id là đoán sai.
            "artifact_kind": it.get("artifact_kind"),
            "artifact_id":   it.get("artifact_id"),
            "has_writing":   it["id"] in writing_items,
            "bank_id":       a.get("content_id") if a.get("skill") == "course" else None,
            # The student-centric drawer can open the same native marking view
            # as the assignment-centric table. Carry the frozen renderer
            # identity so it does not fall back to the answer-bearing quiz API.
            "content_config": a.get("content_config") or {},
        })
    # Mới nhất lên đầu: giáo viên hỏi "gần đây em ấy làm gì". Bài KHÔNG HẠN
    # xuống cuối chứ không lẫn lên đầu.
    #
    # Tách hai nhóm rồi nối, không dùng một khoá ghép cộng `reverse=True`: khoá
    # ghép `(due_at is None, due_at)` đảo ngược sẽ đẩy nhóm không-hạn lên TRƯỚC,
    # vì `True > False` — đúng ngược ý, và là loại lỗi đọc mã không thấy.
    dated = [r for r in out if r["due_at"]]
    undated = [r for r in out if not r["due_at"]]
    dated.sort(key=lambda r: r["due_at"], reverse=True)
    # Nhóm không-hạn cũng phải MỚI TRƯỚC. Bỏ nguyên thứ tự đầu vào là xếp theo
    # `id` — `_paged` sắp theo id để cửa sổ phân trang ổn định, mà id là UUID
    # ngẫu nhiên. Một danh sách hứa "mới nhất lên đầu" mà nửa dưới xếp ngẫu
    # nhiên thì nửa dưới ấy không đọc được (codex #989 vòng 2).
    undated.sort(key=lambda r: r.get("created_at") or "", reverse=True)
    out = dated + undated

    result = {"student": _student_brief(student), "items": out}
    if stale:
        result["homework_stale"] = True
    return result


@router.get("/{cohort_id}/students/{student_id}/work")
async def student_work(
    cohort_id: str,
    student_id: str,
    authorization: str | None = Header(default=None),
):
    """Mọi bài giao của lớp mà MỘT em có phần — kèm đường mở thẳng bài đã làm.

    Vì sao cần một đường riêng thay vì gọi `tally` từng bài: giáo viên bấm vào
    tên một em để hỏi "em này đã làm gì", chứ không phải "bài này ai làm". Hỏi
    ngược bằng cách quét N bảng tổng kết là N lượt gọi mạng cho một câu hỏi,
    mỗi lượt kéo cả lớp về để lấy đúng một dòng.

    Trả về THEO BÀI GIAO, kể cả bài em ấy chưa đụng tới: "chưa làm" cũng là câu
    trả lời, và một danh sách chỉ có bài đã nộp thì không nói được em ấy đang
    thiếu gì.

    Trạng thái tính bằng `_hand_in_status` — CÙNG hàm bảng tổng kết dùng. Hai
    màn cùng nói về một em mà một màn bảo "chưa nộp", màn kia bảo "nộp trễ", là
    lỗi không kêu thành tiếng.
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_student_work_sync, cohort_id, student_id)


def _student_brief(s: dict) -> dict:
    return {
        "id": s.get("id"),
        "name": s.get("full_name") or "",
        "student_code": s.get("student_code"),
        "activated": bool(s.get("user_id")),
    }


@router.get("/{cohort_id}/speaking-daily")
async def speaking_daily_board(
    cohort_id: str,
    days: int = 21,
    authorization: str | None = Header(default=None),
):
    """Bảng tổng kết bài Speaking HẰNG NGÀY: học viên × ngày, xong hay chưa.

    Vì sao là một mặt đọc riêng chứ không phải bảng tổng kết của từng bài giao:
    lớp có bài gần như MỖI NGÀY, nên câu hỏi thật của giáo viên không phải "bài
    hôm nay ai nộp" mà là "ba tuần qua em nào đứt quãng". Trả lời được câu ấy
    bằng cách mở hai chục bảng tổng kết là không trả lời được.

    CHỈ `kind='daily'`. Bài sau buổi học có nhịp khác (hạn tính bằng ngày, một
    buổi một bài) nên xếp chung vào lưới theo ngày sẽ tạo ra những cột trống
    đọc như bỏ bài.

    Ngày là NGÀY VIỆT NAM của hạn nộp (`CLASS_TZ`), không phải ngày UTC: một
    bài hạn 19:00 giờ VN rơi vào 12:00Z — lấy ngày UTC vẫn đúng ở đây, nhưng
    hạn 07:00 sáng thì thành ngày HÔM TRƯỚC, và cả cột lệch đi một ngày.
    """
    await require_admin(authorization)
    return await run_in_threadpool(_speaking_daily_board_sync, cohort_id, days)


def _speaking_daily_board_sync(cohort_id: str, days: int) -> dict:
    _require_cohort(cohort_id)

    days = max(1, min(int(days or 21), 120))

    assignments = _paged(
        supabase_admin, "class_assignments",
        "id, title, kind, status, due_at, created_at",
        lambda q: q.eq("cohort_id", cohort_id).eq("skill", "speaking").eq("kind", "daily"),
    )
    # Đã lưu trữ thì không đếm là bỏ bài — nó bị đóng vì một quyết định của
    # giáo viên, không phải vì em ấy không làm.
    assignments = [a for a in assignments if (a.get("status") or "") != "archived"]
    if not assignments:
        return {"tasks": [], "students": [], "assignment_count": 0, "stale": False}

    def _day(a: dict) -> str | None:
        at = _at(a.get("due_at")) or _at(a.get("created_at"))
        return at.astimezone(CLASS_TZ).date().isoformat() if at else None

    dated = [(d, a) for a in assignments if (d := _day(a))]
    if not dated:
        return {"tasks": [], "students": [], "assignment_count": len(assignments),
                "stale": False}

    # Mới nhất bên phải, và chỉ giữ `days` ngày gần nhất — một lưới 200 cột
    # không đọc được, và câu hỏi là về nhịp gần đây.
    day_list = sorted({d for d, _ in dated})[-days:]
    keep = set(day_list)
    by_day: dict = {}
    for d, a in dated:
        if d in keep:
            by_day.setdefault(d, []).append(a["id"])

    # Cột là BÀI GIAO, xếp theo hạn rồi theo tên để thứ tự ổn định giữa hai lần
    # tải (hai bài cùng hạn mà đảo chỗ thì giáo viên đọc nhầm cột).
    picked = sorted(((d, a) for d, a in dated if d in keep),
                    key=lambda x: (x[0], x[1].get("due_at") or "", x[1].get("title") or ""))
    tasks = [{"id": a["id"], "title": a.get("title") or "", "day": d,
              "due_at": a.get("due_at")} for d, a in picked]
    aids = [t["id"] for t in tasks]
    keep_ids = set(aids)

    # VÁ SỔ TRƯỚC KHI ĐẾM — y như bảng tổng kết từng bài đang làm.
    #
    # Móc chốt sổ lúc hoàn thành phiên là best-effort (hỏng thì chỉ log). Đọc
    # thẳng sổ nghĩa là một phiên ĐÃ XONG vẫn hiện ✕ cho tới khi có ai đó mở
    # bảng tổng kết của đúng bài ấy — bảng này thì lại là chỗ giáo viên nhìn
    # trước, nên nó sẽ là chỗ đầu tiên nói sai (codex #931).
    stale = False
    try:
        reconcile_ledger_from_sessions(supabase_admin, aids)
    except Exception as exc:  # noqa: BLE001
        stale = True
        logger.warning("[class] daily board reconcile failed cohort=%s: %s", cohort_id, exc)

    items: list[dict] = []
    for chunk in (aids[i:i + _ID_CHUNK] for i in range(0, len(aids), _ID_CHUNK)):
        items.extend(_paged(
            supabase_admin, "class_assignment_items",
            "id, assignment_id, student_id, submitted_at, score, artifact_kind, artifact_id",
            lambda q, c=chunk: q.in_("assignment_id", c),
        ))

    sids = list({i["student_id"] for i in items if i.get("student_id")})
    students: dict = {}
    for chunk in (sids[i:i + _ID_CHUNK] for i in range(0, len(sids), _ID_CHUNK)):
        for st in _paged(supabase_admin, "students",
                         "id, full_name, student_code, user_id",
                         lambda q, c=chunk: q.in_("id", c)):
            students[st["id"]] = st

    due_of = {a["id"]: _at(a.get("due_at")) for _d, a in dated}
    now = datetime.now(timezone.utc)
    # Mục 920 · D-1192: chỉ đọc bản ghi rời lớp khi còn mục chưa nộp;
    # lỗi đọc giữ cách tính cũ và bật stale để giáo viên biết.
    left_by_student: dict[str, str] = {}
    has_unsubmitted = any(
        it["assignment_id"] in keep_ids and not _at(it.get("submitted_at"))
        for it in items
    )
    if has_unsubmitted and sids:
        try:
            left_by_student = left_memberships_for_cohort(
                supabase_admin, cohort_id, sids,
            )
        except Exception as exc:  # noqa: BLE001
            stale = True
            logger.warning("[class] daily board left-membership lookup failed cohort=%s: %s", cohort_id, exc)
    # (student, BÀI GIAO) → ô. Trước đây khoá theo NGÀY rồi gộp nhiều bài trong
    # cùng ngày thành một ô — nên một ngày giao hai bài chỉ hiện được một, và
    # một em nộp bài A mà bỏ bài B đọc thành "ngày ấy có làm". Cột nay là BÀI,
    # nên không còn phép gộp nào che mất bài thứ hai.
    cells: dict = {}
    for it in items:
        aid = it["assignment_id"]
        if aid not in keep_ids:
            continue
        sid = it["student_id"]
        sub = _at(it.get("submitted_at"))
        due = due_of.get(aid)
        reason: str | None = None
        if sub:
            state = "late" if (due and sub > due) else "done"
        elif due and now > due:
            if left_before_due(left_by_student.get(sid), due):
                state = "none"
                reason = "left"
            elif not (students.get(sid) or {}).get("user_id"):
                state = "none"
                reason = "no-account"
            else:
                state = "missing"
        else:
            state = "pending"     # chưa tới hạn — chưa phải là bỏ bài
        cell = {
            "state": state,
            "score": it.get("score"),
            "session_id": (it.get("artifact_id")
                           if it.get("artifact_kind") == "session" else None),
        }
        if reason is not None:
            cell["reason"] = reason
        cells[(sid, aid)] = cell

    rows = []
    for sid, st in students.items():
        line = [cells.get((sid, t["id"]))
                or {"state": "none", "score": None, "session_id": None}
                for t in tasks]
        graded = [c["score"] for c in line if c.get("score") is not None]
        rows.append({
            "student_id":   sid,
            "name":         st.get("full_name") or "",
            "student_code": st.get("student_code"),
            "activated":    bool(st.get("user_id")),
            "cells":        line,
            "done":         sum(1 for c in line if c["state"] in ("done", "late")),
            "missing":      sum(1 for c in line if c["state"] == "missing"),
            # Quãng đứt DÀI NHẤT — khác hẳn tổng số bài bỏ. Bỏ 3 bài rải rác là
            # một chuyện, bỏ 3 bài liên tiếp là em ấy đã rời đi.
            "streak":       _longest_missing_run(line),
            "avg_band":     round(sum(graded) / len(graded), 2) if graded else None,
        })

    # Quãng đứt dài nhất lên đầu, rồi mới tới tổng số bài bỏ — đây là danh sách
    # việc, không phải bảng xếp hạng.
    rows.sort(key=lambda r: (-r["streak"], -r["missing"], r["name"].lower()))
    return {
        "tasks": tasks,
        "students": rows,
        "assignment_count": len(tasks),
        # Nói RA khi con số có thể còn thiếu. Im lặng ở đây là để giáo viên nhắc
        # nhầm một em đã nộp.
        "stale": stale,
    }


@router.get("/{cohort_id}/speaking-performance")
async def speaking_performance(
    cohort_id: str,
    authorization: str | None = Header(default=None),
):
    """Học viên nào đang khá lên, ai đang đuối — trải CẢ hai loại bài Speaking.

    Một bảng, không phải hai. Bài hằng ngày và bài sau buổi học khác nhau ở
    nguồn đề và cách đặt hạn; còn "em này đang tiến bộ hay tụt" thì không có lý
    do gì để trả lời riêng cho từng loại. Tách ra sẽ giấu mất đúng cái so sánh
    quan trọng nhất.

    SO VỚI CHÍNH EM ẤY, không so với lớp. Một em band 5.0 đều đặn không có vấn
    đề gì; một em từ 7.0 tụt xuống 6.0 thì có — dù em thứ hai vẫn cao hơn. Xếp
    hạng trong lớp trả lời một câu hỏi khác, và ở đây nó sẽ chôn mất em thứ hai.
    """
    await require_admin(authorization)
    return await run_in_threadpool(_speaking_performance_sync, cohort_id)


def _speaking_performance_sync(cohort_id: str) -> dict:
    _require_cohort(cohort_id)

    assignments = _paged(
        supabase_admin, "class_assignments",
        "id, title, kind, status, due_at, created_at",
        lambda q: q.eq("cohort_id", cohort_id).eq("skill", "speaking"),
    )
    if not assignments:
        return {"items": [], "assignment_count": 0, "stale": False}

    # Cũ → mới. Nhịp học là một chuỗi thời gian, nên mọi thứ dưới đây phụ thuộc
    # vào thứ tự này đúng.
    assignments.sort(key=lambda a: (a.get("due_at") or a.get("created_at") or ""))
    order = {a["id"]: i for i, a in enumerate(assignments)}
    due_of = {a["id"]: _at(a.get("due_at")) for a in assignments}
    # Bài đã LƯU TRỮ không đếm vào "trễ / bỏ bài".
    #
    # Lưu trữ là cách đóng một bài giao khi xoá đã bị chặn (đã có người nộp) —
    # giao nhầm, đổi kế hoạch, lớp nghỉ. Đếm những em còn lại là "bỏ bài" ở đó là
    # trách các em vì một quyết định của giáo viên, và đủ hai lần như vậy thì cờ
    # "đang đuối" nổ oan.
    #
    # Nhưng bài ĐÃ NỘP trong một bài giao đã lưu trữ vẫn là việc thật các em đã
    # làm, nên ĐIỂM vẫn được tính. Chỉ bỏ phần trạng thái trễ/thiếu.
    archived = {a["id"] for a in assignments if (a.get("status") or "") == "archived"}

    aids = [a["id"] for a in assignments]
    # Mục 919 · D-1191: đối chiếu phiên Speaking đã xong trước khi đọc mục,
    # hàm này đã chạy trên luồng phụ nên gọi thẳng.
    stale = False
    try:
        reconcile_ledger_from_sessions(supabase_admin, aids)
    except Exception as exc:  # noqa: BLE001
        stale = True
        logger.warning("[class] performance board reconcile failed cohort=%s: %s", cohort_id, exc)

    items: list[dict] = []
    for chunk in (aids[i:i + _ID_CHUNK] for i in range(0, len(aids), _ID_CHUNK)):
        items.extend(_paged(
            supabase_admin, "class_assignment_items",
            "id, assignment_id, student_id, submitted_at, score, artifact_id, artifact_kind",
            lambda q, c=chunk: q.in_("assignment_id", c),
        ))
    if not items:
        return {"items": [], "assignment_count": len(assignments), "stale": stale}

    sids = list({i["student_id"] for i in items if i.get("student_id")})
    students: dict = {}
    for chunk in (sids[i:i + _ID_CHUNK] for i in range(0, len(sids), _ID_CHUNK)):
        for s in _paged(supabase_admin, "students",
                        "id, full_name, student_code, user_id",
                        lambda q, c=chunk: q.in_("id", c)):
            students[s["id"]] = s

    flags_by_session = _response_flags_for(items)

    # Mục 920 · D-1192: chỉ đọc bản ghi rời lớp khi còn mục chưa nộp;
    # lỗi đọc giữ cách tính cũ và bật stale.
    left_by_student: dict[str, str] = {}
    has_unsubmitted = any(not _at(it.get("submitted_at")) for it in items)
    if has_unsubmitted and sids:
        try:
            left_by_student = left_memberships_for_cohort(
                supabase_admin, cohort_id, sids,
            )
        except Exception as exc:  # noqa: BLE001
            stale = True
            logger.warning("[class] performance board left-membership lookup failed cohort=%s: %s", cohort_id, exc)

    now = datetime.now(timezone.utc)
    by_student: dict = {}
    for it in items:
        by_student.setdefault(it["student_id"], []).append(it)

    out = []
    for sid, rows in by_student.items():
        s = students.get(sid) or {}
        rows.sort(key=lambda r: order.get(r["assignment_id"], 0))

        bands, states, broken = [], [], []
        for r in rows:
            due = due_of.get(r["assignment_id"])
            sub = _at(r.get("submitted_at"))
            if sub:
                late = bool(due and sub > due) and r["assignment_id"] not in archived
                states.append("late" if late else "submitted")
                # `assignments` đã lọc skill='speaking' ở truy vấn đầu hàm, nên
                # score ở đây LUÔN là band — điểm % của bài course không có
                # đường vào. Nới bộ lọc skill ấy thì phải lọc lại ở đây, vì
                # flag_student tính median band và một điểm 85 sẽ làm nó nổ.
                if r.get("score") is not None:
                    bands.append(float(r["score"]))
            elif r["assignment_id"] in archived:
                states.append("pending")     # xem ghi chú `archived` ở trên
            elif due and now > due:
                if left_before_due(left_by_student.get(sid), due) or not s.get("user_id"):
                    states.append("pending")
                else:
                    states.append("missing")
            else:
                # Chưa tới hạn thì CHƯA phải là bỏ bài. Đếm nó vào sẽ gắn cờ cho
                # cả những em đang còn thời gian làm.
                states.append("pending")
            broken.extend(flags_by_session.get(r.get("artifact_id")) or [])

        # Cờ sư phạm không áp cho em chưa kích hoạt tài khoản: em ấy CHƯA TỪNG
        # thấy bài nào, nên "bỏ bài" là nói sai về em.
        person = (speaking_flags.flag_student(
            submitted_bands=bands,
            recent_states=[st for st in states if st != "pending"])
            if s.get("user_id") else [])

        # Hai họ cờ GIỮ RIÊNG. Một bên là "sửa dữ liệu", một bên là "nhắn cho
        # em ấy" — gộp lại thì đọc xong không biết làm gì.
        all_flags = person + broken
        out.append({
            "student_id":   sid,
            "name":         s.get("full_name") or "",
            "student_code": s.get("student_code"),
            "activated":    bool(s.get("user_id")),
            "assigned":     len(rows),
            "submitted":    sum(1 for st in states if st in ("submitted", "late")),
            "late":         sum(1 for st in states if st == "late"),
            "missing":      sum(1 for st in states if st == "missing"),
            "bands":        bands,
            "latest_band":  bands[-1] if bands else None,
            "avg_band":     round(sum(bands) / len(bands), 2) if bands else None,
            "student_flags": person,
            "work_flags":    broken,
            "flag_level":    speaking_flags.worst(all_flags),
        })

    # Ai cần chú ý lên đầu — đây là danh sách việc, không phải bảng xếp hạng.
    _LEVEL = {"high": 0, "medium": 1, None: 2}
    out.sort(key=lambda r: (_LEVEL.get(r["flag_level"], 2),
                            -(r["missing"] + r["late"]), r["name"].lower()))
    return {
        "items": out,
        "assignment_count": len(assignments),
        "kinds": sorted({(a.get("kind") or "daily") for a in assignments}),
        "stale": stale,
    }


def _require_course_five(cohort_id: str) -> None:
    course_id = _cohort_course_id(cohort_id)
    rows = (supabase_admin.table("courses").select("code")
            .eq("id", course_id).limit(1).execute().data) or []
    if not rows or rows[0].get("code") != "C5":
        raise HTTPException(400, "Bài Grammar MASTER30 chỉ giao cho lớp Course 5.")


def _grammar_give_fingerprint(body: AssignmentCreate) -> str:
    intent = {
        "lesson_id": body.grammar_lesson_id,
        "title": body.title.strip(),
        "due_date": body.due_date,
        "due_time": body.due_time or "19:00",
        "instructions": body.instructions or "",
        "student_ids": sorted(set(body.student_ids)) if body.student_ids is not None else None,
    }
    raw = json.dumps(intent, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _course_give_fingerprint(body: AssignmentCreate) -> str:
    """Ý định của một lần giao Bộ bài tập: toàn bộ thân lệnh trừ mã yêu cầu."""
    intent = body.model_dump(mode="json", exclude={"give_request_id"})
    raw = json.dumps(intent, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _existing_grammar_give(cohort_id: str, request_id: str, fingerprint: str,
                           skill: str = "grammar") -> dict | None:
    """Biên nhận của lần giao đã ghi với cùng mã yêu cầu (retry sau khi mất phản hồi).

    Dùng cho bài Grammar lẻ và — từ khi Bộ bài tập giao lại được — cho
    skill='course': giao lại CÓ CHỦ Ý mang một mã mới, còn bấm lại cùng thao tác
    mang lại đúng mã cũ và chỉ nhận lại biên nhận, không tạo bài thứ hai.
    """
    rows = (supabase_admin.table("class_assignments").select("*")
            .eq("cohort_id", cohort_id)
            .contains("content_config", {"give_request_id": request_id})
            .limit(1).execute().data) or []
    if not rows:
        return None
    assignment = rows[0]
    cfg = assignment.get("content_config") or {}
    same_kind = (assignment.get("skill") == skill if skill != "grammar" else (
        assignment.get("skill") == "grammar"
        and cfg.get("assignment_type") == "grammar_lesson"))
    if not same_kind or cfg.get("give_fingerprint") != fingerprint:
        raise HTTPException(409, "Mã yêu cầu này đã dùng cho nội dung khác.")
    items = _paged(
        supabase_admin, "class_assignment_items", "id, student_id",
        lambda q: q.eq("assignment_id", assignment["id"]),
    )
    student_ids = [row["student_id"] for row in items]
    students = []
    for offset in range(0, len(student_ids), _ID_CHUNK):
        students.extend(_paged(
            supabase_admin, "students", "id, user_id",
            lambda q, ids=student_ids[offset:offset + _ID_CHUNK]: q.in_("id", ids),
        ))
    missing_accounts = sum(row.get("user_id") is None for row in students)
    return {**assignment, "student_count": len(items), "unactivated_count": missing_accounts,
            "replayed": True}


def _prepare_assigned_listening_dictation(content_id: str, required: bool) -> dict:
    from routers.listening import _dictation_units_for_content
    from services.listening_drill_homework import require_homework_schema

    require_homework_schema(supabase_admin)
    sections = _paged(supabase_admin, "listening_content", "id,section_num,transcript,metadata",
                      lambda q: q.eq("test_id", content_id))
    usable = sorted({row["section_num"] for row in sections if _dictation_units_for_content(row)})
    if not usable or (required and len(usable) != len(sections)):
        raise HTTPException(422, "Bài chưa có transcript dùng được cho phần chép chính tả.")
    return {"dictation_required": required, "sections": usable}


def _prepare_listening_drill(test: dict, content_id: str, required: bool) -> dict:
    from routers.listening import _dictation_units_for_content, _practice_exercise_payloads
    from services.listening_drill_homework import public_drill, require_homework_schema
    from services.listening_test_grader import collect_answer_key

    if not public_drill(test):
        raise HTTPException(422, "Chỉ giao bài luyện kỹ năng đang mở trong thư viện chung.")
    require_homework_schema(supabase_admin)
    # The published test is the delivery gate. Older imported drills can
    # still have draft-labelled descendants, which the public player and
    # its grader already load through this parent.
    key = collect_answer_key(_practice_exercise_payloads(content_id))
    if not key or any(not row.get("answer") for row in key):
        raise HTTPException(422, "Bài luyện kỹ năng chưa có đáp án chấm hợp lệ.")
    sections = _paged(supabase_admin, "listening_content", "id,section_num,transcript,metadata",
                      lambda q: q.eq("test_id", content_id))
    dictation_sections = sorted({row["section_num"] for row in sections if _dictation_units_for_content(row)})
    if required and (not sections or len(dictation_sections) != len(sections)):
        raise HTTPException(422, "Bài chưa có transcript dùng được cho mọi phần.")
    return {
        "dictation_required": required, "sections": dictation_sections,
    }


def _release_patch_for(body: AssignmentCreate) -> dict:
    """Release columns of a course test, checked before anything is written."""
    if body.opens_at is not None or body.late_until is not None:
        # COURSETESTRELEASE-0082 wave 1: nothing enforces either time yet.
        raise HTTPException(400, "Giờ mở bài và hạn nộp trễ chưa được hỗ trợ.")
    expected_at = _parse_iso_utc(body.release_expected_at)
    if body.result_release_mode is None:
        if body.release_default_level is not None or expected_at is not None:
            raise HTTPException(400, "Hãy chọn chế độ công bố điểm trước.")
        return {}
    if body.skill != "course" or body.completion_mode != "single_attempt":
        raise HTTPException(
            400,
            "Chế độ công bố điểm chỉ áp dụng cho bài kiểm tra khoá học làm một lượt (single_attempt).",
        )
    return {
        "result_release_mode": body.result_release_mode,
        "release_default_level": body.release_default_level,
        "release_expected_at": expected_at.isoformat() if expected_at else None,
    }


def _finish_release_give_sync(result: dict, release_patch: dict) -> dict:
    """Set the release mode and publish in one write.

    The give is created as a draft, so a failure here leaves a test no learner
    can open rather than one that shows results at once. Repeating the request
    with the same key finds the draft and finishes it.
    """
    if not release_patch or result.get("status") != "draft":
        return result
    patch = {**release_patch, "status": "published"}
    try:
        saved = (
            supabase_admin.table("class_assignments").update(patch)
            .eq("id", result["id"]).eq("status", "draft").execute()
        ).data
        if not saved:
            saved = (
                supabase_admin.table("class_assignments").select("*")
                .eq("id", result["id"]).neq("status", "draft").limit(1).execute()
            ).data
        if not saved:
            raise RuntimeError("release give is still a draft")
    except Exception as exc:  # noqa: BLE001
        class_archive_service.raise_if_cohort_archived(exc)
        logger.error("[class] persist release mode failed asg=%s: %s", result["id"], exc, exc_info=True)
        raise HTTPException(
            500, "Bài đã tạo ở dạng nháp, học viên chưa thấy. Hãy bấm giao lại để hoàn tất.",
        ) from None
    return {**result, **saved[0]}


async def _finish_release_give(result: dict, release_patch: dict) -> dict:
    return await asyncio.to_thread(_finish_release_give_sync, result, release_patch)


_give_locks: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, weakref.WeakValueDictionary[str, asyncio.Lock]
] = weakref.WeakKeyDictionary()
_inflight_give_tasks: set[asyncio.Task] = set()


def _cohort_give_lock(cohort_id: str) -> asyncio.Lock:
    """Serialize assignment creation per cohort in-process (CLASS-GIVE-OFFLOOP-1).

    Before moving create_assignment off the event loop, the duplicate check and
    the insert had no await between them. Holding this lock from preflight
    through create_class_assignment preserves that exclusion for speaking
    topics, speaking lesson sets, and course banks without give_request_id.
    """
    try:
        key = str(UUID(str(cohort_id)))
    except (ValueError, AttributeError, TypeError):
        key = str(cohort_id).lower()
    loop = asyncio.get_running_loop()
    per_cohort = _give_locks.get(loop)
    if per_cohort is None:
        per_cohort = _give_locks[loop] = weakref.WeakValueDictionary()
    lock = per_cohort.get(key)
    if lock is None:
        lock = per_cohort[key] = asyncio.Lock()
    return lock


def _create_assignment_sync(cohort_id: str, body: AssignmentCreate, admin: dict[str, Any]) -> dict[str, Any]:
    cohort = _require_cohort(cohort_id)
    release_patch = _release_patch_for(body)

    course_give = body.skill == "course" and body.kind == "daily"
    # Bài khoá, ngữ pháp lẻ (có chỉ mục duy nhất) và mọi bài Speaking, Reading,
    # Listening: bấm lại cùng thao tác mang cùng mã thì nhận lại biên nhận cũ.
    give_id = str(body.give_request_id) if body.give_request_id else None
    fingerprint = None
    if give_id:
        if not body.grammar_lesson_id:
            fingerprint = _course_give_fingerprint(body)
        else:
            _require_course_five(cohort_id)
            fingerprint = _grammar_give_fingerprint(body)
        if not body.grammar_lesson_id:
            replay = _existing_grammar_give(cohort_id, give_id, fingerprint, body.skill)
        else:
            replay = _existing_grammar_give(cohort_id, give_id, fingerprint)
        if replay:
            # A give that completed before the archive replays its receipt (FR-003).
            return _finish_release_give_sync(replay, release_patch)
    _require_active_cohort(cohort)
    assigned_dictation = (body.kind == "daily" and body.skill == "listening"
                          and body.delivery_mode == "assigned_practice" and not body.listening_skill_drill)
    if body.dictation_mode != "none" and not assigned_dictation:
        raise HTTPException(422, "Chép chính tả chỉ dùng cho đề Listening giao theo cách “Chỉ học viên được giao”.")
    if body.dictation_required and not body.listening_skill_drill:
        raise HTTPException(422, "Chỉ bài luyện kỹ năng Listening hỗ trợ chép chính tả bắt buộc.")
    if body.listening_skill_drill and (body.kind != "daily" or body.skill != "listening"
                                     or body.delivery_mode != "standard"):
        raise HTTPException(422, "Bài luyện kỹ năng phải dùng chế độ thư viện chung.")

    if body.kind != "lesson":
        try:
            pre_due_time = parse_due_time(body.due_time)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        try:
            compose_due_at(body.due_date, pre_due_time)
        except InvalidDueYearError as exc:
            raise HTTPException(422, str(exc)) from exc
        except ValueError:
            raise HTTPException(
                422,
                f"Ngày hạn không hợp lệ: {clip_user_value(body.due_date)!r} (cần dạng YYYY-MM-DD)",
            )

    content_id = None
    due_date = body.due_date
    if body.kind == "lesson":
        content_id, content_config = _resolve_speaking_lesson_set(cohort_id, body)
        due_date = _due_date_from_days(body.due_days)
    elif body.skill == "course":
        content_id, content_config = _resolve_course_bank(cohort_id, body)
    elif body.skill == "speaking":
        content_id, content_config = _resolve_speaking_topic(cohort_id, body)
    elif body.skill == "grammar":
        if body.grammar_lesson_id:
            from services import grammar_lesson_service
            content_id, content_config = grammar_lesson_service.prepare_assignment(
                body.grammar_lesson_id
            )
            content_config.update({"give_request_id": give_id,
                                   "give_fingerprint": fingerprint})
        else:
            from services import runtime_flags
            if not runtime_flags.is_enabled("master30_grammar_diagnostic", default=False):
                raise HTTPException(503, "MASTER30 Grammar Diagnostic đang tạm khóa.")
            active = (
                supabase_admin.table("grammar_content_releases")
                .select("id, validation").eq("status", "active").limit(1).execute().data
            ) or []
            if not active or not bool((active[0].get("validation") or {}).get("passed")):
                raise HTTPException(503, "Nội dung Grammar Diagnostic chưa sẵn sàng.")
            content_config = {
                "test_title": (
                    "Quick Grammar Check-up · 28 câu" if body.grammar_length == "QUICK"
                    else "Full Grammar Diagnostic · tối đa 54 câu"
                ),
                "test_length": body.grammar_length,
                "mode": body.grammar_mode,
                "module": body.grammar_module,
                "release_id": active[0]["id"],
                "scoring": "objective_rules_based",
                "productive_scoring": "teacher_assignment_only",
            }
    else:
        # The paper must exist and be published before it is given: assigning an
        # unpublished or deleted test hands students a task that opens to an
        # error, and the ledger would still count them as owing it.
        table = _TEST_SKILLS[body.skill]
        cols = "id, title, status, exam_only, is_public, public_practice_enabled"
        if body.skill == "listening":
            # Published is not the same as playable: a test whose assembled
            # audio was cleared (section audio replaced) still reads published,
            # but the student endpoint answers 422 "chưa có audio sẵn sàng".
            cols += (", full_audio_storage_path, assembled_audio_storage_path, "
                     "content_package_id, scoring_policy, programme_id, metadata")
            if body.listening_skill_drill:
                cols += ", test_type"
        rows = (
            supabase_admin.table(table).select(cols)
            .eq("id", body.content_id).limit(1).execute().data
        ) or []
        if not rows:
            raise HTTPException(404, "Không tìm thấy đề này.")
        if body.skill == "listening" and blackeye.is_blackeye(rows[0]):
            blackeye.assignment_seam()
        if (rows[0].get("status") or "") != "published":
            raise HTTPException(400, "Đề này chưa xuất bản — hãy xuất bản trước khi giao.")
        if (body.skill == "listening"
                and rows[0].get("content_package_id")
                and rows[0].get("scoring_policy") == "report_only"):
            # Programme forms use the standalone learner flow. The class
            # player cannot create a linked attempt for them; accepting the
            # assignment would leave every recipient with impossible homework.
            raise HTTPException(
                400,
                "Bài trong chương trình Luyện nghe hiện chưa hỗ trợ giao qua lớp. "
                "Hãy chọn một đề nghe thông thường.",
            )
        private_paper = (
            not bool(rows[0].get("is_public"))
            if "is_public" in rows[0]
            else bool(rows[0].get("exam_only"))
            and not bool(rows[0].get("public_practice_enabled"))
        )
        if private_paper and body.delivery_mode != "assigned_practice":
            # Private papers answer 404 without an item-scoped entitlement.
            # Published is not the same as openable, and the ledger would count
            # the class as owing a paper none of them can reach.
            raise HTTPException(
                400,
                "Đề này ở kho kỳ thi. Ở mục “Ai được mở đề?”, chọn “Chỉ học viên được giao”.",
            )
        from services import mock_correction_service
        try:
            if body.delivery_mode == "assigned_practice":
                mock_correction_service.assert_scored_paper_ready(
                    body.skill, rows[0]["id"], db=supabase_admin
                )
        except mock_correction_service.CorrectionError as exc:
            raise HTTPException(400, str(exc)) from exc
        if body.skill == "listening" and not (
            rows[0].get("assembled_audio_storage_path")
            or rows[0].get("full_audio_storage_path")
        ):
            raise HTTPException(
                400,
                "Đề nghe này chưa có audio sẵn sàng — không giao được.",
            )
        content_id = body.content_id
        content_config = {
            "test_title": rows[0].get("title"),
            # A class-linked attempt is admitted only through `assigned_practice`,
            # even on a public paper (attempt trigger, mig 306/316). `standard`
            # says which papers may be given, checked above; storing it would
            # leave every recipient with a Start button that answers 404.
            "delivery_mode": "assigned_practice",
            "correction_policy": {
                "web_explanation_mode": body.web_explanation_mode,
                "post_test_capture_required": body.post_test_capture_required,
                "content_version": body.web_explanation_content_version,
            },
        }

    if give_id and not body.grammar_lesson_id:
        content_config.update({"give_request_id": give_id, "give_fingerprint": fingerprint})

    if body.listening_skill_drill:
        content_config["skill_drill"] = _prepare_listening_drill(
            rows[0], content_id, body.dictation_required)
        # The attempt trigger requires class-linked admission even for a
        # public paper. This setting only scopes the give, not the paper.
        content_config["delivery_mode"] = "assigned_practice"

    if assigned_dictation and body.dictation_mode != "none":
        content_config["skill_drill"] = _prepare_assigned_listening_dictation(
            content_id, body.dictation_mode == "required")

    try:
        result = create_class_assignment(
            supabase_admin,
            cohort_id=cohort_id,
            skill=body.skill,
            title=body.title,
            assigned_by=admin["id"],
            lesson_id=body.lesson_id,
            content_id=content_id,
            content_config=content_config,
            due_date=due_date,
            due_time=parse_due_time(body.due_time),
            instructions=body.instructions,
            kind=body.kind,
            student_ids=body.student_ids,
            # The scoped RPC adds this warehouse mapping in the SAME database
            # transaction as the assignment and recipient fan-out. A failed
            # give therefore cannot leave a misleading scope-only association.
            exam_scope_kind=(body.skill if body.skill in _TEST_SKILLS else None),
            # Invisible to learners until its release mode is on the row.
            **({"status": "draft"} if release_patch else {}),
        )
    except EmptyRosterError as exc:
        # Raised BEFORE anything is inserted, so no orphan give is left behind.
        raise HTTPException(400, str(exc))
    except CourseBankChangedError as exc:
        raise HTTPException(409, str(exc))
    except ExplanationApprovalError as exc:
        # The approval, scope and assignment are one RPC transaction, so this
        # response also guarantees no explanation state or audit event changed.
        raise HTTPException(400, str(exc))
    except Exception as exc:
        if give_id and "uq_grammar_lesson_give_request" in str(exc):
            replay = _existing_grammar_give(cohort_id, give_id, fingerprint)
            if replay:
                return _finish_release_give_sync(replay, release_patch)
        if give_id and course_give and "uq_course_give_request" in str(exc):
            # Migration 509: the same course give was still in flight when this
            # one inserted. The winner has committed; answer with its receipt.
            replay = _existing_grammar_give(cohort_id, give_id, fingerprint, "course")
            if replay:
                return _finish_release_give_sync(replay, release_patch)
        # Migration 337 guard: the class was archived after the check above.
        class_archive_service.raise_if_cohort_archived(exc)
        logger.error("[class] create assignment failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi giao bài. Vui lòng thử lại.") from None

    result = _finish_release_give_sync(result, release_patch)
    return result


# ── COURSETESTRELEASE-0082 (G11-T23): release-mode, release, release-schedule ─


class ReleaseModeBody(BaseModel):
    mode: Literal["immediate", "teacher_release"]
    default_level: Optional[Literal["score", "score_correctness", "full"]] = None
    expected_at: Optional[str] = None


class ReleaseBody(BaseModel):
    student_ids: Optional[list[str]] = None
    level: str
    note: Optional[str] = Field(default=None, max_length=2000)
    request_key: str = Field(min_length=1, max_length=200)


class ReleaseScheduleBody(BaseModel):
    at: Optional[str] = None
    level: Optional[Literal["score", "score_correctness", "full"]] = None


def _require_staff_release_assignment(cohort_id: str, assignment_id: str) -> dict:
    rows = (
        supabase_admin.table("class_assignments")
        .select(
            "id, cohort_id, skill, content_config, result_release_mode, "
            "release_default_level, release_expected_at, "
            "release_scheduled_at, release_schedule_level"
        )
        .eq("id", assignment_id)
        .eq("cohort_id", cohort_id)
        .limit(1)
        .execute().data
    ) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    return rows[0]


def _parse_iso_utc(raw: str | None) -> Optional[datetime]:
    if not raw or not str(raw).strip():
        return None
    try:
        dt = datetime.fromisoformat(str(raw).strip().replace("Z", "+00:00"))
    except ValueError as exc:
        raise HTTPException(422, "Thời gian không hợp lệ.") from exc
    return dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt.astimezone(timezone.utc)


def _assert_scheduler_heartbeat_fresh(now: datetime) -> None:
    from config import settings
    max_age = int(getattr(settings, "COURSE_RELEASE_JOB_MAX_AGE_SECONDS", 900) or 900)
    try:
        rows = (
            supabase_admin.table("course_release_job_heartbeat")
            .select("last_run_at")
            .eq("job", "course_release_schedule")
            .limit(1)
            .execute().data
        ) or []
    except Exception as exc:  # noqa: BLE001
        logger.warning("[course-release] heartbeat read failed: %s", exc)
        raise HTTPException(
            409, {"code": "scheduler_not_running", "message": "Dịch vụ hẹn giờ công bố chưa hoạt động."},
        ) from exc
    last = _parse_iso_utc(rows[0].get("last_run_at")) if rows else None
    if last is None or (now - last).total_seconds() > max_age:
        raise HTTPException(
            409, {"code": "scheduler_not_running", "message": "Dịch vụ hẹn giờ công bố chưa hoạt động."},
        )


_release_mode_locks: dict[str, list] = {}
_release_mode_locks_guard = threading.Lock()


@contextmanager
def _release_mode_lock(assignment_id: str):
    """Per-assignment ref-counted threading lock, auto-cleaned when no waiter remains."""
    with _release_mode_locks_guard:
        entry = _release_mode_locks.setdefault(assignment_id, [threading.Lock(), 0])
        entry[1] += 1
    try:
        with entry[0]:
            yield
    finally:
        with _release_mode_locks_guard:
            entry[1] -= 1
            if not entry[1]:
                del _release_mode_locks[assignment_id]


def _set_release_mode_sync(
    cohort_id: str,
    assignment_id: str,
    body: ReleaseModeBody,
    actor_user_id: str,
) -> dict:
    """Serialize read-merge-RPC so concurrent PATCHes cannot clobber omitted fields."""
    with _release_mode_lock(str(assignment_id)):
        existing = _require_staff_release_assignment(cohort_id, assignment_id)
        # M11: preserve omitted optional fields instead of overwriting with NULL.
        fields_set = getattr(body, "model_fields_set", set())
        default_level = (
            body.default_level if "default_level" in fields_set
            else existing.get("release_default_level")
        )
        expected_at = (
            (_parse_iso_utc(body.expected_at).isoformat() if body.expected_at is not None else None)
            if "expected_at" in fields_set
            else existing.get("release_expected_at")
        )
        try:
            resp = supabase_admin.rpc(
                "fn_course_release_mode_set",
                {
                    "p_actor_user_id": actor_user_id,
                    "p_assignment_id": assignment_id,
                    "p_mode": body.mode,
                    "p_default_level": default_level,
                    "p_expected_at": expected_at,
                },
            ).execute()
            data = resp.data if isinstance(resp.data, dict) else {}
        except Exception as exc:  # noqa: BLE001
            logger.error("[course-release] mode set RPC failed asg=%s: %s", assignment_id, exc, exc_info=True)
            raise HTTPException(500, "Không đổi được chế độ công bố.") from None
    status = data.get("status")
    if status == "not_found":
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    if status == "not_eligible":
        raise HTTPException(400, "Chế độ công bố điểm chỉ áp dụng cho bài kiểm tra single_attempt.")
    if status == "locked":
        raise HTTPException(409, {"code": "release_mode_locked", "message": "Đã có học viên nộp bài nên không đổi được chế độ công bố."})
    return {"assignment": data.get("assignment")}


@router.patch("/{cohort_id}/assignments/{assignment_id}/release-mode")
async def set_assignment_release_mode(
    cohort_id: str,
    assignment_id: str,
    body: ReleaseModeBody,
    authorization: str | None = Header(default=None),
):
    from services.staff_scope import resolve_staff_scope
    scope = await resolve_staff_scope(authorization)
    scope.assert_cohort(cohort_id)
    return await run_in_threadpool(_set_release_mode_sync, cohort_id, assignment_id, body, scope.user_id)


@router.post("/{cohort_id}/assignments/{assignment_id}/release")
async def release_assignment_results(
    cohort_id: str,
    assignment_id: str,
    body: ReleaseBody,
    authorization: str | None = Header(default=None),
):
    from services.staff_scope import resolve_staff_scope
    scope = await resolve_staff_scope(authorization)
    scope.assert_cohort(cohort_id)
    if body.level not in ("score", "score_correctness", "full"):
        raise HTTPException(422, {"code": "invalid_level", "message": "Mức công bố không hợp lệ."})
    await run_in_threadpool(_require_staff_release_assignment, cohort_id, assignment_id)
    source = "manual_learner" if body.student_ids is not None else "manual_class"
    try:
        resp = await run_in_threadpool(
            lambda: supabase_admin.rpc(
                "fn_course_result_release",
                {
                    "p_actor_user_id": scope.user_id,
                    "p_assignment_id": assignment_id,
                    "p_student_ids": body.student_ids,
                    "p_level": body.level,
                    "p_note": body.note,
                    "p_request_key": body.request_key,
                    "p_source": source,
                    "p_cutoff_at": None,
                },
            ).execute(),
        )
        data = resp.data if isinstance(resp.data, dict) else {}
    except Exception as exc:  # noqa: BLE001
        logger.error("[course-release] release RPC failed asg=%s: %s", assignment_id, exc, exc_info=True)
        raise HTTPException(500, "Không công bố được kết quả.") from None
    status = data.get("status")
    if status == "not_found":
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    if status == "not_release_mode":
        raise HTTPException(409, {"code": "not_release_mode", "message": "Bài này không dùng chế độ giáo viên công bố."})
    return {
        "released": int(data.get("released") or 0),
        "upgraded": int(data.get("upgraded") or 0),
        "skipped_not_submitted": int(data.get("skipped_not_submitted") or 0),
        "skipped_same_or_higher": int(data.get("skipped_same_or_higher") or 0),
        "skipped_not_in_class": int(data.get("skipped_not_in_class") or 0),
    }


@router.patch("/{cohort_id}/assignments/{assignment_id}/release-schedule")
async def schedule_assignment_release(
    cohort_id: str,
    assignment_id: str,
    body: ReleaseScheduleBody,
    authorization: str | None = Header(default=None),
):
    from services.staff_scope import resolve_staff_scope
    scope = await resolve_staff_scope(authorization)
    scope.assert_cohort(cohort_id)
    await run_in_threadpool(_require_staff_release_assignment, cohort_id, assignment_id)
    now = datetime.now(timezone.utc)
    if body.at is not None:
        parsed_at = _parse_iso_utc(body.at)
        if parsed_at is None or parsed_at <= now:
            raise HTTPException(422, {"code": "scheduled_in_past", "message": "Giờ hẹn công bố phải nằm trong tương lai."})
        if body.level not in ("score", "score_correctness", "full"):
            raise HTTPException(422, {"code": "invalid_level", "message": "Mức công bố không hợp lệ."})
        await run_in_threadpool(_assert_scheduler_heartbeat_fresh, now)
        at_arg = parsed_at.isoformat()
    else:
        at_arg = None
    try:
        resp = await run_in_threadpool(
            lambda: supabase_admin.rpc(
                "fn_course_result_schedule",
                {
                    "p_actor_user_id": scope.user_id,
                    "p_assignment_id": assignment_id,
                    "p_at": at_arg,
                    "p_level": body.level,
                },
            ).execute(),
        )
        data = resp.data if isinstance(resp.data, dict) else {}
    except Exception as exc:  # noqa: BLE001
        logger.error("[course-release] schedule RPC failed asg=%s: %s", assignment_id, exc, exc_info=True)
        raise HTTPException(500, "Không cập nhật được lịch công bố.") from None
    status = data.get("status")
    if status == "not_found":
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    if status == "not_release_mode":
        raise HTTPException(409, {"code": "not_release_mode", "message": "Bài này không dùng chế độ giáo viên công bố."})
    if status == "in_past":
        raise HTTPException(422, {"code": "scheduled_in_past", "message": "Giờ hẹn công bố phải nằm trong tương lai."})
    return {
        "release_scheduled_at": data.get("release_scheduled_at") if status == "scheduled" else None,
        "release_schedule_level": data.get("release_schedule_level") if status == "scheduled" else None,
    }


@router.post("/{cohort_id}/assignments", status_code=status.HTTP_201_CREATED)
async def create_assignment(
    cohort_id: str,
    body: AssignmentCreate,
    authorization: str | None = Header(default=None),
):
    """Give one task to every student on the roster.

    Returns `student_count` and `unactivated_count`. The UI must surface the
    second one: those students have no account, so nothing is ever shown to them
    and they will read as simply not having done the work.
    """
    admin = await require_admin(authorization)
    lock = _cohort_give_lock(cohort_id)

    async def _run_locked() -> dict[str, Any]:
        async with lock:
            return await asyncio.to_thread(_create_assignment_sync, cohort_id, body, admin)

    # Keep the lock held until the worker thread actually finishes even if the
    # HTTP request is cancelled mid-flight (prevents a retry from overlapping the
    # in-flight duplicate-check + insert sequence).
    task = asyncio.ensure_future(_run_locked())
    _inflight_give_tasks.add(task)
    task.add_done_callback(_inflight_give_tasks.discard)
    return await asyncio.shield(task)


class BackfillBody(BaseModel):
    """Bỏ trống = mọi em đang trong lớp mà chưa có dòng."""
    student_ids: Optional[list[str]] = None


def _backfill_assignment_sync(cohort_id: str, assignment_id: str, body: BackfillBody) -> dict[str, Any]:
    _require_active_cohort(_require_cohort(cohort_id))
    # Bài giao phải THUỘC lớp trên đường dẫn: thiếu chốt này thì một admin của
    # lớp A bù được người nhận cho bài của lớp B chỉ bằng cách đoán id.
    owner = (
        supabase_admin.table("class_assignments").select("id, cohort_id")
        .eq("id", assignment_id).limit(1).execute().data
    ) or []
    if not owner or owner[0].get("cohort_id") != cohort_id:
        raise HTTPException(404, "Không tìm thấy bài giao này trong lớp.")
    try:
        return backfill_assignment_items(
            supabase_admin,
            assignment_id=assignment_id,
            student_ids=body.student_ids,
        )
    except AssignmentNotFoundError as exc:
        raise HTTPException(404, str(exc))
    except SubsetNeedsStudentsError as exc:
        raise HTTPException(400, str(exc))
    except Exception as exc:
        class_archive_service.raise_if_cohort_archived(exc)
        logger.error("[class] backfill assignment failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi bù người nhận. Vui lòng thử lại.") from None


@router.post("/{cohort_id}/assignments/{assignment_id}/backfill")
async def backfill_assignment(
    cohort_id: str,
    assignment_id: str,
    body: BackfillBody,
    authorization: str | None = Header(default=None),
):
    """Thêm người nhận còn thiếu vào một bài ĐÃ GIAO.

    Em vào lớp sau ngày giao vốn không có dòng nào trong `class_assignment_items`
    nên bài ấy vô hình với em, còn bảng của giáo viên đếm em vào mẫu số mà không
    bao giờ thấy bài nộp. Chỉ THÊM, không bao giờ xoá — bài đã nộp là chuyện đã
    xảy ra. Gọi lại bao nhiêu lần cũng vô hại.
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_backfill_assignment_sync, cohort_id, assignment_id, body)


class AssignmentPatch(BaseModel):
    """Archive (close) or re-publish a give.

    Mục 918 (D-1190): closing an active assignment that still accepts work
    checks the shared opened-unsubmitted count from Mục 900 before archiving.
    """
    status: Literal["published", "archived"]
    confirm_close: bool = False
    confirmed_opened_unsubmitted: Optional[int] = None
    confirmed_count_failed: bool = False


def _missing_students_after_write(
    cohort_id: str,
    assignment_id: str,
    *,
    status: str | None,
    recipient_scope: str | None,
    due_at: str | None,
) -> dict[str, Any]:
    """Count missing whole-class learners after a committed write (D-1183).

    Never turns a committed write into 500: on read failure, returns
    ``missing_students: None, missing_students_error: True`` so the UI warns
    instead of asking the admin to retry a write that already succeeded.
    """
    try:
        missing = count_missing_assignment_students(
            supabase_admin,
            assignment_id=assignment_id,
            cohort_id=cohort_id,
            status=status,
            recipient_scope=recipient_scope,
            due_at=due_at,
        )
        return {"missing_students": missing, "missing_students_error": False}
    except Exception as exc:  # noqa: BLE001 — never break committed write
        logger.warning(
            "[class] missing student count failed cohort=%s asg=%s: %s",
            cohort_id, assignment_id, exc,
        )
        return {"missing_students": None, "missing_students_error": True}


def _close_warning_message(skill: str | None, opened_unsubmitted: Optional[int]) -> str:
    keeps_submit = (skill or "").lower() in ("speaking", "reading", "listening")
    if opened_unsubmitted is None:
        if keeps_submit:
            return "Không đếm được số em đang làm dở. Đóng bài thì bài không còn trong Lớp của tôi. Em đang làm vẫn nộp được."
        return "Không đếm được số em đang làm dở. Đóng bài thì các em không nộp được nữa."
    if keeps_submit:
        return f"{opened_unsubmitted} em đã mở bài mà chưa nộp. Đóng bài thì bài không còn trong Lớp của tôi. Em đang làm vẫn nộp được."
    return f"{opened_unsubmitted} em đã mở bài mà chưa nộp. Đóng bài thì các em không nộp được nữa."


def _update_assignment_sync(
    cohort_id: str,
    assignment_id: str,
    body: AssignmentPatch,
) -> dict[str, Any]:
    try:
        cur_rows = (
            supabase_admin.table("class_assignments")
            .select("id, cohort_id, status, skill, due_at")
            .eq("id", assignment_id).eq("cohort_id", cohort_id)
            .limit(1).execute().data
        ) or []
    except Exception as exc:
        logger.error("[class] read assignment before update failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi cập nhật bài giao. Vui lòng thử lại.") from None

    if not cur_rows:
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    current = cur_rows[0]

    # Condition 4: only warn when transitioning published -> archived and still accepting.
    due_at = _at(current.get("due_at"))
    still_accepting = due_at is None or due_at > datetime.now(timezone.utc)
    if current.get("status") != "archived" and body.status == "archived" and still_accepting:
        try:
            opened_unsubmitted: Optional[int] = count_opened_unsubmitted(
                supabase_admin, cohort_id, assignment_id,
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[class] close opened_unsubmitted count failed asg=%s: %s", assignment_id, exc)
            opened_unsubmitted = None

        skill = current.get("skill")
        if opened_unsubmitted is None:
            if not (body.confirm_close and body.confirmed_count_failed):
                raise HTTPException(409, {
                    "needs_confirm": True,
                    "opened_unsubmitted": None,
                    "count_failed": True,
                    "message": _close_warning_message(skill, None),
                })
        elif opened_unsubmitted > 0:
            missing_confirm = (
                not body.confirm_close
                or body.confirmed_opened_unsubmitted is None
            )
            grew = (
                body.confirmed_opened_unsubmitted is not None
                and opened_unsubmitted > body.confirmed_opened_unsubmitted
            )
            if missing_confirm or grew:
                stale = bool(
                    body.confirm_close
                    and (body.confirmed_opened_unsubmitted is not None or body.confirmed_count_failed)
                )
                raise HTTPException(409, {
                    "needs_confirm": True,
                    "opened_unsubmitted": opened_unsubmitted,
                    "stale_confirmation": stale,
                    "message": _close_warning_message(skill, opened_unsubmitted),
                })

    try:
        r = (
            supabase_admin.table("class_assignments")
            .update({"status": body.status})
            .eq("id", assignment_id).eq("cohort_id", cohort_id)
            .execute()
        )
    except Exception as exc:
        logger.error("[class] update assignment failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi cập nhật bài giao. Vui lòng thử lại.") from None

    if not r.data:
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    row = r.data[0]
    if body.status != "published":
        return row
    missing = _missing_students_after_write(
        cohort_id,
        assignment_id,
        status=row.get("status"),
        recipient_scope=row.get("recipient_scope"),
        due_at=row.get("due_at"),
    )
    return {**row, **missing}


@router.patch("/{cohort_id}/assignments/{assignment_id}")
async def update_assignment(
    cohort_id: str,
    assignment_id: str,
    body: AssignmentPatch,
    authorization: str | None = Header(default=None),
):
    """Archive (or re-publish) a give.

    This is the action DELETE tells the admin to use once anyone has submitted —
    and until now it did not exist, so a cancelled or mistaken assignment with
    one hand-in could never be closed and stayed startable forever. Archiving
    hides it from the student endpoints (`is_assignment_open`) while keeping
    every submission and its evidence.

    Both ids are in the WHERE clause so a stale tab cannot archive an assignment
    that now belongs to another class.
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_update_assignment_sync, cohort_id, assignment_id, body)


def _class_action_log_sync(cohort_id: str, limit: int, before: str | None) -> dict[str, Any]:
    _require_cohort(cohort_id)
    try:
        page = read_class_actions(supabase_admin, cohort_id=cohort_id,
                                  limit=limit, before=before)
    except Exception as exc:  # noqa: BLE001
        logger.error("[class] action log read failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi đọc nhật ký thao tác. Vui lòng thử lại.") from None
    rows = page["actions"]

    # Gắn TÊN bài giao và TÊN học viên vào từng dòng: một nhật ký toàn mã uuid
    # thì đọc được về mặt kỹ thuật mà không dùng được về mặt con người. Hỏng thì
    # vẫn trả nhật ký — thiếu tên còn hơn không có dòng nào.
    names: dict = {}
    students: dict = {}
    try:
        aids = [r["assignment_id"] for r in rows if r.get("assignment_id")]
        if aids:
            names = {a["id"]: a.get("title") for a in _paged(
                supabase_admin, "class_assignments", "id, title",
                lambda q: q.in_("id", list(set(aids))))}
        sids = [r["student_id"] for r in rows if r.get("student_id")]
        if sids:
            students = {s["id"]: s.get("full_name") for s in _paged(
                supabase_admin, "students", "id, full_name",
                lambda q: q.in_("id", list(set(sids))))}
    except Exception as exc:  # noqa: BLE001
        logger.warning("[class] nhật ký: không đọc được tên lớp=%s: %s", cohort_id, exc)

    # Tên SỐNG trước (bài giao có thể đã đổi tên), rơi về BẢN CHÉP khi bài giao
    # hoặc học viên đã bị xoá — lúc ấy bản chép là thứ duy nhất còn gọi được tên.
    return {
        "actions": [{
            **r,
            "assignment_title": (names.get(r.get("assignment_id"))
                                 or r.get("assignment_title")),
            "student_name": (students.get(r.get("student_id"))
                             or r.get("student_name")),
        } for r in rows],
        # Nói thẳng còn dòng cũ hơn: một nhật ký cắt cụt trong im lặng làm người
        # đọc tin rằng mình đã thấy hết.
        "has_more": page["has_more"],
        "next_before": page["next_before"],
    }


@router.get("/{cohort_id}/action-log")
async def class_action_log(
    cohort_id: str,
    limit: int = 50,
    before: str | None = None,
    authorization: str | None = Header(default=None),
):
    """Nhật ký thao tác của giáo viên lên hồ sơ học viên trong lớp này.

    Hai đường ghi (đổi hạn, trả bài) đều sửa thứ học viên nhìn thấy, và trước
    mig 198 không đường nào để lại dấu ai làm. Mặt đọc này để ba tháng sau còn
    trả lời được "ai đổi, lúc nào, từ gì sang gì" khi có người hỏi.

    Đọc HỎNG thì 500, không trả danh sách rỗng: một nhật ký rỗng đọc ra là
    "chưa ai đụng gì" — một khẳng định mà lượt đọc hỏng chưa hề chứng minh.
    """
    await require_admin(authorization)
    return await asyncio.to_thread(_class_action_log_sync, cohort_id, limit, before)


class DuePatch(BaseModel):
    """Đổi hạn nộp.

    `due_date = None` nghĩa là BỎ HẠN — một trạng thái hợp lệ ("không hạn"), khác
    hẳn "đừng đụng tới hạn". Vì nó là một đường riêng, không có ca "đừng đụng":
    gọi tới đây là để đổi hạn, nên không cần thêm một cờ để phân biệt hai ý.
    """
    due_date: Optional[str] = None          # 'YYYY-MM-DD', None = bỏ hạn
    due_time: Optional[str] = None          # 'HH:MM', mặc định 19:00
    # Hạn mà MÀN HÌNH ĐANG HIỆN. Bắt buộc nêu — xem `change_assignment_due_at`.
    expected_due_at: Optional[str] = None
    confirm_rewrites: bool = False
    # CON SỐ mà màn hình vừa hiện ra cho giáo viên đọc. Xác nhận suông (chỉ cờ)
    # không đủ: danh sách lượt nộp có thể đã khác giữa hai lần bấm.
    confirmed_flips: Optional[Dict[str, int]] = None
    # Số em đã mở bài mà chưa nộp mà giáo viên vừa đọc được (D-1172).
    confirmed_opened_unsubmitted: Optional[int] = None


def _update_assignment_due_sync(
    cohort_id: str,
    assignment_id: str,
    body: DuePatch,
    actor: dict[str, Any],
) -> dict[str, Any]:
    _require_cohort(cohort_id)

    try:
        due_time = parse_due_time(body.due_time)
    except ValueError as exc:
        raise HTTPException(422, str(exc))
    try:
        new_due_at = compose_due_at(body.due_date, due_time)
    except InvalidDueYearError as exc:
        raise HTTPException(422, str(exc))
    except ValueError:
        raise HTTPException(422, f"Ngày hạn không hợp lệ: {clip_user_value(body.due_date)!r} "
                                 "(cần dạng YYYY-MM-DD)")

    try:
        out = change_assignment_due_at(
            supabase_admin,
            assignment_id=assignment_id,
            cohort_id=cohort_id,
            new_due_at=new_due_at,
            expected_due_at=body.expected_due_at,
            confirm_rewrites=body.confirm_rewrites,
            confirmed_flips=body.confirmed_flips,
            confirmed_opened_unsubmitted=body.confirmed_opened_unsubmitted,
        )
    except DueChangeRefused as exc:
        # 409 kèm NGUYÊN con số: màn hình phải nói được "đổi hạn này biến 3 lượt
        # nộp trễ thành đúng hạn" chứ không phải một câu từ chối chung chung.
        raise HTTPException(409, exc.payload)
    except Exception as exc:  # noqa: BLE001
        logger.error("[class] due date change failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi đổi hạn. Vui lòng thử lại.") from None

    logger.info("[class] admin đổi hạn lớp=%s bài giao=%s → %s",
                cohort_id, assignment_id, new_due_at)
    logged = log_class_action(
        supabase_admin, action="due_change", cohort_id=cohort_id, actor=actor,
        assignment_id=assignment_id, assignment_title=out.get("assignment_title"),
        details={k: out.get(k) for k in
                 ("previous_due_at", "due_at", "flips", "opened_unsubmitted", "submitted_count")},
        at=out.get("changed_at"),
    )
    missing = _missing_students_after_write(
        cohort_id,
        assignment_id,
        status=out.get("status"),
        recipient_scope=out.get("recipient_scope"),
        due_at=out.get("due_at"),
    )
    return {**out, "audit_logged": logged, **missing}


@router.patch("/{cohort_id}/assignments/{assignment_id}/due")
async def update_assignment_due(
    cohort_id: str,
    assignment_id: str,
    body: DuePatch,
    authorization: str | None = Header(default=None),
):
    """Đổi hạn nộp của một bài giao.

    ── Vì sao có đường này ──────────────────────────────────────────────────
    `PATCH .../assignments/{id}` cố ý chỉ nhận `status`, và chú thích ở đó ghi
    rằng đổi hạn "cần suy nghĩ riêng". Đây là phần suy nghĩ ấy. Cho tới nay
    không đổi hạn được từ trong sản phẩm: ngày 07/08 phải viết SQL rồi chạy tay
    trên máy chủ thật — và chính cái thiếu ấy còn khoá luôn nút Trả bài, vì trả
    bài đòi bài giao còn nhận bài.

    ── Giờ hạn dựng ở ĐÂY, không ở trình duyệt ─────────────────────────────
    `compose_due_at` ghép ngày với giờ theo múi giờ Việt Nam. Trình duyệt không
    được tin với việc này: một giáo viên đang ở nước ngoài sẽ đặt hạn theo múi
    giờ của họ mà không ai biết — cùng lý do `create_assignment` đã làm thế.

    Một đường RIÊNG chứ không nhồi vào `PATCH` cũ: đường cũ đang được sửa ở một
    nhánh khác, và thêm trường vào cùng một khuôn là dựng sẵn một cuộc va.
    """
    actor = await require_admin(authorization)
    return await asyncio.to_thread(
        _update_assignment_due_sync, cohort_id, assignment_id, body, actor,
    )


_STARTED_DELETE_CONFLICT_MESSAGE = (
    "Đã có học viên mở hoặc nộp bài này, không xoá được. Bạn có thể đóng bài."
)
_DELETE_CHECK_UNAVAILABLE_MESSAGE = (
    "Chưa kiểm được có ai đang làm bài này không. Vui lòng thử lại."
)
_DELETE_CHECK_PAGE = 100


def _has_mid_attempt_work_sync(cohort_id: str, assignment_id: str) -> bool:
    """Return True when any item in (cohort_id, assignment_id) has active or
    unabandoned learner work that the legacy delete RPC does not inspect.

    Runs off the event loop and reads ``class_assignment_items`` in pages of
    ``<= 100`` ids ordered by primary key. Missing / cross-cohort assignments
    return False without inspecting items so the RPC returns the existing 404.
    """
    asg_rows = (
        supabase_admin.table("class_assignments")
        .select("id")
        .eq("id", assignment_id)
        .eq("cohort_id", cohort_id)
        .limit(1)
        .execute()
    ).data or []
    if not asg_rows:
        return False

    start = 0
    seen_item_ids: set[str] = set()
    while True:
        item_rows = (
            supabase_admin.table("class_assignment_items")
            .select("id")
            .eq("assignment_id", assignment_id)
            .order("id")
            .range(start, start + _DELETE_CHECK_PAGE - 1)
            .execute()
        ).data or []
        if not item_rows:
            return False

        batch_ids: list[str] = []
        for row in item_rows:
            raw_id = row.get("id") if isinstance(row, dict) else None
            if raw_id is None:
                continue
            item_id = str(raw_id)
            if item_id in seen_item_ids:
                continue
            seen_item_ids.add(item_id)
            batch_ids.append(item_id)

        if batch_ids:
            # Expired-lease Reading/Listening in_progress rows still hold learner
            # answers, so filter strictly on status (not lease expiry).
            for table_name in ("reading_test_attempts", "listening_test_attempts"):
                rows = (
                    supabase_admin.table(table_name)
                    .select("id")
                    .in_("class_assignment_item_id", batch_ids)
                    .eq("status", "in_progress")
                    .limit(1)
                    .execute()
                ).data or []
                if rows:
                    return True
            speaking_rows = (
                supabase_admin.table("sessions")
                .select("id")
                .in_("class_assignment_item_id", batch_ids)
                .neq("status", "abandoned")
                .limit(1)
                .execute()
            ).data or []
            if speaking_rows:
                return True

        if len(item_rows) < _DELETE_CHECK_PAGE:
            return False
        start += _DELETE_CHECK_PAGE


def _delete_assignment_sync(cohort_id: str, assignment_id: str) -> None:
    # Check-then-delete happens inside one locking transaction (mig 179). As two
    # PostgREST calls, a student completing their session in between was recorded
    # as submitted and then erased by ON DELETE CASCADE — destroying exactly the
    # evidence this guard exists to preserve.
    try:
        deleted = supabase_admin.rpc(
            "fn_delete_class_assignment_if_unsubmitted",
            {"p_assignment_id": assignment_id, "p_cohort_id": cohort_id},
        ).execute().data
    except Exception as exc:
        # Migration 263 protects partial Advanced Vocabulary evidence with a
        # BEFORE DELETE trigger, and migration 380 protects dictation/drill
        # playback rows via NO ACTION foreign keys (SQLSTATE 23503). Preserve
        # the public 409 contract instead of leaking a database-shaped 500.
        if (
            "cannot delete assignment item with advanced vocabulary evidence" in str(exc)
            or _is_foreign_key_violation(exc)
        ):
            raise HTTPException(409, _STARTED_DELETE_CONFLICT_MESSAGE) from exc
        logger.error("[class] delete assignment failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi xoá bài giao. Vui lòng thử lại.") from None

    if deleted is None:
        raise HTTPException(404, "Không tìm thấy bài giao trong lớp này")
    if deleted is False:
        raise HTTPException(
            409,
            "Đã có học viên mở hoặc nộp bài này, không xoá được. Bạn có thể đóng bài.",
        )


@router.delete("/{cohort_id}/assignments/{assignment_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_assignment(
    cohort_id: str,
    assignment_id: str,
    authorization: str | None = Header(default=None),
):
    """Delete a give — only while nothing has been handed in.

    Both ids are in the WHERE clause so a stale tab cannot delete an assignment
    that now belongs to another class.
    """
    await require_admin(authorization)
    try:
        has_started = await asyncio.to_thread(
            _has_mid_attempt_work_sync, cohort_id, assignment_id
        )
    except Exception as exc:
        raise safe_error(
            exc,
            status_code=503,
            error_code="delete_check_unavailable",
            message=_DELETE_CHECK_UNAVAILABLE_MESSAGE,
            context="[class] delete assignment pre-check failed",
        ) from None
    if has_started:
        raise HTTPException(409, _STARTED_DELETE_CONFLICT_MESSAGE)
    await asyncio.to_thread(_delete_assignment_sync, cohort_id, assignment_id)


@router.get("/{cohort_id}/listening-source-catalog")
@router.post("/{cohort_id}/listening-source-assignments")
@router.get("/{cohort_id}/listening-source-assignments/{assignment_id}")
async def blackeye_assignment_closed(
    cohort_id: str, assignment_id: str | None = None,
    authorization: str | None = Header(default=None),
):
    # One precise seam: no catalog, recipients, receipt, generic give or DML.
    await require_admin(authorization)
    blackeye.assignment_seam()


@router.get("/{cohort_id}/assignments/{assignment_id}/items/{item_id}/listening-review",
            response_model=BlackEyeActivityReview)
async def blackeye_teacher_review(
    cohort_id: str, assignment_id: str, item_id: str,
    authorization: str | None = Header(default=None),
):
    actor = await require_admin(authorization)
    from fastapi.encoders import jsonable_encoder
    from starlette.responses import JSONResponse
    result = await run_in_threadpool(blackeye.teacher_review, supabase_admin, actor["id"], cohort_id, assignment_id, item_id)
    return JSONResponse(jsonable_encoder(result), headers={"Cache-Control": "private, no-store"})
