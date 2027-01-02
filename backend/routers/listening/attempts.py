"""routers.listening.attempts — Listening test attempts (BACKENDSPLIT-0076 T008).

The last block of the former single-file routers/listening.py (lines
7702–9558), cut and pasted unchanged: the two admin attempt read routes and
the student attempt lifecycle (start, save answers, playback-started,
renderer-affinity, check, submit, review, practice windows, Black Eye U1).
The package re-exports every name; tests patch ``routers.listening``, never
this module (see __init__.py).
"""

from __future__ import annotations

from services.maintenance_guard import ablock_new_work_unless_resuming
from services.maintenance_guard import MAINTENANCE_RESPONSES
from services.listening_test_grader import score_fields as listening_score_fields
import asyncio
import hashlib
import json
import threading
import time
import uuid
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Any, Literal, Optional
from fastapi import (
    APIRouter, File, Header, HTTPException, Path, Query, Response,
    UploadFile,
)
from postgrest.exceptions import APIError
from pydantic import BaseModel, ConfigDict, Field
from models.listening_blackeye import (
    BlackEyeLearnerBinding, BlackEyeAttemptState, BlackEyeActivityReview,
    BlackEyeUnitPublic, BlackEyeSaveAck, BlackEyeInProgress,
)
from services import listening_blackeye as blackeye
from services import other_open_attempt
from services.analytics import fire_event
from starlette.concurrency import run_in_threadpool
from config import settings
from database import supabase_admin
from services.core_attempt_observation import (
    admit_start, bind_owned_attempt, note_abandoned_dictation_attempt, note_abandoned_exam_attempts, note_persisted_exam_result, observe_operation,
    record_explicit_exam_abandonment,
)
from services.class_assignment_service import (
    active_exam_assignment_references,
    DeadlinePassedError,
    ItemNotFoundError,
    TaskMismatchError,
    validate_class_item_for_test,
)
from services import cambridge_access_gate
from services.class_archive_service import require_class_attempt_accepts_work
from services.name_search import fetch_ordered_rows_for_user_batches, matching_ids
from services.pg_search import ilike_or_filter
from models.admin_listening_attempts import (
    AdminListeningAttemptDetailResponse,
    AdminListeningAttemptListResponse,
)
from services.active_player_lifecycle import (
    is_active_player_expired_error,
    is_resume_active,
    require_resume_active,
    resume_expires_at,
)
from models.listening_source_collection import SOURCE_PROGRAMME, SOURCE_CONTRACT
from models.listening_programmes import (
    ListeningAttemptReviewResponse,
    ListeningContentListResponse,
    ListeningGuidedStateResponse,
    ListeningLessonDetailResponse,
    ListeningLessonListResponse,
    ListeningOverviewResponse,
    ListeningPackageStatusRequest,
    ListeningPackageStatusResponse,
    ListeningPlayerResponse,
    ListeningTestListResponse,
)
from ._common import (
    _assemble_listening_review, _fetch_attempt_or_404, _rebase_audio_window,
    _require_auth, _rows_by_id, admin_router, logger, require_admin, user_router,
)
from .student_fulltest import (
    ListeningAttemptAbandonRequest, ListeningAttemptSubmitRequest,
    ListeningWriteLeaseRenewRequest, ListeningWriteLeaseRenewResponse,
    ListeningWriteLeaseTakeResponse,
    PracticeCheckRequest, TestAttemptAnswerPatchRequest,
    _ListeningAttemptPlaybackStartedRequest, _ListeningAttemptRendererAffinityRequest,
    _ListeningAttemptStartRequest, _assert_listening_exam_content_allowed,
)
from .dictation import (
    _dictation_attempt_or_404,
)


# ── Admin: lượt làm bài nghe của học viên (mini/drill/full) ──────────────────
# Audit 2026-07-17 (AUDIT_LISTENING_ACTIVITY_REPORTING): listening_test_attempts
# giữ toàn bộ hoạt động thật của học viên nhưng không có mặt đọc admin nào —
# 2 endpoint dưới đây trả lời "ai làm bài nào, bao lâu, đúng bao nhiêu, sai ở đâu".


def _iso_to_dt(s):
    from datetime import datetime
    if not s:
        return None
    try:
        return datetime.fromisoformat(str(s).replace("Z", "+00:00"))
    except ValueError:
        return None


def _attempt_duration_seconds(row: dict) -> int | None:
    """Thời lượng làm bài = submitted_at - started_at (None khi chưa nộp)."""
    a = _iso_to_dt(row.get("started_at"))
    b = _iso_to_dt(row.get("submitted_at"))
    if not a or not b:
        return None
    return max(0, int((b - a).total_seconds()))


def _attempt_public_shape(r: dict, users: dict, tests: dict) -> dict:
    from services.listening_test_grader import scored_question_count
    gd = r.get("grading_details") or []
    total_q = scored_question_count(gd) if gd else None
    score = r.get("score")
    u = users.get(r.get("user_id")) or {}
    t = tests.get(r.get("test_id")) or {}
    # Never infer a historical attempt's policy from an edited current test.
    # Unversioned legacy rows use the same diagnostic default as submit/review.
    scoring_policy = r.get("scoring_policy") or "diagnostic"
    if scoring_policy not in {"diagnostic", "report_only"}:
        raise HTTPException(503, "Không đọc được chế độ tính điểm đã lưu của lượt làm bài.")
    return {
        "id":               r.get("id"),
        "status":           r.get("status"),
        "scoring_policy":   scoring_policy,
        **listening_score_fields(score, gd),
        "total_questions":  total_q,
        "accuracy":         (round(score / total_q, 4)
                             if score is not None and total_q else None),
        "duration_seconds": _attempt_duration_seconds(r),
        # KHÔNG trả audio_duration_listened_seconds: chưa có write path nào ghi
        # nó (luôn = default 0 của mig 068) — hiện "Đã nghe 0s" là misleading.
        # Thêm lại khi có tracking playback thật (review P1, PR #808).
        "started_at":       r.get("started_at"),
        "submitted_at":     r.get("submitted_at"),
        "created_at":       r.get("created_at"),
        "user": {"id": r.get("user_id"), "email": u.get("email"),
                 "display_name": u.get("display_name")},
        "test": {"id": r.get("test_id"), "test_id": t.get("test_id"),
                 "title": t.get("title"), "test_type": t.get("test_type")},
    }


@admin_router.get("/attempts", response_model=AdminListeningAttemptListResponse)
async def admin_list_listening_attempts(
    user_query: str | None = Query(default=None),
    test_query: str | None = Query(default=None),
    test_type: str | None = Query(default=None),
    status: str | None = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(default=None),
):
    """Admin: list lượt làm bài nghe (newest first) kèm danh tính học viên + bài.

    - user_query: khớp email/display_name (ilike) — admin gõ tên/email, không UUID.
    - test_query: khớp test_id ngoài (ILR-LIS-…) hoặc title (ilike).
    - test_type: full | mini | drill | practice. status: in_progress | submitted | abandoned.
    Trả {items, total, limit, offset}; item KHÔNG mang grading_details (xem detail).
    """
    await require_admin(authorization)
    if status and status not in {"in_progress", "submitted", "abandoned"}:
        raise HTTPException(422, "status phải là in_progress | submitted | abandoned.")
    # Mọi giá trị test_type mà listening_tests cho phép (CHECK, migration 173)
    # đều phải lọc được ở đây — nếu không, lượt làm bài của loại mới vẫn nằm
    # trong listening_test_attempts nhưng admin không có cách nào lọc ra.
    if test_type and test_type not in {"full", "mini", "drill", "practice"}:
        raise HTTPException(422, "test_type phải là full | mini | drill | practice.")
    return await run_in_threadpool(
        _admin_list_listening_attempts_sync,
        user_query=user_query,
        test_query=test_query,
        test_type=test_type,
        status=status,
        limit=limit,
        offset=offset,
    )


def _apply_hidden_listening_tests(query, hidden_ids: list[str], *, key: str = "test_id"):
    for start in range(0, len(hidden_ids), 100):
        query = query.or_(f"{key}.is.null,{key}.not.in.({','.join(hidden_ids[start:start + 100])})")
    return query


def _admin_list_listening_attempts_sync(
    *,
    user_query: str | None,
    test_query: str | None,
    test_type: str | None,
    status: str | None,
    limit: int,
    offset: int,
) -> dict:
    # Resolve các filter dạng text → danh sách id TRƯỚC khi query attempts.
    user_ids: list[str] | None = None
    if user_query:
        user_ids = matching_ids(
            lambda: supabase_admin.table("users").select("id,email,display_name"),
            columns=("email", "display_name"),
            term=user_query,
        )
        if user_ids is not None and not user_ids:
            return {
                "items": [], "total": 0, "limit": limit, "offset": offset,
                "association_lookup_failed": False,
                "association_lookup_failures": [],
            }

    test_ids: list | None = None
    if test_query or test_type:
        t_q = supabase_admin.table("listening_tests").select("id")
        if test_query:
            t_q = t_q.or_(ilike_or_filter(["test_id", "title"], test_query.strip()))
        if test_type:
            t_q = t_q.eq("test_type", test_type)
        t_res = t_q.limit(1000).execute()
        test_ids = [r["id"] for r in (t_res.data or [])]
        if not test_ids:
            return {
                "items": [], "total": 0, "limit": limit, "offset": offset,
                "association_lookup_failed": False,
                "association_lookup_failures": [],
            }

    hidden_ids = blackeye.hidden_test_ids(supabase_admin)
    select_fields = (
        "id,user_id,test_id,status,score,grading_details,started_at,"
        "submitted_at,created_at,scoring_policy"
    )
    if user_ids is not None:
        def _build_batch(user_batch: list[str]):
            bq = supabase_admin.table("listening_test_attempts").select(select_fields, count="exact")
            if status:
                bq = bq.eq("status", status)
            bq = bq.in_("user_id", user_batch)
            if test_ids is not None:
                bq = bq.in_("test_id", test_ids)
            return _apply_hidden_listening_tests(bq, hidden_ids, key="test_id")

        matching_rows, total = fetch_ordered_rows_for_user_batches(
            _build_batch, user_ids, offset + limit,
        )
        rows = matching_rows[offset:offset + limit]
    else:
        q = supabase_admin.table("listening_test_attempts").select(select_fields, count="exact")
        if status:
            q = q.eq("status", status)
        if test_ids is not None:
            q = q.in_("test_id", test_ids)
        q = _apply_hidden_listening_tests(q, hidden_ids, key="test_id")
        res = (
            q.order("created_at", desc=True)
            .order("id", desc=True)
            .range(offset, offset + limit - 1)
            .execute()
        )
        rows = res.data or []
        total = getattr(res, "count", None) or 0

    lookup_failures: set[str] = set()
    users = _rows_by_id("users", [r.get("user_id") for r in rows],
                        "id,email,display_name", lookup_failures=lookup_failures)
    tests = _rows_by_id("listening_tests", [r.get("test_id") for r in rows],
                        "id,test_id,title,test_type", lookup_failures=lookup_failures)
    return {
        "items": [_attempt_public_shape(r, users, tests) for r in rows],
        "total": total,
        "limit": limit, "offset": offset,
        # Không được biến lỗi join thành danh tính/bài thật sự trống. UI admin
        # cần phân biệt canonical absence với visibility/read failure.
        "association_lookup_failed": bool(lookup_failures),
        "association_lookup_failures": sorted(lookup_failures),
    }


def _admin_get_listening_attempt_sync(attempt_id: str) -> dict:
    blackeye.guard_generic_target(supabase_admin, attempt_id=attempt_id)
    res = (supabase_admin.table("listening_test_attempts").select("*")
           .eq("id", attempt_id).limit(1).execute())
    if not res.data:
        raise HTTPException(404, "Không tìm thấy lượt làm bài.")
    r = res.data[0]
    lookup_failures: set[str] = set()
    users = _rows_by_id("users", [r.get("user_id")], "id,email,display_name",
                        lookup_failures=lookup_failures)
    tests = _rows_by_id("listening_tests", [r.get("test_id")],
                        "id,test_id,title,test_type", lookup_failures=lookup_failures)
    out = _attempt_public_shape(r, users, tests)
    out["grading_details"] = r.get("grading_details") or []
    out["trap_analytics"] = r.get("trap_analytics") or {}
    out["band_estimate"] = r.get("band_estimate")
    out["association_lookup_failed"] = bool(lookup_failures)
    out["association_lookup_failures"] = sorted(lookup_failures)
    return out


@admin_router.get("/attempts/{attempt_id}", response_model=AdminListeningAttemptDetailResponse)
async def admin_get_listening_attempt(
    attempt_id: str,
    authorization: str | None = Header(default=None),
):
    """Admin: chi tiết 1 lượt làm bài — per-question grading_details (học viên trả
    lời gì, đáp án, trap caught/missed) + trap_analytics + band ước lượng."""
    await require_admin(authorization)
    return await run_in_threadpool(_admin_get_listening_attempt_sync, attempt_id)


