"""
routers/grading.py — Full grading pipeline for one IELTS response

POST /sessions/{session_id}/responses
  Multipart form: question_id (str) + audio_file (UploadFile)

Pipeline (sequential, ~15–30 s):
  1. Auth + session/question ownership validation
  2. File size guard (< 50 MB)
  3. Upload audio to Supabase Storage
  4. Whisper STT  → transcript + duration
  5. Duration guard (< MAX_AUDIO_DURATION_SECONDS)
  6. Claude grader → band scores + feedback
  7. Upsert response row in DB
  8. Increment sessions.tokens_used (best-effort)
  9. Return grading result
"""

import asyncio
import hashlib
import json
import logging
import os
import threading
import time
import uuid
import weakref
from contextlib import contextmanager, suppress
from functools import lru_cache
from datetime import datetime, timezone

import httpx
from fastapi import APIRouter, BackgroundTasks, Form, Header, HTTPException, UploadFile, File

from config import settings
from database import supabase_admin
from services.band_rounding import ielts_round
from services.speaking_submission import (
    InFlightOutcome,
    REQUEST_BUDGET_SECONDS,
    STORAGE_UPLOAD_TIMEOUT_SECONDS,
    STT_ATTEMPT_TIMEOUT_SECONDS,
    STT_MAX_ATTEMPTS,
    STT_TOTAL_TIMEOUT_SECONDS,
    SubmissionReplay,
    acquire_submission_slot,
    check_submission,
    complete_slot,
    load_response,
    raise_fresh_http_error,
    save_response,
    submission_revision,
)
from services.pron_calibration import pron_band
from services import fluency_signals
from services.db_async import aexecute
from services.core_attempt_observation import bind_owned_attempt, note_operation_failure, note_owned_speaking_audio, observe_operation
from routers.auth import get_supabase_user
from routers.sessions import refuse_if_class_session_archived, require_speaking_entitlement
from services.whisper import stt_budget as _stt_budget_ctx, transcribe_from_bytes
from services import claude_grader
from services import credits
from services import azure_pronunciation
from services import ai_usage_logger
from services import kp_evidence
from services import feature_flags
from services import runtime_flags
from services import vocab_speaking_recommendations
from services.pronunciation_sampling import (
    PronSample, _part2_segment, extract_audio_segment, sample_window,
)
from services.io_threads import run_cpu_heavy
from services import speaking_progress
from services.transcript_reliability import classify_reliability
from services.audio_validation import AudioTooShortError, validate_audio_duration
from services.grading_telemetry import log_fallback_events
from services.grading_providers.errors import FallbackEvent
from services.length_warning import (
    LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS,
    get_length_warning_context,
)
from services.off_topic_judge import OffTopicVerdict, get_judge
from services.rate_limit import enforce_grading_rate_limit, record_grading_attempt
from services.session_gate import device_label_from
from services.grammar_check import (
    GrammarCheckResult,
    get_grammar_check_service,
)
from services.active_player_lifecycle import (
    ACTIVE_PLAYER_EXPIRED_DETAIL,
    is_active_player_expired_error,
    require_resume_active,
)
from dataclasses import asdict

logger = logging.getLogger(__name__)

router = APIRouter(tags=["grading"])


# Sprint 6.0 archived `needs_review` (error phrases) from persistence
# because surfacing them in the main vocab bank encouraged learners to
# memorise the wrong form. Sprint 10.1.5 reverses that archival — the
# items ARE useful as a "learning from mistakes" surface, just not
# in the same bucket as the items the learner used correctly. So:
#   - Re-enable persistence of needs_review here (this constant).
#   - The list endpoint in routers/vocabulary_bank.py default-excludes
#     needs_review so the main bank stays "ổn items only".
#   - A dedicated GET /api/vocabulary/needs-review endpoint surfaces
#     the items on a separate "Needs Review" tab in vocabulary.html.
_PERSISTED_SOURCE_TYPES: frozenset[str] = frozenset({
    "used_well",
    "upgrade_suggested",
    "needs_review",
})

_AUDIO_BUCKET  = "audio-responses"
_MAX_BYTES     = 50 * 1024 * 1024   # 50 MB hard limit before upload


def _backend_release_sha() -> str | None:
    """Return the exact Railway source SHA when the runtime exposes one.

    The value is safe release provenance (not a credential) and is attached to
    the persisted-response receipt so real-device evidence is bound to the
    backend that actually accepted the recording. Local/dev runtimes without a
    canonical 40-character SHA return ``None`` instead of an ambiguous marker.
    """
    value = os.environ.get("RAILWAY_GIT_COMMIT_SHA", "").strip().lower()
    if len(value) == 40 and all(char in "0123456789abcdef" for char in value):
        return value
    return None


def _mark_session_error(
    session_id: str,
    error_code: str,
    failed_step: str,
    error_message: str,
) -> None:
    """Best-effort: record error state on the session row for admin monitoring."""
    try:
        supabase_admin.table("sessions").update({
            "error_code":    error_code,
            "error_message": error_message[:500],
            "failed_step":   failed_step,
            "last_error_at": datetime.now(timezone.utc).isoformat(),
        }).eq("id", session_id).execute()
    except Exception as ex:
        logger.warning("[grading] _mark_session_error failed (non-fatal): %s", ex)


def _round_band(v: float) -> float:
    """Round to nearest 0.5, ties going UP (IELTS rule).

    Delegates to the canonical ``ielts_round`` so response-level bands match
    ``_compute_session_bands`` / ``PATCH /complete``. Plain ``round()`` here was
    banker's rounding (6.25 → 6.0), disagreeing with the IELTS convention and
    the session average the student sees.
    """
    return ielts_round(v)


def _apply_heuristic_caps(grading: dict, word_count: int, part: int) -> dict:
    """
    Post-Claude heuristic adjustments.
    Caps FC (and sometimes LR/GRA) for short responses, then recomputes overall_band.
    Claude has strict calibration rules in the prompt, but this acts as a safety net.
    """
    grading = dict(grading)  # don't mutate the original

    # Per-part caps: (very_short_cap, short_cap). The word-count thresholds that
    # select which cap applies live in very_short_limits / short_limits below.
    thresholds = {
        1: (3, 5),   # Part 1: <15w→cap FC 3, 15-39w→cap FC 5
        2: (3, 5),   # Part 2: <40w→cap FC 3, 40-99w→cap FC 5
        3: (4, 5),   # Part 3: <20w→cap FC 4, 20-49w→cap FC 5
    }
    very_short_limits = {1: 15, 2: 40, 3: 20}
    short_limits      = {1: 40, 2: 100, 3: 50}

    very_short_cap, short_cap = thresholds.get(part, (3, 5))
    very_short_threshold = very_short_limits.get(part, 15)
    short_threshold      = short_limits.get(part, 40)

    fc = grading.get("band_fc")
    if fc is not None:
        if word_count < very_short_threshold and fc > very_short_cap:
            logger.info(
                "[grading] heuristic cap: word_count=%d < %d → band_fc %s→%s",
                word_count, very_short_threshold, fc, very_short_cap,
            )
            grading["band_fc"] = float(very_short_cap)
            # Also cap LR and GRA for very short responses — insufficient sample
            for k in ("band_lr", "band_gra"):
                if grading.get(k) is not None and grading[k] > 5:
                    grading[k] = 5.0
        elif word_count < short_threshold and fc > short_cap:
            logger.info(
                "[grading] heuristic cap: word_count=%d < %d → band_fc %s→%s",
                word_count, short_threshold, fc, short_cap,
            )
            grading["band_fc"] = float(short_cap)

    # Recompute overall_band from (possibly capped) criterion bands
    crit_vals = [
        float(grading[k])
        for k in ("band_fc", "band_lr", "band_gra", "band_p")
        if grading.get(k) is not None
    ]
    if crit_vals:
        grading["overall_band"] = _round_band(sum(crit_vals) / len(crit_vals))

    return grading


# ── Low-reliability caps (audit 2026-07-02, finding #8) ──────────────────────
# When the STT transcript is unreliable (noisy audio, cut off, too quiet), the
# prompt already ASKS the grader to lower LR/GRA — but that relies on the model
# obeying. This code-level safety net enforces it: on a low-reliability
# transcript we cannot confidently award Band 7+ for lexical resource or
# grammatical accuracy (the "errors" may be STT artifacts, and the sample may be
# unrepresentative), so we cap both and note the limitation. Mirrors the
# _apply_heuristic_caps "safety net over prompt calibration" pattern.
_RELIABILITY_LR_GRA_CAP = 6.0
_RELIABILITY_NOTE = (
    "⚠ Chất lượng ghi âm/nhận dạng hạn chế nên điểm từ vựng và ngữ pháp được "
    "đánh giá thận trọng — hãy ghi âm ở nơi yên tĩnh, nói to và rõ để được chấm "
    "chính xác hơn. "
)


def _apply_reliability_caps(grading: dict, reliability_label: str | None) -> bool:
    """Cap LR/GRA at Band 6 when transcript reliability is low. In-place.
    Returns True when a cap was applied. No-op for medium/high (the prompt's
    softer hedging handles those). Practice mode has no LR/GRA criterion bands,
    so this only affects test mode; the recompute is guarded on their presence.
    """
    if reliability_label != "low":
        return False
    capped = False
    for k, fb_key in (("band_lr", "lr_feedback"), ("band_gra", "gra_feedback")):
        if grading.get(k) is not None and float(grading[k]) > _RELIABILITY_LR_GRA_CAP:
            grading[k] = _RELIABILITY_LR_GRA_CAP
            capped = True
        fb = grading.get(fb_key)
        if isinstance(fb, str) and fb and not fb.lstrip().startswith("⚠"):
            grading[fb_key] = _RELIABILITY_NOTE + fb
    if capped:
        crit_vals = [
            float(grading[k])
            for k in ("band_fc", "band_lr", "band_gra", "band_p")
            if grading.get(k) is not None
        ]
        if crit_vals:
            grading["overall_band"] = _round_band(sum(crit_vals) / len(crit_vals))
        logger.info(
            "[grading] low-reliability cap applied — LR=%s GRA=%s overall=%s",
            grading.get("band_lr"), grading.get("band_gra"), grading.get("overall_band"),
        )
    return capped


# ── Pronunciation (Azure) — server-side authoritative P (audit 2026-07-02) ────
# The grader (Claude/Gemini) works from a TEXT transcript and cannot hear audio,
# so its band_p was previously a fabricated text-inference — a truthfulness
# violation. Pronunciation is now measured server-side from the real audio by
# Azure Speech, in parallel with grading, and is the SOLE source of the P band
# shown to users. When Azure is unavailable the P band is null and the feedback
# says so honestly ("chưa đánh giá") — never a fabricated number.

_PRON_TIMEOUT_SECONDS = 45.0   # Azure runs in parallel with the grader; short
                               # answers return in a few seconds, so a hung call
                               # is bounded rather than blocking the whole grade.
_PRON_UNAVAILABLE_FEEDBACK = (
    "Chưa đánh giá được phát âm cho câu trả lời này (dịch vụ phân tích âm thanh "
    "tạm thời không khả dụng). Điểm phát âm sẽ được cập nhật khi hệ thống phân "
    "tích lại được bản ghi âm của bạn."
)
# COURSEACCESS-0055 FR-036 (G04-T13): an answer the session did not send to
# Azure is not "unavailable" — its session's P band comes from another answer.
# Same idea as the practice screen's not_sampled note (#3456) and true even when
# no answer of the session is long enough to be sampled (then "một câu trả lời
# khác" would be false). Stored feedback of earlier answers keeps its old text.
# The text lives in services/pronunciation_sampling.py so the PDF export can
# show it too (SPK-PDF-NOT-SAMPLED-NOTE-1); this name stays for callers/tests.
from services.pronunciation_sampling import PRON_NOT_SAMPLED_FEEDBACK as _PRON_NOT_SAMPLED_FEEDBACK  # noqa: E402
_PRON_SAMPLE_FLAG = "pron_sample_window"


async def _assess_pronunciation_safe(
    audio_bytes: bytes,
    content_type: str | None,
    *,
    part: int,
    duration_sec: float,
    user_id: str | None = None,
    session_id: str | None = None,
    resource_type: str | None = None,
    resource_id: str | None = None,
) -> dict | None:
    """Run Azure pronunciation assessment with a hard timeout, never raising.

    Returns the normalized Azure dict on success, or ``None`` on any failure
    (missing config, API error, timeout, empty audio). Mirrors the judge /
    grammar "best-effort signal, never block grading" contract.

    F1 (audit 2026-07-02): Azure now runs INLINE with grading, so a full 2-min
    Part 2 monologue would slow the whole grade and risk the timeout. For Part 2
    we bound Azure to a representative window (same logic as /pronunciation/full)
    so it stays fast; Parts 1/3 (short answers) send the full clip. Segment
    extraction is ffmpeg (blocking) → run in a worker thread; on any failure we
    fall back to the full audio rather than dropping pronunciation.
    """
    if not audio_bytes:
        return None

    send_bytes = audio_bytes
    send_ct = content_type or "audio/webm; codecs=opus"
    assessment_duration = duration_sec
    if part == 2 and duration_sec and duration_sec >= 25:
        try:
            start_s, end_s, _ = _part2_segment(duration_sec)
            seg = await run_cpu_heavy(extract_audio_segment, audio_bytes, start_s, end_s)
            # extract_audio_segment returns the SAME object on ffmpeg failure (no
            # raise). Only relabel as WAV when it actually converted (identity
            # check) — otherwise the original WebM/MP3 bytes would be mislabeled
            # audio/wav and Azure's own fallback would misparse them.
            if seg == b"":
                logger.warning("[grading] Part 2 trimmed segment empty — skipping pronunciation assessment")
                return None
            if seg is not None and seg is not audio_bytes:
                send_bytes, send_ct = seg, "audio/wav"
                assessment_duration = max(0.0, end_s - start_s)
        except Exception as seg_exc:  # noqa: BLE001 — fall back to full audio
            logger.info("[grading] Part 2 segment extract failed, sending full clip: %s", seg_exc)

    return await _azure_assess_bounded(
        send_bytes, send_ct, assessment_duration,
        user_id=user_id, session_id=session_id,
        resource_type=resource_type, resource_id=resource_id,
    )


async def _azure_assess_bounded(
    send_bytes: bytes,
    send_ct: str,
    assessment_duration: float,
    *,
    user_id: str | None,
    session_id: str | None,
    resource_type: str | None,
    resource_id: str | None,
) -> dict | None:
    """One Azure call under _PRON_TIMEOUT_SECONDS; None on any failure.
    ``audio_seconds`` is the length actually sent, so the usage log prices the
    sample, not the whole recording."""
    try:
        usage_kwargs = {}
        if user_id is not None or session_id is not None or resource_id is not None:
            usage_kwargs = {
                "usage_user_id": user_id,
                "usage_session_id": session_id,
                "usage_resource_type": resource_type,
                "usage_resource_id": resource_id,
                "audio_seconds": assessment_duration,
            }
        # 1142 / D-1477 (#4080): run the shared early-exit checks (kill switch,
        # fixture mode, Azure credentials) BEFORE acquiring a CPU-heavy slot or
        # running ffmpeg.
        fixture_result, _key, _region = azure_pronunciation._preflight_assessment()
        if fixture_result is not None:
            return fixture_result
        # Acquire the CPU-heavy slot and convert to WAV BEFORE starting the
        # 45 s Azure timeout, so queueing for ffmpeg never drops pronunciation
        # scores and the CPU slot is not held during network I/O.
        # A WAV is converted too: a learner's own WAV can be 44.1 kHz stereo, and
        # Azure must get 16 kHz mono.
        wav_bytes = await run_cpu_heavy(azure_pronunciation._convert_to_wav, send_bytes)
        if wav_bytes:
            send_bytes, send_ct = wav_bytes, "audio/wav"
        skip_token = azure_pronunciation._skip_inline_wav.set(True)
        try:
            return await asyncio.wait_for(
                azure_pronunciation.assess_pronunciation(
                    audio_bytes=send_bytes,
                    content_type=send_ct,
                    locale="en-US",
                    reference_text="",
                    **usage_kwargs,
                ),
                timeout=_PRON_TIMEOUT_SECONDS,
            )
        finally:
            azure_pronunciation._skip_inline_wav.reset(skip_token)
    except Exception as exc:   # noqa: BLE001 — best-effort, log + skip
        logger.info("[grading] pronunciation assessment skipped (non-fatal): %s", exc)
        return None


