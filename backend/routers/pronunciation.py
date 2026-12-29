"""
routers/pronunciation.py — Full-test Azure Pronunciation Assessment

Full-test endpoint (selects 3 representative samples across all 3 parts):
  POST /sessions/{session_id}/pronunciation/full

Pipeline (full-test):
  1. Auth + session ownership validation
  2. Load all responses + questions for the session (join on question_id in Python)
  3. Group responses by part; select 1 sample per part via pronunciation_sampling
  4. For each sample: download audio, extract Part 2 segment if needed, assess
  5. Upsert pronunciation columns on each sampled response row
  6. Return combined result with per-sample metadata

Audit 2026-07-02 — the single-response on-demand endpoint was REMOVED: per-
response pronunciation is now measured server-side during grading
(routers/grading.py runs Azure in parallel and persists band_p + pron columns),
so there is no on-demand path to trigger for a single response. The full-test
endpoint stays because full-test aggregates a session-level pronunciation score
across representative samples from all three parts.
"""

import asyncio
import json as _json
import logging
from typing import Optional

import httpx
from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel

import math

from database import supabase_admin
from routers.auth import get_supabase_user
from routers.sessions import require_speaking_entitlement, update_session_bands
from services import azure_pronunciation
from services.recording_audio import BUCKET, recording_path
from services.pronunciation_sampling import (
    SelectedSample,
    extract_audio_segment,
    select_part1_sample,
    select_part2_sample,
    select_part3_sample,
)


class FullPronRequest(BaseModel):
    extra_session_ids: list[str] = []

logger = logging.getLogger(__name__)

router = APIRouter(tags=["pronunciation"])

# ── Shared audio download helper ───────────────────────────────────────────────

async def _download_audio_bytes(
    storage_path: Optional[str],
    public_url:   Optional[str],
    response_id:  str,
) -> tuple[bytes, str]:
    """
    Download audio for a response.

    Returns (audio_bytes, content_type).
    Uses authenticated Storage download, never fetches a persisted URL.
    Raises HTTPException(502) if the recording is unavailable.
    """
    path = recording_path({"audio_storage_path": storage_path, "audio_url": public_url})
    content_type = "audio/webm"

    # Infer content-type from storage path extension
    if path:
        ext_map = {
            ".mp3":  "audio/mpeg",
            ".wav":  "audio/wav",
            ".webm": "audio/webm; codecs=opus",
            ".ogg":  "audio/ogg; codecs=opus",
            ".m4a":  "audio/mp4",
            ".flac": "audio/flac",
        }
        for ext, mime in ext_map.items():
            if path.lower().endswith(ext):
                content_type = mime
                break

        try:
            audio_bytes = await asyncio.to_thread(
                supabase_admin.storage.from_(BUCKET).download, path,
            )
            if isinstance(audio_bytes, bytes) and audio_bytes:
                return audio_bytes, content_type
        except Exception:
            logger.warning("[pronunciation] Private recording download unavailable")

    raise HTTPException(502, f"Không thể tải file audio cho response {response_id}.")


def _assessed_audio_seconds(
    sample: SelectedSample, *, extraction_succeeded: bool,
) -> Optional[float]:
    """Return the duration Azure actually received, not the source recording."""
    if not extraction_succeeded:
        return sample.duration_seconds
    start_s = sample.audio_start_s or 0.0
    if sample.audio_end_s is not None:
        return max(float(sample.audio_end_s) - float(start_s), 0.0)
    if sample.audio_start_s is not None and sample.duration_seconds is not None:
        return max(float(sample.duration_seconds) - float(start_s), 0.0)
    return sample.duration_seconds


def _prepare_assessment_audio(
    audio_bytes: bytes, content_type: str, sample: SelectedSample,
) -> tuple[bytes, str, Optional[float]]:
    """Trim/convert Part 2 audio while preserving truthful fallback metadata."""
    should_extract = (
        sample.audio_start_s is not None
        or sample.audio_end_s is not None
        or sample.part == 2
    )
    if not should_extract:
        return audio_bytes, content_type, sample.duration_seconds

    converted_audio = extract_audio_segment(
        audio_bytes, sample.audio_start_s, sample.audio_end_s,
    )
    if converted_audio == b"":
        logger.warning("[pronunciation] trimmed segment empty — skipping segment %s..%s", sample.audio_start_s, sample.audio_end_s)
        return b"", "audio/wav", 0.0
    extraction_succeeded = converted_audio is not audio_bytes
    if not extraction_succeeded:
        return audio_bytes, content_type, sample.duration_seconds
    return (
        converted_audio,
        "audio/wav",
        _assessed_audio_seconds(sample, extraction_succeeded=True),
    )