def _get_in_progress_listening_attempt_sync(
    test_id: str,
    user_id: str,
    sitting_id: str | None,
    class_item: str | None,
    standalone: bool,
) -> Any:
    test_type = None  # known only where the drill check reads it
    target = blackeye.test_identity(supabase_admin, test_id, missing_status=None)
    if blackeye.is_blackeye(target):
        blackeye.require_published(supabase_admin, target)
        if class_item or sitting_id or not standalone:
            blackeye.assignment_seam()
        rows = (supabase_admin.table("listening_test_attempts").select("*")
                .eq("user_id", user_id).eq("test_id", test_id)
                .eq("status", "in_progress").is_("class_assignment_item_id", "null")
                .is_("sitting_id", "null").order("created_at", desc=True).limit(1).execute().data or [])
        if not rows:
            raise HTTPException(404, "Black Eye attempt unavailable.")
        from fastapi.encoders import jsonable_encoder
        from starlette.responses import JSONResponse
        state = blackeye.state(supabase_admin, rows[0])
        return JSONResponse({"attempt": jsonable_encoder(state)},
                            headers={"Cache-Control": "private, no-store"})
    query = (
        supabase_admin.table("listening_test_attempts")
        .select(
            "id, started_at, created_at, answers, renderer_affinity, "
            "resume_expires_at, status, playback_started_at,user_id,test_id,sitting_id,"
            "class_assignment_item_id,attempt_purpose,paper_revision,policy_revision"
        )
        .eq("user_id", user_id)
        .eq("test_id", test_id)
        .eq("status", "in_progress")
    )
    # `class_item` scopes to ONE homework, for the same reason `sitting_id`
    # scopes to one sitting. Resuming is the only path that skips attempt
    # creation, and creation is where the class link is stamped — so without
    # this a student opening their homework would be offered an unfinished
    # free-practice attempt on the same test, resume it, submit it, and the
    # class would still show the task as owed.
    #
    # ONE-WAY, like nothing else here: opening the test from the library
    # (no class_item) may still resume a LINKED homework attempt. The student is
    # finishing work they started, and the link they already earned stands.
    if standalone:
        query = query.is_("class_assignment_item_id", "null")
    elif class_item:
        query = query.eq("class_assignment_item_id", class_item)
    elif not sitting_id:
        test_query = supabase_admin.table("listening_tests").select("test_type").eq("id", test_id).limit(1)
        kind = test_query.execute().data or []
        test_type = kind[0].get("test_type") if kind else None
        if test_type in ("drill", "practice"):
            query = query.is_("class_assignment_item_id", "null")

    if sitting_id:
        query = query.eq("sitting_id", sitting_id)
    else:
        # STANDALONE must exclude mock attempts, or the mirror of the bug above
        # opens: a student with a live mock attempt who opens the same published
        # test from the normal Listening library would resume the SEALED exam
        # attempt. MockHook is inactive there, so they could replay the audio
        # from the start and edit exam answers outside the runner — and pressing
        # "Bắt đầu test" would abandon their mock attempt outright
        # (Codex review, PR #834).
        query = query.is_("sitting_id", "null")
    res = query.order("created_at", desc=True).limit(1).execute()
    row = res.data[0] if res.data and is_resume_active(res.data[0]) else None
    # D-1245. Not for a mock exam (its start closes nothing) nor for a programme form
    # (its start resumes instead of closing).
    other = {} if sitting_id or (standalone and (target or {}).get("scoring_policy") == "report_only") else other_open_attempt.best_effort(
        lambda: _other_open_listening_attempt(
            user_id, test_id, str(row["id"]) if row else None,
            standalone=standalone or test_type in ("drill", "practice"), class_item=class_item),
        skill="listening")
    if row is None:
        return {"attempt": None, **other}
    from services.mock_paper_policy import guard_owned_attempt, attempt_receipt
    guard_owned_attempt(supabase_admin, "listening", row, purpose="resume")
    from services.mock_attempt_flags import review_flag_state
    answers = [
        a for a in (row.get("answers") or [])
        if str(a.get("user_answer") or "").strip()
    ]
    if row.get("sitting_id") is None:
        # D-417: a resume offer, measured before building a resume card (kho 75).
        # Black Eye returned above; programme report_only attempts resume via
        # POST /attempts and never reach here.
        _record_resume_offered(user_id, row, test_type, len(answers))
    return {
        "attempt": {
            **attempt_receipt(row),
            **review_flag_state(supabase_admin, "listening", row),
            "attempt_id": row["id"],
            "source": other_open_attempt.attempt_source(row),
            "started_at": row.get("started_at") or row.get("created_at"),
            # Only answers with real content — a blank row is not progress and
            # would make the resume screen overstate what was recovered.
            "answers": answers,
            "renderer_affinity": row.get("renderer_affinity"),
            "resume_expires_at": row.get("resume_expires_at"),
            "playback_started_at": row.get("playback_started_at"),
            # LISTENLEASE-0105 FR-009: a guarded attempt always opens in the
            # guard-aware room, whatever the page-load room flag says.
            "write_guarded": _attempt_write_guarded(str(row["id"])),
            "server_now": datetime.now(timezone.utc).isoformat(),
        },
        **other,
    }


@user_router.get("/tests/{test_id}/attempts/in-progress", response_model=BlackEyeInProgress | dict[str, Any])
async def get_in_progress_listening_attempt(
    test_id: uuid.UUID,
    sitting_id: str | None = None,
    class_item: str | None = None,
    authorization: str | None = Header(default=None),
    standalone: bool = False,
):
    """The caller's still-open attempt at this test, or null.

    Exists so a Listening runner can RESUME instead of starting over. Without
    it the only path to an attempt was POST /attempts, which abandons the
    previous one and mints an empty replacement — so a refresh (or, inside a
    4-skill mock, the embed's automatic start-click) silently destroyed every
    answer the student had given.

    `sitting_id` SCOPES the lookup to one mock sitting, and the mock runner
    always sends it. Without that scope the query matched on (user, test,
    in_progress) alone, so a student who already had a STANDALONE practice
    attempt open on a test later reused by a mock exam would have the embed
    auto-resume that practice attempt and attach_attempt bind it to the sealed
    sitting — pulling practice answers into a real exam and corrupting both.
    Legacy callers keep the unscoped class lookup. New free-practice runners
    send `standalone=true`, which excludes both class and mock attempts.

    Deliberately a separate endpoint rather than a field on the shared test
    bundle: that bundle is served to several callers and is cacheable, while
    this is per-user and must never be cached.
    """
    test_id = str(test_id)  # FastAPI already rejected a non-UUID (422)
    user = await _require_auth(authorization)
    if standalone and (class_item or sitting_id):
        raise HTTPException(422, "standalone cannot be combined with class_item or sitting_id")
    return await asyncio.to_thread(
        _get_in_progress_listening_attempt_sync,
        test_id,
        user["id"],
        sitting_id,
        class_item,
        standalone,
    )


# D-417: the resume-offer event is written OFF the learner's response path.
# A small dedicated pool runs the INSERT; at most _RESUME_EVENT_MAX_INFLIGHT
# writes may be queued or running, and an event over that bound is dropped
# (analytics is best-effort, a resume is not).
_RESUME_EVENT_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="lis-resume-event")
_RESUME_EVENT_MAX_INFLIGHT = 32
_RESUME_EVENT_INFLIGHT: set[Future] = set()
_RESUME_EVENT_LOCK = threading.Lock()


def _record_resume_offered(user_id: str, row: dict, test_type: str | None, answered: int) -> None:
    """D-417 LIS-RESUME-EVENT-1: queue one analytics row per resume offer (no PII).

    Returns at once and never changes the response: building the payload,
    queueing and the write itself are all best-effort. Each GET is one event,
    so a measure must count distinct (user, attempt).
    """
    try:
        started = row.get("started_at") or row.get("created_at")
        since_start = None
        if started:
            begun = datetime.fromisoformat(str(started).replace("Z", "+00:00"))
            since_start = max(0, int((datetime.now(timezone.utc) - begun).total_seconds()))
        payload = {
            "attempt_id": str(row["id"]),
            "test_id": str(row.get("test_id") or ""),
            **({"test_type": test_type} if test_type else {}),
            "class_item": bool(row.get("class_assignment_item_id")),
            "answered": answered,
            "since_start_s": since_start,
            "has_playback_anchor": bool(row.get("playback_started_at")),
        }
        with _RESUME_EVENT_LOCK:
            if len(_RESUME_EVENT_INFLIGHT) >= _RESUME_EVENT_MAX_INFLIGHT:
                logger.debug("[listening] resume event dropped: %d writes in flight",
                             len(_RESUME_EVENT_INFLIGHT))
                return
            future = _RESUME_EVENT_POOL.submit(fire_event, "listening_resume_offered", payload, user_id)
            _RESUME_EVENT_INFLIGHT.add(future)
        future.add_done_callback(_resume_event_done)
    except Exception as exc:  # noqa: BLE001 — analytics must never break a resume
        logger.debug("[listening] resume event skipped: %s", exc)


def _resume_event_done(future: Future) -> None:
    with _RESUME_EVENT_LOCK:
        _RESUME_EVENT_INFLIGHT.discard(future)
    if not future.cancelled() and future.exception() is not None:
        logger.debug("[listening] resume event failed: %s", future.exception())


def _has_resumable_programme_attempt(user_id: str, test_id: str) -> bool:
    """The rows ``fn_acquire_listening_programme_attempt`` (migration 295) resumes instead of replacing:
    this learner's own standalone, unexpired, report-only ``in_progress`` attempt at the test. An expired
    row is abandoned and replaced by that function, so it is NEW work here, not a resume."""
    res = (supabase_admin.table("listening_test_attempts").select("id")
           .eq("user_id", user_id).eq("test_id", test_id).eq("status", "in_progress")
           .eq("scoring_policy", "report_only")
           .is_("class_assignment_item_id", "null").is_("sitting_id", "null")
           .gt("resume_expires_at", datetime.now(timezone.utc).isoformat())
           .limit(1).execute())
    return bool(res.data)


def _has_blackeye_attempt(user_id: str, test_id: str) -> bool:
    """``fn_acquire_blackeye_attempt`` (migration 376) keeps ONE standalone attempt per learner and test:
    any such row, in progress or already submitted, is returned as is; only the absence of one is a create."""
    res = (supabase_admin.table("listening_test_attempts").select("id")
           .eq("user_id", user_id).eq("test_id", test_id)
           .is_("class_assignment_item_id", "null").is_("sitting_id", "null")
           .limit(1).execute())
    return bool(res.data)


@user_router.post("/tests/{test_id}/attempts", response_model=BlackEyeAttemptState | dict[str, Any], responses=MAINTENANCE_RESPONSES)
@observe_operation("listening_test", "start", correlate_by=("test_id", "body", "class_item"))
async def start_listening_test_attempt(
    test_id: uuid.UUID,
    body: _ListeningAttemptStartRequest | None = None,
    class_item: str | None = None,
    authorization: str | None = Header(default=None),
    standalone: bool = False,
):
    """Open a student attempt session.

    Standalone report-only programme forms atomically resume-or-create their
    canonical active attempt in Postgres. Other Listening surfaces retain the
    explicit start-over contract: any previous open attempt for the same
    (user, test) is abandoned before a replacement is created.

    NOTE: outside the standalone report-only path this remains destructive by
    design. A caller that wants to CONTINUE must first check GET
    /tests/{test_id}/attempts/in-progress — see that endpoint's docstring.
    """
    test_id = str(test_id)  # FastAPI already rejected a non-UUID (422)
    user = await _require_auth(authorization)
    if standalone and class_item:
        raise HTTPException(422, "standalone cannot be combined with class_item")

    # Verify the test is published + has audio.
    def _load_published_test():
        res = (
            supabase_admin.table("listening_tests")
            .select("id,test_id,status,exam_only,is_public,public_practice_enabled,full_audio_storage_path,"
                    "assembled_audio_storage_path,scoring_policy,content_package_id,test_type,programme_id,metadata")
            .eq("id", test_id)
            .limit(1)
            .execute()
        )
        if not res.data or res.data[0].get("status") != "published":
            raise HTTPException(404, "Bài này hiện không mở.")
        return res.data[0]

    test_row = await asyncio.to_thread(_load_published_test)
    if blackeye.is_blackeye(test_row):
        # FR-016: Black Eye start is resume-or-create; only a CREATE is refused.
        await ablock_new_work_unless_resuming(lambda: _has_blackeye_attempt(user["id"], test_id))
        if not body or body.blackeye_binding is None:
            raise HTTPException(
                422,
                "Bài nghe này không mở ở trang này.",
                headers={"Cache-Control": "private, no-store"},
            )
        # Reuse the trusted row; no second test read or generic assembler.
        result = await run_in_threadpool(blackeye.start, supabase_admin, test_row, user["id"], body.blackeye_binding if body else None,
            standalone=standalone, class_item=class_item, purpose=body.purpose if body else None,
            sitting_id=body.mock_sitting_id if body else None,
            protocol=body.renderer_affinity_protocol if body else None)
        from fastapi.encoders import jsonable_encoder
        from starlette.responses import JSONResponse
        return JSONResponse(jsonable_encoder(result), headers={"Cache-Control": "private, no-store"})
    if body and body.blackeye_binding is not None:
        raise HTTPException(422, "Black Eye binding does not match target.")
    def _check_exam_content_allowed():
        return _assert_listening_exam_content_allowed(
            test_row,
            user.get("id"),
            class_item,
            purpose=body.purpose if body and body.purpose else "delivery",
            sitting_id=body.mock_sitting_id if body else None,
            allow_admission=True,
        )

    decision = await asyncio.to_thread(_check_exam_content_allowed)
    await run_in_threadpool(
        cambridge_access_gate.require_active_cohort_for_cambridge,
        supabase_admin,
        test_row,
        user.get("id"),
    )
    if not (test_row.get("full_audio_storage_path")
            or test_row.get("assembled_audio_storage_path")):
        raise HTTPException(422, "Test chưa có audio sẵn sàng.")

    if decision["attempt_purpose"] == "mock_delivery":
        if standalone or class_item:
            raise HTTPException(422, "mock_delivery cannot be combined with standalone or class_item")
        from services.mock_paper_policy import admit_mock_attempt
        from services.mock_attempt_flags import review_flag_state
        admit_start()
        admitted = await asyncio.to_thread(
            admit_mock_attempt,
            supabase_admin,
            "listening",
            test_id,
            user["id"],
            decision["mock_sitting_id"],
            affinity_protocol=body.renderer_affinity_protocol if body else None,
        )
        bind_owned_attempt({"id": admitted["attempt_id"], "test_id": test_id,
            "user_id": user["id"], "status": admitted["status"]}, started=not admitted.get("acquired_existing"))
        flags = await asyncio.to_thread(
            review_flag_state, supabase_admin, "listening", {"id": admitted["attempt_id"]},
        )
        return {**admitted, **flags}

    # FR-016 maintenance: the mock_delivery branch above is part of a running
    # sitting and already returned. Standalone programme forms resume-or-create,
    # so only a CREATE is refused; every other path starts (or restarts) an attempt.
    await ablock_new_work_unless_resuming(
        lambda: standalone and _has_resumable_programme_attempt(user["id"], test_id)
        and test_row.get("scoring_policy") == "report_only"
    )

    # Imported programme forms have one canonical standalone resume-or-create
    # path. The legacy start-over path abandons the previous row before its
    # INSERT; a drain-trigger rejection there would erase a valid old attempt.
    if (test_row.get("content_package_id")
            and test_row.get("scoring_policy") == "report_only"
            and not standalone):
        raise HTTPException(422, "Bài trong chương trình Listening cần mở ở chế độ luyện tập.")

    if class_item:
        try:
            await asyncio.to_thread(
                validate_class_item_for_test,
                supabase_admin, user["id"], class_item,
                skill="listening", test_id=test_id,
            )
        except DeadlinePassedError as exc:
            # 409, cùng mã với /start: hạn có thể trôi qua GIỮA lúc trang lớp
            # gọi /start và lúc trang đề tạo lượt làm bài. Không bắt ở đây thì
            # học viên nhận 500 — đọc ra là lỗi hệ thống chứ không phải
            # "em hết giờ rồi".
            raise HTTPException(409, str(exc))
        except (ItemNotFoundError, TaskMismatchError) as exc:
            raise HTTPException(400, str(exc))

    admit_start()
    affinity_aware = body is not None and body.renderer_affinity_protocol == "claim-v1"
    if standalone and test_row.get("scoring_policy") == "report_only":
        def _acquire_programme_attempt():
            return supabase_admin.rpc(
                "fn_acquire_listening_programme_attempt_v2",
                {
                    "p_test_id": test_id,
                    "p_user_id": user["id"],
                    "p_renderer_affinity_protocol": (
                        "claim-v1" if affinity_aware else "legacy"
                    ),
                },
            ).execute()

        try:
            acquired = await asyncio.to_thread(_acquire_programme_attempt)
        except Exception as exc:
            if "listening_programme_new_starts_paused" in str(exc):
                raise HTTPException(
                    409,
                    "Chương trình đang chuyển phiên bản. Bạn vẫn có thể hoàn thành lượt đang dở.",
                ) from exc
            logger.error(
                "[listening-programme-attempt] acquire failed test=%s user=%s: %s",
                test_id,
                user["id"],
                exc,
            )
            raise HTTPException(
                500, "Không thể mở lượt luyện nghe. Hãy thử lại."
            ) from exc

        rows = acquired.data or []
        if len(rows) != 1:
            raise HTTPException(500, "Không thể xác định lượt luyện nghe.")
        acquired_row = rows[0]
        created = acquired_row.get("created") is True
        attempt_id = str(acquired_row.get("attempt_id") or "")
        if not attempt_id:
            raise HTTPException(500, "Lượt luyện nghe không có định danh hợp lệ.")
        observation_row = {
            "id": attempt_id,
            "test_id": test_id,
            "user_id": user["id"],
            "status": acquired_row.get("attempt_status") or "in_progress",
            "renderer_affinity": acquired_row.get("attempt_renderer_affinity"),
        }
        bind_owned_attempt(observation_row, started=created)
        from services.mock_paper_policy import attempt_receipt, guard_owned_attempt
        from services.mock_attempt_flags import review_flag_state

        def _load_guarded_programme_attempt():
            canonical = _fetch_attempt_or_404(attempt_id, user["id"])
            guard_owned_attempt(supabase_admin, "listening", canonical, purpose="resume")
            flags = review_flag_state(supabase_admin, "listening", canonical)
            return canonical, flags

        canonical, flags = await asyncio.to_thread(_load_guarded_programme_attempt)
        return {
            **attempt_receipt(canonical),
            **flags,
            "attempt_id": attempt_id,
            "status": observation_row["status"],
            "started_at": acquired_row.get("attempt_started_at"),
            "resume_expires_at": acquired_row.get("attempt_resume_expires_at"),
            "answers": acquired_row.get("attempt_answers") or [],
            "renderer_affinity": acquired_row.get("attempt_renderer_affinity"),
            "playback_started_at": acquired_row.get(
                "attempt_playback_started_at"
            ),
            "acquired_existing": not created,
        }

    # Abandon any open attempts for this (user, test).
    def _open_scope(query):
        return _start_over_scope(query, user["id"], test_id, standalone=standalone,
                                 test_type=test_row.get("test_type"), class_item=class_item)

    # LISTENLEASE-0105 FR-006: starting over closes the open attempt, which a
    # tab without the lease must not do to a guarded one (its pending answers
    # would become unsavable). Only abandon with the token ends a guarded
    # attempt, so refuse here and leave it open; legacy attempts restart as
    # before. The bulk UPDATE below also requires "not guarded" so an attempt
    # that becomes guarded after this check is left alone too.
    from services.mock_paper_policy import attempt_receipt
    from services.mock_attempt_flags import review_flag_state

    def _abandon_and_insert_start():
        column_known, guarded_open = _open_guarded_attempts(_open_scope)
        if guarded_open:
            raise _lease_conflict("attempt_guarded")
        abandon_query = _open_scope(
            supabase_admin.table("listening_test_attempts").update({"status": "abandoned"}))
        if body is not None and body.agreed_to_close is not None:
            abandon_query = abandon_query.in_(
                "id", _agreed_open_attempts(_open_scope, test_id, body.agreed_to_close))
        if column_known:
            abandon_query = abandon_query.is_("write_guard_at", "null")
        abandoned_result = abandon_query.execute()
        if column_known and _open_guarded_attempts(_open_scope)[1]:
            # Exact legacy behavior (C3): do not record abandoned evidence when
            # the second lease check refuses before INSERT.
            raise _lease_conflict("attempt_guarded")

        new_attempt_id = str(uuid.uuid4())
        new_started_at = datetime.now(timezone.utc).isoformat()
        new_expires_at = resume_expires_at(new_started_at)
        new_payload = {
            "id":      new_attempt_id,
            "test_id": test_id,
            "user_id": user["id"],
            "attempt_purpose": decision["attempt_purpose"],
            "status":  "in_progress",
            "answers": [],
            "scoring_policy": test_row.get("scoring_policy") or "diagnostic",
            "started_at": new_started_at,
            "resume_expires_at": new_expires_at,
        }
        if affinity_aware:
            new_payload["renderer_affinity"] = None
        # Class homework: stamp WHICH task this is being done for, so the ledger
        # never has to work it out afterwards (mig 181).
        if class_item:
            new_payload["class_assignment_item_id"] = class_item
        try:
            inserted = (
                supabase_admin.table("listening_test_attempts")
                .insert(new_payload)
                .execute()
            )
        except Exception as insert_exc:
            # C3: surface abandoned_result so the event loop still calls
            # note_abandoned_exam_attempts before re-raising the INSERT error.
            return abandoned_result, None, insert_exc
        canonical = inserted.data[0] if inserted.data else new_payload
        return abandoned_result, (new_payload, canonical, new_attempt_id, new_started_at, new_expires_at), None

    abandoned_result, created_bundle, insert_exc = await asyncio.to_thread(_abandon_and_insert_start)
    note_abandoned_exam_attempts(abandoned_result, test_id=test_id, user_id=user["id"])
    if insert_exc is not None:
        raise insert_exc
    payload, canonical, attempt_id, started_at, expires_at = created_bundle
    bind_owned_attempt(payload, started=True)
    # Run review_flag_state AFTER bind_owned_attempt (F1 / C4 order): if it raises,
    # both note_abandoned_exam_attempts and bind_owned_attempt have already fired.
    flags = await asyncio.to_thread(review_flag_state, supabase_admin, "listening", canonical)
    return {
        **attempt_receipt(canonical),
        **flags,
        "attempt_id": attempt_id,
        "status": "in_progress",
        "started_at": started_at,
        "resume_expires_at": expires_at,
        "renderer_affinity": None if affinity_aware else "legacy",
        "playback_started_at": None,
    }


