"""routers/writing_student.py — student-facing Writing Coach reads.

Phase 2.1 ships two endpoints:

  GET /api/writing/my-essays
  GET /api/writing/my-essays/{essay_id}

Auth model: Supabase JWT → users.id → students.user_id (the link is
established by /activate's Step 6, see routers/auth.py). A request
whose user has no students row gets 403 — they must be set up by
admin first. Submission endpoints (paste / upload / IELTS-mode) are
Phase 2.3 scope and intentionally absent here.

Access scoping: queries go through `supabase_admin` (service role,
bypasses RLS) but every query carries an explicit
`student_id = student["id"]` filter. The migration-035 RLS policies
are defense-in-depth for any future client-direct access path.

Feedback gate: feedback_json + per-criterion bands are returned only
when essay.status == 'delivered'. The 'graded' / 'reviewed' states
are admin-internal — Andy edits AI output before delivery, so showing
raw AI feedback would leak un-curated content. The endpoint surfaces
status either way so the frontend can render a "feedback đang được
duyệt" placeholder without a separate poll.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import time
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from typing import Any, Literal, Optional

from services.io_threads import run_cpu_heavy as _run_cpu_heavy
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, File, Header, HTTPException, Query, Request, Response, UploadFile
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from config import settings
from database import supabase_admin
from services.errors import safe_error
from services.writing_word_count import writing_word_count
from services.maintenance_guard import ablock_new_work, ablock_new_work_unless_resuming, block_new_work
from services.maintenance_guard import MAINTENANCE_RESPONSES
from services.core_attempt_observation import bind_owned_attempt, observe_operation
from routers.auth import get_supabase_user
from services.public_cache import cacheable_json
from services.writing_image_access import attach_signed_image_urls
from services.band_rounding import overall_from_criteria
from services import activation_gate
from services import class_archive_service
from services import credits
from services import essay_service
from services import mock_exam_service
from services import core_admission
from services import test_data_visibility
from services import retention_policy
from services import writing_self_practice
from services.access_code_permissions import (
    get_user_access_code_permissions,
    has_writing_permission,
    student_has_writing_assignment,
)
from services.student_service import account_display_name, fetch_linked_student
from services.file_extract_service import (
    MAX_FILE_SIZE_BYTES,
    FileExtractError,
    FileZipBombError,
    extract_text,
)
from services.storage_limits import aread_upload_capped
from services.spam_detector import detect_flags, format_flag_explanation_vi

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/writing", tags=["writing-student"])


# Cap on prompt preview length in the list response — keeps payloads
# small for the dashboard list UI without losing context. Anything
# longer is truncated with an ellipsis.
_PROMPT_PREVIEW_CHARS = 200
_WRITING_RENDERER_LEASE = timedelta(hours=24)


def _writing_renderer_lease_active(assignment: dict, *, now: datetime | None = None) -> bool:
    affinity = assignment.get("renderer_affinity")
    raw_expiry = assignment.get("renderer_affinity_expires_at")
    if affinity not in {"legacy", "next"} or not raw_expiry:
        return False
    try:
        expiry = datetime.fromisoformat(str(raw_expiry).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return False
    if expiry.tzinfo is None or expiry.utcoffset() is None:
        return False
    return expiry > (now or datetime.now(timezone.utc))


def _effective_writing_renderer(
    assignment: dict, *, now: datetime | None = None,
) -> dict:
    """Hide an expired lease without changing the assignment or its draft."""
    if _writing_renderer_lease_active(assignment, now=now):
        return assignment
    return {
        **assignment,
        "renderer_affinity": None,
        "renderer_affinity_claimed_at": None,
        "renderer_affinity_expires_at": None,
    }


def _require_writing_renderer_lease(assignment: dict) -> None:
    if not _writing_renderer_lease_active(assignment):
        raise HTTPException(
            410,
            "Phiên soạn bài đã hết hạn. Bản nháp vẫn được lưu; hãy mở lại bài để tiếp tục.",
        )


def _refresh_writing_renderer_lease(assignment_id: str, student_id: str) -> None:
    """Best-effort activity touch after a canonical write/start succeeds."""
    now = datetime.now(timezone.utc)
    try:
        supabase_admin.table("writing_assignments").update({
            "renderer_affinity_claimed_at": now.isoformat(),
            "renderer_affinity_expires_at": (now + _WRITING_RENDERER_LEASE).isoformat(),
        }).eq("id", assignment_id).eq("student_id", student_id) \
          .in_("status", list(_ACTIVE_ASSIGNMENT_STATES)) \
          .gt("renderer_affinity_expires_at", now.isoformat()).execute()
    except Exception as exc:
        logger.warning(
            "[writing-student] renderer lease refresh failed assignment=%s: %s",
            assignment_id, exc,
        )


def _get_current_student_sync(user_id: str, account_name: Optional[str]) -> dict:
    try:
        # `user_id` is part of the projection so Phase 2.3b's submit
        # endpoint can stamp it on the writing_essays audit row
        # (`submitted_by_admin` FK → users(id) — column name reused
        # for student submissions).
        student = fetch_linked_student(supabase_admin, user_id, account_name)
        # The shared resolver excludes archived rows. Only on a missing active
        # link, distinguish an archived profile from one that was never linked.
        archived = False
        if not student:
            result = (supabase_admin.table("students").select("archived_at")
                      .eq("user_id", str(user_id)).limit(1).execute())
            archived = any(row.get("archived_at") for row in (result.data or []))
    except Exception as e:
        logger.warning("[writing-student] students lookup failed user=%s: %s", user_id, e)
        raise HTTPException(
            status_code=500,
            detail="Lỗi khi tra cứu hồ sơ học viên",
        )

    if archived:
        raise HTTPException(
            status_code=403,
            detail={
                "code": "student_archived",
                "message": "Hồ sơ học viên của bạn đã được lưu trữ. Vui lòng liên hệ giáo viên.",
            },
        )
    if not student:
        raise HTTPException(
            status_code=403,
            detail="Bạn chưa được xếp lớp, Writing sẽ mở khi giáo viên giao bài",
        )
    if account_name:
        student = {**student, "account_name": account_name}
    return student


async def get_current_student(
    authorization: Optional[str] = Header(default=None),
) -> dict:
    """Resolve the students row owned by the authenticated user.

    Raises a distinct student_archived 403 for an archived profile, or the
    not-linked 403 when the user has no students row — admin hasn't created
    a student record OR /activate's linking step has not run yet for
    this code. The error message is Vietnamese to match the rest of
    the app's user-facing strings.
    """
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]
    # Header and /home greet from this metadata name. The roster `full_name`
    # stays the fallback, and `student_code` stays the linked roster code.
    account_name = account_display_name(auth_user)
    return await asyncio.to_thread(_get_current_student_sync, user_id, account_name)


def _dashboard_student(student: dict) -> dict:
    """Profile block for the writing dashboard greeting.

    The signed-in account name wins over the roster name so the page matches
    the header. The student code is the linked roster code either way.
    """
    return {
        "full_name": student.get("account_name") or student.get("full_name"),
        "student_code": student.get("student_code"),
        "target_band": student.get("target_band"),
    }


def _require_writing_permission_sync(student: dict) -> dict:
    user_id = student.get("user_id") or student.get("id")
    # W-03 — Writing permission = ACTIVE account AND (code or assignment).
    activation_gate.ensure_account_active(user_id)
    # WF entitlement bridge (approach c): code grants Writing OR the student has
    # a writing assignment (being given writing = may do it). Live, additive.
    perms = get_user_access_code_permissions(user_id)
    if (not has_writing_permission(perms)
            and not student_has_writing_assignment(student.get("id"))):
        from services.expired_code_notice import expired_scope_403_detail
        raise HTTPException(
            status_code=403,
            detail=expired_scope_403_detail(
                user_id,
                ("writing",),
                (
                    "Quyền Writing chưa được kích hoạt cho tài khoản này. "
                    "Liên hệ admin để được hỗ trợ."
                ),
                live_permissions=perms,
            ),
        )
    return student


async def require_writing_permission(
    student: dict = Depends(get_current_student),
) -> dict:
    """FastAPI dependency: resolve the current student AND assert they
    hold the Writing permission.

    Sprint 5.2.1 hotfix — pre-5.2.1 only the final-submit endpoint was
    gated, leaving 6 mutation routes (assignments list/detail, draft,
    start, paste-log, extract-text) reachable by Speaking-only users
    through direct API calls. This dependency composes
    get_current_student (so the student row is still passed through to
    handlers that need it) and runs the same `has_writing_permission`
    check the existing inline guard uses, with the same 403 message
    so users see consistent copy regardless of which endpoint they hit.

    Why a dependency instead of an inline check on every handler?
      - DRY across the 6 endpoints — adding one missed copy of the
        check in a future handler is the exact bug this hotfix fixes.
      - FastAPI dependency caching means get_current_student is
        resolved once per request even when both this dependency and
        a handler-level Depends(get_current_student) coexist.
    """
    return await asyncio.to_thread(_require_writing_permission_sync, student)


# ── Prompt bank (R1) — PUBLIC browse, no auth ──────────────────────────────────

_PROMPT_BANK_TASK_TYPES = {"task1_academic", "task1_general", "task2"}


def _fetch_prompt_bank_rows_sync(task_type: Optional[str]) -> list[dict]:
    q = (
        supabase_admin.table("writing_prompts")
        .select("id, title, prompt_text, task_type, difficulty, prompt_image_url, updated_at, tags")
        .eq("is_active", True)
        # Reserved for a mock exam — never in the student prompt bank. A prompt
        # the student can rehearse before the exam makes the exam measure
        # nothing (mig 170).
        .eq("exam_only", False)
        .order("created_at", desc=True)
    )
    if task_type:
        q = q.eq("task_type", task_type)
    rows = q.execute().data or []
    # Anonymous browse has no viewer, so staging test prompts are always
    # dropped here when hiding is on; admins manage them in /admin/writing.
    if test_data_visibility.hide_for():
        rows = [r for r in rows if not test_data_visibility.is_test_label(r.get("title"))]
    return rows


@router.get("/prompt-bank")
async def get_prompt_bank(
    request: Request,
    task_type: Optional[str] = Query(default=None),
    authorization: Optional[str] = Header(default=None),
):
    """Public-read writing prompt library for students to browse.

    Deliberately NO auth / NO get_current_student: mass-code students have no
    `students` row, so an auth gate would 403 most learners (mirrors the Reading
    /Grammar anon pattern). Returns ACTIVE prompts with only browse-safe fields
    (no created_by / lifecycle internals). Gated by WRITING_PROMPT_BANK_ENABLED —
    when off it returns {enabled: false} + no prompts (nothing leaked pre-launch).
    Classification is the existing structured `task_type` (task1_academic =
    graph/chart, task1_general = letter, task2 = essay) — no inferred field.

    Task 1 charts live in the PRIVATE `writing-images` bucket. Anonymous
    callers get `has_prompt_image` with `prompt_image_url: null` (cacheable);
    a signed-in active account gets short-lived signed URLs in a private,
    non-cacheable response.
    """
    if not settings.WRITING_PROMPT_BANK_ENABLED:
        return {"enabled": False, "prompts": []}

    if task_type is not None and task_type not in _PROMPT_BANK_TASK_TYPES:
        raise HTTPException(422, f"task_type must be one of {sorted(_PROMPT_BANK_TASK_TYPES)}")

    rows = await asyncio.to_thread(_fetch_prompt_bank_rows_sync, task_type)

    # Last-Modified for ETag/304 validation: newest prompt updated_at as HTTP-date
    # (DB-backed, so derived from the rows — not file mtimes like grammar).
    newest = max((r.get("updated_at") for r in rows if r.get("updated_at")), default=None)
    try:
        dt = datetime.fromisoformat(newest.replace("Z", "+00:00")) if newest else datetime.now(timezone.utc)
    except (ValueError, AttributeError):
        dt = datetime.now(timezone.utc)
    last_modified = format_datetime(dt, usegmt=True)

    viewer_id = await _prompt_bank_image_viewer(authorization)
    prompts = [
        {
            "id":               r["id"],
            "title":            r.get("title"),
            "prompt_text":      r.get("prompt_text"),
            "task_type":        r.get("task_type"),
            "difficulty":       r.get("difficulty"),
            "tags": [
                t for t in (r.get("tags") if isinstance(r.get("tags"), list) else [])
                if isinstance(t, str) and not t.lstrip().lower().startswith("course:")
            ],
            "has_prompt_image": bool(r.get("prompt_image_url")),
            "prompt_image_url": r.get("prompt_image_url") if viewer_id else None,
        }
        for r in rows
    ]
    if viewer_id:
        await asyncio.to_thread(attach_signed_image_urls, prompts)
        return JSONResponse(
            {"enabled": True, "prompts": prompts},
            headers={"Cache-Control": "private, no-store", "Vary": "Authorization"},
        )
    response = cacheable_json({"enabled": True, "prompts": prompts}, request, last_modified=last_modified)
    response.headers["Vary"] = "Authorization"
    return response


async def _prompt_bank_image_viewer(authorization: Optional[str]) -> Optional[str]:
    """User id allowed to view prompt-bank charts, or None (browse anonymously).

    The bank itself stays public, so a missing/invalid token or an inactive
    account degrades to the anonymous view instead of failing the list.
    """
    if not isinstance(authorization, str) or not authorization:
        return None
    try:
        user = await get_supabase_user(authorization)
        user_id = str(user.get("id") or "")
        if not user_id:
            return None
        is_active = await asyncio.to_thread(activation_gate.account_is_active, user_id)
        return user_id if is_active else None
    except HTTPException:
        return None


_CONTENT_EXPIRED = {
    "error_code": "content_expired",
    "message": "Bài làm này đã quá thời hạn xem. Đăng ký lại để xem tiếp các bài sau.",
}


async def _content_window_closed(student: dict) -> bool:
    """COURSEACCESS-0055 plan 5.14 (Q20): past the window after the learner's
    last course, Writing is hidden at read time only; nothing is deleted and
    a new course shows the essays again. Flag off or lookup error → never."""
    user_id = student.get("user_id")
    if not user_id:
        return False
    window = await asyncio.to_thread(retention_policy.content_window, str(user_id))
    return retention_policy.window_closed(window)


def _sitting_ref(value: Any) -> Optional[str]:
    """The sitting id as text; ``None`` for an essay outside a mock exam."""
    return str(value or "").strip() or None


def _list_my_essays_sync(student_id: str) -> tuple[list[dict], bool]:
    try:
        result = (
            supabase_admin.table("writing_essays")
            .select(
                "id, task_type, prompt_text, status, "
                "created_at, delivered_at, student_first_viewed_at, "
                "is_flagged, flag_reasons, sitting_id, hide_subbands, "
                "grading_skipped_at, self_practice_committed"
            )
            .eq("student_id", student_id)
            .is_("deleted_at", "null")          # hide soft-deleted essays
            .order("created_at", desc=True)
            .execute()
        )
    except Exception as e:
        if writing_self_practice.is_missing_column_error(e, "self_practice_committed"):
            try:
                result = (
                    supabase_admin.table("writing_essays")
                    .select(
                        "id, task_type, prompt_text, status, "
                        "created_at, delivered_at, student_first_viewed_at, "
                        "is_flagged, flag_reasons, sitting_id, hide_subbands, "
                        "grading_skipped_at"
                    )
                    .eq("student_id", student_id)
                    .is_("deleted_at", "null")          # hide soft-deleted essays
                    .order("created_at", desc=True)
                    .execute()
                )
            except Exception as e2:
                logger.warning(
                    "[writing-student] list essays failed student=%s: %s",
                    student_id, e2,
                )
                raise HTTPException(status_code=500, detail="Lỗi khi tải danh sách bài viết")
        else:
            logger.warning(
                "[writing-student] list essays failed student=%s: %s",
                student_id, e,
            )
            raise HTTPException(status_code=500, detail="Lỗi khi tải danh sách bài viết")

    rows = [r for r in (result.data or []) if r.get("self_practice_committed") is not False]

    # D-246 — batch fail-closed seal check (`sealed_sitting_ids` once per list)
    # so prematurely delivered mock-exam Writing essays never leak band or
    # "Mới" badge before mock results are released.
    sitting_ids = sorted(
        {str(r["sitting_id"]) for r in rows if r.get("sitting_id") is not None and str(r["sitting_id"]).strip()}
    )
    sealed_sittings: set[str] = (
        mock_exam_service.resolve_sealed_sitting_ids_fail_closed(
            sitting_ids,
            db=supabase_admin,
        )
        if sitting_ids
        else set()
    )

    # Sprint 2.5.5 — surface the overall band on delivered essays so
    # the dashboard card can render a band pill.  We re-fetch
    # writing_feedback in a single batch query keyed on delivered
    # essay ids; non-delivered (or sealed mock) essays skip the join
    # entirely (no row exists yet, or the row is admin-internal / sealed).
    # Failure here is non-fatal: cards just render without a band pill.
    band_by_essay: dict[str, float] = {}
    delivered_ids = [
        r["id"]
        for r in rows
        if r.get("status") == "delivered"
        and r.get("hide_subbands") is False
        and not (
            r.get("sitting_id") is not None
            and str(r["sitting_id"]).strip() in sealed_sittings
        )
    ]
    if delivered_ids:
        try:
            fb_result = (
                supabase_admin.table("writing_feedback_current")   # GV-1a: current version
                .select("essay_id, overall_band_score")
                .in_("essay_id", delivered_ids)
                .execute()
            )
            for fb in fb_result.data or []:
                band = fb.get("overall_band_score")
                if band is not None:
                    band_by_essay[fb["essay_id"]] = band
        except Exception as exc:
            logger.warning(
                "[writing-student] band batch fetch failed student=%s: %s",
                student_id, exc,
            )

    sp_flags = (
        writing_self_practice.fetch_self_practice_flags_by_essay_ids(
            [str(r["id"]) for r in rows if r.get("id")],
            db=supabase_admin,
        )
        if rows
        else {}
    )

    sp_prompt_ids = writing_self_practice.fetch_self_practice_prompt_ids_by_essay_ids(
        [str(r["id"]) for r in rows if r.get("id")],
        db=supabase_admin,
    )

    essays: list[dict] = []
    for e in rows:
        is_row_sealed = bool(
            e.get("sitting_id") is not None
            and str(e["sitting_id"]).strip() in sealed_sittings
        )
        # Fail-closed (#526): only explicit hide_subbands=False exposes overall_band_score.
        is_row_hidden = e.get("hide_subbands") is not False
        prompt = e.get("prompt_text") or ""
        if len(prompt) > _PROMPT_PREVIEW_CHARS:
            prompt_preview = prompt[:_PROMPT_PREVIEW_CHARS].rstrip() + "..."
        else:
            prompt_preview = prompt
        essays.append({
            "id":                 e["id"],
            "task_type":          e.get("task_type"),
            "prompt_preview":     prompt_preview,
            "status":             e["status"],
            "created_at":         e["created_at"],
            "delivered_at":       e.get("delivered_at"),
            "is_flagged":         bool(e.get("is_flagged")),
            "flag_reasons":       e.get("flag_reasons") or [],
            "overall_band_score": None if (is_row_sealed or is_row_hidden) else band_by_essay.get(e["id"]),
            # True: a mock-exam essay not released yet, or its release could not
            # be confirmed. Tells it apart from a band that failed to load.
            "result_sealed":      is_row_sealed,
            # The mock sitting, only once its results are public: the learner
            # opens the mock result sheet from it.
            "mock_sitting_id":    None if is_row_sealed else _sitting_ref(e.get("sitting_id")),
            # The admin decided not to grade this essay. False while sealed: the
            # learner must not learn of that decision before the release.
            "grading_skipped":    bool(e.get("grading_skipped_at")) and not is_row_sealed,
            # R2b — "Mới" badge: delivered + the student hasn't opened/exported it yet (suppressed while sealed).
            "has_new_feedback":   (
                False
                if is_row_sealed
                else (e["status"] == "delivered" and e.get("student_first_viewed_at") is None)
            ),
            "is_self_practice":   bool(sp_flags.get(str(e["id"]), False)),
            # The bank prompt a self-practice essay answers; null for class work.
            "self_practice_prompt_id": (sp_prompt_ids or {}).get(str(e["id"])),
        })
    return essays, sp_prompt_ids is not None


@router.get("/my-essays")
async def list_my_essays(student: dict = Depends(get_current_student)):
    """List all essays for the authenticated student, newest first.

    Each row carries the prompt preview, status, and timestamps. The
    feedback itself isn't included here — clients fetch the per-essay
    detail endpoint when the user opens one (and only delivered
    essays surface feedback there).
    """
    if await _content_window_closed(student):
        return {"student": _dashboard_student(student), "essays": [], "self_practice_prompts_known": False}
    essays, self_practice_prompts_known = await asyncio.to_thread(_list_my_essays_sync, student["id"])
    return {
        "student": _dashboard_student(student),
        "essays": essays,
        # False: prompt ids could not be read, or older essays are hidden, so a
        # prompt without an essay here may still have been written.
        "self_practice_prompts_known": self_practice_prompts_known,
    }


# PC-J403 — who set the band the student sees. Derived read-only from the
# version chain (no stored flag): AI versions are immutable, so a composed
# version can be compared band-for-band with the AI rows it came from.
BandSource = Literal["ai", "teacher", "unknown"]

_CRITERION_BAND_COLS = {
    "mainCriterion":     "band_main_criterion",
    "coherenceCohesion": "band_coherence_cohesion",
    "lexicalResource":   "band_lexical_resource",
    "grammaticalRange":  "band_grammatical_range",
}
_BAND_COLS = ("overall_band_score", *_CRITERION_BAND_COLS.values())
# Internal lineage columns read for the derivation; never sent to the student
# (provenance carries edited_by / mixed_by user ids).
_FEEDBACK_INTERNAL_COLS = ("version", "source", "parent_version", "provenance")


class MyEssayFeedbackOut(BaseModel):
    # Existing feedback keys (feedback_json, band columns, created_at) stay open.
    model_config = ConfigDict(extra="allow")

    band_source: BandSource = Field(description=(
        "Who set the bands shown: 'ai' = AI grade (incl. a human text edit or "
        "an F2 mix that kept AI bands exactly), 'teacher' = a human changed or "
        "chose bands that cannot be proven AI-identical, 'unknown' = legacy row "
        "without a recognised source. Only 'ai' is an estimate."
    ))


class MyEssayDetailOut(BaseModel):
    model_config = ConfigDict(extra="allow")

    essay: dict = Field(description=(
        "The essay row. Besides its columns it carries three read-only keys: "
        "'review_mode' ('ai_instant' = the AI grade is released at once, "
        "'teacher_review' = a teacher releases it; null = the setting is empty, "
        "the class/admin flow; the key is absent when it could not be read), "
        "'credit_source' ('online' or 'class': where the grading credit came "
        "from; null when unknown or the essay holds no credit) and "
        "'mock_sitting_id' (the mock exam sitting the essay was written in; "
        "null for any other essay)."
    ))
    feedback: Optional[MyEssayFeedbackOut]
    instructor_note: Optional[str]
    feedback_unavailable: bool = False
    instructor_note_unavailable: bool = False


def _is_ai_source(source) -> bool:
    return isinstance(source, str) and source.startswith("ai_")


def _same_band(a, b) -> bool:
    try:
        return a is not None and b is not None and abs(float(a) - float(b)) < 1e-9
    except (TypeError, ValueError):
        return False


def _mix_keeps_ai_bands(current: dict, picks: dict, rows: dict) -> bool:
    """F2 mix: every criterion band equals the band of the AI version it was
    picked from, and the overall is the deterministic overall of those bands."""
    if set(picks) != set(_CRITERION_BAND_COLS):
        return False
    picked = []
    for crit, col in _CRITERION_BAND_COLS.items():
        src = rows.get(picks[crit])
        if not src or not _is_ai_source(src.get("source")):
            return False
        if not _same_band(current.get(col), src.get(col)):
            return False
        picked.append(src[col])
    return _same_band(current.get("overall_band_score"), overall_from_criteria(*picked))


def _band_source(essay_id: str, current: dict) -> BandSource:
    source = current.get("source")
    if _is_ai_source(source):
        return "ai"
    if source != "composed":
        return "unknown"
    # A composed version is human-made. It stays an estimate only when its 5
    # bands are provably AI bands; anything unverifiable is 'teacher'.
    provenance = current.get("provenance") if isinstance(current.get("provenance"), dict) else {}
    picks = provenance.get("block_sources") if isinstance(provenance.get("block_sources"), dict) else {}
    try:
        picks = {crit: int(v) for crit, v in picks.items()}
    except (TypeError, ValueError):
        picks = {}
    parent = current.get("parent_version")
    wanted = set(picks.values()) | ({int(parent)} if isinstance(parent, int) else set())
    wanted.discard(current.get("version"))
    if not wanted:
        return "teacher"
    try:
        rows = (
            # version-management: the AI ancestors are non-current, so the
            # current-only view cannot return them. Read-only band comparison.
            supabase_admin.table("writing_feedback")
            .select("version, source, " + ", ".join(_BAND_COLS))
            .eq("essay_id", essay_id).in_("version", sorted(wanted)).execute()
        ).data or []
    except Exception as e:
        logger.warning("[writing-student] band source lookup failed essay=%s: %s", essay_id, e)
        return "teacher"
    by_version = {r.get("version"): r for r in rows}
    parent_row = by_version.get(parent)
    if (parent_row and _is_ai_source(parent_row.get("source"))
            and all(_same_band(current.get(c), parent_row.get(c)) for c in _BAND_COLS)):
        return "ai"
    if picks and _mix_keeps_ai_bands(current, picks, by_version):
        return "ai"
    return "teacher"


_REVIEW_MODES = ("ai_instant", "teacher_review")


_REVIEW_MODE_UNKNOWN = object()


def _essay_review_meta(essay_id: str, student_id: str) -> tuple[Any, Optional[str]]:
    """``(review_mode, credit_source)`` for one of the student's own essays.

    Separate reads on purpose: ``review_mode`` is a migration-384 column, and
    adding it to the main projection would turn a missing column into a 500.
    ``review_mode`` is ``None`` only when the column itself is NULL (the class/admin
    flow, RESULTSHEET-0065 FR-051); on a failed read or an unrecognised value it is
    ``_REVIEW_MODE_UNKNOWN`` so the caller leaves the key out and the sheet claims
    no return path. ``credit_source`` is ``None`` when unknown."""
    review_mode: Any = _REVIEW_MODE_UNKNOWN
    try:
        rows = (
            supabase_admin.table("writing_essays").select("review_mode")
            .eq("id", essay_id).eq("student_id", student_id).limit(1).execute().data or []
        )
        value = rows[0].get("review_mode") if rows else None
        if rows and (value is None or value in _REVIEW_MODES):
            review_mode = value
    except Exception as exc:
        logger.info("[writing-student] review_mode unavailable essay=%s: %s", essay_id, exc)
    return review_mode, credits.fetch_writing_credit_source(essay_id)


def _get_my_essay_sync(essay_id: str, student: dict) -> tuple[dict, Any, Optional[str], dict, dict]:
    """Return (essay, feedback, instructor_note, retry_meta, unavailable flags)."""
    try:
        essay_result = (
            supabase_admin.table("writing_essays")
            .select(
                "id, task_type, prompt_text, prompt_image_url, essay_text, "
                "status, created_at, delivered_at, hide_subbands, "
                "is_flagged, flag_reasons, flagged_at, error_message, "
                "sitting_id, self_practice_committed"
            )
            .eq("id", essay_id)
            .eq("student_id", student["id"])
            .is_("deleted_at", "null")          # soft-deleted → 404
            .limit(1)
            .execute()
        )
    except Exception as e:
        if writing_self_practice.is_missing_column_error(e, "self_practice_committed"):
            try:
                essay_result = (
                    supabase_admin.table("writing_essays")
                    .select(
                        "id, task_type, prompt_text, prompt_image_url, essay_text, "
                        "status, created_at, delivered_at, hide_subbands, "
                        "is_flagged, flag_reasons, flagged_at, error_message, "
                        "sitting_id"
                    )
                    .eq("id", essay_id)
                    .eq("student_id", student["id"])
                    .is_("deleted_at", "null")          # soft-deleted → 404
                    .limit(1)
                    .execute()
                )
            except Exception as e2:
                logger.warning(
                    "[writing-student] essay lookup failed student=%s essay=%s: %s",
                    student["id"], essay_id, e2,
                )
                raise HTTPException(status_code=500, detail="Lỗi khi tải bài viết")
        else:
            logger.warning(
                "[writing-student] essay lookup failed student=%s essay=%s: %s",
                student["id"], essay_id, e,
            )
            raise HTTPException(status_code=500, detail="Lỗi khi tải bài viết")

    if not essay_result.data or essay_result.data[0].get("self_practice_committed") is False:
        # 404 covers both "doesn't exist" and "exists but not yours"
        # — intentional symmetry to avoid leaking ownership info.
        raise HTTPException(status_code=404, detail="Essay không tìm thấy")

    essay = dict(essay_result.data[0])
    essay.pop("self_practice_committed", None)
    sitting_id = essay.pop("sitting_id", None)
    if sitting_id is not None and str(sitting_id).strip():
        if mock_exam_service.is_sitting_sealed_fail_closed(
            sitting_id,
            db=supabase_admin,
        ):
            raise HTTPException(status_code=409, detail="Kết quả thi thử chưa công bố.")
    essay["mock_sitting_id"] = _sitting_ref(sitting_id)

    # R2b — opening a delivered essay clears its "Mới" badge. Idempotent
    # (only stamps when still NULL, via the .is_ guard) + best-effort (a
    # failure must never block the feedback render). Mirrored in the .docx
    # export path so downloading-without-opening also clears the badge.
    if essay.get("status") == "delivered":
        try:
            supabase_admin.table("writing_essays").update(
                {"student_first_viewed_at": datetime.now(timezone.utc).isoformat()}
            ).eq("id", essay_id).is_("student_first_viewed_at", "null").execute()
        except Exception:
            pass

    feedback = None
    instructor_note = None
    feedback_unavailable = False
    instructor_note_unavailable = False
    if essay.get("status") == "delivered":
        try:
            fb_result = (
                supabase_admin.table("writing_feedback_current")   # GV-1a: current version
                .select(
                    "feedback_json, overall_band_score, "
                    "band_main_criterion, band_coherence_cohesion, "
                    "band_lexical_resource, band_grammatical_range, "
                    "created_at, version, source, parent_version, provenance"
                )
                .eq("essay_id", essay_id)
                .order("created_at", desc=True)
                .limit(1)
                .execute()
            )
            row = fb_result.data[0] if fb_result.data else None
            if row is not None:
                band_source = _band_source(essay_id, row)
                for col in _FEEDBACK_INTERNAL_COLS:
                    row.pop(col, None)
                from services.writing_band_consistency import sanitize_feedback_for_student

                row = sanitize_feedback_for_student(row, hide_scores=False)
                row["band_source"] = band_source
                if essay.get("hide_subbands"):
                    row = sanitize_feedback_for_student(row, hide_scores=True)
            feedback = row
        except Exception as e:
            # Feedback fetch failure shouldn't 500 the whole essay
            # detail — return the essay with feedback=None so the UI
            # can render the body and a "feedback temporarily
            # unavailable" affordance.
            feedback_unavailable = True
            logger.warning(
                "[writing-student] feedback fetch failed essay=%s: %s",
                essay_id, e,
            )

        # Sprint 2.5.5 — student result page surfaces instructor_note
        # as its own tab. Lives on writing_essays as a sibling column
        # (Phase 2.5 + 1.5d), survives regrades, only delivered to the
        # student once Andy clicks Mark delivered. We re-fetch here
        # rather than threading another column through the SELECT
        # above so the original projection stays unchanged.
        try:
            note_result = (
                supabase_admin.table("writing_essays")
                .select("instructor_note")
                .eq("id", essay_id)
                .eq("student_id", student["id"])
                .limit(1)
                .execute()
            )
            if note_result.data:
                instructor_note = (
                    note_result.data[0].get("instructor_note") or None
                )
        except Exception as e:
            instructor_note_unavailable = True
            logger.warning(
                "[writing-student] note fetch failed essay=%s: %s",
                essay_id, e,
            )

    # FR-051 (read only): how the essay is returned and where its credit came
    # from, so the result sheet can say so. Offloaded (sync DB reads) and never
    # fatal: a missing column (migration 384 not applied) or any error -> the review_mode key is left out (the sheet then claims no return path), credit_source null.
    review_mode, essay["credit_source"] = _essay_review_meta(essay_id, student["id"])
    if review_mode is not _REVIEW_MODE_UNKNOWN:
        essay["review_mode"] = review_mode

    retry_meta = writing_self_practice.resolve_essay_retry_metadata_sync(
        essay_id,
        user_id=str(student.get("user_id") or student["id"]),
        viewer_email=student.get("email"),
        db=supabase_admin,
    )
    essay.update(retry_meta)
    attach_signed_image_urls([essay])   # ownership checked by the SELECT above
    unavailable = {
        "feedback_unavailable":        feedback_unavailable,
        "instructor_note_unavailable": instructor_note_unavailable,
    }
    return essay, feedback, instructor_note, retry_meta, unavailable


@router.get("/my-essays/{essay_id}", response_model=MyEssayDetailOut)
async def get_my_essay(
    essay_id: str,
    student: dict = Depends(get_current_student),
    background_tasks: BackgroundTasks = None,
):
    """Return one essay + its feedback (if delivered).

    Two filters on the SELECT (id + student_id) so a request for an
    essay belonging to another student returns 404 — same as a
    nonexistent essay, no information leak about what other students
    own.

    Feedback is gated on `status == 'delivered'`. Earlier states
    ('grading' / 'graded' / 'reviewed') return feedback=None even if
    the writing_feedback row exists, because Andy may still be
    editing the AI output before release.
    """
    if await _content_window_closed(student):
        raise HTTPException(status_code=410, detail=_CONTENT_EXPIRED)
    essay, feedback, instructor_note, retry_meta, unavailable = await asyncio.to_thread(
        _get_my_essay_sync, essay_id, student,
    )
    if (
        essay.get("status") == "pending"
        and retry_meta.get("is_self_practice")
        and background_tasks is not None
    ):
        await asyncio.to_thread(
            writing_self_practice.ensure_self_practice_job_dispatched,
            essay_id,
            background_tasks,
        )
    return {
        "essay":           essay,
        "feedback":        feedback,
        "instructor_note": instructor_note,
        **unavailable,
    }


def _export_my_essay_docx_sync(essay_id: str, student_id: str) -> tuple[bytes, str]:
    from services.writing_word_exporter import render_essay_to_docx

    # Ownership + delivery gate. Use a status SELECT first so we can
    # 404 vs 403 distinctly: 404 for "not yours / doesn't exist" (no
    # ownership leak), 403 for "yours but not delivered yet" (student
    # already knows they own it from the dashboard).
    try:
        owner_result = (
            supabase_admin.table("writing_essays")
            .select("status, hide_subbands, sitting_id, self_practice_committed")
            .eq("id", essay_id)
            .eq("student_id", student_id)
            .is_("deleted_at", "null")          # soft-deleted → 404 (no export)
            .limit(1)
            .execute()
        )
    except Exception as e:
        if writing_self_practice.is_missing_column_error(e, "self_practice_committed"):
            try:
                owner_result = (
                    supabase_admin.table("writing_essays")
                    .select("status, hide_subbands, sitting_id")
                    .eq("id", essay_id)
                    .eq("student_id", student_id)
                    .is_("deleted_at", "null")          # soft-deleted → 404 (no export)
                    .limit(1)
                    .execute()
                )
            except Exception as e2:
                logger.warning(
                    "[writing-student] export ownership lookup failed student=%s essay=%s: %s",
                    student_id, essay_id, e2,
                )
                raise HTTPException(status_code=500, detail="Lỗi khi tải bài viết")
        else:
            logger.warning(
                "[writing-student] export ownership lookup failed student=%s essay=%s: %s",
                student_id, essay_id, e,
            )
            raise HTTPException(status_code=500, detail="Lỗi khi tải bài viết")

    if not owner_result.data or owner_result.data[0].get("self_practice_committed") is False:
        raise HTTPException(status_code=404, detail="Essay không tìm thấy")

    sitting_id = owner_result.data[0].get("sitting_id")
    if sitting_id is not None and str(sitting_id).strip():
        if mock_exam_service.is_sitting_sealed_fail_closed(
            sitting_id,
            db=supabase_admin,
        ):
            raise HTTPException(status_code=409, detail="Kết quả thi thử chưa công bố.")

    if owner_result.data[0].get("status") != "delivered":
        raise HTTPException(
            status_code=403,
            detail="Bài chưa được giáo viên duyệt — chưa thể tải xuống.",
        )

    # R2b — downloading the graded .docx counts as "seen" → clear the "Mới"
    # badge (this is the dashboard's per-card download path that bypasses
    # detail-open). Idempotent (.is_ guard) + best-effort.
    try:
        supabase_admin.table("writing_essays").update(
            {"student_first_viewed_at": datetime.now(timezone.utc).isoformat()}
        ).eq("id", essay_id).is_("student_first_viewed_at", "null").execute()
    except Exception:
        pass

    ctx = essay_service.get_essay_render_context(essay_id)
    return render_essay_to_docx(
        feedback=ctx["feedback"],
        essay_text=ctx["essay_text"],
        prompt_text=ctx["prompt_text"],
        task_type=ctx["task_type"],
        student_name=ctx["student_name"],
        student_code=ctx["student_code"],
        # U2 — honor the "Ẩn điểm" flag in the Word file too (was the leak:
        # the student could download and still see every score).
        hide_scores=bool(owner_result.data[0].get("hide_subbands")),
        audience="student",
        instructor_note=ctx.get("instructor_note"),
    )


@router.get("/my-essays/{essay_id}/export.docx")
async def export_my_essay_docx(
    essay_id: str,
    student: dict = Depends(get_current_student),
):
    """Stream a .docx export of a delivered essay's feedback.

    Same student_id ownership filter as get_my_essay — a request for
    another student's essay 404s without revealing whether it exists.
    Only delivered essays are exportable: an admin still iterating on
    a 'graded' / 'reviewed' essay shouldn't have its in-progress AI
    output leaking to the student via this download path.
    """
    import io
    from fastapi.responses import StreamingResponse

    if await _content_window_closed(student):
        raise HTTPException(status_code=410, detail=_CONTENT_EXPIRED)

    docx_bytes, filename = await _run_cpu_heavy(
        _export_my_essay_docx_sync, essay_id, student["id"],
    )
    return StreamingResponse(
        io.BytesIO(docx_bytes),
        media_type=(
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        ),
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ── Phase 2.3b: assignments + draft + submit ─────────────────────────


# Active states where the student is allowed to write/edit a draft and
# eventually submit. Anything past `in_progress` is locked: the row has
# already been handed to the grader and any further "edit" would
# silently lose the submitted essay.
_ACTIVE_ASSIGNMENT_STATES = {"pending", "in_progress"}

# Phase 2.6: when a student's flagged-essay counter crosses this
# threshold we auto-flip `students.is_under_review` so the admin
# review queue picks them up. Three is "more than one bad-faith
# attempt and one accidental misclick"; lower would page admins on
# noise, higher would let real abuse compound for too long.
_AUTO_REVIEW_FLAG_THRESHOLD = 3


def _compute_timer_state(assignment: dict) -> dict:
    """Compute the IELTS-mode timer state for one assignment row.

    Server time is the truth — the frontend only ticks locally for
    a smooth countdown UX. This function is the source the
    `/timer` endpoint, the detail endpoint, and the
    expiry-rejection branch in `upsert_my_draft` all read from.

    Returns the same shape regardless of `is_timed` so the frontend
    never has to branch on missing keys:
      • is_timed              — pass-through from the row
      • time_limit_minutes    — pass-through (None when not timed)
      • started_at            — pass-through (None until first save)
      • expires_at            — started_at + time_limit_minutes
      • time_remaining_seconds — int; negative once past expiry
      • is_expired            — True when remaining <= 0

    Three terminal states for `is_timed=true`:
      1. Not started: started_at is None → expires_at + remaining
         are both None, is_expired=False.  The clock hasn't begun.
      2. Active: clock running, remaining > 0.
      3. Expired: started_at + time_limit_minutes <= now.
    """
    is_timed = bool(assignment.get("is_timed"))
    time_limit_minutes = assignment.get("time_limit_minutes")
    started_at_str = assignment.get("started_at")

    state = {
        "is_timed":               is_timed,
        "time_limit_minutes":     time_limit_minutes,
        "started_at":             started_at_str,
        "expires_at":             None,
        "time_remaining_seconds": None,
        "is_expired":             False,
    }

    # Anything missing → can't compute expiry. The frontend treats
    # these as "no countdown" which is exactly the not-yet-started
    # state we want.
    if not is_timed or not started_at_str or not time_limit_minutes:
        return state

    # Supabase returns timestamps with `+00:00`; older rows or any
    # raw-API insert can come back with a trailing `Z`. Normalise
    # both shapes so `fromisoformat` accepts either.
    started_at = datetime.fromisoformat(started_at_str.replace("Z", "+00:00"))
    expires_at = started_at + timedelta(minutes=time_limit_minutes)
    now = datetime.now(timezone.utc)
    remaining = (expires_at - now).total_seconds()

    state["expires_at"]             = expires_at.isoformat()
    state["time_remaining_seconds"] = int(remaining)
    state["is_expired"]             = remaining <= 0
    return state


class DraftUpsert(BaseModel):
    """Body for PATCH .../draft. Empty-string is a valid payload —
    the dashboard fires `draft_text=""` once when the textarea opens
    fresh, which seeds a row so subsequent debounced saves are pure
    UPDATEs (no first-keystroke INSERT delay).

    `base_updated_at` (WRITING-DRAFT-SERIAL-1): the `updated_at` of the draft
    this text replaces, null when there was none. When sent, the save applies
    only to that exact revision; otherwise 409 `draft_changed`. A request the
    client gave up on therefore cannot land over a later save. Clients that
    leave it out keep the unconditional write."""
    draft_text: str = Field(default="", max_length=15000)
    base_updated_at: Optional[datetime] = None


class WritingAssignmentRendererAffinityRequest(BaseModel):
    renderer_affinity: Literal["legacy", "next"]


class WritingAssignmentRendererAffinityResponse(BaseModel):
    assignment_id: UUID
    renderer_affinity: Literal["legacy", "next"]


class SubmitEssay(BaseModel):
    """Body for POST .../submit. `essay_text` is optional — when
    omitted, the endpoint pulls the student's last saved draft from
    `writing_drafts`. Cap matches admin-side `writing_essays.essay_text`
    (10000) so a student who pastes a giant document gets a clean 422
    instead of an opaque DB error downstream."""
    essay_text: Optional[str] = Field(default=None, max_length=10000)
    request_id: Optional[UUID] = None


def _submit_text_sha256(essay_text: str) -> str:
    """Stable digest for the exact normalized text promoted to an essay."""
    return hashlib.sha256(essay_text.encode("utf-8")).hexdigest()


def _submission_receipt(assignment: dict, *, replayed: bool) -> dict:
    """Read the canonical assignment → essay → first-job receipt.

    The assignment has already been ownership-filtered by student_id.  This
    helper never trusts a client-supplied essay id and never schedules a job:
    readback must be side-effect free so a lost POST response cannot duplicate
    grading work.
    """
    essay_id = assignment.get("essay_id")
    if not essay_id:
        raise HTTPException(
            503,
            "Bài nộp đang được đối chiếu. Vui lòng thử lại sau ít phút.",
        )

    try:
        essay_result = (
            supabase_admin.table("writing_essays")
            .select("id, status, is_flagged, flag_reasons, error_message")
            .eq("id", str(essay_id))
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.warning(
            "[writing-student] submission receipt essay lookup failed "
            "assignment=%s essay=%s: %s",
            assignment.get("id"), essay_id, exc,
        )
        raise HTTPException(503, "Chưa đối chiếu được bài nộp. Vui lòng thử lại.")
    if not essay_result.data:
        raise HTTPException(503, "Bài nộp đang được đối chiếu. Vui lòng thử lại.")

    essay = essay_result.data[0]
    job_id = None
    try:
        job_result = (
            supabase_admin.table("writing_jobs")
            .select("id")
            .eq("essay_id", str(essay_id))
            .order("created_at")
            .limit(1)
            .execute()
        )
        if job_result.data:
            job_id = job_result.data[0].get("id")
    except Exception as exc:
        # A missing job is already a supported terminal of the submit SAGA:
        # admin can requeue it. Receipt truth is the assignment→essay link.
        logger.warning(
            "[writing-student] submission receipt job lookup failed essay=%s: %s",
            essay_id, exc,
        )

    is_flagged = bool(essay.get("is_flagged"))
    explanation = str(essay.get("error_message") or "").strip()
    message = (
        (
            f"Bài đã nộp nhưng không được chấm do {explanation}. "
            "Bạn vui lòng kiểm tra lại bài viết."
        )
        if is_flagged and explanation else
        "Bài đã nộp nhưng không được chấm. Bạn vui lòng liên hệ giáo viên."
        if is_flagged else
        "Bài viết đã được nộp. Bạn sẽ nhận kết quả sớm."
    )
    return {
        "essay_id": str(essay_id),
        "job_id": job_id,
        "assignment_id": str(assignment["id"]),
        "status": assignment.get("status") or essay.get("status"),
        "is_flagged": is_flagged,
        "flag_reasons": essay.get("flag_reasons") or [],
        "message": message,
        "replayed": replayed,
    }


def _replay_committed_submission(
    assignment: dict,
    *,
    request_id: Optional[UUID],
    explicit_essay_text: Optional[str],
) -> Optional[dict]:
    """Return canonical receipt for the same committed request.

    Active assignments return ``None`` and continue through the submit SAGA.
    A terminal assignment is never speculatively written again: it either
    matches the stored request+payload and replays, or returns a truthful 409.
    """
    if assignment.get("status") in _ACTIVE_ASSIGNMENT_STATES:
        return None

    stored_request = assignment.get("student_submit_request_id")
    if request_id is None or not stored_request or str(request_id) != str(stored_request):
        raise HTTPException(
            409,
            f"Không thể nộp — trạng thái bài là '{assignment.get('status', 'unknown')}' "
            "(bài có thể đã được nộp ở tab khác).",
        )

    if explicit_essay_text is not None:
        normalized = explicit_essay_text.strip()
        if _submit_text_sha256(normalized) != assignment.get("student_submit_text_sha256"):
            raise HTTPException(
                409,
                "Mã yêu cầu nộp bài đã được dùng với nội dung khác.",
            )
    return _submission_receipt(assignment, replayed=True)


_WRITING_CREDIT_MESSAGES = {
    "credits_unavailable": "Chưa kiểm tra được lượt chấm. Bài viết của bạn vẫn được giữ, vui lòng thử nộp lại sau ít phút.",
    "insufficient_credits": "Bạn đã dùng hết lượt chấm AI. Bài viết của bạn vẫn được giữ.",
    "no_entitlement": "Tài khoản chưa có khoá học dùng được cho phần Writing.",
    "request_key_conflict": "Bài nộp này trùng với một lần nộp khác. Vui lòng tải lại trang.",
    "not_owner": "Không tìm thấy bài nộp.",
    "grading_in_progress": "Bài này đang được chấm. Vui lòng đợi kết quả.",
    "already_graded": "Bài này đã được chấm.",
}


def _writing_credit_http_error(exc: Exception) -> HTTPException:
    """credits.* → HTTP for the Writing submit (plan 5.6). 402 carries
    ``credit_source`` (class → "liên hệ giáo viên", online → "đăng ký lại")
    and ``error_code`` so the 5xx sanitizer keeps it."""
    if isinstance(exc, credits.CreditRefused):
        detail = {"error_code": exc.code, "credit_source": exc.credit_source,
                  "message": _WRITING_CREDIT_MESSAGES.get(exc.code, exc.code)}
        if exc.code == "insufficient_credits":
            detail["balance"] = exc.balance
        return HTTPException(exc.status_code, detail=detail)
    if isinstance(exc, credits.CreditReplay):
        return HTTPException(409, detail={"error_code": exc.code,
                                          "message": _WRITING_CREDIT_MESSAGES.get(exc.code, exc.code)})
    return HTTPException(503, detail={"error_code": "credits_unavailable",
                                      "message": _WRITING_CREDIT_MESSAGES["credits_unavailable"]})


_CREDIT_ERRORS = (credits.CreditUnavailable, credits.CreditRefused, credits.CreditReplay)


def _rollback_orphan_essay(essay_id: str) -> None:
    """Sprint 2.7.1: best-effort cleanup of a writing_essays row whose
    SAGA never reached the assignment-link UPDATE.

    Used by both the clean and the flagged submit paths after a lost race, or
    after canonical readback proves a failed UPDATE round-trip did not commit.
    Failure here is logged loudly but never re-raised — the student sees 409/500,
    and an orphan row is recoverable by admin (a periodic job that
    DELETEs `writing_essays WHERE id NOT IN (SELECT essay_id FROM
    writing_assignments WHERE essay_id IS NOT NULL)` is the safety
    net).  Throwing here would mask the real error from the user.
    """
    try:
        (
            supabase_admin.table("writing_essays")
            .delete()
            .eq("id", essay_id)
            .execute()
        )
    except Exception as exc:
        logger.error(
            "[writing-student] orphan essay rollback failed essay=%s: %s",
            essay_id, exc,
        )


def _recover_claim_after_transport_error(
    *,
    assignment_id: UUID,
    student_id: str,
    essay_id: str,
) -> bool:
    """Resolve whether a failed claim round-trip actually committed.

    A PostgREST/Supabase exception does not prove the UPDATE rolled back: the
    database may have committed and only the response may have been lost.  It
    is therefore unsafe to delete the speculative essay until canonical
    readback proves the assignment does not point to it.

    Returns ``True`` for the exact assignment→essay link this request attempted.
    Status is intentionally not pinned: grading/admin delivery may advance it
    before this readback. A readable different/unlinked row returns ``False``
    and makes orphan cleanup safe. An unreadable row raises 503 and deliberately
    preserves the essay for later reconciliation/admin repair.
    """
    try:
        fresh = (
            supabase_admin.table("writing_assignments")
            .select("id, status, essay_id")
            .eq("id", str(assignment_id))
            .eq("student_id", student_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.error(
            "[writing-student] claim readback failed; preserving essay "
            "assignment=%s essay=%s: %s",
            assignment_id, essay_id, exc,
        )
        raise HTTPException(
            503,
            "Bài nộp đang được đối chiếu. Vui lòng tải lại sau ít phút.",
        )

    if not fresh.data:
        return False
    row = fresh.data[0]
    return str(row.get("essay_id") or "") == str(essay_id)


def _persist_flagged_submission(
    *,
    assignment_id: UUID,
    assignment: dict,
    student_id: str,
    user_id: str,
    prompt_text: str,
    task_type: str,
    essay_text: str,
    flags: list[str],
    paste_events: Optional[list] = None,
    suspicious_paste: bool = False,
    request_id: Optional[UUID] = None,
    submit_text_sha256: Optional[str] = None,
) -> dict:
    """Phase 2.6 + Sprint 2.7.1: write the row tree for a flagged
    submission, in SAGA order.

    Skips `essay_service.schedule_grading_job` entirely — that path
    queues a grading job, which we explicitly do NOT want for
    flagged essays.  Instead we insert a `writing_essays` row in the
    terminal `delivered` state via `create_essay_row_only`, then
    atomically claim+link the assignment in a single UPDATE.  A lost
    race rolls the orphan essay back so the moderation queue isn't
    polluted by a row that points at nothing.

    NO `writing_feedback` row is written. That table's
    `overall_band_score` is NOT NULL with `CHECK >= 0`, and stamping
    a stub score (0.0 or otherwise) would skew every "average band"
    / "graded essay count" admin query.  Frontend reads
    `essay.is_flagged + essay.flag_reasons` directly off the
    writing_essays row to render the explanation.

    Side effects (best-effort after the claim succeeds — never
    re-raised, the essay row + assignment link are the
    audit-critical writes):
      • students.flag_count++ + last_flagged_at stamped
      • students.is_under_review flipped TRUE on the threshold cross
      • writing_drafts row deleted (the form is locked now)

    Returns the response shape the frontend's submitEssay branch
    keys off — `is_flagged=True` + Vietnamese `message` so the
    student sees a friendly alert instead of a generic "submitted".
    """
    now_iso = datetime.now(timezone.utc).isoformat()
    explanation_vi = format_flag_explanation_vi(flags)

    # Phase 2.3c-3: a flagged submission still preserves the timer
    # audit. If the timer was already expired when the student tried
    # to submit garbage, `auto_submitted=true` records that on the
    # assignment row — admin reviewing a flagged essay can tell at
    # a glance whether the student ran out of time or just typed
    # nonsense from the start.
    timer = _compute_timer_state(assignment)
    auto_submitted_flag = bool(timer["is_expired"])

    # SAGA 1 — create the flagged essay row (terminal state, no job).
    try:
        row_info = essay_service.create_essay_row_only(
            data={
                "student_id":       student_id,
                "task_type":        task_type,
                "prompt_text":      prompt_text,
                "essay_text":       essay_text or "",
                "analysis_level":   int((assignment or {}).get("analysis_level") or 3),
                "form_of_address":  "em",
                "selected_model":   "gemini-2.5-pro",
                "status":           "delivered",
                "is_flagged":       True,
                "flag_reasons":     flags,
                "flagged_at":       now_iso,
                "delivered_at":     now_iso,
                # Capture the Vietnamese explanation in error_message
                # so the admin moderation queue can render it without
                # re-running the formatter.
                "error_message":    explanation_vi,
                # Sprint 2.6.1: paste forensic trail.  Carried into
                # the row even though it never reached the grader.
                "paste_events":     paste_events or [],
                "suspicious_paste": bool(suspicious_paste),
            },
            admin_id=user_id,  # see "Audit-field caveat" — column
                               # naming is misleading; we stamp the
                               # student's user_id here.
        )
    except HTTPException:
        # Surface the row-insert failure unchanged. No claim has
        # happened yet — nothing to roll back.
        raise
    essay_id = row_info["essay_id"]

    # SAGA 2 — atomic claim + link in a single UPDATE.  `delivered`
    # skips the usual `submitted` intermediate state on purpose:
    # the row never enters the grading queue, so the admin
    # dashboard's "submitted = needs grading" filter shouldn't
    # surface it.
    claim_recovered = False
    try:
        claim_payload = {
            "essay_id":       essay_id,
            "status":         "delivered",
            "submitted_at":   now_iso,
            "delivered_at":   now_iso,
            "auto_submitted": auto_submitted_flag,
        }
        if request_id is not None:
            claim_payload.update({
                "student_submit_request_id": str(request_id),
                "student_submit_text_sha256": submit_text_sha256,
            })
        claim_observed_at = datetime.now(timezone.utc).isoformat()
        claim_resp = (
            supabase_admin.table("writing_assignments")
            .update(claim_payload)
            .eq("id", str(assignment_id))
            .eq("student_id", student_id)
            .in_("status", list(_ACTIVE_ASSIGNMENT_STATES))
            .gt("renderer_affinity_expires_at", claim_observed_at)
            .execute()
        )
    except Exception as exc:
        logger.error(
            "[writing-student] flagged claim+link failed "
            "essay=%s assignment=%s: %s",
            essay_id, assignment_id, exc,
        )
        if not _recover_claim_after_transport_error(
            assignment_id=assignment_id,
            student_id=student_id,
            essay_id=essay_id,
        ):
            _rollback_orphan_essay(essay_id)
            raise HTTPException(500, "Không nộp được bài. Vui lòng thử lại.")
        logger.warning(
            "[writing-student] recovered committed flagged claim after "
            "transport error assignment=%s essay=%s",
            assignment_id, essay_id,
        )
        claim_recovered = True

    if not claim_recovered and not claim_resp.data:
        # Lost the race — another tab already moved the row past an
        # active state.  Roll the orphan flagged essay back so the
        # moderation queue doesn't surface a row that no longer
        # corresponds to a live assignment.
        logger.warning(
            "[writing-student] flagged submit lost race, rolling back "
            "essay=%s assignment=%s",
            essay_id, assignment_id,
        )
        _rollback_orphan_essay(essay_id)
        try:
            fresh = (
                supabase_admin.table("writing_assignments")
                .select(
                    "id, status, essay_id, student_submit_request_id, "
                    "student_submit_text_sha256, renderer_affinity, "
                    "renderer_affinity_claimed_at, renderer_affinity_expires_at"
                )
                .eq("id", str(assignment_id))
                .eq("student_id", student_id)
                .limit(1)
                .execute()
            )
            if fresh.data:
                replay = _replay_committed_submission(
                    fresh.data[0],
                    request_id=request_id,
                    explicit_essay_text=essay_text,
                )
                if replay is not None:
                    return replay
                if fresh.data[0].get("status") in _ACTIVE_ASSIGNMENT_STATES:
                    _require_writing_renderer_lease(fresh.data[0])
            cur = fresh.data[0]["status"] if fresh.data else "unknown"
        except HTTPException:
            raise
        except Exception:
            cur = "unknown"
        raise HTTPException(
            409,
            f"Không thể nộp — trạng thái bài là '{cur}' "
            f"(có thể đã được nộp ở tab khác).",
        )

    logger.warning(
        "[writing-student] flagged submission: assignment=%s student=%s "
        "essay=%s flags=%s",
        assignment_id, student_id, essay_id, flags,
    )

    # Student rollup: increment counter + maybe flip is_under_review.
    # Read-modify-write because Supabase's Python client doesn't
    # expose `flag_count = flag_count + 1` directly. The race is
    # negligible — students can't submit two assignments in the
    # same millisecond.
    try:
        sr = (
            supabase_admin.table("students")
            .select("flag_count, is_under_review")
            .eq("id", student_id)
            .limit(1)
            .execute()
        )
        cur_count        = (sr.data[0].get("flag_count") if sr.data else 0) or 0
        cur_under_review = bool(sr.data[0].get("is_under_review")) if sr.data else False
        new_count        = cur_count + 1
        student_update: dict = {
            "flag_count":      new_count,
            "last_flagged_at": now_iso,
        }
        if not cur_under_review and new_count >= _AUTO_REVIEW_FLAG_THRESHOLD:
            student_update["is_under_review"] = True
            logger.warning(
                "[writing-student] student auto-flagged for review: "
                "student=%s flag_count=%d",
                student_id, new_count,
            )

        (
            supabase_admin.table("students")
            .update(student_update)
            .eq("id", student_id)
            .execute()
        )
    except Exception as exc:
        # Rollup failure is purely a metric — the per-essay flag is
        # the load-bearing record.
        logger.warning(
            "[writing-student] student rollup update failed "
            "student=%s: %s",
            student_id, exc,
        )

    # Drafts cleanup — same as the happy-path submit. The form is
    # now locked (assignment.status=delivered) so a stale draft
    # would just confuse the dashboard.
    try:
        (
            supabase_admin.table("writing_drafts")
            .delete()
            .eq("assignment_id", str(assignment_id))
            .execute()
        )
    except Exception as exc:
        logger.warning(
            "[writing-student] flagged draft cleanup failed "
            "assignment=%s: %s",
            assignment_id, exc,
        )

    return {
        "essay_id":       essay_id,
        "assignment_id":  str(assignment_id),
        "status":         "delivered",
        "is_flagged":     True,
        "flag_reasons":   flags,
        "message":        (
            f"Bài đã nộp nhưng không được chấm do {explanation_vi}. "
            f"Bạn vui lòng kiểm tra lại bài viết."
        ),
        "replayed":       False,
    }


_TIER_READ_RETRY_DELAYS = (0.3, 1.0)
_TIER_LOOKUP_UNAVAILABLE_DETAIL = "Chưa nộp được bài. Bài viết vẫn còn, bạn bấm nộp lại."


def _tier_read_with_retry(label: str, read_fn):
    """Run one synchronous tier-routing DB read up to 3 times (0.3s, 1.0s).

    Must only run off the event loop (``_assignment_grading_tier`` is called
    via ``asyncio.to_thread``). Raises HTTP 503 after all attempts fail so the
    submit stops before creating an essay row, holding a credit, or enqueueing
    grading (Mục 1192 · D-1553).
    """
    last_exc: Exception | None = None
    for attempt in range(len(_TIER_READ_RETRY_DELAYS) + 1):
        try:
            return read_fn()
        except Exception as exc:
            last_exc = exc
            if attempt < len(_TIER_READ_RETRY_DELAYS):
                time.sleep(_TIER_READ_RETRY_DELAYS[attempt])
    # A plain string detail on a 5xx is replaced by the generic message in
    # main.py; only a structured one reaches the learner.
    raise safe_error(
        last_exc,
        status_code=503,
        error_code="grading_tier_unavailable",
        message=_TIER_LOOKUP_UNAVAILABLE_DETAIL,
        context=f"[writing-student] {label} failed after {len(_TIER_READ_RETRY_DELAYS) + 1} attempts",
    ) from last_exc


def _assignment_grading_tier(assignment: dict) -> str:
    """Fix-1 (D-A) — decide the grading tier for a student submission from
    WHO created the assignment.

    An assignment created BY an instructor must grade at the 'instructor'
    tier so `_bg_grade_essay` fires `create_review` and the essay lands in
    that instructor's review queue (the grade-loop the queue page depends on).
    Without this the essay grades 'standard', no review row is created, and
    the instructor queue stays empty — the dead-end this fix closes.

    Decision is assignment-ownership only:
      • assigned_by is an instructor  → 'instructor'
      • assigned_by is an ADMIN teaching from /instructor (W-05) → 'instructor'
        (see `_admin_gave_via_instructor_workflow`)
      • admin writing tools / mass-code / NULL → 'standard'  (admin path
        untouched — a non-null assigned_by is NOT enough since admins also
        fan-out assignments, so we must check the role and the origin).
    Self-practice has no assignment and never reaches here.

    Mục 1192 (D-1553): a failed role/ownership/receipt lookup is retried up to
    3 times (0.3s, 1.0s off-loop) and raises HTTP 503 if still failing, so the
    submission never silently downgrades to 'standard' before the essay row,
    credit hold, or grading job is created. A successful empty `users` lookup
    still returns 'standard'.
    """
    assigned_by = assignment.get("assigned_by")
    if not assigned_by:
        return "standard"
    r = _tier_read_with_retry(
        f"assigned_by role lookup assigned_by={assigned_by}",
        lambda: (
            supabase_admin.table("users")
            .select("role")
            .eq("id", str(assigned_by))
            .limit(1)
            .execute()
        ),
    )
    role = (r.data or [{}])[0].get("role")
    if role == "instructor":
        return "instructor"
    if role == "admin" and _admin_gave_via_instructor_workflow(assignment, str(assigned_by)):
        return "instructor"
    return "standard"


def _admin_gave_via_instructor_workflow(assignment: dict, admin_id: str) -> bool:
    """W-05 — is this admin-assigned give the admin acting as the class teacher?

    Admins may use /instructor; `users.role` alone cannot tell that apart from
    the admin writing tools. True only when BOTH hold:
      1. the give passes the /instructor ownership gate — the student is on the
         admin's roster (students.instructor_id) or the give's cohort is the
         admin's (cohorts.created_by) — i.e. the "Chấm bài" owner scope; and
      2. it was NOT created by the admin writing tools, which always go through
         the idempotent RPC and leave a `writing_assignment_requests` receipt
         carrying the give's group_id (late-joiner copies keep that group_id).
    Mục 1192 (D-1553): each lookup retries up to 3 times (0.3s, 1.0s off-loop);
    a lookup still failing after 3 attempts raises HTTP 503 before any submit
    write instead of silently returning False ('standard')."""
    assignment_id = assignment.get("id")
    owns = False
    student_id = assignment.get("student_id")
    if student_id:
        owns = bool(
            _tier_read_with_retry(
                f"admin instructor-origin students lookup assignment={assignment_id}",
                lambda: (
                    supabase_admin.table("students").select("id")
                    .eq("id", str(student_id)).eq("instructor_id", admin_id)
                    .limit(1).execute()
                ),
            ).data
        )
    cohort_id = assignment.get("cohort_id")
    if not owns and cohort_id:
        owns = bool(
            _tier_read_with_retry(
                f"admin instructor-origin cohorts lookup assignment={assignment_id}",
                lambda: (
                    supabase_admin.table("cohorts").select("id")
                    .eq("id", str(cohort_id)).eq("created_by", admin_id)
                    .limit(1).execute()
                ),
            ).data
        )
    if not owns:
        return False
    group_id = assignment.get("assignment_group_id")
    if group_id:
        receipt = _tier_read_with_retry(
            f"admin instructor-origin receipt lookup assignment={assignment_id}",
            lambda: (
                supabase_admin.table("writing_assignment_requests").select("id")
                .eq("assigned_by", admin_id).eq("receipt->>group_id", str(group_id))
                .limit(1).execute()
            ),
        ).data
        if receipt:
            return False
    return True


# ── Class archive (CLASSARCHIVE-0030 FR-004, Variant A + D3) ─────────────
#
# A give of an ARCHIVED class (``is_active = false AND archived_at IS NOT
# NULL``) takes no new start, draft edit or submission. The one exception (D3)
# is a timed give started before the archive: it may still save, submit and
# auto-submit until submitted, because Writing has no reaper. A legacy inactive
# class (``archived_at IS NULL``) is never gated, and an individual give
# (``cohort_id IS NULL``) has no class to archive. No database guard covers
# learner drafts or submissions, so these checks are the only enforcement. A
# failed class read never opens a gate and never reports "not archived".

_CLASS_STATE_UNAVAILABLE = "Không kiểm tra được trạng thái lớp. Vui lòng thử lại."
_LEFT_CLASS_MESSAGE = "Bạn không còn thuộc lớp đã giao bài này"
_TERMINAL_OR_SUBMITTED_ASSIGNMENT_STATES = frozenset({"submitted", "graded", "delivered"})


def _left_cohort_ids(student_id: str, cohort_ids) -> set[str]:
    """Cohort IDs where ``student_id`` has an explicit inactive membership row.

    Does NOT call ``student_is_active_in_cohort`` (that helper treats missing
    rows as left and swallows read errors). Missing row = still in class; DB
    errors propagate so callers return 500 (mục 912 · D-1184).
    """
    ids = list(dict.fromkeys(str(cid) for cid in cohort_ids if cid))
    if not ids:
        return set()
    left: set[str] = set()
    for offset in range(0, len(ids), 100):
        rows = (
            supabase_admin.table("student_cohort_memberships")
            .select("cohort_id, is_active")
            .eq("student_id", str(student_id))
            .in_("cohort_id", ids[offset:offset + 100])
            .execute()
        ).data or []
        for row in rows:
            if isinstance(row, dict) and row.get("cohort_id") and row.get("is_active") is False:
                left.add(str(row["cohort_id"]))
    return left


def _assignment_has_any_draft(student_id: str, assignment_id: str) -> bool:
    """True if ANY draft row exists (even empty ``word_count=0``) (#912)."""
    try:
        rows = (
            supabase_admin.table("writing_drafts")
            .select("assignment_id")
            .eq("assignment_id", str(assignment_id))
            .eq("student_id", str(student_id))
            .limit(1)
            .execute()
        ).data or []
    except Exception as exc:
        logger.warning(
            "[writing-student] draft existence check failed assignment=%s: %s",
            assignment_id, exc,
        )
        raise HTTPException(500, _CLASS_STATE_UNAVAILABLE) from None
    return bool(rows)


def _require_not_left_class(
    assignment: dict,
    *,
    student_id: Optional[str] = None,
    has_any_draft: Optional[bool] = None,
) -> None:
    """404 when the learner left the class and has neither started nor drafted.

    Allows continuation if ``started_at`` is set OR any draft row exists
    (including empty drafts) so clearing text to rewrite never locks the learner
    out (#912 condition 1).
    """
    cohort_id = assignment.get("cohort_id")
    if not cohort_id:
        return
    if assignment.get("started_at"):
        return
    sid = str(student_id or assignment.get("student_id") or "")
    if not sid:
        raise HTTPException(500, _CLASS_STATE_UNAVAILABLE)
    try:
        is_left = str(cohort_id) in _left_cohort_ids(sid, [cohort_id])
    except Exception as exc:
        logger.warning(
            "[writing-student] left-class check failed assignment=%s: %s",
            assignment.get("id"), exc,
        )
        raise HTTPException(500, _CLASS_STATE_UNAVAILABLE) from None
    if not is_left:
        return
    if has_any_draft is None:
        has_any_draft = _assignment_has_any_draft(sid, str(assignment["id"]))
    if not has_any_draft:
        raise HTTPException(404, _LEFT_CLASS_MESSAGE)


def _class_rows_by_id(cohort_ids) -> dict[str, dict]:
    """Class rows for the given ids in batched reads; a DB error propagates."""
    ids = list(dict.fromkeys(str(value) for value in cohort_ids if value))
    rows: dict[str, dict] = {}
    for offset in range(0, len(ids), 100):
        for row in (
            supabase_admin.table("cohorts").select("*")
            .in_("id", ids[offset:offset + 100]).execute().data
        ) or []:
            if isinstance(row, dict) and row.get("id"):
                rows[str(row["id"])] = row
    return rows


def _class_archive_fields(assignment: dict, cohort_row: Optional[dict]) -> dict:
    archived = class_archive_service.is_cohort_archived(cohort_row)
    return {
        "class_archived": archived,
        "archive_finish_allowed": (
            archived and class_archive_service.archive_finish_allowed(assignment, cohort_row)
        ),
    }


def _class_archive_state(assignment: dict) -> dict:
    """``class_archived`` / ``archive_finish_allowed`` for one give.

    Raises the generic 500 when the class cannot be read.
    """
    cohort_id = assignment.get("cohort_id")
    if not cohort_id:
        return _class_archive_fields(assignment, None)
    try:
        cohort_row = class_archive_service.cohort_archive_row(supabase_admin, cohort_id)
    except Exception as exc:
        logger.warning(
            "[writing-student] class archive lookup failed assignment=%s: %s",
            assignment.get("id"), exc,
        )
        raise HTTPException(500, _CLASS_STATE_UNAVAILABLE) from None
    return _class_archive_fields(assignment, cohort_row)


def _require_class_accepts_work(assignment: dict) -> None:
    """Left-class 404 first, then 409 ``cohort_archived`` except D3 (#912)."""
    _require_not_left_class(assignment)
    state = _class_archive_state(assignment)
    if state["class_archived"] and not state["archive_finish_allowed"]:
        raise class_archive_service.cohort_archived_error(learner=True)


def _require_class_accepts_admission(student_id: str, assignment_id: str) -> None:
    """The same gate in front of the admission RPCs, which read the row themselves.

    A missing row is left to the RPC, which owns the symmetric not-found answer.
    """
    try:
        rows = (
            supabase_admin.table("writing_assignments")
            .select("id, status, cohort_id, is_timed, started_at, submitted_at")
            .eq("id", assignment_id).eq("student_id", student_id)
            .limit(1).execute().data
        ) or []
    except Exception as exc:
        logger.warning(
            "[writing-student] admission class lookup failed assignment=%s: %s",
            assignment_id, exc,
        )
        raise HTTPException(500, _CLASS_STATE_UNAVAILABLE,
                            headers={"Cache-Control": "private, no-store"}) from None
    if not rows:
        return
    try:
        _require_class_accepts_work({**rows[0], "student_id": student_id})
    except HTTPException as exc:
        exc.headers = {"Cache-Control": "private, no-store"}
        raise


def _resolve_active_assignment(student_id: str, assignment_id: str) -> dict:
    """Fetch one assignment owned by `student_id`. 404s on any miss
    (wrong owner OR nonexistent) — same symmetry rule as the essay
    detail endpoint above (no information leak about other students).
    Joins the prompt because every Phase 2.3b path needs it."""
    r = (
        supabase_admin.table("writing_assignments")
        .select(
            "id, status, deadline, instructions, "
            "created_at, submitted_at, delivered_at, "
            "essay_id, prompt_id, assigned_by, cohort_id, "
            "assignment_group_id, name, allow_soft_check, analysis_level, grading_tier, "
            "is_timed, time_limit_minutes, started_at, auto_submitted, renderer_affinity, "
            "renderer_affinity_claimed_at, renderer_affinity_expires_at, "
            "student_submit_request_id, student_submit_text_sha256, "
            "writing_prompts(id, title, prompt_text, task_type, difficulty, prompt_image_url, "
            "prompt_image_analysis, prompt_image_analysis_reviewed)"
        )
        .eq("id", assignment_id)
        .eq("student_id", student_id)
        .limit(1)
        .execute()
    )
    if not r.data:
        raise HTTPException(404, "Không tìm thấy bài được giao.")
    return _effective_writing_renderer(r.data[0])


def _list_my_assignments_sync(
    student_id: str, status_filter: Optional[str],
) -> tuple[list[dict], bool]:
    """Return (annotated assignments, whether the drafts read failed)."""
    q = (
        supabase_admin.table("writing_assignments")
        .select(
            "id, status, deadline, instructions, "
            "created_at, submitted_at, delivered_at, essay_id, cohort_id, "
            "assignment_group_id, name, allow_soft_check, "
            "is_timed, time_limit_minutes, started_at, auto_submitted, renderer_affinity, "
            "renderer_affinity_claimed_at, renderer_affinity_expires_at, "
            "writing_prompts(id, title, prompt_text, task_type, difficulty, prompt_image_url)"
        )
        .eq("student_id", student_id)
        .order("created_at", desc=True)
    )
    if status_filter:
        q = q.eq("status", status_filter)
    try:
        result = q.execute()
    except Exception as exc:
        logger.warning(
            "[writing-student] list assignments failed student=%s: %s",
            student_id, exc,
        )
        raise HTTPException(500, "Lỗi khi tải bài giao")

    assignments = result.data or []

    # Batch draft lookup keyed by assignment_id — saves N round-trips.
    drafts_by_assignment: dict[str, dict] = {}
    drafts_unavailable = False
    if assignments:
        try:
            d = (
                supabase_admin.table("writing_drafts")
                .select("assignment_id, word_count, updated_at")
                .eq("student_id", student_id)
                .execute()
            )
            for row in (d.data or []):
                aid = row.get("assignment_id")
                if aid:
                    drafts_by_assignment[aid] = row
        except Exception as exc:
            # Non-fatal unless the learner has an open give from a left class (#912).
            drafts_unavailable = True
            logger.warning(
                "[writing-student] drafts batch failed student=%s: %s",
                student_id, exc,
            )

    # One batched class read for the A-10 fields and one batched membership read
    # for left-class visibility (#912). A failure fails the list loudly.
    cohort_rows: dict[str, dict] = {}
    left_cohorts: set[str] = set()
    cohort_ids = [a.get("cohort_id") for a in assignments if a.get("cohort_id")]
    if cohort_ids:
        try:
            cohort_rows = _class_rows_by_id(cohort_ids)
        except Exception as exc:
            logger.warning(
                "[writing-student] class archive lookup failed student=%s: %s",
                student_id, exc,
            )
            raise HTTPException(500, "Lỗi khi tải bài giao") from None
        try:
            left_cohorts = _left_cohort_ids(student_id, cohort_ids)
        except Exception as exc:
            logger.warning(
                "[writing-student] left-class batch lookup failed student=%s: %s",
                student_id, exc,
            )
            raise HTTPException(500, _CLASS_STATE_UNAVAILABLE) from None

    if drafts_unavailable and left_cohorts:
        needs_draft_check = any(
            str(a.get("cohort_id") or "") in left_cohorts
            and a.get("status") not in _TERMINAL_OR_SUBMITTED_ASSIGNMENT_STATES
            and not (a.get("is_timed") and a.get("started_at"))
            for a in assignments
        )
        if needs_draft_check:
            raise HTTPException(500, "Lỗi khi tải bài giao")

    annotated = []
    for a in assignments:
        a = _effective_writing_renderer(a)
        d = drafts_by_assignment.get(a["id"])
        cohort_key = str(a.get("cohort_id") or "")
        if cohort_key in left_cohorts and a.get("status") not in _TERMINAL_OR_SUBMITTED_ASSIGNMENT_STATES:
            timed_started = bool(a.get("is_timed") and a.get("started_at"))
            has_words = d is not None and int(d.get("word_count") or 0) > 0
            if not (timed_started or has_words):
                continue
        annotated.append({
            **a,
            "has_draft":            None if drafts_unavailable else (d is not None),
            "draft_word_count":     None if drafts_unavailable else (d or {}).get("word_count", 0),
            "draft_updated_at":     None if drafts_unavailable else (d or {}).get("updated_at"),
            "drafts_unavailable": drafts_unavailable,
            **_class_archive_fields(a, cohort_rows.get(cohort_key)),
        })
    attach_signed_image_urls([a.get("writing_prompts") for a in annotated])
    return annotated, drafts_unavailable


@router.get("/my-assignments")
async def list_my_assignments(
    status_filter: Optional[str] = None,
    student: dict = Depends(require_writing_permission),
):
    """List the calling student's writing assignments, newest first.

    Joins each assignment with its library prompt (title /
    prompt_text / task_type / difficulty) so the dashboard can
    render the card without a per-row round-trip. Each row is also
    annotated with `has_draft` / `draft_word_count` /
    `draft_updated_at` from a single batched lookup against
    `writing_drafts`, which the UI uses to surface "📝 Bản nháp: 250
    từ" without N+1 fetches.
    """
    annotated, drafts_unavailable = await asyncio.to_thread(
        _list_my_assignments_sync, student["id"], status_filter,
    )
    return {
        "student": _dashboard_student(student),
        "assignments": annotated,
        "drafts_unavailable": drafts_unavailable,
    }


_ASSIGNMENT_DETAIL_KEYS = (
    "id", "status", "deadline", "instructions",
    "created_at", "submitted_at", "delivered_at",
    "essay_id", "prompt_id", "cohort_id",
    "assignment_group_id", "name", "allow_soft_check",
    "is_timed", "time_limit_minutes", "started_at", "auto_submitted",
    "renderer_affinity", "renderer_affinity_claimed_at",
    "renderer_affinity_expires_at",
)
_ASSIGNMENT_DETAIL_PROMPT_KEYS = (
    "id", "title", "prompt_text", "task_type", "difficulty", "prompt_image_url",
)


def _public_assignment_detail(assignment: dict, archive_state: dict) -> dict:
    """Return the detail payload using the same field list as the list route."""
    raw_prompt = assignment.get("writing_prompts")
    public_prompt = (
        {k: raw_prompt[k] for k in _ASSIGNMENT_DETAIL_PROMPT_KEYS if k in raw_prompt}
        if isinstance(raw_prompt, dict)
        else None
    )
    out = {k: assignment[k] for k in _ASSIGNMENT_DETAIL_KEYS if k in assignment}
    out["writing_prompts"] = public_prompt
    out.update(archive_state)
    return out


def _get_my_assignment_sync(student_id: str, assignment_id: str) -> dict:
    assignment = _resolve_active_assignment(student_id, assignment_id)

    try:
        d = (
            supabase_admin.table("writing_drafts")
            .select("draft_text, word_count, updated_at")
            .eq("assignment_id", assignment_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.warning(
            "[writing-student] draft lookup failed assignment=%s: %s",
            assignment_id, exc,
        )
        # Never "no draft": the editor would open empty and its first autosave
        # would replace the stored text (saveDraftRevision retries over it).
        raise HTTPException(503, "Chưa đọc được bản nháp của bạn. Vui lòng thử lại.") from None

    if assignment.get("status") not in _TERMINAL_OR_SUBMITTED_ASSIGNMENT_STATES:
        _require_not_left_class(
            assignment,
            student_id=student_id,
            has_any_draft=bool(d.data),
        )
    archive_state = _class_archive_state(assignment)
    timer = _compute_timer_state(assignment)
    public_assignment = _public_assignment_detail(assignment, archive_state)
    attach_signed_image_urls([public_assignment.get("writing_prompts")])
    return {
        "assignment": public_assignment,
        "draft":      (d.data[0] if d.data else None),
        "timer":      timer,
    }


@router.get("/my-assignments/{assignment_id}")
async def get_my_assignment(
    assignment_id: UUID,
    student: dict = Depends(require_writing_permission),
):
    """Single-assignment detail with the full prompt embedded plus
    the draft (if any). The dashboard's expandable inline form hits
    this on click to populate the textarea + the prompt preview."""
    return await asyncio.to_thread(_get_my_assignment_sync, student["id"], str(assignment_id))


def _claim_writing_assignment_renderer_affinity_sync(
    student_id: str,
    assignment_id: str,
    renderer_affinity: str,
) -> dict:
    assignment = _resolve_active_assignment(student_id, assignment_id)
    if assignment["status"] not in _ACTIVE_ASSIGNMENT_STATES:
        raise HTTPException(
            409,
            f"Không thể mở trình soạn thảo — trạng thái bài là '{assignment['status']}'.",
        )
    _require_class_accepts_work({**assignment, "student_id": student_id})

    try:
        result = supabase_admin.rpc(
            "fn_claim_writing_assignment_renderer_affinity",
            {
                "p_assignment_id": assignment_id,
                "p_student_id": student_id,
                "p_renderer_affinity": renderer_affinity,
            },
        ).execute()
    except Exception as exc:
        logger.warning(
            "[writing-student] renderer affinity claim failed assignment=%s: %s",
            assignment_id,
            exc,
        )
        raise HTTPException(500, "Không thể xác minh phiên làm bài") from exc

    rows = result.data or []
    if not rows:
        # The ownership pre-read succeeded, so an empty atomic UPDATE means the
        # row became terminal before the claim committed. Never invent affinity.
        raise HTTPException(409, "Bài viết đã đổi trạng thái. Vui lòng tải lại.")
    affinity = rows[0].get("renderer_affinity")
    if affinity not in ("legacy", "next"):
        raise HTTPException(500, "Phiên làm bài không có renderer hợp lệ")
    return {
        "assignment_id": assignment_id,
        "renderer_affinity": affinity,
    }


@router.post(
    "/my-assignments/{assignment_id}/renderer-affinity",
    response_model=WritingAssignmentRendererAffinityResponse,
)
async def claim_writing_assignment_renderer_affinity(
    assignment_id: UUID,
    body: WritingAssignmentRendererAffinityRequest,
    student: dict = Depends(require_writing_permission),
):
    """Atomically pin an active Writing workspace to Legacy or Next.

    The ownership-filtered pre-read preserves the endpoint's symmetric 404
    contract. The RPC repeats ownership + active-status checks at the mutation
    boundary so a concurrent submit cannot claim or reopen a terminal row.
    """
    return await asyncio.to_thread(
        _claim_writing_assignment_renderer_affinity_sync,
        student["id"],
        str(assignment_id),
        body.renderer_affinity,
    )


def _write_draft_revision(payload: dict, base: Optional[datetime]) -> dict:
    """Write one draft only over the revision `base` (None: only when no draft
    exists). Each branch is a single statement, so two saves of the same
    revision cannot both apply. 409 `draft_changed` carries the current
    `updated_at`, null when the draft is gone (e.g. the essay was submitted)."""
    assignment_id = payload["assignment_id"]
    drafts = supabase_admin.table("writing_drafts")
    if base is None:
        written = drafts.upsert(
            payload, on_conflict="assignment_id", ignore_duplicates=True,
        ).execute()
    else:
        written = (
            drafts.update({"draft_text": payload["draft_text"]})
            .eq("assignment_id", assignment_id)
            .eq("student_id", payload["student_id"])
            .eq("updated_at", base.isoformat())
            .execute()
        )
    if written.data:
        row = written.data[0]
        if base is None:
            _discard_draft_of_closed_assignment(row, payload["student_id"])
        return row

    current = (
        supabase_admin.table("writing_drafts")
        .select("updated_at")
        .eq("assignment_id", assignment_id)
        .limit(1)
        .execute()
    )
    raise HTTPException(409, {
        "code": "draft_changed",
        "message": "Bản nháp vừa được lưu ở nơi khác.",
        "updated_at": current.data[0]["updated_at"] if current.data else None,
    })


def _discard_draft_of_closed_assignment(row: dict, student_id: str) -> None:
    """A submit closes the assignment first and deletes its draft last. A first
    save that lands after that delete would leave a draft on a submitted essay,
    so the status is read again once the row exists."""
    assignment_id = row["assignment_id"]
    fresh = _resolve_active_assignment(student_id, assignment_id)
    if fresh["status"] in _ACTIVE_ASSIGNMENT_STATES:
        return
    (
        supabase_admin.table("writing_drafts")
        .delete()
        .eq("assignment_id", assignment_id)
        .eq("updated_at", row["updated_at"])
        .execute()
    )
    raise HTTPException(409, "Bài viết đã đổi trạng thái. Vui lòng tải lại.")


def _save_draft_and_transition_sync(
    assignment: dict,
    assignment_id: str,
    student_id: str,
    draft_text: str,
    *,
    use_revision: bool = False,
    base_updated_at: Optional[datetime] = None,
) -> dict:
    """Single worker call from lease check through pending->in_progress CAS."""
    _require_writing_renderer_lease(assignment)

    payload = {
        "assignment_id": assignment_id,
        "student_id":    student_id,
        "draft_text":    draft_text,
    }
    try:
        if use_revision:
            # The revision check stays inside the same single write statement off-loop.
            saved = _write_draft_revision(payload, base_updated_at)
        else:
            r = (
                supabase_admin.table("writing_drafts")
                .upsert(payload, on_conflict="assignment_id")
                .execute()
            )
            saved = r.data[0] if r.data else None
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning(
            "[writing-student] draft upsert failed assignment=%s: %s",
            assignment_id, exc,
        )
        raise HTTPException(500, "Không lưu được bản nháp")

    if not saved:
        raise HTTPException(500, "Không lưu được bản nháp")

    _refresh_writing_renderer_lease(assignment_id, student_id)

    if assignment["status"] == "pending":
        # Compare-and-set on `pending`: the status read above is stale after
        # the awaited class gate, and a submit that committed meanwhile must
        # never be flipped back to `in_progress`.
        transitioned = None
        try:
            transitioned = (
                supabase_admin.table("writing_assignments")
                .update({"status": "in_progress"})
                .eq("id", assignment_id)
                .eq("status", "pending")
                .execute()
            )
        except Exception as exc:
            # Non-fatal — the draft is saved; status will move on
            # the next save attempt.
            logger.warning(
                "[writing-student] auto-transition pending→in_progress "
                "failed assignment=%s: %s",
                assignment_id, exc,
            )
        if transitioned is not None and not transitioned.data:
            fresh = _resolve_active_assignment(student_id, assignment_id)
            if fresh["status"] not in _ACTIVE_ASSIGNMENT_STATES:
                raise HTTPException(409, "Bài viết đã đổi trạng thái. Vui lòng tải lại.")

    return saved


@router.patch("/my-assignments/{assignment_id}/draft")
@observe_operation("writing_assignment", "save", correlate_by=("assignment_id", "body"))
async def upsert_my_draft(
    assignment_id: UUID,
    body: DraftUpsert,
    student: dict = Depends(require_writing_permission),
):
    """Upsert the student's draft for one assignment.

    PATCH is the right verb here because `api.js` doesn't expose PUT
    and the operation is idempotent — sending the same body twice in
    a row yields the same row state.

    Side effect: if the assignment is still in `pending`, this call
    auto-transitions it to `in_progress`. That single state move is
    intentional even when `draft_text` is empty (the textarea
    opening seeds an empty save) — once a student has touched the
    card, the assignment shouldn't read as "Chờ làm" anymore.
    """
    student_id = student["id"]
    assignment = await asyncio.to_thread(_resolve_active_assignment, student_id, str(assignment_id))
    bind_owned_attempt(assignment)

    if assignment["status"] not in _ACTIVE_ASSIGNMENT_STATES:
        raise HTTPException(
            409,
            f"Không thể chỉnh draft — trạng thái bài là '{assignment['status']}'.",
        )
    # Before the expiry 410: a D3 give still reaches the auto-submit, any other
    # give of an archived class is refused as closed.
    await asyncio.to_thread(_require_class_accepts_work, {**assignment, "student_id": student_id})
    # Sprint 2.6.1 — IELTS-mode timer expiry check.
    # The auto-stamp branch that used to live here was REMOVED:
    # `started_at` is now stamped explicitly by POST /start when the
    # student opens the submit modal, so a draft save can never be
    # the first thing that starts the clock.  This rules out the
    # "banner reads '—' until first save" canary 2026-05-06 and
    # makes the timer behaviour match what the student sees the
    # moment they click "Làm bài".
    #
    # We still re-check expiry here because a long-typing student
    # can cross the deadline mid-keystroke; rejecting the save with
    # 410 Gone is what tells the frontend to force-submit.
    timer = _compute_timer_state(assignment)
    if timer["is_expired"]:
        raise HTTPException(
            410,
            "Hết giờ làm bài. Hệ thống đang nộp bài tự động.",
        )
    return await asyncio.to_thread(
        _save_draft_and_transition_sync,
        assignment,
        str(assignment_id),
        student_id,
        body.draft_text,
        use_revision="base_updated_at" in body.model_fields_set,
        base_updated_at=body.base_updated_at,
    )


def _check_submit_writing_permission_sync(user_id: str, student_id: str) -> None:
    perms = get_user_access_code_permissions(user_id)
    if (not has_writing_permission(perms)
            and not student_has_writing_assignment(student_id)):
        from services.expired_code_notice import expired_scope_403_detail
        raise HTTPException(
            status_code=403,
            detail=expired_scope_403_detail(
                user_id,
                ("writing",),
                (
                    "Quyền Writing chưa được kích hoạt cho tài khoản này. "
                    "Liên hệ admin để được hỗ trợ."
                ),
                live_permissions=perms,
            ),
        )


def _read_draft_fallback_sync(assignment_id: str) -> tuple[str, list]:
    saved_draft_text = ""
    paste_events: list = []
    try:
        d = (
            supabase_admin.table("writing_drafts")
            .select("draft_text, paste_events")
            .eq("assignment_id", assignment_id)
            .limit(1)
            .execute()
        )
        if d.data:
            saved_draft_text = (d.data[0].get("draft_text") or "").strip()
            paste_events = d.data[0].get("paste_events") or []
    except Exception as exc:
        logger.warning(
            "[writing-student] draft fallback fetch failed "
            "assignment=%s: %s",
            assignment_id, exc,
        )
    return saved_draft_text, paste_events


def _claim_assignment_for_submit_sync(
    *,
    assignment_id: str,
    student_id: str,
    claim_payload: dict,
):
    claim_observed_at = datetime.now(timezone.utc).isoformat()
    return (
        supabase_admin.table("writing_assignments")
        .update(claim_payload)
        .eq("id", assignment_id)
        .eq("student_id", student_id)
        .in_("status", list(_ACTIVE_ASSIGNMENT_STATES))
        .gt("renderer_affinity_expires_at", claim_observed_at)
        .execute()
    )


def _handle_lost_submit_race_sync(
    *,
    assignment_id: str,
    student_id: str,
    request_id,
    essay_text: str,
) -> dict:
    fresh = (
        supabase_admin.table("writing_assignments")
        .select(
            "id, status, essay_id, student_submit_request_id, "
            "student_submit_text_sha256, renderer_affinity, "
            "renderer_affinity_claimed_at, renderer_affinity_expires_at"
        )
        .eq("id", assignment_id)
        .eq("student_id", student_id)
        .limit(1)
        .execute()
    )
    if fresh.data:
        replay = _replay_committed_submission(
            fresh.data[0],
            request_id=request_id,
            explicit_essay_text=essay_text,
        )
        if replay is not None:
            return replay
        if fresh.data[0].get("status") in _ACTIVE_ASSIGNMENT_STATES:
            _require_writing_renderer_lease(fresh.data[0])
    cur = fresh.data[0]["status"] if fresh.data else "unknown"
    raise HTTPException(
        409,
        f"Không thể nộp — trạng thái bài là '{cur}' "
        f"(có thể đã được nộp ở tab khác).",
    )


def _claim_schedule_and_cleanup_sync(
    *,
    assignment_id: str,
    student_id: str,
    essay_id: str,
    claim_payload: dict,
    level: int,
    grading_tier: str,
    eta_default,
    credit_hold,
) -> tuple[str, str | None, int | None]:
    """Run SAGA 2 (claim + recovery) and SAGA 3 (schedule + draft cleanup) atomically off-loop."""
    claim_recovered = False
    claim_resp = None
    try:
        claim_resp = _claim_assignment_for_submit_sync(
            assignment_id=assignment_id,
            student_id=student_id,
            claim_payload=claim_payload,
        )
    except Exception as exc:
        logger.error(
            "[writing-student] atomic claim+link failed "
            "essay=%s assignment=%s: %s",
            essay_id, assignment_id, exc,
        )
        recovered = _recover_claim_after_transport_error(
            assignment_id=assignment_id,
            student_id=student_id,
            essay_id=essay_id,
        )
        if not recovered:
            return ("transport_error", None, None)
        logger.warning(
            "[writing-student] recovered committed claim after transport "
            "error assignment=%s essay=%s",
            assignment_id, essay_id,
        )
        claim_recovered = True

    if not claim_recovered and not claim_resp.data:
        logger.warning(
            "[writing-student] submit lost race, rolling back "
            "essay=%s assignment=%s",
            essay_id, assignment_id,
        )
        return ("lost_race", None, None)

    job_id = None
    eta = eta_default
    try:
        job_info = essay_service.schedule_grading_job(
            essay_id=essay_id,
            analysis_level=level,
            selected_model=essay_service.default_grading_model(level),
            grading_tier=grading_tier,
        )
        job_id = job_info["job_id"]
        eta = job_info["eta_seconds"]
    except Exception as exc:
        logger.error(
            "[writing-student] schedule grading job failed "
            "essay=%s: %s — assignment is linked, manual regrade required",
            essay_id, exc,
        )
        if credit_hold is not None:
            logger.warning("[credits] decision=hold_without_job essay=%s reservation=%s",
                           essay_id, credit_hold.reservation_id)

    _delete_draft_best_effort_sync(assignment_id)
    return ("claimed", job_id, eta)


def _delete_draft_best_effort_sync(assignment_id: str) -> None:
    try:
        (
            supabase_admin.table("writing_drafts")
            .delete()
            .eq("assignment_id", assignment_id)
            .execute()
        )
    except Exception as exc:
        logger.warning(
            "[writing-student] draft cleanup failed assignment=%s: %s",
            assignment_id, exc,
        )


def _get_my_assignment_submission_sync(student_id: str, assignment_id: str, request_id: UUID) -> dict:
    assignment = _resolve_active_assignment(student_id, assignment_id)
    if assignment.get("status") in _ACTIVE_ASSIGNMENT_STATES:
        raise HTTPException(404, "Chưa ghi nhận bài nộp cho yêu cầu này.")
    receipt = _replay_committed_submission(
        assignment,
        request_id=request_id,
        explicit_essay_text=None,
    )
    if receipt is None:  # defensive; active state returned above
        raise HTTPException(404, "Chưa ghi nhận bài nộp cho yêu cầu này.")
    return receipt


@router.post("/my-assignments/{assignment_id}/submit")
@observe_operation("writing_assignment", "submit", correlate_by=("assignment_id", "body"))
async def submit_my_assignment(
    assignment_id: UUID,
    body: SubmitEssay,
    background_tasks: BackgroundTasks,
    student: dict = Depends(get_current_student),
):
    """Final submission: writing_essays insert + writing_jobs queue +
    BG grader task, then link essay_id back onto the assignment and
    delete the draft.

    Reuses `essay_service.create_essay_with_job` + `_bg_grade_essay`
    so this path goes through the same retry / cost / pricing logic
    as admin-side submissions.

    Audit-field caveat: `writing_essays.submitted_by_admin` is
    NOT NULL with a FK to users(id). For student submissions we
    stamp the student's `user_id` (the activated student is a row
    in `users` because /activate established the link). The column
    name is misleading but the FK semantic — "the user who
    submitted" — holds; renaming it is queued for a later sprint.
    """
    student_id = student["id"]
    user_id    = student.get("user_id")
    if not user_id:
        # Defensive — a student without user_id can't submit because
        # the audit column is NOT NULL and we have nothing to stamp.
        # Should be unreachable: get_current_student already filters
        # by user_id = auth.uid().
        raise HTTPException(403, "Tài khoản chưa được link với học viên đầy đủ.")

    # W-03 — tài khoản bị khoá không được nộp (báo cáo săn lỗi B2-16). Các
    # route khác đi qua require_writing_permission; route này tự kiểm quyền
    # bên dưới nên phải tự gọi chốt tài khoản.
    await asyncio.to_thread(activation_gate.ensure_account_active, user_id)

    # Sprint 5.2 — Writing permission gate. Self-submit path: the student
    # is the essay owner, so we check their own access-code permissions.
    # Admin path is gated symmetrically in routers/admin_writing.py;
    # both flows must pass the same check so neither becomes a backdoor.
    # WF entitlement bridge (c): OR having a writing assignment, consistent
    # with require_writing_permission so opening ≠ being able to submit.
    await asyncio.to_thread(_check_submit_writing_permission_sync, user_id, student_id)

    assignment = await asyncio.to_thread(_resolve_active_assignment, student_id, str(assignment_id))

    bind_owned_attempt(assignment)
    replay = await asyncio.to_thread(
        _replay_committed_submission,
        assignment,
        request_id=body.request_id,
        explicit_essay_text=body.essay_text,
    )
    if replay is not None:
        return replay

    # Read draft + paste audit before checking AI_KILL_SWITCH or doing any writes
    # so we only report work_saved=True when the submitted text is already persisted.
    explicit_essay_text = (body.essay_text or "").strip() if body.essay_text else ""
    saved_draft_text, paste_events = await asyncio.to_thread(
        _read_draft_fallback_sync, str(assignment_id),
    )

    essay_text = explicit_essay_text or saved_draft_text
    draft_persisted = (
        (explicit_essay_text == saved_draft_text)
        if explicit_essay_text
        else bool(saved_draft_text)
    )

    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("writing_grading", work_saved=draft_persisted)

    # After the replay: a submission that committed before the archive keeps
    # returning its receipt. The auto-submit comes through here too (D3).
    await asyncio.to_thread(_require_class_accepts_work, {**assignment, "student_id": student_id})
    _require_writing_renderer_lease(assignment)

    prompt = assignment.get("writing_prompts") or {}
    prompt_text = prompt.get("prompt_text")
    task_type   = prompt.get("task_type")
    # Sprint 19.3.5 — snapshot the Task 1 Academic chart URL onto the essay
    # so the grader can send it to Gemini. The submit path previously
    # dropped it (the writing_essays.prompt_image_url column existed but was
    # never populated for student submissions) — without this the library
    # Task 1 Academic flow would still grade text-only.
    prompt_image_url = prompt.get("prompt_image_url")
    # Snapshot the REVIEWED Task 1 answer key onto the essay (mirrors
    # prompt_image_url) so a later prompt edit can't change this grade and a lost
    # image still has facts. Only reviewed facts are captured — un-reviewed AI
    # extraction never reaches the grader. None otherwise.
    prompt_image_analysis = (
        prompt.get("prompt_image_analysis")
        if prompt.get("prompt_image_analysis_reviewed") else None
    )
    if not prompt_text or not task_type:
        # The assignment can outlive its prompt (ON DELETE RESTRICT
        # blocks hard deletes, but soft-deleted prompts could leave
        # this null in edge cases) — fail clearly rather than
        # creating an essay row without context.
        raise HTTPException(
            500,
            "Đề bài của assignment không khả dụng. Vui lòng liên hệ giáo viên.",
        )

    # Sprint 2.6.1: an event with char_count >= 50 is the "log" tier
    # that the frontend allowed but recorded; its presence is the
    # admin signal "this submission warrants a closer look".
    suspicious_paste = any(
        (e or {}).get("char_count", 0) >= 50 for e in paste_events
    )
    submit_text_sha256 = _submit_text_sha256(essay_text)

    # Phase 2.6 spam gate. Flagged path forks here so the SAGA flow
    # below only handles the clean grading-bound submission.
    flags = detect_flags(essay_text)
    if flags:
        return await asyncio.to_thread(
            _persist_flagged_submission,
            assignment_id    = assignment_id,
            assignment       = assignment,
            student_id       = student_id,
            user_id          = user_id,
            prompt_text      = prompt_text,
            task_type        = task_type,
            essay_text       = essay_text,
            flags            = flags,
            paste_events     = paste_events,
            suspicious_paste = suspicious_paste,
            request_id        = body.request_id,
            submit_text_sha256 = submit_text_sha256,
        )

    # ── Sprint 2.7.1 SAGA: essay row first, then atomic claim+link ─
    # Pre-2.7.1 the order was claim → essay → link, which left a
    # 50ms-2s window where a Railway crash would freeze the
    # assignment in `submitted` with `essay_id=NULL`. By inverting
    # it (essay first → claim+link in one UPDATE → grading job last)
    # the only crash window remaining is the single round-trip for
    # the conditional UPDATE; a crash there leaves an orphan essay
    # which admin can DELETE rather than a stuck assignment which
    # blocks the student.
    timer               = _compute_timer_state(assignment)
    auto_submitted_flag = bool(timer["is_expired"])

    # Analysis level (feedback depth) chosen at assign time (mig 104). Falls
    # back to 3 = the pre-feature hardcoded default. Flows into the essay row so
    # the grader (which reads essay.analysis_level) grades at the assigned level.
    level = int(assignment.get("analysis_level") or 3)

    # Fix-1 (D-A) / W-05 — route instructor-assigned essays (incl. an admin
    # teaching from /instructor) into the instructor review queue by grading
    # them at the 'instructor' tier (see `_assignment_grading_tier`).
    # Admin writing tools/mass-code/self-practice → 'standard'.
    grading_tier = await asyncio.to_thread(
        _assignment_grading_tier, {**assignment, "student_id": student_id},
    )

    # Sprint W-L3 — the AI pass DEPTH the teacher chose at assign time
    # (standard|deep). Used by `_grade_instructor` to pick _grade_standard vs
    # _grade_deep underneath; ignored when grading_tier != 'instructor'.
    instructor_ai_tier = (assignment.get("grading_tier") or "standard")

    # COURSEACCESS-0055 plan 5.6 — is this grading metered? Decided before
    # any write, so a flag/lookup error (503) leaves no essay row behind.
    # Flag off → not metered, no credit RPC (FR-018).
    try:
        credit_plan = await credits.acharge_plan(user_id, "writing_grading", assignment=assignment)
    except _CREDIT_ERRORS as exc:
        raise _writing_credit_http_error(exc) from None

    caller_cancelled = False

    async def _run_submit_saga():
        # SAGA 1 — create the essay row with no grading job, no link.
        try:
            row_info = await asyncio.to_thread(
                essay_service.create_essay_row_only,
                data={
                    "student_id":       student_id,
                    "task_type":        task_type,
                    "prompt_text":      prompt_text,
                    "prompt_image_url": prompt_image_url,
                    "prompt_image_analysis": prompt_image_analysis,
                    "essay_text":       essay_text,
                    "analysis_level":   level,
                    "grading_tier":     grading_tier,
                    "instructor_ai_tier": instructor_ai_tier,
                    "form_of_address":  "em",
                    # Level-aware default: L1–L3 → configured Flash, L4–L5 → Pro.
                    "selected_model":   essay_service.default_grading_model(level),
                    "status":           "pending",
                    "paste_events":     paste_events,
                    "suspicious_paste": suspicious_paste,
                },
                admin_id=user_id,  # see "Audit-field caveat" above
            )
        except HTTPException:
            raise
        essay_id = row_info["essay_id"]

        if caller_cancelled:
            await asyncio.to_thread(_rollback_orphan_essay, essay_id)
            return None

        # Plan 5.6 — hold the credit on the new row BEFORE the claim and the
        # grading job.
        credit_hold = None
        if credit_plan.metered:
            try:
                credit_hold = await essay_service.reserve_writing_credit(
                    user_id, essay_id, f"writing_essay:{essay_id}",
                    course_ids=credit_plan.course_ids, kinds=credit_plan.kinds,
                    credit_source=credit_plan.credit_source,
                )
            except asyncio.CancelledError:
                await asyncio.to_thread(_rollback_orphan_essay, essay_id)
                raise
            except _CREDIT_ERRORS as exc:
                await asyncio.to_thread(_rollback_orphan_essay, essay_id)
                raise _writing_credit_http_error(exc) from None

        if caller_cancelled:
            await credits.release_if_open(credit_hold, "request_failed")
            await asyncio.to_thread(_rollback_orphan_essay, essay_id)
            return None

        # SAGA 2 + SAGA 3 — atomic claim+link, grading schedule, and draft cleanup
        # in one worker-thread call so cancellation cannot split claim from schedule.
        now_iso = datetime.now(timezone.utc).isoformat()
        claim_payload = {
            "status":         "submitted",
            "submitted_at":   now_iso,
            "auto_submitted": auto_submitted_flag,
            "essay_id":       essay_id,
        }
        if body.request_id is not None:
            claim_payload.update({
                "student_submit_request_id": str(body.request_id),
                "student_submit_text_sha256": submit_text_sha256,
            })

        outcome, job_id, eta = await asyncio.to_thread(
            _claim_schedule_and_cleanup_sync,
            assignment_id=str(assignment_id),
            student_id=student_id,
            essay_id=essay_id,
            claim_payload=claim_payload,
            level=level,
            grading_tier=grading_tier,
            eta_default=row_info.get("eta_seconds"),
            credit_hold=credit_hold,
        )

        if outcome == "transport_error":
            await credits.release_if_open(credit_hold, "request_failed")
            await asyncio.to_thread(_rollback_orphan_essay, essay_id)
            raise HTTPException(500, "Không nộp được bài. Vui lòng thử lại.")

        if outcome == "lost_race":
            await credits.release_if_open(credit_hold, "request_failed")
            await asyncio.to_thread(_rollback_orphan_essay, essay_id)
            try:
                return await asyncio.to_thread(
                    _handle_lost_submit_race_sync,
                    assignment_id=str(assignment_id),
                    student_id=student_id,
                    request_id=body.request_id,
                    essay_text=essay_text,
                )
            except HTTPException:
                raise
            except Exception:
                raise HTTPException(
                    409,
                    "Không thể nộp — trạng thái bài là 'unknown' "
                    "(có thể đã được nộp ở tab khác).",
                )

        if job_id is not None:
            if caller_cancelled:
                bg = asyncio.create_task(
                    essay_service._bg_grade_essay(essay_id, job_id)
                )

                def _consume_bg(t: asyncio.Task) -> None:
                    if not t.cancelled():
                        exc = t.exception()
                        if exc is not None:
                            logger.warning(
                                "[writing-student] background grade failed essay=%s: %s",
                                essay_id, exc,
                            )

                bg.add_done_callback(_consume_bg)
            else:
                background_tasks.add_task(
                    essay_service._bg_grade_essay,
                    essay_id, job_id,
                )

        return {
            "essay_id":      essay_id,
            "job_id":        job_id,
            "assignment_id": str(assignment_id),
            "status":        "submitted",
            "eta_seconds":   eta,
            "message":       "Bài viết đã được nộp. Bạn sẽ nhận kết quả sớm.",
            "replayed":      False,
        }

    saga_task = asyncio.create_task(_run_submit_saga())
    try:
        return await asyncio.shield(saga_task)
    except asyncio.CancelledError:
        caller_cancelled = True

        def _consume_saga_result(t: asyncio.Task) -> None:
            if not t.cancelled():
                exc = t.exception()
                if exc is not None and not isinstance(exc, HTTPException):
                    logger.warning(
                        "[writing-student] background submit saga finished with error: %s",
                        exc,
                    )

        saga_task.add_done_callback(_consume_saga_result)
        raise


@router.get("/my-assignments/{assignment_id}/submission")
async def get_my_assignment_submission(
    assignment_id: UUID,
    request_id: UUID = Query(...),
    student: dict = Depends(require_writing_permission),
):
    """Side-effect-free reconciliation for an ambiguous submit response."""
    return await asyncio.to_thread(
        _get_my_assignment_submission_sync,
        student["id"],
        str(assignment_id),
        request_id,
    )


# ── Phase 2.3c-3 — IELTS-mode timer state ────────────────────────────


def _get_timer_state_sync(student_id: str, assignment_id: str) -> dict:
    r = (
        supabase_admin.table("writing_assignments")
        .select(
            "status, is_timed, time_limit_minutes, started_at, auto_submitted, "
            "renderer_affinity, renderer_affinity_claimed_at, renderer_affinity_expires_at"
        )
        .eq("id", assignment_id)
        .eq("student_id", student_id)
        .limit(1)
        .execute()
    )
    if not r.data:
        raise HTTPException(404, "Không tìm thấy bài được giao.")

    row = r.data[0]
    timer = _compute_timer_state(row)
    timer["status"]         = row["status"]
    timer["auto_submitted"] = bool(row.get("auto_submitted"))
    return timer


@router.get("/my-assignments/{assignment_id}/timer")
async def get_timer_state(
    assignment_id: UUID,
    student: dict = Depends(get_current_student),
):
    """Lightweight read-only endpoint for client-side timer sync.

    The frontend ticks locally for a smooth countdown but reconciles
    every ~30 seconds against this endpoint so client clock drift
    doesn't accumulate.  Server time is the truth — if the client
    sees 02:14 remaining and the server says 01:08, the client must
    snap down to match.

    Auth uses `Depends(get_current_student)` (the same dependency
    every other student-facing endpoint here uses) so an admin or
    a student belonging to a different `students` row can't poll
    a stranger's timer.

    Response shape mirrors `_compute_timer_state` plus two extra
    fields (`status`, `auto_submitted`) the client uses to decide
    whether the form should still accept input at all.
    """
    return await asyncio.to_thread(_get_timer_state_sync, student["id"], str(assignment_id))


# ── Sprint 2.6.1 — explicit start trigger + paste-event log ──────────


class PasteLog(BaseModel):
    """Body for POST /paste-log. The frontend's paste handler decides
    whether to block (>200 chars) or just log (50-200 chars) and
    reports the verdict via `blocked` so the audit trail records
    BOTH branches.  We don't trust char_count to be honest — it's a
    forensic signal, not a security boundary."""
    char_count: int  = Field(..., ge=0,    le=100_000)
    blocked:    bool = False


class WritingAdmissionPrepare(BaseModel):
    model_config = ConfigDict(extra="forbid")
    protocol: Literal["admission-v1"]
    launch_nonce: UUID


class WritingAdmissionExecute(BaseModel):
    model_config = ConfigDict(extra="forbid")
    protocol: Literal["admission-v1"]
    generation: int = Field(strict=True, ge=0)


class WritingAdmissionReconcile(BaseModel):
    model_config = ConfigDict(extra="forbid")
    protocol: Literal["admission-v1"]


class WritingBaselineEnter(BaseModel):
    model_config = ConfigDict(extra="forbid")
    protocol: Literal["baseline-v1"]
    launch_nonce: UUID
    allow_start: bool = Field(default=False, strict=True)


class WritingAdmissionTimer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_timed: bool
    time_limit_minutes: int | None
    started_at: datetime | None
    expires_at: datetime | None
    time_remaining_seconds: int | None
    is_expired: bool
    status: Literal["pending", "in_progress", "submitted", "graded", "delivered"]
    auto_submitted: bool


class WritingAdmissionResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    command: core_admission.CommandStatus
    assignment_id: UUID
    started: bool
    timer: WritingAdmissionTimer


class WritingEntryResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["eligible", "admitted", "baseline_untracked", "baseline_unclaimed", "terminal", "blocked"]
    assignment_id: UUID
    started: bool
    timer: WritingAdmissionTimer


class WritingAdmissionLookupResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")
    found: bool
    admission: WritingAdmissionResponse | None


def _writing_admission_http_error(error: Exception) -> HTTPException:
    # Fixed messages only. Never expose SQL text, ownership hints or raw payloads.
    choices = {
        core_admission.AdmissionDisabled: (404, "Chức năng chưa được bật."),
        core_admission.AdmissionNotFound: (404, "Không tìm thấy lượt bắt đầu bài."),
        core_admission.AdmissionExpired: (410, "Lệnh bắt đầu hoặc phiên soạn bài đã hết hạn. Bản nháp vẫn được giữ."),
        core_admission.AdmissionBaselineConflict: (409, "Bài đã có hoạt động trước đó; không tạo lại lượt bắt đầu."),
        core_admission.AdmissionConflict: (409, "Lệnh bắt đầu đã đổi trạng thái. Vui lòng kiểm tra lại bài."),
        core_admission.AdmissionInvalid: (422, "Lệnh bắt đầu không hợp lệ."),
        core_admission.AdmissionStartRequired: (409, "Bấm Bắt đầu ở thẻ bài tập để xác nhận mở bài."),
    }
    code, detail = choices.get(type(error), (503, "Chưa xác nhận được lượt bắt đầu. Kiểm tra trạng thái trước khi thử lại."))
    return HTTPException(code, detail, headers={"Cache-Control": "private, no-store"})


_WRITING_ADMISSION_ERRORS = (core_admission.AdmissionDisabled, core_admission.AdmissionNotFound,
    core_admission.AdmissionExpired, core_admission.AdmissionBaselineConflict,
    core_admission.AdmissionConflict, core_admission.AdmissionInvalid,
    core_admission.AdmissionEpochUnavailable, core_admission.AdmissionUncertain,
    core_admission.AdmissionStartRequired)


def _writing_admission_payload(result: core_admission.WritingAdmissionResult) -> dict:
    row = result.assignment.model_dump(mode="json")
    timer = _compute_timer_state(row)
    timer.update(status=row["status"], auto_submitted=row["auto_submitted"])
    return {"command": result.command.model_dump(mode="json"), "assignment_id": row["id"],
        "started": row["started_at"] is not None, "timer": timer}


def _writing_entry_payload(result: core_admission.WritingEntryResult) -> dict:
    row = result.assignment.model_dump(mode="json")
    timer = _compute_timer_state(row)
    timer.update(status=row["status"], auto_submitted=row["auto_submitted"])
    return {"kind": result.kind, "assignment_id": row["id"],
        "started": row["started_at"] is not None, "timer": timer}


@router.get("/my-assignments/{assignment_id}/entry", response_model=WritingEntryResponse)
async def get_my_writing_entry(assignment_id: UUID, response: Response,
                              student: dict = Depends(require_writing_permission)):
    """Owned classification hint; reading cannot start or enroll an assignment."""
    response.headers["Cache-Control"] = "private, no-store"
    try:
        core_admission.require_admission_access("fn_get_writing_entry")
        result = await core_admission.get_writing_entry(UUID(student["user_id"]), UUID(student["id"]), assignment_id)
        if result is None:
            raise core_admission.AdmissionNotFound()
    except _WRITING_ADMISSION_ERRORS as error:
        raise _writing_admission_http_error(error) from None
    return _writing_entry_payload(result)


def _writing_assignment_started(student_id: str, assignment_id) -> bool:
    """True when the assignment's clock is already running (a resume, not new work)."""
    res = (supabase_admin.table("writing_assignments").select("started_at")
           .eq("id", str(assignment_id)).eq("student_id", student_id).limit(1).execute())
    return bool(res.data and res.data[0].get("started_at"))


@router.post("/my-assignments/{assignment_id}/baseline-entry", response_model=WritingEntryResponse, responses=MAINTENANCE_RESPONSES)
async def enter_my_writing_baseline(assignment_id: UUID, body: WritingBaselineEnter, response: Response,
                                   student: dict = Depends(require_writing_permission)):
    """Revalidate baseline under locks; never adopt it into an eligible episode."""
    response.headers["Cache-Control"] = "private, no-store"
    try:
        core_admission.require_admission_access("fn_enter_writing_baseline", {"p_allow_start": body.allow_start})
        await ablock_new_work_unless_resuming(lambda: _writing_assignment_started(student["id"], assignment_id))  # FR-016
        await asyncio.to_thread(_require_class_accepts_admission, student["id"], str(assignment_id))
        result = await core_admission.enter_writing_baseline(UUID(student["user_id"]), UUID(student["id"]),
            assignment_id, body.launch_nonce, body.allow_start)
    except _WRITING_ADMISSION_ERRORS as error:
        raise _writing_admission_http_error(error) from None
    return _writing_entry_payload(result)


@router.get("/my-assignments/{assignment_id}/admission-intents/{launch_nonce}", response_model=WritingAdmissionLookupResponse)
async def find_my_writing_admission(assignment_id: UUID, launch_nonce: UUID, response: Response,
                                  student: dict = Depends(require_writing_permission)):
    """Read an owned command by the original nonce, without preparing/executing."""
    response.headers["Cache-Control"] = "private, no-store"
    try:
        core_admission.require_admission_access("fn_find_writing_admission")
        result = await core_admission.find_writing_admission(UUID(student["user_id"]), UUID(student["id"]),
            assignment_id, launch_nonce)
    except _WRITING_ADMISSION_ERRORS as error:
        raise _writing_admission_http_error(error) from None
    return {"found": result is not None, "admission": _writing_admission_payload(result) if result is not None else None}


@router.post("/my-assignments/{assignment_id}/admissions", response_model=WritingAdmissionResponse, responses=MAINTENANCE_RESPONSES)
async def prepare_my_writing_admission(
    assignment_id: UUID, body: WritingAdmissionPrepare, response: Response,
    student: dict = Depends(require_writing_permission),
):
    """Validate owned prospective work before recording a start/resume command.

    Reusing the nonce recovers the durable command, never a fresh timer. The
    existing JWT→student→Writing-entitlement dependency authenticates each call.
    """
    response.headers["Cache-Control"] = "private, no-store"
    try:
        core_admission.require_admission_access("fn_prepare_writing_admission")
        await ablock_new_work_unless_resuming(lambda: _writing_assignment_started(student["id"], assignment_id))  # FR-016
        await asyncio.to_thread(_require_class_accepts_admission, student["id"], str(assignment_id))
        result = await core_admission.prepare_writing_admission(
            UUID(student["user_id"]), UUID(student["id"]), assignment_id, body.launch_nonce)
    except _WRITING_ADMISSION_ERRORS as error:
        raise _writing_admission_http_error(error) from None
    return _writing_admission_payload(result)


@router.post("/my-assignments/{assignment_id}/admissions/{command_id}/execute", response_model=WritingAdmissionResponse, responses=MAINTENANCE_RESPONSES)
async def execute_my_writing_admission(
    assignment_id: UUID, command_id: UUID, body: WritingAdmissionExecute, response: Response,
    student: dict = Depends(require_writing_permission),
):
    """Execute an owned prepared command; never mints one or falls back to /start.

    Auth is the existing JWT→student→Writing-entitlement dependency. Preparation
    uses the separately validated prospective source path above.
    """
    response.headers["Cache-Control"] = "private, no-store"
    try:
        core_admission.require_admission_access("fn_execute_writing_admission")
        await ablock_new_work_unless_resuming(lambda: _writing_assignment_started(student["id"], assignment_id))  # FR-016
        await asyncio.to_thread(_require_class_accepts_admission, student["id"], str(assignment_id))
        result = await core_admission.execute_writing_admission(
            UUID(student["user_id"]), UUID(student["id"]), assignment_id, command_id, body.generation)
    except _WRITING_ADMISSION_ERRORS as error:
        raise _writing_admission_http_error(error) from None
    return _writing_admission_payload(result)


@router.post("/my-assignments/{assignment_id}/admissions/{command_id}/reconcile", response_model=WritingAdmissionResponse)
async def reconcile_my_writing_admission(
    assignment_id: UUID, command_id: UUID, body: WritingAdmissionReconcile, response: Response,
    student: dict = Depends(require_writing_permission),
):
    """Owned bounded recovery; no client clock/policy or new start is accepted."""
    response.headers["Cache-Control"] = "private, no-store"
    try:
        core_admission.require_admission_access("fn_reconcile_writing_admission")
        result = await core_admission.reconcile_writing_admission(
            UUID(student["user_id"]), UUID(student["id"]), assignment_id, command_id)
    except _WRITING_ADMISSION_ERRORS as error:
        raise _writing_admission_http_error(error) from None
    return _writing_admission_payload(result)


@router.get("/my-assignments/{assignment_id}/admissions/{command_id}", response_model=WritingAdmissionResponse)
async def get_my_writing_admission(
    assignment_id: UUID, command_id: UUID, response: Response,
    student: dict = Depends(require_writing_permission),
):
    response.headers["Cache-Control"] = "private, no-store"
    try:
        core_admission.require_admission_access("fn_get_writing_admission")
        result = await core_admission.get_writing_admission(
            UUID(student["user_id"]), UUID(student["id"]), assignment_id, command_id)
        if result is None:
            raise core_admission.AdmissionNotFound()
    except _WRITING_ADMISSION_ERRORS as error:
        raise _writing_admission_http_error(error) from None
    return _writing_admission_payload(result)


def _load_assignment_for_start_sync(student_id: str, assignment_id: str) -> dict:
    r = (
        supabase_admin.table("writing_assignments")
        .select(
            "status, is_timed, time_limit_minutes, started_at, auto_submitted, "
            "renderer_affinity, renderer_affinity_claimed_at, renderer_affinity_expires_at, "
            "cohort_id, submitted_at"
        )
        .eq("id", assignment_id)
        .eq("student_id", student_id)
        .limit(1)
        .execute()
    )
    if not r.data:
        raise HTTPException(404, "Không tìm thấy bài được giao.")
    return r.data[0]


def _transition_assignment_start_sync(
    assignment_id: str,
    student_id: str,
    row: dict,
    evidence_new_start: bool,
) -> tuple[dict, bool]:
    update_payload: dict = {}
    if row["status"] == "pending":
        update_payload["status"] = "in_progress"
    if not row.get("started_at"):
        update_payload["started_at"] = datetime.now(timezone.utc).isoformat()

    if update_payload:
        transition_observed_at = datetime.now(timezone.utc).isoformat()
        try:
            transition_query = (
                supabase_admin.table("writing_assignments")
                .update(update_payload)
                .eq("id", assignment_id)
                .eq("student_id", student_id)
                .in_("status", list(_ACTIVE_ASSIGNMENT_STATES))
                .gt("renderer_affinity_expires_at", transition_observed_at)
            )
            if "started_at" in update_payload:
                # A competing native/baseline/legacy start may have committed
                # since our SELECT. Never overwrite its first canonical clock.
                transition_query = transition_query.is_("started_at", "null")
            transition = transition_query.execute()
        except Exception as exc:
            logger.warning(
                "[writing-student] start stamp failed assignment=%s: %s",
                assignment_id, exc,
            )
            raise HTTPException(500, "Không thể bắt đầu bài viết") from exc

        if not transition.data:
            fresh = (
                supabase_admin.table("writing_assignments")
                .select(
                    "status, is_timed, time_limit_minutes, started_at, auto_submitted, "
                    "renderer_affinity, renderer_affinity_claimed_at, renderer_affinity_expires_at"
                )
                .eq("id", assignment_id)
                .eq("student_id", student_id)
                .limit(1)
                .execute()
            )
            if not fresh.data:
                raise HTTPException(404, "Không tìm thấy bài được giao.")
            if fresh.data[0].get("status") in _ACTIVE_ASSIGNMENT_STATES:
                _require_writing_renderer_lease(fresh.data[0])
            if fresh.data[0].get("status") != "in_progress" or not fresh.data[0].get("started_at"):
                raise HTTPException(409, "Bài viết đã đổi trạng thái. Vui lòng tải lại.")
            row = fresh.data[0]
            evidence_new_start = False
        else:
            # Use the returned canonical row, not a timestamp calculated from
            # our earlier snapshot. Server-side triggers may also change it.
            row.update(transition.data[0])

    _refresh_writing_renderer_lease(assignment_id, student_id)
    return row, evidence_new_start


def _execute_assignment_start_sync(
    assignment_id: str,
    student_id: str,
    row: dict,
    evidence_new_start: bool,
) -> tuple[dict, bool]:
    # Past `in_progress` means the row has been handed to the grader
    # (or already delivered). Re-starting it would silently reset
    # the audit trail; bounce with 409 so the frontend can show the
    # right state instead.
    if row["status"] not in _ACTIVE_ASSIGNMENT_STATES:
        raise HTTPException(
            409,
            f"Không thể bắt đầu — trạng thái bài là '{row['status']}'.",
        )
    # A new start in an archived class is refused; re-opening a D3 give that
    # was already running before the archive is not a new start.
    _require_class_accepts_work({**row, "id": assignment_id, "student_id": student_id})
    _require_writing_renderer_lease(row)
    # FR-016 maintenance: a clock that is already running is never paused (re-click
    # on "Làm bài" is a no-op for it); only the FIRST start of an assignment is new work.
    if not row.get("started_at"):
        block_new_work()
    return _transition_assignment_start_sync(
        assignment_id,
        student_id,
        row,
        evidence_new_start,
    )


@router.post("/my-assignments/{assignment_id}/start", responses=MAINTENANCE_RESPONSES)
@observe_operation("writing_assignment", "start", correlate_by=("assignment_id",))
async def start_assignment(
    assignment_id: UUID,
    student: dict = Depends(require_writing_permission),
):
    """Explicit timer start, called when the student clicks "Làm bài".

    Replaces the pre-2.6.1 pattern where `started_at` was auto-stamped
    on the first PATCH /draft. The auto-stamp had a 3-second visible
    delay (the auto-save debounce) during which the timer banner
    rendered '—' — confusing canary 2026-05-06.

    Behaviour:
      • Stamps `started_at` if NULL (timer begins now).
      • Transitions status `pending` → `in_progress` if pending.
      • Both writes are idempotent — re-clicking "Làm bài" on an
        already-started timed assignment is a no-op for `started_at`
        (we never overwrite a running clock).

    Returns the fresh timer state so the frontend can start the
    countdown immediately without a follow-up GET.
    """
    student_id = student["id"]
    row = await asyncio.to_thread(_load_assignment_for_start_sync, student_id, str(assignment_id))

    bind_owned_attempt({**row, "id": str(assignment_id), "student_id": student_id})
    evidence_new_start = row.get("status") == "pending" and not row.get("started_at")
    row, evidence_new_start = await asyncio.to_thread(
        _execute_assignment_start_sync,
        str(assignment_id),
        student_id,
        row,
        evidence_new_start,
    )

    bind_owned_attempt({**row, "id": str(assignment_id), "student_id": student_id}, started=evidence_new_start)
    timer = _compute_timer_state(row)
    timer["status"]         = row["status"]
    timer["auto_submitted"] = bool(row.get("auto_submitted"))
    return {"started": True, "timer": timer}


def _log_paste_sync(student_id: str, assignment_id: str, char_count: int, blocked: bool) -> dict:
    a_resp = (
        supabase_admin.table("writing_assignments")
        .select(
            "id, status, cohort_id, is_timed, started_at, submitted_at, "
            "renderer_affinity, renderer_affinity_claimed_at, "
            "renderer_affinity_expires_at"
        )
        .eq("id", assignment_id)
        .eq("student_id", student_id)
        .limit(1)
        .execute()
    )
    if not a_resp.data:
        raise HTTPException(404, "Không tìm thấy bài được giao.")
    if a_resp.data[0]["status"] not in _ACTIVE_ASSIGNMENT_STATES:
        # No point logging pastes against a submitted/delivered row.
        raise HTTPException(
            409,
            f"Không thể log paste — trạng thái bài là '{a_resp.data[0]['status']}'.",
        )
    _require_class_accepts_work({**a_resp.data[0], "student_id": student_id})
    _require_writing_renderer_lease(a_resp.data[0])

    event = {
        "at":         datetime.now(timezone.utc).isoformat(),
        "char_count": char_count,
        "blocked":    bool(blocked),
    }

    try:
        rpc_resp = supabase_admin.rpc(
            "append_paste_event",
            {
                "p_assignment_id": assignment_id,
                "p_student_id":    student_id,
                "p_event":         event,
            },
        ).execute()
    except Exception as exc:
        logger.warning(
            "[writing-student] paste-log rpc failed assignment=%s: %s",
            assignment_id, exc,
        )
        raise HTTPException(500, "Không log được sự kiện paste")

    # The RPC returns the new total event count as a scalar — older
    # supabase-py clients wrap it in `data` as the raw value, newer
    # ones surface a list. Handle both shapes defensively.
    raw = getattr(rpc_resp, "data", None)
    if isinstance(raw, list) and raw:
        total = int(raw[0]) if raw[0] is not None else 0
    elif isinstance(raw, (int, float)):
        total = int(raw)
    else:
        total = 0
    _refresh_writing_renderer_lease(assignment_id, student_id)
    return {"logged": True, "total_events": total}


@router.post("/my-assignments/{assignment_id}/paste-log")
async def log_paste(
    assignment_id: UUID,
    body: PasteLog,
    student: dict = Depends(require_writing_permission),
):
    """Append a paste event to the assignment's draft row.

    The events stay on `writing_drafts.paste_events` until submit,
    when they're copied onto `writing_essays.paste_events` (so the
    audit survives the draft delete).

    Sprint 2.7 fix #5: switched from a SELECT-then-UPDATE pattern to
    the `append_paste_event` SQL function (migration 042) which does
    INSERT...ON CONFLICT DO UPDATE with the JSONB `||` operator
    inside a single statement. Eliminates the read-modify-write race
    window where two near-simultaneous pastes could each write past
    the other's append.

    Auth: ownership-checked through `get_current_student` + an
    explicit student_id filter on the assignment lookup so a paste
    log for someone else's assignment 404s instead of leaking.
    """
    return await asyncio.to_thread(
        _log_paste_sync,
        student["id"],
        str(assignment_id),
        body.char_count,
        body.blocked,
    )


# ── Phase 2.3c-2 — extract text from .docx / .txt upload ─────────────


@router.post("/extract-text")
async def extract_essay_text(
    file: UploadFile = File(...),
    student: dict = Depends(require_writing_permission),
):
    """Parse a student-uploaded .docx / .txt and return plain text.

    Stateless on purpose — the extracted text is appended to the
    submit form's textarea client-side, then auto-saved through the
    existing `PATCH /my-assignments/{id}/draft` flow.  Decoupling the
    extract step from draft persistence keeps the failure surface
    small: a parse error surfaces a 400 to the file picker without
    touching the saved draft.

    Auth: gated by `get_current_student` rather than a generic
    "any authenticated user" — only students with a `students` row
    write essays, and the endpoint serves that single use case.
    Admins testing the parse path can hit it locally with a service
    token.
    """
    # `student` is unused below but the Depends() call enforces auth
    # + the linked-student check before we read the upload body.
    _ = student

    file_bytes = await aread_upload_capped(
        file,
        MAX_FILE_SIZE_BYTES,
        lambda _size: HTTPException(
            status_code=400,
            detail=f"File quá lớn. Tối đa {MAX_FILE_SIZE_BYTES // 1024 // 1024}MB.",
        ),
    )

    try:
        text = await asyncio.to_thread(extract_text, file.filename or "", file_bytes)
    except FileExtractError as exc:
        status_code = 413 if isinstance(exc, FileZipBombError) else 400
        raise HTTPException(status_code=status_code, detail=str(exc))
    except Exception as exc:
        # Unexpected failure shape — log enough to debug but don't
        # leak the SDK error string to the user.
        logger.error(
            "[writing-student] extract-text unexpected error filename=%s: %s",
            file.filename, exc,
        )
        raise HTTPException(
            status_code=500,
            detail="Lỗi xử lý file. Vui lòng thử lại.",
        )

    return {
        "filename":   file.filename,
        "text":       text,
        "char_count": len(text),
        "word_count": writing_word_count(text),
    }


# ── Sprint 19.1B — published writing tips (student "Mẹo viết" tab) ─────
#
# Admin authors + publishes tips via /admin/writing/tips (see
# routers/admin_writing_tips.py); students read PUBLISHED tips here. Gated
# by get_supabase_user (any authenticated user) rather than
# get_current_student: tips are generic educational content, not tied to a
# students row, so a logged-in user without a student profile can still
# read them. body_markdown is returned raw and rendered + sanitized
# client-side (Pattern #39 — DB markdown is the single source of truth).

_TIPS_TASK_PATTERN    = r"^(task_1|task_2|both)$"
# Sprint 19.1C — content_type filter for the 4-type content store.
_TIPS_CONTENT_PATTERN = r"^(tip|knowledge|sample|outline)$"
# Columns returned to students. content_type + type_data (Sprint 19.1C)
# drive the type badge + per-type metadata (sample band/word-count,
# outline structure) on the dashboard.
_TIP_COLUMNS = ("id, title, slug, task_type, category, content_type, "
                "type_data, body_markdown, display_order, created_at")


def _list_published_tips_sync(
    task_type: Optional[str],
    content_type: Optional[str],
) -> list[dict]:
    q = (
        supabase_admin.table("writing_tips")
        .select(_TIP_COLUMNS)
        .eq("published", True)
        .order("display_order")
        .order("created_at", desc=True)
        .limit(500)
    )
    if task_type:
        q = q.eq("task_type", task_type)
    if content_type:
        q = q.eq("content_type", content_type)
    return q.execute().data or []


@router.get("/tips")
async def list_published_tips(
    task_type: Optional[str]    = Query(default=None, pattern=_TIPS_TASK_PATTERN),
    content_type: Optional[str] = Query(default=None, pattern=_TIPS_CONTENT_PATTERN),
    authorization: Optional[str] = Header(default=None),
):
    """List published content, ordered by display_order then newest.
    Optional exact task_type and/or content_type filters matching the
    user-side filter chips. body_markdown is included so the dashboard
    renders the detail view from the cached list without a second
    round-trip."""
    await get_supabase_user(authorization)
    tips = await asyncio.to_thread(_list_published_tips_sync, task_type, content_type)
    return {"tips": tips}


def _get_published_tip_sync(slug: str) -> dict:
    r = (
        supabase_admin.table("writing_tips")
        .select(_TIP_COLUMNS)
        .eq("slug", slug)
        .eq("published", True)
        .limit(1)
        .execute()
    )
    if not r.data:
        raise HTTPException(status_code=404, detail="Không tìm thấy mẹo viết.")
    return r.data[0]


@router.get("/tips/{slug}")
async def get_published_tip(
    slug: str,
    authorization: Optional[str] = Header(default=None),
):
    """Fetch one published content item by slug (deep-link / direct
    access). Drafts are never reachable here — the published=True filter
    gates them."""
    await get_supabase_user(authorization)
    return await asyncio.to_thread(_get_published_tip_sync, slug)


# ── Sprint 19.4 — student re-grade requests ───────────────────────────
#
# A student who disagrees with a delivered essay's feedback files ONE
# regrade request with a reason (50–500 chars). Admin triages it via
# routers/admin_writing_regrade.py. UNIQUE(essay_id) caps it at one per
# essay (Phase 1) — a duplicate surfaces as 409.


REGRADE_REASON_LABELS = {
    "score_lower": "Điểm thấp hơn mình nghĩ",
    "feedback_mismatch": "Nhận xét không khớp bài",
    "ai_false_flag": "AI bắt lỗi sai",
    "wrong_submission": "Nộp nhầm bài",
    "other": "Khác",
}
REGRADE_NOTE_MAX = 300


def _is_undefined_column(exc: Exception) -> bool:
    """PostgREST/Postgres 'column does not exist' (42703 / PGRST204) — i.e. the
    database has not had migration 507 applied yet."""
    msg = str(exc).lower()
    return "42703" in msg or "pgrst204" in msg or (
        "column" in msg and "does not exist" in msg
    ) or ("could not find" in msg and "column" in msg)


def _regrade_422(error_code: str, message: str) -> HTTPException:
    return HTTPException(422, {"error_code": error_code, "message": message})


class RegradeRequestBody(BaseModel):
    """Old shape ``{reason}`` (50-500) or new shape ``{reason_code, note?}``.

    Validated by hand in :func:`_resolve_regrade_reason` so every failure uses
    the ``{"detail": {"error_code", "message"}}`` envelope (RESULTSHEET-0065).
    """

    reason: Optional[str] = None
    reason_code: Optional[str] = None
    note: Optional[str] = None


def _resolve_regrade_reason(body: RegradeRequestBody) -> dict:
    """Return the columns to persist: reason, reason_code, note."""
    has_old = body.reason is not None
    has_new = body.reason_code is not None or body.note is not None
    if has_old == has_new:
        raise _regrade_422(
            "regrade_body_ambiguous",
            "Gửi một trong hai: lý do tự do (reason) hoặc mã lý do (reason_code).",
        )
    if has_old:
        reason = body.reason.strip()
        if not 50 <= len(reason) <= 500:
            raise _regrade_422(
                "regrade_reason_invalid", "Lý do phải từ 50 đến 500 ký tự."
            )
        return {"reason": reason}  # old shape: no new columns, works before 507
    code = body.reason_code
    if code not in REGRADE_REASON_LABELS:
        raise _regrade_422("regrade_reason_invalid", "Mã lý do không hợp lệ.")
    note = (body.note or "").strip() or None
    if note is not None and len(note) > REGRADE_NOTE_MAX:
        raise _regrade_422(
            "regrade_reason_invalid", f"Ghi chú tối đa {REGRADE_NOTE_MAX} ký tự."
        )
    if code == "other" and note is None:
        raise _regrade_422(
            "regrade_reason_invalid", "Chọn \"Khác\" thì cần nhập ghi chú."
        )
    label = REGRADE_REASON_LABELS[code]
    return {
        "reason": f"{label}: {note}" if note else label,
        "reason_code": code,
        "note": note,
    }


def _request_regrade_sync(essay_id: str, student_id: str, reason_cols: dict) -> dict:
    # Ownership + precondition: must be this student's essay AND delivered.
    try:
        er = (
            supabase_admin.table("writing_essays")
            .select("id, status, self_practice_committed")
            .eq("id", essay_id)
            .eq("student_id", student_id)
            .is_("deleted_at", "null")          # soft-deleted → 404 (no regrade request)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        if not writing_self_practice.is_missing_column_error(exc, "self_practice_committed"):
            raise
        er = (
            supabase_admin.table("writing_essays")
            .select("id, status")
            .eq("id", essay_id)
            .eq("student_id", student_id)
            .is_("deleted_at", "null")          # soft-deleted → 404 (no regrade request)
            .limit(1)
            .execute()
        )
    if not er.data or er.data[0].get("self_practice_committed") is False:
        raise HTTPException(404, "Không tìm thấy bài viết.")
    if er.data[0].get("status") != "delivered":
        raise HTTPException(409, "Chỉ có thể yêu cầu chấm lại sau khi bài đã được trả.")

    payload = {
        "essay_id":   essay_id,
        "student_id": student_id,
        **reason_cols,
    }
    try:
        r = supabase_admin.table("essay_regrade_requests").insert(payload).execute()
    except Exception as exc:
        if "reason_code" in payload and _is_undefined_column(exc):
            # Migration 507 is not on this database yet: coded writes stay off.
            logger.warning("[regrade] coded write before migration 507 essay=%s", essay_id)
            raise HTTPException(503, {
                "error_code": "regrade_reason_code_unavailable",
                "message": "Chưa thể gửi lý do theo mã lúc này. Vui lòng thử lại sau.",
            })
        msg = str(exc).lower()
        if "23505" in msg or "duplicate" in msg or "unique" in msg:
            raise HTTPException(409, "Bạn đã gửi yêu cầu chấm lại cho bài này rồi.")
        logger.error("[regrade] insert failed essay=%s: %s", essay_id, exc)
        raise HTTPException(500, "Không gửi được yêu cầu. Vui lòng thử lại.")
    if not r.data:
        raise HTTPException(500, "Không gửi được yêu cầu.")
    # TODO(19.4 email deferred): notify admin of the new regrade request.
    return r.data[0]


@router.post("/essays/{essay_id}/regrade-request")
async def request_regrade(
    essay_id: UUID,
    body: RegradeRequestBody,
    student: dict = Depends(get_current_student),
):
    """Submit a re-grade request on the student's own delivered essay."""
    reason_cols = _resolve_regrade_reason(body)
    return await asyncio.to_thread(
        _request_regrade_sync, str(essay_id), student["id"], reason_cols,
    )


def _get_my_regrade_request_sync(essay_id: str, student_id: str) -> dict:
    full_cols = "id, status, reason, reason_code, note, admin_response, created_at"
    legacy_cols = "id, status, reason, admin_response, created_at"
    r = None
    # One execute site on purpose (sync-in-async guard counts call sites).
    for columns in (full_cols, legacy_cols):
        try:
            r = (
                supabase_admin.table("essay_regrade_requests")
                .select(columns)
                .eq("essay_id", essay_id)
                .eq("student_id", student_id)
                .limit(1)
                .execute()
            )
            break
        except Exception as exc:
            if columns is legacy_cols or not _is_undefined_column(exc):
                raise
    if r is not None and r.data and "reason_code" not in r.data[0]:
        # Pre-507 database: legacy projection, optional fields null.
        r.data[0]["reason_code"] = None
        r.data[0]["note"] = None
    return {"request": r.data[0] if r.data else None}


@router.get("/essays/{essay_id}/regrade-request")
async def get_my_regrade_request(
    essay_id: UUID,
    student: dict = Depends(get_current_student),
):
    """Return this student's regrade request for the essay (or null) so the
    result page can show the right state (button / pending / rejected)."""
    return await asyncio.to_thread(_get_my_regrade_request_sync, str(essay_id), student["id"])


# ── Self-practice Writing (WRITINGSELF-0106 / D-020 Option b) ─────────────────


class SelfPracticeActiveSessionOut(BaseModel):
    session_id: str
    prompt_id: str
    status: str
    word_count: int = Field(ge=0)
    updated_at: Optional[datetime | str] = None


class SelfPracticeQuotaOut(BaseModel):
    limit: int = Field(ge=1)
    used: int = Field(ge=0)
    remaining: int = Field(ge=0)
    quota_date: str
    timezone: Literal["Asia/Saigon"] = "Asia/Saigon"
    reset_at: str


class SelfPracticeEligibilityOut(BaseModel):
    enabled: bool
    eligible: bool
    reason: Optional[str] = None
    limit: int = Field(ge=1)
    used: int = Field(ge=0)
    remaining: int = Field(ge=0)
    quota_date: str
    timezone: Literal["Asia/Saigon"] = "Asia/Saigon"
    reset_at: str
    active_sessions: list[SelfPracticeActiveSessionOut] = Field(default_factory=list)


class SelfPracticePromptOut(BaseModel):
    id: str
    task_type: Optional[str] = None
    title: Optional[str] = None
    prompt_text: Optional[str] = None
    prompt_image_url: Optional[str] = None


class SelfPracticeSessionCreateIn(BaseModel):
    prompt_id: UUID


class SelfPracticeSessionOut(BaseModel):
    reused: Optional[bool] = None
    session_id: str
    prompt_id: str
    status: str
    draft_text: str
    word_count: int = Field(ge=0)
    elapsed_seconds: int = Field(ge=0)
    paste_events: list[dict[str, Any]] = Field(default_factory=list)
    essay_id: Optional[str] = None
    started_at: Optional[datetime | str] = None
    submitted_at: Optional[datetime | str] = None
    updated_at: Optional[datetime | str] = None
    prompt: Optional[SelfPracticePromptOut] = None
    quota: SelfPracticeQuotaOut


class SelfPracticePasteEventIn(BaseModel):
    char_count: int = Field(ge=0)
    timestamp: Optional[str] = None


class SelfPracticeDraftPatchIn(BaseModel):
    draft_text: str = Field(..., max_length=25000)
    elapsed_seconds: Optional[int] = Field(default=None, ge=0, le=86400)
    paste_events: Optional[list[SelfPracticePasteEventIn]] = Field(default=None, max_length=200)


class SelfPracticeDraftPatchOut(BaseModel):
    session_id: str
    word_count: int = Field(ge=0)
    elapsed_seconds: int = Field(ge=0)
    updated_at: Optional[datetime | str] = None


class SelfPracticeSubmitIn(BaseModel):
    essay_text: Optional[str] = Field(default=None, max_length=10000)
    request_id: UUID


class SelfPracticeSubmitReceiptOut(BaseModel):
    session_id: str
    essay_id: str
    job_id: Optional[str] = None
    status: str
    is_flagged: bool = False
    flag_reasons: list[str] = Field(default_factory=list)
    eta_seconds: Optional[int] = None
    message: str
    replayed: bool = False
    quota: SelfPracticeQuotaOut


class SelfPracticeUnfinishedDraftOut(BaseModel):
    session_id: str
    draft_text: str
    word_count: int = Field(ge=0)
    updated_at: Optional[datetime | str] = None
    reason: Literal["prompt_withdrawn", "access_ended"]
    prompt_title: Optional[str] = None


class SelfPracticeUnfinishedDraftsOut(BaseModel):
    drafts: list[SelfPracticeUnfinishedDraftOut] = Field(default_factory=list)


@router.get("/self-practice/unfinished-drafts", response_model=SelfPracticeUnfinishedDraftsOut)
async def list_writing_self_practice_unfinished_drafts(
    response: Response,
    authorization: Optional[str] = Header(default=None),
):
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    return await writing_self_practice.list_unfinished_drafts(
        auth_user, content_window_closed=_content_window_closed
    )


@router.get("/self-practice/eligibility", response_model=SelfPracticeEligibilityOut)
async def get_writing_self_practice_eligibility(
    response: Response,
    authorization: Optional[str] = Header(default=None),
):
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    return await writing_self_practice.get_eligibility(auth_user)


@router.post("/self-practice/sessions", response_model=SelfPracticeSessionOut, responses=MAINTENANCE_RESPONSES)
async def create_or_resume_writing_self_practice_session(
    body: SelfPracticeSessionCreateIn,
    response: Response,
    authorization: Optional[str] = Header(default=None),
):
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    await ablock_new_work_unless_resuming(
        lambda: writing_self_practice.has_active_session_for_prompt_sync(auth_user, str(body.prompt_id))
    )
    return await writing_self_practice.create_or_resume_session(auth_user, str(body.prompt_id))


@router.get("/self-practice/sessions/{session_id}", response_model=SelfPracticeSessionOut)
async def get_writing_self_practice_session(
    session_id: UUID,
    response: Response,
    authorization: Optional[str] = Header(default=None),
):
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    return await writing_self_practice.get_session(auth_user, str(session_id))


@router.patch("/self-practice/sessions/{session_id}/draft", response_model=SelfPracticeDraftPatchOut)
async def save_writing_self_practice_draft(
    session_id: UUID,
    body: SelfPracticeDraftPatchIn,
    response: Response,
    authorization: Optional[str] = Header(default=None),
):
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    return await writing_self_practice.save_draft(
        auth_user,
        str(session_id),
        draft_text=body.draft_text,
        elapsed_seconds=body.elapsed_seconds,
        paste_events=(
            [e.model_dump(exclude_none=True) for e in body.paste_events]
            if body.paste_events is not None
            else None
        ),
    )


@router.post("/self-practice/sessions/{session_id}/submit", response_model=SelfPracticeSubmitReceiptOut)
async def submit_writing_self_practice_session(
    session_id: UUID,
    body: SelfPracticeSubmitIn,
    background_tasks: BackgroundTasks,
    response: Response,
    authorization: Optional[str] = Header(default=None),
):
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    return await writing_self_practice.submit_session(
        auth_user,
        str(session_id),
        essay_text_in=body.essay_text,
        request_id=str(body.request_id),
        background_tasks=background_tasks,
    )


@router.get("/self-practice/sessions/{session_id}/submission", response_model=SelfPracticeSubmitReceiptOut)
async def get_writing_self_practice_submission(
    session_id: UUID,
    background_tasks: BackgroundTasks,
    response: Response,
    request_id: UUID = Query(...),
    authorization: Optional[str] = Header(default=None),
):
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    return await writing_self_practice.get_submission_reconciliation(
        auth_user,
        str(session_id),
        str(request_id),
        background_tasks=background_tasks,
    )