async def _assess_pronunciation_sampled(
    audio_bytes: bytes,
    content_type: str | None,
    *,
    duration_sec: float,
    sample_seconds: int,
    user_id: str | None = None,
    session_id: str | None = None,
    resource_type: str | None = None,
    resource_id: str | None = None,
) -> tuple[dict | None, PronSample]:
    """`pron_sample_window` path (COURSEACCESS-0055 FR-035, plan 5.16 step 1).

    Every Part: a recording longer than ``sample_seconds + 5`` sends Azure one
    ``sample_seconds`` window from its middle; a shorter one, or a failed cut,
    sends the whole recording (``scope='full'``). Returns the Azure result
    (None on failure, like _assess_pronunciation_safe) and what was sent.
    The flag-off path stays _assess_pronunciation_safe, unchanged.
    """
    full = PronSample("full")
    if not audio_bytes:
        return None, full

    send_bytes = audio_bytes
    send_ct = content_type or "audio/webm; codecs=opus"
    assessment_duration = duration_sec
    sample = full
    start_s, end_s = sample_window(duration_sec, sample_seconds)
    if start_s is not None and end_s is not None:
        try:
            seg = await run_cpu_heavy(extract_audio_segment, audio_bytes, start_s, end_s)
            # Same identity rule as _assess_pronunciation_safe: the same object
            # back means ffmpeg failed, so keep the original bytes and label.
            if seg == b"":
                logger.warning("[grading] sampled segment empty — skipping pronunciation assessment")
                return None, sample
            if seg is not None and seg is not audio_bytes:
                send_bytes, send_ct = seg, "audio/wav"
                assessment_duration = end_s - start_s
                sample = PronSample("segment", start_s, end_s)
        except Exception as seg_exc:  # noqa: BLE001 — fall back to full audio
            logger.info("[grading] sample extract failed, sending full clip: %s", seg_exc)

    result = await _azure_assess_bounded(
        send_bytes, send_ct, assessment_duration,
        user_id=user_id, session_id=session_id,
        resource_type=resource_type, resource_id=resource_id,
    )
    return result, sample


def _pron_one_per_session_parts() -> frozenset[int]:
    """PRON_ONE_PER_SESSION_PARTS ("1", "1,3", "") as a set of Part numbers;
    unparseable entries are ignored."""
    raw = str(getattr(settings, "PRON_ONE_PER_SESSION_PARTS", "") or "")
    parts: set[int] = set()
    for item in raw.split(","):
        item = item.strip()
        if item.isdigit():
            parts.add(int(item))
    return frozenset(parts)


async def _should_sample_pronunciation(
    session_id: str,
    question_id: str,
    duration_sec: float,
    *,
    is_practice: bool = False,
) -> bool:
    """One Azure answer per session for the Parts in PRON_ONE_PER_SESSION_PARTS
    (plan 5.16 step 2). False when another answer of the session already holds
    a usable sample: ``pronunciation_status='completed'`` AND the answer was
    graded AND, in test mode, it carries ``final_band_p`` (Codex P2 on #2514:
    an Azure success whose text grade failed has its P band cleared, so it must
    not use up the session's sample); True when the completed one is this
    question (a re-record keeps its sample); False when this answer is shorter
    than PRON_ONE_PER_SESSION_MIN_SECONDS (a later, longer one is waited for);
    otherwise True. A read error returns True: one extra Azure call costs less
    than a session with no P band. Two answers submitted at the same moment
    may both be sampled (accepted, spec G04-T13: one extra call, no wrong
    score). An unknown duration (0, see the F2 gate) is not "too short"."""
    try:
        res = await aexecute(
            lambda db: db.table("responses")
            .select("question_id, grading_status, final_band_p")
            .eq("session_id", session_id)
            .eq("pronunciation_status", "completed")
        )
        rows = [
            r for r in (res.data or [])
            if r.get("grading_status") == "completed"
            and (is_practice or r.get("final_band_p") is not None)
        ]
    except Exception as exc:  # noqa: BLE001 — fail toward assessing
        logger.warning("[grading] pronunciation sample lookup failed, assessing: %s", exc)
        return True
    sampled = {str(r.get("question_id")) for r in rows if r.get("question_id") is not None}
    if str(question_id) in sampled:
        return True
    if sampled:
        return False
    min_seconds = int(getattr(settings, "PRON_ONE_PER_SESSION_MIN_SECONDS", 12) or 0)
    if duration_sec and duration_sec > 0 and duration_sec < min_seconds:
        return False
    return True


@lru_cache(maxsize=1)
def _load_pron_calibration() -> tuple | None:
    """The isotonic Azure→P table from PRON_CALIBRATION_PATH, or None (→ linear).
    Cached; a bad/missing file logs and falls back to linear rather than 500ing."""
    path = getattr(settings, "PRON_CALIBRATION_PATH", "") or ""
    if not path:
        return None
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
        return tuple((float(x), float(y)) for x, y in raw)
    except Exception as exc:  # noqa: BLE001 — never block grading on a bad table
        logger.warning("[grading] pron calibration load failed (%s) — using linear map", exc)
        return None


def _pron_band_from_scores(
    pron_score: float | None,
    fluency_score: float | None,
) -> float | None:
    """Map Azure 0–100 pronunciation (blended with fluency) to an IELTS 1–9
    WHOLE-integer criterion band. Returns None when there is no usable score.

    audit #2: delegates to services.pron_calibration. With no calibration table
    configured this is byte-for-byte the historical linear `1 + score/100·8`
    (half-up to a whole band); a fitted isotonic table swaps in the empirical
    mapping with no change here."""
    table = _load_pron_calibration()
    return pron_band(pron_score, fluency_score, table=list(table) if table else None)


def _merge_pronunciation_into_grading(
    grading: dict,
    pron_result: dict | None,
    is_practice: bool,
    sample: PronSample | None = None,
) -> dict | None:
    """Make Azure the authoritative source of the P band, in-place.

    Test mode: overwrite ``band_p`` + ``p_feedback`` with audio-measured values
    (or null + honest "chưa đánh giá" when Azure is unavailable), then recompute
    ``overall_band`` from the criteria that actually have a value.

    Practice mode: there is no P criterion in the coaching payload, so band_p is
    left absent; the pronunciation card is surfaced via the signals block only.

    Returns the pronunciation-detail dict to persist/surface (or None).

    ``sample`` is passed only while `pron_sample_window` is on (FR-036): the
    detail then carries ``sample`` {scope, start_s, end_s}, and a
    ``not_sampled`` answer gets its own honest text instead of "unavailable".
    """
    if sample is not None and sample.scope == "not_sampled":
        if not is_practice:
            grading["band_p"] = None
            grading["p_feedback"] = _PRON_NOT_SAMPLED_FEEDBACK
            grading["pronunciation_source"] = "not_sampled"
            crit_vals = [
                float(grading[k])
                for k in ("band_fc", "band_lr", "band_gra")
                if grading.get(k) is not None
            ]
            if crit_vals:
                grading["overall_band"] = _round_band(sum(crit_vals) / len(crit_vals))
        return {"status": "not_sampled", "provider": "azure", "sample": sample.as_dict()}

    pron_score = (pron_result or {}).get("pronunciation_score")
    fluency    = (pron_result or {}).get("fluency_score")
    band_p = _pron_band_from_scores(pron_score, fluency)

    if not is_practice:
        if band_p is not None:
            grading["band_p"] = band_p
            summary = (pron_result or {}).get("short_summary") or []
            grading["p_feedback"] = " ".join(summary) if summary else grading.get("p_feedback", "")
            grading["pronunciation_source"] = "azure"
        else:
            # No audio-measured score → do NOT show a fabricated band. Null it
            # out and say so honestly (the project's top quality bar).
            grading["band_p"] = None
            grading["p_feedback"] = _PRON_UNAVAILABLE_FEEDBACK
            grading["pronunciation_source"] = "unavailable"

        crit_vals = [
            float(grading[k])
            for k in ("band_fc", "band_lr", "band_gra", "band_p")
            if grading.get(k) is not None
        ]
        if crit_vals:
            grading["overall_band"] = _round_band(sum(crit_vals) / len(crit_vals))

    if pron_result is None:
        return None
    return {
        "status":               "completed",
        "pronunciation_score":  pron_result.get("pronunciation_score"),
        "fluency_score":        pron_result.get("fluency_score"),
        "accuracy_score":       pron_result.get("accuracy_score"),
        "completeness_score":   pron_result.get("completeness_score"),
        "prosody_score":        pron_result.get("prosody_score"),
        "short_summary":        pron_result.get("short_summary", []),
        "weak_phonemes":        pron_result.get("weak_phonemes", []),
        "words":                pron_result.get("words", []),
        "provider":             "azure",
        "locale":               "en-US",
        **({"sample": sample.as_dict()} if sample is not None else {}),
    }


# ── Off-topic penalty (audit 2026-07-02, finding #3) ─────────────────────────
# The off-topic judge runs in parallel with the grader and, until now, only
# produced a warning banner — it did NOT affect the band, so a fluent but
# clearly off-topic answer still scored high. The judge is deliberately
# GENEROUS (off_topic_judge L10: only fires when the response is CLEARLY
# unrelated), so when it fires we trust it enough to apply a moderate penalty:
#   - test mode: cap FC (topic development is part of Fluency & Coherence) and
#     recompute the criterion mean;
#   - both modes: apply a ceiling on overall_band (a non-responsive answer can't
#     be a strong overall performance), applied LAST so nothing recomputes over it.
_OFF_TOPIC_FC_CAP      = 4.0
_OFF_TOPIC_OVERALL_CAP = 5.0
_OFF_TOPIC_NOTE = (
    "⚠ Câu trả lời chưa bám sát đề bài — điểm bị giới hạn vì phần lớn nội dung "
    "không trả lời đúng câu hỏi. Hãy đọc kỹ đề và trả lời trực tiếp vào trọng tâm. "
)


def _apply_off_topic_penalty(grading: dict, verdict, is_practice: bool) -> bool:
    """Cap the band when the off-topic judge is confident the answer is off-topic.

    Mutates ``grading`` in place. Returns True when a penalty was applied.
    Must run AFTER the pronunciation merge so the overall ceiling isn't
    recomputed away.
    """
    if verdict is None or getattr(verdict, "is_on_topic", True):
        return False

    if not is_practice and grading.get("band_fc") is not None:
        if float(grading["band_fc"]) > _OFF_TOPIC_FC_CAP:
            grading["band_fc"] = _OFF_TOPIC_FC_CAP
        fc_fb = grading.get("fc_feedback") or ""
        if not fc_fb.lstrip().startswith("⚠"):
            grading["fc_feedback"] = _OFF_TOPIC_NOTE + fc_fb
        crit_vals = [
            float(grading[k])
            for k in ("band_fc", "band_lr", "band_gra", "band_p")
            if grading.get(k) is not None
        ]
        if crit_vals:
            grading["overall_band"] = _round_band(sum(crit_vals) / len(crit_vals))

    if grading.get("overall_band") is not None and float(grading["overall_band"]) > _OFF_TOPIC_OVERALL_CAP:
        grading["overall_band"] = _OFF_TOPIC_OVERALL_CAP

    grading["off_topic_penalty_applied"] = True
    logger.info(
        "[grading] off-topic penalty applied — band_fc=%s overall=%s",
        grading.get("band_fc"), grading.get("overall_band"),
    )
    return True


_grading_quota_locks: dict[str, list] = {}
_grading_quota_locks_guard = threading.Lock()


@contextmanager
def _grading_quota_lock(user_id: str):
    """Per-user ref-counted threading lock, auto-cleaned when no waiter remains."""
    with _grading_quota_locks_guard:
        entry = _grading_quota_locks.setdefault(user_id, [threading.Lock(), 0])
        entry[1] += 1
    try:
        with entry[0]:
            yield
    finally:
        with _grading_quota_locks_guard:
            entry[1] -= 1
            if not entry[1]:
                del _grading_quota_locks[user_id]


async def _to_thread_until_done(fn):
    """``asyncio.to_thread`` for a write whose result decides what happens next.
    A thread cannot be interrupted, so a cancelled request waits for the write
    to end before its own clean-up runs."""
    work = asyncio.ensure_future(asyncio.to_thread(fn))
    try:
        return await asyncio.shield(work)
    except asyncio.CancelledError:
        while not work.done():
            with suppress(asyncio.CancelledError):
                await asyncio.wait({work})
        if not work.cancelled():
            work.exception()   # retrieve it: no "exception never retrieved"
        raise


def _check_and_count_grading(user_id: str) -> None:
    """Trần chấm trong ngày rồi ghi lượt này, tuần tự theo user trong một luồng."""
    with _grading_quota_lock(str(user_id)):
        enforce_grading_rate_limit(user_id, settings.MAX_GRADINGS_PER_USER_PER_DAY)
        record_grading_attempt(user_id)


# ── POST /sessions/{session_id}/responses ─────────────────────────────────────

