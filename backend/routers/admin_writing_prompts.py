"""routers/admin_writing_prompts.py — Admin CRUD for the writing
prompts library (Phase 2.3a-1).

Endpoints (all admin-only — `await require_admin(authorization)` at
the top of every handler, matching the pattern in routers/admin.py
and routers/admin_writing.py):

  GET    /admin/writing/prompts            — list (filterable)
  POST   /admin/writing/prompts            — create
  GET    /admin/writing/prompts/{id}       — single
  PATCH  /admin/writing/prompts/{id}       — partial update
  DELETE /admin/writing/prompts/{id}       — soft delete (is_active=false)

Storage: `writing_prompts` table (migration 035). RLS is admin-only at
the DB layer too, but every endpoint enforces app-layer
require_admin() before touching `supabase_admin` (service-role
client) so the auth gate fails fast with a 401/403 rather than a
silent empty result on RLS denial.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
from typing import Optional
from uuid import UUID

from fastapi import (
    APIRouter, BackgroundTasks, File, Header, HTTPException, Query, UploadFile, status,
)
from pydantic import BaseModel, Field

from database import supabase_admin
from models.writing_feedback import PromptImageAnalysis
from services.errors import safe_error
from routers.admin import require_admin
from services import writing_prompt_analysis
from services.errors import (
    find_validation_error, new_ref, redacted_traceback, summarize_validation_error,
)
from services.writing_image_access import attach_signed_image_urls, canonical_image_ref
from services.writing_prompt_image import (
    delete_prompt_image,
    upload_prompt_image,
)

logger = logging.getLogger(__name__)


router = APIRouter(
    prefix="/admin/writing/prompts",
    tags=["admin-writing-prompts"],
)


# ── Request bodies ────────────────────────────────────────────────────

_TASK_TYPE_PATTERN  = r"^(task1_academic|task1_general|task2)$"
_DIFFICULTY_PATTERN = r"^(beginner|intermediate|advanced)$"

_PATCH_NULLABLE_FIELDS = {
    "difficulty",
    "prompt_image_url",
    "prompt_image_public_id",
}
_ANALYSIS_CLEAR_PATCH = {
    "prompt_image_analysis": None,
    "prompt_image_analysis_status": None,
    "prompt_image_analysis_reviewed": False,
    "prompt_image_analysis_model": None,
    "prompt_image_analysis_public_id": None,
    "prompt_image_analysis_error": None,
    "prompt_image_analysis_at": None,
}


class PromptCreate(BaseModel):
    """Required fields for creating a library prompt.  Bounds match
    the migration's CHECK constraints + writing_essays size caps.

    Phase 2.3c-1: `prompt_image_url` + `prompt_image_public_id`
    plumbed for Task 1 Academic charts/diagrams. Both are NULL on
    text-only prompts and the route validates them as one storage pair."""
    task_type:              str = Field(..., pattern=_TASK_TYPE_PATTERN)
    prompt_text:            str = Field(..., min_length=10, max_length=5000)
    title:                  str = Field(..., min_length=2, max_length=200)
    difficulty:             Optional[str] = Field(None, pattern=_DIFFICULTY_PATTERN)
    tags:                   list[str]     = Field(default_factory=list, max_length=20)
    # NOT Optional here, unlike PromptUpdate: create_prompt() serialises the WHOLE
    # model, so a None would be written as an explicit NULL into a NOT NULL column
    # (mig 170) and EVERY prompt creation would fail — including from the current
    # admin page, which does not send this field at all (Codex review, PR #862).
    exam_only:              bool          = Field(
        False,
        description="Dành riêng cho kỳ thi thử — ẩn khỏi ngân hàng đề của học viên (mig 170)",
    )
    # Accepts the signed preview URL from upload-image (stored as its path).
    prompt_image_url:       Optional[str] = Field(None, max_length=2048)
    prompt_image_public_id: Optional[str] = Field(None, max_length=300)


class PromptUpdate(BaseModel):
    """Every field optional — only provided fields are PATCHed.
    `is_active` opens the door to admin un-soft-deleting a prompt
    (DELETE soft-deletes; PATCH with is_active=true restores)."""
    task_type:              Optional[str]       = Field(None, pattern=_TASK_TYPE_PATTERN)
    prompt_text:            Optional[str]       = Field(None, min_length=10, max_length=5000)
    title:                  Optional[str]       = Field(None, min_length=2, max_length=200)
    difficulty:             Optional[str]       = Field(None, pattern=_DIFFICULTY_PATTERN)
    tags:                   Optional[list[str]] = Field(None, max_length=20)
    is_active:              Optional[bool]      = None
    confirm_in_progress:    Optional[bool]      = None
    prompt_image_url:       Optional[str]       = Field(None, max_length=2048)
    prompt_image_public_id: Optional[str]       = Field(None, max_length=300)
    exam_only:              Optional[bool]      = Field(
        None,
        description="Dành riêng cho kỳ thi thử — ẩn khỏi ngân hàng đề của học viên (mig 170)",
    )
    expected_prompt_text:   Optional[str]       = Field(
        None,
        max_length=5000,
        description="Mục 1260: bản prompt_text lúc mở hộp; khác bản hiện tại sẽ trả 409.",
    )


class UploadImageResponse(BaseModel):
    """Response shape for `POST .../upload-image`. `url` is a short-lived
    signed preview URL (create/PATCH store it as its object path); `public_id`
    is the storage path persisted into `prompt_image_public_id`. Published
    objects are retained as immutable grading evidence; only unattached
    uploads may be discarded. `width`/`height` are null — we don't decode
    dimensions server-side (no Pillow dependency)."""
    url:       str
    public_id: str
    width:     Optional[int] = None
    height:    Optional[int] = None


class DiscardImageRequest(BaseModel):
    public_id: str = Field(..., min_length=9, max_length=300)


# ── Endpoints ─────────────────────────────────────────────────────────


@router.get("")
async def list_prompts(
    task_type:    Optional[str]  = Query(default=None, pattern=_TASK_TYPE_PATTERN),
    difficulty:   Optional[str]  = Query(default=None, pattern=_DIFFICULTY_PATTERN),
    is_active:    Optional[bool] = Query(default=True),
    limit:        int            = Query(default=200, ge=1, le=500),
    authorization: str | None    = Header(None),
):
    """List prompts, newest first.  `is_active=true` by default so
    soft-deleted rows don't pollute the admin UI; pass
    `is_active=false` to inspect deactivated rows for restore."""
    await require_admin(authorization)

    return await asyncio.to_thread(
        _list_prompts_sync, task_type, difficulty, is_active, limit,
    )


def _list_prompts_sync(
    task_type: Optional[str],
    difficulty: Optional[str],
    is_active: Optional[bool],
    limit: int,
):
    q = (
        supabase_admin.table("writing_prompts")
        .select("*")
        .order("created_at", desc=True)
        .limit(limit)
    )
    if task_type:
        q = q.eq("task_type", task_type)
    if difficulty:
        q = q.eq("difficulty", difficulty)
    if is_active is not None:
        q = q.eq("is_active", is_active)

    r = q.execute()
    prompts = r.data or []
    attach_signed_image_urls(prompts)
    return {"prompts": prompts}


def _maybe_trigger_analysis(
    prompt_row: dict,
    dispatches: list,
    *,
    requested_by: str,
    trigger: str,
) -> None:
    """Kick off answer-key extraction when a task1_academic prompt's chart is new
    or replaced (image public_id != the one the analysis was derived from). Sets
    status='pending' synchronously so the UI reflects it immediately, then queues
    the vision extraction on ``dispatches`` for _run_prompt_write to start."""
    if not writing_prompt_analysis.image_needs_analysis(prompt_row):
        return
    pid = prompt_row["id"]
    pending_token = writing_prompt_analysis.mark_analysis_pending(
        pid, prompt_row["prompt_image_public_id"],
    )
    if pending_token is None:
        return
    dispatches.append((pid, pending_token, requested_by, trigger))


async def _run_prompt_write(background_tasks: BackgroundTasks, fn, *args):
    """Run the sync write ``fn(*args, dispatches)`` in a worker thread, then start
    every extraction it marked 'pending'.

    PC-J482: the thread cannot be interrupted, so a request cancelled while it
    waits still gets 'pending' written, and a cancelled request never runs its
    BackgroundTasks. On cancel, wait for the thread, start the extractions on
    tasks this module owns, then re-raise.

    PC-J533: an error response never runs BackgroundTasks either, so when ``fn``
    raises after marking 'pending' the extractions start the same way and the
    error is re-raised unchanged. Each run is bound to its pending token, so a
    newer request's 'pending' is never touched by it."""
    dispatches: list = []
    work = asyncio.ensure_future(asyncio.to_thread(fn, *args, dispatches))
    try:
        result = await asyncio.shield(work)
    except asyncio.CancelledError:
        # asyncio.wait never cancels ``work``; a repeated cancel only restarts it.
        while not work.done():
            with contextlib.suppress(asyncio.CancelledError):
                await asyncio.wait({work})
        if not work.cancelled():
            exc = work.exception()
            if exc is not None:
                validation_error = find_validation_error(exc)
                if validation_error is not None:
                    logger.error(
                        "[writing-prompts] write failed after request cancellation ref=%s type=%s: %s\n%s",
                        new_ref(), type(exc).__name__,
                        summarize_validation_error(validation_error), redacted_traceback(exc),
                    )
                else:
                    logger.error(
                        "[writing-prompts] write failed after request cancellation ref=%s",
                        new_ref(), exc_info=(type(exc), exc, exc.__traceback__),
                    )
            for dispatch in dispatches:
                _dispatch_owned_analysis(*dispatch)
        raise
    except Exception:
        for dispatch in dispatches:
            _dispatch_owned_analysis(*dispatch)
        raise
    for prompt_id, pending_token, requested_by, trigger in dispatches:
        background_tasks.add_task(
            writing_prompt_analysis.run_and_store_analysis, prompt_id, pending_token,
            requested_by=requested_by, trigger=trigger,
        )
    return result