# ── Band adjustment helpers ───────────────────────────────────────────────────

def _round_band(value: float) -> float:
    """Round to nearest 0.5, clamp to [1.0, 9.0]. Mirrors sessions.py logic."""
    rounded = math.floor(value * 2 + 0.5) / 2
    return max(1.0, min(9.0, rounded))


def _compute_adjusted_band_p(
    band_p_original: float,
    pronunciation_score: float,
    fluency_score: Optional[float],
    reliability_label: str,
) -> float:
    """
    Post-hoc adjust the P criterion band using Azure pronunciation signals.

    Strategy: 40% dampened delta with cap based on transcript reliability.
      - Scale Azure 0–100 scores to IELTS 1–9 band scale.
      - Blend pronunciation + fluency equally when both are available.
      - Apply only 40% of the raw delta (dampening factor to prevent score shock).
      - Cap the total adjustment: ±0.5 (low) | ±0.75 (medium) | ±1.0 (high).
    """
    # Azure 0-100 → IELTS 1-9 linear scaling
    pron_band = 1.0 + (pronunciation_score / 100.0) * 8.0
    if fluency_score is not None:
        fluency_band = 1.0 + (fluency_score / 100.0) * 8.0
        pron_band = 0.5 * pron_band + 0.5 * fluency_band

    delta = pron_band - band_p_original

    # Max adjustment grows with transcript reliability
    max_delta = {"low": 0.5, "medium": 0.75}.get(reliability_label, 1.0)

    # 40% dampening — only partially trust the pronunciation signal
    adjustment = max(-max_delta, min(max_delta, delta * 0.4))

    return _round_band(band_p_original + adjustment)


def _compute_final_overall_band(
    band_fc: float,
    band_lr: float,
    band_gra: float,
    final_band_p: float,
) -> float:
    """Recompute overall band as a simple average of all 4 criteria."""
    return _round_band((band_fc + band_lr + band_gra + final_band_p) / 4.0)


# ── Cached pronunciation reconstruction ──────────────────────────────────────

def _parse_pron_payload(raw_payload: object) -> dict:
    if isinstance(raw_payload, dict):
        return raw_payload
    if isinstance(raw_payload, str) and raw_payload.strip():
        try:
            parsed = _json.loads(raw_payload)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def _is_completed_pron_row(row: dict) -> bool:
    return (
        row.get("pronunciation_status") == "completed"
        and row.get("pronunciation_score") is not None
    )


def _resolve_assessed_window(
    sample: SelectedSample,
    *,
    orig_audio_bytes: bytes,
    prepared_audio_bytes: bytes,
) -> tuple[str, Optional[float], Optional[float], str]:
    """Return truthful (assessed_scope, audio_start_s, audio_end_s, selection_reason)
    reflecting the audio Azure actually received (never claiming trimmed slice bounds
    when segment extraction fell back to the full recording)."""
    should_extract = (
        sample.audio_start_s is not None
        or sample.audio_end_s is not None
        or sample.part == 2
    )
    extraction_succeeded = should_extract and (prepared_audio_bytes is not orig_audio_bytes)
    if should_extract and extraction_succeeded and (
        sample.audio_start_s is not None or sample.audio_end_s is not None
    ):
        return "segment", sample.audio_start_s, sample.audio_end_s, sample.selection_reason
    if sample.audio_start_s is not None or sample.audio_end_s is not None:
        return (
            "full",
            None,
            None,
            f"Full Part {sample.part} answer (full recording used)",
        )
    return "full", None, None, sample.selection_reason


