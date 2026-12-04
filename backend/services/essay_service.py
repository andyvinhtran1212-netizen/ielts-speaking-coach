"""services/essay_service.py — Essay submission + async grading orchestration
(Sprint W2 Phase 2).

Responsibilities:
  • create_essay_with_job — insert writing_essays + writing_jobs rows and
    return enough info for the caller to schedule the BG task.
  • _bg_grade_essay — async BG task that runs the Gemini grader and writes
    writing_feedback. Failure modes mark essay+job as failed and store
    error_message; in-task retry is handled inside the grader (3 attempts
    with exponential backoff) per Sprint W2 Q1 (Option A).
  • list_essays / get_essay_with_feedback — read paths for admin UI.
  • estimate_eta_seconds — lookup table for level/model combos.

Phase 1 admin-only: callers come from /admin/writing/* routes which gate
with require_admin. Uses service-role `supabase_admin`.
"""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Iterable, Optional

from fastapi import HTTPException
from sqlalchemy import text as sa_text
from sqlalchemy.ext.asyncio import AsyncEngine

from config import settings
from database import supabase_admin
from services.async_pg_engine import create_asyncpg_engine
from models.writing_feedback import (
    GraderConfig,
    GradingResult,
    GradingTier,
    WritingFeedback,
    validate_level_coverage,
)
from services.gemini_writing_grader import (
    AISafetyBlockError,
    APIRetryFailedError,
    InvalidJSONError,
    get_grader,
    summary_flags_missing_image,
)
from services.writing_feedback_grounding import UngroundedWritingFeedbackError
from services.writing_image_access import attach_signed_image_urls, canonical_image_ref
from services.writing_history import (
    get_band_trajectory,
    get_recurring_patterns,
    get_sentence_structure_history,
)
from services.band_rounding import overall_from_criteria
from services.errors import clip_user_value
from services.writing_band_consistency import align_overall_band_feedback
from services.mistake_authenticity import drop_noncorrection_mistakes
from services.class_membership_service import active_student_ids_for_cohort
from services.core_attempt_outcomes import observe_writing_background, observe_writing_batch
from services.core_writing_observation import note_writing_mutation
from services.errors import summarize_validation_error
from services import writing_assignment_status_sync
from services import credits

logger = logging.getLogger(__name__)


# ── ETA lookup (Sprint W2 Q2) ────────────────────────────────────────
# Keys are (analysis_level, selected_model). Default 60s when not listed.

_ETA_TABLE: dict[tuple[int, str], int] = {
    (1, "gemini-2.5-flash"): 15,
    (3, "gemini-2.5-pro"):   45,
    (5, "gemini-2.5-pro"):   90,
    # Sprint W-MM step 0 — Gemini 3.5 Flash (observation). Flash-class speed;
    # estimate between Flash and Pro across levels.
    (1, "gemini-3.5-flash"): 15,
    (3, "gemini-3.5-flash"): 30,
    (5, "gemini-3.5-flash"): 55,
    (1, "gemini-3.8-flash"): 15,
    (3, "gemini-3.8-flash"): 30,
    (5, "gemini-3.8-flash"): 55,
}
_ETA_DEFAULT_SECONDS = 60


def estimate_eta_seconds(
    *,
    analysis_level: int,
    selected_model: str,
    grading_tier: str = "standard",
) -> int:
    """Lookup grading-time estimate for (level, model, tier). Used for
    client polling UX — not authoritative.

    Sprint 2.7b: Deep tier overrides the (level, model) table. Deep
    runs three sequential Gemini calls; the per-pass timeouts are
    90 / 90 / 180s, so a generous estimate for the polling client
    is ~3 minutes (180s). Standard tier behaviour unchanged.
    """
    if grading_tier == "deep":
        return 240  # ~4 min — covers all three passes plus margin
    return _ETA_TABLE.get((analysis_level, selected_model), _ETA_DEFAULT_SECONDS)


def default_grading_model(level: int) -> str:
    """Multi-model P1-A — the default grading model for a student-submitted
    essay at `level`. With WRITING_LEVEL_AWARE_MODEL on, L1..WRITING_FLASH_MAX_LEVEL
    use WRITING_FLASH_MODEL (3.8 by default, 3.5 for rollback); deeper levels
    keep gemini-2.5-pro. Flag off ⇒ always Pro.
    Kill-switch via env WRITING_LEVEL_AWARE_MODEL=false (settings load at
    process start, so the Railway var change restarts the service to apply it).
    Admin-picked models bypass this (admins pass selected_model explicitly)."""
    if settings.WRITING_LEVEL_AWARE_MODEL and level <= settings.WRITING_FLASH_MAX_LEVEL:
        return settings.WRITING_FLASH_MODEL or "gemini-3.8-flash"
    return "gemini-2.5-pro"


# ── Grading reliability: attempts, fallback, requeue (Sprint W-MM) ────

# Backoff between job-level requeues (the grader already does sub-second
# exponential backoff for its in-call MAX_RETRIES; this is the coarser
# gap before a whole new attempt). Kept short — << the reaper interval so
# a requeued job claims 'running' long before the next sweep.
_JOB_REQUEUE_BACKOFF_S = 3.0


def _model_for_attempt(primary_model: str, attempt_no: int, max_attempts: int) -> str:
    """Which model grades job-level attempt `attempt_no` (1-based).

    Attempts 1..max-1 use the primary (configured/level-aware) model — most
    grading failures are transient infra, not model-specific, so re-rolling the
    same model is the cheapest correct retry. The FINAL attempt switches to
    WRITING_FALLBACK_MODEL (a different, reliable model) so a model/region-
    specific failure can still deliver *a* result — continuity over marginal
    quality (the fallback may drop higher-level sections; validate_level_coverage
    only warns, a partial grade beats an essay stuck in 'grading' forever).
    Disabled / fallback == primary ⇒ always the primary model."""
    if (
        settings.WRITING_GRADING_FALLBACK_ENABLED
        and attempt_no >= max_attempts
        and settings.WRITING_FALLBACK_MODEL
        and settings.WRITING_FALLBACK_MODEL != primary_model
    ):
        return settings.WRITING_FALLBACK_MODEL
    return primary_model


def _grading_provenance(job_id: str, requested_model: str, attempt_model: str,
                        result: GradingResult) -> dict:
    """writing_feedback.provenance for an AI run (PC-J164).

    ``job_id`` keeps the idempotent-persist lookup and the admin cost
    reconciliation working. ``requested_model`` is writing_essays.selected_model,
    ``attempt_model`` what this job attempt asked the grader for (differs on the
    final-attempt fallback), ``model_used`` the model whose answer was served
    (Claude when the Anthropic-primary attempt served it). ``ai_attempts`` lists
    every provider call; result.cost_usd is their total. A result without an
    attempt log (a test double) records an empty one rather than failing.
    ``cost_incomplete`` (PC-J218) is added only when cost_usd misses a billed
    call; ai_usage_logs remains the reconciliation source."""
    attempts = list(getattr(result, "grading_attempts", None) or [])
    provenance = {
        "job_id": job_id,
        "requested_model": requested_model,
        "attempt_model": attempt_model,
        "model_used": result.model_used,
        "ai_attempt_count": len(attempts),
        "rejected_attempt_count": sum(1 for a in attempts if not a.get("served")),
        "ai_attempts": attempts,
    }
    if getattr(result, "cost_incomplete", False) is True:
        provenance["cost_incomplete"] = True
        provenance["unpriced_models"] = list(result.unpriced_models)
    return provenance


def _record_attempt_failure(
    job_id: str, *, attempt_no: int, model: str, kind: str, exc: Exception,
) -> None:
    """APPEND (never overwrite) a per-attempt failure record to
    writing_jobs.error_log, so the full per-essay grading-failure history is
    queryable for later tuning (per-model failure rates → fallback policy).
    Best-effort; never raises."""
    entry = {
        "attempt": attempt_no, "model": model, "kind": kind,
        "message": str(exc)[:500], "at": _now(),
    }
    try:
        cur = (
            supabase_admin.table("writing_jobs")
            .select("error_log").eq("id", job_id).limit(1).execute()
        ).data
        log = (cur[0].get("error_log") if cur else None) or []
        if not isinstance(log, list):
            log = []
        log.append(entry)
        supabase_admin.table("writing_jobs").update(
            {"error_log": log}
        ).eq("id", job_id).execute()
    except Exception as inner:  # noqa: BLE001 — telemetry must not break grading
        logger.error("[grade job=%s] error_log append failed: %s", job_id, inner)


def _owns_job(job_id: str, attempt_no: int) -> bool:
    """Lease check — True iff this worker still legitimately owns the job, i.e.
    the job is still 'running' AND no newer attempt has advanced attempt_count
    beyond `attempt_no`.

    A grader call has no wall-clock timeout, so a worker can still be running when
    the reaper intervenes. The reaper signals takeover in TWO ways that this guard
    must both catch:
      • it advances the lease — a requeued retry claims 'running' and bumps
        attempt_count past this worker's (caught by the attempt_count test); and
      • it flips the job OUT of 'running' — to 'queued' (requeue, before the retry
        starts) or 'failed' (attempts exhausted) — WITHOUT touching attempt_count
        (caught by the status test). Without the status test, a merely-timed-out
        (not dead) worker would still read attempt_count <= attempt_no in the
        window before a retry claims, and could persist over the authoritative
        recovery path.

    A superseded worker must NOT persist (a feedback version on success, or
    'failed' on failure) — that would clobber the recovery outcome. Gating every
    terminal write here makes the recovery path authoritative.

    attempt_count uses <= (not ==): this worker set attempt_count to its own
    attempt_no at claim time, so a greater value can only be a newer attempt.
    Best-effort: on read failure returns True — don't drop a fresh grade over a
    transient read blip (the requeue/reaper path backstops)."""
    try:
        r = (
            supabase_admin.table("writing_jobs")
            .select("attempt_count, status").eq("id", job_id).limit(1).execute()
        ).data
        if not r:
            return True
        row = r[0]
        if row.get("status") != "running":
            return False                      # reaper flipped it to queued/failed
        return int(row.get("attempt_count") or 0) <= attempt_no
    except Exception:  # noqa: BLE001
        return True


def _schedule_requeue(
    essay_id: str, job_id: str, *, delay: float, restore_status: str | None,
) -> None:
    """Fire-and-forget a backed-off re-run of the BG grader (same job row, so the
    attempt counter keeps climbing toward the fallback threshold). Split out as a
    seam so tests can assert requeue intent without scheduling a real task."""
    async def _run() -> None:
        try:
            await asyncio.sleep(delay)
            await _bg_grade_essay(
                essay_id, job_id, restore_status_on_fail=restore_status,
            )
        except Exception:  # noqa: BLE001 — a requeue crash must not kill the loop
            logger.exception("[grade %s] requeue run failed", essay_id)
    asyncio.create_task(_run())


async def _handle_grade_failure(
    essay_id: str, job_id: str, exc: Exception, *,
    kind: str, attempt_no: int, max_attempts: int, model: str,
    restore_status: str | None,
) -> None:
    """Job-level failure policy for a TRANSIENT/HARD grading failure (not a
    safety block). Records the attempt, then either requeues (attempts remain —
    the next attempt may switch to the fallback model) or marks terminal-failed
    (exhausted) so the admin UI stops showing a perpetual 'đang chấm'."""
    # Lease guard — a superseded (reaper-requeued) worker must not record/requeue/
    # terminal-fail: that would clobber the authoritative retry's outcome.
    if not _owns_job(job_id, attempt_no):
        logger.warning(
            "[grade %s] attempt %d superseded by a newer attempt — abandoning failure",
            essay_id, attempt_no,
        )
        return
    _record_attempt_failure(job_id, attempt_no=attempt_no, model=model, kind=kind, exc=exc)
    if attempt_no < max_attempts:
        logger.warning(
            "[grade %s] attempt %d/%d failed (%s) — requeueing",
            essay_id, attempt_no, max_attempts, kind,
        )
        # Keep the essay in-flight ('grading') from the user's view; reset the
        # job to 'queued' and bump started_at so the reaper's staleness window
        # restarts (no double-requeue during the backoff). Best-effort: if this
        # write itself fails, the reaper will still recover the job later — a
        # failure here must never escape the BG task.
        try:
            supabase_admin.table("writing_jobs").update(
                {"status": "queued", "started_at": _now()}
            ).eq("id", job_id).execute()
            _schedule_requeue(
                essay_id, job_id,
                delay=_JOB_REQUEUE_BACKOFF_S * (2 ** (attempt_no - 1)),
                restore_status=restore_status,
            )
        except Exception as inner:  # noqa: BLE001
            logger.error("[grade %s] requeue write failed (reaper will retry): %s",
                         essay_id, inner)
    else:
        logger.error(
            "[grade %s] attempt %d/%d failed (%s) — attempts exhausted, terminal",
            essay_id, attempt_no, max_attempts, kind,
        )
        _mark_failed(essay_id, job_id, exc, kind=kind, restore_status=restore_status)


# ── Helpers ──────────────────────────────────────────────────────────

def _now() -> str:
    """ISO-8601 UTC timestamp, matching CLAUDE.md guidance."""
    return datetime.now(timezone.utc).isoformat()


def _word_count(text: str) -> int:
    return len(text.split())


def _ensure_student_exists(student_id: str) -> None:
    r = (
        supabase_admin.table("students")
        .select("id")
        .eq("id", student_id)
        .limit(1)
        .execute()
    )
    if not r.data:
        raise HTTPException(404, f"Student not found: {student_id}")


# ── Submission ───────────────────────────────────────────────────────


# Keys recognised by `create_essay_row_only` beyond the core six. Callers
# (notably the student submit path's flagged branch) pass these through
# the same `data` dict to avoid plumbing N kwargs.
_OPTIONAL_ESSAY_FIELDS = (
    "is_flagged",
    "flag_reasons",
    "flagged_at",
    "delivered_at",
    "error_message",
    "paste_events",
    "suspicious_paste",
    # Reviewed Task 1 answer-key snapshot (mirrors prompt_image_url). Copied
    # through only when present (None → column default null).
    "prompt_image_analysis",
    # Non-null for a promoted 4-skill mock Writing essay (mig 148) — lets the
    # grading queue tell mock essays apart from normal self-submit ones.
    "sitting_id",
)


def _with_review_mode(data: dict, review_mode: Optional[str]) -> dict:
    """COURSEACCESS-0055 (mig 384): ``review_mode`` is written only when the
    caller passes one, so a NULL-mode essay (class work, admin, legacy) sends
    the same insert as before the column existed."""
    if review_mode is None:
        return data
    if review_mode not in ("ai_instant", "teacher_review"):
        raise ValueError(f"unknown review_mode {review_mode!r}")
    return {**data, "review_mode": review_mode}


def create_essay_row_only(*, data: dict, admin_id: str, review_mode: Optional[str] = None) -> dict:
    """Sprint 2.7.1: insert ONE writing_essays row, NO grading job,
    NO assignment link. The first leg of the SAGA-pattern submit.

    Caller is responsible for either:
      • calling `schedule_grading_job(essay_id=…)` next (clean path), OR
      • leaving the row terminal (flagged path: status=delivered).

    Returns: {"essay_id": <uuid>, "eta_seconds": <int>}.

    `eta_seconds` is computed eagerly from (analysis_level, model) so
    the router can return it in the success response without an
    extra hop, even though no job has been queued yet."""
    student_id       = data["student_id"]
    task_type        = data["task_type"]
    prompt_text      = data["prompt_text"]
    essay_text       = data["essay_text"]
    analysis_level   = data["analysis_level"]
    form_of_address  = data.get("form_of_address",  "em")
    selected_model   = data.get("selected_model",   "gemini-2.5-pro")
    # Sprint 2.7a — grading_tier defaults to 'standard' so legacy
    # callers that don't pass the field get pre-2.7a Pro+12-section
    # behaviour. Migration 044 backfilled existing rows the same way.
    grading_tier     = data.get("grading_tier",     "standard")
    # Persist the private-bucket object path, never a (signed/public) URL.
    prompt_image_url = canonical_image_ref(data.get("prompt_image_url"))
    status           = data.get("status",           "pending")

    _ensure_student_exists(student_id)

    essay_payload: dict = {
        "student_id":         student_id,
        "submitted_by_admin": admin_id,
        "task_type":          task_type,
        "prompt_text":        prompt_text,
        "prompt_image_url":   prompt_image_url,
        "essay_text":         essay_text,
        "word_count":         _word_count(essay_text),
        "analysis_level":     analysis_level,
        "form_of_address":    form_of_address,
        "selected_model":     selected_model,
        "grading_tier":       grading_tier,
        # Sprint W-L3 — AI pass depth under the instructor tier (standard|deep).
        # Column default is 'standard'; pass-through keeps non-instructor and
        # legacy callers unchanged.
        "instructor_ai_tier": data.get("instructor_ai_tier", "standard"),
        "status":             status,
    }
    # Pull the optional fields through verbatim — None values would
    # overwrite column defaults, so copy only keys that are present.
    for k in _OPTIONAL_ESSAY_FIELDS:
        if k in data and data[k] is not None:
            essay_payload[k] = data[k]
    essay_payload = _with_review_mode(essay_payload, review_mode)

    try:
        er = supabase_admin.table("writing_essays").insert(essay_payload).execute()
    except Exception as exc:
        logger.error("[essays] insert failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Không lưu được bài viết. Vui lòng thử lại.") from None

    if not er.data:
        raise HTTPException(500, "writing_essays insert returned no rows")
    essay = er.data[0]

    eta = estimate_eta_seconds(
        analysis_level=analysis_level,
        selected_model=selected_model,
        grading_tier=grading_tier,
    )
    return {"essay_id": essay["id"], "eta_seconds": eta}