# Strong references to the extractions of cancelled or failed requests until they end.
_owned_analysis_runs: set = set()


def _dispatch_owned_analysis(
    prompt_id: str, pending_token: str, requested_by: str, trigger: str,
) -> None:
    async def _run() -> None:
        try:
            await writing_prompt_analysis.run_and_store_analysis(
                prompt_id, pending_token, requested_by=requested_by, trigger=trigger,
            )
        except Exception:  # same as a crashed BackgroundTask
            logger.exception("[prompt-analysis] owned dispatch failed prompt=%s", prompt_id)

    task = asyncio.create_task(_run())
    _owned_analysis_runs.add(task)
    task.add_done_callback(_owned_analysis_runs.discard)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_prompt(
    body: PromptCreate,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(None),
):
    """Create a new library prompt.  `created_by` is auto-stamped to
    the calling admin's user_id. For a task1_academic prompt with an image,
    schedules answer-key extraction (docs/WRITING_TASK1_ANALYSIS_SPEC.md)."""
    admin = await require_admin(authorization)

    return await _run_prompt_write(background_tasks, _create_prompt_sync, body, admin)


def _create_prompt_sync(body: PromptCreate, admin: dict, dispatches: list):
    payload = body.model_dump()
    payload["prompt_image_url"] = canonical_image_ref(payload.get("prompt_image_url"))
    image_url = payload.get("prompt_image_url")
    public_id = payload.get("prompt_image_public_id")
    if bool(image_url) != bool(public_id):
        raise HTTPException(
            422,
            "prompt_image_url and prompt_image_public_id must both be set or both be null",
        )
    if body.task_type != "task1_academic" and (image_url or public_id):
        raise HTTPException(422, "Only Task 1 Academic prompts can have an image")
    payload["created_by"] = admin["id"]

    r = supabase_admin.table("writing_prompts").insert(payload).execute()
    if not r.data:
        raise HTTPException(500, "Failed to create prompt")
    _maybe_trigger_analysis(
        r.data[0], dispatches, requested_by=admin["id"], trigger="create",
    )
    out = dict(r.data[0])
    attach_signed_image_urls([out])
    return out