@router.post("/sessions/{session_id}/responses")
@observe_operation("speaking", "grade", correlate_audio=True)
async def grade_response_endpoint(
    session_id:  str,
    question_id: str       = Form(..., description="UUID of the question being answered"),
    audio_file:  UploadFile = File(..., description="Audio recording (MP3 / WAV / WebM / OGG / MP4/M4A)"),
    authorization: str | None = Header(default=None),
    background_tasks: BackgroundTasks = BackgroundTasks(),
    submission_id: str | None = Form(default=None),
    expected_revision: str | None = Form(default=None),
    user_agent: str | None = Header(default=None, include_in_schema=False),
):
    """
    Nhận file ghi âm, chạy pipeline Whisper → Claude, trả kết quả chấm điểm đầy đủ.
    Thời gian xử lý ước tính: 15–30 giây.
    """
    step = "auth"
    # COURSEACCESS-0055 plan 5.6 (G04-T07): the credit hold of this request,
    # settled as ``failed`` in `finally` unless it was settled ``graded``
    # after the save (fn_credit_settle_attempt, migration 503).
    credit_hold: credits.CreditHold | None = None
    settlement_task: asyncio.Task | None = None
    credit_release_reason = "request_failed"
    grade_saved = False   # True once a grade is stored: from then on the attempt settles ``graded``
    owned_slot = None
    slot_outcome: InFlightOutcome | None = None
    try:
        # ── STEP 1: Auth + session + question ownership ───────────────────────
        auth_user = await get_supabase_user(authorization)
        user_id   = auth_user["id"]
        logger.info("[grading] session=%s question=%s user=%s — bắt đầu", session_id, question_id, user_id)

        step = "load_session"
        try:
            s_res = await aexecute(
                lambda db: db.table("sessions")
                .select(
                    "id, user_id, part, topic, status, mode, sitting_id, "
                    "started_at, resume_expires_at, full_test_attempt_id, renderer_affinity, "
                    "class_assignment_item_id"
                )
                .eq("id", session_id)
                .eq("user_id", user_id)
                .limit(1)
            )
        except Exception as e:
            logger.error("[grading] session lookup failed session=%s: %s", session_id, e, exc_info=True)
            raise HTTPException(500, "Lỗi khi tải session. Vui lòng thử lại.") from None

        if not s_res.data:
            raise HTTPException(404, "Session không tồn tại hoặc không có quyền truy cập")

        session = s_res.data[0]
        require_resume_active(session)
        step = "entitlement"
        await asyncio.to_thread(lambda: require_speaking_entitlement(user_id, session))
        part: int = session["part"]
        session_mode: str = session.get("mode", "practice") or "practice"
        step = "load_question"
        try:
            q_res = await aexecute(
                lambda db: db.table("questions")
                .select("id, question_text, question_type")
                .eq("id", question_id)
                .eq("session_id", session_id)
                .limit(1)
            )
        except Exception as e:
            logger.error("[grading] question lookup failed session=%s question=%s: %s", session_id, question_id, e, exc_info=True)
            raise HTTPException(500, "Lỗi khi tải câu hỏi. Vui lòng thử lại.") from None

        if not q_res.data:
            raise HTTPException(404, "Câu hỏi không tồn tại trong session này")

        question_row = q_res.data[0]
        question_text: str = question_row["question_text"]
        is_followup: bool = question_row.get("question_type") == "followup"

        # Plan 5.6 step 1. Loaded AFTER question so SPK-FOLLOWUP-1 (D-085 /
        # D-475) never deducts a credit or opens a cluster hold for follow-up
        # answers. MAX_GRADINGS_PER_USER_PER_DAY still counts them intentionally.
        step = "credit_plan"
        if is_followup:
            credit_plan = credits.ChargePlan(metered=False, reason="speaking_followup")
        else:
            credit_plan = await credits.acharge_plan(user_id, "speaking_grading", session=session)
        bind_owned_attempt(session)

        retry_safe = isinstance(submission_id, str) and bool(submission_id)
        if not retry_safe:
            # CLASSARCHIVE-0030 FR-004: no answer for an archived class's item.
            # A retry-safe upload checks after its replay lookup below, so a
            # lost acknowledgement of an earlier answer still replays.
            step = "class_archive"
            await refuse_if_class_session_archived(session)
            await asyncio.to_thread(_check_and_count_grading, user_id)

        # ── STEP 2: File size guard ───────────────────────────────────────────
        step = "read_file"
        from services.storage_limits import (
            aread_upload_capped, check_upload, normalise_audio_content_type, raise_storage_error,
            upload_error,
        )
        audio_bytes = await aread_upload_capped(
            audio_file, _MAX_BYTES,
            lambda size: upload_error(_AUDIO_BUCKET, 413, size=size, max_bytes=_MAX_BYTES),
        )
        file_size   = len(audio_bytes)

        logger.info("[grading] file size: %.2f MB", file_size / (1024 * 1024))

        if file_size == 0:
            # The mic can report itself open and still deliver nothing. Same code
            # as an unheard answer: the page then asks for a new take instead of
            # offering to send this empty one again. The label is for support.
            logger.warning(
                "[grading] empty recording session=%s question=%s part=%s type=%r browser=%s",
                session_id, question_id, part, (audio_file.content_type or "")[:80],
                device_label_from(user_agent) or "unknown",
            )
            raise HTTPException(422, {
                "code": "no_answer",
                "message": "File âm thanh trống. Hãy kiểm tra microphone và ghi âm lại.",
            })
        storage_content_type = normalise_audio_content_type(
            audio_file.content_type, _guess_ext(audio_file.filename, audio_file.content_type),
        )
        check_upload(_AUDIO_BUCKET, file_size, storage_content_type)

        # A stable recording UUID + audio hash makes lost acknowledgements replayable.
        # The read revision prevents a late, older take from replacing a newer one.
        # Mục 973 (Bản 1.1/1.2): validate submission_id & expected_revision BEFORE
        # claiming the in-flight slot, and claim the slot BEFORE reading `responses`
        # so there is zero gap between "just saved" and "just checked".
        if retry_safe:
            try:
                submission_id = str(uuid.UUID(submission_id)).lower()
            except ValueError:
                raise HTTPException(422, "Invalid submission_id")
            if not isinstance(expected_revision, str) or not expected_revision:
                raise HTTPException(422, "Missing expected_revision")
            ext = _guess_ext(audio_file.filename, audio_file.content_type)
            storage_path = f"{user_id}/{session_id}/{question_id}.{submission_id}.{hashlib.sha256(audio_bytes).hexdigest()}{ext}"
            owned_slot, joined_outcome, audio_bytes = await acquire_submission_slot(
                (user_id, session_id, question_id, submission_id),
                storage_path,
                audio_bytes,
            )
            if joined_outcome is not None and joined_outcome.kind == "http_error":
                raise_fresh_http_error(joined_outcome)
        baseline = await asyncio.to_thread(lambda: load_response(supabase_admin, session_id, question_id))
        if retry_safe:
            check_submission(baseline, submission_id, storage_path, expected_revision)
            if joined_outcome is not None:
                # The owner succeeded but left no receipt (e.g. superseded): 409, NEVER grade.
                raise HTTPException(
                    409,
                    {
                        "code": "submission_superseded",
                        "message": "Bản ghi đã thay đổi. Hãy gửi lại bản ghi đang giữ.",
                    },
                )
            file_size = len(audio_bytes)
            step = "class_archive"
            await refuse_if_class_session_archived(session)
        else:
            submission_id = str(uuid.uuid4())
            expected_revision = submission_revision(baseline)
            ext = _guess_ext(audio_file.filename, audio_file.content_type)
            storage_path = f"{user_id}/{session_id}/{question_id}.{submission_id}.{hashlib.sha256(audio_bytes).hexdigest()}{ext}"

        request_deadline = time.monotonic() + REQUEST_BUDGET_SECONDS

        # ── Daily grading rate-limit (B5 / Mục 5) ─────────────────────────────
        # The pipeline below runs Whisper + Claude on every call; cap per-user/day
        # so one account can't spam the expensive path (re-recording one question
        # 100×). Fail-open (services.rate_limit). Record AFTER the cap check so
        # this request counts toward the next one's limit.
        step = "rate_limit"
        if retry_safe:
            await asyncio.to_thread(_check_and_count_grading, user_id)

        # ── Plan 5.6 step 2: hold credits AFTER the replay branch and the rate
        # limit, BEFORE any paid call (FR-017: a refused or failed hold never
        # reaches Whisper or the grader). The request key is the submission id:
        # a replay returned above never reaches this point.
        step = "credit_reserve"
        if credit_plan.metered:
            # A ``covered`` answer pays nothing here: its cluster's hold is
            # open or committed, and with this answer registered on it the
            # hold cannot be released until this attempt has settled.
            credit_hold = await _reserve_speaking_credit(
                user_id, credit_plan, session_id, question_id, part, submission_id)

        # ── STEP 3: Whisper STT (directly from in-memory bytes) ──────────────
        # Transcribe BEFORE uploading to storage so we never hit CDN caching:
        # if the same path is upserted and Whisper downloaded via the public URL,
        # the CDN could serve the old file for up to an hour.
        step = "whisper"
        ext      = _guess_ext(audio_file.filename, audio_file.content_type)
        filename = f"audio{ext}"
        await note_owned_speaking_audio(session_id=session_id, question_id=question_id,
                                       audio_bytes=audio_bytes, extension=ext, content_type=audio_file.content_type)
        logger.info("[grading] gọi Whisper STT (from bytes, %d B)...", file_size)

        try:
            # BL-09: wall time of the whole STT call (provider retries included).
            stt_started = time.monotonic()
            stt_budget = min(STT_TOTAL_TIMEOUT_SECONDS, max(0.0, request_deadline - time.monotonic()))
            with _stt_budget_ctx(
                attempt_timeout_seconds=STT_ATTEMPT_TIMEOUT_SECONDS,
                total_timeout_seconds=stt_budget,
                max_attempts=STT_MAX_ATTEMPTS,
            ):
                stt = await transcribe_from_bytes(audio_bytes, filename=filename)
            stt_latency_ms = int((time.monotonic() - stt_started) * 1000)
        except HTTPException:
            raise
        except Exception as e:
            logger.error("[grading] Whisper thất bại: %s", e)
            failed_attempts = getattr(e, "stt_attempts", None)
            if failed_attempts:
                from services.whisper import record_stt_usage_attempts
                # Schedules ledger tasks on the running loop: never call it in a thread.
                record_stt_usage_attempts(
                    ai_usage_logger,
                    attempts=failed_attempts,
                    user_id=user_id,
                    session_id=session_id,
                    operation="transcribe_response",
                    resource_type="question",
                    resource_id=question_id,
                )
            await asyncio.to_thread(lambda: _mark_session_error(session_id, "stt_failed", "whisper", str(e)))
            credit_release_reason = "stt_failed"
            # Mục 28 (B4): don't leak the provider name or the raw exception to the
            # user — the full error is already logged + recorded above.
            raise HTTPException(502, "Lỗi nhận dạng giọng nói. Vui lòng thử lại.")

        # Whisper is paid once it returns: record usage before the Storage step,
        # whose 413/415 refusal (FR-005) or 503 would otherwise skip it.
        transcript: str       = stt.get("transcript", "").strip()
        duration_sec: float   = stt.get("duration_seconds", 0.0)
        confidence: float     = stt.get("confidence", 0.0)
        transcript_model: str = stt.get("transcript_model") or ""
        if not transcript_model:
            logger.error("[stt] missing transcript_model in STT result session=%s", session_id)
        stt_segments: list    = stt.get("segments", [])
        # audit #8 — measured pause/rate from word timestamps (None unless the
        # SPEAKING_WORD_TIMESTAMPS_ENABLED flag produced a `words` list).
        fluency_sig = fluency_signals.compute(stt.get("words") or []) if stt.get("words") else None

        logger.info(
            "[grading] Whisper OK — %d ký tự, %.1fs, conf=%.2f, segments=%d",
            len(transcript), duration_sec, confidence, len(stt_segments),
        )

        # Log Whisper usage (best-effort; one row per attempt, failed primary = 0s/0$)
        from services.whisper import record_stt_usage_attempts
        record_stt_usage_attempts(
            ai_usage_logger,
            attempts=stt.get("attempts") or [],
            user_id=user_id,
            session_id=session_id,
            operation="transcribe_response",
            resource_type="question",
            resource_id=question_id,
            fallback_model=transcript_model,
            fallback_audio_seconds=duration_sec,
            fallback_latency_ms=stt_latency_ms,
        )

        # Reject known short takes before archival; paid STT usage stays logged.
        step = "duration_check"
        # F2 (audit 2026-07-02): only enforce the too-SHORT gate when duration is
        # KNOWN (> 0). A non-verbose STT model (WHISPER_STT_MODEL != whisper-1)
        # with ffprobe unavailable yields duration_sec == 0 — treating that as
        # "too short" would 422-reject every valid recording. Genuinely empty
        # audio is still caught below by the empty-transcript check.
        if duration_sec > 0:
            try:
                validate_audio_duration(duration_sec, part)
            except AudioTooShortError as too_short:
                logger.info(
                    "[grading] audio rejected — too short: part=%d duration=%.2fs min=%ds",
                    too_short.part, too_short.duration_seconds, too_short.min_seconds,
                )
                raise HTTPException(status_code=422, detail=too_short.to_detail())
        else:
            logger.warning(
                "[grading] duration unknown (0s) — skipping too-short gate "
                "(non-verbose STT without ffprobe?); relying on empty-transcript check",
            )

        # ── STEP 4: Upload to Supabase Storage (archival — non-blocking) ─────
        step = "storage_upload"
        audio_uploaded = False

        try:
            # BE-1: the synchronous Storage upload (HTTP PUT of up to ~50MB of
            # audio) was the single largest event-loop blocker left on this hot
            # grading route. Offload it to a worker thread so concurrent grading
            # requests aren't serialized behind it. Object storage is its own
            # httpx client per .from_() call — NOT the shared PostgREST singleton
            # — so to_thread here carries no thread-safety risk (unlike the
            # PostgREST .execute() sites, which stay on the parked async facade).
            # Same call, same kwargs, same (ignored) return value.
            upload_timeout = min(
                STORAGE_UPLOAD_TIMEOUT_SECONDS,
                max(0.0, request_deadline - time.monotonic()),
            )
            await asyncio.wait_for(
                asyncio.to_thread(
                    supabase_admin.storage.from_(_AUDIO_BUCKET).upload,
                    path=storage_path,
                    file=audio_bytes,
                    file_options={
                        "content-type": storage_content_type,
                        "upsert": "true",
                    },
                ),
                timeout=upload_timeout,
            )
            audio_uploaded = True
            logger.info("[grading] storage upload OK → %s", storage_path)
        except asyncio.TimeoutError:
            logger.warning("[grading] storage upload TIMED OUT after %.1fs", STORAGE_UPLOAD_TIMEOUT_SECONDS)
            if retry_safe:
                raise HTTPException(503, {"code": "recording_storage_unavailable"})
        except Exception as e:
            raise_storage_error(_AUDIO_BUCKET, e)
            err_str = str(e)
            logger.warning("[grading] storage upload FAILED (non-fatal — transcript already done): %s", e)
            if "Bucket not found" in err_str:
                logger.error(
                    "[grading] Supabase Storage bucket '%s' not found. "
                    "Create it in the Supabase dashboard (Storage → New bucket) as a private bucket.",
                    _AUDIO_BUCKET,
                )

        if retry_safe and not audio_uploaded:
            # Never advertise replay safety without a durable recording identity.
            # The browser retains the audio and can retry when Storage recovers.
            raise HTTPException(503, {"code": "recording_storage_unavailable"})

        # ── Reliability classification ─────────────────────────────────────────
        reliability = classify_reliability(transcript, stt_segments, duration_sec)
        logger.info(
            "[grading] transcript reliability: %s (score=%.3f)",
            reliability["reliability_label"], reliability["reliability_score"],
        )

        # ── STEP 5: Duration guard (post-STT so we have the real value) ───────
        # Sprint 14.2 — Andy 2026-05-22 — added too-SHORT gate alongside the
        # existing too-long gate. Whisper duration is authoritative; the
        # frontend's MediaRecorder clock is unreliable on Chrome < 115.
        # AudioTooShortError carries a structured detail body so the UI can
        # render an actionable re-record prompt with the exact threshold.
        step = "duration_check"
        max_dur = settings.MAX_AUDIO_DURATION_SECONDS
        if duration_sec > max_dur:
            raise HTTPException(
                422,
                f"Audio quá dài ({duration_sec:.0f}s). Giới hạn là {max_dur}s."
            )

        if not transcript:
            raise HTTPException(
                422,
                {
                    "code": "no_answer",
                    "message": "Không nhận dạng được giọng nói. Hãy kiểm tra microphone và thử lại.",
                },
            )

        # P2 (audit 2026-07-02) — distinguish UNKNOWN duration (0, from a
        # non-verbose STT without ffprobe) from a real 0-second recording.
        # Downstream signals that key off duration (length warning, score
        # confidence, the grader's SPEAKING METRICS) must treat unknown as "no
        # signal" (None), NOT as a too-short answer — otherwise every valid
        # recording in that config is graded with false short-answer penalties.
        duration_known: bool = duration_sec > 0
        duration_signal: float | None = duration_sec if duration_known else None

        # ── Sprint 14.7 — length soft-warning context (L7, L8) ───────────────
        # Computed before grading so the context can be injected into
        # the grader prompt. The hard reject (Sprint 14.2) already ran
        # above; this only fires for durations above the floor but
        # below the soft cap (2× hard reject per L7).
        if duration_known:
            length_warning_fires, length_context = get_length_warning_context(
                part, duration_sec,
            )
        else:
            length_warning_fires, length_context = False, None

        # ── STEP 6: Claude grading + off-topic judge (parallel — L2) ─────────
        step = "claude_grade"
        logger.info("[grading] gọi Claude grader (part=%d)...", part)

        grading: dict | None = None
        grading_error: str | None = None
        off_topic_verdict: OffTopicVerdict | None = None

        word_count = len(transcript.split()) if transcript else 0

        # Sprint 14.3 — collect orchestrator telemetry for the
        # `grading_events` audit table. The list is populated by
        # claude_grader regardless of whether grading ultimately
        # succeeds or fails (L7).
        fallback_events: list[FallbackEvent] = []

        # Sprint 14.7 L2 — fire grader + judge concurrently so total
        # latency is max(grader, judge), not sum. The judge is
        # *non-blocking*: any failure (timeout, all-providers-fail,
        # parse error) returns None and grading proceeds normally
        # (L11). The judge's own telemetry is persisted via its own
        # log_fallback_events call inside OffTopicJudge.judge, so we
        # don't need to plumb its events through fallback_events.
        remaining_for_grade = max(0.0, request_deadline - time.monotonic())
        grading_task = asyncio.create_task(
            claude_grader.grade_response(
                question=question_text,
                transcript=transcript,
                part=part,
                mode=session_mode,
                user_id=user_id,
                session_id=session_id,
                reliability=reliability,
                duration_seconds=duration_signal,   # None when unknown (P2)
                word_count=word_count,
                fallback_events=fallback_events,
                length_context=length_context,
                fluency_signals=fluency_sig,        # audit #8 (None unless flag on)
                max_total_timeout_seconds=remaining_for_grade,
            )
        )
        judge_task = asyncio.create_task(
            get_judge().judge(
                question=question_text,
                transcript=transcript,
                part_num=part,
                user_id=user_id,
                session_id=session_id,
                question_id=question_id,
            )
        )
        # Sprint 14.8 L2 — third parallel task: grammar checker. The
        # service has its own 15s timeout + silent-skip contract, so
        # any failure mode here returns None and grading carries on.
        grammar_task = asyncio.create_task(
            get_grammar_check_service().check(
                transcript,
                question_id=question_id,
                session_id=session_id,
            )
        )
        # Audit 2026-07-02 — fourth parallel task: Azure pronunciation. This is
        # the SOLE, audio-measured source of the P band (the grader can't hear
        # audio). Runs on the in-memory bytes so it needs no storage round-trip;
        # _assess_pronunciation_safe bounds it at _PRON_TIMEOUT_SECONDS and never
        # raises, so a slow/absent Azure just yields None → honest "chưa đánh giá".
        #
        # COURSEACCESS-0055 FR-035 (G04-T13): with the runtime flag
        # `pron_sample_window` on, Azure hears one middle window of every
        # Part and, in PRON_ONE_PER_SESSION_PARTS, one answer per session. The
        # flag fails closed (lookup error → today's path). Off → unchanged.
        # Sync read in a worker thread: only /auth/me may hand runtime_flags
        # the async facade (PC-J05, test_async_db_scaffold).
        pron_sample_on = await asyncio.to_thread(
            runtime_flags.is_enabled, _PRON_SAMPLE_FLAG, False, on_error=False,
        )
        pron_sample: PronSample | None = None
        pron_task = None
        if not pron_sample_on:
            pron_task = asyncio.create_task(
                _assess_pronunciation_safe(
                    audio_bytes, audio_file.content_type, part=part, duration_sec=duration_sec,
                    user_id=user_id, session_id=session_id,
                    resource_type="question", resource_id=question_id,
                )
            )
        elif part in _pron_one_per_session_parts() and not await _should_sample_pronunciation(
            session_id, question_id, duration_sec, is_practice=(session_mode == "practice"),
        ):
            pron_sample = PronSample("not_sampled")   # no Azure call at all
        else:
            pron_task = asyncio.create_task(
                _assess_pronunciation_sampled(
                    audio_bytes, audio_file.content_type, duration_sec=duration_sec,
                    sample_seconds=int(settings.PRON_SAMPLE_SECONDS),
                    user_id=user_id, session_id=session_id,
                    resource_type="question", resource_id=question_id,
                )
            )

        try:
            grading = await grading_task
            logger.info("[grading] Claude OK — overall_band=%.1f (pre-cap)", grading["overall_band"])
            grading = _apply_heuristic_caps(grading, word_count, part)
            # Finding #8 — enforce the low-reliability ceiling in CODE, not just
            # via the prompt. A noisy/garbled STT transcript can't justify a
            # confident high LR/GRA, so cap them as a safety net.
            _apply_reliability_caps(grading, reliability.get("reliability_label"))
            logger.info("[grading] post-cap overall_band=%.1f", grading["overall_band"])
        except Exception as e:
            grading_error = str(e)
            logger.error("[grading] Claude grader thất bại (non-fatal): %s", e)

        # Judge runs to completion regardless of grader outcome — its
        # signal is independent. Wrap in try because asyncio.create_task
        # propagation semantics surface awaited exceptions even though
        # OffTopicJudge.judge is designed never to raise.
        try:
            off_topic_verdict = await asyncio.wait_for(
                judge_task, timeout=max(0.0, request_deadline - time.monotonic()),
            )
        except Exception as judge_exc:
            if not judge_task.done():
                judge_task.cancel()
            logger.warning(
                "[grading] off-topic judge unexpected error (silent skip): %s",
                judge_exc,
            )
            off_topic_verdict = None

        # Sprint 14.8 — third await, completing the parallel triple.
        # The grammar service is designed never to raise (silent skip
        # on every failure path), but wrap in try just like the judge
        # to keep grading robust to an asyncio cancellation edge case.
        grammar_result: GrammarCheckResult | None = None
        try:
            grammar_result = await asyncio.wait_for(
                grammar_task, timeout=max(0.0, request_deadline - time.monotonic()),
            )
        except Exception as grammar_exc:
            if not grammar_task.done():
                grammar_task.cancel()
            logger.warning(
                "[grading] grammar check unexpected error (silent skip): %s",
                grammar_exc,
            )
            grammar_result = None

        # Audit 2026-07-02 — await the Azure pronunciation task (never raises).
        pron_result: dict | None = None
        try:
            if pron_task is not None:
                pron_out = await asyncio.wait_for(
                    pron_task, timeout=max(0.0, request_deadline - time.monotonic()),
                )
                if pron_sample_on:
                    pron_result, pron_sample = pron_out
                else:
                    pron_result = pron_out
        except Exception as pron_exc:  # defensive — _assess_pronunciation_safe swallows
            if pron_task is not None and not pron_task.done():
                pron_task.cancel()
            logger.warning("[grading] pronunciation task unexpected error (silent skip): %s", pron_exc)
            pron_result = None
        if pron_sample_on and pron_sample is None:
            pron_sample = PronSample("full")   # the task itself failed: the whole clip was meant

        # Make Azure the authoritative P band (test mode) BEFORE the feedback blob
        # is serialized, so the persisted grade + the reload path agree. Returns
        # the pronunciation-detail dict to persist + surface (None if Azure absent).
        pron_detail: dict | None = None
        if grading:
            # F4 (audit 2026-07-02) — the test-mode payload accesses grading["band_p"]
            # / grading["p_feedback"] directly, and the merge is what sets them. Wrap
            # it so a merge failure can't KeyError the payload: on error, fall back
            # to the honest "chưa đánh giá" shape (test mode) exactly like an
            # unavailable Azure result.
            try:
                pron_detail = _merge_pronunciation_into_grading(
                    grading, pron_result, is_practice=(session_mode == "practice"),
                    sample=pron_sample,
                )
            except Exception as merge_exc:  # noqa: BLE001 — never block grading
                logger.warning("[grading] pronunciation merge failed (non-fatal): %s", merge_exc)
                pron_detail = None
                if session_mode != "practice":
                    grading["band_p"] = None
                    grading["p_feedback"] = _PRON_UNAVAILABLE_FEEDBACK
                    grading["pronunciation_source"] = "error"
                    crit_vals = [
                        float(grading[k])
                        for k in ("band_fc", "band_lr", "band_gra")
                        if grading.get(k) is not None
                    ]
                    if crit_vals:
                        grading["overall_band"] = _round_band(sum(crit_vals) / len(crit_vals))
            logger.info(
                "[grading] pronunciation merged — source=%s band_p=%s overall=%s",
                grading.get("pronunciation_source"),
                grading.get("band_p"),
                grading.get("overall_band"),
            )
            # Finding #3 — apply the off-topic penalty LAST (after the pron merge)
            # so the overall ceiling isn't recomputed away. Non-fatal on any error.
            try:
                _apply_off_topic_penalty(
                    grading, off_topic_verdict, is_practice=(session_mode == "practice"),
                )
            except Exception as ot_exc:  # noqa: BLE001 — never block grading
                logger.warning("[grading] off-topic penalty skipped (non-fatal): %s", ot_exc)

        # ── Score confidence (multi-signal) ───────────────────────────────────
        score_confidence = _compute_score_confidence(
            reliability, duration_signal, (pron_result or {}).get("pronunciation_score"),
        )
        logger.info("[grading] score_confidence: %s", score_confidence)

        # ── Signal block (Sprint 14.7 / 14.8) ─────────────────────────────────
        # off-topic + length + grammar signals. Built HERE (before the DB save)
        # as of Sprint 14.8.1 (Codex F1) so they can be persisted into
        # responses.feedback — previously this dict was built after the save and
        # the signals were returned to the caller only, so they vanished when
        # result.html re-read responses.feedback on reload. Surfaced in every
        # return branch (stub, practice, test) via `**signals`.
        signals: dict = {
            "off_topic_verdict": (
                {
                    "is_on_topic": off_topic_verdict.is_on_topic,
                    "reasoning":   off_topic_verdict.reasoning,
                }
                if off_topic_verdict is not None
                else None
            ),
            "length_warning":         length_warning_fires,
            "audio_duration_seconds": round(duration_sec, 2) if duration_known else None,
            "length_soft_threshold":  LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS.get(part),
            "model_used":             grading.get("model_used") if isinstance(grading, dict) else None,
            "prompt_version":         (
                grading.get("prompt_version")
                if isinstance(grading, dict) and grading.get("prompt_version")
                else getattr(claude_grader, "GRADING_PROMPT_VERSION", "speaking-v4")
            ),
            # Structured grammar errors from services.grammar_check (Sprint 14.8;
            # named `grammar_check` to avoid collision with Sprint 14.5's
            # qualitative `grammar_issues` coaching text — both coexist).
            "grammar_check": (
                {
                    "errors":          [asdict(e) for e in grammar_result.errors],
                    "total_count":     grammar_result.total_count,
                    "displayed_count": grammar_result.displayed_count,
                    "cached":          grammar_result.cached,
                }
                if grammar_result is not None
                else None
            ),
            # Audit 2026-07-02 — audio-measured pronunciation (Azure). Surfaced
            # here so the frontend renders the real pronunciation card from the
            # single grade call (no fragile second round-trip). `status` is
            # "unavailable" (with band_p null upstream) when Azure didn't run.
            "pronunciation": pron_detail if pron_detail is not None else {
                "status": (
                    "not_sampled"
                    if pron_sample is not None and pron_sample.scope == "not_sampled"
                    else "unavailable"
                ),
                "provider": "azure",
                **({"sample": pron_sample.as_dict()} if pron_sample is not None else {}),
            },
        }

        # Curated vocabulary routing is practice-only, runtime-gated and
        # fail-closed. The provider returns generic structured evidence; the
        # private signal catalog stays server-side and deterministically maps
        # an exact original/corrected pair to one published learning unit.
        vocab_recommendations_enabled = False
        if grading and session_mode == "practice":
            raw_vocab_evidence = grading.pop("vocabulary_evidence", [])
            grading["vocab_recommendations"] = []
            try:
                vocab_recommendations_enabled = (
                    await asyncio.to_thread(lambda: _curated_vocab_recommendations_enabled(user_id))
                )
                if vocab_recommendations_enabled:
                    signal_catalog = await asyncio.to_thread(lambda: vocab_speaking_recommendations.load_signal_catalog())
                    grading["vocab_recommendations"] = (
                        vocab_speaking_recommendations.match_structured_signals(
                            raw_vocab_evidence,
                            signal_catalog,
                            transcript,
                            reliability_label=reliability.get("reliability_label"),
                        )
                    )
                    vocab_speaking_recommendations.premint_recommendation_ids(
                        grading["vocab_recommendations"],
                        session_id=session_id,
                        question_id=question_id,
                    )
            except Exception as vocab_rec_exc:  # noqa: BLE001 — never block grading
                grading["vocab_recommendations"] = []
                logger.warning(
                    "[grading] curated vocab matching skipped (non-fatal): %s",
                    vocab_rec_exc,
                )

        # ── STEP 7: Upsert response row ───────────────────────────────────────
        # Only write columns that exist in the current responses schema:
        #   id, session_id, question_id, user_id, audio_url, transcript,
        #   feedback (TEXT/JSON), overall_band (FLOAT)
        # Full grading dict is serialised into the 'feedback' column.
        step = "db_save"
        response_id: str | None = None
        partial: bool = False     # True if only the core row saved (full metadata lost)

        db_row: dict = {
            "session_id":                  session_id,
            "question_id":                 question_id,
            # user_id intentionally omitted — not a column in the responses table
            "audio_url":                   None,
            # storage_path is the bucket-relative path; used by /audio-urls to generate signed URLs.
            # Playback URLs are issued only on authenticated reads, never persisted.
            "audio_storage_path":          storage_path if audio_uploaded else None,
            "transcript":                  transcript,
            "raw_transcript_text":         transcript,     # verbatim copy; reserved for future cleaning pass
            "transcript_model":            transcript_model,
            "transcript_reliability":      reliability["reliability_label"],
            "transcript_reliability_score": reliability["reliability_score"],
            "transcript_logprobs":         json.dumps(
                # Numbers only: the words live in `transcript`, which retention scrubs.
                [{k: v for k, v in seg.items() if k != "text"} for seg in stt_segments]
            ) if stt_segments else None,
            "assessment_confidence":       reliability["reliability_label"],
            "score_confidence":            score_confidence,
            "duration_seconds":            round(duration_sec, 2) if duration_sec else None,
            "stt_status":                  "completed",
            "grading_status":              "completed" if grading else "failed",
        }

        # Audit 2026-07-02 — persist audio-measured pronunciation columns so the
        # result page, phoneme drill-down, and session aggregation read the real
        # Azure scores from the single grade call (no separate on-demand round-
        # trip). Guarded: absent when Azure didn't run. Not in _CORE_COLUMNS, so
        # the core-row fallback drops them safely on a schema mismatch.
        if pron_result is not None:
            db_row["pronunciation_score"]        = pron_result.get("pronunciation_score")
            db_row["pronunciation_fluency"]      = pron_result.get("fluency_score")
            db_row["pronunciation_accuracy"]     = pron_result.get("accuracy_score")
            db_row["pronunciation_completeness"] = pron_result.get("completeness_score")
            db_row["pronunciation_status"]       = "completed"
            db_row["pronunciation_provider"]     = "azure"
            db_row["pronunciation_locale"]       = "en-US"
            db_row["pronunciation_payload"]      = json.dumps(
                pron_result.get("raw_payload") or {}, ensure_ascii=False
            )
            # Test mode: feed sessions.py's canonical aggregation the Azure-
            # derived P (it prefers final_band_p over feedback.band_p).
            if grading and session_mode != "practice" and grading.get("band_p") is not None:
                db_row["final_band_p"]       = grading["band_p"]
                db_row["final_overall_band"] = grading["overall_band"]
        else:
            # Ghi âm lại mà lần này Azure không chạy: `_upsert_response` chỉ ghi
            # khoá có mặt, nên điểm phát âm và `pronunciation_status='completed'`
            # của bản ghi CŨ ở lại; Full Test summary đọc các dòng `completed`
            # nên học viên thấy chỉ số phát âm của lần trước cạnh band mới (CR
            # #2696 trên B2-01). Bản ghi mới chỉ mang dữ liệu phát âm của chính nó.
            for col in _PRONUNCIATION_CLEAR_COLUMNS:
                db_row[col] = None

        # FR-036 (G04-T13): with `pron_sample_window` on, always record what
        # Azure heard — not_sampled included (migration 502). Outside
        # _CORE_COLUMNS on purpose: the core-row fallback drops them when the
        # schema lacks them. Flag off → not written (old behaviour).
        if pron_sample is not None:
            db_row["pronunciation_sample_scope"]   = pron_sample.scope
            db_row["pronunciation_sample_start_s"] = pron_sample.start_s
            db_row["pronunciation_sample_end_s"]   = pron_sample.end_s

        if grading:
            db_row["overall_band"] = grading["overall_band"]
            # Ghi âm lại một câu từng có Azure, lần này Azure không chạy (không
            # có khoá, lỗi, hoặc không lấy mẫu): `_upsert_response` chỉ ghi
            # khoá CÓ MẶT, nên `final_*` của bản ghi CŨ ở lại, và
            # `_compute_session_bands` ưu tiên `final_*` hơn `overall_band` ⇒
            # học viên thấy điểm của lần ghi âm trước (báo cáo săn lỗi B2-01).
            # Bản ghi âm mới chỉ được mang `final_*` do chính nó sinh ra.
            if "final_overall_band" not in db_row:
                db_row["final_overall_band"] = None
                db_row["final_band_p"] = None
            # Pre-mint a stable rec_id (client UUID) on every grammar
            # recommendation BEFORE serializing the feedback blob, so the
            # persisted blob carries the SAME id later written to the
            # grammar_recommendations table. Without this, the blob serialized
            # here (db_save) precedes _save_grammar_recommendations() below, so
            # it lacked rec_id; result.html's reload-path then bails
            # (`if (!rec.rec_id) return ''`) and was_clicked under-counts on
            # every page reload. Practice-only: recs are only persisted in
            # practice mode (see STEP 8b). Forward-only — old rows unchanged.
            if session_mode == "practice":
                _premint_grammar_rec_ids(grading)
            # Sprint 14.8.1 (Codex F1) — persist the signals alongside the grade
            # so off-topic / length / grammar survive a page reload (result.html
            # re-reads responses.feedback). Additive: all grading keys preserved;
            # signals add off_topic_verdict / length_warning / audio_duration_seconds
            # / length_soft_threshold / grammar_check (no key collisions).
            # Curated vocab rows are not canonical until the response exists
            # and the ownership/mapping RPC accepts them. Persist the rest now;
            # STEP 8b writes the final recommendation-bearing blob afterwards.
            feedback_before_vocab_persist = dict(grading)
            feedback_before_vocab_persist.pop("vocab_recommendations", None)
            db_row["feedback"] = _serialize_feedback(
                feedback_before_vocab_persist, signals,
            )
        else:
            # CHẤM HỎNG: ghi lý do vào chính dòng ấy. `grading_error` trước đây
            # được gán ở nhánh except rồi KHÔNG ai dùng nữa, nên 3,8% lượt hỏng
            # trên prod không để lại dấu vết nào ngoài log máy chủ — mỗi lần
            # điều tra là một lần đoán mò.
            db_row["feedback"] = json.dumps(
                {"_failed": True, "_reason": (grading_error or "")[:500],
                 **{k: v for k, v in signals.items() if k != "grammar_check"}},
                ensure_ascii=False)
            # XOÁ band cũ. `_upsert_response` chỉ ghi những khoá CÓ MẶT, nên ghi
            # âm lại một câu từng chấm được rồi lần này chấm hỏng sẽ GIỮ NGUYÊN
            # điểm cũ dưới `grading_status='failed'` — điểm ấy vẫn được
            # `_compute_session_bands` cộng vào và vẫn hiện trên màn hình, tức
            # một con số cho một bài chưa ai chấm (codex PR 942).
            db_row["overall_band"] = None
            db_row["final_overall_band"] = None
            db_row["final_band_p"] = None

        # Core columns include the canonical audio path (migration 001).
        # Metadata fallback must retain the recording.
        # duration_seconds is intentionally excluded: the column may be INTEGER on
        # some deployments (pre-migration-011), and sending a float would fail the
        # core-row retry that is the last line of defence for saving the response.
        _CORE_COLUMNS = {"session_id", "question_id", "audio_url", "audio_storage_path", "transcript",
                         "feedback", "overall_band", "stt_status", "grading_status"}
        # 1169 / D-1527: the row must say WHICH request wrote it, so a lost ack
        # raising SubmissionReplay is told apart from a duplicate request that
        # saved the same recording with the same feedback text. An INSERT carries
        # its own row id; an UPDATE keeps the old id, so it carries a one-off
        # mark inside `feedback`. Both survive the core fallback.
        planned_response_id: str | None = None
        write_id: str | None = None
        core_columns = _CORE_COLUMNS
        if baseline is None:
            planned_response_id = str(uuid.uuid4())
            db_row["id"] = planned_response_id
            core_columns = _CORE_COLUMNS | {"id"}
        else:
            write_id = str(uuid.uuid4())
            db_row["feedback"] = json.dumps(
                {**json.loads(db_row["feedback"]), _WRITE_ID_KEY: write_id}, ensure_ascii=False)

        last_attempt_partial = False

        def _upsert_response(row: dict) -> str | None:
            nonlocal last_attempt_partial
            last_attempt_partial = row is not db_row
            return save_response(
                supabase_admin, row, baseline=baseline, token=submission_id,
                storage_path=storage_path, expected_revision=expected_revision,
            )

        # Persist with full-row → (single retry on transient/timeout) → core-row fallback → FAIL LOUD.
        def _persist() -> tuple[str, bool]:
            nonlocal grade_saved
            saved = _persist_response_with_fallback(
                db_row, core_columns, _upsert_response,
                session_id=session_id, question_id=question_id,
            )
            grade_saved = bool(grading)
            return saved

        try:
            response_id, partial = await _to_thread_until_done(_persist)
        except SubmissionReplay as replay:
            recovered = await asyncio.to_thread(
                _recover_own_submission_replay,
                supabase_admin,
                replay=replay,
                planned_response_id=planned_response_id,
                write_id=write_id,
                storage_path=storage_path,
            )
            if not recovered:
                raise
            response_id, partial = replay.response_id, last_attempt_partial
            grade_saved = bool(grading)   # this request's own row landed; only the reply was lost

        # Đường lùi core-row BỎ mọi cột ngoài `_CORE_COLUMNS`, kể cả hai lệnh
        # xoá `final_*` vừa đặt ở nhánh chấm hỏng. Ghi âm lại một câu từng chấm
        # được, lần này chấm hỏng, mà bản ghi đủ cột lại hỏng ⇒ điểm cũ ở lại
        # nguyên — và `_compute_session_bands` ƯU TIÊN `final_*` hơn
        # `overall_band`, nên nó vẫn là con số hiện trên màn hình (codex PR 942).
        #
        # Không nhét hai cột này vào `_CORE_COLUMNS`: chúng đến từ migration và
        # có thể vắng mặt, mà cả điểm của đường lùi là KHÔNG được hỏng thêm.
        # Xoá riêng ở đây, hỏng thì thôi — bản ghi của học viên đã an toàn.
        if partial and response_id and db_row.get("final_overall_band", 0) is None:
            try:
                query = supabase_admin.table("responses").update(
                    {"final_overall_band": None, "final_band_p": None}
                ).eq("id", response_id)
                path = db_row["audio_storage_path"]
                query = query.eq("audio_storage_path", path) if path else query.is_("audio_storage_path", "null")
                await asyncio.to_thread(lambda: query.execute())
            except Exception as exc:
                logger.warning(
                    "[grading] không xoá được final_* của dòng chấm hỏng %s: %s",
                    response_id, exc)

        # CR #2696: đường lùi cũng nuốt các lệnh xoá `pronunciation_*` của một
        # lần ghi lại không có Azure ⇒ dòng còn `pronunciation_status='completed'`
        # của bản trước và Full Test summary lấy lại điểm phát âm cũ. Xoá riêng,
        # cùng chốt phiên bản (id + audio_storage_path vừa lưu). Cột có thể vắng
        # (migration) ⇒ thử cả nhóm, hỏng thì ít nhất bỏ `pronunciation_status`
        # (cột summary dùng để lọc); hỏng nữa thì thôi, bản ghi đã an toàn.
        if partial and response_id and "pronunciation_status" in db_row \
                and db_row["pronunciation_status"] is None:
            path = db_row["audio_storage_path"]
            stale = {k: None for k in _PRONUNCIATION_CLEAR_COLUMNS if k in db_row and db_row[k] is None}
            for payload in (stale, {"pronunciation_status": None}):
                try:
                    query = supabase_admin.table("responses").update(payload).eq("id", response_id)
                    query = query.eq("audio_storage_path", path) if path else query.is_("audio_storage_path", "null")
                    await asyncio.to_thread(query.execute)
                    break
                except Exception as exc:
                    logger.warning(
                        "[grading] không xoá được %s của dòng ghi lại %s: %s",
                        sorted(payload), response_id, exc)

        # ── Sprint 14.3 — orchestrator audit trail ───────────────────────────
        # Best-effort. Captures every provider attempt (success, retry,
        # fallback) so we can answer "how often does Haiku fail?" without
        # adding a new metrics backend. Failure here NEVER blocks grading.
        if fallback_events:
            await asyncio.to_thread(lambda: log_fallback_events(
                session_id=session_id,
                question_id=question_id,
                response_id=response_id,
                events=fallback_events,
            ))

        # ── STEP 8: Token tracking (only when grading succeeded) ──────────────
        if grading:
            step = "update_tokens"
            await asyncio.to_thread(lambda: _increment_tokens(session_id, question_text, transcript, grading))

        # Practice mode returns a different schema than test mode
        is_practice = (session_mode == "practice")

        # ── STEP 8b: Save grammar recommendations (practice mode only) ────────
        if grading and is_practice and response_id:
            saved_recs = await _replace_grammar_recommendations(
                grading.get("grammar_recommendations") or [],
                user_id=user_id,
                session_id=session_id,
                response_id=response_id,
                expected_audio_path=db_row["audio_storage_path"],
            )
            grading["grammar_recommendations"] = saved_recs

            if vocab_recommendations_enabled:
                grading["vocab_recommendations"] = (
                    await asyncio.to_thread(lambda: vocab_speaking_recommendations.persist_recommendations(
                        grading.get("vocab_recommendations") or [],
                        user_id=user_id,
                        response_id=response_id,
                    ))
                )
                await asyncio.to_thread(lambda: _persist_curated_vocab_feedback_blob(
                    response_id, grading=grading, signals=signals,
                    expected_audio_path=db_row["audio_storage_path"],
                ))

            # ── Phase 1: feed the same grammar signals into the unified KP
            # evidence store (source=speaking_feedback). Best-effort — the helper
            # swallows every error, so this NEVER blocks or breaks grading (and is
            # a no-op until migrations 128/129 are applied).
            for _rec in saved_recs or []:
                if _rec.get("slug"):
                    await asyncio.to_thread(lambda: kp_evidence.record_speaking_feedback(
                        user_id, _rec["slug"], _rec.get("anchor"),
                        context={"session_id": session_id,
                                 "response_id": response_id,
                                 "rec_id": _rec.get("rec_id")}))

        # ── STEP 8b2: Dấu mốc tiến bộ BỀN ────────────────────────────────────
        # Rút bản tóm nhỏ NGAY BÂY GIỜ, lúc bản chép và bản đánh giá phát âm còn
        # tồn tại. jobs/retention_sweep.py dọn chúng ở mốc 60 ngày, và sau đó
        # không có cách nào tính lại tốc độ nói hay âm vị yếu.
        #
        # Best-effort, nuốt mọi lỗi: một dấu mốc hỏng KHÔNG được làm hỏng việc
        # chấm bài — học viên đã nói xong rồi, và bài chấm mới là thứ các em chờ.
        if response_id:
            await asyncio.to_thread(lambda: _record_progress_mark(response_id, session_id, user_id))

        # ── STEP 8c: (removed) automatic vocab discovery ─────────────────────
        # The post-Speaking vocab auto-extraction fed the My Vocabulary + Needs
        # Review surfaces, which have been removed. Discovery is turned off — no
        # vocab is extracted/classified from answers any more. (_run_vocab_extraction
        # is retained for the migrate/backfill path but is no longer scheduled here.)

        # ── STEP 9: Return result ─────────────────────────────────────────────
        logger.info("[grading] pipeline hoàn thành — session=%s question=%s", session_id, question_id)

        assessment_confidence = reliability["reliability_label"]

        # Sprint 14.8.1 (Codex F1) — `signals` is built earlier now (before the
        # DB save) so off-topic / length / grammar persist into
        # responses.feedback rather than being returned-only. See the block above.

        if not grading:
            # Audio + transcript saved; AI grading unavailable — tell the frontend
            note_operation_failure()
            credit_release_reason = "grader_failed"   # plan 5.6 step 4: no grade, no charge
            slot_outcome = InFlightOutcome(kind="succeeded", response_id=response_id)
            # `_error` hiển thị cho học viên (lịch sử câu hỏi in nguyên), nên
            # viết tiếng Việt — trùng câu của stub dựng lại từ dòng đã lưu trong
            # practice.js. Frontend nhận "AI tạm gián đoạn" bằng cờ
            # `_ai_unavailable`, không dò chữ trong `_error`.
            return {
                "_stub":               True,
                "_error":              "Chấm điểm AI đang tạm gián đoạn. Bản ghi âm và transcript của bạn đã được lưu.",
                "_ai_unavailable":     True,
                # Lý do THẬT đi kèm, để trang nói được câu cụ thể thay vì một
                # câu chung chung — và để lượt điều tra sau không phải đoán.
                "_reason":             grading_error,
                "response_id":         response_id,
                "backend_release_sha": _backend_release_sha(),
                "partial":             partial,
                "transcript":          transcript,
                "duration_seconds":    round(duration_sec, 2),
                "stt_confidence":      round(confidence, 4),
                "assessment_confidence": assessment_confidence,
                "score_confidence":    score_confidence,
                **signals,
            }

        # Plan 5.6 step 3: graded and saved → commit the hold (the cluster's
        # hold for a covered answer). A failed settle is logged and the hold
        # is left to the expiry sweep (the grade is already the learner's;
        # never 5xx it). Sealed mock sittings are never metered.
        hold = credit_hold
        credit_hold = None
        settlement_task = asyncio.ensure_future(_settle_speaking_attempt(hold, "graded"))
        await asyncio.shield(settlement_task)
        slot_outcome = InFlightOutcome(kind="succeeded", response_id=response_id)

        # Sealed 4-skill mock speaking: grading is fully persisted above (the
        # draft the admin reviews), but the per-response feedback is withheld
        # from the student until the sitting is released. Server-side seal.
        if session.get("sitting_id"):
            from services import mock_exam_service
            if await asyncio.to_thread(lambda: mock_exam_service.is_sealed(session["sitting_id"])):
                return {"received": True, "response_id": response_id,
                        "backend_release_sha": _backend_release_sha(),
                        "sitting_id": session["sitting_id"], "sealed": True}

        return _build_response_payload(
            is_practice,
            response_id=response_id, partial=partial, transcript=transcript,
            duration_sec=duration_sec, confidence=confidence,
            assessment_confidence=assessment_confidence,
            score_confidence=score_confidence, grading=grading, signals=signals,
            backend_release_sha=_backend_release_sha(),
        )

    except SubmissionReplay as replay:
        # Receipt only: reconciliation uses the owned session read, including its seal.
        slot_outcome = InFlightOutcome(kind="succeeded", response_id=replay.response_id)
        return {"response_id": replay.response_id, "_replayed": True,
                "backend_release_sha": _backend_release_sha()}
    except (credits.CreditUnavailable, credits.CreditRefused, credits.CreditReplay) as credit_exc:
        http_err = _credit_http_error(credit_exc)
        slot_outcome = InFlightOutcome(
            kind="http_error",
            status_code=http_err.status_code,
            detail=http_err.detail,
            headers=dict(http_err.headers) if http_err.headers else None,
        )
        raise http_err from None
    except HTTPException as exc:
        slot_outcome = InFlightOutcome(
            kind="http_error",
            status_code=exc.status_code,
            detail=exc.detail,
            headers=dict(exc.headers) if exc.headers else None,
        )
        raise
    except asyncio.CancelledError:
        slot_outcome = InFlightOutcome(kind="cancelled")
        raise
    except Exception as e:
        logger.exception("[grading] lỗi không mong đợi tại step=%s: %s", step, e)
        slot_outcome = InFlightOutcome(
            kind="http_error",
            status_code=500,
            detail="Lỗi khi chấm bài. Vui lòng thử lại.",
        )
        raise HTTPException(500, "Lỗi khi chấm bài. Vui lòng thử lại.") from None
    finally:
        # Plan 5.6 step 4 / FR-015: every path that did not save a grade
        # (STT failure, grader stub, 422 duration, save failure, replay at
        # save, anything unexpected) settles its attempt as failed. The hold
        # is released once no answer it covers can still be saved. Never
        # raises; no-op without a hold. A request that stops after its grade was
        # saved settles ``graded``: the learner has the result.
        # Mục 973 (Bản 1.1 #4): release the in-flight slot AFTER credit settlement.
        try:
            if settlement_task is None and credit_hold is not None:
                hold = credit_hold
                credit_hold = None
                if grade_saved:
                    settlement_task = asyncio.ensure_future(
                        _settle_speaking_attempt(hold, "graded")
                    )
                else:
                    settlement_task = asyncio.ensure_future(
                        _settle_speaking_attempt(hold, "failed", credit_release_reason)
                    )
            if settlement_task is not None:
                while not settlement_task.done():
                    with suppress(asyncio.CancelledError):
                        await asyncio.wait({settlement_task})
                if not settlement_task.cancelled():
                    settlement_task.exception()
        finally:
            if owned_slot is not None:
                complete_slot(owned_slot, slot_outcome or InFlightOutcome(kind="cancelled"))