def _cached_sample_result(row: dict) -> dict:
    payload = _parse_pron_payload(row.get("pronunciation_payload"))
    sample_meta = payload.get("sample_meta") if isinstance(payload.get("sample_meta"), dict) else {}
    normalized = azure_pronunciation._normalize(payload) if payload.get("NBest") else {}
    if sample_meta.get("full_test_sample") is True:
        assessed_scope = sample_meta.get("assessed_scope")
        low_confidence = bool(sample_meta.get("low_confidence_sample", False))
        if assessed_scope == "segment":
            audio_start_s = sample_meta.get("audio_start_s")
            audio_end_s = sample_meta.get("audio_end_s")
            selection_reason = sample_meta.get("selection_reason") or "cached"
        elif assessed_scope == "full":
            audio_start_s = None
            audio_end_s = None
            selection_reason = sample_meta.get("selection_reason") or "cached"
        else:
            # Legacy unverified full-test cache: do not assert unverified slice bounds.
            audio_start_s = None
            audio_end_s = None
            selection_reason = "Cached full-test pronunciation"
    else:
        scope = row.get("pronunciation_sample_scope")
        audio_start_s = row.get("pronunciation_sample_start_s") if scope == "segment" else None
        audio_end_s = row.get("pronunciation_sample_end_s") if scope == "segment" else None
        if audio_start_s is None or audio_end_s is None:
            # Only a recorded segment window may claim bounds.
            audio_start_s = None
            audio_end_s = None
        selection_reason = "Reused from this answer's graded pronunciation"
        low_confidence = False
    return {
        "response_id":           row["id"],
        "pronunciation_score":   row.get("pronunciation_score"),
        "fluency_score":         row.get("pronunciation_fluency"),
        "accuracy_score":        row.get("pronunciation_accuracy"),
        "completeness_score":    row.get("pronunciation_completeness"),
        "prosody_score":         normalized.get("prosody_score"),
        "short_summary":         normalized.get("short_summary", []),
        "words":                 normalized.get("words", []),
        "selection_reason":      selection_reason,
        "duration_seconds":      row.get("duration_seconds"),
        "audio_start_s":         audio_start_s,
        "audio_end_s":           audio_end_s,
        "low_confidence_sample": low_confidence,
        "_cached": True,
    }


def _find_cached_part_row(part_rows: list[dict]) -> Optional[dict]:
    """Return an already-completed pronunciation row to reuse for this Part.

    SPK-FULLTEST-PRON-REUSE-1: a stored Full Test sample wins, otherwise the longest
    graded answer in the Part (ties by response id). It never depends on the Part 1/3
    selectors, which pick at random, so repeat calls on the same graded test return the same
    sample and aggregate. Azure is called only for a Part with no graded answer.
    """
    completed = [r for r in part_rows if _is_completed_pron_row(r)]
    if not completed:
        return None
    marked = []
    for row in completed:
        payload = _parse_pron_payload(row.get("pronunciation_payload"))
        meta = payload.get("sample_meta")
        if isinstance(meta, dict) and meta.get("full_test_sample") is True:
            marked.append(row)
    return min(marked or completed, key=_reuse_order_key)


def _reuse_order_key(row: dict) -> tuple[float, str]:
    """Longest answer first, then response id: a total, call-independent order."""
    value = row.get("duration_seconds")
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        duration = -1.0
    else:
        duration = float(value)
    return (-duration, str(row.get("id") or ""))


_FULL_PRON_BASE_SELECT = (
    "id, session_id, question_id, audio_storage_path, audio_url, duration_seconds, "
    "pronunciation_status, pronunciation_score, pronunciation_fluency, "
    "pronunciation_accuracy, pronunciation_completeness, pronunciation_payload, "
    "final_band_p, overall_band, final_overall_band, feedback, transcript_reliability"
)
_FULL_PRON_EXTENDED_SELECT = (
    _FULL_PRON_BASE_SELECT
    + ", pronunciation_sample_scope, pronunciation_sample_start_s, pronunciation_sample_end_s"
)