class DrillPlaybackCheckpoint(BaseModel):
    stage: Literal["listening", "dictation"]
    page_id: uuid.UUID
    plays: int = Field(ge=0, le=120)
    played_ms: int = Field(ge=0, le=3600000)


_drill_checkpoint_requests: dict[str, deque[float]] = {}


def _limit_drill_checkpoint_requests(user_id: str) -> None:
    now = time.monotonic()
    cutoff = now - 60
    if len(_drill_checkpoint_requests) > 4096:
        for key in [key for key, hits in _drill_checkpoint_requests.items() if not hits or hits[-1] <= cutoff]:
            del _drill_checkpoint_requests[key]
    hits = _drill_checkpoint_requests.setdefault(user_id, deque())
    while hits and hits[0] <= cutoff:
        hits.popleft()
    if len(hits) >= 60:
        retry = max(1, int(hits[0] - cutoff) + 1)
        raise HTTPException(429, "Đang gửi quá nhiều cập nhật audio.", headers={"Retry-After": str(retry)})
    hits.append(now)


@user_router.post("/skill-drill-playback/{attempt_id}", status_code=204)
async def record_skill_drill_playback(
    attempt_id: uuid.UUID, body: DrillPlaybackCheckpoint,
    authorization: str | None = Header(default=None),
):
    user = await _require_auth(authorization)
    _limit_drill_checkpoint_requests(user["id"])
    await run_in_threadpool(_record_skill_drill_playback, str(attempt_id), body, user["id"])


def _record_skill_drill_playback(attempt_id: str, body: DrillPlaybackCheckpoint, user_id: str) -> None:
    from services.listening_drill_homework import drill_config
    lookup = _fetch_attempt_or_404 if body.stage == "listening" else _dictation_attempt_or_404
    attempt = lookup(attempt_id, user_id)
    item_id = attempt.get("class_assignment_item_id")
    if not item_id:
        raise HTTPException(404, "Lượt làm không thuộc bài luyện kỹ năng được giao.", headers={"Cache-Control": "private, no-store"})
    if body.stage == "listening":
        if blackeye.attempt_is_blackeye(supabase_admin, attempt):
            raise HTTPException(404, "Black Eye resource unavailable.", headers={"Cache-Control": "private, no-store"})
    else:
        blackeye.guard_generic_target(supabase_admin, test_id=attempt.get("test_id"))
    if attempt.get("status") != "in_progress":
        raise HTTPException(409, "Lượt làm bài đã kết thúc.", headers={"Cache-Control": "private, no-store"})
    try:
        assignment = validate_class_item_for_test(
            supabase_admin, user_id, item_id, skill="listening", test_id=attempt["test_id"])
    except (ItemNotFoundError, TaskMismatchError) as exc:
        raise HTTPException(404, str(exc), headers={"Cache-Control": "private, no-store"}) from exc
    except DeadlinePassedError as exc:
        raise HTTPException(409, str(exc), headers={"Cache-Control": "private, no-store"}) from exc
    if drill_config(assignment) is None:
        raise HTTPException(404, "Lượt làm không thuộc bài luyện kỹ năng được giao.", headers={"Cache-Control": "private, no-store"})
    try:
        supabase_admin.rpc("fn_record_listening_drill_playback_v2", {
            "p_item_id": item_id, "p_stage": body.stage, "p_attempt_id": attempt_id,
            "p_page_id": str(body.page_id), "p_plays": body.plays, "p_played_ms": body.played_ms,
        }).execute()
    except APIError as exc:
        if exc.code == "55000" and exc.message == "skill_drill_attempt_inactive":
            raise HTTPException(409, "Lượt làm bài đã kết thúc.", headers={"Cache-Control": "private, no-store"}) from exc
        if exc.code == "55000" and exc.message == "skill_drill_checkpoint_scope":
            raise HTTPException(404, "Không tìm thấy trang phát audio của lượt làm bài.", headers={"Cache-Control": "private, no-store"}) from exc
        raise

def _acknowledge_listening_playback_started_sync(
    attempt_id_str: str,
    user_id: str,
    claim_id: str,
) -> dict[str, Any]:
    attempt = _fetch_attempt_or_404(attempt_id_str, user_id)
    if blackeye.attempt_is_blackeye(supabase_admin, attempt):
        raise HTTPException(503, "Black Eye player contract unavailable.")
    if attempt.get("status") != "in_progress":
        raise HTTPException(422, "Attempt không còn hoạt động.")
    require_resume_active(attempt)
    test_rows = (
        supabase_admin.table("listening_tests")
        .select("id,replay_policy,scoring_policy")
        .eq("id", attempt.get("test_id"))
        .limit(1)
        .execute().data or []
    )
    if not test_rows:
        raise HTTPException(404, "Test bundle not found")
    test = test_rows[0]
    if test.get("replay_policy") != "once" or test.get("scoring_policy") != "report_only":
        raise HTTPException(422, "Attempt này không dùng chính sách nghe một lượt.")

    started_at = datetime.now(timezone.utc).isoformat()
    claimed = (
        supabase_admin.table("listening_test_attempts")
        .update({
            "playback_started_at": started_at,
            "playback_claim_id": claim_id,
        })
        .eq("id", attempt_id_str)
        .eq("user_id", user_id)
        .eq("status", "in_progress")
        .is_("playback_started_at", "null")
        .execute().data or []
    )
    if claimed:
        return {
            "attempt_id": attempt_id_str,
            "accepted": True,
            "playback_started_at": claimed[0].get("playback_started_at") or started_at,
        }

    canonical = _fetch_attempt_or_404(attempt_id_str, user_id)
    if canonical.get("status") != "in_progress":
        raise HTTPException(422, "Attempt không còn hoạt động.")
    require_resume_active(canonical)
    canonical_started_at = canonical.get("playback_started_at")
    if not canonical_started_at:
        raise HTTPException(503, "Không thể xác nhận lượt nghe — hãy thử lại.")
    return {
        "attempt_id": attempt_id_str,
        "accepted": canonical.get("playback_claim_id") == claim_id,
        "playback_started_at": canonical_started_at,
    }


def _claim_listening_renderer_affinity_sync(
    attempt_id_str: str,
    user_id: str,
    renderer_affinity: str,
) -> dict[str, Any]:
    owned_attempt = _fetch_attempt_or_404(attempt_id_str, user_id)
    if blackeye.attempt_is_blackeye(supabase_admin, owned_attempt):
        raise HTTPException(503, "Black Eye player contract unavailable.")
    require_resume_active(owned_attempt)
    try:
        result = supabase_admin.rpc(
            "fn_claim_listening_attempt_renderer_affinity",
            {
                "p_attempt_id": attempt_id_str,
                "p_user_id": user_id,
                "p_renderer_affinity": renderer_affinity,
            },
        ).execute()
    except Exception as exc:
        logger.error(
            "[listening-renderer-affinity] claim failed attempt=%s renderer=%s: %s",
            attempt_id_str,
            renderer_affinity,
            exc,
        )
        if is_active_player_expired_error(exc):
            require_resume_active(owned_attempt)
            raise HTTPException(410, "Attempt đã hết thời gian tiếp tục.") from exc
        raise HTTPException(
            500, "Không thể xác nhận phiên bản player. Hãy tải lại trang."
        )

    rows = result.data or []
    if len(rows) != 1:
        raise HTTPException(404, "Attempt không tồn tại")
    affinity = rows[0].get("renderer_affinity")
    if affinity not in {"legacy", "next"}:
        raise HTTPException(500, "Attempt chưa có renderer hợp lệ")
    return {"attempt_id": attempt_id_str, "renderer_affinity": affinity}


@user_router.post("/tests/attempts/{attempt_id}/playback-started")
async def acknowledge_listening_attempt_playback_started(
    attempt_id: uuid.UUID,
    body: _ListeningAttemptPlaybackStartedRequest,
    authorization: str | None = Header(default=None),
):
    """Atomically persist the single-play start for a report-only attempt.

    The browser calls this only after ``HTMLMediaElement.play()`` resolves.
    ``playback_claim_id`` makes a lost response safely retryable from the same
    page, while a second browser/device receives ``accepted=false`` and must
    stop its player. Once persisted, the player bundle no longer contains a
    signed audio URL for this attempt.
    """
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _acknowledge_listening_playback_started_sync,
        str(attempt_id),
        user["id"],
        str(body.playback_claim_id),
    )


@user_router.post("/tests/attempts/{attempt_id}/renderer-affinity")
async def claim_listening_attempt_renderer_affinity(
    attempt_id: uuid.UUID,
    body: _ListeningAttemptRendererAffinityRequest,
    authorization: str | None = Header(default=None),
):
    """Claim a stable Listening player on first boot; never move it later."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _claim_listening_renderer_affinity_sync,
        str(attempt_id),
        user["id"],
        body.renderer_affinity,
    )


async def _is_admin(authorization: str | None) -> bool:
    """Soft admin check — returns bool, never raises (mirrors routers/health.py
    and the analogous helper added to reading_student.py, 2026-07-12)."""
    if not authorization:
        return False
    from routers.admin import require_admin as _staff_admin_guard
    try:
        await _staff_admin_guard(authorization)
        return True
    except Exception:
        return False


def _mock_sealed(attempt: dict) -> bool:
    """True when this attempt belongs to a still-sealed 4-skill mock sitting.

    The submit/result/review endpoints check this to withhold scores until an
    admin releases the sitting — the server-side seal, not a hidden button."""
    sitting_id = attempt.get("sitting_id")
    if not sitting_id:
        return False
    from services import mock_exam_service
    return mock_exam_service.is_sealed(sitting_id)


# ── LISTENLEASE-0105: per-attempt write lease and compare-and-set ────────────
# An attempt is "guarded" from the first time its owner takes a write lease
# until it is submitted or abandoned (write_guard_at, set once, server side).
# A guarded attempt accepts a save only with the current lease token and the
# expected stored value (base_value), checked and written in ONE statement
# (fn_upsert_listening_answer_cas, migration 512). An attempt that never took a
# lease is legacy: base_value / lease_token are ignored and nothing changes.


def _lease_conflict(reason: str, **extra: Any) -> HTTPException:
    return HTTPException(409, {"reason": reason, **extra}, headers={"Cache-Control": "private, no-store"})


def _attempt_is_guarded(attempt: dict) -> bool:
    return bool(attempt.get("write_guard_at"))


def _parse_lease_token(value: Any, *, strict: bool) -> str | None:
    """The token as a canonical UUID string. A malformed value (wrong type or
    not a UUID) is a 422 only where the attempt is guarded (strict); elsewhere
    it is simply not used."""
    if value is None:
        return None
    try:
        if not isinstance(value, str):
            raise TypeError("lease_token must be a string")
        return str(uuid.UUID(value))
    except (ValueError, AttributeError, TypeError):
        if strict:
            raise HTTPException(422, "lease_token không hợp lệ.")
        return None


def _lease_digest(token: str) -> str:
    """What the column stores: hex SHA-256 of the canonical token text. The raw
    token is never stored, because the owner can read their own attempt row."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _log_lease(attempt_id: str, q_num: int | None, outcome: str) -> None:
    # FR-008: attempt, question and outcome only. Never the answer text,
    # base_value or the token.
    logger.info("[listening-lease] attempt=%s q=%s outcome=%s", attempt_id, q_num, outcome)