# ── Credits (COURSEACCESS-0055 plan 5.6, G04-T07) ─────────────────────────────

def _speaking_cluster_parts() -> frozenset[int]:
    from services import credits

    return credits.speaking_cluster_parts(settings)


def _speaking_credit_resource(session_id: str, question_id: str, part: int) -> dict:
    """FR-044: Part 2 → one credit per answer; Parts in
    CREDIT_SPEAKING_CLUSTER_PARTS (1, 3) → a cluster seat the RPC assigns
    atomically (the backend never counts graded answers itself)."""
    if part in _speaking_cluster_parts():
        return {"resource_type": "speaking_cluster",
                "resource_id": f"{session_id}:p{part}:q{question_id}"}
    return {"resource_type": "speaking_response", "resource_id": f"{session_id}:{question_id}"}


_CREDIT_KEY_RETRIES = 3


def _fetch_request_key_state(user_id: str, request_key: str) -> dict | None:
    """The hold a Speaking request key already names: its own reservation, or
    the cover hold of a ``covered`` answer. ``{resource_type, resource_id,
    status}`` with the resource the key was used for; None when unused."""
    rows = (
        supabase_admin.table("credit_reservations").select("resource_type, resource_id, status")
        .eq("user_id", user_id).eq("feature", "speaking_grading").eq("request_key", request_key)
        .limit(1).execute().data
    ) or []
    if rows:
        return rows[0]
    rows = (
        supabase_admin.table("credit_covered_requests").select("resource_type, resource_id, reservation_id")
        .eq("user_id", user_id).eq("feature", "speaking_grading").eq("request_key", request_key)
        .limit(1).execute().data
    ) or []
    if not rows:
        return None
    cover = (
        supabase_admin.table("credit_reservations").select("status")
        .eq("id", rows[0]["reservation_id"]).limit(1).execute().data
    ) or []
    return {"resource_type": rows[0]["resource_type"], "resource_id": rows[0]["resource_id"],
            "status": cover[0]["status"] if cover else None, "covered": True}