def _load_full_test_responses(session_ids: list[str]) -> list[dict]:
    """Fetch full-test responses, including migration-502 sample window columns when available."""
    try:
        res = (
            supabase_admin.table("responses")
            .select(_FULL_PRON_EXTENDED_SELECT)
            .in_("session_id", session_ids)
            .execute()
        )
        return res.data or []
    except Exception as exc:
        err_msg = str(exc).lower()
        if "pronunciation_sample" in err_msg and ("does not exist" in err_msg or "column" in err_msg):
            res = (
                supabase_admin.table("responses")
                .select(_FULL_PRON_BASE_SELECT)
                .in_("session_id", session_ids)
                .execute()
            )
            return res.data or []
        raise


def _expected_session_bands(
    session_rows: list[dict],
    followup_question_ids: set[str] | None = None,
) -> dict[str, Optional[float]]:
    """Mirror sessions._compute_session_bands using in-memory rows to detect stale aggregates."""
    excluded = {str(qid) for qid in (followup_question_ids or ())}
    fc_vals, lr_vals, gra_vals, p_vals, r_bands = [], [], [], [], []
    for row in session_rows:
        if row.get("question_type") == "followup":
            continue
        if excluded and str(row.get("question_id") or "") in excluded:
            continue
        final_ob = row.get("final_overall_band")
        ob = final_ob if final_ob is not None else row.get("overall_band")
        if ob is not None:
            try:
                r_bands.append(float(ob))
            except (TypeError, ValueError):
                pass

        fb = _parse_pron_payload(row.get("feedback"))
        if not fb:
            continue
        for vals, key in ((fc_vals, "band_fc"), (lr_vals, "band_lr"), (gra_vals, "band_gra")):
            v = fb.get(key)
            if v is not None:
                try:
                    vals.append(float(v))
                except (TypeError, ValueError):
                    pass

        final_p = row.get("final_band_p")
        if final_p is not None:
            try:
                p_vals.append(float(final_p))
            except (TypeError, ValueError):
                pass
        else:
            v = fb.get("band_p")
            if v is not None:
                try:
                    p_vals.append(float(v))
                except (TypeError, ValueError):
                    pass

    criteria_bands = {
        "band_fc":  _round_band(sum(fc_vals)  / len(fc_vals))  if fc_vals  else None,
        "band_lr":  _round_band(sum(lr_vals)  / len(lr_vals))  if lr_vals  else None,
        "band_gra": _round_band(sum(gra_vals) / len(gra_vals)) if gra_vals else None,
        "band_p":   _round_band(sum(p_vals)   / len(p_vals))   if p_vals   else None,
    }
    scored = [v for v in criteria_bands.values() if v is not None]
    overall_band = (
        _round_band(sum(scored) / len(scored)) if scored
        else (_round_band(sum(r_bands) / len(r_bands)) if r_bands else None)
    )
    return {"overall_band": overall_band, **criteria_bands}


# ── Shared DB upsert helper ────────────────────────────────────────────────────

def _upsert_pronunciation(response_id: str, result: dict, extra: Optional[dict] = None) -> None:
    """Write pronunciation scores to the responses row. Non-fatal on failure."""
    payload = {
        "pronunciation_score":        result.get("pronunciation_score"),
        "pronunciation_fluency":      result.get("fluency_score"),
        "pronunciation_accuracy":     result.get("accuracy_score"),
        "pronunciation_completeness": result.get("completeness_score"),
        "pronunciation_status":       "completed",
        "pronunciation_provider":     "azure",
        "pronunciation_locale":       "en-US",
        "pronunciation_payload":      _json.dumps(
            {**(result.get("raw_payload") or {}), **(extra or {})},
            ensure_ascii=False,
        ),
    }
    try:
        supabase_admin.table("responses").update(payload).eq("id", response_id).execute()
        logger.info("[pronunciation] DB updated for response=%s", response_id)
    except Exception as e:
        logger.warning("[pronunciation] DB update failed (non-fatal): %s", e)


# ── POST /sessions/{session_id}/pronunciation/full ────────────────────────────

def _write_final_band_p_sync(response_id: str, adj: float) -> None:
    """Write ``responses.final_band_p`` once (run via ``asyncio.to_thread``)."""
    supabase_admin.table("responses").update(
        {"final_band_p": adj}
    ).eq("id", response_id).execute()