def _lease_ttl_seconds() -> int:
    return max(5, min(int(settings.LISTENING_WRITE_LEASE_SECONDS or 60), 600))


def _attempt_write_guarded(attempt_id: str) -> bool:
    """Whether this attempt is in guarded mode, for readers that select an
    explicit column list. Tolerates a database without migration 512 (the
    column is absent: the attempt cannot be guarded)."""
    try:
        rows = (supabase_admin.table("listening_test_attempts")
                .select("write_guard_at").eq("id", attempt_id).limit(1).execute().data or [])
    except Exception:  # noqa: BLE001
        logger.warning("[listening-lease] write_guard_at unreadable attempt=%s", attempt_id)
        return False
    return bool(rows and rows[0].get("write_guard_at"))


def _require_current_lease_token(attempt: dict, token: str | None) -> None:
    """First submit / abandon of a guarded attempt: the token must be the
    stored one. Expired but not replaced is accepted (expiry is not takeover)."""
    if token is None:
        raise _lease_conflict("lease_required")
    if str(attempt.get("write_lease_token_sha256") or "") != _lease_digest(token):
        raise _lease_conflict("lease_lost")


def _legacy_bound(attempt: dict) -> bool:
    """The attempt was read as NOT guarded on a database that has migration 512
    (the row carries the column). The settling UPDATE of such an attempt must
    still require it to be unguarded at write time, or a takeover between the
    read and the write would let a legacy settle drop answers another tab holds.
    Without 512 the column is absent: nothing to bind, nothing can be guarded."""
    return "write_guard_at" in attempt and not attempt.get("write_guard_at")


def _raise_if_became_guarded(fresh: dict) -> None:
    """A legacy-bound settling UPDATE missed on a still-open attempt that is
    now guarded: another tab took a lease after the read. The caller sent no
    token (it believed the attempt legacy), so say so."""
    if _attempt_is_guarded(fresh) and fresh.get("status") == "in_progress":
        raise _lease_conflict("lease_required")


def _start_over_scope(query, user_id: str, test_id: str, *, standalone: bool,
                      test_type: str | None, class_item: str | None):
    """The open attempts that starting this test closes. ``other_open_attempt`` reads
    the same scope, so the page asks about exactly what would be closed.

    D-1245: an attempt of a mock exam is never among them; the database allows a
    learner several open Listening attempts, so both simply stay open."""
    query = (query.eq("user_id", user_id).eq("test_id", test_id).eq("status", "in_progress")
             .is_("sitting_id", "null"))
    # A drill or a practice set stays apart from class work, both ways (925).
    separate = test_type in ("drill", "practice")
    if separate and class_item:
        return query.eq("class_assignment_item_id", class_item)
    if standalone or separate:
        return query.is_("class_assignment_item_id", "null")
    return query


def _other_open_listening_attempt(user_id: str, test_id: str, resumed_id: str | None, *,
                                  standalone: bool, class_item: str | None) -> dict | None:
    """The open attempt, other than the one this page resumes, that a start would close
    or be refused for. Two reads at most. A guarded one comes first: it blocks the start."""
    test_type = None
    if class_item:
        kind = (supabase_admin.table("listening_tests").select("test_type")
                .eq("id", test_id).limit(1).execute().data or [])
        test_type = kind[0].get("test_type") if kind else None
    rows = _start_over_scope(
        supabase_admin.table("listening_test_attempts").select("*"), user_id, test_id,
        standalone=standalone, test_type=test_type, class_item=class_item).execute().data or []
    rows = [row for row in rows if str(row.get("id")) != resumed_id and is_resume_active(row)]
    if not rows:
        return None
    guarded = [row for row in rows if _attempt_is_guarded(row)]
    if guarded:
        row = max(guarded, key=lambda r: str(r.get("updated_at") or ""))
        return other_open_attempt.describe(
            row, answered=other_open_attempt.count_answered(row.get("answers")), closable=False)
    return other_open_attempt.describe_closing(
        [(row, other_open_attempt.count_answered(row.get("answers"))) for row in rows])


def _agreed_open_attempts(scope, test_id: str, agreed: list) -> list[str]:
    """D-1245: the open attempts in ``scope`` that this start may close: 409 when one
    holds more than the learner agreed to give up, 503 when they cannot be read.

    An answer saved between this read and the close, a moment later, is not seen."""
    from services.mock_paper_policy import unavailable
    try:
        rows = scope(supabase_admin.table("listening_test_attempts").select("*")).execute().data or []
    except Exception as exc:
        raise unavailable("start", "listening", test_id) from exc
    return other_open_attempt.ids_to_close(
        [row for row in rows if not _attempt_is_guarded(row)],
        lambda row: other_open_attempt.count_answered(row.get("answers")), agreed)


def _open_guarded_attempts(scope) -> tuple[bool, list]:
    """(column known, open guarded attempts) inside ``scope`` (the start-over
    scope). Only attempts still inside their resume window count: an expired one
    can no longer be saved, submitted or abandoned, so it must not block a new
    start (it is left untouched, its answers unchanged). A database without migration 512 has no column: ``(False, [])``,
    nothing can be guarded and the start-over is unchanged."""
    try:
        rows = (scope(supabase_admin.table("listening_test_attempts").select("id"))
                .not_.is_("write_guard_at", "null")
                .gt("resume_expires_at", datetime.now(timezone.utc).isoformat())
                .execute().data or [])
    except APIError as exc:
        if "write_guard_at" in str(exc):
            return False, []
        raise
    return True, rows


def _lease_end_columns(guarded: bool) -> dict:
    """Submit and abandon end the lease: the token and its expiry are cleared in
    the same UPDATE that settles the status. Legacy attempts write nothing new."""
    return {"write_lease_token_sha256": None, "write_lease_expires_at": None} if guarded else {}


def _raise_if_lease_replaced(fresh: dict, token: str | None) -> None:
    """A settling UPDATE bound to ``token`` missed on a still-open guarded
    attempt: say it was the lease (another tab took it) rather than a generic
    change, so the client shows the other-tab notice and keeps its answers."""
    if token is not None and _attempt_is_guarded(fresh) \
            and str(fresh.get("write_lease_token_sha256") or "") != _lease_digest(token):
        raise _lease_conflict("lease_lost")


def _mock_section_deadline_passed(attempt: dict) -> bool:
    """True only for an attempt of a mock sitting whose authoritative Listening
    section clock is at zero. A standalone test has no server timer (0070
    FR-004/FR-010): the resume expiry or recording length is never a deadline.
    Fails closed: any doubt means the token is still required."""
    sitting_id = attempt.get("sitting_id")
    if not sitting_id:
        return False
    try:
        from services import mock_exam_service as svc
        sitting = svc.get_sitting(sitting_id)
        if not sitting:
            return False
        exam = svc.get_published_exam_by_id(sitting["mock_exam_id"])
        if not exam:
            return False
        if svc.is_retake(exam):
            remaining = svc.retake_time_remaining_seconds(sitting, exam, "listening")
        else:
            remaining = svc.section_time_remaining_seconds(exam, "listening")
    except Exception:  # noqa: BLE001
        logger.warning("[listening-lease] deadline unreadable attempt=%s", attempt.get("id"))
        return False
    return remaining is not None and remaining <= 0


def _raise_not_open(attempt_id: str, user_id: str) -> None:
    """The CAS function said the attempt is not open: answer as the save route
    always did (410 past the resume expiry, 422 once submitted or abandoned)."""
    fresh = _fetch_attempt_or_404(attempt_id, user_id)
    require_resume_active(fresh)
    raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể edit.")


def _is_blank_cas_base(value: Any) -> bool:
    return value is None or value == ""


def _save_guarded_answer(attempt_id: str, attempt: dict, body: TestAttemptAnswerPatchRequest) -> dict:
    token = _parse_lease_token(body.lease_token, strict=True)
    if token is not None:
        if "base_value" not in body.model_fields_set:
            raise HTTPException(422, "base_value là bắt buộc khi lưu có lease_token.")
        if body.base_value is not None and not isinstance(body.base_value, str):
            raise HTTPException(422, "base_value phải là chuỗi hoặc null.")
    rpc_params = {
        "p_attempt_id":  attempt_id,
        "p_user_id":     str(attempt.get("user_id")),
        "p_q_num":       body.q_num,
        "p_user_answer": body.user_answer,
        "p_base_value":  body.base_value,
        "p_token":       token,
        "p_ttl_seconds": _lease_ttl_seconds(),
    }
    res = supabase_admin.rpc("fn_upsert_listening_answer_cas", rpc_params).execute()
    out = res.data or {}
    # Migration 512 persists cleared answers as "" while untouched questions are
    # NULL (`"" IS DISTINCT FROM NULL`). Both represent an unanswered state; if
    # the sole mismatch is None vs "", re-execute the atomic row-locked CAS once
    # against the exact blank stored representation so no non-blank concurrent
    # write can ever be overwritten.
    if (
        not out.get("ok")
        and out.get("reason") == "answer_conflict"
        and _is_blank_cas_base(body.base_value)
        and _is_blank_cas_base(out.get("stored_value"))
        and body.base_value != out.get("stored_value")
    ):
        res = supabase_admin.rpc(
            "fn_upsert_listening_answer_cas",
            {**rpc_params, "p_base_value": out.get("stored_value")},
        ).execute()
        out = res.data or {}
    if out.get("ok"):
        _log_lease(attempt_id, body.q_num, "ok")
        return out
    reason = out.get("reason")
    if reason == "not_found":
        raise HTTPException(404, "Attempt not found", headers={"Cache-Control": "private, no-store"})
    if reason == "not_open":
        _raise_not_open(attempt_id, str(attempt.get("user_id")))
    if reason == "answer_conflict":
        _log_lease(attempt_id, body.q_num, "answer_conflict")
        raise _lease_conflict("answer_conflict", stored_value=out.get("stored_value"))
    if reason in ("lease_required", "lease_lost", "lease_expired"):
        _log_lease(attempt_id, body.q_num, reason)
        raise _lease_conflict(reason)
    raise _lease_conflict("attempt_changed")


@user_router.post(
    "/tests/attempts/{attempt_id}/write-lease",
    response_model=ListeningWriteLeaseTakeResponse,
)
async def take_listening_write_lease(
    attempt_id: uuid.UUID,
    authorization: str | None = Header(default=None),
):
    """LISTENLEASE-0105 FR-002/FR-003: take (or re-take) the write lease.

    Only the owner's in-progress, self-saving Listening test attempt. The first
    take puts the attempt in guarded mode, which only
    ``LISTENING_WRITE_GUARD_ENABLED`` admits: with the setting off an attempt
    that is not yet guarded answers 404 and stays legacy, while a guarded one
    can always re-take. A new token replaces any earlier one."""
    attempt_id = str(attempt_id)
    user = await _require_auth(authorization)
    attempt = await asyncio.to_thread(_fetch_attempt_or_404, attempt_id, user["id"])
    bind_owned_attempt(attempt)
    not_found = HTTPException(404, "Attempt not found", headers={"Cache-Control": "private, no-store"})
    if await run_in_threadpool(blackeye.attempt_is_blackeye, supabase_admin, attempt):
        raise not_found
    if attempt.get("status") != "in_progress":
        raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể edit.")
    require_resume_active(attempt)
    guarded = _attempt_is_guarded(attempt)
    admission = bool(settings.LISTENING_WRITE_GUARD_ENABLED)
    if not guarded and not admission:
        raise not_found
    await asyncio.to_thread(
        require_class_attempt_accepts_work, supabase_admin, attempt, surface="listening")
    if ((attempt.get("scoring_policy") or "diagnostic") == "diagnostic"
            and await asyncio.to_thread(_attempt_test_type, attempt) == "practice"):
        raise not_found     # a Luyện nhanh run never saves through PATCH
    ttl = _lease_ttl_seconds()
    res = await asyncio.to_thread(lambda: supabase_admin.rpc("fn_listening_take_write_lease", {
        "p_attempt_id": attempt_id, "p_user_id": str(user["id"]),
        "p_ttl_seconds": ttl, "p_allow_new": admission,
    }).execute())
    out = res.data
    if not out:
        fresh = await asyncio.to_thread(_fetch_attempt_or_404, attempt_id, user["id"])
        if fresh.get("status") == "in_progress":
            require_resume_active(fresh)
        raise HTTPException(
            422 if fresh.get("status") != "in_progress" else 404,
            "Attempt đã submit hoặc abandoned — không thể edit."
            if fresh.get("status") != "in_progress" else "Attempt not found",
            headers={"Cache-Control": "private, no-store"})
    _log_lease(attempt_id, None, "lease_taken")
    from starlette.responses import JSONResponse
    return JSONResponse(
        {"lease_token": str(out["lease_token"]), "expires_in_seconds": ttl},
        headers={"Cache-Control": "private, no-store"})


@user_router.post(
    "/tests/attempts/{attempt_id}/write-lease/renew",
    response_model=ListeningWriteLeaseRenewResponse,
)
async def renew_listening_write_lease(
    attempt_id: uuid.UUID,
    body: ListeningWriteLeaseRenewRequest,
    authorization: str | None = Header(default=None),
):
    """Renew succeeds only while the caller's token is still the stored one,
    even if it expired. Once another tab took the lease the old token never
    renews: 409 ``lease_lost``."""
    attempt_id = str(attempt_id)
    user = await _require_auth(authorization)
    attempt = await asyncio.to_thread(_fetch_attempt_or_404, attempt_id, user["id"])
    bind_owned_attempt(attempt)
    if await run_in_threadpool(blackeye.attempt_is_blackeye, supabase_admin, attempt):
        raise HTTPException(404, "Attempt not found", headers={"Cache-Control": "private, no-store"})
    if attempt.get("status") != "in_progress":
        raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể edit.")
    require_resume_active(attempt)
    if not _attempt_is_guarded(attempt):
        raise HTTPException(404, "Attempt not found", headers={"Cache-Control": "private, no-store"})
    token = _parse_lease_token(body.lease_token, strict=True)
    ttl = _lease_ttl_seconds()
    res = await asyncio.to_thread(lambda: supabase_admin.rpc("fn_listening_renew_write_lease", {
        "p_attempt_id": attempt_id, "p_user_id": str(user["id"]),
        "p_token": token, "p_ttl_seconds": ttl,
    }).execute())
    if not res.data:
        fresh = await asyncio.to_thread(_fetch_attempt_or_404, attempt_id, user["id"])
        if fresh.get("status") == "in_progress":
            require_resume_active(fresh)
        else:
            raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể edit.")
        _log_lease(attempt_id, None, "lease_lost")
        raise _lease_conflict("lease_lost")
    from starlette.responses import JSONResponse
    return JSONResponse({"expires_in_seconds": ttl}, headers={"Cache-Control": "private, no-store"})