def _fetch_attempt_outcome(user_id: str, request_key: str) -> str | None:
    """``graded`` / ``failed`` once the attempt under ``request_key`` has
    settled (credit_attempt_outcomes, migration 503); None while it runs."""
    rows = (
        supabase_admin.table("credit_attempt_outcomes").select("outcome")
        .eq("user_id", user_id).eq("request_key", request_key).limit(1).execute().data
    ) or []
    return rows[0]["outcome"] if rows else None


def _fetch_request_key_attempt(user_id: str, request_key: str) -> dict | None:
    state = _fetch_request_key_state(user_id, request_key)
    if state is not None:
        state = {**state, "outcome": _fetch_attempt_outcome(user_id, request_key)}
    return state


async def _request_key_state(user_id: str, request_key: str) -> dict | None:
    return await asyncio.wait_for(asyncio.to_thread(_fetch_request_key_attempt, user_id, request_key),
                                  timeout=credits.RPC_TIMEOUT_SECONDS)


def _same_answer(state: dict, resource: dict) -> bool:
    if (state.get("resource_type"), state.get("resource_id")) == (resource["resource_type"], resource["resource_id"]):
        return True
    # A paid cluster re-grade is held as speaking_response '<s>:<q>:r<n>'.
    if resource["resource_type"] == "speaking_cluster" and state.get("resource_type") == "speaking_response":
        session_id, _part, question = resource["resource_id"].split(":", 2)
        return str(state.get("resource_id") or "").startswith(f"{session_id}:{question[1:]}:r")
    return False