def schedule_grading_job(
    *,
    essay_id: str,
    analysis_level: int,
    selected_model: str = "gemini-2.5-pro",
    grading_tier: str = "standard",
    restore_status: str | None = None,
) -> dict:
    """Sprint 2.7.1: insert ONE writing_jobs row pointing at an
    already-created essay. Returns {"job_id": <uuid>, "eta_seconds": <int>}.

    Caller is responsible for adding the FastAPI BackgroundTask that
    runs `_bg_grade_essay(essay_id, job_id)` — BG tasks live in
    request scope, so this service can't add them itself.

    Idempotent only at the caller level: a duplicate call would
    insert a second `queued` row pointing at the same essay. The
    student submit path guards against this with the atomic claim
    (the link UPDATE is the gate), the admin path doesn't need to
    (admins explicitly trigger one job per request).

    Sprint W-MM:
      • max_attempts is written from settings.WRITING_GRADING_MAX_ATTEMPTS so
        the env knob actually governs retries (not just the DB column default).
      • restore_status (a REGRADE's pre-regrade good status) is persisted into
        job_payload so the reaper — which runs out-of-process and can't see the
        BG task's in-memory restore_status_on_fail — can restore the essay to it
        instead of stranding a previously graded/reviewed/delivered essay in
        'failed' when reaper attempts are exhausted."""
    payload: dict = {
        "essay_id":     essay_id,
        "job_type":     "analyze",
        "status":       "queued",
        "max_attempts": settings.WRITING_GRADING_MAX_ATTEMPTS,
    }
    if restore_status is not None:
        payload["job_payload"] = {"restore_status": restore_status}
    try:
        jr = supabase_admin.table("writing_jobs").insert(payload).execute()
    except Exception as exc:
        logger.error("[essays] job insert failed essay=%s: %s", essay_id, exc, exc_info=True)
        raise HTTPException(500, "Không xếp được lượt chấm. Vui lòng thử lại.") from None

    if not jr.data:
        raise HTTPException(500, "writing_jobs insert returned no rows")
    job = jr.data[0]
    note_writing_mutation(essay_id)

    eta = estimate_eta_seconds(
        analysis_level=analysis_level,
        selected_model=selected_model,
        grading_tier=grading_tier,
    )
    return {"job_id": job["id"], "eta_seconds": eta}


def claim_pending_for_grading(
    essay_id: str,
    *,
    grading_tier: str,
    analysis_level: int,
    selected_model: str = "gemini-2.5-pro",
) -> Optional[dict]:
    """Atomic 'pending'→'grading' claim + schedule ONE grading job. The single
    source of the start-grading race guard, shared by the per-essay admin
    endpoint (admin_writing.start_grading) and the mock-exam bulk-grade
    endpoint (2026-07-12).

    The tier metadata + status flip is one guarded UPDATE (WHERE status=
    'pending' AND grading_skipped_at IS NULL); a zero-row result means the essay
    was skipped or already claimed/graded by a concurrent request, so this
    returns None (caller treats as skip/409) and
    NO job is scheduled. On success returns schedule_grading_job's
    {"job_id", "eta_seconds"}. Caller must still add the request-scoped
    _bg_grade_essay BackgroundTask — a service can't own request lifecycle."""
    claimed = (
        supabase_admin.table("writing_essays")
        .update({
            "grading_tier":   grading_tier,
            "analysis_level": analysis_level,
            "selected_model": selected_model,
            "status":         "grading",
        })
        .eq("id", essay_id)
        .eq("status", "pending")
        .is_("grading_skipped_at", "null")
        .execute()
    )
    if not claimed.data:
        return None
    note_writing_mutation(essay_id)
    return schedule_grading_job(
        essay_id=essay_id,
        analysis_level=analysis_level,
        selected_model=selected_model,
        grading_tier=grading_tier,
    )


def deliver_reviewed_essay(essay_id: str) -> bool:
    """Guarded 'reviewed'→'delivered' transition used when a mock sitting's
    results are released (mock_review_workflow.release_results, 2026-07-12).
    Mirrors admin_writing._deliver_essay's state-machine rule (only a REVIEWED
    essay may be delivered) but kept minimal — no regrade bookkeeping, since a
    mock essay has no regrade request at release time. WHERE status='reviewed'
    so a still-'graded'/'pending' essay is left untouched; returns True iff a
    row flipped."""
    r = (
        supabase_admin.table("writing_essays")
        .update({
            "status":          "delivered",
            "delivered_at":    _now(),
            # must be one of the values allowed by the writing_essays
            # delivery_method CHECK (migration 033): google_docs_paste /
            # word_download / gdocs_api / web_view. The student reads mock
            # feedback in the web app, so 'web_view' is the right one — a
            # non-listed value (e.g. 'mock_release') would be REJECTED by
            # Postgres, silently leaving the essay 'reviewed' and the feedback
            # link dead.
            "delivery_method": "web_view",
        })
        .eq("id", essay_id)
        .eq("status", "reviewed")
        .execute()
    )
    if r.data:
        # W-ASSIGN-STATUS — best-effort; a mock-exam essay usually has no
        # writing_assignments row, which is a 0-row no-op.
        writing_assignment_status_sync.mark_assignment_delivered(essay_id)
    return bool(r.data)


def delivered_essay_ids(essay_ids: Iterable) -> set:
    """Of the given essay ids, the subset whose status is 'delivered'. Used by
    the mock TRF result endpoint so it only surfaces a Writing-feedback link
    for essays the student can actually open (writing-result.html gates on
    'delivered') — a still-'graded'/'reviewed'/'pending' essay would otherwise
    render a dead-end link (2026-07-12)."""
    ids = [str(e) for e in essay_ids if e]
    if not ids:
        return set()
    res = supabase_admin.table("writing_essays").select("id, status").in_(
        "id", ids,
    ).execute()
    return {r["id"] for r in (res.data or []) if r.get("status") == "delivered"}


def create_essay_with_job(*, data: dict, admin_id: str, review_mode: Optional[str] = None) -> dict:
    """Backward-compat wrapper: row + job in one call.

    The admin /admin/writing/essays endpoint and any non-SAGA caller
    use this. New code on the student-facing path uses
    `create_essay_row_only` + `schedule_grading_job` to allow
    SAGA-style sequencing (Sprint 2.7.1).

    Returns: {"essay_id": <uuid>, "job_id": <uuid>, "eta_seconds": <int>}.
    """
    row_info = create_essay_row_only(data=data, admin_id=admin_id, review_mode=review_mode)
    essay_id = row_info["essay_id"]

    try:
        job_info = schedule_grading_job(
            essay_id=essay_id,
            analysis_level=data["analysis_level"],
            selected_model=data.get("selected_model", "gemini-2.5-pro"),
            grading_tier=data.get("grading_tier", "standard"),
        )
    except HTTPException:
        # Roll back the orphan essay so the legacy contract holds:
        # "this function returns a complete row+job pair or raises".
        try:
            supabase_admin.table("writing_essays").delete().eq("id", essay_id).execute()
        except Exception as exc:
            logger.error("[essays] orphan rollback failed essay=%s: %s", essay_id, exc)
        raise

    return {"essay_id": essay_id, **job_info}


# ── AI credits (COURSEACCESS-0055 plan 5.6, Writing) ─────────────────

WRITING_CREDIT_RESOURCE = "writing_essay"


async def reserve_writing_credit(
    user_id: str, essay_id: str, request_key: str, *,
    course_ids: Optional[list] = None, kinds: Optional[list] = None,
    credit_source: Optional[str] = None,
) -> "credits.CreditHold":
    """Hold one Writing credit on an essay row that exists but has no grading
    job yet. Call after ``create_essay_row_only`` and before
    ``schedule_grading_job``. Raises ``credits.CreditRefused`` (402/403/404/
    409), ``CreditReplay`` (409) or ``CreditUnavailable`` (503); the caller
    removes the essay so nothing is left waiting to be graded."""
    return await credits.reserve(
        user_id, "writing_grading",
        request_key=request_key,
        resource_type=WRITING_CREDIT_RESOURCE,
        resource_id=str(essay_id),
        ttl_seconds=settings.CREDIT_HOLD_TTL_WRITING_SECONDS,
        course_ids=course_ids, kinds=kinds, credit_source=credit_source,
    )


