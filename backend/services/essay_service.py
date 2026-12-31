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
import copy
import json
import logging
import time
import uuid
from datetime import datetime, timedelta, timezone
from typing import Iterable, Optional

from fastapi import HTTPException

from config import settings
from database import supabase_admin
from services.writing_word_count import writing_word_count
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
from services.rate_limit import PaidAIQuotaRefused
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


_REQUEUE_TASKS: set[asyncio.Task[Any]] = set()
_LOGGED_UNPROVEN_JOBS: set[str] = set()


def _schedule_requeue(
    essay_id: str, job_id: str, *, delay: float, restore_status: str | None,
) -> None:
    """Fire-and-forget a backed-off re-run of the BG grader (same job row, so the
    attempt counter keeps climbing toward the fallback threshold). Split out as a
    seam so tests can assert requeue intent without scheduling a real task.

    Holds a strong task reference until completion so Python GC cannot collect
    the pending task mid-flight (Mục 856 · Nhánh 3)."""
    async def _run() -> None:
        try:
            await asyncio.sleep(delay)
            await _bg_grade_essay(
                essay_id, job_id, restore_status_on_fail=restore_status, cas_queued=True,
            )
        except Exception:  # noqa: BLE001 — a requeue crash must not kill the loop
            logger.exception("[grade %s] requeue run failed", essay_id)
    task = asyncio.create_task(_run())
    _REQUEUE_TASKS.add(task)
    task.add_done_callback(_REQUEUE_TASKS.discard)


_UNSET = object()


def _apply_started_at_filter(q, expected_started_at):
    if expected_started_at is _UNSET:
        return q
    if expected_started_at is None:
        return q.is_("started_at", "null")
    return q.eq("started_at", expected_started_at)


async def _handle_grade_failure(
    essay_id: str, job_id: str, exc: Exception, *,
    kind: str, attempt_no: int, max_attempts: int, model: str,
    restore_status: str | None,
    expected_started_at: str | None = None,
    enforce_cas: bool = False,
) -> None:
    """Job-level failure policy for a TRANSIENT/HARD grading failure (not a
    safety block). Records the attempt, then either requeues (attempts remain —
    the next attempt may switch to the fallback model) or marks terminal-failed
    (exhausted) so the admin UI stops showing a perpetual 'đang chấm'."""
    if not await asyncio.to_thread(lambda: _owns_job(job_id, attempt_no)):
        logger.warning(
            "[grade %s] attempt %d superseded by a newer attempt — abandoning failure",
            essay_id, attempt_no,
        )
        return
    await asyncio.to_thread(lambda: _record_attempt_failure(job_id, attempt_no=attempt_no, model=model, kind=kind, exc=exc))
    if attempt_no < max_attempts:
        logger.warning(
            "[grade %s] attempt %d/%d failed (%s) — requeueing",
            essay_id, attempt_no, max_attempts, kind,
        )
        try:
            upd_q = (
                supabase_admin.table("writing_jobs")
                .update({"status": "queued", "started_at": _now()})
                .eq("id", job_id)
                .eq("status", "running")
                .eq("attempt_count", attempt_no)
            )
            if expected_started_at is not None:
                upd_q = upd_q.eq("started_at", expected_started_at)
            upd_res = await asyncio.to_thread(lambda: upd_q.execute())
            if enforce_cas and not (upd_res.data or []):
                logger.warning(
                    "[grade %s] attempt %d CAS lost on requeue — skipping schedule",
                    essay_id, attempt_no,
                )
                return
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
        await asyncio.to_thread(lambda: _mark_failed(
            essay_id,
            job_id,
            exc,
            kind=kind,
            restore_status=restore_status,
            expected_job_status="running",
            expected_attempt_count=attempt_no,
            expected_started_at=expected_started_at if expected_started_at is not None else _UNSET,
            enforce_cas=enforce_cas,
        ))


# ── Helpers ──────────────────────────────────────────────────────────

def _now() -> str:
    """ISO-8601 UTC timestamp, matching CLAUDE.md guidance."""
    return datetime.now(timezone.utc).isoformat()