async def _key_state_for(user_id: str, request_key: str) -> dict | None:
    try:
        return await _request_key_state(user_id, request_key)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[credits] request key lookup failed: %s", exc)
        raise credits.CreditUnavailable("request_key_lookup") from exc


async def _attempt_failed(user_id: str, request_key: str, resource: dict) -> bool:
    """True when the attempt under ``request_key`` settled as ``failed`` for
    THIS answer while its hold stays open (the cluster waits for another
    answer) or was committed by another answer of the cluster. The route's
    receipt check found no saved response for this submission, so the
    learner is retrying the same recording: grade it under a new key (a
    covered re-grade of the question, free once, then charged, per plan
    5.6). An attempt that is still running stays 409."""
    state = await _key_state_for(user_id, request_key)
    return bool(state and state.get("outcome") == "failed" and _same_answer(state, resource))


async def _key_was_released_for(user_id: str, request_key: str, resource: dict) -> bool:
    """True when ``request_key`` names a released/expired hold of THIS answer
    (Codex P2 / CR on 68a027c0): the attempt failed and gave its credit back,
    so the same recording may be retried under a new key. A key used for
    another answer, or still open/committed, stays a conflict."""
    state = await _key_state_for(user_id, request_key)
    if not state or state.get("status") not in ("released", "expired"):
        return False
    return _same_answer(state, resource)


async def _reserve_speaking_credit(user_id: str, plan: credits.ChargePlan, session_id: str,
                                   question_id: str, part: int, base_key: str) -> credits.CreditHold:
    """Plan 5.6 step 2 with a retry rule. The first key is the submission id.
    fn_credit_reserve answers ``request_key_conflict`` for a key whose hold was
    released, so a learner retrying the same recording after an STT 502 or a
    save failure would get 409 and lose the recording. When the conflicting
    key names a released hold of this same answer, or an attempt of this
    answer that settled as failed while the hold lives on, try
    ``<key>:a<n>``. A still-running attempt is a replay (409
    grading_in_progress) and a graded one is ``already_graded``."""
    resource = _speaking_credit_resource(session_id, question_id, part)
    key = base_key
    for attempt in range(_CREDIT_KEY_RETRIES + 1):
        try:
            return await credits.reserve(
                user_id, "speaking_grading", request_key=key, **resource,
                ttl_seconds=settings.CREDIT_HOLD_TTL_SPEAKING_SECONDS,
                course_ids=plan.course_ids, kinds=plan.kinds, credit_source=plan.credit_source,
            )
        except credits.CreditRefused as exc:
            if (exc.code != "request_key_conflict" or attempt == _CREDIT_KEY_RETRIES
                    or not await _key_was_released_for(user_id, key, resource)):
                raise
            key = f"{base_key}:a{attempt + 1}"
        except credits.CreditReplay as exc:
            if (exc.code not in ("grading_in_progress", "already_graded") or attempt == _CREDIT_KEY_RETRIES
                    or not await _attempt_failed(user_id, key, resource)):
                raise
            key = f"{base_key}:a{attempt + 1}"
    raise AssertionError("unreachable")


async def _settle_speaking_attempt(hold: credits.CreditHold | None, outcome: str,
                                   reason: str | None = None) -> None:
    """Plan 5.6 steps 3/4 with FR-015 (Andy, BLOCKER on #2554 11:18Z), via
    fn_credit_settle_attempt (migration 503) under the user's credit lock.
    ``graded`` (after the save) commits the hold, also when this answer was
    covered by its cluster's hold. ``failed`` releases the hold only when
    every answer it covers has failed; while another answer of the cluster
    may still be saved, the credit stays held. Never raises: a settle error
    is logged and the expiry sweep returns a hold nobody settled."""
    if hold is None:
        return
    try:
        status = await credits.settle_attempt(hold, outcome, reason)
    except Exception as exc:  # noqa: BLE001 — never turn a saved grade or an error path into another error
        logger.warning("[credits] decision=settle_failed outcome=%s reservation=%s: %s",
                       outcome, hold.reservation_id, exc)
        return
    if outcome == "graded" and status == "not_open":
        # The hold expired while this answer was graded: the grade is kept.
        logger.warning("[credits] decision=graded_after_expiry reservation=%s", hold.reservation_id)
    else:
        logger.info("[credits] decision=settle outcome=%s status=%s reservation=%s",
                    outcome, status, hold.reservation_id)


_CREDIT_MESSAGES = {
    "credits_unavailable": "Chưa kiểm tra được lượt chấm. Vui lòng thử lại sau ít phút.",
    "insufficient_credits": "Bạn đã dùng hết lượt chấm AI.",
    "no_entitlement": "Tài khoản chưa có khoá học dùng được cho phần này.",
    "request_key_conflict": "Bài nộp này trùng với một lần nộp khác. Vui lòng ghi âm lại.",
    "not_owner": "Không tìm thấy bài nộp.",
    "grading_in_progress": "Bài này đang được chấm. Vui lòng đợi kết quả.",
    "already_graded": "Bài này đã được chấm.",
}


def _credit_http_error(exc: Exception) -> HTTPException:
    """credits.* → HTTP, with ``error_code`` so the 5xx sanitizer keeps it.
    402 tells the page whose credits ran out (``credit_source`` class →
    "liên hệ giáo viên", online → "đăng ký lại"; plan 5.6 step 5)."""
    if isinstance(exc, credits.CreditRefused):
        detail = {"error_code": exc.code, "credit_source": exc.credit_source,
                  "message": _CREDIT_MESSAGES.get(exc.code, exc.code)}
        if exc.code == "insufficient_credits":
            detail["balance"] = exc.balance
        return HTTPException(exc.status_code, detail=detail)
    if isinstance(exc, credits.CreditReplay):
        return HTTPException(409, detail={"error_code": exc.code,
                                          "message": _CREDIT_MESSAGES.get(exc.code, exc.code)})
    return HTTPException(503, detail={"error_code": "credits_unavailable",
                                      "message": _CREDIT_MESSAGES["credits_unavailable"]})


# ── Helpers ────────────────────────────────────────────────────────────────────

# Cột phát âm của MỘT bản ghi: ghi âm lại không có Azure phải xoá cả nhóm
# (CR #2696), ở bản ghi đủ cột lẫn ở bước dọn sau đường lùi core-row.
_PRONUNCIATION_CLEAR_COLUMNS = (
    "pronunciation_score", "pronunciation_fluency",
    "pronunciation_accuracy", "pronunciation_completeness",
    "pronunciation_status", "pronunciation_provider",
    "pronunciation_locale", "pronunciation_payload",
)


_TRANSIENT_PGRST_CODES = frozenset({"PGRST000", "PGRST001", "PGRST002", "PGRST003"})
_TRANSIENT_PG_EXACT_CODES = frozenset({"40001", "40P01"})
_TRANSIENT_PG_PREFIXES = ("08", "53", "57")


def _classify_persist_error(exc: Exception) -> str:
    """Classify a full-row response persist error for retry vs core fallback (1169 / D-1527).

    Returns:
      - ``"timeout"``   : httpx timeout (retry full row once immediately, then 500 — no core fallback)
      - ``"transient"`` : httpx transport/connect error, HTTP 5xx without a Postgres SQLSTATE code,
                          PGRST000..PGRST003, SQLSTATE class 08/53/57, or 40001/40P01
      - ``"other"``     : schema mismatch (42703/PGRST204), type/constraint error, empty return,
                          or unrecognized error (fall back to core columns immediately)
    """
    if isinstance(exc, httpx.TimeoutException):
        return "timeout"
    if isinstance(exc, httpx.TransportError):
        return "transient"
    code_raw = getattr(exc, "code", None)
    code = str(code_raw).strip().upper() if code_raw is not None else ""
    if code in _TRANSIENT_PGRST_CODES or code in _TRANSIENT_PG_EXACT_CODES:
        return "transient"
    if any(code.startswith(prefix) for prefix in _TRANSIENT_PG_PREFIXES):
        return "transient"
    if code.isdigit() and 500 <= int(code) <= 599:
        return "transient"
    status_code = getattr(exc, "status_code", None)
    if isinstance(status_code, int) and 500 <= status_code <= 599 and not code:
        return "transient"
    if isinstance(exc, httpx.HTTPStatusError) and 500 <= exc.response.status_code <= 599:
        return "transient"
    return "other"


_WRITE_ID_KEY = "_write_id"


def _recover_own_submission_replay(
    db,
    *,
    replay: SubmissionReplay,
    planned_response_id: str | None,
    write_id: str | None,
    storage_path: str,
) -> bool:
    """Return True iff the row behind ``replay`` was written by THIS request (1169 / D-1527).

    Equal feedback is not proof: two requests for one recording can produce the
    same text. The row must still hold this recording, plus this request's own
    id (INSERT) or mark (UPDATE). Anything else stays a receipt-only replay.
    """
    try:
        rows = (
            db.table("responses")
            .select("id, feedback, audio_storage_path")
            .eq("id", replay.response_id)
            .limit(1)
            .execute()
        ).data or []
    except Exception:  # noqa: BLE001 — unreadable row must stay a replay
        return False
    if not rows or rows[0].get("audio_storage_path") != storage_path:
        return False   # gone, or a newer take replaced this recording
    row = rows[0]
    if planned_response_id:
        return str(row.get("id") or "") == planned_response_id
    feedback = row.get("feedback")
    if isinstance(feedback, str):
        try:
            feedback = json.loads(feedback)
        except ValueError:
            return False
    return bool(write_id and isinstance(feedback, dict) and feedback.get(_WRITE_ID_KEY) == write_id)