# Image upload — declared BEFORE the `{prompt_id}` parametric routes
# so FastAPI's path matcher doesn't try to read "upload-image" as a
# UUID and 422 the request.
@router.post(
    "/upload-image",
    response_model=UploadImageResponse,
    status_code=status.HTTP_201_CREATED,
)
async def upload_image(
    file: UploadFile = File(...),
    authorization: str | None = Header(None),
):
    """Upload one image to Supabase Storage, return its `url` +
    `public_id` (the storage path).

    The admin UI then stashes both values in hidden form fields and
    sends them through the next prompt create/PATCH — image upload
    and prompt write are intentionally decoupled so a re-typed title
    doesn't re-upload the file, and a failed upload doesn't leave
    a half-formed prompt row behind.

    Validation:
      • Content-Type must start with `image/` (rejects .txt / .pdf
        before reading the body).
      • Magic-byte sniff (PNG/JPG/WebP) + size cap (5MB) enforced
        server-side in `writing_prompt_image.upload_prompt_image`.

    Failure modes:
      • Oversize / empty / unsupported-format → 400 with the exact
        ValueError message.
      • Storage error (e.g. the `writing-images` bucket doesn't exist
        yet — a one-time Supabase dashboard step) → 500, with the REAL
        exception logged server-side (incl. traceback) for diagnosis.
    """
    await require_admin(authorization)

    if not file.content_type or not file.content_type.startswith("image/"):
        from services.storage_limits import upload_error
        raise upload_error("writing-images", 415)

    file_bytes = await file.read()

    try:
        result = await asyncio.to_thread(
            upload_prompt_image, file_bytes, filename_hint=file.filename,
        )
    except HTTPException:
        raise
    except ValueError as exc:
        from services.writing_prompt_image import ImageUploadError
        if isinstance(exc, ImageUploadError):
            raise exc.http_error from exc
        raise HTTPException(400, str(exc))
    except Exception as exc:
        # Don't swallow the real cause — log it (with traceback) so an
        # operational failure (missing bucket, RLS, network) is
        # diagnosable, then return a friendly 500 to the user.
        logger.error("upload_image endpoint failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Upload failed. Please try again.")

    return result