def _settle_writing_credit_after_grade(essay_id: str) -> None:
    """After every grade write: commit the essay's open hold, then deliver an
    ``ai_instant`` essay at once. No hold and no mode → nothing happens, and
    with the flag off no query runs at all (FR-018). Never raises: the grade
    is already saved and a credit error must not mark it failed."""
    try:
        if not credits._metering_on_or_unknown():
            return
        credits.commit_for_resource(WRITING_CREDIT_RESOURCE, essay_id)
        rows = (
            supabase_admin.table("writing_essays").select("review_mode")
            .eq("id", essay_id).limit(1).execute()
        ).data or []
        if rows and rows[0].get("review_mode") == "ai_instant":
            if credits.deliver_writing_essay_instant(essay_id) == "delivered":
                writing_assignment_status_sync.mark_assignment_delivered(essay_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[credits] writing settle after grade failed essay=%s: %s", essay_id, exc)


# ── GV-1b: grading-version budget + orphan helpers ───────────────────
#
# A writing_feedback row carries `version` + `parent_version`. Versions form a
# LINEAR chain: each regrade/compose sets parent_version = the then-current
# version, and `writing_essays.current_version` points at the delivered one.
# LIVE versions = current_version + its parent ancestor chain — every
# kept/compare-able version. Anything else is an ORPHAN: a row that was inserted
# but whose pointer-advance never landed (a crashed regrade) — never an ancestor,
# so it can be GC'd without ever touching a kept version.

MAX_VERSIONS = 3   # mirrors the DB CHECK(version BETWEEN 1 AND 3)


def _ancestor_versions(essay_id: str) -> set[int]:
    """The LIVE version numbers for an essay (current_version + parent chain).
    Empty set when the essay has no feedback yet (first grade)."""
    # version-management: must read ALL versions from the base table (incl
    # orphans), NOT the current-only writing_feedback_current view.
    rows = (
        supabase_admin.table("writing_feedback")
        .select("version, parent_version")
        .eq("essay_id", essay_id).execute()
    ).data or []
    if not rows:
        return set()
    # `version` is NOT NULL in the DB; guard anyway so a malformed row can't crash budgeting.
    parent_of = {r["version"]: r.get("parent_version") for r in rows if r.get("version") is not None}
    cvr = (
        supabase_admin.table("writing_essays")
        .select("current_version").eq("id", essay_id).limit(1).execute()
    ).data or [{}]
    v = cvr[0].get("current_version") or 1
    live: set[int] = set()
    while v is not None and v in parent_of and v not in live:
        live.add(v)
        v = parent_of[v]
    return live


def live_version_count(essay_id: str) -> int:
    """Budget = number of LIVE versions. Orphan-safe (orphans aren't ancestors →
    never counted), so a crashed regrade can't silently lock the essay."""
    return len(_ancestor_versions(essay_id))


def _gc_orphan_versions(essay_id: str, live: set[int]) -> None:
    """Delete writing_feedback rows NOT in the LIVE ancestor chain (orphans).
    Frees version-number slots so max(LIVE)+1 stays ≤ MAX_VERSIONS. The linear
    chain guarantees every kept version is in `live`, so this never removes a
    compare-able version."""
    # version-management: read ALL versions from base (incl orphans) to GC.
    rows = (
        supabase_admin.table("writing_feedback")
        .select("version").eq("essay_id", essay_id).execute()
    ).data or []
    for v in [r["version"] for r in rows if r["version"] not in live]:
        supabase_admin.table("writing_feedback").delete().eq(
            "essay_id", essay_id).eq("version", v).execute()


def _source_for_tier(grading_tier) -> str:
    """GV-1b: every band-producing grade today is a Pro run (standard / deep /
    instructor are all Pro; Flash never grades bands). `partial`/`composed` land
    in later GV phases."""
    return "ai_pro"


def _bands_from_feedback(feedback) -> dict:
    """Extract criterion bands and derive the canonical overall (WRITINGBAND-0050)."""
    c = feedback.criteriaFeedback
    return {
        "overall_band_score":      overall_from_criteria(
            c.mainCriterion.bandScore, c.coherenceCohesion.bandScore,
            c.lexicalResource.bandScore, c.grammaticalRange.bandScore,
        ),
        "band_main_criterion":     float(c.mainCriterion.bandScore),
        "band_coherence_cohesion": float(c.coherenceCohesion.bandScore),
        "band_lexical_resource":   float(c.lexicalResource.bandScore),
        "band_grammatical_range":  float(c.grammaticalRange.bandScore),
    }


def normalize_reviewed_feedback(feedback: WritingFeedback) -> WritingFeedback:
    """Normalize a copy before equality checks, without touching source feedback."""
    payload = feedback.model_dump(mode="json")
    align_overall_band_feedback(payload, _bands_from_feedback(feedback)["overall_band_score"])
    return WritingFeedback(**payload)


def upsert_composed_version(
    essay_id: str, feedback, *, edited_by: str | None = None,
    provenance: dict | None = None,
) -> int:
    """GV-1c — apply a human edit as a COMPOSED version so `current_version` is
    the single source of truth (retires the admin_edits_json overlay). F2 reuses
    this for mix-commit by passing a custom `provenance`.

    `feedback` = a validated WritingFeedback. Returns the version now current.
      • current is an AI version (source LIKE 'ai_%') → INSERT a NEW composed
        version (parent = current_version) and advance the pointer. The AI
        version is NEVER mutated (immutable).
      • current is already composed → UPDATE it in-place (human-owned, mutable)
        so repeated edits don't burn a version slot.

    `provenance` defaults to the GV-1c human-edit shape ({edited_by, edited_at});
    F2 mix passes {block_sources, base_version, mixed_by, mixed_at}.

    Raises HTTPException(409) when a NEW composed version is needed but the
    3-version budget is full (an edit IS a version; the admin compares/regrades
    instead).
    """
    row = {
        "essay_id":      essay_id,
        "feedback_json": feedback.model_dump(mode="json"),
        "source":        "composed",
        "provenance":    provenance if provenance is not None
                         else {"edited_by": edited_by, "edited_at": _now()},
        **_bands_from_feedback(feedback),
    }
    align_overall_band_feedback(row["feedback_json"], row["overall_band_score"])
    cvr = (
        supabase_admin.table("writing_essays")
        .select("current_version").eq("id", essay_id).limit(1).execute()
    ).data or [{}]
    cur = cvr[0].get("current_version") or 1
    # Read the CURRENT version row from base — its source decides create-vs-update
    # (the view hides non-current). Also pull prompt_version/model_used so a NEW
    # composed row inherits them (both NOT NULL, no default). version-management.
    cur_rows = (
        supabase_admin.table("writing_feedback")
        .select("version, source, prompt_version, model_used")
        .eq("essay_id", essay_id).eq("version", cur)
        .limit(1).execute()
    ).data
    cur_row = cur_rows[0] if cur_rows else {}
    cur_source = cur_row.get("source")

    if cur_source == "composed":
        # in-place update of the human-owned composed version — no new slot.
        # `row` omits prompt_version/model_used, so the existing values are kept.
        supabase_admin.table("writing_feedback").update(row).eq(
            "essay_id", essay_id).eq("version", cur).execute()
        note_writing_mutation(essay_id)
        return cur

    # current is AI (or no feedback yet) → mint a new composed version. Inherit the
    # NOT-NULL stamp columns from the current version (stamp prompt_version
    # '-composed', mirroring the deliver '-instructor' suffix); model_used reflects
    # that no AI was called.
    base_pv = cur_row.get("prompt_version")
    row["prompt_version"] = f"{base_pv}-composed" if base_pv else "composed"
    row["model_used"] = "composed"
    live = _ancestor_versions(essay_id)
    if live:
        _gc_orphan_versions(essay_id, live)          # reclaim slots first
        live = _ancestor_versions(essay_id)
        if len(live) >= MAX_VERSIONS:
            raise HTTPException(
                409,
                f"Đã đạt tối đa {MAX_VERSIONS} version cho bài này — không thể thêm "
                f"bản chỉnh sửa. Hãy so sánh/ghép hoặc chấm lại các bản hiện có.",
            )
        row["version"], row["parent_version"] = max(live) + 1, cur
    else:
        row["version"], row["parent_version"] = 1, None
    supabase_admin.table("writing_feedback").insert(row).execute()
    note_writing_mutation(essay_id)
    # advance the pointer LAST (ordered best-effort, mirrors the grade path).
    supabase_admin.table("writing_essays").update(
        {"current_version": row["version"]}).eq("id", essay_id).execute()
    return row["version"]


def feedback_unchanged(current_feedback_json, feedback: WritingFeedback) -> bool:
    """BL-22 — True when an admin save carries exactly the CURRENT version's
    content (an approve without edits). Both sides go through the schema so
    defaults/serialisation can't masquerade as an edit. An unreadable current
    payload counts as changed, keeping the composed-version path."""
    if not isinstance(current_feedback_json, dict):
        return False
    try:
        current = WritingFeedback(**current_feedback_json).model_dump(mode="json")
    except Exception:  # noqa: BLE001 — legacy/invalid stored shape
        return False
    return current == feedback.model_dump(mode="json")


_MIX_CRITERIA = ("mainCriterion", "coherenceCohesion", "lexicalResource", "grammaticalRange")


def get_live_versions(essay_id: str) -> list[dict]:
    """F2 compare-data: the LIVE versions (current + ancestor chain) as
    compare-shaped rows for side-by-side per-criterion display, newest first.
    Each row also carries the canonical ``feedback_json`` so the compose screen
    can preview base-derived sections (overview, mistakes, improved essay, ...)
    exactly as they will be persisted.  The previous criteria-only response
    made that preview silently incomplete even though compose_version itself
    correctly read the full server-side feedback payload."""
    live = _ancestor_versions(essay_id)
    if not live:
        return []
    # version-management: read ALL live versions from BASE (the current-only view
    # would hide the ancestors needed for compare). Documented gate exception.
    rows = (
        supabase_admin.table("writing_feedback")
        .select("version, source, overall_band_score, feedback_json, created_at")
        .eq("essay_id", essay_id).in_("version", sorted(live)).execute()
    ).data or []
    out = []
    for r in sorted(rows, key=lambda x: x["version"], reverse=True):
        fj = r.get("feedback_json") or {}
        out.append({
            "version":            r["version"],
            "source":             r.get("source"),
            "overall_band_score": r.get("overall_band_score"),
            "created_at":         r.get("created_at"),
            "criteriaFeedback":   fj.get("criteriaFeedback"),
            "feedback_json":      fj,
        })
    return out


def compose_version(essay_id: str, *, base_version: int, picks: dict, mixed_by: str) -> int:
    """F2 mix ($0, NO AI call): assemble a composed version from per-criterion
    picks. `picks` maps each of the 4 criteria → the version to take it from;
    each pick copies that version's WHOLE criteriaFeedback.<crit> sub-object
    (band + feedback together — never split). Non-criteria content is base-derived
    (from `base_version`, with overall-band claims aligned to the mixed score).
    Overall is recomputed (IELTS) from the 4 picked bands.
    Reuses upsert_composed_version → AI versions stay immutable,
    budget (Option A) + advance inherited.
    """
    live = _ancestor_versions(essay_id)
    needed = {base_version, *picks.values()}
    if not live or not needed.issubset(live):
        raise HTTPException(409, "Phiên bản được chọn không hợp lệ (ngoài các bản hiện hành).")
    # version-management: BASE read of the picked versions' full feedback_json.
    rows = (
        supabase_admin.table("writing_feedback")
        .select("version, feedback_json")
        .eq("essay_id", essay_id).in_("version", sorted(needed)).execute()
    ).data or []
    by_ver = {r["version"]: (r.get("feedback_json") or {}) for r in rows}
    if base_version not in by_ver:
        raise HTTPException(404, "Bản nền (base_version) không tìm thấy.")

    assembled = dict(by_ver[base_version])                 # base-derived non-criteria content
    cf = dict(assembled.get("criteriaFeedback") or {})
    picked_bands = []
    for crit in _MIX_CRITERIA:
        src_v = picks[crit]
        src_cf = (by_ver.get(src_v) or {}).get("criteriaFeedback") or {}
        if crit not in src_cf:
            raise HTTPException(422, f"Tiêu chí {crit} thiếu ở version {src_v}.")
        cf[crit] = src_cf[crit]                            # whole sub-object from ONE version
        picked_bands.append(src_cf[crit]["bandScore"])
    assembled["criteriaFeedback"] = cf
    # mix overall ≠ any source's → recompute deterministically (IELTS round).
    align_overall_band_feedback(assembled, overall_from_criteria(*picked_bands))

    feedback = WritingFeedback(**assembled)                # validate the assembled object
    provenance = {
        "block_sources": {crit: picks[crit] for crit in _MIX_CRITERIA},
        "base_version":  base_version,
        "mixed_by":      mixed_by,
        "mixed_at":      _now(),
    }
    return upsert_composed_version(essay_id, feedback, provenance=provenance)


# ── Async BG grader task ─────────────────────────────────────────────

async def _bg_grade_essay(
    essay_id: str, job_id: str, *, restore_status_on_fail: str | None = None,
) -> None:
    """FastAPI BackgroundTask: load essay, call Gemini grader, persist feedback.

    Terminal states only — in-task retry is the grader's 3 attempts. Failures
    mark essay.status='failed' + job.status='failed' and store an
    error_message so the admin UI can surface it.

    `restore_status_on_fail` (regrade-resilience): on a REGRADE, the essay already
    had a good prior state + version (GV-1b keeps the prior version; the pointer
    only advances on success). Passing the pre-regrade status restores it on
    failure instead of stranding the essay in 'failed' (which matches no queue).
    First-grade passes None → 'failed' (no prior good state).
    """
    logger.info("[grade %s] starting (job=%s)", essay_id, job_id)

    # Job-level attempt bookkeeping (defaults hold if the job read fails, so the
    # except handlers below always have these in scope). A single essay is graded
    # by at most one BG task at a time (submit-path atomic claim / one-job-per
    # admin request), so the read-modify-write on attempt_count is race-free.
    attempt_no = 1
    max_attempts = settings.WRITING_GRADING_MAX_ATTEMPTS
    model = ""  # resolved once the essay row loads (may be the fallback model)
    # Effective restore status: the in-memory param (live BG task) takes
    # precedence; otherwise fall back to the status persisted on the job at
    # regrade time (job_payload.restore_status), so a reaper-requeued run — which
    # passes None for the param — still restores a prior good grade on terminal
    # failure instead of stranding it in 'failed'.
    restore_status = restore_status_on_fail
    usage_run_id = str(uuid.uuid4())

    try:
        jrow = (
            supabase_admin.table("writing_jobs")
            .select("attempt_count, max_attempts, job_payload")
            .eq("id", job_id).limit(1).execute()
        ).data
        if jrow:
            attempt_no = int(jrow[0].get("attempt_count") or 0) + 1
            max_attempts = int(jrow[0].get("max_attempts") or max_attempts)
            if restore_status is None:
                jp = jrow[0].get("job_payload") or {}
                if isinstance(jp, dict):
                    restore_status = jp.get("restore_status")

        # Mark in-flight (and persist the incremented attempt counter).
        supabase_admin.table("writing_jobs").update({
            "status":        "running",
            "started_at":    _now(),
            "attempt_count": attempt_no,
        }).eq("id", job_id).execute()
        supabase_admin.table("writing_essays").update({
            "status": "grading",
        }).eq("id", essay_id).execute()

        # Load essay payload — student_id pulled in for Phase 1.5a so we
        # can fetch this student's recurring-patterns aggregate before
        # constructing GraderConfig. Sprint 2.7a: also pull
        # grading_tier so the grader picks the right model + prompt
        # variant + response schema.
        er = (
            supabase_admin.table("writing_essays")
            .select("task_type, prompt_text, prompt_image_url, prompt_image_analysis, "
                    "essay_text, analysis_level, form_of_address, selected_model, "
                    "grading_tier, instructor_ai_tier, student_id")
            .eq("id", essay_id)
            .limit(1)
            .execute()
        )
        if not er.data:
            raise RuntimeError(f"essay {essay_id} disappeared mid-flight")
        essay = er.data[0]

        # Phase 1.5a + 1.5b + 1.5c — pre-aggregated history fed into
        # the Gemini prompt so feedback can reference past mistakes
        # (recurringPatterns), band trends (bandTrajectoryAnalysis),
        # and sentence-structure history + a focus theme for the
        # week (Phase-1.5c shape on sentenceStructureAnalysis,
        # overriding the L4/L5 legacy `{sentenceUpgrades:[...]}`
        # shape). All three return None when:
        #   • student has <5 graded essays (Phase-1 behaviour preserved)
        #   • the lookup itself raised (defensive — grading must not
        #     fail because history is unavailable)
        recurring_patterns  = get_recurring_patterns(essay["student_id"])
        band_trajectory     = get_band_trajectory(essay["student_id"])
        sentence_structure  = get_sentence_structure_history(essay["student_id"])

        # ai_usage_logs.user_id references users.id, while writing_essays owns
        # a students.id. Resolve the FK explicitly; telemetry lookup failure
        # must not block grading, and the student id remains in metadata.
        usage_user_id = None
        try:
            student_rows = (
                supabase_admin.table("students")
                .select("user_id")
                .eq("id", essay["student_id"])
                .limit(1)
                .execute()
            ).data or []
            if student_rows:
                usage_user_id = student_rows[0].get("user_id")
        except Exception as exc:
            logger.warning(
                "[grade %s] could not resolve usage user for student %s: %s",
                essay_id, essay["student_id"], exc,
            )

        # Sprint W-MM — on the FINAL attempt switch to the fallback model
        # (the primary has failed at job level on every prior attempt). The
        # actual model used is persisted via result.model_used, so the grade
        # rating / cost analysis sees the model that really graded it.
        primary_model = essay["selected_model"]
        model = _model_for_attempt(primary_model, attempt_no, max_attempts)
        if model != primary_model:
            logger.warning(
                "[grade %s] attempt %d/%d — FALLBACK model %s (primary %s failed)",
                essay_id, attempt_no, max_attempts, model, primary_model,
            )

        config = GraderConfig(
            task_type=essay["task_type"],
            prompt_text=essay["prompt_text"],
            essay_text=essay["essay_text"],
            # Bug-2 fix — authoritative deterministic count (body only), so the
            # grader applies word-count caps to the real number, not the LLM's
            # tokenizer guess.
            word_count=_word_count(essay["essay_text"]),
            analysis_level=essay["analysis_level"],
            form_of_address=essay["form_of_address"],
            selected_model=model,
            # Sprint 2.7a — fall back to "standard" if the row predates
            # migration 044 in some replicated/test environment.
            grading_tier=essay.get("grading_tier") or "standard",
            # Sprint W-L3 — AI pass depth under the instructor tier (teacher's
            # standard|deep choice). Falls back to "standard" for rows that
            # predate migration 115.
            instructor_ai_tier=essay.get("instructor_ai_tier") or "standard",
            history=recurring_patterns,
            trajectory=band_trajectory,
            sentence_structure=sentence_structure,
            # Sprint 19.3.5 — forward the Task 1 Academic chart image so the
            # grader can send it to Gemini multimodally. The snapshot was
            # persisted on the essay row at submit time (mig 033); the grader
            # ignores it for non-task1_academic and on fetch failure (D7).
            prompt_image_url=essay.get("prompt_image_url"),
            # Legacy fallback only: use the source prompt's current image when
            # this essay predates submit-time image snapshots. Never substitute
            # a new chart for a historical snapshot that fails to load.
            prompt_image_url_fallback=(
                current_prompt_image_for_essay(essay_id)
                if essay["task_type"] == "task1_academic"
                and not essay.get("prompt_image_url") else None
            ),
            # Verified Task 1 answer key (reviewed) — anchors Task Achievement
            # accuracy. Gated on the feature flag; snapshot-first, prompt
            # fallback. None → grade as before (image-only).
            prompt_image_facts=resolve_prompt_facts_for_grading(essay_id, essay),
            usage_user_id=usage_user_id,
            usage_student_id=essay.get("student_id"),
            usage_resource_id=essay_id,
            usage_event_prefix=(
                f"writing:{job_id}:attempt:{attempt_no}:run:{usage_run_id}"
            ),
        )

        result = await get_grader().grade_essay(config)

        # Sprint 2.7c — post-grading level-coverage check. Logs a
        # warning per missing required section but never raises:
        # rejecting a near-complete grading because the LLM dropped
        # one section is worse UX than rendering with the gap. The
        # warning surfaces in monitoring; the student still sees the
        # rest of the feedback.
        validate_level_coverage(
            result.feedback,
            level=config.analysis_level,
            task_type=config.task_type,
        )

        # Lease guard — if the reaper requeued this job mid-grade (a newer attempt
        # now holds the lease), this stale worker must NOT persist: its feedback
        # version + 'graded' write would clobber the authoritative retry. Abandon
        # the result silently; the current attempt is the source of truth.
        if not _owns_job(job_id, attempt_no):
            logger.warning(
                "[grade %s] attempt %d superseded before persist — abandoning result",
                essay_id, attempt_no,
            )
            return

        # Persist feedback (1:1 with essay)
        fb = result.feedback

        # P-2a — enforce the mistake authenticity rule (output_schema §6.1) in
        # the backend: drop any mistakeAnalysis entry whose `original ==
        # suggestion` after Unicode/whitespace normalisation (a "flag" with an
        # identical fix is not a real correction). Was prompt-only; this makes
        # it deterministic. Apply-forward; never touches bands/transition.
        fb.mistakeAnalysis, _dropped = drop_noncorrection_mistakes(fb.mistakeAnalysis)
        if _dropped:
            logger.info(
                "[authenticity] dropped %d non-correction mistake(s) essay=%s",
                _dropped, essay_id,
            )

        b_tr  = float(fb.criteriaFeedback.mainCriterion.bandScore)
        b_cc  = float(fb.criteriaFeedback.coherenceCohesion.bandScore)
        b_lr  = float(fb.criteriaFeedback.lexicalResource.bandScore)
        b_gra = float(fb.criteriaFeedback.grammaticalRange.bandScore)

        # P-1 — the overall band is computed + IELTS-rounded by the BACKEND
        # (deterministic, verified), NOT trusted to the model's self-round
        # which mis-handles the .25/.75 boundaries. The model's emitted value
        # is preserved in feedback_json (overallBandScoreModel) for audit / a
        # future holistic A/B — never discarded.
        model_overall   = float(fb.overallBandScore)
        backend_overall = overall_from_criteria(b_tr, b_cc, b_lr, b_gra)
        feedback_json = fb.model_dump(mode="json")
        align_overall_band_feedback(feedback_json, backend_overall)
        feedback_json["overallBandScoreModel"] = model_overall

        feedback_row = {
            "essay_id":                 essay_id,
            "overall_band_score":       backend_overall,
            "band_main_criterion":      b_tr,
            "band_coherence_cohesion":  b_cc,
            "band_lexical_resource":    b_lr,
            "band_grammatical_range":   b_gra,
            "feedback_json":            feedback_json,
            "prompt_version":           result.prompt_version,
            "model_used":               result.model_used,
            "tokens_input":             result.tokens_input,
            "tokens_output":            result.tokens_output,
            "cost_usd":                 result.cost_usd,
            "grading_duration_ms":      result.grading_duration_ms,
            # PC-J164: cost_usd is the sum of every billed provider call; the
            # per-call breakdown and the requested vs serving model live here.
            # writing_essays.selected_model stays the requested model.
            "provenance":               _grading_provenance(
                job_id, primary_model, model, result),
        }
        # GV-1b — versioned write. First grade → version 1; regrade → next
        # version (kept, NOT overwriting prior versions, so they stay
        # compare-able). Idempotent on job_id: a re-invoked BG task for the same
        # job reuses its row instead of burning a new version slot.
        # version-management: base table (the view filters to current only).
        existing = (
            supabase_admin.table("writing_feedback")
            .select("version")
            .eq("essay_id", essay_id)
            .eq("provenance->>job_id", job_id)
            .limit(1).execute()
        ).data
        if existing:
            version = existing[0]["version"]
            supabase_admin.table("writing_feedback").update(feedback_row).eq(
                "essay_id", essay_id).eq("version", version).execute()
        else:
            live = _ancestor_versions(essay_id)
            if live:
                _gc_orphan_versions(essay_id, live)   # reclaim slots so version ≤ 3
                cur = max(live)
                version, parent = cur + 1, cur
            else:
                version, parent = 1, None
            feedback_row["version"]        = version
            feedback_row["source"]         = _source_for_tier(result.grading_tier)
            feedback_row["parent_version"] = parent
            supabase_admin.table("writing_feedback").insert(feedback_row).execute()

        # Sprint 2.7b — persist Deep tier per-pass metadata to the
        # writing_essays.grading_tier_metadata JSONB column so the
        # cost/latency/degradation breakdown is queryable without
        # re-running the grader. Standard tier writes {} (the existing
        # writing_feedback flat columns already carry single-pass
        # tokens / cost / duration). Empty dicts skipped to avoid
        # unnecessary writes.
        essay_update: dict = {"status": "graded", "error_message": None}
        if result.tier_metadata:
            essay_update["grading_tier_metadata"] = result.tier_metadata
        supabase_admin.table("writing_essays").update(
            essay_update,
        ).eq("id", essay_id).execute()

        # GV-1b — advance the current-version pointer LAST (ordered best-effort,
        # Supabase has no real transaction). If THIS write fails, current_version
        # stays on the last-good version (delivery stays correct, never a
        # half-written one) and the row just inserted becomes an orphan that the
        # next regrade GCs — the 3-version budget is never silently consumed.
        supabase_admin.table("writing_essays").update(
            {"current_version": version},
        ).eq("id", essay_id).execute()
        supabase_admin.table("writing_jobs").update({
            "status":       "completed",
            "completed_at": _now(),
        }).eq("id", job_id).execute()

        # W-ASSIGN-STATUS — the linked assignment follows the essay to
        # 'graded' (+ graded_at). Called only after every grade write above
        # committed, so a failed pointer/job write cannot leave the assignment
        # 'graded' over an essay that is then marked failed. Best-effort,
        # idempotent and forward-only (WHERE status='submitted'): a re-run or a
        # regrade of a delivered essay never moves the assignment backwards.
        writing_assignment_status_sync.mark_assignment_graded(essay_id)

        # COURSEACCESS-0055 plan 5.6: commit the credit (and deliver an
        # ai_instant essay) only after the pointer and job writes above, so a
        # write that fails and requeues never commits a grade that is retried.
        await asyncio.to_thread(_settle_writing_credit_after_grade, essay_id)

        # Sprint 2.7d.1 — Instructor tier: post-grading hook creates
        # an instructor_reviews queue row so the admin queue page
        # surfaces this essay for human review. Idempotent — a
        # retried grade run will see the existing row and no-op.
        # Failure to create the row logs but does not fail the grade
        # — the essay still has its AI Pass 1 feedback persisted; an
        # admin can manually create the review row if needed (or
        # reschedule the grade so the create_review hook re-runs).
        if result.grading_tier == GradingTier.INSTRUCTOR:
            try:
                from services import instructor_workflow
                from uuid import UUID
                instructor_workflow.create_review(UUID(essay_id))
            except Exception:  # noqa: BLE001 — never block delivery on this
                logger.exception(
                    "[grade %s] failed to create instructor review row "
                    "post-grading; manual create may be needed",
                    essay_id,
                )

        logger.info(
            "[grade %s] done band=%s tokens=%s/%s cost=%s",
            essay_id, backend_overall,
            result.tokens_input, result.tokens_output, result.cost_usd,
        )

    except AISafetyBlockError as exc:
        # Safety blocks are content-driven, not transient — re-running (even on a
        # different model) almost certainly re-blocks. Fail terminally, no
        # requeue: don't burn attempts on un-gradeable content. Lease-guarded so a
        # superseded worker can't clobber the authoritative retry.
        if not _owns_job(job_id, attempt_no):
            logger.warning(
                "[grade %s] attempt %d superseded — abandoning safety-block failure",
                essay_id, attempt_no,
            )
        else:
            _record_attempt_failure(job_id, attempt_no=attempt_no, model=model,
                                    kind="AISafetyBlockError", exc=exc)
            _mark_failed(essay_id, job_id, exc, kind="AISafetyBlockError",
                         restore_status=restore_status)
    except (APIRetryFailedError, InvalidJSONError, UngroundedWritingFeedbackError) as exc:
        # API/response validation failure — requeue if attempts remain (final attempt
        # switches to the fallback model), else terminal.
        await _handle_grade_failure(
            essay_id, job_id, exc, kind=type(exc).__name__,
            attempt_no=attempt_no, max_attempts=max_attempts, model=model,
            restore_status=restore_status,
        )
    except Exception as exc:  # noqa: BLE001 — last-resort failure capture
        logger.exception("[grade %s] unexpected failure", essay_id)
        await _handle_grade_failure(
            essay_id, job_id, exc, kind="UnexpectedError",
            attempt_no=attempt_no, max_attempts=max_attempts, model=model,
            restore_status=restore_status,
        )


    await observe_writing_background(essay_id)


# Statuses an essay may be RESTORED to after a failed regrade (a prior good
# state). Excludes in-flight/terminal-fail values so a malformed capture can
# never park the essay back in 'grading'/'failed'/'pending'.
_RESTORABLE_STATUSES = {"graded", "reviewed", "delivered"}


def _mark_failed(
    essay_id: str, job_id: str, exc: Exception, *, kind: str,
    restore_status: str | None = None,
) -> None:
    """Idempotent failure-state writer. Best-effort — never re-raises.

    regrade-resilience: when `restore_status` is a valid prior good state, the
    essay is restored to it (a failed REGRADE keeps its delivered/reviewed/graded
    prior version instead of stranding in 'failed'); otherwise → 'failed'
    (first-grade, or an unexpected capture). error_message is always set for
    diagnosis; regrade_count is NOT touched (already bumped — D1 attempts incl.
    failures). The writing_jobs row is always marked 'failed'.

    Sprint W-MM: error_log is NOT written here — the per-attempt failure history
    is appended by `_record_attempt_failure` (called before every _mark_failed),
    so the full attempt ledger survives the terminal write instead of being
    overwritten by a single entry."""
    msg = f"{kind}: {exc}"[:1000]  # truncate to keep error_message bounded
    essay_status = restore_status if restore_status in _RESTORABLE_STATUSES else "failed"
    try:
        supabase_admin.table("writing_essays").update({
            "status":        essay_status,
            "error_message": msg,
        }).eq("id", essay_id).execute()
        supabase_admin.table("writing_jobs").update({
            "status":       "failed",
            "completed_at": _now(),
        }).eq("id", job_id).execute()
    except Exception as inner:
        logger.error("[grade %s] failure-state write also failed: %s", essay_id, inner)
        return
    # COURSEACCESS-0055 plan 5.6: a terminal failure returns the credit. A
    # restored regrade keeps its earlier grade and holds nothing to return.
    # The RPC settles an open hold once, so a second terminal write is a no-op.
    if essay_status == "failed":
        credits.release_for_resource(WRITING_CREDIT_RESOURCE, essay_id, "grader_failed")


# ── Stuck-job reaper (Sprint W-MM) ───────────────────────────────────

# Job statuses the reaper treats as "in-flight" and eligible for staleness
# recovery. 'queued' is included because a process death right after
# schedule_grading_job (before the BG task claims 'running') strands the job there.
_REAPER_INFLIGHT_STATUSES = ("queued", "running")
# Essay statuses that mean the grade is still in flight (so a stuck job is worth
# recovering). Anything else (graded/delivered/failed/…) means it already
# resolved between the candidate query and this check — skip.
_REAPER_RECOVERABLE_ESSAY_STATUSES = (None, "pending", "grading")


def _parse_ts(value) -> datetime | None:
    """Parse a Supabase ISO timestamp to an aware datetime (UTC). None on any
    parse failure — callers treat None as 'unknown age' and act conservatively."""
    if not value:
        return None
    try:
        if isinstance(value, datetime):
            dt = value
        else:
            dt = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)
    except Exception:  # noqa: BLE001
        return None