def _persist_response_with_fallback(db_row, core_columns, upsert_fn, *,
                                    session_id, question_id):
    """Save the response row with full-row → (retry on transient/timeout) → core-row fallback.

    Returns ``(response_id, partial)``:
      • full row saved      → (id, False)
      • only core row saved → (id, True)   ← full metadata lost; caller flags partial
      • timeout twice       → raise HTTPException(500, response_persist_failed) (2 writes total)
      • BOTH paths failed   → raise HTTPException(500, response_persist_failed)

    Never sleeps — this helper runs directly on the request path / event loop.
    ``upsert_fn`` is injected so the exact branch semantics are unit-testable.
    """
    first_kind: str | None = None
    first_exc: Exception | None = None
    try:
        rid = upsert_fn(db_row)
        if not rid:
            # Mục 4 (B2): a save that yields no row id is NOT a success.
            raise ValueError("response upsert returned no row id (empty insert representation)")
        return rid, False
    except (SubmissionReplay, HTTPException):
        raise
    except Exception as e:
        if is_active_player_expired_error(e):
            raise HTTPException(410, ACTIVE_PLAYER_EXPIRED_DETAIL) from e
        first_exc = e
        first_kind = _classify_persist_error(e)

    if first_kind in ("timeout", "transient"):
        logger.warning(
            "[grading] DB save failed with full row (kind=%s: %s) — retrying full row once",
            first_kind, first_exc,
        )
        try:
            rid = upsert_fn(db_row)
            if not rid:
                raise ValueError("response upsert returned no row id (empty insert representation)")
            return rid, False
        except (SubmissionReplay, HTTPException):
            raise
        except Exception as retry_exc:
            if is_active_player_expired_error(retry_exc):
                raise HTTPException(410, ACTIVE_PLAYER_EXPIRED_DETAIL) from retry_exc
            if first_kind == "timeout":
                logger.error(
                    "[grading][metric] response_persist_failed=1 session=%s question=%s error_kind=%s: %s",
                    session_id, question_id, first_kind, retry_exc, exc_info=True,
                )
                raise HTTPException(
                    status_code=500,
                    detail={"error_code": "response_persist_failed",
                            "message": "Lỗi lưu phản hồi, vui lòng thử lại."},
                ) from retry_exc
            first_exc = retry_exc
            first_kind = _classify_persist_error(retry_exc)

    logger.warning(
        "[grading] DB save failed with full row (kind=%s: %s) — retrying with core columns only",
        first_kind, first_exc,
    )
    core_row = {k: v for k, v in db_row.items() if k in core_columns}
    try:
        rid = upsert_fn(core_row)
        if not rid:
            raise ValueError("core-row response upsert returned no row id")
        # observability (Part D #2) — greppable metric; aggregate by tag.
        logger.warning(
            "[grading][metric] response_persist_partial=1 session=%s question=%s error_kind=%s "
            "— core row only, full metadata lost; run migrations 006/007/008",
            session_id, question_id, first_kind,
        )
        return rid, True
    except (SubmissionReplay, HTTPException):
        raise
    except Exception as e2:
        if is_active_player_expired_error(e2):
            raise HTTPException(410, ACTIVE_PLAYER_EXPIRED_DETAIL) from e2
        logger.error(
            "[grading][metric] response_persist_failed=1 session=%s question=%s error_kind=%s: %s",
            session_id, question_id, first_kind, e2, exc_info=True,
        )
        raise HTTPException(
            status_code=500,
            detail={"error_code": "response_persist_failed",
                    "message": "Lỗi lưu phản hồi, vui lòng thử lại."},
        ) from e2


def _build_response_payload(is_practice, *, response_id, partial, transcript,
                            duration_sec, confidence, assessment_confidence,
                            score_confidence, grading, signals,
                            backend_release_sha=None):
    """Build the /responses success payload. Extracted from the endpoint so the
    grading-dict access is unit-testable (mirrors the _persist_response_with_fallback
    extraction).

    Mục 6 (B2): ``sample_answer`` and ``improved_response`` are read with .get()
    because post-processing in claude_grader can DROP those keys (e.g. when a
    regenerated sample answer is judged irrelevant). A direct ``grading[...]``
    access raised KeyError → the outer handler returned HTTP 500 instead of the
    rest of the feedback the user already earned.
    """
    if is_practice:
        return {
            "response_id":              response_id,
            "backend_release_sha":      backend_release_sha,
            "partial":                  partial,
            "transcript":               transcript,
            "duration_seconds":         round(duration_sec, 2),
            "stt_confidence":           round(confidence, 4),
            "assessment_confidence":    assessment_confidence,
            "score_confidence":         score_confidence,
            "overall_band":             grading["overall_band"],
            "grammar_issues":           grading["grammar_issues"],
            "vocabulary_issues":        grading["vocabulary_issues"],
            "pronunciation_issues":     grading.get("pronunciation_issues", []),
            "corrections":              grading["corrections"],
            "strengths":               grading["strengths"],
            "sample_answer":            grading.get("sample_answer"),
            "sample_answer_status":     grading.get("sample_answer_status"),  # Mục 21: why a sample is absent
            "grammar_recommendations":  grading.get("grammar_recommendations") or [],
            "vocab_recommendations":    grading.get("vocab_recommendations") or [],
            **signals,
        }

    return {
        "response_id":           response_id,
        "backend_release_sha":   backend_release_sha,
        "partial":               partial,
        "transcript":            transcript,
        "duration_seconds":      round(duration_sec, 2),
        "stt_confidence":        round(confidence, 4),
        "assessment_confidence": assessment_confidence,
        "score_confidence":      score_confidence,
        "band_fc":               grading["band_fc"],
        "band_lr":               grading["band_lr"],
        "band_gra":              grading["band_gra"],
        "band_p":                grading["band_p"],
        "overall_band":          grading["overall_band"],
        "fc_feedback":           grading["fc_feedback"],
        "lr_feedback":           grading["lr_feedback"],
        "gra_feedback":          grading["gra_feedback"],
        "p_feedback":            grading["p_feedback"],
        "strengths":             grading["strengths"],
        "improvements":          grading["improvements"],
        "improved_response":     grading.get("improved_response"),
        "improved_response_status": grading.get("improved_response_status"),  # Mục 21: why it's absent
        **signals,
    }


def _compute_score_confidence(
    reliability: dict,
    duration_sec: float | None,
    pronunciation_score: float | None = None,
) -> str:
    """
    Compute overall score_confidence from transcript reliability + duration +
    (audit 2026-07-02) the Azure pronunciation score.

    ``duration_sec`` is None when the duration is UNKNOWN (P2) — that is neither
    "too short" nor evidence of a normal-length answer, so it neither forces low
    nor allows high.

    Rules (most restrictive wins):
      low  → reliability_label == "low"
           OR duration known AND < 10s (too short to assess meaningfully)
           OR pronunciation_score < 35 (very poor pronunciation → grade is shaky
             even on clear audio; restores the signal the removed on-demand path had)
      high → reliability_label == "high" AND duration known AND 20 <= duration <= 180
             AND (pronunciation_score is None OR >= 65)
      medium → everything else
    """
    label = reliability.get("reliability_label", "high")
    if label == "low" or (duration_sec is not None and duration_sec < 10.0):
        return "low"
    if pronunciation_score is not None and pronunciation_score < 35:
        return "low"
    if (
        label == "high"
        and duration_sec is not None
        and 20.0 <= duration_sec <= 180.0
        and (pronunciation_score is None or pronunciation_score >= 65)
    ):
        return "high"
    return "medium"


def _guess_ext(filename: str | None, content_type: str | None) -> str:
    """Trả extension phù hợp để lưu trên Storage."""
    if filename:
        for ext in (".mp3", ".wav", ".webm", ".ogg", ".m4a", ".flac"):
            if filename.lower().endswith(ext):
                return ext
    _mime_map = {
        "audio/mpeg":         ".mp3",
        "audio/mp3":          ".mp3",
        "audio/wav":          ".wav",
        "audio/wave":         ".wav",
        "audio/webm":         ".webm",
        "audio/ogg":          ".ogg",
        "audio/mp4":          ".m4a",
        "audio/x-m4a":        ".m4a",
        "audio/flac":         ".flac",
    }
    if content_type:
        # strip codec suffix e.g. "audio/webm;codecs=opus" → "audio/webm"
        mime_base = content_type.split(";")[0].strip().lower()
        if mime_base in _mime_map:
            return _mime_map[mime_base]
    return ".webm"   # safe default


def _premint_grammar_rec_ids(grading: dict) -> None:
    """Assign a stable client-generated UUID `rec_id` to every grammar
    recommendation, in place, BEFORE the feedback blob is serialized.

    The persisted responses.feedback blob and the grammar_recommendations
    rows must agree on `rec_id` — the blob is serialized at db_save time
    (before the rows are inserted), so without pre-minting the blob carried
    no rec_id and result.html's reload-path render bailed
    (`if (!rec.rec_id) return ''`) → was_clicked telemetry under-count.

    Idempotent: only fills a rec_id that is missing/empty.
    """
    for r in grading.get("grammar_recommendations") or []:
        if not r.get("rec_id"):
            r["rec_id"] = str(uuid.uuid4())


def _serialize_feedback(grading: dict, signals: dict) -> str:
    """Serialize the grading dict + signals into the responses.feedback JSON
    blob. Extracted from the inline db_save so the rec_id-persistence
    invariant (every grammar rec in the blob carries its rec_id) is
    unit-testable without a DB."""
    return json.dumps({**grading, **signals}, ensure_ascii=False)


def _curated_vocab_recommendations_enabled(user_id: str) -> bool:
    """Mirror the destination's rollout gates before creating a learner link."""
    if not runtime_flags.is_enabled(
        "vocab_unit_recommendations", default=False,
    ):
        return False
    if not runtime_flags.is_enabled("vocab_units_read", default=False):
        return False
    return feature_flags.is_vocab_curated_enabled(user_id)


def _persist_curated_vocab_feedback_blob(
    response_id: str,
    *,
    grading: dict,
    signals: dict,
    expected_audio_path: str | None = "",
) -> bool:
    """Persist only DB-confirmed curated recommendations into feedback.

    The canonical recommendation RPC runs after the response upsert because it
    verifies response ownership. Failure here must not lose the learner's grade;
    the initial blob remains valid and simply omits the optional recommendations.
    """
    try:
        query = supabase_admin.table("responses").update({
            "feedback": _serialize_feedback(grading, signals),
        }).eq("id", response_id)
        if expected_audio_path != "":
            query = query.eq("audio_storage_path", expected_audio_path) if expected_audio_path else query.is_("audio_storage_path", "null")
        query.execute()
        return True
    except Exception as exc:  # noqa: BLE001 — optional feedback enrichment
        logger.warning(
            "[grading] curated vocab feedback blob update failed "
            "response=%s (non-fatal): %s",
            response_id, exc,
        )
        return False


def _record_progress_mark(response_id: str, session_id: str, user_id: str) -> None:
    """Ghi một dấu mốc tiến bộ cho câu vừa chấm. Không bao giờ ném ra ngoài.

    Đọc lại từ DB chứ không dùng biến trong tay: `overall_band`, `final_band_p`
    và `score_confidence` được ghi ở nhiều bước khác nhau của hàm chấm, nên dựng
    dấu mốc từ những biến rời sẽ chụp lại một trạng thái NỬA CHỪNG. Một lượt đọc
    thêm là cái giá rẻ cho việc con số trong sổ tiến bộ khớp với con số học viên
    nhìn thấy.
    """
    try:
        rows = (supabase_admin.table("responses").select(
            "id, session_id, overall_band, final_band_p, duration_seconds, "
            "transcript, pronunciation_payload, score_confidence, recorded_at")
            .eq("id", response_id).limit(1).execute().data) or []
        if not rows:
            return
        srows = (supabase_admin.table("sessions").select(
            "id, user_id, part, started_at, class_assignment_item_id")
            .eq("id", session_id).limit(1).execute().data) or []
        recs = (supabase_admin.table("grammar_recommendations")
                .select("response_id, recommended_slug")
                .eq("response_id", response_id).execute().data) or []

        mark = speaking_progress.build_mark(
            response=rows[0], session=(srows[0] if srows else {"user_id": user_id}),
            recommendations=recs)
        if mark is None:
            return
        supabase_admin.table("speaking_progress_marks") \
            .upsert(mark, on_conflict="response_id").execute()
    except Exception as exc:                           # noqa: BLE001
        # Chưa chạy mig 185 thì bảng chưa tồn tại — đó là trạng thái hợp lệ, và
        # script chạy bù sẽ dựng lại toàn bộ về sau.
        logger.warning("[grading] progress mark failed response=%s: %s",
                       response_id, exc)


def _insert_grammar_recommendations(
    recs: list[dict],
    *,
    user_id: str,
    session_id: str,
    response_id: str,
    created_at: str | None = None,
) -> list[dict]:
    """Insert ``grammar_recommendations`` rows with pre-minted ids and raise on failure."""
    if not recs:
        return recs
    rows = []
    for r in recs:
        rec_id = r.get("rec_id") or str(uuid.uuid4())
        r["rec_id"] = rec_id   # ensure the in-memory rec carries it too
        row = {
            "id":                   rec_id,
            "user_id":              user_id,
            "session_id":           session_id,
            "response_id":          response_id,
            "grammar_issue":        r["issue"],
            "recommended_slug":     r["slug"],
            "recommended_category": r["category"],
            "recommended_title":    r["title"],
            "similarity_score":     r["score"],
            # Sprint 4 Phase 6: persist deep-link anchor (migration 032).
            # Falls back to NULL when matcher couldn't resolve a specific
            # anchor — frontend then renders the article-level URL.
            "recommended_anchor":   r.get("anchor"),
        }
        if created_at is not None:
            row["created_at"] = created_at
        rows.append(row)
    supabase_admin.table("grammar_recommendations").insert(rows).execute()
    logger.info("[grading] saved %d grammar_recommendations for response=%s", len(rows), response_id)
    # rec_id is the pre-minted id we just inserted — no read-back needed.
    return [{**orig, "rec_id": row["id"]} for orig, row in zip(recs, rows)]


def _read_grammar_recommendation_ids(response_id: str) -> list[str]:
    """Return existing grammar_recommendations row ids for ``response_id``."""
    rows = (
        supabase_admin.table("grammar_recommendations")
        .select("id")
        .eq("response_id", response_id)
        .execute()
    ).data or []
    return [str(r["id"]) for r in rows if isinstance(r, dict) and r.get("id")]


def _read_response_audio_path(response_id: str) -> str | None:
    """Re-read ``responses.audio_storage_path`` to detect a newer re-recording."""
    rows = (
        supabase_admin.table("responses")
        .select("audio_storage_path")
        .eq("id", response_id)
        .limit(1)
        .execute()
    ).data or []
    if not rows:
        raise LookupError(f"response {response_id} not found")
    return rows[0].get("audio_storage_path")


def _delete_grammar_recommendation_ids(rec_ids: list[str], response_id: str) -> None:
    """Delete only the specified grammar_recommendations ids for ``response_id``."""
    if not rec_ids:
        return
    (
        supabase_admin.table("grammar_recommendations")
        .delete()
        .eq("response_id", response_id)
        .in_("id", rec_ids)
        .execute()
    )