def _patch_listening_test_attempt_answer_sync(
    attempt_id: str,
    user_id: str,
    attempt: dict,
    body: TestAttemptAnswerPatchRequest,
) -> dict[str, Any]:
    if attempt.get("status") != "in_progress":
        raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể edit.")
    require_resume_active(attempt)
    # CLASSARCHIVE-0030 FR-004: an archived class takes no new answer either,
    # also on an attempt started before the archive (same gate as submit).
    require_class_attempt_accepts_work(supabase_admin, attempt, surface="listening")
    if not (1 <= body.q_num <= 40):
        raise HTTPException(422, "q_num must be in 1..40")
    # A practice attempt is scored on the FIRST answer to each question, which
    # this route cannot express: fn_upsert_listening_answer replaces by q_num.
    # Left open, it is a way around the whole rule — answer wrong through
    # /check, PATCH the right answer, submit, score inflated. The Luyện nhanh
    # runner never calls this; refuse rather than quietly overwrite.
    if ((attempt.get("scoring_policy") or "diagnostic") == "diagnostic"
            and _attempt_test_type(attempt) == "practice"):
        raise HTTPException(
            422,
            "Luyện nhanh chấm từng câu theo lần trả lời đầu — dùng POST .../check.",
        )

    if _attempt_is_guarded(attempt):
        out = _save_guarded_answer(attempt_id, attempt, body)
        recorded = False
        if out.get("applied"):
            from services import mock_correction_service
            recorded = mock_correction_service.record_answer_commit(
                "listening", attempt_id, attempt.get("user_id"), body.q_num,
                body.user_answer or "",
            )
        return {
            "attempt_id": attempt_id,
            "answer_count": out.get("answer_count"),
            "performance_event_recorded": recorded,
        }

    # Keep the upsert, the NULL-guard re-read (lease_required), and
    # record_answer_commit in one sync block so a cancelled request cannot
    # leave a committed answer without its commit mark (Mục 708 · D-834).
    res = supabase_admin.rpc("fn_upsert_listening_answer", {
        "p_attempt_id":  attempt_id,
        "p_q_num":       body.q_num,
        "p_user_answer": body.user_answer,
    }).execute()
    count = res.data
    if count is None:
        # LISTENLEASE-0105: the legacy function refuses an attempt that became
        # guarded after the read above (its write is NULL, nothing stored): a
        # guard-unaware writer must not overwrite, so say lease_required.
        fresh = _fetch_attempt_or_404(attempt_id, user_id)
        if (_attempt_is_guarded(fresh) and fresh.get("status") == "in_progress"
                and is_resume_active(fresh)):
            raise _lease_conflict("lease_required")
        # The RPC also enforces status='in_progress', so a NULL here means the
        # attempt was submitted between the check above and the write — a real
        # race, and the honest answer is that the edit did not land.
        require_resume_active(attempt)
        raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể edit.")
    from services import mock_correction_service
    performance_event_recorded = mock_correction_service.record_answer_commit(
        "listening", attempt_id, attempt.get("user_id"), body.q_num,
        body.user_answer or "",
    )
    return {
        "attempt_id": attempt_id,
        "answer_count": count,
        "performance_event_recorded": performance_event_recorded,
    }


@user_router.patch("/tests/attempts/{attempt_id}/answers", response_model=BlackEyeSaveAck | dict[str, Any])
# This shared route accepts Black Eye answers: retry correlation must never
# retain an answer-derived digest. The client operation ID scopes each intent.
@observe_operation("listening_test", "save", correlate_by=("attempt_id",))
async def patch_listening_test_attempt_answer(
    attempt_id: uuid.UUID,
    body: TestAttemptAnswerPatchRequest,
    authorization: str | None = Header(default=None),
):
    """Incrementally save a single answer. The frontend debounces per gap; the
    backend treats this as an upsert keyed by ``q_num``.

    A4b — the merge happens inside ONE statement (fn_upsert_listening_answer,
    mig 161), not as a Python read-modify-write of the whole JSONB array. The
    old shape lost answers whenever two questions were saved at the same moment:
    both requests read the same array and both wrote their own version back, so
    the second silently erased the first. That is the NORMAL case, not an edge
    one — the client debounces per question, so concurrent saves of different
    q_nums are exactly what a fast typist produces.
    """
    attempt_id = str(attempt_id)  # FastAPI already rejected a non-UUID (422)
    user = await _require_auth(authorization)
    attempt = await asyncio.to_thread(_fetch_attempt_or_404, attempt_id, user["id"])   # ownership gate
    bind_owned_attempt(attempt)
    if await run_in_threadpool(blackeye.attempt_is_blackeye, supabase_admin, attempt):
        from starlette.responses import JSONResponse
        saved = await run_in_threadpool(blackeye.save, supabase_admin, attempt, body.q_num, body.user_answer)
        ack = BlackEyeSaveAck.model_validate(saved)
        return JSONResponse(ack.model_dump(), headers={"Cache-Control": "private, no-store"})
    return await asyncio.to_thread(
        _patch_listening_test_attempt_answer_sync,
        attempt_id,
        user["id"],
        attempt,
        body,
    )


def _attempt_test_type(attempt: dict) -> str:
    """The test_type behind an attempt.

    Fails CLOSED. An unresolvable test row used to come back as None, which
    every caller compares against "practice" and finds unequal — so the exact
    moment the lookup breaks is the moment a practice attempt slips past the
    guard built on it. There is no safe default here, so raise: refusing an
    answer save is recoverable, silently overwriting a canonical first answer
    is not.

    Costs one small indexed read per call. That is a real cost on the PATCH
    autosave path (once per answer); paid deliberately, because the shared
    attempt lookup returns the attempt row alone and widening it would change
    a shape half the Listening endpoints depend on.
    """
    res = (
        supabase_admin.table("listening_tests")
        .select("test_type").eq("id", attempt.get("test_id")).limit(1).execute()
    )
    kind = (res.data[0].get("test_type") if res.data else None)
    if not kind:
        raise HTTPException(500, "Không xác định được loại bài của lượt làm này.")
    return kind


def _source_required_for_test(test_id: str) -> bool:
    rows = (supabase_admin.table("listening_tests").select("programme_id")
            .eq("id", test_id).limit(1).execute().data or [])
    if len(rows) != 1:
        raise HTTPException(503, "Không xác định được chương trình của lượt làm; hãy thử lại.")
    return rows[0].get("programme_id") == SOURCE_PROGRAMME


def _practice_exercise_payloads(test_id: str, *, published_only: bool = False) -> list[dict]:
    """Every exercise payload belonging to a test, via its section rows."""
    sections = supabase_admin.table("listening_content").select("id").eq("test_id", test_id)
    if published_only:
        sections = sections.eq("status", "published")
    sec_res = sections.execute()
    section_ids = [r["id"] for r in (sec_res.data or [])]
    if not section_ids:
        raise HTTPException(500, "Test bundle thiếu section rows.")
    exercises = supabase_admin.table("listening_exercises").select("payload").in_("content_id", section_ids)
    if published_only:
        exercises = exercises.eq("status", "published")
    ex_res = exercises.execute()
    return ex_res.data or []


def _programme_guided_context(attempt: dict) -> tuple[dict, list[dict]]:
    """Check the report-only programme boundary before reading protected keys."""
    if blackeye.attempt_is_blackeye(supabase_admin, attempt):
        raise HTTPException(422, "Black Eye guided feedback unavailable.")
    if attempt.get("status") != "in_progress":
        raise HTTPException(409, "Bài luyện đã kết thúc; hãy mở phần đối chiếu sau bài.")
    require_resume_active(attempt)
    if (attempt.get("scoring_policy") != "report_only"
            or attempt.get("class_assignment_item_id")
            or attempt.get("sitting_id")):
        raise HTTPException(422, "Đối chiếu từng câu không áp dụng cho bài này.")
    from services.mock_paper_policy import guard_owned_attempt, load_marking_snapshot
    guard_owned_attempt(supabase_admin, "listening", attempt, purpose="guided_feedback")
    snapshot = load_marking_snapshot(supabase_admin, "listening", attempt)
    result = (
        supabase_admin.table("listening_tests")
        .select("id,status,is_public,scoring_policy,programme_id,replay_policy,content_package_id,metadata")
        .eq("id", attempt["test_id"]).limit(1).execute()
    )
    test = snapshot["paper_row"] if snapshot else (result.data[0] if result.data else None)
    if (not test or test.get("status") != "published"
            or not test.get("is_public")
            or test.get("scoring_policy") != "report_only"
            or test.get("programme_id") not in {
                "general-listening-practice", "ielts-listening-practice", SOURCE_PROGRAMME,
            }
            or not test.get("content_package_id")):
        raise HTTPException(422, "Bài luyện này chưa hỗ trợ đối chiếu từng câu.")
    package = (
        supabase_admin.table("listening_content_packages")
        .select("status").eq("id", test["content_package_id"])
        .limit(1).execute()
    )
    if not package.data or package.data[0].get("status") != "published":
        raise HTTPException(422, "Nội dung bài luyện hiện không khả dụng.")
    return test, snapshot["marking_rows"] if snapshot else _practice_exercise_payloads(attempt["test_id"], published_only=True)


def _programme_guided_item(
    reveal: dict, exercise_rows: list[dict], replay_policy: str, *, source_required: bool = False,
    audio_granularity: str | None = None,
) -> dict:
    from services.listening_programme_feedback import (
        FeedbackUnavailable, build_guided_feedback,
    )

    try:
        feedback = build_guided_feedback(
            int(reveal["q_num"]), str(reveal["first_answer"]),
            exercise_rows, replay_policy, source_required=source_required, audio_granularity=audio_granularity,
        )
    except FeedbackUnavailable:
        logger.error("[listening-programmes] revealed item has no review material")
        raise HTTPException(503, "Chưa tải được nội dung đối chiếu. Hãy thử lại.") from None
    return {**feedback, "revealed_at": str(reveal["revealed_at"])}


def _get_listening_programme_guided_state_sync(
    attempt_id_str: str,
    user_id: str,
) -> dict[str, Any]:
    attempt = _fetch_attempt_or_404(attempt_id_str, user_id)
    test, exercise_rows = _programme_guided_context(attempt)
    result = (
        supabase_admin.table("listening_programme_feedback_reveals")
        .select("q_num,first_answer,revealed_at")
        .eq("attempt_id", attempt_id_str).order("q_num").execute()
    )
    items = [
        _programme_guided_item(row, exercise_rows, test.get("replay_policy") or "allowed", source_required=test.get("programme_id") == SOURCE_PROGRAMME,
            audio_granularity=(test.get("metadata") or {}).get("timing_granularity") if test.get("programme_id") == SOURCE_PROGRAMME else None)
        for row in (result.data or [])
    ]
    return {"attempt_id": attempt_id_str, "assisted": bool(items), "items": items}