@router.post("/discard-image")
async def discard_unattached_image(
    body: DiscardImageRequest,
    authorization: str | None = Header(None),
):
    """Best-effort cleanup for an upload whose following prompt write failed.

    Only paths minted by ``upload_prompt_image`` are accepted. This endpoint is
    deliberately not a general-purpose storage delete surface.
    """
    await require_admin(authorization)

    return await asyncio.to_thread(_discard_unattached_image_sync, body)


def _discard_unattached_image_sync(body: DiscardImageRequest):
    if not body.public_id.startswith("prompts/"):
        raise HTTPException(400, "Invalid prompt image path")
    referenced = (
        supabase_admin.table("writing_prompts")
        .select("id")
        .eq("prompt_image_public_id", body.public_id)
        .limit(1)
        .execute()
    )
    if referenced.data:
        raise HTTPException(409, "Prompt image is still referenced")
    deleted = delete_prompt_image(body.public_id)
    return {"discarded": deleted, "public_id": body.public_id}


@router.get("/{prompt_id}")
async def get_prompt(
    prompt_id: UUID,
    authorization: str | None = Header(None),
):
    """Fetch one prompt by id.  404 if missing or soft-deleted."""
    await require_admin(authorization)

    return await asyncio.to_thread(_get_prompt_sync, prompt_id)


def _get_prompt_sync(prompt_id: UUID):
    r = (
        supabase_admin.table("writing_prompts")
        .select("*")
        .eq("id", str(prompt_id))
        .limit(1)
        .execute()
    )
    if not r.data:
        raise HTTPException(404, "Prompt not found")
    prompt = dict(r.data[0])
    attach_signed_image_urls([prompt])
    return prompt


