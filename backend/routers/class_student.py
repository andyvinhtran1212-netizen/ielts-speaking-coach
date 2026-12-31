"""routers/class_student.py — bài tập của lớp, phía học viên (GĐ 2).

Giai đoạn 2 của docs/CLASS_MANAGEMENT_PLAN_2026-08-02.md.

  GET  /api/class/my-assignments            — bài của tôi, kèm trạng thái trễ hạn
  POST /api/class/assignments/{id}/start    — mở bài Speaking → tạo session

The student class PAGE is GĐ 3; these are the endpoints it will read, shipped
now so the loop admin-gives → student-submits → admin-sees closes in one phase.

Auth: standard Supabase JWT. The handlers run under supabase_admin
(service-role) because resolving auth.users → students → cohort spans tables a
JWT-scoped client cannot join under RLS — the same reason routers/student_home.py
gives. Every query carries an explicit student_id filter derived from the token,
never from the request body.

Lateness is computed here, not stored (migration 177): a flag written at submit
time disagrees with reality the moment an admin moves a deadline.
"""

from __future__ import annotations

import asyncio
import logging
import re
from datetime import datetime, timezone
from urllib.parse import quote
from typing import Any, Dict, Literal, Optional, Union

from fastapi.concurrency import run_in_threadpool
from fastapi import APIRouter, Header, HTTPException, Response
from pydantic import BaseModel

from database import supabase_admin
from routers.auth import get_supabase_user
from services.maintenance_guard import MAINTENANCE_RESPONSES, ablock_new_work_unless_resuming
from services.quiz_service import (
    bank_has_writing,
    prefetch_banks_have_writing,
    course_assignment_action_with_session_truth,
    course_start_archive_refused,
    course_item_handins,
    reconcile_course_items,
)
from services.class_assignment_service import (
    _ID_CHUNK,
    _at,
    assignment_timer_state,
    is_accepting_submissions,
    is_assignment_open,
    item_submission_patch,
    reconcile_test_attempts,
    speaking_session_handins,
    test_attempt_handins,
)
from services.active_player_lifecycle import is_resume_active
from services.cohort_assignment_service import parse_deadline
from services.writing_give_status import (
    RETURNED,
    writing_give_timing,
    writing_result_path,
    writing_review_state,
)
from services.class_archive_service import (
    cohort_accepts_work,
    cohort_archive_row,
    cohort_archived_error,
)
from services.class_membership_service import (
    active_cohort_ids_for_student,
    student_is_active_in_cohort,
)

logger = logging.getLogger(__name__)

# Caps HISTORY only. Outstanding work is never capped — see my_assignments().
_MAX_HISTORY = 200
_PAGE = 1000
_COURSE_WORK_ACTIONS = {
    "start", "continue", "retake", "retry_full", "expired_pending",
}


class SpeakingSessionParams(BaseModel):
    mode: str
    part: int
    topic: str
    class_assignment_item_id: str


class SpeakingStartResponse(BaseModel):
    item_id: str
    assignment_id: str
    skill: Literal["speaking"]
    accepting: Optional[bool] = None
    result_session_id: Optional[str] = None
    session_id: Optional[str] = None
    renderer_affinity: Optional[str] = None
    session_params: Optional[SpeakingSessionParams] = None


class GrammarStartResponse(BaseModel):
    item_id: str
    assignment_id: str
    skill: Literal["grammar"]
    grammar_path: Optional[str] = None
    grammar_lesson_path: Optional[str] = None
    grammar_report_session_id: Optional[str] = None


class CourseStartResponse(BaseModel):
    item_id: str
    assignment_id: str
    skill: Literal["course"]
    bank_id: Optional[str] = None
    review_only: Optional[bool] = None
    expiry_pending: Optional[bool] = None
    runtime: Optional[Literal["advanced_vocab"]] = None
    course_action: Optional[str] = None
    timer: Optional[Dict[str, Any]] = None


class TestStartResponse(BaseModel):
    item_id: str
    assignment_id: str
    skill: Literal["reading", "listening"]
    review_attempt_id: Optional[str] = None
    player_surface: Optional[str] = None
    player_query: Optional[Dict[str, str]] = None
    open_url: Optional[str] = None


ClassStartResponse = Union[
    SpeakingStartResponse,
    GrammarStartResponse,
    CourseStartResponse,
    TestStartResponse,
]


def _paged_items(apply_filters) -> list:
    """Every matching item row, a page at a time (PostgREST caps un-ranged
    selects at ~1000). Ordered by id: an unordered range is not a stable window,
    and here a skipped row is homework the student is never shown."""
    rows: list = []
    start = 0
    while True:
        page = (
            apply_filters(supabase_admin.table("class_assignment_items").select("*"))
            .order("id").range(start, start + _PAGE - 1).execute().data
        ) or []
        rows.extend(page)
        if len(page) < _PAGE:
            return rows
        start += _PAGE

router = APIRouter(prefix="/api/class", tags=["class-student"])


def _paper_is_public(row: dict) -> bool:
    """Use the canonical visibility flag, with the pre-migration fallback."""
    if "is_public" in row:
        return bool(row.get("is_public"))
    return (bool(row.get("public_practice_enabled"))
            or not bool(row.get("exam_only")))


def _existing_speaking_session(item_id: str, user_id: str) -> Optional[Dict[str, Any]]:
    """Phiên Speaking đã dựng cho mục bài giao này, nếu có.

    Của CHÍNH em ấy (`user_id`) chứ không chỉ theo mục: mục là của một học viên,
    nhưng lọc thêm cho khớp với mọi đường đọc phiên khác — và một dòng lạc do
    dữ liệu cũ không được biến thành phiên của người khác.

    PHIÊN CÓ BÀI THẮNG PHIÊN MỚI. Hành vi cũ (mỗi lần bấm "Làm bài" dựng một
    phiên mới) đã để lại những phiên TRỐNG mới hơn phiên thật trên chính prod —
    chọn theo `started_at` thôi thì mở lại vẫn ra phiếu trắng, đúng cái lỗi hàm
    này sinh ra để chữa (codex #931). Thứ tự ưu tiên:

      1. đã hoàn thành  (`completed_at`) — bài đã chốt
      2. có câu trả lời đã lưu           — đang làm dở nhưng có thật
      3. mới nhất                        — chưa có gì, mở cái nào cũng như nhau

    Đọc hỏng → None: rơi về đường tạo phiên mới như trước, chứ không chặn em ấy
    làm bài vì một truy vấn chập.
    """
    try:
        rows = (
            supabase_admin.table("sessions").select(
                "id, started_at, completed_at, status, renderer_affinity, "
                "resume_expires_at"
            )
            .eq("class_assignment_item_id", item_id).eq("user_id", user_id)
            .order("started_at", desc=True).limit(20).execute().data
        ) or []
        if not rows:
            return None

        done = [r for r in rows
                if r.get("completed_at") or r.get("status") == "completed"]
        if done:
            winner = done[0]
            return {
                "id": winner["id"],
                "status": "completed",
                "renderer_affinity": winner.get("renderer_affinity"),
            }

        # Phiên nào ĐANG GIỮ bài. Một lượt đọc cho tất cả, không hỏi từng phiên.
        resumable = [r for r in rows if is_resume_active(r)]
        if not resumable:
            return None
        ids = [r["id"] for r in resumable]
        with_work = {
            x["session_id"] for x in
            ((supabase_admin.table("responses").select("session_id")
              .in_("session_id", ids).execute().data) or [])
        }
        for r in resumable:                 # rows đã mới→cũ
            if r["id"] in with_work:
                return {
                    "id": r["id"],
                    "status": "in_progress",
                    "renderer_affinity": r.get("renderer_affinity"),
                }
        winner = resumable[0]
        return {
            "id": winner["id"],
            "status": "in_progress",
            "renderer_affinity": winner.get("renderer_affinity"),
        }
    except Exception as exc:  # noqa: BLE001
        logger.warning("[class] existing session lookup failed item=%s: %s", item_id, exc)
        return None


def _student_for_user(user_id: str, account_name: str = "") -> Optional[Dict[str, Any]]:
    from services.student_service import fetch_linked_student
    try:
        row = fetch_linked_student(supabase_admin, user_id, account_name)
    except Exception as exc:  # noqa: BLE001
        # A failed lookup is NOT the same as "no linked student". Returning None
        # here collapses the two: my_class / my_assignments would answer a cheery
        # `has_class: false` — "you're in no class" — on a transient DB hiccup,
        # and the home/class pages would HIDE a real student's classes and
        # homework instead of offering a retry. Surface it as a retryable error
        # so the page shows a load failure, not the empty no-class view.
        logger.warning("[class] student lookup failed user=%s: %s", user_id, exc)
        raise HTTPException(503, "Không tải được hồ sơ học viên. Vui lòng thử lại.") from exc
    if not row:
        return None
    return {
        "id": row.get("id"),
        "full_name": row.get("full_name"),
        "student_code": row.get("student_code"),
        "cohort_id": row.get("cohort_id"),
    }