async def _replace_grammar_recommendations(
    recs: list[dict],
    *,
    user_id: str,
    session_id: str,
    response_id: str,
    expected_audio_path: str | None,
) -> list[dict]:
    """Persist practice grammar recs and safely clear superseded rows (1013).

    Mandatory order after the response row is saved:
      1. Snapshot existing row ids for ``response_id``.
      2. Insert new rows via ``_insert_grammar_recommendations``.
      3. Re-read ``responses.audio_storage_path``.
      4. If still matching ``expected_audio_path``, delete ONLY the snapshotted
         ids; otherwise delete ONLY the ids inserted by this call.

    Snapshot, insert, or re-read failures never delete old rows. Delete
    failures log a warning and never break grading. When there are no existing
    rows and no new recommendations, steps 2–4 are skipped (no extra DB read).
    """
    old_ids: list[str] | None = None
    try:
        old_ids = await asyncio.to_thread(_read_grammar_recommendation_ids, response_id)
    except Exception as exc:
        logger.warning(
            "[grading] grammar_recommendations snapshot failed response=%s "
            "(keeping existing rows): %s",
            response_id, exc,
        )

    if old_ids is not None and not old_ids and not recs:
        return recs

    saved_recs = recs
    inserted_ids: list[str] = []
    if recs:
        try:
            saved_recs = await asyncio.to_thread(
                lambda: _insert_grammar_recommendations(
                    recs,
                    user_id=user_id,
                    session_id=session_id,
                    response_id=response_id,
                )
            )
            inserted_ids = [str(r["rec_id"]) for r in saved_recs if r.get("rec_id")]
        except Exception as exc:
            logger.warning(
                "[grading] grammar_recommendations save FAILED response=%s "
                "(keeping existing rows, recs will be dangling, non-fatal): %s",
                response_id, exc,
            )
            return recs

    if not inserted_ids and not old_ids:
        return saved_recs

    try:
        current_audio_path = await asyncio.to_thread(_read_response_audio_path, response_id)
    except Exception as exc:
        logger.warning(
            "[grading] grammar_recommendations audio_path re-read failed response=%s "
            "(skipping cleanup): %s",
            response_id, exc,
        )
        return saved_recs

    if current_audio_path == expected_audio_path:
        inserted_set = set(inserted_ids)
        to_delete = [rid for rid in (old_ids or []) if rid not in inserted_set]
    else:
        to_delete = inserted_ids

    if not to_delete:
        return saved_recs

    try:
        await asyncio.to_thread(_delete_grammar_recommendation_ids, to_delete, response_id)
    except Exception as exc:
        logger.warning(
            "[grading] grammar_recommendations cleanup failed response=%s ids=%d: %s",
            response_id, len(to_delete), exc,
        )
    return saved_recs


def _save_grammar_recommendations(
    recs: list[dict],
    *,
    user_id: str,
    session_id: str,
    response_id: str,
) -> list[dict]:
    """
    Persist grammar_recommendations rows for a graded practice response.
    Best-effort — returns enriched recs with `rec_id` on success, original list on failure.
    Non-fatal if the table doesn't exist yet (pre-migration).

    Each row is INSERTed with its pre-minted `id` (see _premint_grammar_rec_ids)
    so the DB row, the serialized feedback blob, and the HTTP response all share
    one rec_id — no read-back round-trip. Self-heals if a rec arrives without a
    pre-minted id.
    """
    if not recs:
        return recs
    try:
        return _insert_grammar_recommendations(
            recs,
            user_id=user_id,
            session_id=session_id,
            response_id=response_id,
        )
    except Exception as e:
        # Primary source for frontend recs (CLAUDE.md layer #4). A full-insert
        # failure leaves the feedback blob referencing pre-minted rec_ids with no
        # backing rows (dangling). WARNING (not DEBUG) so it surfaces at prod INFO
        # and is grep-able alongside the other response-persist telemetry.
        logger.warning(
            "[grading] grammar_recommendations save FAILED response=%s "
            "(recs will be dangling, non-fatal): %s",
            response_id, e,
        )
        return recs


def _increment_tokens(
    session_id: str,
    question_text: str,
    transcript: str,
    grading: dict,
) -> None:
    """
    Ước tính số tokens đã dùng và CỘNG DỒN vào sessions.tokens_used.
    Hoàn toàn best-effort — không raise nếu cột chưa tồn tại.

    Ước tính:
        input  = system_prompt (~1 300) + question + transcript
        output = grading JSON
        total  ≈ input + output  (rough: 4 chars ≈ 1 token)

    Accumulates across responses via the atomic increment_session_tokens RPC
    (migration 113) — concurrent submissions in the same session no longer lose
    increments. Best-effort: skipped silently if the RPC/column isn't there.
    """
    try:
        system_tokens  = 1_300   # SYSTEM_PROMPT ≈ 1 241 tokens (measured)
        input_tokens   = system_tokens + (len(question_text) + len(transcript)) // 4
        output_tokens  = len(json.dumps(grading, ensure_ascii=False)) // 4
        new_tokens     = input_tokens + output_tokens

        # Mục 15 (B5): atomic increment via RPC. The old read-then-write lost
        # increments when two responses in the same session were graded
        # concurrently. Still best-effort (wrapped by the outer try/except below),
        # so a deploy without migration 113 just skips token tracking.
        supabase_admin.rpc(
            "increment_session_tokens",
            {"p_session_id": session_id, "p_delta": new_tokens},
        ).execute()

        logger.debug("[grading] tokens_used +%d for session %s (atomic)", new_tokens, session_id)

    except Exception as e:
        # C3: a missing migration-113 RPC is an expected skip, but any other
        # failure means token cost-tracking is silently dying (the exact risk
        # CLAUDE.md flags for the sessions.tokens_used column). Surface it at
        # WARNING so it's grep-able at prod INFO, not invisible at DEBUG.
        msg = str(e)
        if "increment_session_tokens" in msg or "does not exist" in msg:
            logger.debug("[grading] tokens_used update skipped (no RPC / migration 113): %s", e)
        else:
            logger.warning("[grading] tokens_used update FAILED session=%s (non-fatal): %s", session_id, e)


# ASYNCAUTH-0036 Revision 3 G4: with USE_ASYNC_DB off, aexecute now runs in a
# worker thread, so two of one user's extractions could both read the existing
# lemmas before either inserts. idx_user_vocab_unique only covers the headword,
# so ran/running would both land as lemma "run". One user's read → guard →
# insert stays serialized in this process, as it was on the event loop.
_vocab_write_locks: weakref.WeakValueDictionary = weakref.WeakValueDictionary()


def _vocab_write_lock(user_id) -> asyncio.Lock:
    key = str(user_id)
    lock = _vocab_write_locks.get(key)
    if lock is None:
        lock = _vocab_write_locks[key] = asyncio.Lock()
    return lock


async def _run_vocab_extraction(
    transcript: str,
    response_id: str,
    user_id: str,
    session_id: str,
) -> None:
    """
    Background task: extract vocab from transcript and persist to user_vocabulary.
    Entirely failure-isolated — any exception is logged and swallowed.
    """
    held_lock = None
    try:
        from services.vocab_extractor import extract_vocab
        from services.vocab_guards import run_all_guards

        # Per-user feature flag check
        flag_row = await aexecute(
            lambda db: db.table("users")
            .select("feature_flags")
            .eq("id", user_id)
            .limit(1)
        )
        feature_flags = (flag_row.data or [{}])[0].get("feature_flags") or {}
        if feature_flags.get("vocab_enabled") is not True:
            logger.debug("[vocab_bg] user %s vocab_enabled not set — skip", user_id)
            return

        result = await extract_vocab(transcript, response_id, user_id, session_id)
        if result is None:
            return

        # Fetch the session's topic once — every row inserted below is tagged
        # with it so Phase D Wave 2's flashcard "Manual Stack" filter can group
        # cards by topic without a JOIN at query time.  Migration 028 added
        # the column and backfilled historical rows; this keeps new rows
        # populated going forward.  Failure is non-fatal — leave topic NULL.
        session_topic: str | None = None
        try:
            sess_row = await aexecute(
                lambda db: db.table("sessions")
                .select("topic")
                .eq("id", session_id)
                .limit(1)
            )
            session_topic = (sess_row.data or [{}])[0].get("topic")
        except Exception as topic_err:
            logger.debug("[vocab_bg] session topic lookup failed (non-fatal): %s", topic_err)

        # Fetch existing headwords + lemmas for guard 6 (Sprint 10.1).
        # Selecting both columns is one round-trip; the lemma column
        # backfills to non-NULL after the Sprint 10.1 backfill script
        # runs, but pre-backfill rows still have lemma IS NULL so we
        # tolerate that gracefully — Guard 6 falls back to the legacy
        # heuristic checks when `existing_lemmas` doesn't contain a
        # matching entry. Held until the inserts end (G4, see _vocab_write_lock);
        # flag-off aexecute only returns after its thread ended, even on cancel.
        vocab_lock = _vocab_write_lock(user_id)
        await vocab_lock.acquire()
        held_lock = vocab_lock
        existing_rows = await aexecute(
            lambda db: db.table("user_vocabulary")
            .select("headword, lemma")
            .eq("user_id", user_id)
            .eq("is_archived", False)
        )
        existing_headwords = [r["headword"].lower() for r in (existing_rows.data or [])]
        existing_lemmas = [
            (r.get("lemma") or "").lower()
            for r in (existing_rows.data or [])
            if r.get("lemma")
        ]

        rows_to_insert = []
        max_per_category = settings.VOCAB_MAX_PER_CATEGORY

        used_well_headwords = {item.headword.lower() for item in result.used_well}

        category_map = [
            ("used_well", result.used_well),
            ("needs_review", result.needs_review),
            ("upgrade_suggested", result.upgrade_suggested),
        ]

        # Sprint 6.0 — Speaking grading no longer persists `needs_review`
        # as vocabulary. Error phrases are not vocabulary; they belong
        # in a future error-tracking surface (Sprint 6.1+). The AI
        # extraction layer (result.needs_review above) is preserved on
        # purpose so the classification stays addressable; we just stop
        # writing those rows. Migration 048 archives the 24 legacy ones.
        # Allowlist lives at module level — see _PERSISTED_SOURCE_TYPES.

        for source_type, items in category_map:
            if source_type not in _PERSISTED_SOURCE_TYPES:
                if items:
                    logger.info(
                        "[vocab_bg] Sprint 6.0 — skipping persist of %d "
                        "%s items (extraction kept for future surfacing)",
                        len(items), source_type,
                    )
                continue
            count = 0
            for item in items:
                if count >= max_per_category:
                    break
                item_dict = item.model_dump()

                # Sprint 10.1 — compute lemma + POS BEFORE Guard 6 fires
                # so lemma-equality dedup catches ran/run, went/go, etc.
                # Failure mode is fail-soft: if spaCy can't load, log
                # once and proceed with NULL lemma columns — Guard 6
                # then falls back to its legacy heuristics. Capture
                # pipeline must not break on spaCy install issues.
                try:
                    from services.lemmatizer import lemmatize, lemma_version
                    new_lemma, new_pos = lemmatize(item.headword)
                    new_lemma_version = lemma_version()
                except Exception as lem_err:
                    logger.warning(
                        "[vocab_bg] lemmatize failed for '%s' (%s) — "
                        "proceeding with NULL lemma; backfill will retry",
                        item.headword, lem_err,
                    )
                    new_lemma, new_pos, new_lemma_version = None, None, None

                passed, failed_guard = run_all_guards(
                    item_dict, transcript, source_type, existing_headwords,
                    used_well_headwords=used_well_headwords,
                    existing_lemmas=existing_lemmas,
                    new_lemma=new_lemma,
                )
                if not passed:
                    logger.debug("[vocab_bg] guard rejected '%s': %s", item.headword, failed_guard)
                    continue

                rows_to_insert.append({
                    "user_id":           user_id,
                    "session_id":        session_id,
                    "response_id":       response_id,
                    "headword":          item.headword,
                    # Sprint 10.1 dual-write: surface_form mirrors the
                    # verbatim headword the learner produced; lemma is
                    # the dictionary form for dedup; pos is spaCy's
                    # universal tag; lemma_version is the rule-set
                    # pointer the backfill compares against.
                    "surface_form":      item.headword,
                    "lemma":             new_lemma,
                    "pos":               new_pos,
                    "lemma_version":     new_lemma_version,
                    "context_sentence":  item.context_sentence,
                    "evidence_substring": item.evidence_substring or None,
                    "category":          item.category,
                    "source_type":       source_type,
                    "reason":            item.reason[:200] if item.reason else None,
                    "definition_en":     item.definition_en,
                    "definition_vi":     item.definition_vi,
                    "original_word":     item.original_word if source_type == "upgrade_suggested" else None,
                    "suggestion":        item.suggestion if source_type == "needs_review" else None,
                    "topic":             session_topic,
                    # Sprint 10.6 (migration 055) — mastery_status column
                    # dropped. derive_mastery_status() returns 'learning'
                    # for rows without a flashcard_reviews entry (the
                    # default state for fresh captures).
                    "is_archived":       False,
                    # Sprint 10.4 — capture rows land pending. The user
                    # confirms via the result.html pending panel
                    # (GET/POST /api/vocabulary/pending); the bank-read
                    # paths filter is_pending=false so these stay
                    # hidden from My Vocab Bank, flashcards, D1 target
                    # resolution, etc. until confirmed. pending_created_at
                    # anchors the 24h auto-commit lazy cleanup.
                    "is_pending":         True,
                    "pending_created_at": datetime.now(timezone.utc).isoformat(),
                })
                existing_headwords.append(item.headword.lower())
                if new_lemma:
                    existing_lemmas.append(new_lemma.lower())
                count += 1

        if not rows_to_insert:
            logger.info("[vocab_bg] no items passed guards for response=%s", response_id)
            return

        # Phase D Wave 2 rich-content: enrich each headword with IPA + a clean
        # standalone example sentence so the flashcard back face can show
        # vetted reference material instead of recycling the learner's own
        # transcript.  Fail-soft — if Gemini errors, vocab still saves with
        # ipa/example_sentence NULL and the admin backfill job can fill them
        # in later.  Migration 029 added the columns; absence of either
        # field is the universal "not yet enriched" sentinel.
        try:
            from services.vocab_enrichment import enrich_vocabulary_batch
            unique_headwords = list({r["headword"] for r in rows_to_insert})
            enrichments = enrich_vocabulary_batch(unique_headwords)
            enrich_map = {e["headword"].lower(): e for e in enrichments}
            for row in rows_to_insert:
                e = enrich_map.get(row["headword"].lower())
                if e:
                    row["ipa"] = e["ipa"]
                    row["example_sentence"] = e["example_sentence"]
            logger.info(
                "[vocab_bg] enriched %d/%d headwords with IPA+example",
                sum(1 for r in rows_to_insert if r.get("ipa")), len(rows_to_insert),
            )
        except Exception as enrich_err:
            # NEVER block the insert — vocab still saves; backfill will fill
            # ipa/example_sentence later.  Phase B integration anti-pattern:
            # treat enrichment as best-effort, the vocab itself is the value.
            logger.warning("[vocab_bg] enrichment failed (continuing without): %s", enrich_err)

        inserted = 0
        for row in rows_to_insert:
            try:
                await aexecute(lambda db, _row=row: db.table("user_vocabulary").insert(_row))
                inserted += 1
            except Exception as insert_err:
                err_str = str(insert_err).lower()
                if any(k in err_str for k in ("unique", "duplicate", "23505")):
                    logger.info(
                        "[vocab_bg] duplicate skip '%s' for user=%s", row["headword"], user_id
                    )
                else:
                    # Non-duplicate error (network, schema, permission): re-raise so
                    # the outer handler logs one proper failure instead of silently continuing.
                    raise

        logger.info(
            "[vocab_bg] persisted %d/%d vocab items for user=%s response=%s",
            inserted, len(rows_to_insert), user_id, response_id,
        )

    except Exception as e:
        logger.error("[vocab_bg] extraction failed (non-fatal): %s", e)
    finally:
        if held_lock is not None:
            held_lock.release()