@router.patch("/{prompt_id}")
async def update_prompt(
    prompt_id: UUID,
    body:      PromptUpdate,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(None),
):
    """Partial update.  Only fields present in the request body are
    written; all others stay untouched. If the image changed, re-schedules
    answer-key extraction (and the prior analysis is re-reviewed)."""
    admin = await require_admin(authorization)

    return await _run_prompt_write(
        background_tasks, _update_prompt_sync, prompt_id, body, admin,
    )


def _update_prompt_sync(
    prompt_id: UUID,
    body: PromptUpdate,
    admin: dict,
    dispatches: list,
):
    # `exclude_unset=True` distinguishes an omitted field from an explicit
    # JSON null. Difficulty and image columns are nullable by contract; all
    # other fields reject null rather than silently pretending no change was
    # requested.
    patch = body.model_dump(exclude_unset=True)
    has_expected_text = "expected_prompt_text" in patch
    expected_prompt_text = patch.pop("expected_prompt_text", None)
    confirm_in_progress = bool(patch.pop("confirm_in_progress", False))
    if not patch:
        raise HTTPException(400, "No fields to update")
    check_prompt_text = has_expected_text and "prompt_text" in patch and expected_prompt_text is not None
    if "prompt_image_url" in patch:
        patch["prompt_image_url"] = canonical_image_ref(patch["prompt_image_url"])
    invalid_nulls = sorted(
        key for key, value in patch.items()
        if value is None and key not in _PATCH_NULLABLE_FIELDS
    )
    if invalid_nulls:
        raise HTTPException(
            422,
            f"Fields cannot be null: {', '.join(invalid_nulls)}",
        )
    if patch.get("exam_only") is False:
        from services import mock_exam_service
        try:
            mock_exam_service.assert_can_unreserve("writing", prompt_id)
        except mock_exam_service.SittingConflictError as e:
            raise HTTPException(409, str(e))
        except mock_exam_service.MockExamError as e:
            raise safe_error(
                e, status_code=503, error_code="prompt_unreserve_check_failed",
                message="Chưa kiểm tra được đề này có đang dùng cho kỳ thi nào không, nên chưa đổi. Bạn thử lại sau giây lát.",
                context="admin_writing_prompts.update_prompt",
            )

    conflict_msg = "Nội dung này vừa được sửa ở nơi khác. Chép phần bạn đang viết rồi mở lại để xem bản mới."
    base_patch = dict(patch)
    image_contract_touched = bool({
        "task_type", "prompt_image_url", "prompt_image_public_id",
    } & base_patch.keys())
    content_touched = bool(image_contract_touched or "prompt_text" in base_patch)
    max_attempts = 2 if check_prompt_text else 1
    r = None
    image_changed = False
    first_image_identity = None
    for attempt in range(max_attempts):
        patch = dict(base_patch)
        old_public_id = None
        current = None
        server_updated_at = None
        if content_touched or check_prompt_text:
            cols = "id, task_type, prompt_image_url, prompt_image_public_id, prompt_image_analysis_public_id"
            if content_touched or check_prompt_text:
                cols += ", prompt_text"
            if check_prompt_text:
                cols += ", updated_at"
            existing = (
                supabase_admin.table("writing_prompts")
                .select(cols)
                .eq("id", str(prompt_id))
                .limit(1)
                .execute()
            )
            if not existing.data:
                raise HTTPException(404, "Prompt not found")
            current = existing.data[0]
            if check_prompt_text:
                # The admin page trims the text it loads, so blank edges are not a change.
                if (current.get("prompt_text") or "").strip() != expected_prompt_text.strip():
                    raise HTTPException(409, conflict_msg)
                server_updated_at = current.get("updated_at")
            if attempt == 0 and content_touched:
                from services.writing_prompt_guard import check_prompt_edit_in_use
                check_prompt_edit_in_use(
                    supabase_admin,
                    str(prompt_id),
                    current,
                    patch,
                    confirm_in_progress=confirm_in_progress,
                )
            if image_contract_touched:
                old_public_id = current.get("prompt_image_public_id")
                image_identity = (current.get("task_type"), old_public_id)
                if attempt == 0:
                    first_image_identity = image_identity
                elif image_identity != first_image_identity:
                    # The retry is for unrelated writes (visibility, analysis), never
                    # for a chart another admin replaced in between.
                    raise HTTPException(409, "Prompt changed; reload before saving")
                next_task_type = patch.get("task_type", current.get("task_type"))
                next_image_url = patch.get("prompt_image_url", current.get("prompt_image_url"))
                next_public_id = patch.get(
                    "prompt_image_public_id", current.get("prompt_image_public_id")
                )

                # Images are meaningful only for Task 1 Academic and the URL/storage
                # path must move as one pair. Switching task type intentionally clears
                # the old asset instead of retaining a hidden chart.
                if next_task_type != "task1_academic":
                    next_image_url = None
                    next_public_id = None
                    patch["prompt_image_url"] = None
                    patch["prompt_image_public_id"] = None
                elif bool(next_image_url) != bool(next_public_id):
                    raise HTTPException(
                        422,
                        "prompt_image_url and prompt_image_public_id must both be set or both be null",
                    )

                image_changed = (
                    canonical_image_ref(next_image_url)
                    != canonical_image_ref(current.get("prompt_image_url"))
                    or next_public_id != old_public_id
                    or next_task_type != current.get("task_type")
                )
                if image_changed:
                    patch.update(_ANALYSIS_CLEAR_PATCH)

        update_query = (
            supabase_admin.table("writing_prompts")
            .update(patch)
            .eq("id", str(prompt_id))
        )
        if image_contract_touched and current is not None:
            update_query = update_query.eq("task_type", current.get("task_type"))
            update_query = (
                update_query.is_("prompt_image_public_id", "null")
                if old_public_id is None
                else update_query.eq("prompt_image_public_id", old_public_id)
            )
        if check_prompt_text and server_updated_at is not None:
            update_query = update_query.eq("updated_at", server_updated_at)
        r = update_query.execute()
        if r.data:
            break
        if attempt + 1 < max_attempts:
            continue
        if check_prompt_text:
            raise HTTPException(409, conflict_msg)
        if image_contract_touched:
            raise HTTPException(409, "Prompt changed; reload before saving")
        raise HTTPException(404, "Prompt not found")
    # Never delete an object that has been published on a prompt. Essay rows
    # snapshot the image ref, and an in-flight submission may persist that
    # snapshot after this update commits. Storage cleanup cannot prove the
    # absence of that race atomically, so published chart objects are immutable
    # grading evidence. The discard endpoint remains limited to uploads that
    # were never attached to a prompt.
    # Only a chart identity change auto-triggers extraction. A title/tag edit
    # while an analysis is pending must not start a duplicate model call.
    if image_changed:
        _maybe_trigger_analysis(
            r.data[0], dispatches, requested_by=admin["id"], trigger="update",
        )
    out = dict(r.data[0])
    attach_signed_image_urls([out])
    return out