# Những trường của `content_config` được phép xuống trình duyệt học viên.
# Cố ý KHÔNG có `questions` (bản chụp đề) và `question_ids`: cái đầu chứa nguyên
# văn câu hỏi, cái sau đủ để tra ra chúng.
# `lesson_no` an toàn để hiện: nó là "Buổi 3", không phải nội dung đề.
_DISPLAY_CONFIG_FIELDS = (
    "topic", "mode", "part", "test_title", "lesson_no",
    "test_length", "module", "assignment_type", "lesson_id", "lesson_title",
)


def _display_config(cfg: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Lọc `content_config` xuống mức an toàn để hiển thị.

    Danh sách CHO PHÉP chứ không phải danh sách loại trừ — xem ghi chú ở chỗ gọi.
    """
    src = cfg or {}
    return {k: src[k] for k in _DISPLAY_CONFIG_FIELDS if k in src}


def _decorate(item: Dict[str, Any], assignment: Dict[str, Any], now: datetime,
              writing_memo: Dict[str, bool | None] | None = None,
              releases: Optional[list] = None,
              session_memo: Dict[str, list[Dict[str, Any]]] | None = None) -> Dict[str, Any]:
    """Attach the two derived states the UI needs. Both come from timestamps, so
    they stay correct without any job keeping them so."""
    due_raw = assignment.get("due_at")
    due = datetime.fromisoformat(due_raw) if due_raw else None
    submitted_at = item.get("submitted_at")

    is_late = bool(submitted_at and due and datetime.fromisoformat(submitted_at) > due)
    is_missing = bool(not submitted_at and due and due < now)

    writing_expected = (
        bank_has_writing(assignment.get("content_id"), memo=writing_memo)
        if assignment.get("skill") == "course" else False
    )
    course_action = (course_assignment_action_with_session_truth(
        item, assignment, now=now, writing_expected=writing_expected,
        bank_id=str(assignment.get("content_id") or ""), db=supabase_admin,
        session_memo=session_memo,
    ) if assignment.get("skill") == "course" else None)

    score = item.get("score")
    passed_at = item.get("passed_at")
    item_state = item["state"]
    course_test = None
    if assignment.get("skill") == "course":
        from services import course_result_release as _release_mod
        # C1: if a caller passed a narrow assignment projection without
        # result_release_mode, consult result_gate so score/passed_at can never leak.
        effective_asg = assignment
        if "result_release_mode" not in assignment and submitted_at:
            _g = _release_mod.result_gate(
                item["id"], item=item, assignment=assignment, db=supabase_admin,
            )
            if _g.sealed_score:
                score = None
                passed_at = None
                course_action = "review"
                item_state = "submitted"
        elif effective_asg.get("result_release_mode") in {"immediate", "teacher_release"}:
            item_releases = releases
            if (item_releases is None and effective_asg.get("result_release_mode") == "teacher_release"
                    and submitted_at):
                try:
                    item_releases = _release_mod.load_releases_for_items(
                        [item["id"]], db=supabase_admin,
                    ).get(str(item["id"]), [])
                except Exception as exc:  # noqa: BLE001
                    logger.warning("[class] release read failed item=%s; failing closed: %s",
                                   item["id"], exc)
                    item_releases = []
            course_test = _release_mod.course_test_block(
                item, effective_asg, item_releases or [], now=now,
            )
            if (effective_asg.get("result_release_mode") == "teacher_release"
                    and course_test.get("state") == "awaiting_release"):
                # FR-088 / FR-091 / FR-102 (M3): hide score, pass/fail, graded state, collapse course_action.
                score = None
                passed_at = None
                course_action = "review"
                item_state = "submitted"

    decorated = {
        "item_id":      item["id"],
        "state":        item_state,
        "submitted_at": submitted_at,
        "score":        score,
        # Cổng thuộc bài (chỉ bài course có): trang lớp hiện "85% · đã đạt"
        # thay vì "Band 85.0" — một con số không tồn tại trên thang IELTS.
        "passed_at":    passed_at,
        # Canonical learner action. ``submitted_at`` alone cannot decide this:
        # a failed or incomplete course hand-in becomes writable again when the
        # teacher extends its deadline, while a passed/closed item stays review.
        "course_action": course_action,
        # Bộ đề này CÓ phần tự luận không — trang không được SUY từ
        # `passed_at && !submitted_at`: một lượt ghi sổ hỏng (best-effort) ở bộ
        # đề KHÔNG có tự luận cũng cho ra đúng hình dạng ấy, và học viên đọc
        # thành "còn phần tự luận" cho một phần không tồn tại (codex cục bộ).
        "writing_expected": writing_expected,
        "is_late":      is_late,
        "is_missing":   is_missing,
        "assignment": {
            "id":             assignment["id"],
            "cohort_id":      assignment.get("cohort_id"),
            "cohort_name":    assignment.get("cohort_name"),
            "title":          assignment.get("title"),
            "skill":          assignment.get("skill"),
            "instructions":   assignment.get("instructions"),
            "due_at":         due_raw,
            # CHỈ những trường an toàn để HIỂN THỊ. `content_config` còn giữ
            # bản chụp đề (chữ câu hỏi, cue-card bullets) để lúc dựng phiên khỏi
            # phải đọc lại kho — nhưng trả nguyên cả khối xuống đây thì học viên
            # đọc được đề ngay trong phản hồi đầu tiên của trang lớp, và cả lớp
            # chắn chữ ở endpoint câu hỏi thành vô nghĩa.
            #
            # DANH SÁCH CHO PHÉP, không phải danh sách loại trừ: thêm một trường
            # mới vào bản chụp sau này sẽ tự động KHÔNG lọt, thay vì lọt cho tới
            # khi có người nhớ ra phải chặn nó.
            "content_config": _display_config(assignment.get("content_config")),
        },
    }
    if course_test is not None:
        decorated["course_test"] = course_test
    return decorated


_NO_DEADLINE = datetime.min.replace(tzinfo=timezone.utc)


def _safe_deadline(value, *, row_id, field: str) -> Optional[datetime]:
    """`parse_deadline`, but a malformed stored value reads as "no deadline"
    (sorts last, counts as open) instead of raising: one bad row must not turn
    the whole class page into a 500. Logs the row id only — never the value."""
    try:
        return parse_deadline(value)
    except (TypeError, ValueError):
        logger.warning("[class] malformed %s on row %s; treating as no deadline",
                       field, row_id)
        return None


def _due_sort_key(row: Dict[str, Any]):
    """Nearest deadline FIRST; a give with no deadline is never urgent, so it
    sorts last via its own key rather than by abusing the empty string.

    Ledger `due_at` and writing `deadline` can carry different UTC offsets, so
    the order is by parsed instant — string order would put an 08:00+07:00
    deadline (01:00Z) below a 02:00+00:00 one."""
    due = _safe_deadline(row["assignment"]["due_at"],
                         row_id=row.get("item_id"), field="due_at")
    return (due is None, due or _NO_DEADLINE)


# A writing give carries its own lifecycle in `writing_assignments` (mig 036); it
# never wrote a `class_assignment_items` row, yet mig 177 always meant the class
# page to show it "beside the Speaking task". These are the only columns the class
# page needs to render + bucket the give the same way it buckets a ledger item.
_WRITING_GIVE_COLUMNS = (
    "id, status, submitted_at, deadline, instructions, cohort_id, name, essay_id, "
    "writing_prompts(title)"
)


def _writing_give_row(wa: Dict[str, Any], now: datetime,
                      essay: Optional[Dict[str, Any]] = None,
                      band: Optional[float] = None) -> Dict[str, Any]:
    """Shape one `writing_assignments` row like a `_decorate`d ledger item.

    `writing_expected` is False on purpose: that flag asks whether a *course*
    bank has a self-written section, which has nothing to do with a standalone
    writing give. `course_action` is None for the same reason. Lateness/missing
    come from the shared `writing_give_timing` rule (one rule for /my-class and
    the admin/instructor matrices).

    W-07 — `review_state` (not_submitted|submitted|graded|returned) is read from
    the essay, and `band` is set ONLY once the essay is returned: a graded essay
    the teacher has not returned must not leak its band through this response
    (owner decision 28/10 09:40), not merely be hidden by the UI.
    """
    is_late, is_missing = writing_give_timing(wa, now)
    review_state = writing_review_state(wa, essay)
    is_flagged = bool((essay or {}).get("is_flagged"))
    # Mục 876 · D-1113: a flagged essay must not show as "returned" with a band.
    # Keep writing_review_state unchanged (shared with the teacher board).
    if is_flagged and review_state == RETURNED:
        review_state = "submitted"
    prompt = wa.get("writing_prompts") or {}
    title = wa.get("name") or prompt.get("title") or "Bài viết"
    submitted = bool(wa.get("submitted_at"))
    # Mục 1178 · D-1537: surface failed grading separately without altering
    # writing_review_state (shared with the teacher board).
    grading_failed = submitted and (essay or {}).get("status") == "failed"
    return {
        "item_id":         wa["id"],
        "state":           wa.get("status") or "assigned",
        "submitted_at":    wa.get("submitted_at"),
        "score":           None,
        "passed_at":       None,
        "course_action":   None,
        "writing_expected": False,
        "is_late":         is_late,
        "is_missing":      is_missing,
        "is_flagged":      is_flagged,
        "grading_failed":  grading_failed,
        "review_state":    review_state,
        "band":            band if review_state == RETURNED else None,
        "result_path":     writing_result_path(wa.get("essay_id")) if submitted else None,
        "assignment": {
            "id":             wa["id"],
            "cohort_id":      wa.get("cohort_id"),
            "cohort_name":    None,
            "title":          title,
            "skill":          "writing",
            "instructions":   wa.get("instructions"),
            "due_at":         wa.get("deadline"),
            "content_config": {},
        },
    }


def _writing_review_evidence(rows: list[Dict[str, Any]]) -> tuple[dict, dict]:
    """(essay by id, returned band by essay id) for the submitted gives.

    Bands are read ONLY for delivered essays — the same gate the learner's
    /writing/my-essays applies — so an unreturned band never enters this
    process's response at all. Raises on a failed read; the caller degrades."""
    essay_ids = list({r["essay_id"] for r in rows
                      if r.get("submitted_at") and r.get("essay_id")})
    from services.writing_self_practice import filter_committed_essays, run_committed_essay_query

    essays: dict = {}
    for chunk in (essay_ids[i:i + _ID_CHUNK] for i in range(0, len(essay_ids), _ID_CHUNK)):
        erows = filter_committed_essays(
            run_committed_essay_query(
                lambda extra, ch=chunk: (
                    supabase_admin.table("writing_essays").select(f"id, status, hide_subbands, is_flagged{extra}")
                    .in_("id", ch).is_("deleted_at", "null").execute()
                )
            ).data or []
        )
        for e in erows:
            essays[e["id"]] = e
    # Fail-closed (#526): only explicit hide_subbands=False exposes band.
    delivered = [
        eid for eid, e in essays.items()
        if e.get("status") == "delivered" and e.get("hide_subbands") is False
    ]
    bands: dict = {}
    for chunk in (delivered[i:i + _ID_CHUNK] for i in range(0, len(delivered), _ID_CHUNK)):
        for fb in (supabase_admin.table("writing_feedback_current")
                   .select("essay_id, overall_band_score")
                   .in_("essay_id", chunk).execute().data) or []:
            if fb.get("overall_band_score") is not None:
                bands[fb["essay_id"]] = fb["overall_band_score"]
    return essays, bands


def _visible_writing_gives(student_id: str, cohort_ids: list[str] | None,
                           now: datetime) -> tuple[list, bool]:
    """The student's cohort writing gives, shaped like class-ledger rows.

    `/my-class` reads the class ledger; a standalone writing give lives only in
    `writing_assignments`, so without this a learner saw "Chưa có bài tập nào"
    on the class page while the give sat on the Writing dashboard. Both the
    cohort fan-out (give-time) and the late-joiner backfill (E1) write THIS
    table, so reading it here is what lets a late joiner see the give on the
    class page exactly like a classmate who was present at give-time — the query
    is keyed on (student_id, cohort) and does not care which path created the row.

    OUTSTANDING WORK IS NEVER CAPPED (same rule as `_visible_assignments`);
    finished gives are capped to the newest `_MAX_HISTORY`.

    ``cohort_ids=None`` reads the gives made to this learner personally
    (``cohort_id IS NULL``), which belong to no class.
    """
    if cohort_ids is not None and not cohort_ids:
        return [], False

    def in_scope(q):
        return q.is_("cohort_id", "null") if cohort_ids is None else q.in_("cohort_id", cohort_ids)

    try:
        outstanding = _paged_items_of(
            "writing_assignments",
            lambda q: in_scope(q.eq("student_id", student_id)).is_("submitted_at", "null"),
            _WRITING_GIVE_COLUMNS,
        )
        history = (
            in_scope(supabase_admin.table("writing_assignments").select(_WRITING_GIVE_COLUMNS)
                     .eq("student_id", student_id))
            .not_.is_("submitted_at", "null")
            .order("submitted_at", desc=True).limit(_MAX_HISTORY).execute().data
        ) or []
        rows = outstanding + history
    except Exception as exc:
        # Degrade this block alone, flagging the page stale — a broken writing
        # read must not blank the Speaking/Course homework beside it. (A
        # malformed deadline never reaches here: `writing_give_timing` absorbs
        # it per row.)
        logger.warning("[class] writing gives read failed: %s", exc)
        return [], True
    try:
        essays, bands = _writing_review_evidence(rows)
        stale = False
    except Exception as exc:
        # The gives themselves were read, so keep them (a learner must still
        # see what they owe). Without the essay read nothing is claimed past
        # "submitted" and no band is shown; the page is flagged stale.
        logger.warning("[class] writing review-state read failed: %s", exc)
        essays, bands, stale = {}, {}, True
    return [
        _writing_give_row(wa, now, essays.get(wa.get("essay_id")), bands.get(wa.get("essay_id")))
        for wa in rows
    ], stale


def _project_speaking_handins(items: list, assignments: list) -> tuple[list, bool]:
    """Read-only projection of completed Speaking sessions onto pending items (Mục 919 · D-1191).

    Never writes to the ledger (spec 0063 FR-103 / FR-078). Queries ``sessions``
    only when at least one pending item belongs to an open Speaking assignment.
    Skips any hit whose ``when`` is missing/unreadable even on no-deadline tasks.
    """
    speaking_assignments = [a for a in assignments if a.get("skill") == "speaking"]
    if not speaking_assignments:
        return items, False
    speaking_ids = {a["id"] for a in speaking_assignments}
    pending = [
        row for row in items
        if not row.get("submitted_at") and row.get("assignment_id") in speaking_ids
    ]
    if not pending:
        return items, False

    projected: dict[str, dict] = {}
    stale = False
    try:
        for item_id, hit in speaking_session_handins(supabase_admin, speaking_assignments, pending).items():
            when = _at(hit.get("when"))
            if when is None:
                continue
            projected[item_id] = item_submission_patch(
                artifact_kind="session",
                artifact_id=hit["session_id"],
                score=hit.get("score"),
                now=when,
            )
    except Exception as exc:
        stale = True
        logger.warning("[class] read-only speaking hand-ins unavailable: %s", exc)
    if not projected:
        return items, stale
    return [
        {**row, **projected[row["id"]]} if row["id"] in projected and not row.get("submitted_at") else row
        for row in items
    ], stale


def _project_handed_in_items(items: list, assignments: list, course_ids: list, student_id: str) -> tuple[list, bool]:
    """Reflect accepted hand-ins on the caller's rows without repairing the ledger."""
    pending = [row for row in items if not row.get("submitted_at")]
    if not pending:
        return items, False

    projected: dict[str, dict] = {}
    stale = False
    try:
        for item_id, hit in test_attempt_handins(supabase_admin, assignments, pending).items():
            when = _at(hit["when"])
            if when is None:
                continue
            attempt = hit["attempt"]
            projected[item_id] = item_submission_patch(
                artifact_kind=hit["artifact_kind"], artifact_id=attempt["id"],
                score=attempt.get("band_estimate"), now=when,
            )
    except Exception as exc:
        stale = True
        logger.warning("[class] read-only test hand-ins unavailable: %s", exc)

    try:
        course_handins, course_stale = course_item_handins(
            supabase_admin, course_ids, pending, student_id=student_id,
        )
        projected.update(course_handins)
        stale = stale or course_stale
    except Exception as exc:
        stale = True
        logger.warning("[class] read-only course hand-ins unavailable: %s", exc)

    items = [
        {**row, **projected[row["id"]]} if row["id"] in projected and not row.get("submitted_at") else row
        for row in items
    ]
    items, speaking_stale = _project_speaking_handins(items, assignments)
    return items, stale or speaking_stale


def _visible_assignments(student: Dict[str, Any], now: datetime,
                         cohort_ids: list[str] | None = None, *,
                         reconcile_student_only: bool = False,
                         read_only: bool = False) -> tuple[list, bool]:
    """This student's assignments — outstanding in full, history capped.

    Shared by /my-assignments and /me so the two can never disagree about what
    the student owes.

    OUTSTANDING WORK IS NEVER CAPPED. Two earlier shapes both dropped work still
    owed: capping item rows hid an older unsubmitted task behind 200 newer ones,
    and capping assignments did too because 200 newer *completed* gives sort
    ahead of one old unsubmitted one. A student must never be shown "nothing to
    do" while an unanswered task exists.
    """
    if (reconcile_student_only or read_only) and not student.get("id"):
        raise ValueError("Student ID required for scoped ledger reconciliation")
    cohort_ids = cohort_ids if cohort_ids is not None else (
        [str(student["cohort_id"])] if student.get("cohort_id") else [])
    # Writing gives live in their own table and never produced a ledger item, so
    # they are fetched alongside — and merged below — rather than through the
    # class_assignment_items reads. A learner who has ONLY writing homework must
    # still see it, so this cannot sit behind the "no ledger items" early return.
    from services import server_timing
    from time import perf_counter

    _t_w = perf_counter()
    writing_out, writing_stale = _visible_writing_gives(student["id"], cohort_ids, now)
    server_timing.record_detail("assigned_writing", (perf_counter() - _t_w) * 1000)
    _t_items = perf_counter()
    outstanding = _paged_items(
        lambda q: q.eq("student_id", student["id"]).is_("submitted_at", "null")
    )
    history = (
        supabase_admin.table("class_assignment_items")
        .select("*")
        .eq("student_id", student["id"])
        .not_.is_("submitted_at", "null")
        .order("submitted_at", desc=True)
        .limit(_MAX_HISTORY)
        .execute().data
    ) or []

    # A submitted course item can become work again when its deadline is
    # extended. Fetch those rows through the accepting course assignments,
    # independently of the 200-row terminal-history cap; otherwise an older
    # failed Revision silently disappears behind newer hand-ins.
    # Narrow columns on purpose: this scan only decides which course
    # assignments are still accepting. The visible rows are fetched again
    # below, and `content_config` (the question snapshot) is the heavy part.
    course_assignments = _paged_items_of(
        "class_assignments",
        lambda q: (q.in_("cohort_id", cohort_ids).eq("skill", "course")
                   .eq("status", "published")),
        "id, skill, status, publish_at, due_at",
    ) if cohort_ids else []
    accepting_course_by_id = {
        row["id"]: row for row in course_assignments
        if row.get("skill") == "course" and is_accepting_submissions(row, now=now)
    }
    submitted_course: list[Dict[str, Any]] = []
    course_ids = list(accepting_course_by_id)
    for chunk in (course_ids[i:i + _ID_CHUNK]
                  for i in range(0, len(course_ids), _ID_CHUNK)):
        submitted_course.extend(_paged_items(
            lambda q, ids=chunk: (
                q.eq("student_id", student["id"])
                .in_("assignment_id", ids)
                .not_.is_("submitted_at", "null")
            )
        ))

    capped_item_ids = {row["id"] for row in outstanding + history}
    items_by_id = {row["id"]: row for row in outstanding + history}
    for row in submitted_course:
        if (row.get("submitted_at")
                and row.get("assignment_id") in accepting_course_by_id):
            items_by_id.setdefault(row["id"], row)
    items = list(items_by_id.values())

    if not items:
        # No ledger homework, but the student may still owe a writing give.
        writing_out.sort(key=_due_sort_key)
        return writing_out, writing_stale

    if not cohort_ids:
        return [], False
    a_ids = list({i["assignment_id"] for i in items})
    by_id: Dict[str, Dict[str, Any]] = {
        assignment_id: accepting_course_by_id[assignment_id]
        for assignment_id in a_ids if assignment_id in accepting_course_by_id
    }
    for chunk in (a_ids[i:i + _ID_CHUNK] for i in range(0, len(a_ids), _ID_CHUNK)):
        for a in ((supabase_admin.table("class_assignments")
                   .select("*")
                   .in_("id", chunk)
                   .in_("cohort_id", cohort_ids)
                   .execute().data) or []):
            # Items are created eagerly at give time, so `publish_at` is the only
            # thing keeping a give scheduled for next week off the list;
            # `status` keeps draft and archived ones off it.
            #
            # The cohort filter keeps historical items from a membership that
            # has ended out of the active to-do list while allowing two active
            # classes at the same time.
            if is_assignment_open(a, now=now):
                by_id[a["id"]] = a

    server_timing.record_detail("assigned_items", (perf_counter() - _t_items) * 1000)
    # Record any Reading/Listening hand-in before deciding what this student
    # still owes: their test submission does not touch the class ledger, so
    # without this they would see work they have already done sitting under
    # "Cần nộp".
    #
    # Showing the list anyway when the repair fails is right — a broken repair
    # must not blank the page. Showing it WITHOUT SAYING SO is not: the one
    # thing that can go wrong here is a finished task still listed as owed, and
    # a student who trusts that list retakes work they have already handed in.
    #
    # Một khối riêng cho mỗi bộ đối chiếu: chúng đọc hai nguồn bằng chứng rời
    # nhau, nên gộp chung nghĩa là bộ này hỏng thì bộ kia không được thử.
    stale = False
    _t_rec = perf_counter()
    # Student-facing routes (/my-assignments, /me, /api/student/assigned) pass
    # reconcile_student_only=True so opening a class page only repairs the
    # authenticated student's own ledger rows, never a classmate's.
    course_repair_ids = [
        aid for aid, row in by_id.items() if row.get("skill") == "course"
    ]
    if read_only:
        items, stale = _project_handed_in_items(items, list(by_id.values()), course_repair_ids, student["id"])
    else:
        repair_scope = {"student_id": student["id"]} if reconcile_student_only else {}
        for what, fn in (
            ("test-attempts", lambda: reconcile_test_attempts(
                supabase_admin, list(by_id.values()), **repair_scope)),
            # Bài tập theo buổi cũng vậy, và còn nặng hơn: `end_session` ghi sổ
            # best-effort nên một lượt hỏng ở chặng CUỐI để bài nằm mãi ở "Cần nộp"
            # cho tới khi giáo viên tình cờ mở bảng. Em ấy thì thấy bài mình vừa
            # làm xong vẫn đang nợ.
            ("course", lambda: reconcile_course_items(supabase_admin, course_repair_ids,
                                                      **repair_scope)),
        ):
            try:
                fn()
            except Exception as exc:
                stale = True
                logger.warning("[class] reconcile skipped (%s): %s", what, exc)
        # Đọc lại SAU cả hai bộ, và ngoài khối bắt lỗi của chúng: một bộ hỏng vẫn
        # phải lấy được kết quả của bộ kia.
        try:
            items = _reread_items(student["id"], [i["id"] for i in items]) or items
        except Exception as exc:
            stale = True
            logger.warning("[class] reread items failed: %s", exc)
        # Mục 919 · D-1191: phủ Speaking chỉ đọc sau lần đọc lại (kể cả khi lỗi),
        # không bao giờ ghi sổ phía học viên (FR-103 / FR-078).
        items, speaking_stale = _project_speaking_handins(items, list(by_id.values()))
        stale = stale or speaking_stale
    server_timing.record_detail("assigned_reconcile", (perf_counter() - _t_rec) * 1000)

    # MỘT chỗ nhớ cho cả lượt gọi: trang lớp hỏi cùng một bank cho nhiều mục,
    # và một lượt đọc là đủ cho cả trang.
    _t_dec = perf_counter()
    writing_memo: Dict[str, bool | None] = {}
    visible_course_pairs = [
        (i, by_id[i["assignment_id"]])
        for i in items
        if i["assignment_id"] in by_id and by_id[i["assignment_id"]].get("skill") == "course"
    ]
    if visible_course_pairs:
        prefetch_banks_have_writing(
            [a.get("content_id") for _, a in visible_course_pairs],
            writing_memo,
        )
    expired_retry_item_ids = [
        str(i["id"])
        for i, a in visible_course_pairs
        if i.get("id")
        and i.get("timed_expires_at")
        and isinstance((i.get("mastery") or {}).get("attempts"), list)
        and (i.get("mastery") or {}).get("attempts")
    ]
    session_memo: Dict[str, list[Dict[str, Any]]] = {}
    if expired_retry_item_ids:
        from services.quiz_service.read_play import prefetch_expired_course_sessions
        session_memo = prefetch_expired_course_sessions(
            expired_retry_item_ids, db=supabase_admin,
        )
    out = [_decorate(i, by_id[i["assignment_id"]], now, writing_memo, session_memo=session_memo)
           for i in items if i["assignment_id"] in by_id]
    server_timing.record_detail("assigned_decorate", (perf_counter() - _t_dec) * 1000)
    out = [row for row in out
           if row["item_id"] in capped_item_ids
           or row.get("course_action") in _COURSE_WORK_ACTIONS]
    # ``None`` khác hẳn ``False``: truy vấn hình dạng bộ đề hỏng, chứ không phải
    # đã chứng minh bộ đề không có phần viết. Giữ danh sách dùng được nhưng bật
    # cùng cờ stale mà hai đường vá sổ dùng, để học viên không coi nhãn tạm thời
    # "Cần hoàn thành" là trạng thái chính thức.
    if any(row.get("writing_expected") is None for row in out):
        stale = True
    # Merge the writing gives in before the one sort so they interleave with the
    # ledger work by deadline — a writing task due today must sort above a
    # Speaking task due tomorrow, not into a separate block.
    out.extend(writing_out)
    stale = stale or writing_stale
    # Nearest deadline FIRST — this is a to-do list, so what is due today has to
    # be at the top. A give with no deadline is never urgent, so it sorts last
    # via its own key rather than by abusing the empty string.
    out.sort(key=_due_sort_key)
    return out, stale


def _my_assignments_sync(user_id: str, display_name: str | None) -> Dict[str, Any]:
    student = _student_for_user(user_id, display_name)

    if not student:
        return {"has_class": False, "assignments": []}

    # Archived classes are omitted (CLASSARCHIVE-0030 FR-001). A failed archive
    # lookup is an error, not "no class": both answers it could give are untrue.
    try:
        cohort_ids = active_cohort_ids_for_student(supabase_admin, student)
    except Exception as exc:
        logger.error("[class] my assignments class read failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải bài tập. Vui lòng thử lại.") from None
    if not cohort_ids:
        return {"has_class": False, "assignments": []}

    now = datetime.now(timezone.utc)
    try:
        rows, stale = _visible_assignments(
            student, now, cohort_ids, reconcile_student_only=True,
        )
        out: Dict[str, Any] = {
            "has_class": True, "class_count": len(cohort_ids), "assignments": rows,
        }
        if stale:
            out["homework_stale"] = True
        return out
    except Exception as exc:
        logger.error("[class] my assignments failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải bài tập. Vui lòng thử lại.") from None


@router.get("/my-assignments")
async def my_assignments(authorization: str | None = Header(default=None)):
    """Bài tập của học viên đang đăng nhập.

    A user with no linked student row, or a student in no class, gets an empty
    list and `has_class: false` — not a 404. Not being in a class is an ordinary
    state, and the home page needs to tell the two apart to decide whether to
    show the class card at all.
    """
    auth_user = await get_supabase_user(authorization)
    from services.student_service import account_display_name
    return await asyncio.to_thread(
        _my_assignments_sync, auth_user["id"], account_display_name(auth_user),
    )


class SelfPracticeSessionParams(BaseModel):
    mode: str
    part: int
    topic: str


class SelfPracticeLaunch(BaseModel):
    href: Optional[str] = None
    session_params: Optional[SelfPracticeSessionParams] = None


class SelfPracticeResponse(BaseModel):
    skill: Literal["speaking", "listening", "reading"]
    launch: SelfPracticeLaunch


@router.post(
    "/assignments/{item_id}/self-practice",
    response_model=SelfPracticeResponse,
    response_model_exclude_none=True,
)
async def self_practice_assignment(
    item_id: str,
    response: Response,
    authorization: str | None = Header(default=None),
):
    """"Tự luyện bài này" for a closed assignment (LEARNERCORE-0063 FR-100).

    Returns the public self-practice launch for the same paper; writes nothing
    (no item state, no ledger). 404 not the caller's / not visible / no longer
    in the class, 409 ``assignment_still_open`` or ``homework_attempt_in_progress``
    (a resumable homework attempt on the paper would be resumed instead),
    422 ``self_practice_unsupported``
    (vocab, grammar, course, Writing before G08) or
    ``self_practice_paper_unavailable`` (the paper is not open to public
    self-practice now; the assignment's own access is never borrowed).
    """
    from services import class_self_practice
    from services.student_service import account_display_name

    auth_user = await get_supabase_user(authorization)
    headers = {"Cache-Control": "private, no-store"}
    response.headers.update(headers)
    student = await asyncio.to_thread(
        _student_for_user, auth_user["id"], account_display_name(auth_user))
    if not student:
        raise HTTPException(404, "Không tìm thấy hồ sơ học viên", headers=headers)
    try:
        return await asyncio.to_thread(
            class_self_practice.self_practice, supabase_admin,
            student=student, item_id=item_id, now=datetime.now(timezone.utc),
            user_id=str(auth_user["id"]),
        )
    except class_self_practice.SelfPracticeError as exc:
        detail = exc.message if exc.status == 404 else {"error": exc.code, "message": exc.message}
        raise HTTPException(exc.status, detail, headers=headers) from None


@router.post(
    "/assignments/{item_id}/start",
    response_model=ClassStartResponse,
    response_model_exclude_unset=True,
    responses=MAINTENANCE_RESPONSES,
)
async def start_assignment(
    item_id: str,
    authorization: str | None = Header(default=None),
) -> ClassStartResponse:
    """Mở một bài Speaking được giao — trả về tham số để tạo session.

    Deliberately does NOT create the session itself. POST /sessions owns quota,
    daily caps and permission checks; duplicating any of that here would mean two
    places to keep in step, and the one here would be the one nobody remembers to
    update. The client posts to /sessions with these values plus
    `class_assignment_item_id`, and the completion hook closes the loop.

    Marks the item `opened` on first use — a stored fact (it happened), unlike
    late/missed which are derived.
    """
    auth_user = await get_supabase_user(authorization)
    from services.student_service import account_display_name
    student = await asyncio.to_thread(_student_for_user, auth_user["id"], account_display_name(auth_user))
    if not student:
        raise HTTPException(404, "Không tìm thấy hồ sơ học viên")

    rows = (
        (await asyncio.to_thread(supabase_admin.table("class_assignment_items").select("*")
        .eq("id", item_id).eq("student_id", student["id"])   # ownership in the query
        .limit(1).execute)).data
    ) or []
    if not rows:
        raise HTTPException(404, "Không tìm thấy bài tập của bạn")
    item = rows[0]

    a_rows = (
        (await asyncio.to_thread(supabase_admin.table("class_assignments").select("*")
        .eq("id", item["assignment_id"]).limit(1).execute)).data
    ) or []
    if not a_rows or not is_assignment_open(a_rows[0]):
        raise HTTPException(404, "Bài tập không còn mở")
    assignment = a_rows[0]
    from services import listening_blackeye as blackeye
    if await asyncio.to_thread(blackeye.assignment_is_blackeye, supabase_admin, assignment):
        blackeye.assignment_seam()
    skill = assignment.get("skill")
    cfg = assignment.get("content_config") or {}

    # ── Thứ tự ba cổng dưới đây LÀ MỘT QUYẾT ĐỊNH, không phải ngẫu nhiên ──
    #
    #   1. CÒN THUỘC LỚP ĐÃ GIAO — chặn TẤT CẢ, kể cả xem lại.
    #   2. mở lại phiên cũ     — được phép cả khi đã quá hạn.
    #   3. quá hạn             — chỉ chặn việc DỰNG PHIÊN MỚI.
    #
    # Cohort phải đứng ĐẦU: mục bài tập cố ý sống sót khi học viên chuyển lớp,
    # nên đặt nó sau bước 2 thì một em đã chuyển đi vẫn mở (và nộp tiếp) bài
    # của lớp cũ — đúng thứ `/my-assignments` cố tình giấu đi (codex #931).
    if not await asyncio.to_thread(
        student_is_active_in_cohort,
        supabase_admin, student["id"], str(assignment.get("cohort_id") or ""),
        student.get("cohort_id"),
    ):
        raise HTTPException(404, "Bạn không còn thuộc lớp đã giao bài này")

    # Lớp đã lưu trữ (CLASSARCHIVE-0030 FR-004, Variant A): mọi lối XEM LẠI bài
    # đã xong vẫn mở, còn mọi lối LÀM TIẾP hay BẮT ĐẦU đều nhận 409. Chỉ hỏi
    # trạng thái lớp ở những lối cần, để một lượt đọc lớp hỏng không chặn việc
    # xem lại kết quả. Lớp lưu trữ cũ (chưa áp dụng) vẫn nhận bài như trước.
    # Bài Course hỏi đúng luật của quiz_service: bài tính giờ đã mở đồng hồ
    # trước lúc lưu trữ (làn "finish") vẫn được quay lại làm nốt lượt đang chạy.
    async def refuse_if_class_archived(course_action: str | None = None) -> None:
        try:
            if skill == "course":
                cohort_row = await asyncio.to_thread(
                    cohort_archive_row, supabase_admin, assignment.get("cohort_id"))
                refused = course_start_archive_refused(
                    item, assignment, cohort_row, course_action)
            else:
                refused = not await asyncio.to_thread(
                    cohort_accepts_work, supabase_admin, assignment.get("cohort_id"))
        except Exception as exc:
            logger.error("[class] class archive state read failed item=%s: %s", item_id, exc)
            raise HTTPException(500, "Không mở được bài tập. Vui lòng thử lại.") from None
        if refused:
            raise cohort_archived_error(learner=True)

    # Bài Speaking ĐÃ CÓ phiên thì mở lại CHÍNH phiên ấy — kể cả khi đã quá hạn.
    #
    # Trước đây mỗi lần bấm "Làm bài" là dựng một phiên MỚI, nên bài vừa nói
    # nằm lại phiên cũ và học viên mở ra thấy trắng trơn; và quá hạn thì 409
    # chặn luôn cả việc XEM. Hai thứ ấy khác nhau: hết hạn là không nhận bài
    # MỚI, không phải xoá quyền đọc bài mình đã làm. Cấm nộp vẫn nguyên vẹn —
    # nó nằm ở `_record_class_hand_in` (mốc so là giờ phiên hoàn thành) và ở
    # phiếu làm bài (đọc `class_task.accepting` từ chính hàm này).
    existing = await asyncio.to_thread(_existing_speaking_session, item_id, auth_user["id"]) \
        if skill == "speaking" else None
    if existing and existing["status"] != "completed":
        # Mở lại phiên đang dở là làm tiếp bài, không phải xem lại.
        await refuse_if_class_archived()
    if existing:
        response = {
            "item_id":       item_id,
            "assignment_id": assignment["id"],
            "skill":         "speaking",
            "accepting":     bool(is_accepting_submissions(assignment)),
        }
        if existing["status"] == "completed":
            # A completed artifact is canonical history, not an active player.
            # Return semantic identity and let each client construct its own
            # current result route; never reopen a retired Legacy renderer just
            # because that renderer originally owned the session.
            response["result_session_id"] = existing["id"]
        else:
            response["session_id"] = existing["id"]
            response["renderer_affinity"] = existing["renderer_affinity"]
        return response

    writing_expected = (
        await asyncio.to_thread(bank_has_writing, assignment.get("content_id"))
        if (skill == "course" and item.get("passed_at")
            and not item.get("submitted_at")) else None
    )
    course_action = (await asyncio.to_thread(
        course_assignment_action_with_session_truth,
        item, assignment, writing_expected=writing_expected,
        bank_id=str(assignment.get("content_id") or ""),
        user_id=str(auth_user["id"]), db=supabase_admin,
    ) if skill == "course" else None)

    # Bài course đã đạt hoặc đã đóng hạn mở lại ở lane chỉ-đọc. Một dấu nộp cũ
    # không tự biến thành khoá: nếu bài chưa đạt/chưa đủ phần và hạn vừa được nới,
    # ``course_action`` giữ đường làm tiếp/revision/full retry mở.
    if skill == "course" and course_action == "expired_pending":
        return {
            "item_id":       item_id,
            "assignment_id": assignment["id"],
            "skill":         "course",
            "bank_id":       assignment.get("content_id"),
            "review_only":   True,
            "expiry_pending": True,
        }

    has_saved_attempt = any(
        isinstance(a, dict) and (a.get("completed") or a.get("pct") is not None)
        for a in (((item.get("mastery") or {}).get("attempts")) or [])
    ) if skill == "course" else False
    if (skill == "course"
            and course_action == "review"
            and (item.get("submitted_at") or item.get("passed_at") or has_saved_attempt)):
        runtime = ((assignment.get("content_config") or {}).get("runtime") or {})
        return {
            "item_id":       item_id,
            "assignment_id": assignment["id"],
            "skill":         "course",
            "bank_id":       assignment.get("content_id"),
            "review_only":   True,
            **({"runtime": "advanced_vocab"}
               if runtime.get("kind") == "advanced_vocab" else {}),
        }

    # Reading/Listening đã nộp phải mở lại ĐÚNG attempt đã đóng sổ. Đây là
    # đường học viên quay lại chữa bài sau khi rời màn kết quả, và đặc biệt là
    # sau khi admin phát explanation ở chế độ `admin_release`. Đặt trước cổng
    # deadline và trước kiểm tra trạng thái đề: hết hạn hoặc hạ đề khỏi kho chỉ
    # chặn lượt MỚI, không được xoá quyền đọc kết quả đã lưu.
    if skill == "grammar" and item.get("submitted_at"):
        if cfg.get("assignment_type") == "grammar_lesson":
            if item.get("artifact_kind") != "grammar_lesson_attempt" or not item.get("artifact_id"):
                raise HTTPException(409, "Bài đã hoàn tất nhưng chưa đối chiếu được lượt luyện Grammar.")
            return {
                "item_id": item_id,
                "assignment_id": assignment["id"],
                "skill": "grammar",
                "grammar_lesson_path": f"/grammar-lessons/assigned?assignment_item={quote(item_id)}",
            }
        if item.get("artifact_kind") != "grammar_diagnostic" or not item.get("artifact_id"):
            raise HTTPException(409, "Bài đã hoàn tất nhưng chưa đối chiếu được báo cáo.")
        return {
            "item_id": item_id,
            "assignment_id": assignment["id"],
            "skill": "grammar",
            "grammar_report_session_id": str(item["artifact_id"]),
        }

    if skill in ("reading", "listening") and item.get("submitted_at"):
        expected_kind = f"{skill}_attempt"
        attempt_id = item.get("artifact_id")
        if item.get("artifact_kind") != expected_kind or not attempt_id:
            raise HTTPException(
                409,
                "Bài đã nộp nhưng chưa đối chiếu được kết quả. Hãy tải lại trang.",
            )
        return {
            "item_id":           item_id,
            "assignment_id":     assignment["id"],
            "skill":             skill,
            "review_attempt_id": str(attempt_id),
        }

    if (skill == "grammar" and cfg.get("assignment_type") == "grammar_lesson"
            and item.get("state") == "opened"
            and not is_accepting_submissions(assignment)):
        return {
            "item_id": item_id,
            "assignment_id": assignment["id"],
            "skill": "grammar",
            "grammar_lesson_path": f"/grammar-lessons/assigned?assignment_item={quote(item_id)}",
        }

    # Every lane above only reads finished work; from here on the learner starts
    # or continues work, which an archived class no longer accepts (except a
    # timed Course run opened before the archive).
    await refuse_if_class_archived(course_action)

    # 409, not 404: the task exists and is theirs — it simply lapsed. Saying "not
    # found" would read as a bug to a student looking straight at it on the list.
    if not is_accepting_submissions(assignment):
        raise HTTPException(409, "Đã quá hạn nộp — bài tập này không còn nhận bài.")

    if skill not in ("speaking", "reading", "listening", "course", "grammar"):
        raise HTTPException(400, "Bài tập này chưa hỗ trợ mở trực tiếp.")

    # A timed Course clock starts together with the first canonical quiz
    # session (quiz_service.start_session).  Starting it on this navigation
    # endpoint can strand a learner who closes the tab before the player has
    # created any session to submit at time-out.
    # FR-016 maintenance: this lane starts (or first marks) the task. An item the
    # learner already opened (state moved on, or a timed Course whose clock has an
    # opened_at) is a resume and keeps working; only a never-started item is new work.
    await ablock_new_work_unless_resuming(
        lambda: item.get("state") not in (None, "assigned") or bool(item.get("opened_at"))
    )

    timed_course = skill == "course" and cfg.get("time_limit_minutes") is not None
    if item.get("state") == "assigned" and not timed_course:
        try:
            await asyncio.to_thread(supabase_admin.table("class_assignment_items").update({
                "state": "opened",
                "opened_at": datetime.now(timezone.utc).isoformat(),
            }).eq("id", item_id).eq("state", "assigned").execute)
        except Exception as exc:
            logger.warning("[class] could not mark item opened item=%s: %s", item_id, exc)

    timer = assignment_timer_state(item, assignment)
    if skill == "course" and timer.get("invalid"):
        raise HTTPException(409, "Cấu hình thời gian của bài không hợp lệ.")
    if skill == "course":
        # Bài tập theo buổi mở thẳng bằng id bank — không có phiên nào phải dựng
        # trước. Chính bài giao này là thứ cho phép `get_bank_for_play` mở bank
        # ấy ra (bank giáo trình không xuất bản và không nằm trong danh sách tự
        # chọn), nên trả id ở đây là đủ và không lộ thêm gì.
        runtime = (cfg.get("runtime") or {})
        from services import course_result_release as _release_mod
        if (item.get("submitted_at")
                and (await run_in_threadpool(
                    _release_mod.result_gate,
                    item_id, user_id=auth_user["id"], item=item, assignment=assignment,
                )).sealed_score):
            # FR-098: collapse course_action on submitted unreleased teacher_release tests.
            course_action = "review"
        return {
            "item_id":       item_id,
            "assignment_id": assignment["id"],
            "skill":         skill,
            "bank_id":       assignment.get("content_id"),
            "course_action": course_action,
            **({"runtime": "advanced_vocab"}
               if runtime.get("kind") == "advanced_vocab" else {}),
            "timer":         timer,
        }

    if skill == "speaking":
        # The client posts these to /sessions — which owns quota, the daily cap
        # and permissions — then lands on the practice page by session_id.
        return {
            "item_id":       item_id,
            "assignment_id": assignment["id"],
            "skill":         skill,
            "session_params": {
                "mode":  cfg.get("mode") or "practice",
                "part":  cfg.get("part") or 1,
                "topic": cfg.get("topic") or "",
                "class_assignment_item_id": item_id,
            },
        }

    if skill == "grammar":
        if cfg.get("assignment_type") == "grammar_lesson":
            return {
                "item_id": item_id,
                "assignment_id": assignment["id"],
                "skill": "grammar",
                "grammar_lesson_path": f"/grammar-lessons/assigned?assignment_item={quote(item_id)}",
            }
        return {
            "item_id": item_id,
            "assignment_id": assignment["id"],
            "skill": "grammar",
            "grammar_path": f"/grammar-checkup?assignment_item={quote(item_id)}",
        }

    # Reading/Listening enter through the runtime admission route. No attempt is
    # created here — the selected player owns its attempt lifecycle, and a
    # parallel "start" path would mean two places deciding when it begins.
    #
    # `class_item` is what ties the two together. The page passes it back when
    # it creates the attempt, so the attempt row records WHICH homework it was
    # done for. Without it the ledger would have to infer ownership from the
    # paper and the clock, which cannot be made right: the same paper can be
    # given twice, given and reopened, or practised freely on the side.
    test_uuid = assignment.get("content_id")
    if not test_uuid:
        raise HTTPException(400, "Bài tập này chưa gắn đề.")

    # The paper was checked when the task was given, but that was days ago: it
    # can since have been unpublished, reserved for a mock sitting, or had its
    # audio cleared. Sending the student to a page that answers 404/422 while
    # the ledger keeps counting the task as owed is the worst of both — say so
    # here instead.
    if skill == "listening":
        rows = (
            (await asyncio.to_thread(supabase_admin.table("listening_tests")
            .select("id, status, exam_only, is_public, public_practice_enabled, "
                    "full_audio_storage_path, assembled_audio_storage_path")
            .eq("id", test_uuid).limit(1).execute)).data
        ) or []
        if not rows or (rows[0].get("status") or "") != "published":
            raise HTTPException(409, "Đề nghe của bài tập này hiện không mở được.")
        if (not _paper_is_public(rows[0])
                and cfg.get("delivery_mode") != "assigned_practice"):
            raise HTTPException(409, "Đề nghe của bài tập này hiện không mở được.")
        if not (rows[0].get("assembled_audio_storage_path")
                or rows[0].get("full_audio_storage_path")):
            raise HTTPException(409, "Đề nghe này chưa có audio sẵn sàng.")
        drill = cfg.get("skill_drill") or {}
        if drill.get("dictation_required"):
            submitted_query = (supabase_admin.table("listening_test_attempts").select("id")
                               .eq("class_assignment_item_id", item_id).eq("user_id", auth_user["id"])
                               .eq("test_id", test_uuid).eq("status", "submitted").limit(1))
            listening_submitted = (await asyncio.to_thread(submitted_query.execute)).data
            if listening_submitted:
                return {
                    "item_id": item_id, "assignment_id": assignment["id"], "skill": skill,
                    "player_surface": "listening_dictation",
                    "player_query": {"test_id": str(test_uuid), "class_item": item_id},
                    "open_url": (f"/core-player/launch?surface=listening_dictation"
                                 f"&test_id={quote(test_uuid)}&class_item={quote(item_id)}"),
                }
        # Listening uses the row id at both ends — one identifier throughout.
        player_surface = "listening_test"
        player_query = {"id": str(test_uuid), "class_item": item_id}
        url = (f"/core-player/launch?surface={player_surface}"
               f"&id={quote(test_uuid)}&class_item={quote(item_id)}")
    else:
        # Reading needs BOTH ids and they are different columns. The reader page
        # resolves ?test_id= against reading_tests.test_id (the public code,
        # mig 086), while reading_test_attempts.test_id stores the row UUID. The
        # ledger keeps the UUID because that is what the hand-in is matched on;
        # the link has to carry the code or the paper opens to a 404.
        row = (
            (await asyncio.to_thread(supabase_admin.table("reading_tests").select(
                "test_id, status, exam_only, is_public, public_practice_enabled"
            )
            .eq("id", test_uuid).limit(1).execute)).data
        ) or []
        code = (row[0].get("test_id") if row else None)
        if not code:
            raise HTTPException(404, "Không tìm thấy đề đọc của bài tập này.")
        if ((row[0].get("status") or "") != "published"
                or (not _paper_is_public(row[0])
                    and cfg.get("delivery_mode") != "assigned_practice")):
            raise HTTPException(409, "Đề đọc của bài tập này hiện không mở được.")
        player_surface = "reading_exam"
        player_query = {"test_id": str(code), "class_item": item_id}
        url = (f"/core-player/launch?surface={player_surface}"
               f"&test_id={quote(code)}&class_item={quote(item_id)}")
    return {
        "item_id":       item_id,
        "assignment_id": assignment["id"],
        "skill":         skill,
        # Semantic fields are canonical for current clients. `open_url` stays
        # during the N/N-1 rollout so the previous My Class client can still
        # navigate, but it now points at runtime admission instead of Legacy.
        "player_surface": player_surface,
        "player_query":  player_query,
        "open_url":      url,
    }


def _my_class_sync(
    user_id: str,
    display_name: str | None,
    summary: bool,
) -> Dict[str, Any]:
    student = _student_for_user(user_id, display_name)

    if not student:
        return {"has_class": False}

    now = datetime.now(timezone.utc)
    degraded: list[str] = []

    # Archived classes are omitted (CLASSARCHIVE-0030 FR-001). When the class
    # read behind that filter fails, the page keeps its "a broken class query
    # still lists work" contract: it falls back to every active membership and
    # says so through `degraded: ["class"]` instead of claiming "chưa có lớp".
    try:
        cohort_ids = active_cohort_ids_for_student(supabase_admin, student)
    except Exception as exc:
        logger.warning("[class] archived-class filter read failed: %s", exc)
        cohort_ids = active_cohort_ids_for_student(
            supabase_admin, student, include_archived=True,
        )
        degraded.append("class")
    if not cohort_ids:
        return {"has_class": False}

    cohorts: list[Dict[str, Any]] = []
    try:
        rows = (
            supabase_admin.table("cohorts")
            .select("id, name, description, course_id")
            .in_("id", cohort_ids).execute().data
        ) or []
        course_ids = list({row["course_id"] for row in rows if row.get("course_id")})
        course_by_id = {}
        if course_ids:
            crows = (supabase_admin.table("courses").select("id, code, name")
                     .in_("id", course_ids).execute().data) or []
            course_by_id = {row["id"]: {"code": row.get("code"), "name": row.get("name")}
                            for row in crows}
        for row in rows:
            row["course"] = course_by_id.get(row.get("course_id"))
        primary = str(student.get("cohort_id") or "")
        cohorts = sorted(rows, key=lambda row: (
            str(row.get("id")) != primary, (row.get("name") or "").casefold()))
    except Exception as exc:
        logger.warning("[class] cohort read failed: %s", exc)
        if "class" not in degraded:
            degraded.append("class")
        cohorts = [{"id": cohort_id, "name": None, "description": None,
                    "course_id": None, "course": None}
                   for cohort_id in cohort_ids]

    # LEARNERCORE-0063 FR-120 (OQ17): teacher and weekly schedule from mig 441.
    # A failed read empties both fields and says so through `class_meta`; it
    # never reads as "this class has no teacher".
    meta, meta_ok = _class_meta_for([row.get("id") for row in cohorts])
    for row in cohorts:
        instructor, schedule = meta.get(str(row.get("id") or ""), (None, []))
        row["instructor"] = instructor
        row["weekly_schedule"] = schedule
    if not meta_ok:
        degraded.append("class_meta")

    cohort_names = {str(row["id"]): row.get("name") for row in cohorts if row.get("id")}

    lessons: list = []
    # Skipped entirely for the home strip: this is the unbounded part of the
    # payload and the strip never reads it.
    if not summary:
      try:
        lessons = _paged_items_of(
            "class_lessons",
            lambda q: q.in_("cohort_id", cohort_ids).eq("is_published", True),
        )
        for lesson in lessons:
            lesson["cohort_name"] = cohort_names.get(str(lesson.get("cohort_id") or ""))
        # Same ordering the admin list uses (lesson_no NULLS LAST, then date), so
        # a student and their teacher are always looking at the same sequence.
        lessons.sort(key=lambda r: (
            r.get("lesson_no") is None, r.get("lesson_no") or 0,
            r.get("lesson_date") or "", r.get("created_at") or "",
        ))
      except Exception as exc:
        logger.warning("[class] lessons read failed: %s", exc)
        degraded.append("lessons")

    assignments: list = []
    try:
        assignments, homework_stale = _visible_assignments(
            student, now, cohort_ids, reconcile_student_only=True,
        )
        for row in assignments:
            assignment = row.get("assignment") or {}
            assignment["cohort_name"] = cohort_names.get(
                str(assignment.get("cohort_id") or ""))
        if homework_stale:
            # Same word the admin Progress tab uses for the same condition:
            # the rows are real, they may just be missing the newest hand-in.
            degraded.append("homework_stale")
    except Exception as exc:
        logger.warning("[class] assignments read failed: %s", exc)
        degraded.append("assignments")

    # Counts come from the same list the page renders, so the summary can never
    # disagree with the rows underneath it.
    progress = _progress_summary(assignments, now) if "assignments" not in degraded else None

    result: Dict[str, Any] = {
        "has_class": True,
        "class":     cohorts[0] if cohorts else {},
        "classes":   cohorts,
        "class_count": len(cohort_ids),
        "progress":  progress,
    }
    if not summary:
        result["student"] = {"full_name": student.get("full_name"),
                             "student_code": student.get("student_code")}
        result["lessons"] = lessons
        result["assignments"] = assignments
    if degraded:
        result["degraded"] = degraded
    return result


@router.get("/me")
async def my_class(
    summary: bool = False,
    authorization: str | None = Header(default=None),
):
    """Trang lớp của học viên — lớp, buổi học, bài tập, tiến độ, trong một lượt gọi.

    `summary=true` trả bản GỌN cho thẻ ở trang chủ: chỉ tên lớp, khoá, và các con
    số tiến độ. Thẻ đó chỉ đọc bấy nhiêu, nhưng bản đầy đủ kéo về MỌI buổi học đã
    đăng — kể cả `body_md` không giới hạn độ dài và danh sách tài liệu — nên mỗi
    lần mở trang chủ lại nặng thêm theo lượng nội dung giảng viên soạn. Bản gọn
    bỏ hẳn phần buổi học và không trả mảng bài tập, chỉ trả phần đếm.

    Shaped for the page rather than the tables: one round-trip, because the class
    page shows all four together and three sequential fetches would make it
    flash through three half-states.

    `has_class: false` is an ordinary answer, not a 404 — most learners are on a
    mass code and belong to no class. The page shows a plain explanation and the
    home card hides itself.

    Each block is built independently and a failure downgrades only that block
    (`degraded: [...]`), mirroring services/student_home_aggregator: a class page
    that 500s because the lessons query hiccuped would hide the homework too,
    which is the part the student actually needs.
    """
    auth_user = await get_supabase_user(authorization)
    from services.student_service import account_display_name
    return await asyncio.to_thread(
        _my_class_sync, auth_user["id"], account_display_name(auth_user), summary,
    )


_START_RE = re.compile(r"^([01][0-9]|2[0-3]):[0-5][0-9]$")


def _schedule_slots(value) -> list[Dict[str, Any]]:
    """`weekly_schedule` as `[{dow, start}]`; null or any malformed slot → []."""
    if not isinstance(value, list):
        return []
    slots = []
    for slot in value:
        if not isinstance(slot, dict):
            return []
        dow, start = slot.get("dow"), slot.get("start")
        if (not isinstance(dow, int) or isinstance(dow, bool) or not 1 <= dow <= 7
                or not isinstance(start, str) or not _START_RE.match(start)):
            return []
        slots.append({"dow": dow, "start": start})
    return slots


def _class_meta_for(cohort_ids: list) -> tuple[Dict[str, tuple], bool]:
    """FR-120: `{cohort_id: (instructor | None, weekly_schedule)}` and whether
    the read worked. One `cohorts` read for the classes already in the
    response, one `users` read for their teachers. Only `display_name` is
    shown to a learner (never the teacher's email); an empty name is null."""
    ids = [str(c) for c in cohort_ids if c]
    if not ids:
        return {}, True
    try:
        rows = (
            supabase_admin.table("cohorts").select("id, instructor_id, weekly_schedule")
            .in_("id", ids).execute().data
        ) or []
        teacher_ids = list({str(r["instructor_id"]) for r in rows if r.get("instructor_id")})
        names: Dict[str, str] = {}
        if teacher_ids:
            users = (
                supabase_admin.table("users").select("id, display_name")
                .in_("id", teacher_ids).execute().data
            ) or []
            names = {str(u["id"]): (u.get("display_name") or "").strip() for u in users}
    except Exception as exc:
        logger.warning("[class] class meta read failed: %s", exc)
        return {}, False
    out: Dict[str, tuple] = {}
    for row in rows:
        name = names.get(str(row.get("instructor_id") or ""), "")
        out[str(row.get("id"))] = ({"name": name} if name else None,
                                   _schedule_slots(row.get("weekly_schedule")))
    return out, True


def _progress_summary(assignments: list, now: datetime) -> Dict[str, Any]:
    """Counts for the header strip.

    `missing` is work whose deadline has passed with nothing submitted — the
    number worth acting on. A course hand-in reopened for remaining sections or
    retry moves back to `todo`; its preserved receipt must not make Home claim
    there is no work left. Everything else not yet due is also `todo`.

    `missing` splits in two, by the rule Today uses (`classify_overdue`):
    `overdue_open` is still accepted and recent, `overdue_past` is closed or
    older than the cut-off. `overdue_open + overdue_past == missing`; `todo`
    and `missing` keep their meaning for the pages that read them.
    """
    # Lazy: services.student_today (imported by student_assigned) reads this module.
    from services.student_assigned import classify_overdue

    total = len(assignments)
    submitted = sum(1 for a in assignments
                    if a["submitted_at"]
                    and a.get("course_action") not in _COURSE_WORK_ACTIONS)
    late = sum(1 for a in assignments
               if a["is_late"]
               and a.get("course_action") not in _COURSE_WORK_ACTIONS)
    missing_rows = [a for a in assignments if a["is_missing"]]
    missing = len(missing_rows)
    overdue_open = sum(1 for a in missing_rows if classify_overdue(a, now) == "open")
    return {
        "total":     total,
        "submitted": submitted,
        "todo":      total - submitted - missing,
        "missing":   missing,
        "overdue_open": overdue_open,
        "overdue_past": missing - overdue_open,
        "late":      late,
        # Punctuality over recorded hand-ins only: dividing by `total` would
        # drag the figure down for work that is not due yet.
        "on_time_pct": (round((submitted - late) / submitted * 100) if submitted else None),
    }


def _paged_items_of(table: str, apply_filters, columns: str = "*") -> list:
    """Every matching row of `table`, paged (PostgREST caps un-ranged reads)."""
    rows: list = []
    start = 0
    while True:
        page = (
            apply_filters(supabase_admin.table(table).select(columns))
            .order("id").range(start, start + _PAGE - 1).execute().data
        ) or []
        rows.extend(page)
        if len(page) < _PAGE:
            return rows
        start += _PAGE


class ClassLateNoteResponse(BaseModel):
    late: bool
    due_at: Optional[str] = None


_LATE_NOTE_SOURCES: dict[str, tuple[str, str, str]] = {
    "reading": ("reading_test_attempts", "submitted", "submitted_at"),
    "listening": ("listening_test_attempts", "submitted", "submitted_at"),
    "speaking": ("sessions", "completed", "completed_at"),
}


def _compute_late_note_sync(user_id: str, kind: str, attempt_id: str) -> ClassLateNoteResponse:
    """Mục 929 · D-1202: chỉ đọc để báo kết quả nộp sau hạn không được lớp ghi nhận."""
    if kind == "writing":
        return ClassLateNoteResponse(late=False, due_at=None)
    table, done_status, ts_col = _LATE_NOTE_SOURCES[kind]
    try:
        rows = (
            supabase_admin.table(table)
            .select(f"id, user_id, status, {ts_col}, class_assignment_item_id, sitting_id")
            .eq("id", attempt_id)
            .limit(1)
            .execute()
            .data
        ) or []
    except Exception as exc:
        code = str(getattr(exc, "code", "") or "").strip()
        if code == "22P02" or "invalid input syntax for type uuid" in str(exc).lower():
            raise HTTPException(status_code=404, detail="Không tìm thấy lượt làm bài.") from exc
        raise
    if not rows or str(rows[0].get("user_id") or "") != user_id:
        raise HTTPException(status_code=404, detail="Không tìm thấy lượt làm bài.")
    attempt = rows[0]
    if attempt.get("sitting_id"):
        return ClassLateNoteResponse(late=False, due_at=None)
    if attempt.get("status") != done_status:
        return ClassLateNoteResponse(late=False, due_at=None)
    item_id = attempt.get("class_assignment_item_id")
    if not item_id:
        return ClassLateNoteResponse(late=False, due_at=None)
    submitted_dt = _at(attempt.get(ts_col))
    if submitted_dt is None:
        return ClassLateNoteResponse(late=False, due_at=None)

    item_rows = (
        supabase_admin.table("class_assignment_items")
        .select("id, assignment_id, submitted_at")
        .eq("id", item_id)
        .limit(1)
        .execute()
        .data
    ) or []
    if not item_rows:
        return ClassLateNoteResponse(late=False, due_at=None)
    item = item_rows[0]
    if item.get("submitted_at"):
        return ClassLateNoteResponse(late=False, due_at=None)

    assignment_rows = (
        supabase_admin.table("class_assignments")
        .select("id, due_at, status")
        .eq("id", item["assignment_id"])
        .limit(1)
        .execute()
        .data
    ) or []
    if not assignment_rows:
        return ClassLateNoteResponse(late=False, due_at=None)
    due_raw = assignment_rows[0].get("due_at")
    due_dt = _at(due_raw)
    if due_dt is None:
        return ClassLateNoteResponse(late=False, due_at=None)
    if submitted_dt <= due_dt:
        return ClassLateNoteResponse(late=False, due_at=due_raw)

    others = _paged_items_of(
        table,
        lambda q: (
            q.eq("user_id", user_id)
            .eq("class_assignment_item_id", item_id)
            .eq("status", done_status)
        ),
        columns=f"id, {ts_col}",
    )
    for other in others:
        if str(other.get("id") or "") == str(attempt_id):
            continue
        other_dt = _at(other.get(ts_col))
        if other_dt is not None and other_dt <= due_dt:
            return ClassLateNoteResponse(late=False, due_at=due_raw)
    return ClassLateNoteResponse(late=True, due_at=due_raw)


@router.get("/late-note", response_model=ClassLateNoteResponse)
async def get_class_late_note(
    kind: Literal["reading", "listening", "speaking", "writing"],
    attempt_id: str,
    response: Response,
    authorization: str | None = Header(default=None),
):
    """Báo lượt làm bài lớp có nộp sau hạn mà chưa được ghi nhận vào sổ lớp hay không."""
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    user_id = str(auth_user["id"])
    try:
        return await asyncio.to_thread(_compute_late_note_sync, user_id, kind, attempt_id)
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning("[class] late-note read failed user=%s kind=%s: %s", user_id, kind, exc)
        raise HTTPException(status_code=500, detail="Không kiểm tra được hạn nộp bài lớp.") from exc


def _reread_items(student_id: str, item_ids: list) -> list:
    """Re-read the student's items after a reconciliation wrote to them.

    Without this the page renders the rows fetched BEFORE the repair, so a
    hand-in just recorded still shows as outstanding until the next load —
    which is the very thing the repair exists to prevent.
    """
    if not item_ids:
        return []
    out: list = []
    for chunk in (item_ids[i:i + _ID_CHUNK] for i in range(0, len(item_ids), _ID_CHUNK)):
        out.extend((
            supabase_admin.table("class_assignment_items").select("*")
            .eq("student_id", student_id).in_("id", chunk).execute().data
        ) or [])
    return out