async def reap_stuck_grading_jobs(*, now: datetime | None = None) -> dict:
    """Recover grading jobs orphaned by a process death (Railway restart / OOM /
    hard timeout). A BG task killed mid-grade leaves the job 'running'/'queued'
    and the essay 'grading' with NO error_message (no exception ran). This sweep
    finds such jobs past their tier timeout and either requeues them (attempts
    remain — the requeued attempt may switch to the fallback model once the
    threshold is reached) or marks them terminal-failed (attempts exhausted) so
    the admin UI surfaces the failure instead of a perpetual 'đang chấm'.

    Staleness is measured on the latest CLAIM time — started_at when the job has
    been claimed (incl. requeues, which refresh started_at), else created_at for
    never-started 'queued' jobs. This prevents a requeued retry (created_at is
    immutable and old, but started_at is fresh) from being re-reaped before its
    own timeout window elapses, which would spawn duplicate grading tasks. The DB
    prefilter still uses created_at (≤ started_at, so no truly-stale job is
    missed); the precise per-tier check runs in code. Returns a small summary for
    the loop logger / tests. Best-effort: per-job errors are logged and skipped."""
    now = now or datetime.now(timezone.utc)
    std_cutoff = now - timedelta(seconds=settings.WRITING_STUCK_JOB_TIMEOUT_SECONDS)
    deep_cutoff = now - timedelta(seconds=settings.WRITING_STUCK_JOB_TIMEOUT_DEEP_SECONDS)
    summary = {"candidates": 0, "requeued": 0, "failed": 0, "skipped": 0}
    observed_essays: set[str] = set()

    try:
        candidates = (
            supabase_admin.table("writing_jobs")
            .select("id, essay_id, created_at, started_at, attempt_count, "
                    "max_attempts, job_payload")
            .in_("status", list(_REAPER_INFLIGHT_STATUSES))
            .lt("created_at", std_cutoff.isoformat())   # necessary (created ≤ started); refined below
            .execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[writing-reaper] candidate query failed: %s", exc)
        return summary

    summary["candidates"] = len(candidates)
    for job in candidates:
        job_id = job.get("id")
        essay_id = job.get("essay_id")
        if not job_id or not essay_id:
            summary["skipped"] += 1
            continue
        try:
            er = (
                supabase_admin.table("writing_essays")
                .select("status, grading_tier, selected_model, deleted_at")
                .eq("id", essay_id).limit(1).execute()
            ).data
            essay = er[0] if er else {}
            # Soft-deleted essays (deleted_at set) are hidden from every normal
            # read path — the reaper must not resurrect one by grading/mutating a
            # job whose essay was deleted mid-flight.
            if essay.get("deleted_at"):
                summary["skipped"] += 1
                continue
            if essay.get("status") not in _REAPER_RECOVERABLE_ESSAY_STATUSES:
                summary["skipped"] += 1          # resolved between query and now
                continue
            # Precise staleness on the latest claim time (started_at, refreshed on
            # every requeue) so an in-flight retry isn't re-reaped. Deep tier gets
            # the longer grace window (3 sequential passes). Falls back to
            # created_at for never-started 'queued' jobs (started_at null).
            claim_ts = _parse_ts(job.get("started_at")) or _parse_ts(job.get("created_at"))
            cutoff = deep_cutoff if essay.get("grading_tier") == "deep" else std_cutoff
            if claim_ts and claim_ts > cutoff:
                summary["skipped"] += 1          # claimed recently — not stuck yet
                continue

            attempt_no = int(job.get("attempt_count") or 0)
            max_attempts = int(job.get("max_attempts") or settings.WRITING_GRADING_MAX_ATTEMPTS)
            # Attribute the StuckTimeout to the model the stuck attempt ACTUALLY
            # ran — a final attempt would have switched to the fallback model, so
            # logging the primary here would skew the per-model failure metrics.
            primary_model = essay.get("selected_model") or ""
            model = _model_for_attempt(primary_model, max(attempt_no, 1), max_attempts)
            jp = job.get("job_payload") or {}
            job_restore = jp.get("restore_status") if isinstance(jp, dict) else None
            stuck_exc = RuntimeError(
                "grading job stuck past timeout (process likely died mid-grade)"
            )
            _record_attempt_failure(
                job_id, attempt_no=max(attempt_no, 1), model=model,
                kind="StuckTimeout", exc=stuck_exc,
            )

            if attempt_no < max_attempts:
                logger.warning(
                    "[writing-reaper] requeue stuck job essay=%s (attempt %d/%d)",
                    essay_id, attempt_no, max_attempts,
                )
                supabase_admin.table("writing_jobs").update(
                    {"status": "queued", "started_at": _now()}
                ).eq("id", job_id).execute()
                observed_essays.add(essay_id)
                _schedule_requeue(essay_id, job_id, delay=0.0, restore_status=None)
                summary["requeued"] += 1
            else:
                logger.error(
                    "[writing-reaper] terminal-fail stuck job essay=%s (attempts exhausted)",
                    essay_id,
                )
                # regrade-resilience: restore the pre-regrade good status persisted
                # on the job (job_payload.restore_status) instead of stranding a
                # previously graded/reviewed/delivered essay in 'failed'.
                observed_essays.add(essay_id)
                _mark_failed(essay_id, job_id, stuck_exc, kind="StuckTimeout",
                             restore_status=job_restore)
                summary["failed"] += 1
        except Exception as exc:  # noqa: BLE001 — one bad job must not stop the sweep
            logger.exception("[writing-reaper] recovery failed essay=%s: %s", essay_id, exc)
            summary["skipped"] += 1

    # Snapshot after ALL recovery attempts: no delay to this sweep's writes.
    # Reporting still extends total sweep duration by its bounded async work.
    # The best-effort writer may have partially failed: read canonical state,
    # never infer an outcome or observed IDs from the summary counters.
    if observed_essays:
        try:
            await observe_writing_batch(list(observed_essays))
        except Exception:
            logger.warning("core_writing_reaper_observation_unavailable")
    return summary


# ── Read paths ───────────────────────────────────────────────────────

_ALLOWED_STATUSES = {"pending", "grading", "graded", "reviewed", "delivered", "failed"}
_ALLOWED_QUEUE_SORTS = {"recent", "next_lesson"}
_REVIEW_VIEW_STATUSES: dict[str, tuple[str, ...]] = {
    "all_active": ("queued", "claimed", "edited"),
    "queued": ("queued",),
    "my_claims": ("claimed", "edited"),
    "delivered": ("delivered",),
}
_WAITING_QUEUE_STATUSES = {"graded", "reviewed"}
_VN_TZ = timezone(timedelta(hours=7))
_RECENT_SUMMARY_BANDS = 4
_RECURRING_SUMMARY_WINDOW = 10
_QUEUE_SELECT = (
    "id, student_id, task_type, status, analysis_level, selected_model, "
    "word_count, created_at, delivered_at, error_message, sitting_id, "
    "grading_skipped_at"
)


def list_essays(
    *,
    status: Optional[str] = None,
    student_id: Optional[str] = None,
    cohort_id: Optional[str] = None,
    owner_id: Optional[str] = None,
    mock: Optional[bool] = None,
    limit: int = 50,
    offset: int = 0,
) -> list[dict]:
    """List essays (newest first) with optional status / student / cohort filters,
    enriched for the grade-queue UI with student name+code, overall band, and the
    assignment deadline.

    Enrichment is BATCHED — exactly three extra queries regardless of page size
    (students, feedback, assignments), so there is no N+1. `cohort_id` scopes to
    essays whose student has an active membership in that cohort.

    W-3 — `owner_id` None = admin see-all (unchanged). When set (instructor mode),
    the result is scoped to owned essays (2-branch: assignment ∪ student) and any
    student_id/cohort_id filter must belong to the owner (else PermissionError).
    """
    if status and status not in _ALLOWED_STATUSES:
        raise HTTPException(400, f"Invalid status: {clip_user_value(status)!r}")

    # W-3 — instructor ownership gate on the requested filters (fail-closed).
    if owner_id is not None:
        owner = str(owner_id)
        if student_id:
            srow = (supabase_admin.table("students").select("id, instructor_id")
                    .eq("id", student_id).limit(1).execute().data or [None])[0]
            if not srow or srow.get("instructor_id") != owner:
                raise PermissionError(f"list_essays: student {student_id} không thuộc instructor {owner}")
        if cohort_id:
            crow = (supabase_admin.table("cohorts").select("id, created_by")
                    .eq("id", cohort_id).limit(1).execute().data or [None])[0]
            if not crow or crow.get("created_by") != owner:
                raise PermissionError(f"list_essays: cohort {cohort_id} không thuộc instructor {owner}")

    q = (
        supabase_admin.table("writing_essays")
        .select(_QUEUE_SELECT)
        .is_("deleted_at", "null")          # hide soft-deleted essays
        .order("created_at", desc=True)
    )
    # Mock filter: the mock-writing review lives in its own queue tab, so the
    # regular tabs pass mock=False (exclude), the Mock tab passes mock=True.
    if mock is True:
        q = q.not_.is_("sitting_id", "null")
    elif mock is False:
        q = q.is_("sitting_id", "null")
    if status:
        q = q.eq("status", status)
    if student_id:
        q = q.eq("student_id", student_id)
    if cohort_id:
        # Cohort scope starts from the canonical active membership roster.
        cohort_student_ids = active_student_ids_for_cohort(
            supabase_admin, cohort_id)
        if not cohort_student_ids:
            return []
        q = q.in_("student_id", cohort_student_ids)

    # W-3 — scope to owned essays (2-branch) in instructor mode. Fail-closed:
    # no owned essays → empty result (never an unscoped list).
    if owner_id is not None:
        from services.instructor_access import instructor_owned_essay_ids  # local — avoid cycle
        owned_ids = instructor_owned_essay_ids(owner_id)
        if not owned_ids:
            return []
        q = q.in_("id", owned_ids)

    r = q.range(offset, offset + limit - 1).execute()
    rows = r.data or []
    if not rows:
        return rows

    return _enrich_essay_queue_rows(rows)


def _parse_utc_ts(value: object) -> Optional[datetime]:
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _vn_today_iso(now: datetime) -> str:
    return now.astimezone(_VN_TZ).date().isoformat()


def _chunked_ids(ids: list[str], size: int = 25):
    for offset in range(0, len(ids), size):
        yield ids[offset:offset + size]


def _paged_table_rows(build, *, page_size: int = 1000, key: str = "id") -> list[dict]:
    rows: list[dict] = []
    start = 0
    seen_pages: set[str] = set()
    seen_keys: set[str] = set()
    while True:
        page = build().range(start, start + page_size - 1).execute().data or []
        if page:
            page_sig = repr(page)
            if page_sig in seen_pages:
                raise RuntimeError("Paginated query repeated page.")
            seen_pages.add(page_sig)
            for row in page:
                if isinstance(row, dict) and row.get(key) is not None:
                    row_key = str(row[key])
                    if row_key in seen_keys:
                        raise RuntimeError("Paginated query returned overlapping row.")
                    seen_keys.add(row_key)
        rows.extend(page)
        if len(page) != page_size:
            return rows
        start += page_size


def _ai_feedback_created_map(
    essay_ids: list[str],
    *,
    chunk_size: int = 200,
) -> dict[str, str]:
    """Return latest non-composed (AI-graded) feedback created_at per essay."""
    unique_ids = sorted({str(eid) for eid in essay_ids if eid})
    if not unique_ids:
        return {}
    best: dict[str, tuple[int, str]] = {}
    for chunk in _chunked_ids(unique_ids, chunk_size):
        # version-management: inspect all versions so composed human edits don't reset AI wait time (FR-068).
        for f in _paged_table_rows(
            lambda c=chunk: supabase_admin.table("writing_feedback")
            .select("id, essay_id, version, source, model_used, created_at")
            .in_("essay_id", c)
            .order("id"),
            key="id",
        ):
            if f.get("source") == "composed" or f.get("model_used") == "composed":
                continue
            eid = str(f.get("essay_id") or "")
            created = f.get("created_at")
            if not eid or not created:
                continue
            try:
                version = int(f.get("version") or 0)
            except (TypeError, ValueError):
                version = 0
            candidate = (version, str(created))
            if eid not in best or candidate > best[eid]:
                best[eid] = candidate
    return {eid: created for eid, (_ver, created) in best.items()}


def _waited_from_for(essay: dict, feedback_created_at: Optional[str]) -> Optional[str]:
    # FR-068: overdue wait starts when AI finished grading; failed essays wait from submit.
    if essay.get("status") == "failed":
        return essay.get("created_at")
    return feedback_created_at or essay.get("created_at")


def _is_overdue_by_hours(
    essay: dict,
    waited_from: Optional[str],
    overdue_hours: Optional[int],
    now: datetime,
) -> Optional[bool]:
    if essay.get("status") == "delivered":
        return False
    if overdue_hours is None:
        return None
    anchor = _parse_utc_ts(waited_from) or _parse_utc_ts(essay.get("created_at"))
    if anchor is None:
        return None
    return (now - anchor) >= timedelta(hours=overdue_hours)


def _student_cohort_and_next_lesson(
    student_ids: list[str],
    today_iso: str,
    *,
    chunk_size: int = 25,
    raise_on_error: bool = False,
) -> tuple[dict[str, dict], dict[str, str]]:
    if not student_ids:
        return {}, {}
    memberships: list[dict] = []
    try:
        for chunk in _chunked_ids(sorted(set(student_ids)), chunk_size):
            rows = _paged_table_rows(
                lambda c=chunk: supabase_admin.table("student_cohort_memberships")
                .select("id, student_id, cohort_id, created_at")
                .in_("student_id", c)
                .eq("is_active", True)
                .order("id")
            )
            memberships.extend(rows)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[essays] cohort membership lookup failed: %s", exc)
        if raise_on_error:
            raise HTTPException(503, "Không thể tải số bài của lớp học hôm nay.") from exc
        return {}, {}

    cohort_ids = sorted({str(m["cohort_id"]) for m in memberships if m.get("cohort_id")})
    if not cohort_ids:
        return {}, {}

    cohort_names: dict[str, Optional[str]] = {}
    next_dates: dict[str, str] = {}
    try:
        for chunk in _chunked_ids(cohort_ids, chunk_size):
            for c in (supabase_admin.table("cohorts").select("id, name").in_("id", chunk).execute().data or []):
                if c.get("id"):
                    cohort_names[str(c["id"])] = c.get("name")
            for lesson in _paged_table_rows(
                lambda c=chunk: supabase_admin.table("class_lessons")
                .select("id, cohort_id, lesson_date")
                .in_("cohort_id", c)
                .gte("lesson_date", today_iso)
                .order("id")
            ):
                cid = str(lesson.get("cohort_id") or "")
                ldate = lesson.get("lesson_date")
                if cid and isinstance(ldate, str) and ldate:
                    if cid not in next_dates or ldate < next_dates[cid]:
                        next_dates[cid] = ldate
    except Exception as exc:  # noqa: BLE001
        logger.warning("[essays] class lesson lookup failed: %s", exc)
        if raise_on_error:
            raise HTTPException(503, "Không thể tải số bài của lớp học hôm nay.") from exc

    by_student: dict[str, list[tuple[bool, str, str, str]]] = {}
    for m in memberships:
        sid = str(m.get("student_id") or "")
        cid = str(m.get("cohort_id") or "")
        if not sid or not cid:
            continue
        ldate = next_dates.get(cid)
        cname = cohort_names.get(cid)
        by_student.setdefault(sid, []).append((ldate is None, ldate or "", str(cname or ""), cid))

    cohort_map: dict[str, dict] = {}
    next_date_map: dict[str, str] = {}
    for sid, candidates in by_student.items():
        candidates.sort()
        _, ldate, _, cid = candidates[0]
        cohort_map[sid] = {"id": cid, "name": cohort_names.get(cid)}
        if ldate:
            next_date_map[sid] = ldate
    return cohort_map, next_date_map


def _instructor_reviews_for_essays(
    essay_ids: list[str],
    *,
    chunk_size: int = 25,
    raise_on_error: bool = False,
) -> dict[str, dict]:
    if not essay_ids:
        return {}
    reviews: list[dict] = []
    try:
        for chunk in _chunked_ids(sorted(set(essay_ids)), chunk_size):
            rows = (
                supabase_admin.table("instructor_reviews")
                .select("id, essay_id, status, claimed_by, claimed_at")
                .in_("essay_id", chunk)
                .execute()
            ).data or []
            reviews.extend(rows)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[essays] instructor_reviews lookup failed: %s", exc)
        if raise_on_error:
            raise
        return {}

    claimers = sorted({str(r["claimed_by"]) for r in reviews if r.get("claimed_by")})
    claimer_names: dict[str, Optional[str]] = {}
    if claimers:
        try:
            for chunk in _chunked_ids(claimers, chunk_size):
                for u in (supabase_admin.table("users").select("id, display_name, email").in_("id", chunk).execute().data or []):
                    uid = str(u.get("id") or "")
                    if uid:
                        claimer_names[uid] = (u.get("display_name") or "").strip() or u.get("email") or None
        except Exception as exc:  # noqa: BLE001
            logger.warning("[essays] claimer lookup failed: %s", exc)
            if raise_on_error:
                raise

    out: dict[str, dict] = {}
    for r in reviews:
        eid = str(r.get("essay_id") or "")
        if not eid or eid in out:
            continue
        cb = str(r["claimed_by"]) if r.get("claimed_by") else None
        out[eid] = {
            "id": str(r["id"]),
            "status": r.get("status"),
            "claimed_by": cb,
            "claimed_by_name": claimer_names.get(cb) if cb else None,
            "claimed_at": r.get("claimed_at"),
        }
    return out


def _attach_queue_t17_fields(
    rows: list[dict],
    *,
    feedback_created_map: Optional[dict[str, str]] = None,
    overdue_hours: Optional[int],
    now: datetime,
    chunk_size: int = 25,
    raise_on_lesson_error: bool = False,
    raise_on_review_error: bool = False,
) -> list[dict]:
    if not rows:
        return rows
    today_iso = _vn_today_iso(now)
    student_ids = [str(r["student_id"]) for r in rows if r.get("student_id")]
    essay_ids = [str(r["id"]) for r in rows if r.get("id")]
    fb_map = feedback_created_map
    if fb_map is None:
        fb_map = {}
        try:
            fb_map = _ai_feedback_created_map(essay_ids, chunk_size=chunk_size)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[essays] feedback created_at lookup failed: %s", exc)
            if raise_on_review_error:
                raise
    cohort_map, next_date_map = _student_cohort_and_next_lesson(
        student_ids, today_iso, chunk_size=chunk_size, raise_on_error=raise_on_lesson_error,
    )
    review_map = _instructor_reviews_for_essays(
        essay_ids, chunk_size=chunk_size, raise_on_error=raise_on_review_error,
    )
    for r in rows:
        sid = str(r.get("student_id") or "")
        eid = str(r.get("id") or "")
        waited_from = _waited_from_for(r, fb_map.get(eid))
        r["cohort"] = cohort_map.get(sid)
        r["waited_from"] = waited_from
        r["next_lesson_date"] = next_date_map.get(sid)
        r["overdue"] = _is_overdue_by_hours(r, waited_from, overdue_hours, now)
        r["review"] = review_map.get(eid)
    return rows


def _count_today_classes_without_rows(
    today_iso: str,
    *,
    status: Optional[str] = None,
    mock: Optional[bool] = None,
    cohort_id: Optional[str] = None,
    query: Optional[str] = None,
    overdue: bool = False,
    overdue_hours: Optional[int] = None,
    now: Optional[datetime] = None,
) -> int:
    """Count waiting essays with a class lesson today, short-circuiting if no cohort meets today."""
    try:
        lessons = _paged_table_rows(
            lambda: supabase_admin.table("class_lessons")
            .select("id, cohort_id")
            .eq("lesson_date", today_iso)
            .order("id")
        )
        today_cohorts = sorted({str(r["cohort_id"]) for r in lessons if r.get("cohort_id")})
        if not today_cohorts:
            return 0
        members = []
        for chunk in _chunked_ids(today_cohorts, 25):
            members.extend(
                _paged_table_rows(
                    lambda c=chunk: supabase_admin.table("student_cohort_memberships")
                    .select("id, student_id")
                    .in_("cohort_id", c)
                    .eq("is_active", True)
                    .order("id")
                )
            )
        today_students = sorted({str(m["student_id"]) for m in members if m.get("student_id")})
        if not today_students:
            return 0
        if cohort_id:
            cohort_students = set(active_student_ids_for_cohort(supabase_admin, cohort_id))
            today_students = [sid for sid in today_students if sid in cohort_students]
            if not today_students:
                return 0

        needle = (query or "").strip().lower()
        if needle:
            matched_students: set[str] = set()
            for stu_chunk in _chunked_ids(today_students, 200):
                for s in _paged_table_rows(
                    lambda c=stu_chunk: supabase_admin.table("students")
                    .select("id, full_name, student_code")
                    .in_("id", c)
                    .order("id")
                ):
                    sid = str(s.get("id") or "")
                    if sid and (
                        needle in str(s.get("full_name") or "").lower()
                        or needle in str(s.get("student_code") or "").lower()
                        or sid.lower() == needle
                    ):
                        matched_students.add(sid)
            today_students = [sid for sid in today_students if sid in matched_students]
            if not today_students:
                return 0

        statuses = [status] if status in _WAITING_QUEUE_STATUSES else list(_WAITING_QUEUE_STATUSES)
        candidate_rows: list[dict] = []
        seen_essay_ids: set[str] = set()
        select_cols = "id, status, created_at" if overdue else "id"
        for chunk in _chunked_ids(today_students, 25):
            def _build_essay_count_query(c=chunk):
                q = (
                    supabase_admin.table("writing_essays")
                    .select(select_cols)
                    .in_("student_id", c)
                    .in_("status", statuses)
                    .is_("deleted_at", "null")
                    .order("id")
                )
                if mock is True:
                    q = q.not_.is_("sitting_id", "null")
                elif mock is False:
                    q = q.is_("sitting_id", "null")
                return q

            for row in _paged_table_rows(_build_essay_count_query):
                eid = str(row.get("id") or "")
                if eid:
                    if eid in seen_essay_ids:
                        continue
                    seen_essay_ids.add(eid)
                candidate_rows.append(row)

        if not overdue or not candidate_rows:
            return len(candidate_rows)
        if overdue_hours is None:
            raise HTTPException(503, "Không thể tải ngưỡng quá hạn chấm bài từ hệ thống.")

        effective_now = now or datetime.now(timezone.utc)
        essay_ids = sorted({str(r["id"]) for r in candidate_rows if r.get("id")})
        fb_created = _ai_feedback_created_map(essay_ids)
        return sum(
            1 for r in candidate_rows
            if _is_overdue_by_hours(r, _waited_from_for(r, fb_created.get(str(r.get("id") or ""))), overdue_hours, effective_now)
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.exception("[essays] today-class queue count failed")
        raise HTTPException(503, "Không thể đếm bài của lớp học hôm nay từ cơ sở dữ liệu.") from exc


_queue_pg_engines: dict[int, AsyncEngine] = {}


def set_queue_pg_engine(engine: Optional[AsyncEngine], *, loop_id: Optional[int] = None) -> None:
    if engine is None:
        if loop_id is None:
            _queue_pg_engines.clear()
        else:
            _queue_pg_engines.pop(loop_id, None)
        return
    target_loop = loop_id if loop_id is not None else 0
    _queue_pg_engines[target_loop] = engine


def _get_queue_engine() -> Optional[AsyncEngine]:
    url = getattr(settings, "ASYNC_DATABASE_URL", "") or ""
    if not url:
        return None
    try:
        loop_id = id(asyncio.get_running_loop())
    except RuntimeError:
        loop_id = 0
    engine = _queue_pg_engines.get(loop_id) or _queue_pg_engines.get(0)
    if engine is None:
        engine = create_asyncpg_engine(url, pool_size=2, max_overflow=2, pool_pre_ping=True)
        _queue_pg_engines[loop_id] = engine
    return engine


def should_use_pg_queue() -> bool:
    url = getattr(settings, "ASYNC_DATABASE_URL", "") or ""
    if not url:
        return False
    if type(list_essays_page).__name__ in ("MagicMock", "NonCallableMagicMock", "AsyncMock"):
        return False
    if type(supabase_admin).__name__ in ("_FakeSupabase", "MagicMock", "NonCallableMagicMock"):
        return False
    return _get_queue_engine() is not None


_PG_QUEUE_SQL = sa_text("""
WITH next_lessons AS (
    SELECT cohort_id, MIN(lesson_date) AS next_lesson_date
    FROM public.class_lessons
    WHERE lesson_date >= :today_date
    GROUP BY cohort_id
),
student_cohort AS (
    SELECT DISTINCT ON (scm.student_id)
        scm.student_id,
        scm.cohort_id,
        c.name AS cohort_name,
        nl.next_lesson_date::text AS next_lesson_date
    FROM public.student_cohort_memberships AS scm
    JOIN public.cohorts AS c ON c.id = scm.cohort_id
    LEFT JOIN next_lessons AS nl ON nl.cohort_id = scm.cohort_id
    WHERE scm.is_active = TRUE
    ORDER BY scm.student_id, (nl.next_lesson_date IS NULL), nl.next_lesson_date, c.name NULLS LAST, scm.cohort_id
),
filtered AS MATERIALIZED (
    SELECT
        e.id, e.student_id, e.task_type, e.status,
        e.analysis_level, e.selected_model, e.word_count,
        e.created_at, e.delivered_at, e.error_message,
        e.sitting_id, e.grading_skipped_at,
        s.full_name AS student_full_name,
        s.student_code,
        CASE
            WHEN e.status = 'failed' THEN e.created_at
            ELSE COALESCE(fb.created_at, e.created_at)
        END AS waited_from,
        sc.cohort_id,
        sc.cohort_name,
        sc.next_lesson_date
    FROM public.writing_essays AS e
    JOIN public.students AS s ON s.id = e.student_id
    LEFT JOIN LATERAL (
        SELECT wf.created_at
        FROM public.writing_feedback AS wf
        WHERE wf.essay_id = e.id
          AND COALESCE(wf.source, '') <> 'composed'
          AND COALESCE(wf.model_used, '') <> 'composed'
        ORDER BY wf.version DESC NULLS LAST, wf.created_at DESC
        LIMIT 1
    ) AS fb ON TRUE
    LEFT JOIN student_cohort AS sc ON sc.student_id = e.student_id
    WHERE e.deleted_at IS NULL
      AND (CAST(:status AS text) IS NULL OR e.status = CAST(:status AS text))
      AND (
          CAST(:mock AS boolean) IS NULL
          OR (CAST(:mock AS boolean) IS TRUE AND e.sitting_id IS NOT NULL)
          OR (CAST(:mock AS boolean) IS FALSE AND e.sitting_id IS NULL)
      )
      AND (
          CAST(:mock_exam_id AS uuid) IS NULL
          OR EXISTS (
              SELECT 1 FROM public.mock_exam_sittings AS mes
              WHERE mes.id = e.sitting_id
                AND mes.mock_exam_id = CAST(:mock_exam_id AS uuid)
          )
      )
      AND (
          CAST(:cohort_id AS uuid) IS NULL
          OR EXISTS (
              SELECT 1 FROM public.student_cohort_memberships AS scm2
              WHERE scm2.student_id = e.student_id
                AND scm2.cohort_id = CAST(:cohort_id AS uuid)
                AND scm2.is_active = TRUE
          )
      )
      AND (
          CAST(:needle AS text) IS NULL
          OR pg_catalog.strpos(pg_catalog.lower(s.full_name), CAST(:needle AS text)) > 0
          OR pg_catalog.strpos(pg_catalog.lower(s.student_code), CAST(:needle AS text)) > 0
          OR pg_catalog.lower(s.id::text) = CAST(:needle AS text)
      )
      AND (
          NOT :overdue
          OR (
              e.status <> 'delivered'
              AND CAST(:overdue_hours AS integer) IS NOT NULL
              AND COALESCE(
                  CASE WHEN e.status = 'failed' THEN e.created_at ELSE COALESCE(fb.created_at, e.created_at) END,
                  e.created_at
              ) <= (CAST(:now_ts AS timestamptz) - pg_catalog.make_interval(hours => CAST(:overdue_hours AS integer)))
          )
      )
      AND (
          CAST(:review_view AS text) IS NULL
          OR EXISTS (
              SELECT 1 FROM public.instructor_reviews AS irf
              WHERE irf.essay_id = e.id
                AND (
                    (CAST(:review_view AS text) = 'all_active' AND irf.status IN ('queued', 'claimed', 'edited'))
                    OR (CAST(:review_view AS text) = 'queued' AND irf.status = 'queued')
                    OR (CAST(:review_view AS text) = 'my_claims' AND irf.status IN ('claimed', 'edited') AND irf.claimed_by::text = CAST(:claimed_by AS text))
                    OR (CAST(:review_view AS text) = 'delivered' AND irf.status = 'delivered')
                )
          )
      )
),
counted AS (
    SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (
            WHERE NOT :ai_failed
              AND COALESCE(CAST(:review_view AS text), '') <> 'delivered'
              AND (CAST(:status AS text) IS NULL OR CAST(:status AS text) IN ('graded', 'reviewed'))
              AND status IN ('graded', 'reviewed')
        )::int AS remaining,
        COUNT(*) FILTER (
            WHERE NOT :ai_failed
              AND COALESCE(CAST(:review_view AS text), '') <> 'delivered'
              AND (CAST(:status AS text) IS NULL OR CAST(:status AS text) IN ('graded', 'reviewed'))
              AND status IN ('graded', 'reviewed')
              AND next_lesson_date = :today_iso
        )::int AS remaining_today_classes
    FROM filtered
),
paged AS (
    SELECT
        f.*,
        ROW_NUMBER() OVER () AS ord
    FROM (
        SELECT *
        FROM filtered
        ORDER BY
            CASE WHEN :sort_next_lesson THEN (next_lesson_date IS NULL) END ASC NULLS LAST,
            CASE WHEN :sort_next_lesson THEN next_lesson_date END ASC NULLS LAST,
            CASE WHEN :sort_next_lesson THEN waited_from END ASC NULLS LAST,
            CASE WHEN :sort_next_lesson THEN id END ASC NULLS LAST,
            CASE WHEN NOT :sort_next_lesson THEN created_at END DESC NULLS LAST,
            CASE WHEN NOT :sort_next_lesson THEN id END DESC NULLS LAST
        LIMIT :limit OFFSET :offset
    ) AS f
),
paged_enriched AS (
    SELECT
        p.ord,
        pg_catalog.jsonb_build_object(
            'id', p.id::text,
            'student_id', p.student_id::text,
            'task_type', p.task_type,
            'status', p.status,
            'analysis_level', p.analysis_level,
            'selected_model', p.selected_model,
            'word_count', p.word_count,
            'created_at', p.created_at,
            'delivered_at', p.delivered_at,
            'error_message', p.error_message,
            'sitting_id', p.sitting_id::text,
            'grading_skipped_at', p.grading_skipped_at,
            'student_full_name', p.student_full_name,
            'student_code', p.student_code,
            'deadline', (SELECT MIN(a.deadline) FROM public.writing_assignments AS a WHERE a.essay_id = p.id),
            'band', fb_row.overall_band_score,
            'feedback_json', CASE WHEN p.task_type = 'task1_academic' THEN fb_row.feedback_json ELSE NULL END,
            'waited_from', p.waited_from,
            'next_lesson_date', p.next_lesson_date,
            'cohort', CASE
                WHEN p.cohort_id IS NOT NULL THEN pg_catalog.jsonb_build_object('id', p.cohort_id::text, 'name', p.cohort_name)
                ELSE NULL
            END,
            'review', CASE
                WHEN ir.id IS NOT NULL THEN pg_catalog.jsonb_build_object(
                    'id', ir.id::text,
                    'status', ir.status,
                    'claimed_by', ir.claimed_by::text,
                    'claimed_by_name', NULLIF(COALESCE(NULLIF(pg_catalog.btrim(u.display_name), ''), u.email), ''),
                    'claimed_at', ir.claimed_at
                )
                ELSE NULL
            END
        ) AS row_json
    FROM paged AS p
    LEFT JOIN LATERAL (
        SELECT overall_band_score, feedback_json
        FROM public.writing_feedback_current
        WHERE essay_id = p.id
        LIMIT 1
    ) AS fb_row ON TRUE
    LEFT JOIN LATERAL (
        SELECT id, status, claimed_by, claimed_at
        FROM public.instructor_reviews
        WHERE essay_id = p.id
        LIMIT 1
    ) AS ir ON TRUE
    LEFT JOIN public.users AS u ON u.id = ir.claimed_by
)
SELECT pg_catalog.jsonb_build_object(
    'total', COALESCE((SELECT total FROM counted), 0),
    'remaining', COALESCE((SELECT remaining FROM counted), 0),
    'remaining_today_classes', COALESCE((SELECT remaining_today_classes FROM counted), 0),
    'items', COALESCE(
        (SELECT pg_catalog.jsonb_agg(pe.row_json ORDER BY pe.ord) FROM paged_enriched AS pe),
        '[]'::jsonb
    )
) AS payload
""")


async def alist_essays_page_pg(
    *,
    status: Optional[str] = None,
    cohort_id: Optional[str] = None,
    mock: Optional[bool] = None,
    query: Optional[str] = None,
    overdue: bool = False,
    limit: int = 25,
    offset: int = 0,
    sort: Optional[str] = None,
    mock_exam_id: Optional[str] = None,
    ai_failed: bool = False,
    review_view: Optional[str] = None,
    claimed_by: Optional[str] = None,
    overdue_hours: Optional[int] = None,
    now: Optional[datetime] = None,
) -> dict:
    if status and status not in _ALLOWED_STATUSES:
        raise HTTPException(400, f"Invalid status: {clip_user_value(status)!r}")
    if sort is not None and sort not in _ALLOWED_QUEUE_SORTS:
        raise HTTPException(400, f"Invalid sort: {clip_user_value(sort)!r}")
    if review_view is not None and review_view not in _REVIEW_VIEW_STATUSES:
        raise HTTPException(400, f"Invalid review_view: {clip_user_value(review_view)!r}")
    if overdue and overdue_hours is None:
        raise HTTPException(503, "Không thể tải ngưỡng quá hạn chấm bài từ hệ thống.")
    if ai_failed:
        if status is not None and status != "failed":
            return {
                "items": [], "total": 0, "limit": limit, "offset": offset,
                "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
                "overdue_hours": overdue_hours,
            }
        status = "failed"
    if mock_exam_id is not None and mock is False:
        return {
            "items": [], "total": 0, "limit": limit, "offset": offset,
            "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
            "overdue_hours": overdue_hours,
        }
    claimed_owner = (claimed_by or "").strip() or None
    if review_view == "my_claims" and not claimed_owner:
        return {
            "items": [], "total": 0, "limit": limit, "offset": offset,
            "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
            "overdue_hours": overdue_hours,
        }

    engine = _get_queue_engine()
    if engine is None:
        return await asyncio.to_thread(
            list_essays_page,
            status=status,
            cohort_id=cohort_id,
            mock=mock,
            query=query,
            overdue=overdue,
            limit=limit,
            offset=offset,
            sort=sort,
            mock_exam_id=mock_exam_id,
            ai_failed=ai_failed,
            review_view=review_view,
            claimed_by=claimed_owner,
            overdue_hours=overdue_hours,
            now=now,
        )

    effective_now = now or datetime.now(timezone.utc)
    today_iso = _vn_today_iso(effective_now)
    today_date = date.fromisoformat(today_iso)
    effective_mock = True if (mock is True or mock_exam_id is not None) else mock
    needle = (query or "").strip().lower() or None

    try:
        async with engine.connect() as conn:
            result = await conn.execute(
                _PG_QUEUE_SQL,
                {
                    "today_date": today_date,
                    "today_iso": today_iso,
                    "status": status,
                    "mock": effective_mock,
                    "mock_exam_id": uuid.UUID(mock_exam_id) if mock_exam_id else None,
                    "cohort_id": uuid.UUID(cohort_id) if cohort_id else None,
                    "needle": needle,
                    "overdue": bool(overdue),
                    "overdue_hours": overdue_hours,
                    "now_ts": effective_now,
                    "ai_failed": bool(ai_failed),
                    "review_view": review_view,
                    "claimed_by": claimed_owner,
                    "sort_next_lesson": sort == "next_lesson",
                    "limit": max(1, min(int(limit), 100)),
                    "offset": max(0, int(offset)),
                },
            )
            raw_payload = result.scalar_one()
    except Exception as exc:  # noqa: BLE001
        logger.exception("[essays] pg queue query failed (status=%s sort=%s)", status, sort)
        raise HTTPException(503, "Không thể tải hàng chờ Writing từ cơ sở dữ liệu.") from exc

    if isinstance(raw_payload, str):
        raw_payload = json.loads(raw_payload)
    items = list(raw_payload.get("items") or [])
    for row in items:
        fb_json = row.pop("feedback_json", None)
        row["task1_image_missing"] = (
            _feedback_flags_missing_image(fb_json)
            if row.get("task_type") == "task1_academic" and fb_json is not None
            else False
        )
        row["overdue"] = _is_overdue_by_hours(row, row.get("waited_from"), overdue_hours, effective_now)

    return {
        "items": items,
        "total": int(raw_payload.get("total") or 0),
        "limit": limit,
        "offset": offset,
        "total_complete": True,
        "remaining": int(raw_payload.get("remaining") or 0),
        "remaining_today_classes": int(raw_payload.get("remaining_today_classes") or 0),
        "overdue_hours": overdue_hours,
    }


def _list_essays_page_python(
    *,
    status: Optional[str],
    statuses_filter: Optional[tuple[str, ...]] = None,
    cohort_id: Optional[str],
    mock: Optional[bool],
    mock_exam_id: Optional[str],
    query: Optional[str],
    overdue: bool,
    sort: Optional[str],
    limit: int,
    offset: int,
    overdue_hours: Optional[int],
    ai_failed: bool,
    review_view: Optional[str] = None,
    claimed_by: Optional[str] = None,
    now: datetime,
    count_only: bool = False,
) -> dict:
    if overdue and overdue_hours is None:
        raise HTTPException(503, "Không thể tải ngưỡng quá hạn chấm bài từ hệ thống.")

    claimed_owner = (claimed_by or "").strip() or None
    if review_view == "my_claims" and not claimed_owner:
        return {
            "items": [], "total": 0, "limit": limit, "offset": offset,
            "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
            "overdue_hours": overdue_hours,
        }

    if mock_exam_id is not None and mock is False:
        return {
            "items": [], "total": 0, "limit": limit, "offset": offset,
            "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
            "overdue_hours": overdue_hours,
        }

    try:
        if mock_exam_id is not None:
            sitting_rows = _paged_table_rows(
                lambda: supabase_admin.table("mock_exam_sittings").select("id").eq("mock_exam_id", mock_exam_id).order("id")
            )
            sitting_ids = [str(s["id"]) for s in sitting_rows if s.get("id")]
            if not sitting_ids:
                return {
                    "items": [], "total": 0, "limit": limit, "offset": offset,
                    "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
                    "overdue_hours": overdue_hours,
                }
        else:
            sitting_ids = []

        cohort_student_ids: Optional[list[str]] = None
        if cohort_id:
            cohort_student_ids = active_student_ids_for_cohort(supabase_admin, cohort_id)
            if not cohort_student_ids:
                return {
                    "items": [], "total": 0, "limit": limit, "offset": offset,
                    "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
                    "overdue_hours": overdue_hours,
                }

        needle = (query or "").strip().lower()
        matched_students_map: Optional[dict[str, dict]] = None
        filtered_student_ids: Optional[list[str]] = cohort_student_ids
        if needle:
            student_rows = _paged_table_rows(
                lambda: supabase_admin.table("students").select("id, full_name, student_code").order("id")
            )
            matched_students_map = {}
            allowed_cohort_set = set(cohort_student_ids) if cohort_student_ids is not None else None
            for s in student_rows:
                sid = str(s.get("id") or "")
                if not sid:
                    continue
                if allowed_cohort_set is not None and sid not in allowed_cohort_set:
                    continue
                if (
                    needle in str(s.get("full_name") or "").lower()
                    or needle in str(s.get("student_code") or "").lower()
                    or sid.lower() == needle
                ):
                    matched_students_map[sid] = s
            filtered_student_ids = sorted(matched_students_map)
            if not filtered_student_ids:
                return {
                    "items": [], "total": 0, "limit": limit, "offset": offset,
                    "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
                    "overdue_hours": overdue_hours,
                }

        review_essay_ids: Optional[list[str]] = None
        if review_view is not None:
            target_review_statuses = list(_REVIEW_VIEW_STATUSES[review_view])

            def _build_review_query():
                rq = (
                    supabase_admin.table("instructor_reviews")
                    .select("id, essay_id, status, claimed_by")
                    .in_("status", target_review_statuses)
                    .order("id")
                )
                if review_view == "my_claims":
                    rq = rq.eq("claimed_by", claimed_owner)
                return rq

            rev_rows = _paged_table_rows(_build_review_query)
            review_essay_ids = sorted({str(r["essay_id"]) for r in rev_rows if r.get("essay_id")})
            if not review_essay_ids:
                return {
                    "items": [], "total": 0, "limit": limit, "offset": offset,
                    "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
                    "overdue_hours": overdue_hours,
                }

        def _base_query():
            q = supabase_admin.table("writing_essays").select(_QUEUE_SELECT).is_("deleted_at", "null").order("id")
            if status:
                q = q.eq("status", status)
            elif statuses_filter:
                q = q.in_("status", list(statuses_filter))
            if mock is True or mock_exam_id is not None:
                q = q.not_.is_("sitting_id", "null")
            elif mock is False:
                q = q.is_("sitting_id", "null")
            return q

        if sitting_ids:
            raw_rows: list[dict] = []
            for s_chunk in _chunked_ids(sitting_ids, 200):
                raw_rows.extend(_paged_table_rows(lambda c=s_chunk: _base_query().in_("sitting_id", c)))
        elif filtered_student_ids is not None:
            raw_rows = []
            for stu_chunk in _chunked_ids(filtered_student_ids, 200):
                raw_rows.extend(_paged_table_rows(lambda c=stu_chunk: _base_query().in_("student_id", c)))
        elif review_essay_ids is not None:
            raw_rows = []
            for eid_chunk in _chunked_ids(review_essay_ids, 200):
                raw_rows.extend(_paged_table_rows(lambda c=eid_chunk: _base_query().in_("id", c)))
        else:
            raw_rows = _paged_table_rows(_base_query)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.exception("[essays] fallback queue scan failed")
        raise HTTPException(503, "Không thể tải hàng chờ Writing từ cơ sở dữ liệu.") from exc

    if sitting_ids and filtered_student_ids is not None:
        allowed_stu = set(filtered_student_ids)
        raw_rows = [r for r in raw_rows if str(r.get("student_id") or "") in allowed_stu]
    if (sitting_ids or filtered_student_ids is not None) and review_essay_ids is not None:
        allowed_rev = set(review_essay_ids)
        raw_rows = [r for r in raw_rows if str(r.get("id") or "") in allowed_rev]

    if not raw_rows:
        return {
            "items": [], "total": 0, "limit": limit, "offset": offset,
            "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
            "overdue_hours": overdue_hours,
        }

    today_iso = _vn_today_iso(now)
    is_waiting_scope = status in (None, "graded", "reviewed") and not ai_failed and review_view != "delivered"
    need_fb_dates = (sort == "next_lesson") or overdue
    fb_created: dict[str, str] = {}
    if need_fb_dates:
        essay_ids = sorted({str(r["id"]) for r in raw_rows if r.get("id")})
        try:
            fb_created = _ai_feedback_created_map(essay_ids)
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("[essays] feedback created_at lookup failed")
            raise HTTPException(503, "Không thể tải thời điểm chờ chấm của hàng chờ Writing.") from exc

    student_next_dates: dict[str, str] = {}
    if sort == "next_lesson" or is_waiting_scope:
        try:
            lessons = _paged_table_rows(
                lambda: supabase_admin.table("class_lessons")
                .select("id, cohort_id, lesson_date")
                .gte("lesson_date", today_iso)
                .order("id")
            )
            cohort_next: dict[str, str] = {}
            for lesson in lessons:
                cid = str(lesson.get("cohort_id") or "")
                ldate = lesson.get("lesson_date")
                if cid and isinstance(ldate, str) and ldate:
                    if cid not in cohort_next or ldate < cohort_next[cid]:
                        cohort_next[cid] = ldate
            if cohort_next:
                unique_sids = sorted({str(r["student_id"]) for r in raw_rows if r.get("student_id")})
                memberships: list[dict] = []
                for chunk in _chunked_ids(unique_sids, 200):
                    memberships.extend(
                        _paged_table_rows(
                            lambda c=chunk: supabase_admin.table("student_cohort_memberships")
                            .select("id, student_id, cohort_id")
                            .in_("student_id", c)
                            .eq("is_active", True)
                            .order("id")
                        )
                    )
                for m in memberships:
                    sid = str(m.get("student_id") or "")
                    cid = str(m.get("cohort_id") or "")
                    ldate = cohort_next.get(cid)
                    if sid and ldate and (sid not in student_next_dates or ldate < student_next_dates[sid]):
                        student_next_dates[sid] = ldate
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("[essays] lightweight next-lesson lookup failed")
            raise HTTPException(503, "Không thể đếm bài của lớp học hôm nay từ cơ sở dữ liệu.") from exc

    filtered_rows: list[dict] = []
    for r in raw_rows:
        eid = str(r.get("id") or "")
        waited_from = _waited_from_for(r, fb_created.get(eid))
        if overdue and not _is_overdue_by_hours(r, waited_from, overdue_hours, now):
            continue
        r["_waited_from_sort"] = waited_from
        r["_next_lesson_sort"] = student_next_dates.get(str(r.get("student_id") or ""))
        filtered_rows.append(r)

    if sort == "next_lesson":
        filtered_rows.sort(key=lambda r: (
            r.get("_next_lesson_sort") is None,
            str(r.get("_next_lesson_sort") or ""),
            str(r.get("_waited_from_sort") or r.get("created_at") or ""),
            str(r.get("id") or ""),
        ))
    else:
        filtered_rows.sort(key=lambda r: (str(r.get("created_at") or ""), str(r.get("id") or "")), reverse=True)

    remaining = 0
    remaining_today = 0
    if is_waiting_scope:
        for r in filtered_rows:
            if r.get("status") in _WAITING_QUEUE_STATUSES:
                remaining += 1
                if r.get("_next_lesson_sort") == today_iso:
                    remaining_today += 1

    total = len(filtered_rows)
    if count_only:
        return {
            "items": [],
            "total": total,
            "limit": limit,
            "offset": offset,
            "total_complete": True,
            "remaining": remaining,
            "remaining_today_classes": remaining_today,
            "overdue_hours": overdue_hours,
        }
    page_rows = [dict(r) for r in filtered_rows[offset:offset + limit]]
    for r in page_rows:
        r.pop("_waited_from_sort", None)
        r.pop("_next_lesson_sort", None)

    if page_rows:
        if matched_students_map is not None:
            for r in page_rows:
                stu = matched_students_map.get(str(r.get("student_id") or "")) or {}
                r["student_full_name"] = stu.get("full_name", "")
                r["student_code"] = stu.get("student_code", "")
        page_fb_created: dict[str, str]
        try:
            page_rows = _enrich_essay_queue_rows(
                page_rows,
                scope_snapshot=(matched_students_map is not None),
            )
            page_fb_created = (
                fb_created
                if need_fb_dates
                else _ai_feedback_created_map(
                    [str(r["id"]) for r in page_rows if r.get("id")],
                    chunk_size=max(1, min(limit, 25)),
                )
            )
            _attach_queue_t17_fields(
                page_rows,
                feedback_created_map=page_fb_created,
                overdue_hours=overdue_hours,
                now=now,
                chunk_size=max(1, min(limit, 25)),
                raise_on_lesson_error=True,
                raise_on_review_error=True,
            )
        except HTTPException:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("[essays] fallback queue page enrichment failed")
            raise HTTPException(503, "Không thể tải đầy đủ chi tiết hàng chờ viết từ cơ sở dữ liệu.") from exc

    return {
        "items": page_rows,
        "total": total,
        "limit": limit,
        "offset": offset,
        "total_complete": True,
        "remaining": remaining,
        "remaining_today_classes": remaining_today,
        "overdue_hours": overdue_hours,
    }


def list_essays_page(
    *,
    status: Optional[str] = None,
    cohort_id: Optional[str] = None,
    mock: Optional[bool] = None,
    query: Optional[str] = None,
    overdue: bool = False,
    limit: int = 25,
    offset: int = 0,
    sort: Optional[str] = None,
    mock_exam_id: Optional[str] = None,
    ai_failed: bool = False,
    review_view: Optional[str] = None,
    claimed_by: Optional[str] = None,
    overdue_hours: Optional[int] = None,
    now: Optional[datetime] = None,
) -> dict:
    """Server-paginated admin queue with a truthful exact match count.

    PostgreSQL composes every filter, exact total, and page-row snapshot in
    one statement on the default lane. When ``sort='next_lesson'``,
    ``mock_exam_id``, ``review_view`` or threshold-backed ``overdue`` is
    requested, the bounded service filter/sort path computes exact next-lesson
    order, instructor review scope and SLA wait state against
    ``writing_review_hours``.
    """
    if status and status not in _ALLOWED_STATUSES:
        raise HTTPException(400, f"Invalid status: {clip_user_value(status)!r}")
    if sort is not None and sort not in _ALLOWED_QUEUE_SORTS:
        raise HTTPException(400, f"Invalid sort: {clip_user_value(sort)!r}")
    if review_view is not None and review_view not in _REVIEW_VIEW_STATUSES:
        raise HTTPException(400, f"Invalid review_view: {clip_user_value(review_view)!r}")
    if overdue and overdue_hours is None:
        raise HTTPException(503, "Không thể tải ngưỡng quá hạn chấm bài từ hệ thống.")

    effective_now = now or datetime.now(timezone.utc)
    if ai_failed:
        if status is not None and status != "failed":
            return {
                "items": [], "total": 0, "limit": limit, "offset": offset,
                "total_complete": True, "remaining": 0, "remaining_today_classes": 0,
                "overdue_hours": overdue_hours,
            }
        status = "failed"

    if sort == "next_lesson" or mock_exam_id is not None or review_view is not None or overdue:
        return _list_essays_page_python(
            status=status,
            cohort_id=cohort_id,
            mock=mock,
            mock_exam_id=mock_exam_id,
            query=query,
            overdue=overdue,
            sort=sort,
            limit=limit,
            offset=offset,
            overdue_hours=overdue_hours,
            ai_failed=ai_failed,
            review_view=review_view,
            claimed_by=claimed_by,
            now=effective_now,
        )

    receipt = supabase_admin.rpc("fn_admin_writing_queue_page", {
        "p_status": status,
        "p_cohort_id": cohort_id,
        "p_mock": mock,
        "p_query": (query or "").strip() or None,
        "p_overdue": bool(overdue),
        "p_limit": limit,
        "p_offset": offset,
    }).execute().data
    if isinstance(receipt, list) and len(receipt) == 1:
        receipt = receipt[0]
    if (isinstance(receipt, dict)
            and set(receipt) == {"fn_admin_writing_queue_page"}):
        receipt = receipt["fn_admin_writing_queue_page"]
    if not isinstance(receipt, dict):
        raise RuntimeError("Writing queue page receipt is unavailable.")
    essay_ids = receipt.get("essay_ids")
    essay_rows = receipt.get("essay_rows")
    total = receipt.get("total")
    if (not isinstance(essay_ids, list)
            or not isinstance(essay_rows, list)
            or isinstance(total, bool) or not isinstance(total, int)
            or total < 0 or len(essay_ids) > limit
            or any(not isinstance(value, str) or not value for value in essay_ids)
            or len(set(essay_ids)) != len(essay_ids)
            or len(essay_rows) != len(essay_ids)
            or any(not isinstance(row, dict) or row.get("id") != essay_id
                   for row, essay_id in zip(essay_rows, essay_ids))
            or total < len(essay_ids)):
        raise RuntimeError("Writing queue page receipt is malformed.")

    chunk_size = max(1, min(limit, 25))
    is_waiting_scope = (status in (None, "graded", "reviewed")) and not ai_failed and review_view != "delivered"
    try:
        items = _enrich_essay_queue_rows(essay_rows, scope_snapshot=True) if essay_rows else []
        fb_created = (
            _ai_feedback_created_map([str(r["id"]) for r in items if r.get("id")], chunk_size=chunk_size)
            if items
            else {}
        )
        _attach_queue_t17_fields(
            items,
            feedback_created_map=fb_created,
            overdue_hours=overdue_hours,
            now=effective_now,
            chunk_size=chunk_size,
            raise_on_lesson_error=True,
            raise_on_review_error=True,
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.exception("[essays] queue page enrichment failed")
        raise HTTPException(503, "Không thể tải đầy đủ chi tiết hàng chờ viết từ cơ sở dữ liệu.") from exc

    today_iso = _vn_today_iso(effective_now)
    if not is_waiting_scope:
        remaining = 0
        remaining_today = 0
    elif offset == 0 and total <= len(items):
        remaining = sum(1 for r in items if r.get("status") in _WAITING_QUEUE_STATUSES)
        remaining_today = sum(
            1 for r in items
            if r.get("status") in _WAITING_QUEUE_STATUSES and r.get("next_lesson_date") == today_iso
        )
    elif status in _WAITING_QUEUE_STATUSES:
        remaining = total
        remaining_today = _count_today_classes_without_rows(
            today_iso,
            status=status,
            mock=mock,
            cohort_id=cohort_id,
            query=query,
            overdue=overdue,
            overdue_hours=overdue_hours,
            now=effective_now,
        )
    else:
        counts = _list_essays_page_python(
            status=status,
            statuses_filter=_WAITING_QUEUE_STATUSES,
            cohort_id=cohort_id,
            mock=mock,
            mock_exam_id=mock_exam_id,
            query=query,
            overdue=overdue,
            sort="recent",
            limit=1,
            offset=0,
            overdue_hours=overdue_hours,
            ai_failed=ai_failed,
            now=effective_now,
            count_only=True,
        )
        remaining = counts["remaining"]
        remaining_today = counts["remaining_today_classes"]

    return {
        "items": items,
        "total": total,
        "limit": limit,
        "offset": offset,
        "total_complete": True,
        "remaining": remaining,
        "remaining_today_classes": remaining_today,
        "overdue_hours": overdue_hours,
    }


def _enrich_essay_queue_rows(
    rows: list[dict],
    *,
    scope_snapshot: bool = False,
    feedback_created_out: Optional[dict[str, str]] = None,
) -> list[dict]:
    """Batch-enrich only the rows that belong to the requested page.

    A page RPC already snapshots student identity and earliest deadline with
    the matching predicate. Do not overwrite that truth with a later read.
    """

    essay_ids   = [e["id"] for e in rows]
    student_ids = list({e["student_id"] for e in rows if e.get("student_id")})

    # Batch 1 — student name + code.
    students_map: dict = {}
    if student_ids and not scope_snapshot:
        sr = (
            supabase_admin.table("students")
            .select("id, full_name, student_code")
            .in_("id", student_ids).execute()
        )
        students_map = {s["id"]: s for s in (sr.data or [])}

    # Batch 2 — overall band + Task 1 "graded without image" flag. GV-1a: read
    # the CURRENT version via the view so a multi-version essay yields its
    # delivered band, not an arbitrary version. feedback_json carries the D7
    # caveat prefix on overallBandScoreSummary when a task1_academic essay was
    # graded text-only (stale/missing chart) — surfaced so the queue can badge
    # it for a re-grade. Flag computed only for task1_academic rows.
    t1a_ids = {e["id"] for e in rows if e.get("task_type") == "task1_academic"}
    band_map: dict = {}
    image_missing_map: dict = {}
    feedback_created_map: dict = {}
    fr = (
        supabase_admin.table("writing_feedback_current")
        .select("essay_id, overall_band_score, feedback_json, created_at")
        .in_("essay_id", essay_ids).execute()
    )
    for f in (fr.data or []):
        eid = f.get("essay_id")
        if not eid:
            continue
        if eid not in band_map:
            band_map[eid] = f.get("overall_band_score")
        if eid not in feedback_created_map and f.get("created_at"):
            feedback_created_map[eid] = f.get("created_at")
            if feedback_created_out is not None:
                feedback_created_out[eid] = f.get("created_at")
        if eid in t1a_ids and eid not in image_missing_map:
            image_missing_map[eid] = _feedback_flags_missing_image(f.get("feedback_json"))

    # Batch 3 — deadline (writing_assignments.essay_id → writing_essays.id;
    # assignment points to the essay). Earliest non-null deadline wins.
    deadline_map: dict = {}
    if not scope_snapshot:
        ar = (
            supabase_admin.table("writing_assignments")
            .select("essay_id, deadline")
            .in_("essay_id", essay_ids).execute()
        )
        for a in (ar.data or []):
            eid, dl = a.get("essay_id"), a.get("deadline")
            if not eid or dl is None:
                continue
            if eid not in deadline_map or dl < deadline_map[eid]:
                deadline_map[eid] = dl

    for e in rows:
        stu = students_map.get(e["student_id"]) or {}
        if not scope_snapshot:
            e["student_full_name"] = stu.get("full_name")
            e["student_code"]      = stu.get("student_code")
        e["band"]              = band_map.get(e["id"])
        if not scope_snapshot:
            e["deadline"] = deadline_map.get(e["id"])
        # True only for a task1_academic essay whose current grade carries the
        # D7 "graded without image" caveat. Absent/False everywhere else.
        e["task1_image_missing"] = bool(image_missing_map.get(e["id"], False))
    return rows


def _feedback_flags_missing_image(feedback_json) -> bool:
    """True when a writing_feedback row's summary carries the text-only Task 1
    caveat. feedback_json arrives as a dict (Supabase JSONB) or a JSON string
    depending on the client — handle both, and degrade to False on any parse
    failure (a badge must never break the list)."""
    if not feedback_json:
        return False
    if isinstance(feedback_json, str):
        try:
            feedback_json = json.loads(feedback_json)
        except (ValueError, TypeError):
            return False
    if not isinstance(feedback_json, dict):
        return False
    return summary_flags_missing_image(feedback_json.get("overallBandScoreSummary"))


def current_prompt_image_for_essay(essay_id: str) -> Optional[str]:
    """The source prompt image for an essay with no submit-time snapshot.

    It must never substitute chart B for a historical essay answered against
    chart A. Returns None when the link/image is unavailable and never raises.
    """
    try:
        a = (
            supabase_admin.table("writing_assignments")
            .select("prompt_id")
            .eq("essay_id", essay_id)
            .limit(1)
            .execute()
        ).data
        if not a or not a[0].get("prompt_id"):
            return None
        p = (
            supabase_admin.table("writing_prompts")
            .select("prompt_image_url")
            .eq("id", a[0]["prompt_id"])
            .limit(1)
            .execute()
        ).data
        return p[0].get("prompt_image_url") if p else None
    except Exception as exc:  # noqa: BLE001 — degrade to "no fallback"
        logger.warning(
            "[essays] prompt-image fallback lookup failed essay=%s: %s", essay_id, exc
        )
        return None


def reviewed_prompt_facts_for_essay(essay_id: str) -> Optional[dict]:
    """The REVIEWED Task 1 answer key currently on the source prompt for this
    essay, via writing_assignments(essay_id) → writing_prompts. Fallback for an
    essay with no snapshot (submitted before the feature, or admin-created via a
    path that didn't snapshot). Returns None unless the prompt's analysis is
    approved (`prompt_image_analysis_reviewed=true`) — un-reviewed extraction
    never grades. Never raises."""
    try:
        a = (
            supabase_admin.table("writing_assignments")
            .select("prompt_id")
            .eq("essay_id", essay_id)
            .limit(1)
            .execute()
        ).data
        if not a or not a[0].get("prompt_id"):
            return None
        p = (
            supabase_admin.table("writing_prompts")
            .select("prompt_image_analysis, prompt_image_analysis_reviewed")
            .eq("id", a[0]["prompt_id"])
            .limit(1)
            .execute()
        ).data
        if not p or not p[0].get("prompt_image_analysis_reviewed"):
            return None
        return p[0].get("prompt_image_analysis")
    except Exception as exc:  # noqa: BLE001 — degrade to "no facts"
        logger.warning(
            "[essays] prompt-facts fallback lookup failed essay=%s: %s", essay_id, exc
        )
        return None


def resolve_prompt_facts_for_grading(essay_id: str, essay: dict) -> Optional[dict]:
    """The verified answer key to feed the grader for this essay, or None.

    Gated on WRITING_TASK1_FACTS_ENABLED and task1_academic. Prefers the essay's
    submit-time snapshot (deterministic — a later prompt edit can't change this
    grade); falls back to the prompt's current REVIEWED facts for essays with no
    snapshot (pre-feature / no assignment-snapshot path)."""
    if not settings.WRITING_TASK1_FACTS_ENABLED:
        return None
    if essay.get("task_type") != "task1_academic":
        return None
    snapshot = essay.get("prompt_image_analysis")
    if snapshot:
        return snapshot
    return reviewed_prompt_facts_for_essay(essay_id)


def _grade_learner_summary(student_id: Optional[str], student_row: Optional[dict]) -> dict:
    """Compact learner summary strip for the grading workspace (FR-067).

    Best-effort read over existing tables: failures degrade individual fields to
    None/empty rather than blocking the essay detail load.
    """
    uid = str(student_row.get("user_id") or "") if isinstance(student_row, dict) else ""
    target_band: Optional[float] = None
    raw_target = student_row.get("target_band") if isinstance(student_row, dict) else None
    if raw_target is not None:
        try:
            target_band = round(float(raw_target), 1)
        except (TypeError, ValueError):
            target_band = None
    if target_band is None and uid:
        try:
            urows = (
                supabase_admin.table("users")
                .select("target_band")
                .eq("id", uid)
                .limit(1)
                .execute()
            ).data or []
            if urows and urows[0].get("target_band") is not None:
                target_band = round(float(urows[0]["target_band"]), 1)
        except Exception:  # noqa: BLE001
            target_band = None

    recent_bands: list[float] = []
    if student_id:
        try:
            brows = (
                supabase_admin.table("writing_essays")
                .select(
                    "id, status, is_flagged, delivered_at, "
                    "writing_feedback:writing_feedback_current(overall_band_score)"
                )
                .eq("student_id", str(student_id))
                .eq("status", "delivered")
                .is_("deleted_at", "null")
                .is_("sitting_id", "null")
                .order("delivered_at", desc=True)
                .limit(12)
                .execute()
            ).data or []
            for row in brows:
                if row.get("is_flagged"):
                    continue
                fb = row.get("writing_feedback")
                fb = fb[0] if isinstance(fb, list) and fb else fb
                score = fb.get("overall_band_score") if isinstance(fb, dict) else None
                if score is not None:
                    try:
                        recent_bands.append(round(float(score), 1))
                    except (TypeError, ValueError):
                        continue
                if len(recent_bands) >= _RECENT_SUMMARY_BANDS:
                    break
        except Exception:  # noqa: BLE001
            recent_bands = []

    top_recurring_error: Optional[dict] = None
    if student_id:
        try:
            frows = (
                supabase_admin.table("writing_feedback_current")
                .select("essay_id, feedback_json, writing_essays!inner(student_id)")
                .eq("writing_essays.student_id", str(student_id))
                .is_("writing_essays.deleted_at", "null")
                .order("created_at", desc=True)
                .limit(_RECURRING_SUMMARY_WINDOW)
                .execute()
            ).data or []
            essay_sets: dict[str, set[str]] = {}
            for idx, r in enumerate(frows):
                eid = str(r.get("essay_id") or f"row-{idx}")
                fj = r.get("feedback_json")
                if isinstance(fj, str):
                    try:
                        fj = json.loads(fj)
                    except (TypeError, ValueError):
                        fj = None
                if not isinstance(fj, dict):
                    continue
                for m in fj.get("mistakeAnalysis") or []:
                    if not isinstance(m, dict):
                        continue
                    mtype = str(m.get("mistakeType") or "").strip()
                    if mtype:
                        essay_sets.setdefault(mtype, set()).add(eid)
            repeated = [
                (mtype, len(eids)) for mtype, eids in essay_sets.items() if len(eids) >= 2
            ]
            if repeated:
                repeated.sort(key=lambda item: (-item[1], item[0]))
                top_recurring_error = {
                    "mistake_type": repeated[0][0],
                    "essays": repeated[0][1],
                }
        except Exception:  # noqa: BLE001
            top_recurring_error = None

    profile_href = (
        f"/admin/learners/u-{uid}" if uid else
        (f"/admin/learners/s-{student_id}" if student_id else None)
    )
    return {
        "recent_bands": recent_bands,
        "target_band": target_band,
        "top_recurring_error": top_recurring_error,
        "profile_href": profile_href,
    }


def get_essay_with_feedback(essay_id: str) -> dict:
    """Return one essay row + feedback (when graded) + student summary."""
    er = (
        supabase_admin.table("writing_essays")
        .select("*")
        .eq("id", essay_id)
        .is_("deleted_at", "null")          # soft-deleted → 404
        .limit(1)
        .execute()
    )
    if not er.data:
        raise HTTPException(404, "Essay not found")
    essay = dict(er.data[0])

    # Legacy rows created before image snapshotting may borrow the source
    # prompt's current image. Once a snapshot exists it is immutable evidence:
    # never replace it with a different current chart after a fetch failure.
    if essay.get("task_type") == "task1_academic" and not essay.get("prompt_image_url"):
        fallback = current_prompt_image_for_essay(essay_id)
        if fallback:
            essay["prompt_image_url_fallback"] = fallback
    # Callers authorize the reader first (admin / owning instructor).
    attach_signed_image_urls([essay], ("prompt_image_url", "prompt_image_url_fallback"))

    fr = (
        supabase_admin.table("writing_feedback_current")   # GV-1a: current version
        .select("*")
        .eq("essay_id", essay_id)
        .limit(1)
        .execute()
    )
    essay["feedback"] = fr.data[0] if fr.data else None

    sr = (
        supabase_admin.table("students")
        .select("id, user_id, student_code, full_name, target_band")
        .eq("id", essay["student_id"])
        .limit(1)
        .execute()
    )
    essay["student"] = sr.data[0] if sr.data else None
    essay["learner_summary"] = _grade_learner_summary(essay.get("student_id"), essay["student"])

    # Admin grade-quality rating (migration 116) — surfaced with the detail so
    # the grade page can show the current rating/note without an extra hop.
    # Keyed to the CURRENT feedback version: a regrade → new version → no
    # rating preloaded (the prior run's stars don't leak onto the new grade).
    cur_version = (essay.get("feedback") or {}).get("version")
    essay["grade_rating"] = get_grade_rating(essay_id, cur_version)

    return essay


# ── Admin grade-quality rating (migration 116) ───────────────────────


def _current_feedback_run(essay_id: str) -> Optional[dict]:
    """The current graded run's {version, model_used} via writing_feedback_current
    (GV-1a view), or None when the essay hasn't been graded."""
    try:
        r = (
            supabase_admin.table("writing_feedback_current")
            .select("version, model_used")
            .eq("essay_id", essay_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[grade-rating] feedback lookup failed essay=%s: %s", essay_id, exc)
        return None
    return r.data[0] if r.data else None


def get_grade_rating(essay_id: str, feedback_version: Optional[int] = None) -> Optional[dict]:
    """Admin quality rating for the essay's CURRENT graded run, or None. Scoped
    by feedback_version so a rating only shows for the run it was given on —
    after a regrade (new version) the grade page shows unrated until re-rated."""
    if feedback_version is None:
        run = _current_feedback_run(essay_id)
        feedback_version = run.get("version") if run else None
    if feedback_version is None:
        return None
    try:
        r = (
            supabase_admin.table("writing_grade_ratings")
            .select("rating, note, grading_model, analysis_level, grading_tier, "
                    "feedback_version, rated_by, rated_at")
            .eq("essay_id", essay_id)
            .eq("feedback_version", feedback_version)
            .limit(1)
            .execute()
        )
    except Exception as exc:  # noqa: BLE001 — never block the detail read on this
        logger.warning("[grade-rating] read failed essay=%s: %s", essay_id, exc)
        return None
    return r.data[0] if r.data else None


def upsert_grade_rating(*, essay_id: str, rating: int, note: str, rated_by: str) -> dict:
    """Save (or overwrite) the admin quality rating for an essay's CURRENT graded
    run. Snapshots the run's version + the model that ACTUALLY produced it
    (writing_feedback.model_used — Deep/Instructor can differ from the requested
    selected_model) so /grade-ratings/summary attributes quality to the real
    grader. One rating per (essay, run)."""
    run = _current_feedback_run(essay_id)
    if not run or run.get("version") is None:
        raise HTTPException(409, "Bài chưa được chấm — không thể đánh giá chất lượng.")

    er = (
        supabase_admin.table("writing_essays")
        .select("analysis_level, grading_tier")
        .eq("id", essay_id)
        .limit(1)
        .execute()
    )
    if not er.data:
        raise HTTPException(404, f"Essay not found: {essay_id}")
    essay = er.data[0]

    payload = {
        "essay_id":         essay_id,
        "feedback_version": run["version"],
        "grading_model":    run.get("model_used") or "gemini-2.5-pro",
        "analysis_level":   essay.get("analysis_level"),
        "grading_tier":     essay.get("grading_tier"),
        "rating":           rating,
        "note":             note or "",
        "rated_by":         rated_by,
        "rated_at":         _now(),
    }
    try:
        r = (
            supabase_admin.table("writing_grade_ratings")
            .upsert(payload, on_conflict="essay_id,feedback_version")
            .execute()
        )
    except Exception as exc:
        logger.error("[grade-rating] upsert failed essay=%s: %s", essay_id, exc, exc_info=True)
        raise HTTPException(500, "Không lưu được đánh giá. Vui lòng thử lại.") from None
    return (r.data or [payload])[0]


def grade_rating_summary() -> list[dict]:
    """Aggregate ratings by grading model — the upgrade-factoring view:
    [{grading_model, n, avg_rating}], best-effort, computed in Python so it
    works without a Postgres view/RPC."""
    try:
        r = (
            supabase_admin.table("writing_grade_ratings")
            .select("grading_model, rating")
            .execute()
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("[grade-rating] summary read failed: %s", exc)
        return []
    by_model: dict[str, list[int]] = {}
    for row in (r.data or []):
        by_model.setdefault(row["grading_model"], []).append(row["rating"])
    return [
        {"grading_model": m, "n": len(rs), "avg_rating": round(sum(rs) / len(rs), 2)}
        for m, rs in sorted(by_model.items())
    ]


def get_essay_render_context(essay_id: str) -> dict:
    """Build the data dict consumed by writing_render / writing_word_exporter.

    Layers admin_edits_json (when present) over the AI feedback_json — admin
    edits supersede the original grader output for render + delivery.

    Returns:
        {
          "feedback":      WritingFeedback,  # validated, edits-applied
          "essay_text":    str,
          "prompt_text":   str,
          "task_type":     str,
          "student_name":  str,
          "student_code":  str,
          "essay_id":      str,
        }
    Raises 404 when essay or feedback row is missing.
    """
    er = (
        supabase_admin.table("writing_essays")
        .select(
            "id, student_id, task_type, prompt_text, essay_text, status"
        )
        .eq("id", essay_id)
        .is_("deleted_at", "null")          # soft-deleted → 404 (no render/export)
        .limit(1)
        .execute()
    )
    if not er.data:
        raise HTTPException(404, "Essay not found")
    essay = er.data[0]

    fr = (
        supabase_admin.table("writing_feedback_current")   # GV-1a: current version
        .select("feedback_json")
        .eq("essay_id", essay_id)
        .limit(1)
        .execute()
    )
    if not fr.data:
        raise HTTPException(404, "Feedback not yet available")

    # GV-1c: single source of truth = current_version (the view returns it). The
    # legacy admin_edits_json overlay is retired — a human edit is now a
    # 'composed' version, so the current version already carries it. (The
    # admin_edits_json column is DEAD: no reader remains after GV-1c.)
    feedback_json = fr.data[0]["feedback_json"]
    try:
        feedback = WritingFeedback(**feedback_json)
    except Exception as exc:
        # Stored feedback quotes the student's essay: log type/loc only, no
        # traceback or exception text (either would carry the rejected input).
        logger.error("[essays] stored feedback fails schema essay=%s: %s",
                     essay_id, summarize_validation_error(exc))
        raise HTTPException(500, "Không đọc được nhận xét đã lưu. Vui lòng thử lại.") from None

    sr = (
        supabase_admin.table("students")
        .select("student_code, full_name")
        .eq("id", essay["student_id"])
        .limit(1)
        .execute()
    )
    student = sr.data[0] if sr.data else {"student_code": "", "full_name": ""}

    return {
        "feedback":     feedback,
        "essay_text":   essay["essay_text"],
        "prompt_text":  essay["prompt_text"],
        "task_type":    essay["task_type"],
        "student_name": student.get("full_name") or "",
        "student_code": student.get("student_code") or "",
        "essay_id":     essay["id"],
    }


def get_essay_status(essay_id: str) -> dict:
    """Lightweight status payload for polling. Cheaper than full detail.

    Sprint 2.7b: also returns `grading_tier` so the polling page can
    show tier-aware messaging (e.g. Deep tier rotates Pass 1/2/3
    progress hints over the longer 3-5 minute wait).

    Sprint W-MM: also returns the grading-job retry ledger
    (`attempt_count`, `max_attempts`, `attempt_failures`, `last_failure`) so the
    status page can show "đã thử lại N lần" and which model failed — the
    per-essay reliability data persisted by the reaper / requeue path.
    """
    er = (
        supabase_admin.table("writing_essays")
        .select(
            "id, status, error_message, analysis_level, "
            "selected_model, grading_tier, created_at"
        )
        .eq("id", essay_id)
        .is_("deleted_at", "null")          # soft-deleted → 404
        .limit(1)
        .execute()
    )
    if not er.data:
        raise HTTPException(404, "Essay not found")
    essay = er.data[0]

    grading_tier = essay.get("grading_tier") or "standard"
    eta = estimate_eta_seconds(
        analysis_level=essay["analysis_level"],
        selected_model=essay["selected_model"],
        grading_tier=grading_tier,
    )

    # Retry ledger from the most-recent grading job (Sprint W-MM). Best-effort —
    # the status payload must still return if the job read fails.
    attempt_count = 0
    max_attempts = settings.WRITING_GRADING_MAX_ATTEMPTS
    error_log: list = []
    try:
        jr = (
            supabase_admin.table("writing_jobs")
            .select("attempt_count, max_attempts, error_log")
            .eq("essay_id", essay_id)
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        ).data
        if jr:
            attempt_count = int(jr[0].get("attempt_count") or 0)
            max_attempts = int(jr[0].get("max_attempts") or max_attempts)
            log = jr[0].get("error_log")
            error_log = log if isinstance(log, list) else []
    except Exception as exc:  # noqa: BLE001
        logger.error("[status %s] job ledger read failed: %s", essay_id, exc)

    last_failure = error_log[-1] if error_log else None

    return {
        "essay_id":         essay["id"],
        "status":           essay["status"],
        "error_message":    essay.get("error_message"),
        "eta_seconds":      eta,
        "grading_tier":     grading_tier,
        "created_at":       essay["created_at"],
        # Retry ledger
        "attempt_count":    attempt_count,
        "max_attempts":     max_attempts,
        "attempt_failures": len(error_log),
        "last_failure":     last_failure,
    }


def get_student_summary(student_id: str) -> dict:
    """Aggregated student stats (profile + essay counters + last-5-band avg +
    recent essays/assignments) for the instructor/admin "Tổng quan" view.

    Extracted from admin_writing.get_student_summary so the /admin and
    /instructor routes share ONE implementation (the instructor route adds an
    owner gate before calling this). Behaviour is byte-identical to the prior
    admin inline version. Raises 404 when the student doesn't exist.
    """
    sr = (
        supabase_admin.table("students")
        .select(
            "id, student_code, full_name, target_band, "
            "current_band_estimate, target_date, persona_notes, "
            "flag_count, is_under_review, last_flagged_at"
        )
        .eq("id", str(student_id))
        .limit(1)
        .execute()
    )
    if not sr.data:
        raise HTTPException(404, "Student not found")
    student = sr.data[0]

    essays_resp = (
        supabase_admin.table("writing_essays")
        .select(
            "id, status, is_flagged, task_type, created_at, delivered_at, "
            "regrade_count, last_regraded_at, "
            # GV-1a: embed the CURRENT version via the view; aliased back to the
            # `writing_feedback` key so the to-one result (a dict, not an array)
            # flows to existing consumers (this fn's avg-band calc + the admin
            # students FE _bandFromEssay) unchanged — both already handle a dict.
            "writing_feedback:writing_feedback_current(overall_band_score)"
        )
        .eq("student_id", str(student_id))
        .is_("deleted_at", "null")
        .order("created_at", desc=True)
        .limit(20)
        .execute()
    )
    essays = essays_resp.data or []

    assignments_resp = (
        supabase_admin.table("writing_assignments")
        .select(
            "id, status, deadline, created_at, submitted_at, delivered_at, "
            "writing_prompts(title, task_type)"
        )
        .eq("student_id", str(student_id))
        .order("created_at", desc=True)
        .limit(10)
        .execute()
    )

    flagged_count = sum(1 for e in essays if e.get("is_flagged"))
    graded_count  = sum(
        1 for e in essays
        if not e.get("is_flagged") and e.get("status") in ("graded", "reviewed", "delivered")
    )

    valid_bands: list[float] = []
    for e in essays:
        if e.get("is_flagged"):
            continue
        fb = e.get("writing_feedback") or []
        if isinstance(fb, list):
            band = fb[0].get("overall_band_score") if fb else None
        elif isinstance(fb, dict):
            band = fb.get("overall_band_score")
        else:
            band = None
        if band is None:
            continue
        try:
            valid_bands.append(float(band))
        except (TypeError, ValueError):
            continue
        if len(valid_bands) >= 5:
            break

    avg_band = round(sum(valid_bands) / len(valid_bands), 1) if valid_bands else None

    return {
        "student": student,
        "stats": {
            "total_essays":        len(essays),
            "graded_count":        graded_count,
            "flagged_count":       flagged_count,
            "average_band_last5":  avg_band,
            "valid_band_sample":   len(valid_bands),
        },
        "recent_essays":      essays[:10],
        "recent_assignments": (assignments_resp.data or [])[:5],
    }