class PromptAnalysisReview(BaseModel):
    """Admin approval of a Task 1 answer key. `analysis` is the (possibly
    hand-edited) facts, validated against the same schema the extractor emits."""
    analysis: PromptImageAnalysis
    reviewed: bool = True
    expected_image_public_id: str = Field(
        ...,
        min_length=1,
        max_length=300,
        description="Optimistic-concurrency fingerprint for the chart being reviewed.",
    )


@router.post("/{prompt_id}/reanalyze", status_code=status.HTTP_202_ACCEPTED)
async def reanalyze_prompt_image(
    prompt_id: UUID,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(None),
):
    """Manually (re)run answer-key extraction for a task1_academic prompt — the
    recovery path for a 'failed' analysis, or to refresh after a prompt edit.
    Un-reviews the current analysis until the new run is approved."""
    admin = await require_admin(authorization)

    return await _run_prompt_write(
        background_tasks, _reanalyze_prompt_image_sync, prompt_id, admin,
    )


def _reanalyze_prompt_image_sync(
    prompt_id: UUID,
    admin: dict,
    dispatches: list,
):
    row = (
        supabase_admin.table("writing_prompts")
        .select("id, task_type, prompt_image_url, prompt_image_public_id")
        .eq("id", str(prompt_id)).limit(1).execute()
    ).data
    if not row:
        raise HTTPException(404, "Prompt not found")
    p = row[0]
    if p.get("task_type") != "task1_academic" or not p.get("prompt_image_url"):
        raise HTTPException(
            400, "Chỉ đề Task 1 Academic có hình mới phân tích được.",
        )

    pending_token = writing_prompt_analysis.mark_analysis_pending(
        str(prompt_id), p["prompt_image_public_id"],
    )
    if pending_token is None:
        raise HTTPException(409, "Prompt image changed; reload before re-analyzing")
    dispatches.append((str(prompt_id), pending_token, admin["id"], "reanalyze"))
    return {"status": "pending", "prompt_id": str(prompt_id)}