@user_router.get(
    "/tests/attempts/{attempt_id}/guided-state",
    response_model=ListeningGuidedStateResponse,
)
async def get_listening_programme_guided_state(
    attempt_id: uuid.UUID,
    authorization: str | None = Header(default=None),
):
    """Resume only the questions whose keys this learner already revealed."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _get_listening_programme_guided_state_sync,
        str(attempt_id),
        user["id"],
    )


def _reveal_listening_programme_question_sync(
    attempt_id_str: str,
    user_id: str,
    q_num: int,
) -> dict[str, Any]:
    from services.listening_programme_feedback import (
        FeedbackUnavailable, build_guided_feedback,
    )

    attempt = _fetch_attempt_or_404(attempt_id_str, user_id)
    test, exercise_rows = _programme_guided_context(attempt)
    if q_num <= 0:
        raise HTTPException(422, "Câu hỏi không hợp lệ.")
    # Reject broken/missing authored keys before recording any reveal. The RPC
    # performs the membership and persisted-answer checks again under row lock.
    try:
        build_guided_feedback(
            q_num, "content-check", exercise_rows,
            test.get("replay_policy") or "allowed", source_required=test.get("programme_id") == SOURCE_PROGRAMME,
        )
    except FeedbackUnavailable:
        raise HTTPException(503, "Câu này chưa có nội dung đối chiếu hợp lệ.") from None
    try:
        result = supabase_admin.rpc(
            "fn_record_listening_programme_feedback_reveal",
            {"p_attempt_id": attempt_id_str, "p_user_id": user_id, "p_q_num": q_num},
        ).execute()
    except Exception as exc:
        signal = str(exc)
        if "listening_programme_feedback_answer_required" in signal:
            raise HTTPException(422, "Hãy lưu câu trả lời trước khi đối chiếu.") from None
        if "listening_programme_feedback_question_not_found" in signal:
            raise HTTPException(404, "Không tìm thấy câu hỏi trong bài này.") from None
        if "listening_programme_feedback_attempt_closed" in signal:
            raise HTTPException(409, "Bài luyện đã kết thúc; hãy tải lại trạng thái.") from None
        if "listening_programme_feedback_not_available" in signal:
            raise HTTPException(422, "Bài này không hỗ trợ đối chiếu từng câu.") from None
        logger.warning("[listening-programmes] guided reveal unavailable: %s", type(exc).__name__)
        raise HTTPException(503, "Chưa đối chiếu được câu này. Hãy thử lại.") from None
    rows = result.data if isinstance(result.data, list) else [result.data]
    reveal = rows[0] if rows and isinstance(rows[0], dict) else None
    if not reveal or not reveal.get("first_answer") or not reveal.get("revealed_at"):
        raise HTTPException(503, "Chưa xác minh được câu trả lời đã lưu. Hãy thử lại.")
    item = _programme_guided_item(
        {"q_num": q_num, **reveal}, exercise_rows,
        test.get("replay_policy") or "allowed", source_required=test.get("programme_id") == SOURCE_PROGRAMME,
        audio_granularity=(test.get("metadata") or {}).get("timing_granularity") if test.get("programme_id") == SOURCE_PROGRAMME else None,
    )
    return {"attempt_id": attempt_id_str, "assisted": True, "items": [item]}


@user_router.post(
    "/tests/attempts/{attempt_id}/questions/{q_num}/reveal",
    response_model=ListeningGuidedStateResponse,
)
async def reveal_listening_programme_question(
    attempt_id: uuid.UUID,
    q_num: int,
    authorization: str | None = Header(default=None),
):
    """Atomically snapshot a saved first answer, then reveal that question."""
    user = await _require_auth(authorization)
    return await asyncio.to_thread(
        _reveal_listening_programme_question_sync,
        str(attempt_id),
        user["id"],
        q_num,
    )


def _get_practice_audio_windows_sync(test_id: str, user_id: str) -> dict[str, Any]:
    target = blackeye.test_identity(supabase_admin, test_id, missing_status=None)
    if blackeye.is_blackeye(target):
        raise HTTPException(503, "Black Eye player contract unavailable.")

    res = (
        supabase_admin.table("listening_tests")
        .select("id,test_type,status,scoring_policy,metadata")
        .eq("id", test_id).limit(1).execute()
    )
    if not res.data or res.data[0].get("status") != "published":
        raise HTTPException(404, "Test bundle not found or not published")
    test_row = res.data[0]
    if (test_row.get("test_type") != "practice"
            or test_row.get("scoring_policy") != "diagnostic"):
        raise HTTPException(422, "Chỉ bài Luyện nhanh mới có cửa sổ audio theo câu.")

    _assert_listening_exam_content_allowed(test_row, user_id, purpose="practice")

    windows: dict[str, dict] = {}
    offsets = (test_row.get("metadata") or {}).get("section_offsets") or {}
    for row in _practice_exercise_payloads(test_id):
        payload = row.get("payload") or {}
        for q, win in (payload.get("audio_windows") or {}).items():
            # Same rebase the review player and /check use. A practice pack is a
            # single section premixed alone (offsets {sid: 0}), so this is a
            # pass-through today — routed through the shared helper so all three
            # readers move together if that ever stops being true.
            rebased = _rebase_audio_window(win, True, offsets)
            if rebased and rebased.get("start") is not None:
                windows[str(int(q))] = {"start": rebased["start"], "end": rebased["end"]}

    return {"test_id": test_id, "windows": windows}


@user_router.get("/tests/{test_id}/practice-windows")
async def get_practice_audio_windows(
    test_id: uuid.UUID,
    authorization: str | None = Header(default=None),
):
    """Per-question audio windows for a Luyện nhanh drill — PRACTICE ONLY.

    The runner plays one question at a time, scoped to that question's few
    seconds of audio. It needs the windows before the learner answers, and
    `GET /tests/{id}` deliberately no longer carries them: a window says where
    in the recording the answer is, which on an exam is most of the skill.

    Practice is the deliberate exception, not an oversight. These clips are
    30–90 seconds holding ~10 questions, and what they drill is hearing a trap
    as it goes past — not scanning a recording for where the answer might be.
    Playing the whole clip for every question made the surface unusable: the
    audio simply ran out, and from question two on there was nothing to hear.

    Returns `{q_num: {start, end}}` and nothing else — no answers, no
    solutions, no transcript. Refused outright for full / mini / drill, so the
    exam guarantee is unchanged and this exception stays visible in one place.
    """
    test_id = str(test_id)  # FastAPI already rejected a non-UUID (422)
    _user = await _require_auth(authorization)
    return await asyncio.to_thread(_get_practice_audio_windows_sync, test_id, _user["id"])


def _load_practice_check_attempt_sync(attempt_id: str, user_id: str) -> dict:
    attempt = _fetch_attempt_or_404(attempt_id, user_id)       # ownership gate
    if blackeye.attempt_is_blackeye(supabase_admin, attempt):
        raise HTTPException(422, "Black Eye practice feedback unavailable.")
    if attempt.get("sitting_id") or attempt.get("attempt_purpose") == "mock_delivery":
        raise HTTPException(404, "Practice feedback unavailable")
    return attempt


def _check_listening_practice_answer_sync(
    attempt_id: str,
    user_id: str,
    attempt: dict,
    body: PracticeCheckRequest,
) -> dict[str, Any]:
    from services import listening_test_grader as grader

    if attempt.get("status") != "in_progress":
        raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể chấm thêm.")
    require_resume_active(attempt)
    if not body.reveal:
        # CLASSARCHIVE-0030 FR-004: a check records the first answer, so it
        # takes the answer PATCH/submit gate; a reveal stays a read. Re-read
        # inside the same sync block as grading so stored answers are never
        # older than the gate (Mục 708 · D-834).
        require_class_attempt_accepts_work(supabase_admin, attempt, surface="listening")
        attempt = _fetch_attempt_or_404(attempt_id, user_id)
        if attempt.get("status") != "in_progress":
            raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể chấm thêm.")
        require_resume_active(attempt)

    from services.mock_paper_policy import guard_owned_attempt, load_marking_snapshot, frozen_answer_key
    guard_owned_attempt(supabase_admin, "listening", attempt, purpose="practice_feedback")
    snapshot = load_marking_snapshot(supabase_admin, "listening", attempt)
    test_res = (
        supabase_admin.table("listening_tests")
        .select("id,test_type,metadata")
        .eq("id", attempt["test_id"]).limit(1).execute()
    )
    if not test_res.data:
        raise HTTPException(404, "Test bundle not found")
    test_row = snapshot["paper_row"] if snapshot else test_res.data[0]
    if (attempt.get("scoring_policy") or "diagnostic") == "report_only":
        raise HTTPException(
            422,
            "Bài này đối chiếu từng câu ngay trong màn luyện tập. Chấm nhanh chỉ dành cho Luyện nhanh.",
        )
    if test_row.get("test_type") != "practice":
        raise HTTPException(
            422,
            "Chấm từng câu chỉ dành cho Luyện nhanh. Bài thi chấm một lần khi nộp.",
        )

    payloads = snapshot["marking_rows"] if snapshot else _practice_exercise_payloads(attempt["test_id"])
    answer_key = frozen_answer_key(supabase_admin, "listening", attempt)
    if answer_key is None:
        answer_key = grader.collect_answer_key(payloads)
    key_row = next((k for k in answer_key if k.get("q_num") == body.q_num), None)
    if key_row is None:
        raise HTTPException(404, f"Câu {body.q_num} không thuộc bài này.")

    stored = list(attempt.get("answers") or [])
    prior = next((a for a in stored if a.get("q_num") == body.q_num), None)

    recorded = False
    if not body.reveal:
        wrote = supabase_admin.rpc("fn_insert_listening_answer_once", {
            "p_attempt_id":  attempt_id,
            "p_q_num":       body.q_num,
            "p_user_answer": body.user_answer,
        }).execute().data
        if wrote is None:
            # The RPC re-checks status, so NULL means the attempt was submitted
            # between our read and the write. Say so instead of returning a
            # grade for an answer that was never stored.
            require_resume_active(attempt)
            raise HTTPException(422, "Attempt đã submit hoặc abandoned — không thể chấm thêm.")
        if type(wrote) is not bool:
            raise HTTPException(503, "Chưa xác minh được đáp án đã lưu. Hãy thử lại.")
        recorded = wrote
        if recorded:
            prior = {"q_num": body.q_num, "user_answer": body.user_answer}
        elif prior is None:
            # The RPC refused, yet our snapshot showed no answer — a concurrent
            # check won the write between the two. Re-read instead of reporting
            # canonical_correct=False off the stale snapshot, which would tell
            # the learner this question is lost while submit scores it correct.
            fresh = (
                supabase_admin.table("listening_test_attempts")
                .select("answers").eq("id", attempt_id).limit(1).execute()
            )
            stored = list((fresh.data[0].get("answers") if fresh.data else None) or [])
            prior = next((a for a in stored if a.get("q_num") == body.q_num), None)
            if prior is None:
                # FALSE also covers a lost conditional UPDATE when the attempt
                # was submitted concurrently, not only a rival answer. Without
                # a canonical answer, neither a successful check nor its
                # canonical correctness can be asserted.
                raise HTTPException(409, "Bài làm vừa thay đổi. Hãy tải lại để kiểm tra đáp án đã lưu.")

    # D-368: the flag's value at the time of the call; a flip mid-attempt is
    # accepted (the submit marks with the value at submit time).
    # D-376 rides the same flag: both rule sets on or off together.
    number_forms = bool(settings.LISTENING_ANSWER_NUMBER_FORMS_ENABLED)

    def _grade(ans_text: str) -> bool:
        merged = [a for a in stored if a.get("q_num") != body.q_num]
        merged.append({"q_num": body.q_num, "user_answer": ans_text})
        res = grader.grade_attempt(merged, answer_key, number_forms=number_forms,
                                   answer_forms=number_forms and grader.answer_forms_allowed(attempt))
        row = next((r for r in res["per_question"] if r.get("q_num") == body.q_num), None)
        return bool(row and row.get("correct"))

    correct = _grade(body.user_answer) if not body.reveal else False
    # What the final score will say for this question — the first answer, which
    # may not be the one just submitted.
    canonical_correct = _grade(prior.get("user_answer") or "") if prior else False

    windows: dict[int, dict] = {}
    solutions: dict[int, dict] = {}
    for row in payloads:
        p = row.get("payload") or {}
        for q, w in (p.get("audio_windows") or {}).items():
            windows[int(q)] = w
        for q, s in (p.get("solutions") or {}).items():
            solutions[int(q)] = s
    # Practice packs are a single section premixed alone with section_offsets
    # {sid: 0}, so this is a pass-through today. Routed through the shared
    # helper anyway: if practice ever gains a nonzero offset, the replay window
    # rebases with the review player instead of silently seeking past the answer.
    win = _rebase_audio_window(
        windows.get(body.q_num),
        (test_row.get("test_type") in ("mini", "practice")),
        (test_row.get("metadata") or {}).get("section_offsets") or {},
    )

    out = {
        "q_num":             body.q_num,
        "correct":           correct,
        "canonical_correct": canonical_correct,
        "recorded":          recorded,        # did THIS call set the canonical answer
        "answered_before":   prior is not None and not recorded,
        "audio_window":      win,
    }

    # Reveal is gated on the canonical answer already being on file AND wrong.
    # That makes it harmless: the score for this question is settled before the
    # key is ever handed out, so seeing it cannot buy back a point.
    if body.reveal:
        if prior is None:
            raise HTTPException(422, "Hãy thử trả lời trước khi xem đáp án.")
        if canonical_correct:
            raise HTTPException(422, "Câu này bạn đã trả lời đúng.")
        out["expected"]     = key_row.get("answer") or ""
        out["alternatives"] = key_row.get("alternatives") or []
        out["solution"]     = solutions.get(body.q_num) or {}
        out["revealed"]     = True
    return out


@user_router.post("/tests/attempts/{attempt_id}/check")
@observe_operation("listening_test", "grade", correlate_by=("attempt_id", "body"))
async def check_listening_practice_answer(
    attempt_id: uuid.UUID,
    body: PracticeCheckRequest,
    authorization: str | None = Header(default=None),
):
    """Grade ONE question mid-attempt, for the Luyện nhanh runner.

    Luyện nhanh is a 30–90s drill, not an exam: the learner answers a question,
    finds out immediately, and on a miss the player loops that question's audio
    window until they hear it. Two rules keep that from turning into a way to
    farm a perfect score, or into a hole in exam integrity:

    **practice only.** A full / mini / drill attempt is refused outright. Those
    surfaces are graded once, at submit, precisely so a student cannot probe the
    key answer-by-answer while the recording is still in front of them.

    **first answer is canonical.** The write goes through
    fn_insert_listening_answer_once (mig 174), which appends only when that
    q_num has no answer yet. Retries are graded and returned for the learner's
    benefit but never overwrite the record, so the attempt's eventual score,
    band and trap analytics describe the first listen — the thing worth
    measuring — not the tenth.

    Grading reuses ``grade_attempt`` over the attempt's stored answers with this
    one substituted in, i.e. the SAME path submit takes. A separate
    single-question comparison here would be free to drift from the final score,
    and the learner would be told "correct" by one and "wrong" by the other.

    Returns ``{q_num, correct, canonical_correct, recorded, audio_window, …}``;
    ``expected`` / ``solution`` appear only on a granted reveal.
    """
    attempt_id = str(attempt_id)  # FastAPI already rejected a non-UUID (422)
    user = await _require_auth(authorization)
    attempt = await asyncio.to_thread(_load_practice_check_attempt_sync, attempt_id, user["id"])
    if not body.reveal:
        # A per-question grade is an operation, never a new attempt or final
        # result. Reveal is read-only and must not claim mutation evidence.
        bind_owned_attempt(attempt)
    return await asyncio.to_thread(
        _check_listening_practice_answer_sync,
        attempt_id,
        user["id"],
        attempt,
        body,
    )


@user_router.post("/tests/attempts/{attempt_id}/submit", response_model=BlackEyeAttemptState | dict[str, Any])
@observe_operation("listening_test", "submit", correlate_by=("attempt_id",))
async def submit_listening_test_attempt(
    attempt_id: uuid.UUID,
    body: ListeningAttemptSubmitRequest | None = None,
    authorization: str | None = Header(default=None),
):
    """Finalize a student attempt: load the test's answer key, grade
    each user answer, roll up trap analytics, write the grading
    payload back to the attempt row, and return the result.
    """
    attempt_id = str(attempt_id)  # FastAPI already rejected a non-UUID (422)
    from datetime import datetime, timezone

    from services import listening_test_grader as grader

    user = await _require_auth(authorization)
    attempt = await asyncio.to_thread(_fetch_attempt_or_404, attempt_id, user["id"])
    bind_owned_attempt(attempt)
    if await run_in_threadpool(blackeye.attempt_is_blackeye, supabase_admin, attempt):
        from fastapi.encoders import jsonable_encoder
        from starlette.responses import JSONResponse
        result = await run_in_threadpool(blackeye.submit, supabase_admin, attempt, user["id"])
        return JSONResponse(jsonable_encoder(result),
                            headers={"Cache-Control": "private, no-store"})
    if attempt.get("status") == "submitted":
        # Mục 1156 / D-1513: best-effort backfill of missing/incomplete
        # mock_item_attempts rows on re-submit; never alters response/status.
        def _repair_listening_observations() -> None:
            try:
                from services import mock_correction_service as _mcs

                _mcs.repair_item_observations("listening", attempt)
            except Exception:  # noqa: BLE001
                logger.warning(
                    "[listening-submit] observation repair failed attempt=%s",
                    attempt_id,
                    exc_info=True,
                )

        await asyncio.to_thread(_repair_listening_observations)
        if (attempt.get("scoring_policy") or "diagnostic") == "report_only":
            def _replay_report_only():
                exercise_rows = _practice_exercise_payloads(attempt["test_id"])
                return grader.grade_report_only_attempt(
                    attempt.get("answers") or [],
                    exercise_rows,
                    source_required=_source_required_for_test(attempt["test_id"]),
                )

            report = await asyncio.to_thread(_replay_report_only)
            stored_summary = attempt.get("result_summary") or {}
            stored_details = attempt.get("grading_details") or []
            if stored_summary:
                report.update(stored_summary)
            if stored_details:
                report["per_question"] = stored_details
            return {
                "attempt_id": attempt_id,
                "scoring_policy": "report_only",
                "status": "submitted",
                **report,
            }
        # Lost-ACK reconciliation for the 4-skill mock parent. Retrying a
        # committed sealed submit must return the same opaque receipt; normal
        # attempts keep the historical 422 and never expose a second result.
        def _replay_sealed_receipt():
            if not _mock_sealed(attempt):
                return None
            receipt = {
                "received": True, "sitting_id": attempt["sitting_id"], "sealed": True
            }
            from services import mock_correction_service
            capture = mock_correction_service.capture_required_envelope(
                "listening", attempt, attempt.get("grading_details") or []
            )
            if capture:
                receipt.update(capture)
            return receipt

        sealed_receipt = await asyncio.to_thread(_replay_sealed_receipt)
        if sealed_receipt is not None:
            return sealed_receipt
        raise HTTPException(422, "Attempt đã submit rồi — không thể submit lại.")
    if attempt.get("status") != "in_progress":
        raise HTTPException(422, "Attempt status không hợp lệ.")
    require_resume_active(attempt)
    # CLASSARCHIVE-0030 FR-004: an archived class takes no hand-in, also from
    # an attempt started before the archive. The submitted replay above stays.
    await asyncio.to_thread(
        require_class_attempt_accepts_work, supabase_admin, attempt, surface="listening")
    # An answer PATCH (fn_upsert_listening_answer) can commit while the gate
    # above awaits. Safety after this re-read comes from the conditional CAS
    # UPDATE below (status='in_progress' + exact graded answers JSON +
    # resume_expires_at > now + lease/guard token): a save landing after it
    # misses the CAS and the submit 409s, never dropping the answer.
    attempt = await asyncio.to_thread(_fetch_attempt_or_404, attempt_id, user["id"])
    if attempt.get("status") != "in_progress":
        raise HTTPException(409, "Attempt đã thay đổi; hãy tải lại trạng thái.")
    require_resume_active(attempt)
    # LISTENLEASE-0105 FR-006: the first submit of a guarded attempt needs the
    # current lease token, bound into the settling UPDATE below. Only a timed
    # mock attempt whose authoritative section deadline passed settles without
    # one. A legacy attempt is untouched (no token, no extra column written).
    lease_bind: str | None = None
    guarded_submit = _attempt_is_guarded(attempt)
    legacy_bound = _legacy_bound(attempt)
    if guarded_submit and not await asyncio.to_thread(_mock_section_deadline_passed, attempt):
        lease_bind = _parse_lease_token(body.lease_token if body else None, strict=True)
        _require_current_lease_token(attempt, lease_bind)
    graded_answers = attempt.get("answers") or []

    # Block (1): guard, marking snapshot, sections/exercises, and source_required in one thread.
    test_id = attempt["test_id"]
    is_report_only = (attempt.get("scoring_policy") or "diagnostic") == "report_only"
    from services.mock_paper_policy import load_marking_snapshot, guard_owned_attempt

    def _prepare_submit_inputs():
        guard_owned_attempt(supabase_admin, "listening", attempt, purpose="submit")
        marking_snapshot = load_marking_snapshot(supabase_admin, "listening", attempt)
        if marking_snapshot is not None:
            ex_rows = marking_snapshot["marking_rows"] or []
        else:
            sec_res = (
                supabase_admin.table("listening_content")
                .select("id")
                .eq("test_id", test_id)
                .execute()
            )
            section_ids = [r["id"] for r in (sec_res.data or [])]
            if not section_ids:
                raise HTTPException(500, "Test bundle thiếu section rows.")
            ex_rows = (
                supabase_admin.table("listening_exercises")
                .select("payload")
                .in_("content_id", section_ids)
                .execute()
            ).data or []
        source_required = _source_required_for_test(test_id) if is_report_only else False
        return ex_rows, source_required, marking_snapshot is not None

    ex_rows, source_required, has_snapshot = await asyncio.to_thread(_prepare_submit_inputs)
    if is_report_only:
        def _finalize_report_only():
            report = grader.grade_report_only_attempt(
                graded_answers, ex_rows, source_required=source_required,
            )
            summary = {
                key: report[key] for key in (
                    "checked_count", "correct_count", "unscored_count",
                    "blank_count", "technical_error_count", "completion_count",
                    "item_count",
                )
            }
            # C2: compute now_iso inside the worker thread immediately before UPDATE.
            now_iso = datetime.now(timezone.utc).isoformat()
            finalized = (
                supabase_admin.table("listening_test_attempts")
                .update({
                    "status": "submitted",
                    "score": None,
                    "band_estimate": None,
                    "grading_details": report["per_question"],
                    "trap_analytics": {},
                    "result_summary": summary,
                    "submitted_at": now_iso,
                    **_lease_end_columns(guarded_submit),
                })
                .eq("id", attempt_id)
                .eq("status", "in_progress")
                .eq("answers", json.dumps(graded_answers))
                .gt("resume_expires_at", now_iso)
            )
            if lease_bind is not None:
                finalized = finalized.eq("write_lease_token_sha256", _lease_digest(lease_bind))
            elif legacy_bound:
                finalized = finalized.is_("write_guard_at", "null")
            finalized = finalized.execute()
            if not finalized.data:
                fresh = _fetch_attempt_or_404(attempt_id, user["id"])
                if fresh.get("status") == "in_progress":
                    require_resume_active(fresh)
                    _raise_if_lease_replaced(fresh, lease_bind)
                    if legacy_bound:
                        _raise_if_became_guarded(fresh)
                raise HTTPException(409, "Attempt đã thay đổi; hãy tải lại trạng thái.")
            return {
                "attempt_id": attempt_id,
                "scoring_policy": "report_only",
                "status": "submitted",
                **report,
            }

        return await asyncio.to_thread(_finalize_report_only)

    from services import mock_correction_service

    def _load_key_with_one_explanation_read():
        try:
            explanation_rows = mock_correction_service.load_explanation_rows_with_retry(
                "listening", test_id,
            )
        except mock_correction_service.CorrectionError:
            if not has_snapshot:
                logger.warning(
                    "submit: explanation lookup failed after retries test=%s (no snapshot) — returning 503",
                    test_id,
                )
                raise HTTPException(
                    status_code=503,
                    detail=mock_correction_service.SUBMIT_READ_UNAVAILABLE_DETAIL,
                )
            logger.warning(
                "submit: explanation lookup failed after retries test=%s (has snapshot) — continuing without explanation rows",
                test_id,
            )
            explanation_rows = []
        key = _listening_answer_key_for_attempt(attempt, ex_rows, explanation_rows=explanation_rows)
        is_sealed_val: bool | None = False
        if attempt.get("sitting_id"):
            is_sealed_val = mock_correction_service.load_sealed_with_retry(
                lambda: _mock_sealed(attempt),
                attempt_id=attempt_id,
            )
        prefetched_policy: dict | None = None
        policy_unavailable = False
        if attempt.get("user_id") and explanation_rows:
            prefetched_policy = mock_correction_service.load_policy_with_retry("listening", attempt)
            policy_unavailable = prefetched_policy is None
        return key, explanation_rows, is_sealed_val, prefetched_policy, policy_unavailable

    answer_key, explanation_rows, is_sealed_val, prefetched_policy, policy_unavailable = await asyncio.to_thread(
        _load_key_with_one_explanation_read,
    )

    new_forms = bool(settings.LISTENING_ANSWER_NUMBER_FORMS_ENABLED)
    result = grader.grade_attempt(
        graded_answers, answer_key, number_forms=new_forms,
        answer_forms=new_forms and grader.answer_forms_allowed(attempt))
    if attempt.get("sitting_id"):
        from services import mock_exam_service
        await run_in_threadpool(mock_exam_service.drop_band_in_raw_exam, attempt, "listening", result)

    # C1: keep the CAS finalize UPDATE together with finalize_item_observations,
    # _mock_sealed, and capture_required_envelope in ONE worker thread so a
    # mid-flight cancel cannot leave a submitted row without item observations.
    # C2: compute now_iso inside the worker thread immediately before UPDATE.
    def _finalize_and_observe_diagnostic(holder: dict[str, Any]):
        now_iso = datetime.now(timezone.utc).isoformat()
        finalized = (
            supabase_admin.table("listening_test_attempts")
            .update({
                "status":          "submitted",
                "score":           result["score"],
                "grading_details": result["per_question"],
                "trap_analytics":  result["trap_analytics"],
                "band_estimate":   result["band_estimate"],
                "submitted_at":    now_iso,
                **_lease_end_columns(guarded_submit),
            })
            .eq("id", attempt_id)
            .eq("status", "in_progress")
            .eq("answers", json.dumps(graded_answers))
            .gt("resume_expires_at", now_iso)
        )
        if lease_bind is not None:
            finalized = finalized.eq("write_lease_token_sha256", _lease_digest(lease_bind))
        elif legacy_bound:
            finalized = finalized.is_("write_guard_at", "null")
        finalized = finalized.execute()
        if not finalized.data:
            fresh = _fetch_attempt_or_404(attempt_id, user["id"])
            if fresh.get("status") == "in_progress":
                require_resume_active(fresh)
                _raise_if_lease_replaced(fresh, lease_bind)
                if legacy_bound:
                    _raise_if_became_guarded(fresh)
            raise HTTPException(409, "Attempt đã thay đổi; hãy tải lại trạng thái.")

        holder["row"] = finalized.data[0]
        submitted_attempt = {
            **attempt,
            "status": "submitted",
            "score": result["score"],
            "grading_details": result["per_question"],
            "trap_analytics": result["trap_analytics"],
            "band_estimate": result["band_estimate"],
            "submitted_at": now_iso,
        }
        performance_finalized = mock_correction_service.finalize_item_observations(
            "listening", submitted_attempt, result["per_question"], frozen_rows=explanation_rows,
        )
        # Sealed 4-skill mock: grade + persist above (the admin's draft), but never
        # expose the score to the student until the sitting is released.
        if attempt.get("sitting_id"):
            if is_sealed_val is None:
                return {
                    "attempt_id": attempt_id,
                    "sitting_id": attempt["sitting_id"],
                    "received": True,
                    "sealed": True,
                    "result_withheld": True,
                    "performance_finalized": performance_finalized,
                }
            if is_sealed_val:
                receipt = {"received": True, "sitting_id": attempt["sitting_id"], "sealed": True}
                if policy_unavailable:
                    receipt["result_withheld"] = True
                    return receipt
                capture = mock_correction_service.capture_required_envelope(
                    "listening",
                    submitted_attempt,
                    result["per_question"],
                    frozen_rows=explanation_rows,
                    policy=prefetched_policy,
                    skip_capture_lookup=True,
                )
                if capture:
                    receipt.update(capture)
                return receipt

        capture = mock_correction_service.capture_required_envelope(
            "listening",
            submitted_attempt,
            result["per_question"],
            frozen_rows=explanation_rows,
            policy=mock_correction_service.STRICTEST_POLICY if policy_unavailable else prefetched_policy,
            skip_capture_lookup=True,
        )
        if capture:
            capture["performance_finalized"] = performance_finalized
            return capture

        return {
            "attempt_id":        attempt_id,
            **grader.score_fields(result["score"], result["per_question"]),
            "band_estimate":     result["band_estimate"],
            "section_breakdown": result["section_breakdown"],
            "trap_analytics":    result["trap_analytics"],
            "per_question":      result["per_question"],
            "performance_finalized": performance_finalized,
        }

    holder: dict[str, Any] = {}
    try:
        return await asyncio.to_thread(_finalize_and_observe_diagnostic, holder)
    finally:
        # C1/C4: note_persisted_exam_result stays on the event loop and runs
        # even if post-finalize steps (_mock_sealed / capture_required_envelope) raise.
        if "row" in holder:
            note_persisted_exam_result(holder["row"], expected_questions=answer_key)


class ListeningAttemptAbandonResponse(BaseModel):
    """EXAMLISTENT-0070 FR-012: the attempt is closed with no result."""

    model_config = ConfigDict(extra="forbid")

    attempt_id: str
    status: Literal["abandoned"]


_NO_STORE = {"Cache-Control": "private, no-store"}


def _abandon_conflict(reason: str) -> HTTPException:
    return HTTPException(409, {"reason": reason}, headers=_NO_STORE)


def _abandon_listening_attempt(
    attempt_id: str, user_id: str, lease_token: str | None = None,
) -> tuple[dict, list, str]:
    """One conditional UPDATE (CAS on status), then a re-read to explain a miss.

    Only the learner's own self-selected attempt closes: no class item, no
    mock sitting, still ``in_progress`` and inside its resume window. The
    UPDATE is not bound to ``answers`` (abandoning drops the whole attempt),
    while both finalize UPDATEs of ``submit`` require ``status='in_progress'``,
    so exactly one of a racing submit and abandon writes. ``updated_at`` moves
    with the status, in the same UPDATE.

    Returns the body, the rows the UPDATE acknowledged (empty on a repeat) and
    the attempt's ``test_id``, for the evidence receipt.
    """
    attempt = _fetch_attempt_or_404(attempt_id, user_id)
    if blackeye.attempt_is_blackeye(supabase_admin, attempt):
        # The Black Eye unit has its own two-state lifecycle (in_progress,
        # submitted); it is not a self-selected exam-room test.
        raise _abandon_conflict("not_self_selected")
    now_iso = datetime.now(timezone.utc).isoformat()
    # LISTENLEASE-0105 FR-006: abandoning a still-open guarded attempt needs the
    # current lease token (bound into the UPDATE). A repeat on an already
    # abandoned attempt stays tokenless, and a mock/class attempt keeps its own
    # not_self_selected answer.
    guarded = (_attempt_is_guarded(attempt) and attempt.get("status") == "in_progress"
               and not attempt.get("sitting_id") and not attempt.get("class_assignment_item_id")
               and is_resume_active(attempt))
    bind: str | None = None
    if guarded:
        bind = _parse_lease_token(lease_token, strict=True)
        _require_current_lease_token(attempt, bind)
    query = (
        supabase_admin.table("listening_test_attempts")
        .update({"status": "abandoned", "updated_at": now_iso, **_lease_end_columns(guarded)})
        .eq("id", attempt_id)
        .eq("user_id", user_id)
        .eq("status", "in_progress")
        .is_("sitting_id", "null")
        .is_("class_assignment_item_id", "null")
        .gt("resume_expires_at", now_iso)
    )
    legacy_bound = (not guarded) and _legacy_bound(attempt)
    if bind is not None:
        query = query.eq("write_lease_token_sha256", _lease_digest(bind))
    elif legacy_bound:
        query = query.is_("write_guard_at", "null")
    closed = query.execute().data or []
    body = {"attempt_id": attempt_id, "status": "abandoned"}
    if closed:
        return body, closed, str(attempt.get("test_id"))
    fresh = _fetch_attempt_or_404(attempt_id, user_id)
    status = fresh.get("status")
    if status == "abandoned":
        return body, [], str(attempt.get("test_id"))
    if status == "submitted":
        raise _abandon_conflict("already_submitted")
    if fresh.get("sitting_id") or fresh.get("class_assignment_item_id"):
        raise _abandon_conflict("not_self_selected")
    if status == "in_progress" and not is_resume_active(fresh):
        raise _abandon_conflict("resume_expired")
    _raise_if_lease_replaced(fresh, bind)
    if legacy_bound and _attempt_is_guarded(fresh) and status == "in_progress":
        raise _abandon_conflict("lease_required")
    raise _abandon_conflict("attempt_changed")


@user_router.post(
    "/tests/attempts/{attempt_id}/abandon",
    response_model=ListeningAttemptAbandonResponse,
)
async def abandon_listening_test_attempt(
    attempt_id: uuid.UUID,
    body: ListeningAttemptAbandonRequest | None = None,
    authorization: str | None = Header(default=None),
):
    """EXAMLISTENT-0070 FR-012: abandon a self-selected Listening test.

    200 ``{attempt_id, status: "abandoned"}``, also when repeated. 404 when the
    attempt is not the caller's. 409 ``{"reason": ...}`` with
    ``already_submitted``, ``not_self_selected`` (class item, mock sitting,
    Black Eye unit) or ``resume_expired``. An abandoned attempt has no result;
    "Start test" creates a new attempt.
    """
    user = await _require_auth(authorization)
    result, closed, test_id = await asyncio.to_thread(
        _abandon_listening_attempt, str(attempt_id), user["id"], body.lease_token if body else None)
    if closed:
        # The same core-evidence receipt as the start-over path
        # (note_abandoned_exam_attempts), written after the committed write.
        await record_explicit_exam_abandonment(
            closed, surface="listening_test", attempt_id=str(attempt_id), test_id=test_id, user_id=user["id"],
        )
    from starlette.responses import JSONResponse
    return JSONResponse(result, headers=_NO_STORE)


def _get_listening_test_attempt_sync(attempt_id: str, user_id: str) -> Any:
    attempt = _fetch_attempt_or_404(attempt_id, user_id)
    if blackeye.attempt_is_blackeye(supabase_admin, attempt):
        from fastapi.encoders import jsonable_encoder
        from starlette.responses import JSONResponse
        result = blackeye.state(supabase_admin, attempt)
        return JSONResponse(jsonable_encoder(result),
                            headers={"Cache-Control": "private, no-store"})
    if _mock_sealed(attempt):
        raise HTTPException(403, "Kết quả đang chờ giám khảo duyệt.")
    from fastapi.encoders import jsonable_encoder
    from starlette.responses import JSONResponse
    scoring_policy = attempt.get("scoring_policy") or "diagnostic"
    if attempt.get("status") == "submitted" and scoring_policy == "diagnostic":
        from services import mock_correction_service

        grading = attempt.get("grading_details") or []

        def _check_envelope():
            return mock_correction_service.capture_required_envelope(
                "listening", attempt, grading
            )

        try:
            envelope = _check_envelope()
        except Exception as exc:
            logger.warning(
                "[listening] attempt reread check failed attempt=%s err=%s",
                attempt_id,
                type(exc).__name__,
            )
            envelope = {
                "attempt_id": attempt["id"],
                "post_test_capture_required": True,
                "question_states": [
                    {
                        "question_number": int(row.get("q_num") or 0),
                        "blank": not bool(str(row.get("user_answer") or "").strip()),
                    }
                    for row in grading
                ],
                "result_withheld": True,
            }
        if envelope:
            return JSONResponse(jsonable_encoder({
                "attempt_id":                 attempt["id"],
                "test_id":                    attempt["test_id"],
                "status":                     attempt["status"],
                "scoring_policy":             scoring_policy,
                "started_at":                 attempt.get("started_at"),
                "submitted_at":               attempt.get("submitted_at"),
                "answers":                    attempt.get("answers") or [],
                "post_test_capture_required": envelope["post_test_capture_required"],
                "question_states":            envelope["question_states"],
                "result_withheld":            envelope["result_withheld"],
            }), headers={"Cache-Control": "private, no-store"})
    # EXAMLISTENP-0069 FR-012: the practice room re-reads this under the write
    # lock, so a browser or proxy must never answer it from a cache.
    return JSONResponse(jsonable_encoder({
        "attempt_id":      attempt["id"],
        "test_id":         attempt["test_id"],
        "status":          attempt["status"],
        **listening_score_fields(
            attempt.get("score"), attempt.get("grading_details") or []),
        "band_estimate":   attempt.get("band_estimate"),
        "answers":         attempt.get("answers") or [],
        "grading_details": attempt.get("grading_details") or [],
        "trap_analytics":  attempt.get("trap_analytics") or {},
        "scoring_policy":  scoring_policy,
        "result_summary":  attempt.get("result_summary") or {},
        "started_at":      attempt.get("started_at"),
        "submitted_at":    attempt.get("submitted_at"),
    }), headers={"Cache-Control": "private, no-store"})


@user_router.get("/tests/attempts/{attempt_id}", response_model=BlackEyeAttemptState | dict[str, Any])
async def get_listening_test_attempt(
    attempt_id: uuid.UUID,
    authorization: str | None = Header(default=None),
):
    """Fetch a past attempt's grading. Owner-only (admin bypass not
    wired here — admins use ``/admin/listening/tests/{id}`` for the
    bundle view; per-attempt admin surfaces land in a future sprint).
    """
    attempt_id = str(attempt_id)  # FastAPI already rejected a non-UUID (422)
    user = await _require_auth(authorization)
    return await asyncio.to_thread(_get_listening_test_attempt_sync, attempt_id, user["id"])


def _listening_answer_key_for_attempt(
    attempt: dict,
    exercise_rows: list[dict] | None = None,
    *,
    explanation_rows: list[dict] | None = None,
) -> list[dict]:
    """The answer key the final submit grades with (and recheck reuses).

    A frozen mock snapshot wins; otherwise the test's current exercise rows
    with scoring overrides applied — the path that produced
    ``grading_details``. ``exercise_rows`` lets submit pass the rows it already
    read; recheck reads them here. The practice-feedback path does not use this.
    """
    from services import listening_test_grader as grader
    from services import mock_correction_service
    from services.mock_paper_policy import frozen_answer_key
    answer_key = frozen_answer_key(supabase_admin, "listening", attempt)
    if answer_key is not None:
        return answer_key
    test_id = attempt["test_id"]
    if exercise_rows is None:
        sec_res = (supabase_admin.table("listening_content").select("id")
                   .eq("test_id", test_id).execute())
        section_ids = [r["id"] for r in (sec_res.data or [])]
        if not section_ids:
            raise HTTPException(500, "Test bundle thiếu section rows.")
        ex_res = (supabase_admin.table("listening_exercises").select("payload")
                  .in_("content_id", section_ids).execute())
        exercise_rows = ex_res.data or []
    answer_key = grader.collect_answer_key(exercise_rows)
    return mock_correction_service.apply_scoring_overrides(
        "listening", test_id, answer_key, frozen_rows=explanation_rows,
    )


def _listening_review_gate(attempt_id: str, user_id: str, *, allow_admin: bool) -> tuple[dict, bool]:
    """Who may see a submitted attempt's answers. Sync: call via run_in_threadpool.

    Order is the review contract: fetch (admin: any attempt; else owner-only
    404) → Black Eye (non-owner 404; owner gets ``(attempt, True)``) → 409 not
    submitted → 403 sealed mock (admin exempt) → 409 confidence capture
    pending (admin exempt). Returns ``(attempt, is_blackeye)``.
    """
    no_store = {"Cache-Control": "private, no-store"}
    if allow_admin:
        res = supabase_admin.table("listening_test_attempts").select("*").eq(
            "id", attempt_id,
        ).limit(1).execute()
        if not res.data:
            raise HTTPException(404, "Attempt not found", headers=no_store)
        attempt = res.data[0]
    else:
        attempt = _fetch_attempt_or_404(attempt_id, user_id)
    if attempt.get("user_id") != user_id:
        target = blackeye.test_identity(supabase_admin, attempt["test_id"], missing_status=None)
        if blackeye.is_blackeye(target):
            raise HTTPException(404, "Attempt not found", headers=no_store)
    if blackeye.attempt_is_blackeye(supabase_admin, attempt):
        if attempt.get("user_id") != user_id:
            raise HTTPException(404, "Attempt not found", headers=no_store)
        return attempt, True
    if attempt.get("status") != "submitted":
        raise HTTPException(409, "Chưa có chữa bài — attempt chưa submit.")
    if not allow_admin and _mock_sealed(attempt):
        raise HTTPException(
            403, "Kết quả đang chờ giám khảo duyệt — chưa thể xem chữa bài.")
    if not allow_admin:
        from services import mock_correction_service
        capture = mock_correction_service.capture_required_envelope(
            "listening", attempt, attempt.get("grading_details") or []
        )
        if capture:
            raise HTTPException(
                409, mock_correction_service.capture_required_detail(capture),
                headers=no_store,
            )
    return attempt, False


def _get_listening_test_attempt_review_sync(
    attempt_id: str,
    user_id: str,
    *,
    is_admin: bool,
) -> Any:
    attempt, is_blackeye = _listening_review_gate(attempt_id, user_id, allow_admin=is_admin)
    if is_blackeye:
        from fastapi.encoders import jsonable_encoder
        from starlette.responses import JSONResponse
        result = blackeye.review(supabase_admin, attempt)
        return JSONResponse(jsonable_encoder(result),
                            headers={"Cache-Control": "private, no-store"})

    review = _assemble_listening_review(
        attempt,
        attempt_id,
        viewer_user_id=user_id,
        enforce_cambridge_gate=not is_admin,
    )
    # LEARNERCORE-0063 FR-109: the questions the caller already flagged here.
    from services.review_notes import my_flagged_q_nums
    review["my_flagged_q_nums"] = my_flagged_q_nums(
        supabase_admin, attempt_id=attempt_id, user_id=user_id,
    )
    # LIS-REVIEW-RETRY-FIRST-1 (D-178): the recheck route is owner-only with no
    # admin bypass, so "Thử lại câu sai trước" is offered only when the caller
    # owns the attempt. An admin reading a learner's review gets False whatever
    # URL they came from; an admin's own still-sealed mock gets False too.
    retry_allowed = (
        attempt.get("user_id") == user_id
        and (review.get("scoring_policy") or attempt.get("scoring_policy") or "diagnostic") != "report_only")
    if retry_allowed and is_admin:
        retry_allowed = not _mock_sealed(attempt)
    review["retry_allowed"] = bool(retry_allowed)
    return review


@user_router.get(
    "/tests/attempts/{attempt_id}/review",
    response_model=BlackEyeActivityReview | ListeningAttemptReviewResponse,
)
async def get_listening_test_attempt_review(
    attempt_id: uuid.UUID,
    authorization: str | None = Header(default=None),
):
    """listening-review-ui (Phase B) — post-submit chữa-bài for a listening
    full test. Owner-only + HARD-gated on status=='submitted' (409 otherwise).
    Joins the attempt's grading_details (q_num · correct · user_answer ·
    expected) with each question's rich solution + audio replay window (stored
    in listening_exercises.payload.solutions / .audio_windows by the import),
    the per-section transcripts, the band-conversion table, the section offsets,
    and a signed URL for the full premixed audio (so the review player can seek
    each answer's window). Mirrors the reading review contract.

    Admin bypass (2026-07-12): an admin may open ANY submitted attempt's
    review — including a still-sealed 4-skill mock — so the mock-review
    console can reuse this same rich view while deciding the band, before
    releasing results. Everyone else keeps the existing ownership + seal
    gate unchanged."""
    user = await _require_auth(authorization)
    attempt_id = str(attempt_id)
    is_admin = await _is_admin(authorization)
    return await asyncio.to_thread(
        _get_listening_test_attempt_review_sync,
        attempt_id,
        user["id"],
        is_admin=is_admin,
    )


# LIS-REVIEW-RETRY-FIRST-1 (D-178): typed-answer kinds a learner may re-try on
# the review page. Allow-list, not deny-list: the gap-fill / short-answer
# template kinds the importers emit (listening_convert._MARKER_TO_TYPE, shared
# by the drill importer). Anything else — mcq_3option, mcq_letter_label
# (plan_label), matching, mcq_multi, keep_change, "unknown", None — is 422.
_RECHECK_TYPED_KINDS = frozenset({
    "form_completion", "table_completion", "notes_completion",
    "sentence_completion", "summary_completion", "flow_chart_completion",
    "short_answer",
})


class ListeningRecheckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    user_answer: str = Field(max_length=200)


class ListeningRecheckResponse(BaseModel):
    q_num: int
    correct: bool


def _recheck_listening_answer(attempt: dict, q_num: int, user_answer: str) -> dict:
    """Sync: mark one re-typed answer against the submit-path key. Writes nothing."""
    if (attempt.get("scoring_policy") or "diagnostic") == "report_only":
        raise HTTPException(422, "Bài này không chấm từng câu.")
    answer_key = _listening_answer_key_for_attempt(attempt)
    row = next((ak for ak in answer_key if ak.get("q_num") == q_num), None)
    if row is None:
        raise HTTPException(404, "Question not found")
    self_check = {ak.get("q_num") for ak in answer_key if ak.get("scoring") == "self_check"}
    group_key = row.get("group_key")
    if group_key and any(ak.get("q_num") in self_check for ak in answer_key
                         if ak.get("group_key") == group_key):
        self_check.add(q_num)
    policy = row.get("response_policy")
    if (q_num in self_check or group_key
            or row.get("template_kind") not in _RECHECK_TYPED_KINDS
            or (policy is not None and policy.get("kind") == "option_id")):
        raise HTTPException(422, "Chỉ thử lại được câu gõ chữ.")
    from services import listening_test_grader as grader
    # D-368: re-check with the rules that marked THIS attempt, read from its
    # stored row, never the current flag: an old attempt keeps the old rules so
    # "Thử lại" never calls right what the score still counts wrong.
    stored_row = next((r for r in (attempt.get("grading_details") or [])
                       if isinstance(r, dict) and r.get("q_num") == q_num), None)
    correct, _alternatives = grader.check_answer(
        row, user_answer, **grader.row_rule_flags(stored_row))
    return {"q_num": q_num, "correct": bool(correct)}


@user_router.post(
    "/tests/attempts/{attempt_id}/questions/{q_num}/recheck",
    response_model=ListeningRecheckResponse,
)
async def recheck_listening_review_answer(
    attempt_id: uuid.UUID,
    body: ListeningRecheckRequest,
    response: Response,
    q_num: int = Path(ge=1, le=200),
    authorization: str | None = Header(default=None),
):
    """LIS-REVIEW-RETRY-FIRST-1: re-mark one typed answer on the review page.

    Read-only — the attempt, its score and grading_details never change. Same
    gate as the review minus the admin bypass (owner-only; 409 not submitted;
    403 sealed mock; 409 confidence pending); Black Eye, report-only and any
    non-typed question are 422. Marks against the key the submit graded with
    (frozen snapshot, else current rows + overrides), so an answer edited after
    submit is re-marked on the new key. Returns only ``{q_num, correct}``.
    """
    response.headers["Cache-Control"] = "private, no-store"
    user = await _require_auth(authorization)
    attempt, is_blackeye = await run_in_threadpool(
        _listening_review_gate, str(attempt_id), user["id"], allow_admin=False)
    if is_blackeye:
        raise HTTPException(422, "Chỉ thử lại được câu gõ chữ.")
    return await run_in_threadpool(_recheck_listening_answer, attempt, q_num, body.user_answer)


@user_router.get("/source-collections/blackeye-v5-upper/units/U1", response_model=BlackEyeUnitPublic)
async def get_blackeye_unit(authorization: str | None = Header(default=None)):
    await _require_auth(authorization)
    from fastapi.encoders import jsonable_encoder
    from starlette.responses import JSONResponse
    inventory = await run_in_threadpool(blackeye.public_inventory, supabase_admin)
    unit = BlackEyeUnitPublic.model_validate(inventory)
    return JSONResponse(jsonable_encoder(unit), headers={"Cache-Control": "private, no-store"})