def _word_count(text: str) -> int:
    return writing_word_count(text)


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
    # WRITINGSELF-0106 (mig 515): Option (b) self-practice provenance.
    "is_self_practice",
    "self_practice_prompt_id",
    "self_practice_committed",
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

    essay_id = str(uuid.uuid4())
    essay_payload: dict = {
        "id":                 essay_id,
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

    insert_exc: Exception | None = None
    essay = None
    try:
        er = supabase_admin.table("writing_essays").insert(essay_payload).execute()
        if er.data:
            essay = er.data[0]
    except Exception as exc:
        insert_exc = exc
        logger.error("[essays] insert failed essay=%s: %s", essay_id, exc, exc_info=True)

    if essay is None:
        # 1168 / D-1526: insert may have committed despite a lost reply or empty
        # body. Read back our pre-generated id once; never delete and never retry.
        try:
            readback = (
                supabase_admin.table("writing_essays")
                .select("id")
                .eq("id", essay_id)
                .limit(1)
                .execute()
            ).data or []
        except Exception as read_exc:
            logger.error(
                "[essays] insert readback failed essay=%s: %s",
                essay_id, read_exc, exc_info=True,
            )
            raise HTTPException(500, "Không lưu được bài viết. Vui lòng thử lại.") from None
        if readback:
            essay = readback[0]
            logger.warning("[essays] insert reply lost but row exists essay=%s", essay_id)
        elif insert_exc is not None:
            raise HTTPException(500, "Không lưu được bài viết. Vui lòng thử lại.") from None
        else:
            raise HTTPException(500, "writing_essays insert returned no rows")

    eta = estimate_eta_seconds(
        analysis_level=analysis_level,
        selected_model=selected_model,
        grading_tier=grading_tier,
    )
    return {"essay_id": essay["id"], "eta_seconds": eta}


async def rollback_regrade_claim_if_no_job(
    essay_id: str,
    essay: dict,
    claim_timestamp: str,
    *,
    log_prefix: str = "[writing]",
    job_exists_fn=None,
) -> bool:
    """Hoàn nguyên các trường claim regrade nếu chắc chắn chưa có job đang chờ/chạy.

    Báo cáo săn lỗi B1-21 / CR #2697 / 647 (D-778):
      • Không có job đang chờ/chạy ⇒ hoàn nguyên đủ 7 trường claim kèm điều kiện
        status='grading' và last_regraded_at=claim_timestamp để không đè lượt khác.
      • Có job đang chờ/chạy ⇒ giữ 'grading' cho reaper xử lý.
      • Lỗi đọc writing_jobs ⇒ giữ 'grading' cho reaper, ghi log lỗi.
    """
    checker = job_exists_fn or active_writing_job_exists
    try:
        job_exists = await asyncio.to_thread(checker, str(essay_id))
    except Exception as lookup_exc:
        logger.error(
            "%s regrade job lookup failed essay=%s; leaving grading for the reaper: %s",
            log_prefix, essay_id, lookup_exc, exc_info=True,
        )
        return False
    if job_exists:
        return False
    try:
        await asyncio.to_thread(
            supabase_admin.table("writing_essays")
            .update({
                "status":             essay["status"],
                "regrade_count":      essay.get("regrade_count"),
                "last_regraded_at":   essay.get("last_regraded_at"),
                "last_regraded_by":   essay.get("last_regraded_by"),
                "analysis_level":     essay.get("analysis_level"),
                "selected_model":     essay.get("selected_model"),
                "is_manually_edited": bool(essay.get("is_manually_edited")),
            })
            .eq("id", str(essay_id))
            .eq("status", "grading")
            .eq("last_regraded_at", claim_timestamp)
            .execute
        )
        note_writing_mutation(str(essay_id))
        return True
    except Exception as restore_exc:
        logger.error(
            "%s regrade status restore failed essay=%s: %s",
            log_prefix, essay_id, restore_exc, exc_info=True,
        )
        return False


def schedule_grading_job(
    *,
    essay_id: str,
    analysis_level: int,
    selected_model: str = "gemini-2.5-pro",
    grading_tier: str = "standard",
    restore_status: str | None = None,
    reopen_review: bool = False,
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
    job_id = str(uuid.uuid4())
    payload: dict = {
        "id":           job_id,
        "essay_id":     essay_id,
        "job_type":     "analyze",
        "status":       "queued",
        "max_attempts": settings.WRITING_GRADING_MAX_ATTEMPTS,
    }
    job_payload: dict = {}
    if restore_status is not None:
        job_payload["restore_status"] = restore_status
    if reopen_review:
        job_payload["reopen_review"] = True
    if job_payload:
        payload["job_payload"] = job_payload
    insert_exc: Exception | None = None
    job = None
    try:
        jr = supabase_admin.table("writing_jobs").insert(payload).execute()
        if jr.data:
            job = jr.data[0]
    except Exception as exc:
        insert_exc = exc
        logger.error("[essays] job insert failed essay=%s job=%s: %s", essay_id, job_id, exc, exc_info=True)

    if job is None:
        # 1168 / D-1526: read back pre-generated job id once so the essay starts
        # grading immediately when the insert committed despite a lost reply.
        try:
            readback = (
                supabase_admin.table("writing_jobs")
                .select("id")
                .eq("id", job_id)
                .limit(1)
                .execute()
            ).data or []
        except Exception as read_exc:
            logger.error(
                "[essays] job insert readback failed essay=%s job=%s: %s",
                essay_id, job_id, read_exc, exc_info=True,
            )
            raise HTTPException(500, "Không xếp được lượt chấm. Vui lòng thử lại.") from None
        if readback:
            job = readback[0]
            logger.warning("[essays] job insert reply lost but row exists essay=%s job=%s", essay_id, job_id)
        elif insert_exc is not None:
            raise HTTPException(500, "Không xếp được lượt chấm. Vui lòng thử lại.") from None
        else:
            raise HTTPException(500, "writing_jobs insert returned no rows")
    note_writing_mutation(essay_id)

    eta = estimate_eta_seconds(
        analysis_level=analysis_level,
        selected_model=selected_model,
        grading_tier=grading_tier,
    )
    return {"job_id": job["id"], "eta_seconds": eta}


def active_writing_job_exists(essay_id: str) -> bool:
    """Có job chấm đang chờ/chạy cho bài này không (đọc lại sau lỗi xếp job)."""
    rows = (
        supabase_admin.table("writing_jobs")
        .select("id")
        .eq("essay_id", essay_id)
        .in_("status", list(_REAPER_INFLIGHT_STATUSES))
        .limit(1)
        .execute()
    ).data
    return bool(rows)


def _release_failed_essay_resources(essay_id: str) -> str:
    """Return assignment/credit/self-practice quota after a terminal 'failed' flip.

    Returns the verified credit-release status string (``'failed'`` when an open
    credit hold could not be released; callers must keep the job open for retry
    in that case). Self-practice quota release stays best-effort because it has
    its own dedicated reconciliation sweep."""
    writing_assignment_status_sync.revert_assignment_to_submitted(essay_id)
    credit_status = credits.release_for_resource_verified(
        WRITING_CREDIT_RESOURCE, essay_id, "grader_failed",
    )
    try:
        sp_rows = (
            supabase_admin.table("writing_essays")
            .select("is_self_practice")
            .eq("id", essay_id)
            .limit(1)
            .execute()
        ).data or []
        if sp_rows and sp_rows[0].get("is_self_practice"):
            supabase_admin.rpc("fn_writing_self_practice_release", {
                "p_request_id": None,
                "p_lease_generation": None,
                "p_essay_id": essay_id,
            }).execute()
    except Exception as sp_exc:  # noqa: BLE001
        logger.warning("[grade %s] self-practice quota release failed: %s", essay_id, sp_exc)
    return str(credit_status)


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

    Reads prior tier/level/model BEFORE mutating so that if scheduling the job
    fails (and no active job exists on re-read), the essay is restored cleanly
    to 'pending' with its prior metadata rather than stranded in 'grading'."""
    prior_rows = (
        supabase_admin.table("writing_essays")
        .select("grading_tier, analysis_level, selected_model")
        .eq("id", essay_id)
        .limit(1)
        .execute()
    ).data or []
    prior = prior_rows[0] if prior_rows else {}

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
    try:
        return schedule_grading_job(
            essay_id=essay_id,
            analysis_level=analysis_level,
            selected_model=selected_model,
            grading_tier=grading_tier,
        )
    except Exception:
        try:
            job_exists = active_writing_job_exists(essay_id)
        except Exception as lookup_exc:  # noqa: BLE001
            job_exists = True
            logger.error(
                "[grade %s] claim job lookup failed; leaving grading for reaper: %s",
                essay_id, lookup_exc, exc_info=True,
            )
        if not job_exists:
            try:
                supabase_admin.table("writing_essays").update({
                    "status":         "pending",
                    "grading_tier":   prior.get("grading_tier"),
                    "analysis_level": prior.get("analysis_level"),
                    "selected_model": prior.get("selected_model"),
                }).eq("id", essay_id).eq("status", "grading").execute()
                note_writing_mutation(essay_id)
            except Exception as restore_exc:  # noqa: BLE001
                logger.error(
                    "[grade %s] claim status restore failed: %s",
                    essay_id, restore_exc, exc_info=True,
                )
        raise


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


def _settle_writing_credit_after_grade(
    essay_id: str,
    *,
    is_self_practice_hint: Optional[bool] = None,
) -> bool:
    """After every grade write: commit the essay's open hold, then deliver an
    ``ai_instant`` essay at once. Already-submitted self-practice ``ai_instant``
    essays still auto-deliver even when credit metering or the self-practice
    intake flag is off (WRITINGSELF-0106).
    Never raises: the grade is already saved and a settle error must not fail it.
    Returns False when it stopped on an error, so the reaper can try again."""
    credit_settled = True
    try:
        metering_on = credits._metering_on_or_unknown()
        if not metering_on:
            if is_self_practice_hint is False:
                return True
            if is_self_practice_hint is None:
                try:
                    sp_rows = (
                        supabase_admin.table("writing_essays").select("is_self_practice")
                        .eq("id", essay_id).limit(1).execute()
                    ).data or []
                except Exception as exc:
                    from services.writing_self_practice import is_missing_column_error
                    if is_missing_column_error(exc, "is_self_practice"):
                        return True
                    raise
                if not sp_rows or not sp_rows[0].get("is_self_practice"):
                    return True
        else:
            # The helper turns an RPC error into None; None is also "metering off".
            # Delivery below still runs: a credit error must not hold back a grade.
            credit_settled = (
                credits.commit_for_resource(WRITING_CREDIT_RESOURCE, essay_id) is not None
                or not credits._metering_on_or_unknown()
            )

        rows = (
            supabase_admin.table("writing_essays").select("review_mode, sitting_id, status")
            .eq("id", essay_id).limit(1).execute()
        ).data or []
        if rows and rows[0].get("review_mode") == "ai_instant":
            sitting_id = rows[0].get("sitting_id")
            if sitting_id is not None and str(sitting_id).strip():
                from services import mock_exam_service

                if mock_exam_service.is_sitting_sealed_fail_closed(sitting_id, db=supabase_admin):
                    logger.info(
                        "[credits] skipping ai_instant delivery for sealed mock essay=%s sitting=%s (reason=mock_sealed)",
                        essay_id,
                        sitting_id,
                    )
                    return credit_settled
            delivery = credits.deliver_writing_essay_instant(essay_id)
            if delivery is None:
                return False                      # RPC error, already logged there
            if delivery == "delivered" or rows[0].get("status") == "delivered":
                if not writing_assignment_status_sync.mark_assignment_delivered(essay_id):
                    return False
    except Exception as exc:  # noqa: BLE001
        logger.warning("[credits] writing settle after grade failed essay=%s: %s", essay_id, exc)
        return False
    return credit_settled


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
_ORPHAN_GC_GRACE_SECONDS = 300
_COMPOSE_POINTER_LEASE_SECONDS = 60


def _read_current_version(essay_id: str) -> Any:
    cvr = (
        supabase_admin.table("writing_essays")
        .select("current_version").eq("id", essay_id).limit(1).execute()
    ).data or [{}]
    return cvr[0].get("current_version")


def _is_orphan_gc_eligible(created_at_raw: Any, *, now_dt: datetime) -> bool:
    """Fail-closed age gate for orphan GC: only rows older than the in-flight
    grace window may be reclaimed so a concurrent writer between INSERT and
    pointer CAS can never have its row swept out from under it."""
    if not isinstance(created_at_raw, str):
        return False
    text = created_at_raw.strip()
    if not text:
        return False
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        created_dt = datetime.fromisoformat(text)
    except ValueError:
        return False
    if created_dt.tzinfo is None:
        created_dt = created_dt.replace(tzinfo=timezone.utc)
    else:
        created_dt = created_dt.astimezone(timezone.utc)
    return (now_dt - created_dt).total_seconds() >= _ORPHAN_GC_GRACE_SECONDS


def _reachable_versions_from_rows(rows: list[dict], current_version: Any) -> set[int]:
    if not rows:
        return set()
    # `version` is NOT NULL in the DB; guard anyway so a malformed row can't crash budgeting.
    parent_of = {
        r["version"]: r.get("parent_version")
        for r in rows
        if r.get("version") is not None
    }
    v = current_version or 1
    live: set[int] = set()
    while v is not None and v in parent_of and v not in live:
        live.add(v)
        v = parent_of[v]
    return live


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
    cvr = (
        supabase_admin.table("writing_essays")
        .select("current_version").eq("id", essay_id).limit(1).execute()
    ).data or [{}]
    return _reachable_versions_from_rows(rows, cvr[0].get("current_version"))


def live_version_count(essay_id: str) -> int:
    """Budget = number of LIVE versions. Orphan-safe (orphans aren't ancestors →
    never counted), so a crashed regrade can't silently lock the essay."""
    return len(_ancestor_versions(essay_id))


def _gc_orphan_versions(essay_id: str, live: set[int]) -> None:
    """Delete expired writing_feedback rows NOT in the LIVE ancestor chain.
    Frees version-number slots so max(LIVE)+1 stays ≤ MAX_VERSIONS. Reads
    writing_essays.current_version AFTER writing_feedback, skips rows without
    an id or within the in-flight grace window (< 120s), and fences each delete
    by primary-key id and fresh current-pointer reachability."""
    # version-management: read ALL versions from base (incl orphans) to GC.
    rows = (
        supabase_admin.table("writing_feedback")
        .select("id, version, parent_version, created_at")
        .eq("essay_id", essay_id).execute()
    ).data or []
    if not rows:
        return
    protected = set(live) | _reachable_versions_from_rows(
        rows, _read_current_version(essay_id)
    )
    now_dt = datetime.now(timezone.utc)
    for r in [r for r in rows if r.get("version") not in protected]:
        ver = r.get("version")
        row_id = r.get("id")
        if row_id is None or (isinstance(row_id, str) and not row_id.strip()):
            continue
        if not _is_orphan_gc_eligible(r.get("created_at"), now_dt=now_dt):
            continue
        if ver in _ancestor_versions(essay_id):
            continue
        (
            supabase_admin.table("writing_feedback")
            .delete()
            .eq("id", str(row_id))
            .eq("essay_id", essay_id)
            .eq("version", ver)
            .execute()
        )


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


_STALE_VERSION_MESSAGE = (
    "Bài viết đã có bản nhận xét mới hơn ở tab hoặc phiên khác. "
    "Vui lòng tải lại bài trước khi lưu."
)


def revision_from_feedback_row(feedback_row: Any) -> Optional[str]:
    """Return the composed-edit revision token (edited_at or mixed_at) for a
    composed feedback row, or None for AI/missing rows."""
    if not isinstance(feedback_row, dict) or feedback_row.get("source") != "composed":
        return None
    prov = feedback_row.get("provenance")
    if not isinstance(prov, dict):
        return None
    for key in ("edited_at", "mixed_at"):
        val = prov.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    return None


def _stale_version_conflict(current_version: Optional[int] = None) -> HTTPException:
    norm_ver = (
        current_version
        if isinstance(current_version, int) and not isinstance(current_version, bool) and current_version >= 1
        else None
    )
    return HTTPException(
        status_code=409,
        detail={
            "error_code": "stale_version",
            "message": _STALE_VERSION_MESSAGE,
            "current_version": norm_ver,
        },
    )


def _is_unique_violation(exc: BaseException) -> bool:
    code = getattr(exc, "code", None)
    if code == "23505":
        return True
    text = f"{exc!r} {exc}".lower()
    return "23505" in text or "duplicate key" in text or "writing_feedback_essay_id_version_key" in text


def upsert_composed_version(
    essay_id: str, feedback, *, edited_by: str | None = None,
    provenance: dict | None = None,
    expected_version: int | None = None,
    expected_revision: str | None = None,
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
    3-version budget is full, or when `expected_version` / `expected_revision`
    detects a concurrent edit (`stale_version`).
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
    raw_cur = cvr[0].get("current_version")
    cur = raw_cur or 1
    if expected_version is not None and cur != expected_version:
        raise _stale_version_conflict(raw_cur)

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
        upd_q = (
            supabase_admin.table("writing_feedback")
            .update(row)
            .eq("essay_id", essay_id)
            .eq("version", cur)
        )
        if expected_revision is not None:
            clean_rev = expected_revision.strip() if isinstance(expected_revision, str) else ""
            if not clean_rev or any(ch in clean_rev for ch in ('"', "\\", "\n", "\r", "\x00")):
                raise _stale_version_conflict(cur)
            upd_q = upd_q.or_(
                f'provenance->>edited_at.eq."{clean_rev}",'
                f'provenance->>mixed_at.eq."{clean_rev}"'
            )
        upd_res = upd_q.execute()
        if not upd_res.data:
            raise _stale_version_conflict(cur)
        note_writing_mutation(essay_id)
        return cur

    if expected_revision is not None:
        # Caller expected a composed revision token, but current version is AI/uncomposed.
        raise _stale_version_conflict(cur)

    # current is AI (or no feedback yet) → mint a new composed version. Inherit the
    # NOT-NULL stamp columns from the current version (stamp prompt_version
    # '-composed', mirroring the deliver '-instructor' suffix); model_used reflects
    # that no AI was called.
    base_pv = cur_row.get("prompt_version")
    row["prompt_version"] = f"{base_pv}-composed" if base_pv else "composed"
    row["model_used"] = "composed"
    live = _ancestor_versions(essay_id)
    if live:
        _gc_orphan_versions(essay_id, live)          # reclaim expired orphans first
        live = _ancestor_versions(essay_id)
        if not live:
            raise _stale_version_conflict(_read_current_version(essay_id))
        if len(live) >= MAX_VERSIONS:
            raise HTTPException(
                409,
                f"Đã đạt tối đa {MAX_VERSIONS} version cho bài này — không thể thêm "
                f"bản chỉnh sửa. Hãy so sánh/ghép hoặc chấm lại các bản hiện có.",
            )
        row["version"], row["parent_version"] = max(live) + 1, cur
    else:
        row["version"], row["parent_version"] = 1, None
    owned_row_id = str(uuid.uuid4())
    row["id"] = owned_row_id
    insert_started_mono = time.monotonic()
    row["created_at"] = _now()
    try:
        ins_res = supabase_admin.table("writing_feedback").insert(row).execute()
    except HTTPException:
        raise
    except Exception as exc:
        if _is_unique_violation(exc):
            raise _stale_version_conflict(_read_current_version(essay_id) or cur) from None
        raise
    ins_rows = ins_res.data or []
    if ins_rows and isinstance(ins_rows[0], dict) and ins_rows[0].get("id"):
        owned_row_id = str(ins_rows[0]["id"])
    if time.monotonic() - insert_started_mono >= _COMPOSE_POINTER_LEASE_SECONDS:
        # 60s pre-CAS cutoff + 120s PostgREST HTTP timeout = 180s << 300s GC
        # grace window, ensuring ptr_q.execute() never overlaps orphan GC.
        supabase_admin.table("writing_feedback").delete().eq(
            "id", owned_row_id
        ).eq("essay_id", essay_id).eq("version", row["version"]).execute()
        raise _stale_version_conflict(_read_current_version(essay_id))
    note_writing_mutation(essay_id)
    # advance the pointer LAST under current_version CAS so a concurrent writer
    # or GC cannot leave a dangling pointer or silently clobber a newer version.
    ptr_q = (
        supabase_admin.table("writing_essays")
        .update({"current_version": row["version"]})
        .eq("id", essay_id)
    )
    if raw_cur is None:
        ptr_q = ptr_q.is_("current_version", "null")
    else:
        ptr_q = ptr_q.eq("current_version", cur)
    ptr_res = ptr_q.execute()
    if not ptr_res.data:
        # Fence cleanup strictly by row ownership (`id = owned_row_id`): if a
        # concurrent save GC'd our expired row, inserted its own row at the
        # same (essay_id, version), and won the pointer CAS, deleting by
        # (essay_id, version) alone would wipe the winner's live feedback row.
        supabase_admin.table("writing_feedback").delete().eq(
            "id", owned_row_id
        ).eq("essay_id", essay_id).eq("version", row["version"]).execute()
        raise _stale_version_conflict(_read_current_version(essay_id))
    # version-management: post-CAS existence check ensuring our promoted row
    # still backs current_version (defense against extreme process-pause races).
    still_there = (
        supabase_admin.table("writing_feedback")
        .select("id")
        .eq("id", owned_row_id)
        .eq("essay_id", essay_id)
        .limit(1)
        .execute()
    ).data or []
    if not still_there:
        supabase_admin.table("writing_essays").update(
            {"current_version": cur}
        ).eq("id", essay_id).eq("current_version", row["version"]).execute()
        raise _stale_version_conflict(_read_current_version(essay_id))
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


def _guard_blind_version_access(essay_id: str) -> None:
    """Block version-compare/compose while a mock essay is in active blind grading."""
    rows = (
        supabase_admin.table("writing_essays")
        .select("id, status, sitting_id")
        .eq("id", essay_id)
        .limit(1)
        .execute()
    ).data or []
    if rows and is_mock_blind_grading_active(rows[0]):
        raise HTTPException(
            409,
            detail={
                "error_code": "blind_grading_active",
                "message": (
                    "Chế độ chấm mù đang bật cho bài thi thử này; cần chấm và "
                    "lưu điểm trước khi xem hoặc trộn phiên bản."
                ),
            },
        )


def get_live_versions(essay_id: str) -> list[dict]:
    """F2 compare-data: the LIVE versions (current + ancestor chain) as
    compare-shaped rows for side-by-side per-criterion display, newest first.
    Each row also carries the canonical ``feedback_json`` so the compose screen
    can preview base-derived sections (overview, mistakes, improved essay, ...)
    exactly as they will be persisted.  The previous criteria-only response
    made that preview silently incomplete even though compose_version itself
    correctly read the full server-side feedback payload."""
    _guard_blind_version_access(essay_id)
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


def compose_version(
    essay_id: str,
    *,
    base_version: int,
    picks: dict,
    mixed_by: str,
    expected_current_version: int | None = None,
) -> int:
    """F2 mix ($0, NO AI call): assemble a composed version from per-criterion
    picks. `picks` maps each of the 4 criteria → the version to take it from;
    each pick copies that version's WHOLE criteriaFeedback.<crit> sub-object
    (band + feedback together — never split). Non-criteria content is base-derived
    (from `base_version`, with overall-band claims aligned to the mixed score).
    Overall is recomputed (IELTS) from the 4 picked bands.
    Reuses upsert_composed_version → AI versions stay immutable,
    budget (Option A) + advance inherited.
    """
    _guard_blind_version_access(essay_id)
    if expected_current_version is not None:
        cvr = (
            supabase_admin.table("writing_essays")
            .select("current_version").eq("id", essay_id).limit(1).execute()
        ).data or [{}]
        raw_cur = cvr[0].get("current_version")
        cur = raw_cur or 1
        if cur != expected_current_version:
            raise _stale_version_conflict(raw_cur)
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
    upsert_kwargs: dict[str, Any] = {"provenance": provenance}
    if expected_current_version is not None:
        upsert_kwargs["expected_version"] = expected_current_version
    return upsert_composed_version(essay_id, feedback, **upsert_kwargs)


def _fence_running_job_for_persist(
    job_id: str, attempt_no: int, claim_started_at: str, persist_ts: str
) -> bool:
    """Refresh running job started_at under (status, attempt_count, started_at)
    before committing writing_essays so a reaped/reclaimed attempt loses CAS."""
    fence_res = (
        supabase_admin.table("writing_jobs")
        .update({"started_at": persist_ts})
        .eq("id", job_id)
        .eq("status", "running")
        .eq("attempt_count", attempt_no)
        .eq("started_at", claim_started_at)
        .execute()
    )
    return bool(fence_res.data or [])


def _persist_grade(essay_id: str, job_id: str, feedback_row: dict, result) -> None:
    """Write the graded version and move the pointer. Sync: run it in one worker
    thread. An error here still goes to ``_handle_grade_failure``."""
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
        feedback_row.setdefault("id", str(uuid.uuid4()))
        feedback_row.setdefault("created_at", _now())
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
    # GV-1b — the status and the current-version pointer move in ONE update,
    # after the feedback row exists. Between two updates a teacher could open
    # the essay as graded with the previous version still current, and approve
    # that one. If the write fails, current_version stays on the last-good
    # version and the row just inserted becomes an orphan that the next
    # regrade GCs — the 3-version budget is never silently consumed.
    essay_update: dict = {
        "status": "graded", "error_message": None, "current_version": version,
    }
    if result.tier_metadata:
        essay_update["grading_tier_metadata"] = result.tier_metadata
    supabase_admin.table("writing_essays").update(
        essay_update,
    ).eq("id", essay_id).execute()


def _reopen_review_after_regrade(essay_id: str) -> None:
    """647 (D-778): an instructor's regrade is saved and its credit settled. While the
    essay is still 'graded' (not auto-delivered), a delivered instructor_reviews row
    goes back to 'claimed' so the instructor can deliver again. Idempotent; never
    touches writing_assignments. Raises on a database error."""
    cur_rows = (
        supabase_admin.table("writing_essays")
        .select("status")
        .eq("id", essay_id)
        .limit(1)
        .execute()
    ).data or []
    if cur_rows and cur_rows[0].get("status") == "graded":
        from services import instructor_workflow
        from uuid import UUID
        instructor_workflow.reopen_review_after_regrade(UUID(essay_id))


def _settle_and_close(
    essay: dict, essay_id: str, job_id: str, attempt_no: int, result,
    fenced_at: Optional[str], *, reopen_review: bool = False,
) -> bool:
    """WRITING-SETTLE-BEFORE-CLOSE-1 (1231, D-1601): run the post-grade steps, then
    close the job. Same order as ``_reconcile_completed_job_sync``. False leaves the
    job 'running', so ``reap_stuck_grading_jobs`` finishes the remaining steps."""
    # 1. Confirm ownership and refresh started_at, so the sweep does not start
    # while these steps run.
    close_started_at = fenced_at
    if fenced_at is not None:
        close_started_at = _now()
        if not _fence_running_job_for_persist(job_id, attempt_no, fenced_at, close_started_at):
            logger.warning(
                "[grade %s] job=%s lost ownership fence before assignment/credit/review side effects",
                essay_id, job_id,
            )
            return False

    # 2. W-ASSIGN-STATUS — the linked assignment follows the essay to 'graded'.
    # Idempotent and forward-only (WHERE status='submitted').
    if not writing_assignment_status_sync.mark_assignment_graded(essay_id):
        logger.warning(
            "[grade %s] job=%s assignment sync failed; leaving job running for the sweep",
            essay_id, job_id,
        )
        return False

    # 3. COURSEACCESS-0055 plan 5.6: commit the credit and deliver an ai_instant
    # essay, only after the grade is saved.
    if not _settle_writing_credit_after_grade(
        essay_id, is_self_practice_hint=bool(essay.get("is_self_practice")),
    ):
        logger.warning(
            "[grade %s] job=%s credit/delivery settle incomplete; leaving job running for the sweep",
            essay_id, job_id,
        )
        return False

    # 4. Instructor tier: idempotent instructor_reviews row. An error leaves the
    # job open, so the sweep retries it.
    if result.grading_tier == GradingTier.INSTRUCTOR:
        from services import instructor_workflow
        from uuid import UUID
        instructor_workflow.create_review(UUID(essay_id))

    # 4b. 647 (D-778): the review reopens before the job closes. An error leaves the
    # job open, so the sweep retries it (it reads the same job_payload flag).
    if reopen_review:
        _reopen_review_after_regrade(essay_id)

    # 5. Close the job LAST, against the timestamp written in step 1.
    comp_q = (
        supabase_admin.table("writing_jobs")
        .update({
            "status":       "completed",
            "completed_at": _now(),
        })
        .eq("id", job_id)
        .eq("status", "running")
        .eq("attempt_count", attempt_no)
    )
    if close_started_at is not None:
        comp_q = comp_q.eq("started_at", close_started_at)
    closed = bool(comp_q.execute().data or [])
    if close_started_at is not None and not closed:
        logger.warning(
            "[grade %s] job=%s lost completion fence after assignment/credit/review side effects",
            essay_id, job_id,
        )
        return False
    return True


def _persist_grade_and_follow_up(
    essay: dict, job_id: str, attempt_no: int, feedback_row: dict, result,
    fenced_at: Optional[str], *, reopen_review: bool = False,
) -> bool:
    """``_persist_grade``, then ``_settle_and_close``. Sync: run it in one worker
    thread. False when the job was left open or another attempt took it over."""
    essay_id = feedback_row["essay_id"]
    _persist_grade(essay_id, job_id, feedback_row, result)
    try:
        return _settle_and_close(
            essay, essay_id, job_id, attempt_no, result, fenced_at,
            reopen_review=reopen_review,
        )
    except Exception:  # noqa: BLE001 — the grade is saved: never requeue or fail it
        logger.exception(
            "[grade %s] job=%s post-grade settle/close failed; leaving job running for the sweep",
            essay_id, job_id,
        )
        return False


# ── Async BG grader task ─────────────────────────────────────────────

async def _bg_grade_essay(
    essay_id: str, job_id: str, *, restore_status_on_fail: str | None = None,
    cas_queued: bool = False,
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
    reopen_review = False
    usage_run_id = str(uuid.uuid4())

    claim_started_at = _now()
    has_claimed_row = False
    try:
        jrow = (
            (await asyncio.to_thread(lambda: supabase_admin.table("writing_jobs")
            .select("status, attempt_count, max_attempts, started_at, job_payload")
            .eq("id", job_id).limit(1).execute()))
        ).data
        observed_attempt_count = None
        observed_started_at: Any = _UNSET
        if jrow:
            observed_attempt_count = jrow[0].get("attempt_count")
            observed_started_at = jrow[0].get("started_at")
            attempt_no = int(observed_attempt_count or 0) + 1
            max_attempts = int(jrow[0].get("max_attempts") or max_attempts)
            jp = jrow[0].get("job_payload") or {}
            if isinstance(jp, dict):
                reopen_review = bool(jp.get("reopen_review"))
                if restore_status is None:
                    restore_status = jp.get("restore_status")

        # Mark in-flight (and persist the incremented attempt counter).
        job_claim_q = supabase_admin.table("writing_jobs").update({
            "status":        "running",
            "started_at":    claim_started_at,
            "attempt_count": attempt_no,
        }).eq("id", job_id)
        if cas_queued:
            job_claim_q = job_claim_q.eq("status", "queued")
            if observed_attempt_count is not None:
                job_claim_q = job_claim_q.eq("attempt_count", observed_attempt_count)
            job_claim_q = _apply_started_at_filter(job_claim_q, observed_started_at)
        claim_res = await asyncio.to_thread(lambda: job_claim_q.execute())
        has_claimed_row = bool(claim_res.data)
        if cas_queued and not has_claimed_row:
            logger.info(
                "[grade %s] skipping dispatch: job=%s already claimed/completed",
                essay_id, job_id,
            )
            return
        await asyncio.to_thread(lambda: supabase_admin.table("writing_essays").update({
            "status": "grading",
        }).eq("id", essay_id).execute())

        # Load essay payload — student_id pulled in for Phase 1.5a so we
        # can fetch this student's recurring-patterns aggregate before
        # constructing GraderConfig. Sprint 2.7a: also pull
        # grading_tier so the grader picks the right model + prompt
        # variant + response schema.
        _essay_cols = (
            "task_type, prompt_text, prompt_image_url, prompt_image_analysis, "
            "essay_text, analysis_level, form_of_address, selected_model, "
            "grading_tier, instructor_ai_tier, student_id"
        )
        try:
            er = (
                await asyncio.to_thread(lambda: supabase_admin.table("writing_essays")
                .select(f"{_essay_cols}, is_self_practice")
                .eq("id", essay_id)
                .limit(1)
                .execute())
            )
        except Exception as exc:
            from services.writing_self_practice import is_missing_column_error
            if not is_missing_column_error(exc, "is_self_practice"):
                raise
            er = await asyncio.to_thread(
                lambda: (
                    supabase_admin.table("writing_essays")
                    .select(_essay_cols)
                    .eq("id", essay_id)
                    .limit(1)
                    .execute()
                )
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
        recurring_patterns  = await asyncio.to_thread(lambda: get_recurring_patterns(essay["student_id"]))
        band_trajectory     = await asyncio.to_thread(lambda: get_band_trajectory(
            essay["student_id"],
            task_type=essay.get("task_type"),
            exclude_essay_id=essay_id,
        ))
        sentence_structure  = await asyncio.to_thread(lambda: get_sentence_structure_history(essay["student_id"]))

        # ai_usage_logs.user_id references users.id, while writing_essays owns
        # a students.id. Resolve the FK explicitly; telemetry lookup failure
        # must not block grading, and the student id remains in metadata.
        usage_user_id = None
        try:
            student_rows = (
                (await asyncio.to_thread(lambda: supabase_admin.table("students")
                .select("user_id")
                .eq("id", essay["student_id"])
                .limit(1)
                .execute()))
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
                await asyncio.to_thread(lambda: current_prompt_image_for_essay(essay_id))
                if essay["task_type"] == "task1_academic"
                and not essay.get("prompt_image_url") else None
            ),
            # Verified Task 1 answer key (reviewed) — anchors Task Achievement
            # accuracy. Gated on the feature flag; snapshot-first, prompt
            # fallback. None → grade as before (image-only).
            prompt_image_facts=await asyncio.to_thread(lambda: resolve_prompt_facts_for_grading(essay_id, essay)),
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
        if not await asyncio.to_thread(lambda: _owns_job(job_id, attempt_no)):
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
        # [M2-feedback-cas] Fence running job ownership BEFORE mutating or GCing
        # writing_feedback so a superseded worker can never alter feedback versions.
        persist_ts = _now()
        if has_claimed_row:
            still_owner = await asyncio.to_thread(
                _fence_running_job_for_persist,
                job_id,
                attempt_no,
                claim_started_at,
                persist_ts,
            )
            if not still_owner:
                logger.warning(
                    "[grade %s] attempt %d CAS lost before feedback persist — abandoning result",
                    essay_id, attempt_no,
                )
                return
            claim_started_at = persist_ts

        # One thread for the grade and everything that follows it: a cancelled
        # task (shutdown between requests) still finishes both. The job closes
        # last, so the sweep finishes any step that did not complete.
        completed = await asyncio.to_thread(
            _persist_grade_and_follow_up, essay, job_id, attempt_no, feedback_row, result,
            persist_ts if has_claimed_row else None,
            reopen_review=reopen_review,
        )
        if not completed:
            return

        logger.info(
            "[grade %s] done band=%s tokens=%s/%s cost=%s",
            essay_id, backend_overall,
            result.tokens_input, result.tokens_output, result.cost_usd,
        )

    except (PaidAIQuotaRefused, AISafetyBlockError) as exc:
        failure_kind = (
            "AIKillSwitchPaused" if isinstance(exc, PaidAIQuotaRefused) else "AISafetyBlockError"
        )
        if not await asyncio.to_thread(lambda: _owns_job(job_id, attempt_no)):
            logger.warning(
                "[grade %s] attempt %d superseded — abandoning %s",
                essay_id, attempt_no, failure_kind,
            )
        else:
            await asyncio.to_thread(lambda: _record_attempt_failure(job_id, attempt_no=attempt_no, model=model,
                                    kind=failure_kind, exc=exc))
            await asyncio.to_thread(lambda: _mark_failed(
                essay_id, job_id, exc, kind=failure_kind,
                restore_status=restore_status,
                expected_job_status="running",
                expected_attempt_count=attempt_no,
                expected_started_at=claim_started_at,
                enforce_cas=has_claimed_row,
            ))
    except (APIRetryFailedError, InvalidJSONError, UngroundedWritingFeedbackError) as exc:
        await _handle_grade_failure(
            essay_id, job_id, exc, kind=type(exc).__name__,
            attempt_no=attempt_no, max_attempts=max_attempts, model=model,
            restore_status=restore_status,
            expected_started_at=claim_started_at,
            enforce_cas=has_claimed_row,
        )
    except Exception as exc:  # noqa: BLE001 — last-resort failure capture
        logger.exception("[grade %s] unexpected failure", essay_id)
        await _handle_grade_failure(
            essay_id, job_id, exc, kind="UnexpectedError",
            attempt_no=attempt_no, max_attempts=max_attempts, model=model,
            restore_status=restore_status,
            expected_started_at=claim_started_at,
            enforce_cas=has_claimed_row,
        )


    await observe_writing_background(essay_id)


# Statuses an essay may be RESTORED to after a failed regrade (a prior good
# state). Excludes in-flight/terminal-fail values so a malformed capture can
# never park the essay back in 'grading'/'failed'/'pending'.
_RESTORABLE_STATUSES = {"graded", "reviewed", "delivered"}


def _mark_failed(
    essay_id: str, job_id: str, exc: Exception, *, kind: str,
    restore_status: str | None = None,
    expected_job_status: str | None = None,
    expected_attempt_count: int | None = None,
    expected_started_at: Any = _UNSET,
    enforce_cas: bool | None = None,
) -> bool:
    """Idempotent failure-state writer. Best-effort — never re-raises.

    When ``enforce_cas`` is True, fences ownership on ``writing_jobs`` via a
    ``started_at`` CAS update (keeping ``status`` reaper-eligible) BEFORE
    mutating ``writing_essays``, and marks ``writing_jobs.status = 'failed'``
    LAST so an essay write failure never strands an essay out of reaper scope.
    """
    msg = f"{kind}: {exc}"[:1000]  # truncate to keep error_message bounded
    essay_status = restore_status if restore_status in _RESTORABLE_STATUSES else "failed"
    has_cas = (
        expected_job_status is not None
        or expected_attempt_count is not None
        or expected_started_at is not _UNSET
    )
    if enforce_cas is None:
        enforce_cas = has_cas
    fence_ts = _now()
    try:
        if enforce_cas and has_cas:
            fence_q = supabase_admin.table("writing_jobs").update({
                "started_at": fence_ts,
            }).eq("id", job_id)
            if expected_job_status:
                fence_q = fence_q.eq("status", expected_job_status)
            if expected_attempt_count is not None:
                fence_q = fence_q.eq("attempt_count", expected_attempt_count)
            fence_q = _apply_started_at_filter(fence_q, expected_started_at)
            fence_res = fence_q.execute()
            if not (fence_res.data or []):
                return False

        supabase_admin.table("writing_essays").update({
            "status":        essay_status,
            "error_message": msg,
        }).eq("id", essay_id).execute()

        # Mục 874 · Nhánh 3: perform idempotent resource returns BEFORE closing
        # writing_jobs so a crash or credit-release failure leaves the job open
        # for the reaper. Self-practice quota has its own sweep and does not gate.
        if essay_status == "failed":
            credit_status = _release_failed_essay_resources(essay_id)
            if credit_status == "failed":
                logger.warning(
                    "[grade %s] credit release failed for job=%s; leaving job open for reaper",
                    essay_id, job_id,
                )
                return False

        final_q = supabase_admin.table("writing_jobs").update({
            "status":       "failed",
            "completed_at": _now(),
        }).eq("id", job_id)
        if enforce_cas and has_cas:
            if expected_job_status:
                final_q = final_q.eq("status", expected_job_status)
            if expected_attempt_count is not None:
                final_q = final_q.eq("attempt_count", expected_attempt_count)
            final_q = final_q.eq("started_at", fence_ts)
        final_res = final_q.execute()
        if enforce_cas and has_cas and not (final_res.data or []):
            return False
    except Exception as inner:
        logger.error("[grade %s] failure-state write also failed: %s", essay_id, inner)
        return False
    return True


# ── Stuck-job reaper (Sprint W-MM) ───────────────────────────────────

# Job statuses the reaper treats as "in-flight" and eligible for staleness
# recovery. 'queued' is included because a process death right after
# schedule_grading_job (before the BG task claims 'running') strands the job there.
_REAPER_INFLIGHT_STATUSES = ("queued", "running")
# Essay statuses that mean the grade is still in flight (so a stuck job is worth
# recovering). Anything else (graded/delivered/failed/…) means it already
# resolved between the candidate query and this check — skip.
_REAPER_RECOVERABLE_ESSAY_STATUSES = (None, "pending", "grading")


def _has_newer_job_for_essay(
    essay_id: str, job_id: str, job_created_at: Any,
) -> bool:
    """Return True if another writing_jobs row for ``essay_id`` supersedes ``job_id``."""
    cur_ts = _parse_ts(job_created_at)
    rows = (
        supabase_admin.table("writing_jobs")
        .select("id, created_at, status")
        .eq("essay_id", essay_id)
        .execute()
    ).data or []
    for row in rows:
        if row.get("id") == job_id:
            continue
        other_ts = _parse_ts(row.get("created_at"))
        if cur_ts is not None and other_ts is not None:
            if other_ts > cur_ts:
                return True
        elif row.get("status") in _REAPER_INFLIGHT_STATUSES:
            return True
    return False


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


def _reap_uncommitted_self_practice_orphans_sync(now: datetime) -> None:
    """M1: sweep aged (>15m) uncommitted provisional self-practice rows.

    Arbitrates commit-vs-reap under the DB advisory/row locks first via
    ``fn_writing_self_practice_reap_orphan`` (which tombstones ``deleted_at``
    when reap wins). Only releases credits after DB confirms ``reaped``, and
    keeps the tombstoned row for retry on the next sweep if credit release
    fails or returns ``None``.
    """
    from services.writing_self_practice import _unwrap_rpc, is_missing_column_error

    orphan_cutoff = (now - timedelta(minutes=15)).isoformat()
    try:
        orphan_rows = (
            supabase_admin.table("writing_essays")
            .select("id, is_self_practice, self_practice_committed")
            .eq("is_self_practice", True)
            .eq("self_practice_committed", False)
            .lt("created_at", orphan_cutoff)
            .order("created_at")
            .limit(50)
            .execute()
        ).data or []
    except Exception as exc:  # noqa: BLE001 — pre-515 DBs or transient error must not fail reaper
        if (
            not is_missing_column_error(exc, "is_self_practice")
            and not is_missing_column_error(exc, "self_practice_committed")
        ):
            logger.warning("[writing-reaper] uncommitted self-practice sweep skipped: %s", exc)
        return

    for orow in orphan_rows:
        oid = orow.get("id")
        if not (
            oid
            and orow.get("is_self_practice") is True
            and orow.get("self_practice_committed") is False
        ):
            continue
        try:
            reap_raw = supabase_admin.rpc("fn_writing_self_practice_reap_orphan", {
                "p_essay_id": str(oid),
                "p_cutoff": orphan_cutoff,
            }).execute().data
            if _unwrap_rpc(reap_raw).get("status") != "reaped":
                continue
            rel_status = credits.release_for_resource_verified(
                WRITING_CREDIT_RESOURCE, str(oid), "request_failed",
            )
            if rel_status == "failed":
                logger.warning(
                    "[writing-reaper] credit release failed for reaped orphan essay=%s; keeping tombstone for retry",
                    oid,
                )
                continue
            (
                supabase_admin.table("writing_essays")
                .delete()
                .eq("id", str(oid))
                .eq("is_self_practice", True)
                .eq("self_practice_committed", False)
                .execute()
            )
        except Exception as exc:  # noqa: BLE001
            msg = str(exc).lower()
            if (
                "fn_writing_self_practice_reap_orphan" in msg
                and ("does not exist" in msg or "could not find" in msg or "pgrst202" in msg or "42883" in msg)
            ):
                break
            logger.warning("[writing-reaper] orphan cleanup skipped essay=%s: %s", oid, exc)

    # [M1/R3-prestage] Sweep expired 'reserved' quota_events (including pre-stage crashes
    # where provisional_essay_id IS NULL) under the same DB advisory lock.
    try:
        pre_res = supabase_admin.rpc("fn_writing_self_practice_reap_expired_reservations", {
            "p_limit": 50,
        }).execute().data
        pre_data = _unwrap_rpc(pre_res)
        for pid in (pre_data.get("essay_ids") or []):
            if not pid:
                continue
            rel_status = credits.release_for_resource_verified(
                WRITING_CREDIT_RESOURCE, str(pid), "request_failed",
            )
            if rel_status != "failed":
                (
                    supabase_admin.table("writing_essays")
                    .delete()
                    .eq("id", str(pid))
                    .eq("is_self_practice", True)
                    .eq("self_practice_committed", False)
                    .execute()
                )
    except Exception as exc:  # noqa: BLE001 — pre-515 DBs stay safe
        msg = str(exc).lower()
        if not (
            "fn_writing_self_practice_reap_expired_reservations" in msg
            and ("does not exist" in msg or "could not find" in msg or "pgrst202" in msg or "42883" in msg)
        ):
            logger.warning("[writing-reaper] expired reservation sweep skipped: %s", exc)


def _reap_failed_self_practice_quota_sync(page_size: int = 100, max_releases: int = 100) -> None:
    """R5-M2: Compensating reconciliation for committed self-practice essays whose
    AI grading already transitioned to terminal status='failed' (including
    writing_jobs='failed') while the best-effort fn_writing_self_practice_release
    RPC in _mark_failed failed transiently.

    Paginates across failed essays so max_releases caps ONLY outstanding quota
    refunds rather than stopping after 100 already-refunded historical essays."""
    from services.writing_self_practice import is_missing_column_error

    seen_essay_ids: set[str] = set()
    released_eids: set[str] = set()
    offset = 0

    while len(released_eids) < max_releases:
        try:
            q = (
                supabase_admin.table("writing_essays")
                .select("id, is_self_practice, self_practice_committed, status, deleted_at")
                .eq("is_self_practice", True)
                .eq("self_practice_committed", True)
                .eq("status", "failed")
                .is_("deleted_at", "null")
                .order("created_at", desc=True)
                .order("id", desc=True)
            )
            q = q.limit(page_size) if offset == 0 else q.range(offset, offset + page_size - 1)
            failed_rows = q.execute().data or []
        except Exception as exc:  # noqa: BLE001 — pre-515 DBs or transient error must not fail reaper
            if (
                not is_missing_column_error(exc, "is_self_practice")
                and not is_missing_column_error(exc, "self_practice_committed")
            ):
                logger.warning("[writing-reaper] failed self-practice essay scan skipped: %s", exc)
            return

        if not failed_rows:
            break

        page_new_ids: list[str] = []
        page_new_seen = False
        for row in failed_rows:
            eid = row.get("id")
            if not eid:
                continue
            eid_str = str(eid)
            if eid_str in seen_essay_ids:
                continue
            seen_essay_ids.add(eid_str)
            page_new_seen = True
            if (
                row.get("is_self_practice") is True
                and row.get("self_practice_committed") is True
                and row.get("status") == "failed"
                and row.get("deleted_at") is None
            ):
                page_new_ids.append(eid_str)

        if not page_new_seen:
            break

        if page_new_ids:
            page_id_set = set(page_new_ids)
            try:
                pending_evts = (
                    supabase_admin.table("writing_self_practice_quota_events")
                    .select("request_id, essay_id, state")
                    .eq("state", "committed")
                    .in_("essay_id", page_new_ids)
                    .execute()
                ).data or []
            except Exception as exc:  # noqa: BLE001
                msg = str(exc).lower()
                if not (
                    "writing_self_practice_quota_events" in msg
                    and ("does not exist" in msg or "could not find" in msg or "pgrst205" in msg or "42p01" in msg)
                ):
                    logger.warning("[writing-reaper] committed quota_events lookup skipped: %s", exc)
                return

            for evt in pending_evts:
                if len(released_eids) >= max_releases:
                    break
                eid = evt.get("essay_id")
                if evt.get("state") != "committed" or not eid:
                    continue
                eid_str = str(eid)
                if eid_str not in page_id_set or eid_str in released_eids:
                    continue
                released_eids.add(eid_str)
                try:
                    supabase_admin.rpc("fn_writing_self_practice_release", {
                        "p_request_id": None,
                        "p_lease_generation": None,
                        "p_essay_id": eid_str,
                    }).execute()
                except Exception as exc:  # noqa: BLE001
                    msg = str(exc).lower()
                    if (
                        "fn_writing_self_practice_release" in msg
                        and ("does not exist" in msg or "could not find" in msg or "pgrst202" in msg or "42883" in msg)
                    ):
                        return
                    logger.warning(
                        "[writing-reaper] compensating quota release failed essay=%s: %s",
                        eid_str, exc,
                    )

        if len(failed_rows) < page_size:
            break
        offset += page_size


def _reconcile_completed_job_sync(job: dict, essay: dict) -> bool:
    """Mục 856 · Nhánh 3: reconcile an overdue queued/running job whose essay is
    already in ('graded', 'reviewed', 'delivered').

    Only acts when the base table ``writing_feedback`` contains a row with the
    exact ``essay_id`` and ``provenance->>job_id == job_id``. Unproven jobs are
    logged once per job_id and left untouched. Performs all idempotent post-grade
    steps BEFORE closing ``writing_jobs`` via CAS so a crash mid-recovery stays
    eligible on the next sweep."""
    job_id = str(job["id"])
    essay_id = str(job["essay_id"])
    essay_status = essay.get("status")

    # version-management: base table (the view hides a version not yet current).
    fb_rows = (
        supabase_admin.table("writing_feedback")
        .select("version, parent_version")
        .eq("essay_id", essay_id)
        .eq("provenance->>job_id", job_id)
        .limit(1)
        .execute()
    ).data or []
    if not fb_rows:
        if job_id not in _LOGGED_UNPROVEN_JOBS:
            _LOGGED_UNPROVEN_JOBS.add(job_id)
            logger.warning(
                "[writing-reaper] skipping unproven job=%s on %s essay=%s",
                job_id, essay_status, essay_id,
            )
        return False

    version = fb_rows[0]["version"]
    parent_version = fb_rows[0].get("parent_version")

    # Advance current_version ONLY when it still equals this feedback's parent_version.
    ptr_q = (
        supabase_admin.table("writing_essays")
        .update({"current_version": version})
        .eq("id", essay_id)
    )
    if parent_version is None:
        ptr_q = ptr_q.is_("current_version", "null")
    else:
        ptr_q = ptr_q.eq("current_version", parent_version)
    ptr_q.execute()

    # Idempotent post-grade steps BEFORE closing the job.
    if not writing_assignment_status_sync.mark_assignment_graded(essay_id):
        return False                              # job stays open for the next sweep
    # No hint: the settle reads ``is_self_practice`` itself and copes with an
    # environment that has not applied migration 515.
    if not _settle_writing_credit_after_grade(essay_id):
        return False                              # job stays open for the next sweep
    # Create instructor review ONLY while the essay is still 'graded'
    # (never re-queue a 'reviewed' or 'delivered' essay).
    if essay.get("grading_tier") == GradingTier.INSTRUCTOR.value and essay_status == "graded":
        # A failure propagates to the sweep's per-job handler: the job stays open
        # and is retried. Closing it here would lose the review row for good.
        from services import instructor_workflow
        from uuid import UUID
        instructor_workflow.create_review(UUID(essay_id))
    # 647: the live run stopped before reopening the instructor's review.
    payload = job.get("job_payload")
    if essay_status == "graded" and isinstance(payload, dict) and payload.get("reopen_review"):
        _reopen_review_after_regrade(essay_id)

    # Close writing_jobs LAST under CAS matching the snapshot read by the reaper.
    attempt_no = int(job.get("attempt_count") or 0)
    close_q = (
        supabase_admin.table("writing_jobs")
        .update({"status": "completed", "completed_at": _now()})
        .eq("id", job_id)
    )
    if job.get("status"):
        close_q = close_q.eq("status", job["status"])
    if job.get("attempt_count") is not None:
        close_q = close_q.eq("attempt_count", attempt_no)
    if "started_at" in job:
        close_q = _apply_started_at_filter(close_q, job.get("started_at"))
    close_res = close_q.execute()
    return bool(close_res.data or [])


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
            (await asyncio.to_thread(lambda: supabase_admin.table("writing_jobs")
            .select("id, essay_id, status, created_at, started_at, attempt_count, "
                    "max_attempts, job_payload")
            .in_("status", list(_REAPER_INFLIGHT_STATUSES))
            .lt("created_at", std_cutoff.isoformat())   # necessary (created ≤ started); refined below
            .execute()))
        ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[writing-reaper] candidate query failed: %s", exc)
        return {**summary, "read_failed": True}

    summary["candidates"] = len(candidates)
    for job in candidates:
        job_id = job.get("id")
        essay_id = job.get("essay_id")
        if not job_id or not essay_id:
            summary["skipped"] += 1
            continue
        try:
            er = (
                (await asyncio.to_thread(lambda: supabase_admin.table("writing_essays")
                .select("status, grading_tier, selected_model, deleted_at, error_message")
                .eq("id", essay_id).limit(1).execute()))
            ).data
            essay = er[0] if er else {}
            # Soft-deleted essays (deleted_at set) are hidden from every normal
            # read path — the reaper must not resurrect one by grading/mutating a
            # job whose essay was deleted mid-flight.
            if essay.get("deleted_at"):
                summary["skipped"] += 1
                continue
            essay_status = essay.get("status")
            jp = job.get("job_payload") or {}
            job_restore = jp.get("restore_status") if isinstance(jp, dict) else None
            is_recoverable_inflight = essay_status in _REAPER_RECOVERABLE_ESSAY_STATUSES
            # [M2-terminal-cas] Reconcile interrupted terminal failure where
            # _mark_failed updated writing_essays but final_q failed/dropped.
            is_interrupted_terminal = (
                essay_status == "failed"
                or (
                    job_restore in _RESTORABLE_STATUSES
                    and essay_status == job_restore
                    and bool(essay.get("error_message"))
                )
            )
            is_restorable_done = essay_status in _RESTORABLE_STATUSES and not is_interrupted_terminal
            if not is_recoverable_inflight and not is_interrupted_terminal and not is_restorable_done:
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
            # Mục 874 · Nhánh 3 (stale-job trap): MUST run BEFORE the 856
            # completed-job reconciliation below. If a newer job already exists
            # for this essay (e.g. admin triggered regrade while this old job
            # stayed open), close this superseded job only — never reconcile it,
            # never commit/settle credit, never requeue it, never mutate the
            # essay, and never refund resources.
            if await asyncio.to_thread(_has_newer_job_for_essay, essay_id, job_id, job.get("created_at")):
                logger.info(
                    "[writing-reaper] closing superseded job=%s for essay=%s",
                    job_id, essay_id,
                )
                close_q = (
                    supabase_admin.table("writing_jobs")
                    .update({"status": "failed", "completed_at": _now()})
                    .eq("id", job_id)
                )
                if job.get("status"):
                    close_q = close_q.eq("status", job["status"])
                if job.get("attempt_count") is not None:
                    close_q = close_q.eq("attempt_count", attempt_no)
                if "started_at" in job:
                    close_q = _apply_started_at_filter(close_q, job.get("started_at"))
                await asyncio.to_thread(close_q.execute)
                summary["skipped"] += 1
                continue

            if is_restorable_done:
                reconciled = await asyncio.to_thread(_reconcile_completed_job_sync, job, essay)
                if not reconciled:
                    summary["skipped"] += 1
                    continue
                observed_essays.add(essay_id)
                summary["completed_reconciled"] = summary.get("completed_reconciled", 0) + 1
                continue

            max_attempts = int(job.get("max_attempts") or settings.WRITING_GRADING_MAX_ATTEMPTS)

            if is_interrupted_terminal:
                stuck_exc = RuntimeError(
                    essay.get("error_message")
                    or "reconciling interrupted terminal writing job failure"
                )
                marked = await asyncio.to_thread(
                    _mark_failed,
                    essay_id,
                    job_id,
                    stuck_exc,
                    kind="InterruptedTerminal",
                    restore_status=job_restore if essay_status != "failed" else None,
                    expected_job_status=job.get("status"),
                    expected_attempt_count=attempt_no if job.get("attempt_count") is not None else None,
                    expected_started_at=job["started_at"] if "started_at" in job else _UNSET,
                    enforce_cas=True,
                )
                if not marked:
                    summary["skipped"] += 1
                    continue
                observed_essays.add(essay_id)
                summary["failed"] += 1
                continue

            # Attribute the StuckTimeout to the model the stuck attempt ACTUALLY
            # ran — a final attempt would have switched to the fallback model, so
            # logging the primary here would skew the per-model failure metrics.
            primary_model = essay.get("selected_model") or ""
            model = _model_for_attempt(primary_model, max(attempt_no, 1), max_attempts)
            stuck_exc = RuntimeError(
                "grading job stuck past timeout (process likely died mid-grade)"
            )
            await asyncio.to_thread(lambda: _record_attempt_failure(
                job_id, attempt_no=max(attempt_no, 1), model=model,
                kind="StuckTimeout", exc=stuck_exc,
            ))

            if attempt_no < max_attempts:
                logger.warning(
                    "[writing-reaper] requeue stuck job essay=%s (attempt %d/%d)",
                    essay_id, attempt_no, max_attempts,
                )
                upd_q = (
                    supabase_admin.table("writing_jobs")
                    .update({"status": "queued", "started_at": _now()})
                    .eq("id", job_id)
                )
                if job.get("status"):
                    upd_q = upd_q.eq("status", job["status"])
                if job.get("attempt_count") is not None:
                    upd_q = upd_q.eq("attempt_count", attempt_no)
                if "started_at" in job:
                    upd_q = _apply_started_at_filter(upd_q, job.get("started_at"))
                upd_res = await asyncio.to_thread(lambda: upd_q.execute())
                if not (upd_res.data or []):
                    summary["skipped"] += 1
                    continue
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
                marked = await asyncio.to_thread(lambda: _mark_failed(
                    essay_id,
                    job_id,
                    stuck_exc,
                    kind="StuckTimeout",
                    restore_status=job_restore,
                    expected_job_status=job.get("status"),
                    expected_attempt_count=attempt_no if job.get("attempt_count") is not None else None,
                    expected_started_at=job["started_at"] if "started_at" in job else _UNSET,
                    enforce_cas=True,
                ))
                if not marked:
                    summary["skipped"] += 1
                    continue
                observed_essays.add(essay_id)
                summary["failed"] += 1
        except Exception as exc:  # noqa: BLE001 — one bad job must not stop the sweep
            logger.exception("[writing-reaper] recovery failed essay=%s: %s", essay_id, exc)
            summary["skipped"] += 1

    await asyncio.to_thread(_reap_uncommitted_self_practice_orphans_sync, now)
    await asyncio.to_thread(_reap_failed_self_practice_quota_sync)
    orphan_res = await asyncio.to_thread(_reap_orphan_grading_essays_sync, now)
    if orphan_res.get("read_failed"):
        summary["read_failed"] = True
    if orphan_res.get("restored") or orphan_res.get("failed"):
        summary["orphan_restored"] = orphan_res.get("restored", 0)
        summary["orphan_failed"] = orphan_res.get("failed", 0)

    missing_res = await asyncio.to_thread(_reap_missing_job_assignments_sync, now)
    if missing_res.get("read_failed"):
        summary["read_failed"] = True
        summary["missing_job_claimed"] = 0
        summary["missing_job_over_24h"] = 0
    else:
        claimed_jobs = missing_res.get("claimed") or []
        for essay_id, job_id in claimed_jobs:
            observed_essays.add(essay_id)
            _schedule_requeue(essay_id, job_id, delay=0.0, restore_status=None)
        claimed_count = len(claimed_jobs)
        over_24h_count = int(missing_res.get("missing_job_over_24h") or 0)
        if claimed_count or over_24h_count:
            summary["missing_job_claimed"] = claimed_count
            summary["missing_job_over_24h"] = over_24h_count
        if over_24h_count:
            logger.warning(
                "[writing-reaper] missing-job essays over 24h (manual review): %d",
                over_24h_count,
            )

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


_ORPHAN_GRADING_STUCK_SECONDS = 10 * 60
_ORPHAN_GRADING_ID_CHUNK = 100
_ORPHAN_GRADING_COLS = "id, status, updated_at, delivered_at"

# Mục 901 (D-1173 · WRITING-SUBMIT-NO-JOB-1)
_MISSING_JOB_MIN_AGE_SECONDS = 10 * 60
_MISSING_JOB_MAX_AGE_SECONDS = 24 * 60 * 60
# Assignments older than this are not read: rows from before the status sync can
# stay 'submitted' forever, and this step runs every sweep.
_MISSING_JOB_LOOKBACK_SECONDS = 7 * 24 * 60 * 60
_MISSING_JOB_BATCH_LIMIT = 5
_MISSING_JOB_ID_CHUNK = 100
_MISSING_JOB_PAGE_SIZE = 100


def _fetch_paginated_sync(build_query, page_size: int = _MISSING_JOB_PAGE_SIZE) -> list[dict]:
    """Read all pages from a PostgREST query using .range(); any error raises.
    The query must carry a unique .order(), or a row can fall between two pages."""
    rows: list[dict] = []
    offset = 0
    while True:
        page = build_query().range(offset, offset + page_size - 1).execute().data or []
        rows.extend(page)
        if len(page) < page_size:
            break
        offset += len(page)
    return rows


def _reap_missing_job_assignments_sync(now: datetime) -> dict:
    """Find submitted writing_assignments (10m–24h old) whose essay is still
    pending with ZERO writing_jobs rows ever created, and claim up to 5 oldest.

    Runs strictly in a worker thread (via asyncio.to_thread). Returns the list
    of (essay_id, job_id) pairs so the caller schedules _schedule_requeue on the
    main event loop thread (Condition 1).

    Condition 2: reads in 100-ID chunks with pagination. Any read failure on
    writing_assignments, writing_essays, or writing_jobs aborts the sweep
    without claiming any essay and returns read_failed=True.
    """
    min_cutoff = (now - timedelta(seconds=_MISSING_JOB_MIN_AGE_SECONDS)).isoformat()
    max_cutoff = (now - timedelta(seconds=_MISSING_JOB_MAX_AGE_SECONDS)).isoformat()
    lookback = (now - timedelta(seconds=_MISSING_JOB_LOOKBACK_SECONDS)).isoformat()
    stats: dict = {
        "read_failed": False,
        "claimed": [],
        "missing_job_claimed": 0,
        "missing_job_over_24h": 0,
    }
    try:
        assignments = _fetch_paginated_sync(
            lambda: (
                supabase_admin.table("writing_assignments")
                .select("id, essay_id, submitted_at")
                .eq("status", "submitted")
                .lt("submitted_at", min_cutoff)
                .gte("submitted_at", lookback)
                .order("submitted_at", desc=False)
                .order("id", desc=False)
            )
        )
    except Exception as exc:  # noqa: BLE001
        logger.error("[writing-reaper] missing-job assignment query failed: %s", exc)
        return {**stats, "read_failed": True}

    if not assignments:
        return stats

    # Deduplicate by essay_id keeping oldest submitted_at.
    by_essay: dict[str, dict] = {}
    for row in assignments:
        eid = str(row.get("essay_id") or "").strip()
        if not eid:
            continue
        ts_raw = row.get("submitted_at")
        if eid not in by_essay:
            by_essay[eid] = {"essay_id": eid, "submitted_at": ts_raw, "id": str(row.get("id") or "")}
    candidate_ids = list(by_essay.keys())
    if not candidate_ids:
        return stats

    essays_by_id: dict[str, dict] = {}
    jobs_essay_ids: set[str] = set()
    try:
        for start in range(0, len(candidate_ids), _MISSING_JOB_ID_CHUNK):
            chunk = candidate_ids[start : start + _MISSING_JOB_ID_CHUNK]
            e_rows = _fetch_paginated_sync(
                lambda ch=chunk: (
                    supabase_admin.table("writing_essays")
                    .select("id, status, deleted_at, is_flagged, grading_skipped_at, "
                            "sitting_id, grading_tier, analysis_level, selected_model")
                    .in_("id", ch)
                    .order("id", desc=False)
                )
            )
            for row in e_rows:
                eid = str(row.get("id") or "").strip()
                if eid:
                    essays_by_id[eid] = row

            j_rows = _fetch_paginated_sync(
                lambda ch=chunk: (
                    supabase_admin.table("writing_jobs")
                    .select("essay_id")
                    .in_("essay_id", ch)
                    .order("id", desc=False)
                )
            )
            for row in j_rows:
                eid = str(row.get("essay_id") or "").strip()
                if eid:
                    jobs_essay_ids.add(eid)
    except Exception as exc:  # noqa: BLE001
        logger.error("[writing-reaper] missing-job detail query failed: %s", exc)
        return {**stats, "read_failed": True}

    max_cutoff_dt = _parse_ts(max_cutoff)
    eligible_window: list[tuple[datetime | None, str, str, dict]] = []
    over_24h = 0

    for eid, meta in by_essay.items():
        if eid in jobs_essay_ids:
            continue
        essay = essays_by_id.get(eid)
        if not essay:
            continue
        if essay.get("status") != "pending":
            continue
        if essay.get("deleted_at") is not None:
            continue
        if essay.get("is_flagged"):
            continue
        if essay.get("grading_skipped_at") is not None:
            continue
        if essay.get("sitting_id") is not None:
            continue
        sub_dt = _parse_ts(meta.get("submitted_at"))
        if sub_dt is not None and max_cutoff_dt is not None and sub_dt < max_cutoff_dt:
            over_24h += 1
            continue
        eligible_window.append((sub_dt, meta.get("id", ""), eid, essay))

    eligible_window.sort(key=lambda item: (item[0] or datetime.min.replace(tzinfo=timezone.utc), item[1]))
    claimed: list[tuple[str, str]] = []
    for _sub_dt, _aid, eid, essay in eligible_window[:_MISSING_JOB_BATCH_LIMIT]:
        tier = essay.get("grading_tier") or "standard"
        level = essay.get("analysis_level")
        if level is None:
            level = 2
        model = essay.get("selected_model") or "gemini-2.5-pro"
        try:
            job_info = claim_pending_for_grading(
                eid,
                grading_tier=str(tier),
                analysis_level=int(level),
                selected_model=str(model),
            )
            if isinstance(job_info, dict) and job_info.get("job_id"):
                claimed.append((eid, str(job_info["job_id"])))
        except Exception as exc:  # noqa: BLE001
            logger.error("[writing-reaper] missing-job claim failed essay=%s: %s", eid, exc)

    stats["claimed"] = claimed
    stats["missing_job_claimed"] = len(claimed)
    stats["missing_job_over_24h"] = over_24h
    return stats


def _read_stuck_grading_essays(cutoff: str) -> list[dict]:
    """Essays in 'grading' untouched since ``cutoff``. ``is_self_practice`` (mig
    515) and ``review_mode`` (mig 384) may be absent on an environment that has
    not applied them yet; the sweep then reads what the table has."""
    from services.writing_self_practice import is_missing_column_error

    optional = ["is_self_practice", "review_mode"]
    while True:
        try:
            return (
                supabase_admin.table("writing_essays")
                .select(", ".join([_ORPHAN_GRADING_COLS, *optional]))
                .eq("status", "grading")
                .is_("deleted_at", "null")
                .lt("updated_at", cutoff)
                .execute()
            ).data or []
        except Exception as exc:  # noqa: BLE001
            missing = next((c for c in optional if is_missing_column_error(exc, c)), None)
            if missing is None:
                raise
            optional.remove(missing)


def _reap_orphan_grading_essays_sync(now: datetime) -> dict:
    """Recover writing_essays stuck in status='grading' with NO active job.

    874 Nhánh 1 + Phản biện Conditions 1 & 2:
      - Selects deleted_at IS NULL, status='grading', updated_at < now - 10m.
      - Any read failure on writing_essays / writing_jobs / writing_feedback_current
        aborts without touching any essay (returns read_failed=True).
      - Uses writing_feedback_current (never raw writing_feedback) to decide whether
        a current grade exists.
      - Restores 'delivered' ONLY when delivered_at is set AND
        current_feedback.created_at <= delivered_at; otherwise 'graded'.
      - Without current feedback: 'is_self_practice' or review_mode 'ai_instant'
        (no admin starts those) flips to 'failed' and calls _release_failed_essay_resources(); others flip to 'pending'.
      - Every UPDATE carries CAS on BOTH status='grading' AND exact updated_at read.
    """
    cutoff = (now - timedelta(seconds=_ORPHAN_GRADING_STUCK_SECONDS)).isoformat()
    stats = {"checked": 0, "restored": 0, "failed": 0, "skipped": 0}
    try:
        rows = _read_stuck_grading_essays(cutoff)
    except Exception as exc:  # noqa: BLE001
        logger.error("[writing-reaper] orphan grading query failed: %s", exc)
        return {**stats, "read_failed": True}
    if not rows:
        return stats
    stats["checked"] = len(rows)
    ids = [str(r["id"]) for r in rows if r.get("id")]
    if not ids:
        return stats
    try:
        active_job_rows: list[dict] = []
        for start in range(0, len(ids), _ORPHAN_GRADING_ID_CHUNK):
            active_job_rows += (
                supabase_admin.table("writing_jobs")
                .select("essay_id")
                .in_("essay_id", ids[start:start + _ORPHAN_GRADING_ID_CHUNK])
                .in_("status", list(_REAPER_INFLIGHT_STATUSES))
                .execute()
            ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[writing-reaper] orphan grading jobs lookup failed: %s", exc)
        return {**stats, "read_failed": True}
    active_ids = {str(r["essay_id"]) for r in active_job_rows if r.get("essay_id")}
    orphan_rows = [r for r in rows if r.get("id") and str(r["id"]) not in active_ids]
    if not orphan_rows:
        stats["skipped"] = len(rows)
        return stats
    orphan_ids = [str(r["id"]) for r in orphan_rows]
    try:
        fb_rows: list[dict] = []
        for start in range(0, len(orphan_ids), _ORPHAN_GRADING_ID_CHUNK):
            fb_rows += (
                supabase_admin.table("writing_feedback_current")
                .select("essay_id, created_at")
                .in_("essay_id", orphan_ids[start:start + _ORPHAN_GRADING_ID_CHUNK])
                .execute()
            ).data or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[writing-reaper] orphan grading feedback lookup failed: %s", exc)
        return {**stats, "read_failed": True}
    fb_by_essay = {str(r["essay_id"]): r for r in fb_rows if r.get("essay_id")}

    for essay in orphan_rows:
        eid = str(essay["id"])
        read_updated_at = essay.get("updated_at")
        if not read_updated_at:
            stats["skipped"] += 1
            continue
        fb = fb_by_essay.get(eid)
        if fb is not None:
            delivered_dt = _parse_ts(essay.get("delivered_at"))
            fb_dt = _parse_ts(fb.get("created_at"))
            if delivered_dt is not None and fb_dt is not None and fb_dt <= delivered_dt:
                target_status = "delivered"
            else:
                target_status = "graded"
        elif essay.get("is_self_practice") or essay.get("review_mode") == "ai_instant":
            target_status = "failed"
        else:
            target_status = "pending"
        change = {"status": target_status}
        if target_status == "failed":
            change["error_message"] = "OrphanGrading: essay was in grading with no grading job"
        try:
            upd = (
                supabase_admin.table("writing_essays")
                .update(change)
                .eq("id", eid)
                .eq("status", "grading")
                .eq("updated_at", read_updated_at)
                .execute()
            )
            if not (upd.data or []):
                stats["skipped"] += 1
                continue
            note_writing_mutation(eid)
            if target_status == "failed":
                if _release_failed_essay_resources(eid) == "failed":
                    # No job row marks this essay for a retry, so put it back to
                    # 'grading': the next sweep picks it up and releases again.
                    logger.warning(
                        "[writing-reaper] credit release failed for orphan essay=%s; "
                        "back to grading for the next sweep", eid,
                    )
                    (
                        supabase_admin.table("writing_essays")
                        .update({"status": "grading", "error_message": None})
                        .eq("id", eid)
                        .eq("status", "failed")
                        .eq("error_message", change["error_message"])
                        .execute()
                    )
                    note_writing_mutation(eid)
                    stats["skipped"] += 1
                    continue
                stats["failed"] += 1
            else:
                stats["restored"] += 1
        except Exception as exc:  # noqa: BLE001
            logger.error("[writing-reaper] orphan grading restore failed essay=%s: %s", eid, exc)
            stats["skipped"] += 1
    return stats


# ── Read paths ───────────────────────────────────────────────────────

_ALLOWED_STATUSES = {"pending", "grading", "graded", "reviewed", "delivered", "failed"}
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
    self_practice: Optional[bool] = None,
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
        .eq("self_practice_committed", True)  # hide uncommitted provisional self-practice rows
        .order("created_at", desc=True)
        .order("id", desc=True)
    )
    # Mock filter: the mock-writing review lives in its own queue tab, so the
    # regular tabs pass mock=False (exclude), the Mock tab passes mock=True.
    if mock is True:
        q = q.not_.is_("sitting_id", "null")
    elif mock is False:
        q = q.is_("sitting_id", "null")
    # WRITINGSELF-0106 (FR-008): teacher/class queues never leak self-practice essays.
    if owner_id is not None or cohort_id is not None:
        q = q.eq("is_self_practice", False)
    elif self_practice is not None:
        q = q.eq("is_self_practice", self_practice)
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

    try:
        r = q.range(offset, offset + limit - 1).execute()
    except Exception as exc:
        from services.writing_self_practice import is_missing_column_error
        if (
            not is_missing_column_error(exc, "is_self_practice")
            and not is_missing_column_error(exc, "self_practice_committed")
        ):
            raise
        if self_practice is True and owner_id is None and cohort_id is None:
            return []
        q_fb = (
            supabase_admin.table("writing_essays")
            .select(_QUEUE_SELECT)
            .is_("deleted_at", "null")
            .order("created_at", desc=True)
            .order("id", desc=True)
        )
        if mock is True:
            q_fb = q_fb.not_.is_("sitting_id", "null")
        elif mock is False:
            q_fb = q_fb.is_("sitting_id", "null")
        if status:
            q_fb = q_fb.eq("status", status)
        if student_id:
            q_fb = q_fb.eq("student_id", student_id)
        if cohort_id:
            q_fb = q_fb.in_("student_id", cohort_student_ids)
        if owner_id is not None:
            q_fb = q_fb.in_("id", owned_ids)
        r = q_fb.range(offset, offset + limit - 1).execute()
    rows = r.data or []
    if not rows:
        return rows

    return _enrich_essay_queue_rows(rows)


def list_essays_page(
    *,
    status: Optional[str] = None,
    cohort_id: Optional[str] = None,
    mock: Optional[bool] = None,
    self_practice: Optional[bool] = None,
    query: Optional[str] = None,
    overdue: bool = False,
    limit: int = 25,
    offset: int = 0,
) -> dict:
    """Server-paginated admin queue with a truthful exact match count.

    PostgreSQL composes every filter, exact total, and page-row snapshot in
    one statement. Later feedback enrichment stays bounded by ``limit`` without
    re-reading essay membership after statuses or soft deletes may change.
    """
    if status and status not in _ALLOWED_STATUSES:
        raise HTTPException(400, f"Invalid status: {clip_user_value(status)!r}")

    rpc_name = "fn_admin_writing_queue_page" if self_practice is None else "fn_admin_writing_queue_page_v2"
    rpc_params: dict = {
        "p_status": status,
        "p_cohort_id": cohort_id,
        "p_mock": mock,
        "p_query": (query or "").strip() or None,
        "p_overdue": bool(overdue),
        "p_limit": limit,
        "p_offset": offset,
    }
    if self_practice is not None:
        rpc_params["p_self_practice"] = self_practice
    try:
        receipt = supabase_admin.rpc(rpc_name, rpc_params).execute().data
    except Exception as exc:
        from services.writing_self_practice import is_missing_rpc_error
        if self_practice is None or not is_missing_rpc_error(exc, "fn_admin_writing_queue_page_v2"):
            raise
        if self_practice is True:
            return {
                "items": [],
                "total": 0,
                "limit": limit,
                "offset": offset,
                "total_complete": True,
            }
        v1_params = {k: v for k, v in rpc_params.items() if k != "p_self_practice"}
        rpc_name = "fn_admin_writing_queue_page"
        receipt = supabase_admin.rpc(rpc_name, v1_params).execute().data
    if isinstance(receipt, list) and len(receipt) == 1:
        receipt = receipt[0]
    if isinstance(receipt, dict) and set(receipt) == {rpc_name}:
        receipt = receipt[rpc_name]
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
    return {
        "items": _enrich_essay_queue_rows(essay_rows, scope_snapshot=True) if essay_rows else [],
        "total": total,
        "limit": limit,
        "offset": offset,
        "total_complete": True,
    }


def _enrich_essay_queue_rows(rows: list[dict], *, scope_snapshot: bool = False) -> list[dict]:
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
    fr = (
        supabase_admin.table("writing_feedback_current")
        .select("essay_id, overall_band_score, feedback_json")
        .in_("essay_id", essay_ids).execute()
    )
    for f in (fr.data or []):
        eid = f.get("essay_id")
        if not eid:
            continue
        if eid not in band_map:
            band_map[eid] = f.get("overall_band_score")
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

    sp_map: dict[str, bool] = {}
    if essay_ids and any("is_self_practice" not in e for e in rows):
        from services.writing_self_practice import fetch_self_practice_flags_by_essay_ids
        sp_map = fetch_self_practice_flags_by_essay_ids([str(eid) for eid in essay_ids])

    # WR-WORD-COUNT-RULE-1 (Codex P2): pre-existing pending essays whose stored
    # word_count was inflated by standalone punctuation are held by the auto-grade
    # gate (writing_meets_min_words recounts essay_text). Recount pending rows so
    # the admin queue shows the accurate count and exposes "Bỏ qua", while keeping
    # delivered/graded historical counts untouched.
    pending_word_counts: dict[str, int] = {}
    pending_lookup_ids: list[str] = []
    for e in rows:
        if e.get("status") != "pending" or not e.get("id"):
            continue
        eid_str = str(e["id"])
        if isinstance(e.get("essay_text"), str):
            pending_word_counts[eid_str] = _word_count(e["essay_text"])
        else:
            pending_lookup_ids.append(eid_str)
    if pending_lookup_ids:
        try:
            pr = (
                supabase_admin.table("writing_essays")
                .select("id, essay_text")
                .in_("id", pending_lookup_ids)
                .execute()
            )
        except Exception as exc:  # noqa: BLE001
            logger.warning("[essays] pending word_count refresh lookup failed", exc_info=True)
            raise HTTPException(
                503,
                "Không đọc được nội dung bài chờ chấm để xác minh số từ. Vui lòng thử lại.",
            ) from exc
        for prow in (pr.data or []):
            peid = prow.get("id")
            ptext = prow.get("essay_text")
            if peid and isinstance(ptext, str):
                pending_word_counts[str(peid)] = _word_count(ptext)
        if any(eid not in pending_word_counts for eid in pending_lookup_ids):
            raise HTTPException(
                503,
                "Không xác minh được đầy đủ số từ bài chờ chấm. Vui lòng tải lại.",
            )

    has_unreviewed_mock = any(
        e.get("sitting_id") is not None and e.get("status") == "graded"
        for e in rows
    )
    hide_unreviewed_mock_band = is_mock_blind_trial_active() if has_unreviewed_mock else False

    for e in rows:
        eid_str = str(e["id"])
        if e.get("status") == "pending" and eid_str in pending_word_counts:
            e["word_count"] = pending_word_counts[eid_str]
        stu = students_map.get(e["student_id"]) or {}
        if not scope_snapshot:
            e["student_full_name"] = stu.get("full_name")
            e["student_code"]      = stu.get("student_code")
        is_blind_row = (
            hide_unreviewed_mock_band
            and e.get("sitting_id") is not None
            and e.get("status") == "graded"
        )
        e["band"]              = None if is_blind_row else band_map.get(e["id"])
        if not scope_snapshot:
            e["deadline"] = deadline_map.get(e["id"])
        # True only for a task1_academic essay whose current grade carries the
        # D7 "graded without image" caveat. Absent/False everywhere else.
        e["task1_image_missing"] = bool(image_missing_map.get(e["id"], False))
        e["is_self_practice"] = bool(e["is_self_practice"]) if "is_self_practice" in e else bool(sp_map.get(str(e["id"]), False))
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


def _source_prompt_id_for_essay(essay_id: str) -> Optional[str]:
    """Resolve source prompt_id from writing_assignments, falling back to self_practice_prompt_id."""
    a = (
        supabase_admin.table("writing_assignments")
        .select("prompt_id")
        .eq("essay_id", essay_id)
        .limit(1)
        .execute()
    ).data
    if a and a[0].get("prompt_id"):
        return str(a[0]["prompt_id"])
    try:
        e = (
            supabase_admin.table("writing_essays")
            .select("self_practice_prompt_id")
            .eq("id", essay_id)
            .limit(1)
            .execute()
        ).data
        if e and e[0].get("self_practice_prompt_id"):
            return str(e[0]["self_practice_prompt_id"])
    except Exception:  # noqa: BLE001 — test mocks without writing_essays table stay safe
        return None
    return None


def current_prompt_image_for_essay(essay_id: str) -> Optional[str]:
    """The source prompt image for an essay with no submit-time snapshot.

    It must never substitute chart B for a historical essay answered against
    chart A. Returns None when the link/image is unavailable and never raises.
    """
    try:
        prompt_id = _source_prompt_id_for_essay(essay_id)
        if not prompt_id:
            return None
        p = (
            supabase_admin.table("writing_prompts")
            .select("prompt_image_url")
            .eq("id", prompt_id)
            .limit(1)
            .execute()
        ).data
        return p[0].get("prompt_image_url") if p else None
    except Exception as exc:  # noqa: BLE001 — degrade to "no fallback"
        logger.warning(
            "[essays] prompt-image fallback lookup failed essay=%s: %s", essay_id, exc
        )
        return None


def _mock_prompt_id_for_essay(essay_id: str) -> Optional[str]:
    """Library prompt a mock-exam essay answered (its sitting knows which slot)."""
    for link_col, prompt_col in (
        ("essay_task1_id", "writing_task1_prompt_id"),
        ("essay_task2_id", "writing_task2_prompt_id"),
    ):
        sitting = (
            supabase_admin.table("mock_exam_sittings")
            .select("mock_exam_id").eq(link_col, essay_id).limit(1).execute()
        ).data
        if sitting:
            exam = (
                supabase_admin.table("mock_exams")
                .select(prompt_col).eq("id", sitting[0]["mock_exam_id"]).limit(1).execute()
            ).data
            return exam[0].get(prompt_col) if exam else None
    return None


def reviewed_prompt_facts_for_essay(essay_id: str) -> Optional[dict]:
    """The REVIEWED Task 1 answer key currently on the source prompt for this
    essay, via writing_assignments(essay_id) or writing_essays.self_practice_prompt_id
    -> writing_prompts. Fallback for an essay with no snapshot. Returns None
    unless the prompt's analysis is approved (`prompt_image_analysis_reviewed=true`)."""
    try:
        prompt_id = _source_prompt_id_for_essay(essay_id)
        from_mock = False
        mock_image_ref: Optional[str] = None
        if not prompt_id:
            # A mock essay has no assignment row. Its chart is snapshotted, so the
            # key counts only while the prompt still carries that same chart.
            prompt_id = _mock_prompt_id_for_essay(essay_id)
            if prompt_id:
                from_mock = True
                essay = (
                    supabase_admin.table("writing_essays")
                    .select("prompt_image_url").eq("id", essay_id).limit(1).execute()
                ).data
                mock_image_ref = canonical_image_ref(
                    essay[0].get("prompt_image_url") if essay else None
                )
                if not mock_image_ref:
                    return None
        if not prompt_id:
            return None
        p = (
            supabase_admin.table("writing_prompts")
            .select("prompt_image_url, prompt_image_analysis, prompt_image_analysis_reviewed")
            .eq("id", prompt_id)
            .limit(1)
            .execute()
        ).data
        if not p or not p[0].get("prompt_image_analysis_reviewed"):
            return None
        if from_mock:
            prompt_image_ref = canonical_image_ref(p[0].get("prompt_image_url"))
            if not prompt_image_ref or mock_image_ref != prompt_image_ref:
                return None
            analysis = p[0].get("prompt_image_analysis")
            if analysis:
                logger.info(
                    "[writing-facts] mock essay fallback essay_id=%s prompt_id=%s",
                    essay_id, prompt_id,
                )
            return analysis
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


MOCK_BLIND_GRADING_FLAG = "mock_writing_blind_grading"
_BLIND_SUMMARY_PLACEHOLDER = (
    "Điểm AI đang ẩn ở chế độ chấm mù. Hãy nhập 4 điểm tiêu chí và lưu để xem đánh giá đầy đủ."
)
_CRITERIA_SLOTS = (
    "mainCriterion",
    "coherenceCohesion",
    "lexicalResource",
    "grammaticalRange",
)


def is_mock_blind_trial_active(now: Optional[datetime] = None) -> bool:
    """True when the D-054 2-week mock Writing blind-grading trial is explicitly enabled.

    Requires BOTH the runtime flag (default False when absent) AND a valid,
    unexpired MOCK_WRITING_BLIND_TRIAL_UNTIL cutoff so the trial can never run
    indefinitely if toggled on without a 2-week end timestamp.
    """
    from services import runtime_flags

    if not runtime_flags.is_enabled(MOCK_BLIND_GRADING_FLAG, default=False, on_error=True):
        return False
    until_raw = getattr(settings, "MOCK_WRITING_BLIND_TRIAL_UNTIL", None)
    if not isinstance(until_raw, str) or not until_raw.strip():
        return False
    try:
        cutoff = datetime.fromisoformat(until_raw.strip().replace("Z", "+00:00"))
        if cutoff.tzinfo is None:
            cutoff = cutoff.replace(tzinfo=timezone.utc)
        current = now or datetime.now(timezone.utc)
        if current > cutoff:
            return False
    except ValueError:
        logger.warning("[writing-blind] invalid MOCK_WRITING_BLIND_TRIAL_UNTIL=%r", until_raw)
        return False
    return True


def is_mock_blind_grading_active(essay: dict, *, now: Optional[datetime] = None) -> bool:
    """True when a mock Writing essay is in blind-grading mode (D-054 2-week trial).

    AI scores remain hidden until the human reviewer enters and saves their own
    scores (transitioning status from 'graded' to 'reviewed'/'delivered').
    """
    if essay.get("sitting_id") is None or essay.get("status") != "graded":
        return False
    return is_mock_blind_trial_active(now=now)


def _strip_band_claims(text: object, *, empty_fallback: str = "") -> str:
    """Remove sentences/lines containing numeric AI band scores while keeping qualitative notes."""
    from services.writing_band_consistency import strip_band_claims_text

    return strip_band_claims_text(
        text,
        empty_fallback=empty_fallback,
        keep_caveat=False,
        keep_target_advice=False,
    )


def _redact_summary_text(summary: object) -> str:
    """Strip AI score-bearing sentences/clauses while keeping qualitative advice."""
    return _strip_band_claims(summary, empty_fallback=_BLIND_SUMMARY_PLACEHOLDER)


def _redact_prose_tree(value: object) -> object:
    """Recursively strip AI band claims from nested criterion/summary strings."""
    from services.writing_band_consistency import strip_prose_tree

    return strip_prose_tree(
        value,
        strip_fn=lambda s: _strip_band_claims(s, empty_fallback=""),
        null_keys=("bandScore",),
    )


def _redact_feedback_scores(feedback: dict) -> dict:
    """Return a copy of the current feedback with AI numeric band scores and
    score-bearing summary/criterion prose hidden."""
    redacted = copy.deepcopy(dict(feedback))
    for col in (
        "overall_band_score",
        "band_main_criterion",
        "band_coherence_cohesion",
        "band_lexical_resource",
        "band_grammatical_range",
    ):
        redacted[col] = None
    fj = redacted.get("feedback_json")
    if isinstance(fj, dict):
        fj["overallBandScore"] = None
        fj["overallBandScoreSummary"] = _redact_summary_text(fj.get("overallBandScoreSummary"))
        fj["bandTrajectoryAnalysis"] = None
        for prose_key in ("keyTakeaways", "nextSteps", "improvedEssay"):
            if fj.get(prose_key) is not None:
                fj[prose_key] = _redact_prose_tree(fj[prose_key])
        criteria = fj.get("criteriaFeedback")
        if isinstance(criteria, dict):
            for slot in _CRITERIA_SLOTS:
                entry = criteria.get(slot)
                if isinstance(entry, dict):
                    criteria[slot] = _redact_prose_tree(entry)
    return redacted


def _compute_review_timing(
    essay: dict,
    feedback: Optional[dict],
) -> tuple[Optional[int], Optional[float]]:
    """Return (active_seconds, minutes) from provenance or essay timestamps."""
    prov = feedback.get("provenance") if isinstance(feedback, dict) else None
    if isinstance(prov, dict):
        raw_sec = prov.get("review_active_seconds")
        if isinstance(raw_sec, (int, float)) and not isinstance(raw_sec, bool):
            sec = max(0, min(86400, int(raw_sec)))
            return sec, round(sec / 60.0, 2)
    started = essay.get("admin_review_started_at")
    reviewed = essay.get("admin_reviewed_at")
    if isinstance(started, str) and isinstance(reviewed, str):
        try:
            start_dt = datetime.fromisoformat(started.replace("Z", "+00:00"))
            rev_dt = datetime.fromisoformat(reviewed.replace("Z", "+00:00"))
            sec = max(0, min(86400, int((rev_dt - start_dt).total_seconds())))
            return sec, round(sec / 60.0, 2)
        except (ValueError, TypeError):
            pass
    return None, None


def _ai_original_bands_for_essay(essay_id: str) -> Optional[dict]:
    """Best-effort read of the original AI bands for post-review comparison."""
    try:
        rows = (
            # version-management: inspect earliest AI version alongside composed version.
            supabase_admin.table("writing_feedback")
            .select(
                "overall_band_score, band_main_criterion, "
                "band_coherence_cohesion, band_lexical_resource, "
                "band_grammatical_range, source, version"
            )
            .eq("essay_id", essay_id)
            .order("version")
            .limit(5)
            .execute()
        ).data or []
    except Exception:  # noqa: BLE001 — optional comparison telemetry
        return None
    if not rows:
        return None
    picked = next(
        (r for r in rows if isinstance(r, dict) and str(r.get("source") or "").startswith("ai_")),
        rows[0] if isinstance(rows[0], dict) else None,
    )
    if not isinstance(picked, dict) or picked.get("overall_band_score") is None:
        return None
    return {
        "overall_band_score": picked.get("overall_band_score"),
        "band_main_criterion": picked.get("band_main_criterion"),
        "band_coherence_cohesion": picked.get("band_coherence_cohesion"),
        "band_lexical_resource": picked.get("band_lexical_resource"),
        "band_grammatical_range": picked.get("band_grammatical_range"),
    }


def has_explicit_four_criterion_bands(edits: dict) -> bool:
    """True when edits includes explicit integer bands (0..9) for all 4 IELTS criteria."""
    if not isinstance(edits, dict) or edits.get("overallBandScore") is None:
        return False
    criteria = edits.get("criteriaFeedback")
    if not isinstance(criteria, dict):
        return False
    for slot in _CRITERIA_SLOTS:
        entry = criteria.get(slot)
        if not isinstance(entry, dict):
            return False
        score = entry.get("bandScore")
        if isinstance(score, bool) or not isinstance(score, int) or not (0 <= score <= 9):
            return False
    return True


def get_essay_review_meta(
    essay_id: str,
    *,
    status: Optional[str] = None,
    db=None,
) -> dict:
    """Fail-closed metadata lookup for update_feedback (status + sitting_id + start timestamp + blind flag).

    Raises LookupError if the essay row does not exist (or is soft-deleted /
    uncommitted self-practice) and propagates DB errors so blind grading checks
    can never degrade to blind_grading_active=False.
    """
    from services.writing_self_practice import filter_committed_essays, is_missing_column_error

    client = db if db is not None else supabase_admin
    try:
        rows = (
            client.table("writing_essays")
            .select("id, status, sitting_id, admin_review_started_at, current_version, self_practice_committed")
            .eq("id", essay_id)
            .is_("deleted_at", "null")
            .limit(1)
            .execute()
        ).data or []
    except Exception as exc:
        if not is_missing_column_error(exc, "self_practice_committed"):
            raise
        rows = (
            client.table("writing_essays")
            .select("id, status, sitting_id, admin_review_started_at, current_version")
            .eq("id", essay_id)
            .is_("deleted_at", "null")
            .limit(1)
            .execute()
        ).data or []
    rows = filter_committed_essays(rows)
    if not rows or not isinstance(rows[0], dict):
        raise LookupError(f"Essay {essay_id} metadata not found")
    row = dict(rows[0])
    effective_status = row.get("status") or status
    blind_trial = is_mock_blind_trial_active() if row.get("sitting_id") is not None else False
    row["blind_trial_active"] = blind_trial
    row["blind_grading_active"] = bool(
        blind_trial and row.get("sitting_id") is not None and effective_status == "graded"
    )
    return row


def mark_admin_review_started(essay_id: str) -> dict:
    """Stamp admin_review_started_at once when an admin opens a graded essay."""
    from services.writing_self_practice import filter_committed_essays, is_missing_column_error

    try:
        r = (
            supabase_admin.table("writing_essays")
            .select("id, status, admin_review_started_at, self_practice_committed")
            .eq("id", essay_id)
            .is_("deleted_at", "null")
            .limit(1)
            .execute()
        )
    except Exception as exc:
        if not is_missing_column_error(exc, "self_practice_committed"):
            raise
        r = (
            supabase_admin.table("writing_essays")
            .select("id, status, admin_review_started_at")
            .eq("id", essay_id)
            .is_("deleted_at", "null")
            .limit(1)
            .execute()
        )
    rows = filter_committed_essays(r.data or [])
    if not rows:
        raise HTTPException(404, "Essay not found")
    row = rows[0]
    started_at = row.get("admin_review_started_at")
    if row.get("status") == "graded" and not started_at:
        now_iso = _now()
        supabase_admin.table("writing_essays").update(
            {"admin_review_started_at": now_iso},
        ).eq("id", essay_id).is_("admin_review_started_at", "null").execute()
        started_at = now_iso
    return {"essay_id": essay_id, "admin_review_started_at": started_at}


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
    if essay.get("self_practice_committed") is False:
        raise HTTPException(404, "Essay not found")
    if essay.get("status") == "pending" and isinstance(essay.get("essay_text"), str):
        essay["word_count"] = _word_count(essay["essay_text"])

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
    essay["current_revision"] = revision_from_feedback_row(essay["feedback"])

    sr = (
        supabase_admin.table("students")
        .select("id, student_code, full_name, target_band")
        .eq("id", essay["student_id"])
        .limit(1)
        .execute()
    )
    essay["student"] = sr.data[0] if sr.data else None

    # Admin grade-quality rating (migration 116) — surfaced with the detail so
    # the grade page can show the current rating/note without an extra hop.
    # Keyed to the CURRENT feedback version: a regrade → new version → no
    # rating preloaded (the prior run's stars don't leak onto the new grade).
    cur_version = (essay.get("feedback") or {}).get("version")
    essay["grade_rating"] = get_grade_rating(essay_id, cur_version)

    blind_active = is_mock_blind_grading_active(essay)
    essay["blind_grading_active"] = blind_active
    essay["track_review_timing"] = bool(
        essay.get("sitting_id") is not None and essay.get("status") == "graded"
    )
    review_seconds, review_minutes = _compute_review_timing(essay, essay.get("feedback"))
    if review_seconds is not None:
        essay["review_active_seconds"] = review_seconds
        essay["review_minutes"] = review_minutes

    if blind_active and isinstance(essay.get("feedback"), dict):
        essay["feedback"] = _redact_feedback_scores(essay["feedback"])
    elif essay.get("sitting_id") is not None and essay.get("status") in ("reviewed", "delivered"):
        orig_bands = _ai_original_bands_for_essay(essay_id)
        if orig_bands:
            essay["ai_original_bands"] = orig_bands

    # Mục 885 (D-1123): surface pending student regrade request on admin grade
    # detail without breaking grading when the request read fails.
    from services.essay_regrade_requests import fetch_pending_regrade_request

    pending_req, pending_err = fetch_pending_regrade_request(essay_id)
    essay["pending_regrade_request"] = pending_req
    essay["pending_regrade_request_error"] = pending_err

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
        "grading_model":    run.get("model_used") or "unknown",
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


_GRADE_RATING_SUMMARY_PAGE_SIZE = 1000


def grade_rating_summary(days: int | None = None) -> list[dict]:
    """Aggregate ratings by grading model — the upgrade-factoring view:
    [{grading_model, n, avg_rating}], computed in Python so it works without a
    Postgres view/RPC.

    When ``days`` is given, filters ``rated_at >= now - days`` (upsert overwrites
    ``rated_at`` on re-rate of the same (essay, version), so the window reflects
    the latest rating timestamp). Raises HTTP 503 with code
    ``grade_ratings_unavailable`` on read failure."""
    cutoff = (
        (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        if days is not None
        else None
    )
    rows: list[dict] = []
    start = 0
    try:
        while True:
            query = (
                supabase_admin.table("writing_grade_ratings")
                .select("id, grading_model, rating")
            )
            if cutoff is not None:
                query = query.gte("rated_at", cutoff)
            page = (
                query.order("id")
                .range(start, start + _GRADE_RATING_SUMMARY_PAGE_SIZE - 1)
                .execute()
                .data
            ) or []
            rows.extend(page)
            if len(page) < _GRADE_RATING_SUMMARY_PAGE_SIZE:
                break
            start += _GRADE_RATING_SUMMARY_PAGE_SIZE
    except Exception as exc:  # noqa: BLE001
        logger.error("[grade-rating] summary read failed: %s", type(exc).__name__)
        raise HTTPException(
            503,
            detail={
                "error_code": "grade_ratings_unavailable",
                "code": "grade_ratings_unavailable",
                "message": "Chưa đọc được bảng đánh giá.",
            },
        ) from None
    by_model: dict[str, list[int]] = {}
    for row in rows:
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
          "student_name":    str,
          "student_code":    str,
          "essay_id":        str,
          "instructor_note": str | None,
        }
    Raises 404 when essay or feedback row is missing.
    """
    from services.writing_self_practice import filter_committed_essays, run_committed_essay_query

    er = run_committed_essay_query(
        lambda extra: (
            supabase_admin.table("writing_essays")
            .select(
                f"id, student_id, sitting_id, task_type, prompt_text, essay_text, status, instructor_note{extra}"
            )
            .eq("id", essay_id)
            .is_("deleted_at", "null")          # soft-deleted → 404 (no render/export)
            .limit(1)
            .execute()
        )
    )
    er_rows = filter_committed_essays(er.data or [])
    if not er_rows:
        raise HTTPException(404, "Essay not found")
    essay = er_rows[0]
    if is_mock_blind_grading_active(essay):
        raise HTTPException(
            409,
            "Chế độ chấm mù: cần nhập đủ 4 điểm tiêu chí và lưu trước khi sao chép hoặc tải .docx.",
        )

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

    raw_note = essay.get("instructor_note")
    stripped_note = raw_note.strip() if isinstance(raw_note, str) else ""

    return {
        "feedback":        feedback,
        "essay_text":      essay["essay_text"],
        "prompt_text":     essay["prompt_text"],
        "task_type":       essay["task_type"],
        "student_name":    student.get("full_name") or "",
        "student_code":    student.get("student_code") or "",
        "essay_id":        essay["id"],
        "instructor_note": stripped_note or None,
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
    from services.writing_self_practice import filter_committed_essays, run_committed_essay_query

    er = run_committed_essay_query(
        lambda extra: (
            supabase_admin.table("writing_essays")
            .select(
                f"id, status, error_message, analysis_level, "
                f"selected_model, grading_tier, created_at{extra}"
            )
            .eq("id", essay_id)
            .is_("deleted_at", "null")          # soft-deleted → 404
            .limit(1)
            .execute()
        )
    )
    er_rows = filter_committed_essays(er.data or [])
    if not er_rows:
        raise HTTPException(404, "Essay not found")
    essay = er_rows[0]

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

    from services.writing_self_practice import (
        apply_committed_essay_filter,
        filter_committed_essays,
        run_committed_essay_filtered,
    )

    essays_resp = run_committed_essay_filtered(
        lambda extra, flt: (
            apply_committed_essay_filter(
                supabase_admin.table("writing_essays")
                .select(
                    "id, status, is_flagged, task_type, sitting_id, created_at, delivered_at, "
                    f"regrade_count, last_regraded_at{extra}, "
                    "writing_feedback:writing_feedback_current(overall_band_score)"
                )
                .eq("student_id", str(student_id))
                .is_("deleted_at", "null"),
                flt,
            )
            .order("created_at", desc=True)
            .limit(20)
            .execute()
        )
    )
    essays = filter_committed_essays(essays_resp.data or [])[:20]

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

    has_unreviewed_mock = any(
        e.get("sitting_id") is not None and e.get("status") == "graded"
        for e in essays
    )
    hide_unreviewed_mock_band = is_mock_blind_trial_active() if has_unreviewed_mock else False

    flagged_count = sum(1 for e in essays if e.get("is_flagged"))
    graded_count  = sum(
        1 for e in essays
        if not e.get("is_flagged") and e.get("status") in ("graded", "reviewed", "delivered")
    )

    if hide_unreviewed_mock_band:
        for e in essays:
            if e.get("sitting_id") is not None and e.get("status") == "graded":
                e["writing_feedback"] = []

    valid_bands: list[float] = []
    for e in essays:
        if (
            hide_unreviewed_mock_band
            and e.get("sitting_id") is not None
            and e.get("status") == "graded"
        ):
            continue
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