@router.patch("/{prompt_id}/analysis")
async def review_prompt_analysis(
    prompt_id: UUID,
    body: PromptAnalysisReview,
    authorization: str | None = Header(None),
):
    """Save the admin-reviewed answer key. Approving (`reviewed=true`) is the
    gate that lets these facts anchor grading — un-reviewed AI extraction never
    grades. Sets status='ready' since approved content is, by definition, ready."""
    await require_admin(authorization)

    return await asyncio.to_thread(_review_prompt_analysis_sync, prompt_id, body)


def _review_prompt_analysis_sync(prompt_id: UUID, body: PromptAnalysisReview):
    existing = (
        supabase_admin.table("writing_prompts")
        .select(
            "id, task_type, prompt_image_url, prompt_image_public_id, "
            "prompt_image_analysis_status"
        )
        .eq("id", str(prompt_id))
        .limit(1)
        .execute()
    )
    if not existing.data:
        raise HTTPException(404, "Prompt not found")
    prompt = existing.data[0]
    if prompt.get("task_type") != "task1_academic" or not prompt.get("prompt_image_url"):
        raise HTTPException(409, "Prompt no longer has a Task 1 Academic image")
    if body.expected_image_public_id != prompt.get("prompt_image_public_id"):
        raise HTTPException(409, "Prompt image changed; reload the answer key before saving")
    if prompt.get("prompt_image_analysis_status") == "pending":
        raise HTTPException(409, "Image analysis is still pending; wait before reviewing")

    update_query = (
        supabase_admin.table("writing_prompts")
        .update({
            "prompt_image_analysis":          body.analysis.model_dump(),
            "prompt_image_analysis_reviewed": body.reviewed,
            "prompt_image_analysis_status":   "ready",
            "prompt_image_analysis_error":    None,
            "prompt_image_analysis_public_id": body.expected_image_public_id,
        })
        .eq("id", str(prompt_id))
    )
    # Same states the pending check above admits: NULL (never analysed),
    # ready, failed. Not `.neq("pending")` — SQL `<>` drops NULL rows.
    update_query = update_query.eq(
        "prompt_image_public_id", body.expected_image_public_id
    ).or_(
        "prompt_image_analysis_status.is.null,"
        "prompt_image_analysis_status.in.(ready,failed)"
    )
    r = update_query.execute()
    if not r.data:
        raise HTTPException(409, "Prompt image changed; reload the answer key before saving")
    out = dict(r.data[0])
    attach_signed_image_urls([out])
    return out


@router.delete("/{prompt_id}")
async def soft_delete_prompt(
    prompt_id: UUID,
    authorization: str | None = Header(None),
):
    """Soft delete — flips `is_active` to false rather than removing the row.

    Archiving only hides the prompt from the assignment library; its chart
    image and reviewed answer key remain intact so in-flight assignments and
    mock exam sittings keep working. PATCH with is_active=true to restore for
    immediate reuse."""
    await require_admin(authorization)

    return await asyncio.to_thread(_soft_delete_prompt_sync, prompt_id)


def _soft_delete_prompt_sync(prompt_id: UUID):
    r = (
        supabase_admin.table("writing_prompts")
        .update({"is_active": False})
        .eq("id", str(prompt_id))
        .execute()
    )
    if not r.data:
        raise HTTPException(404, "Prompt not found")

    return {"message": "Prompt deactivated", "prompt_id": str(prompt_id)}