@router.post("/sessions/{session_id}/pronunciation/full")
async def assess_full_test_pronunciation(
    session_id: str,
    body: FullPronRequest = FullPronRequest(),
    authorization: str | None = Header(default=None),
):
    """
    Assess pronunciation for a full-test session by selecting one representative
    sample from each of Parts 1, 2, and 3.

    Full-test mode spreads responses across 3 separate sessions (one per part).
    Pass the other session IDs via the JSON body as extra_session_ids.

    Selection rules:
      - Part 1: prefer duration >= 12s; random among qualifiers; longest fallback
      - Part 2: longest response; segment [10s–45s] / middle-third / full with flag
      - Part 3: prefer duration >= 15s; random among qualifiers; longest fallback

    Returns:
        session_id, overall_pron_score (average of available samples),
        samples: {part1, part2, part3} — each with scores + metadata
    """
    # ── 1. Auth + ownership for ALL sessions ─────────────────────────────────
    auth_user = await get_supabase_user(authorization)
    user_id   = auth_user["id"]

    all_session_ids = list({session_id} | set(body.extra_session_ids))

    try:
        s_res = (
            await asyncio.to_thread(lambda: supabase_admin.table("sessions")
            .select("id, mode, class_assignment_item_id, sitting_id")
            .in_("id", all_session_ids)
            .eq("user_id", user_id)
            .execute())
        )
    except Exception as e:
        logger.error("[pronunciation] full-test session lookup failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải session. Vui lòng thử lại.") from None

    owned = {r["id"]: r for r in (s_res.data or [])}
    found_ids = set(owned)
    if session_id not in found_ids:
        raise HTTPException(404, "Session không tồn tại hoặc không có quyền truy cập")
    sitting_ids = sorted(
        {str(r["sitting_id"]) for r in owned.values() if r.get("sitting_id")}
    )
    if sitting_ids:
        from services import mock_exam_service
        if await asyncio.to_thread(mock_exam_service.sealed_sitting_ids, sitting_ids):
            raise HTTPException(409, "Kết quả thi thử chưa công bố.")
    await asyncio.to_thread(lambda: require_speaking_entitlement(user_id, owned[session_id]))

    # ── 2. Load responses from ALL sessions + questions (join in Python) ──────
    try:
        all_responses = await asyncio.to_thread(_load_full_test_responses, list(found_ids))
    except Exception as e:
        logger.error("[pronunciation] full-test responses lookup failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải các câu trả lời. Vui lòng thử lại.") from None

    # Fetch questions to get part numbers
    question_ids = list({r["question_id"] for r in all_responses if r.get("question_id")})
    part_by_qid: dict[str, int] = {}
    followup_question_ids: set[str] = set()

    if question_ids:
        try:
            q_res = (
                await asyncio.to_thread(lambda: supabase_admin.table("questions")
                .select("id, part, question_type")
                .in_("id", question_ids)
                .execute())
            )
            for q in (q_res.data or []):
                if q.get("question_type") == "followup":
                    followup_question_ids.add(str(q["id"]))
                else:
                    part_by_qid[q["id"]] = q["part"]
        except Exception as e:
            logger.warning("[pronunciation/full] Failed to load questions: %s", e)

    # Group responses by part, keep only those with audio
    by_part: dict[int, list[dict]] = {1: [], 2: [], 3: []}
    for r in all_responses:
        if not r.get("audio_storage_path") and not r.get("audio_url"):
            continue
        part = part_by_qid.get(r.get("question_id", ""), 0)
        if part in by_part:
            by_part[part].append(r)

    print(
        f"[PRON/full] sessions={all_session_ids}  "
        f"part1={len(by_part[1])} part2={len(by_part[2])} part3={len(by_part[3])}",
        flush=True,
    )

    if not any(by_part.values()):
        raise HTTPException(422, "Session này chưa có câu trả lời nào có audio để đánh giá.")

    # ── 3. Resolve cached samples first, select missing parts ───────────────
    cached_rows: dict[str, tuple[Optional[SelectedSample], Optional[dict]]] = {}
    samples: dict[str, Optional[SelectedSample]] = {}
    selectors = {1: select_part1_sample, 2: select_part2_sample, 3: select_part3_sample}
    for part_num in (1, 2, 3):
        part_key = f"part{part_num}"
        selected = selectors[part_num](by_part[part_num])
        cached = _find_cached_part_row(by_part[part_num])
        cached_rows[part_key] = (selected, cached)
        samples[part_key] = selected

    needs_ai = any(
        selected is not None and cached is None
        for selected, cached in cached_rows.values()
    )
    if needs_ai:
        from services.rate_limit import enforce_ai_kill_switch
        enforce_ai_kill_switch("pronunciation")

    # ── 4. Assess missing samples concurrently; reuse stored results for cached ones
    results: dict[str, Optional[dict]] = {part_key: None for part_key in samples}
    assessed_any = False

    async def _assess_one_part(part_key: str, sample):
        print(
            f"[PRON/full] {part_key}: response={sample.response_id}  "
            f"dur={sample.duration_seconds}s  start={sample.audio_start_s}  end={sample.audio_end_s}  "
            f"reason={sample.selection_reason!r}",
            flush=True,
        )

        resp = next(
            (r for r in all_responses if r["id"] == sample.response_id), None
        )
        if resp is None:
            return None, False

        try:
            audio_bytes, content_type = await _download_audio_bytes(
                resp.get("audio_storage_path"),
                resp.get("audio_url"),
                sample.response_id,
            )
        except HTTPException as e:
            logger.warning("[pronunciation/full] %s download failed: %s", part_key, e.detail)
            return None, False

        # Extract segment for Part 2 (also converts to WAV) off the event loop
        # so sibling parts do not block each other.
        orig_audio_bytes = audio_bytes
        audio_bytes, content_type, assessed_audio_seconds = await asyncio.to_thread(
            _prepare_assessment_audio, audio_bytes, content_type, sample,
        )
        if not audio_bytes:
            logger.warning(
                "[pronunciation/full] %s trimmed segment empty — skipping Azure assessment",
                part_key,
            )
            return None, False
        actual_scope, actual_start_s, actual_end_s, actual_reason = _resolve_assessed_window(
            sample, orig_audio_bytes=orig_audio_bytes, prepared_audio_bytes=audio_bytes,
        )

        try:
            result = await azure_pronunciation.assess_pronunciation(
                audio_bytes=audio_bytes,
                content_type=content_type,
                locale="en-US",
                reference_text="",
                usage_user_id=user_id,
                usage_session_id=session_id,
                usage_resource_type="response",
                usage_resource_id=sample.response_id,
                audio_seconds=assessed_audio_seconds,
            )
        except (ValueError, RuntimeError, httpx.HTTPError) as e:
            logger.warning("[pronunciation/full] %s Azure error: %s", part_key, e)
            return None, False

        sample_meta = {
            "full_test_sample":    True,
            "assessed_scope":      actual_scope,
            "part":                sample.part,
            "selection_reason":    actual_reason,
            "audio_start_s":       actual_start_s,
            "audio_end_s":         actual_end_s,
            "low_confidence_sample": sample.low_confidence_sample,
        }
        await asyncio.to_thread(
            _upsert_pronunciation, sample.response_id, result, extra={"sample_meta": sample_meta},
        )
        return {
            "response_id":         sample.response_id,
            "pronunciation_score": result.get("pronunciation_score"),
            "fluency_score":       result.get("fluency_score"),
            "accuracy_score":      result.get("accuracy_score"),
            "completeness_score":  result.get("completeness_score"),
            "prosody_score":       result.get("prosody_score"),
            "short_summary":       result.get("short_summary", []),
            "words":               result.get("words", []),
            "selection_reason":    actual_reason,
            "duration_seconds":    sample.duration_seconds,
            "audio_start_s":       actual_start_s,
            "audio_end_s":         actual_end_s,
            "low_confidence_sample": sample.low_confidence_sample,
        }, True

    pending: list[tuple[str, object]] = []
    for part_key, sample in samples.items():
        _selected, cached = cached_rows[part_key]
        if cached is not None:
            print(
                f"[PRON/full] {part_key}: cache HIT response={cached['id']} "
                f"(skipping Azure)",
                flush=True,
            )
            results[part_key] = _cached_sample_result(cached)
            continue

        if sample is None:
            print(f"[PRON/full] {part_key}: no responses available — skipping", flush=True)
            results[part_key] = None
            continue

        pending.append((part_key, _assess_one_part(part_key, sample)))

    if pending:
        outcomes = await asyncio.gather(
            *(coro for _pk, coro in pending),
            return_exceptions=True,
        )
        # Propagate CancelledError immediately; for any other exception wait
        # until all sibling parts finished saving, then re-raise in part order.
        first_error: Optional[BaseException] = None
        for (part_key, _coro), outcome in zip(pending, outcomes):
            if isinstance(outcome, asyncio.CancelledError):
                raise outcome
            if isinstance(outcome, BaseException):
                if first_error is None:
                    first_error = outcome
                continue
            part_result, did_assess = outcome
            results[part_key] = part_result
            if did_assess:
                assessed_any = True
        if first_error is not None:
            raise first_error

    # ── 5. Compute overall score (average of available pron scores) ──────────
    pron_scores = [
        r["pronunciation_score"]
        for r in results.values()
        if r is not None and r.get("pronunciation_score") is not None
    ]
    overall = round(sum(pron_scores) / len(pron_scores), 1) if pron_scores else None

    # Aggregate confidence from overall pronunciation score
    overall_confidence: Optional[str] = None
    if overall is not None:
        if overall < 35:
            overall_confidence = "low"
        elif overall >= 65:
            overall_confidence = "high"
        else:
            overall_confidence = "medium"

    # ── 5b. Compute aggregate final_band_p across all sampled responses ──────
    # Load band_p and reliability from each sampled response's feedback JSON.
    # Apply the same dampened-delta logic; average the final_band_p values.
    agg_final_band_p:       Optional[float] = None
    agg_final_overall_band: Optional[float] = None

    if overall is not None:
        sampled_response_ids = [
            r["response_id"] for r in results.values()
            if r is not None and r.get("response_id")
        ]
        if sampled_response_ids:
            try:
                fb_res = (
                    await asyncio.to_thread(lambda: supabase_admin.table("responses")
                    .select("id, feedback, overall_band, transcript_reliability, duration_seconds, final_band_p")
                    .in_("id", sampled_response_ids)
                    .execute())
                )
                fb_rows = {row["id"]: row for row in (fb_res.data or [])}

                adjusted_p_values: list[float] = []
                fc_vals, lr_vals, gra_vals = [], [], []
                wrote_band_p = False

                for part_key, r in results.items():
                    if r is None:
                        continue
                    rid = r.get("response_id")
                    if not rid or rid not in fb_rows:
                        continue
                    row      = fb_rows[rid]
                    rel      = row.get("transcript_reliability") or "high"
                    pron_s   = r.get("pronunciation_score")
                    flu_s    = r.get("fluency_score")

                    raw_fb = row.get("feedback")
                    if raw_fb and pron_s is not None:
                        try:
                            fb_obj = _json.loads(raw_fb) if isinstance(raw_fb, str) else raw_fb
                            bp = fb_obj.get("band_p")
                            if bp is not None:
                                adj = _compute_adjusted_band_p(float(bp), pron_s, flu_s, rel)
                                adjusted_p_values.append(adj)
                                # Persist final_band_p only when newly assessed or missing.
                                if not r.get("_cached") or row.get("final_band_p") is None:
                                    try:
                                        try:
                                            await asyncio.to_thread(_write_final_band_p_sync, rid, adj)
                                        except httpx.TimeoutException:
                                            raise
                                        except Exception:
                                            await asyncio.to_thread(_write_final_band_p_sync, rid, adj)
                                        wrote_band_p = True
                                        for mem_row in all_responses:
                                            if mem_row.get("id") == rid:
                                                mem_row["final_band_p"] = adj
                                    except Exception as _we:
                                        logger.warning(
                                            "[pronunciation/full] write final_band_p failed response=%s: %s",
                                            rid, _we,
                                        )
                                if fb_obj.get("band_fc") is not None:
                                    fc_vals.append(float(fb_obj["band_fc"]))
                                if fb_obj.get("band_lr") is not None:
                                    lr_vals.append(float(fb_obj["band_lr"]))
                                if fb_obj.get("band_gra") is not None:
                                    gra_vals.append(float(fb_obj["band_gra"]))
                        except Exception as _pe:
                            logger.warning(
                                "[pronunciation/full] agg P sample skipped response=%s "
                                "(bad feedback JSON / non-numeric band): %s",
                                rid, _pe,
                            )

                if adjusted_p_values:
                    agg_final_band_p = _round_band(sum(adjusted_p_values) / len(adjusted_p_values))
                    if fc_vals and lr_vals and gra_vals:
                        avg_fc  = sum(fc_vals)  / len(fc_vals)
                        avg_lr  = sum(lr_vals)  / len(lr_vals)
                        avg_gra = sum(gra_vals) / len(gra_vals)
                        agg_final_overall_band = _compute_final_overall_band(
                            avg_fc, avg_lr, avg_gra, agg_final_band_p
                        )
                    logger.info(
                        "[pronunciation/full] agg_final_band_p=%.1f  agg_final_overall=%.1f",
                        agg_final_band_p or 0,
                        agg_final_overall_band or 0,
                    )

                    # Re-aggregate each completed session when newly assessed/updated or when
                    # stored session aggregates are still out of sync (e.g. a previous
                    # non-fatal update_session_bands failure).
                    for _sid in found_ids:
                        try:
                            _s_check = (
                                await asyncio.to_thread(lambda: supabase_admin.table("sessions")
                                .select("status, overall_band, band_p")
                                .eq("id", _sid)
                                .limit(1)
                                .execute())
                            )
                            _s_data = (_s_check.data or [{}])[0]
                            if _s_data.get("status") == "completed":
                                _expected = _expected_session_bands(
                                    [r for r in all_responses if r.get("session_id") == _sid],
                                    followup_question_ids=followup_question_ids,
                                )
                                _bands_stale = (
                                    (
                                        _expected["band_p"] is not None
                                        and _s_data.get("band_p") != _expected["band_p"]
                                    )
                                    or (
                                        _expected["overall_band"] is not None
                                        and _s_data.get("overall_band") != _expected["overall_band"]
                                    )
                                )
                                if assessed_any or wrote_band_p or _bands_stale:
                                    await asyncio.to_thread(lambda: update_session_bands(_sid))
                        except Exception as _se:
                            logger.warning(
                                "[pronunciation/full] session re-aggregate failed session=%s (non-fatal): %s",
                                _sid, _se,
                            )

            except Exception as e:
                logger.warning("[pronunciation/full] aggregate band adjustment failed (non-fatal): %s", e)

    # Read back the canonical session-level overall_band now that update_session_bands
    # has written it.  This is the authoritative value; agg_final_overall_band is an
    # intermediate per-response artifact and must not be presented as session truth.
    session_overall_band: Optional[float] = None
    try:
        _s_row = (
            await asyncio.to_thread(lambda: supabase_admin.table("sessions")
            .select("overall_band")
            .eq("id", session_id)
            .limit(1)
            .execute())
        )
        _val = (_s_row.data or [{}])[0].get("overall_band")
        if _val is not None:
            session_overall_band = float(_val)
    except Exception as _re:
        logger.warning("[pronunciation/full] failed to read back session overall_band (non-fatal): %s", _re)

    public_samples = {
        k: ({sk: sv for sk, sv in v.items() if sk != "_cached"} if v is not None else None)
        for k, v in results.items()
    }

    print(
        f"[PRON/full] done  session={session_id}  "
        f"overall={overall}  confidence={overall_confidence}  samples_assessed={len(pron_scores)}/3  "
        f"final_band_p={agg_final_band_p}  session_overall_band={session_overall_band}  "
        f"assessed_any={assessed_any}",
        flush=True,
    )

    return {
        "session_id":              session_id,
        "overall_pron_score":      overall,
        "overall_confidence":      overall_confidence,
        "samples_assessed":        len(pron_scores),
        "provider":                "azure",
        "locale":                  "en-US",
        "final_band_p":            agg_final_band_p,
        # Canonical session-level truth: sourced from sessions.overall_band after
        # update_session_bands() has run.  final_overall_band (per-response intermediate)
        # is intentionally not returned here to avoid ambiguity at session scope.
        "overall_band":            session_overall_band,
        "samples": {
            "part1": public_samples.get("part1"),
            "part2": public_samples.get("part2"),
            "part3": public_samples.get("part3"),
        },
    }
