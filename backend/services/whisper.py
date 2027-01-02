"""
services/whisper.py — Speech-to-text via OpenAI Whisper API

Usage:
    from services.whisper import transcribe_audio, transcribe_from_url

    # From a local file:
    result = await transcribe_audio("path/to/recording.mp3")

    # From a Supabase Storage public URL:
    result = await transcribe_from_url("https://...supabase.co/storage/v1/object/public/...")

    Returns:
        {
            "transcript":        "The candidate's spoken text",
            "duration_seconds":  42.1,
            "language":          "en",
            "confidence":        0.95,   # estimated from avg_logprob of segments
            "transcript_model":  "whisper-1",
            "segments":          [{"start":0.0,"end":3.2,"text":"...","avg_logprob":-0.18,"no_speech_prob":0.01}],
        }

Test:
    python -c "
    import asyncio
    from services.whisper import transcribe_audio
    print(asyncio.run(transcribe_audio('test.mp3')))
    "
"""

import asyncio
import contextlib
import contextvars
from dataclasses import dataclass
import functools
import inspect
import io
import logging
import math
import os
import subprocess
import tempfile
import time
import uuid

import httpx
from openai import (
    APIConnectionError,
    APIStatusError,
    APITimeoutError,
    AsyncOpenAI,
    InternalServerError,
    RateLimitError,
)

from config import settings
from services.io_threads import run_cpu_heavy
from services.model_retirement import ModelRetiredError, guard_model
from services.speaking_submission import (
    STT_ATTEMPT_TIMEOUT_SECONDS,
    STT_MAX_ATTEMPTS,
    STT_TOTAL_TIMEOUT_SECONDS,
)

logger = logging.getLogger(__name__)


class UnknownSTTModelError(ValueError):
    """Raised when an STT model is not present in ``STT_CAPABILITIES``."""


@dataclass(frozen=True)
class STTCapability:
    response_format: str
    language_param: str  # "language" (str) | "languages" (list[str])
    supports_prompt: bool
    supports_timestamp_granularities: bool
    supports_segments: bool
    supports_include_logprobs: bool
    note: str


# Canonical per-model STT capability table (AUDIODEPR-0051 / Mục 998 · D-1282).
# Keep `include` (logprobs) disabled for `gpt-transcribe` until live probe T001
# resolves the mismatch between the OpenAI docs and SDK docstring.
STT_CAPABILITIES: dict[str, STTCapability] = {
    "whisper-1": STTCapability(
        response_format="verbose_json",
        language_param="language",
        supports_prompt=True,
        supports_timestamp_granularities=True,
        supports_segments=True,
        supports_include_logprobs=False,
        note="đã kiểm trên production",
    ),
    "gpt-transcribe": STTCapability(
        response_format="json",
        language_param="languages",
        supports_prompt=True,
        supports_timestamp_granularities=False,
        supports_segments=False,
        supports_include_logprobs=False,
        note="theo tài liệu, chưa thăm dò (T001)",
    ),
    "gpt-4o-transcribe": STTCapability(
        response_format="json",
        language_param="language",
        supports_prompt=True,
        supports_timestamp_granularities=False,
        supports_segments=False,
        supports_include_logprobs=False,
        note="theo tài liệu, chưa thăm dò",
    ),
    "gpt-4o-mini-transcribe": STTCapability(
        response_format="json",
        language_param="language",
        supports_prompt=True,
        supports_timestamp_granularities=False,
        supports_segments=False,
        supports_include_logprobs=False,
        note="theo tài liệu, chưa thăm dò",
    ),
}


def _capability_for(model: str) -> STTCapability | None:
    return STT_CAPABILITIES.get((model or "").strip().lower())


def _guard_stt_model(model: str) -> STTCapability:
    try:
        guard_model(model)
    except ModelRetiredError:
        logger.error("[stt] config_invalid model=%s", model)
        raise
    cap = _capability_for(model)
    if cap is None:
        logger.error("[stt] config_invalid model=%s", model)
        raise UnknownSTTModelError(f"Unsupported STT model: {model}")
    return cap


_invalid_fallback_logged: set[tuple[str, str]] = set()


def _stt_model() -> str:
    """The configured STT model (audit 2026-07-02, finding #5). Default whisper-1."""
    return (getattr(settings, "WHISPER_STT_MODEL", "") or "whisper-1").strip()


def _fallback_stt_model() -> str:
    """Optional single-shot fallback STT model (default empty = disabled)."""
    return (getattr(settings, "STT_FALLBACK_MODEL", "") or "").strip()


def _error_code_for_stt(exc: Exception) -> str:
    if isinstance(exc, APIStatusError):
        return f"http_{exc.status_code}"
    if isinstance(exc, (APITimeoutError, TimeoutError, asyncio.TimeoutError)):
        return "timeout"
    if isinstance(exc, APIConnectionError):
        return "connection_error"
    return type(exc).__name__


def _should_fallback_stt(exc: BaseException) -> bool:
    """Fallback once on transient 5xx / timeout / connection errors; never on 4xx or config errors.

    Mục 973 Bản 1.5 (D-1753): 408 and 429 always retry the PRIMARY model, never fallback.
    """
    if isinstance(exc, (ModelRetiredError, UnknownSTTModelError, ValueError)):
        return False
    if isinstance(exc, APIStatusError):
        return exc.status_code >= 500
    return isinstance(
        exc,
        (
            APITimeoutError,
            APIConnectionError,
            InternalServerError,
            httpx.TimeoutException,
            httpx.TransportError,
            TimeoutError,
            asyncio.TimeoutError,
        ),
    )


_word_timestamps_warned = False


def _warn_word_timestamps_ignored_once(model: str) -> None:
    """FR-005: one warning per process when the word-timestamp flag cannot apply."""
    global _word_timestamps_warned
    if _word_timestamps_warned:
        return
    _word_timestamps_warned = True
    logger.warning("[stt] word_timestamps_ignored model=%s", model)


def _resolve_usable_fallback(primary_model: str) -> tuple[str, STTCapability] | None:
    """Return ``(model, cap)`` only when ``STT_FALLBACK_MODEL`` is genuinely usable.

    Must be non-empty, different from ``primary_model``, registered in
    ``STT_CAPABILITIES``, and not retired. When configured but unusable, logs
    ``[stt] fallback_config_invalid`` once and the primary model is retried instead.
    """
    fallback_model = _fallback_stt_model()
    if not fallback_model:
        return None
    if fallback_model == primary_model:
        reason = "same_as_primary"
    else:
        try:
            return fallback_model, _guard_stt_model(fallback_model)
        except Exception as exc:
            reason = str(exc)
    key = (primary_model, fallback_model)
    if key not in _invalid_fallback_logged:
        _invalid_fallback_logged.add(key)
        logger.error(
            "[stt] fallback_config_invalid primary=%s fallback=%s reason=%s",
            primary_model, fallback_model, reason,
        )
    return None


async def _run_stt_with_fallback(
    client,
    primary_model: str,
    primary_cap: STTCapability,
    file_factory,
    *,
    want_words: bool,
    probe_duration_fn,
    attempt_timeout_seconds: float | None = None,
    total_timeout_seconds: float | None = None,
    max_attempts: int | None = None,
) -> tuple[str, STTCapability, object, bool, float, list[dict]]:
    """Run STT under the unified Mục 973 Bản 1.5 (D-1753) budget & fallback rules.

    - Max 2 attempts, 40s per attempt, 75s total (overridable via ``stt_budget`` /
      ``_effective_stt_budget``; callers pass the remaining 160s request budget).
    - Timeout / 5xx / network error: call ``STT_FALLBACK_MODEL`` if usable, else
      retry primary. 408 and 429 ALWAYS retry primary. Other 4xx / config errors
      stop immediately.
    - Usage ledger (Mục 998): when ``STT_FALLBACK_MODEL`` is configured, every
      attempt (failed ones with ``audio_seconds=0.0``) is attached to
      ``exc.stt_attempts``; when unset, failed calls leave no ledger row.
    - Logs ``[stt] attempts=... durations_ms=... outcome=...`` on every path.
    - ``max_retries=0`` lives on the client (no ``with_options`` calls).
    """
    att_to, tot_to, max_att = _effective_stt_budget(
        STT_ATTEMPT_TIMEOUT_SECONDS if attempt_timeout_seconds is None else attempt_timeout_seconds,
        STT_TOTAL_TIMEOUT_SECONDS if total_timeout_seconds is None else total_timeout_seconds,
        STT_MAX_ATTEMPTS if max_attempts is None else max_attempts,
    )
    attempts_allowed = max(1, int(max_att))
    fallback_model = _fallback_stt_model()
    use_fallback_budget = bool(fallback_model)
    usable_fallback = _resolve_usable_fallback(primary_model) if use_fallback_budget else None

    start_mono = time.monotonic()
    total_deadline_mono = start_mono + max(0.0, tot_to)
    attempts: list[dict] = []
    durations_ms: list[int] = []

    cur_model, cur_cap = primary_model, primary_cap
    for attempt_idx in range(1, attempts_allowed + 1):
        remaining = total_deadline_mono - time.monotonic()
        if remaining <= 0:
            logger.warning(
                "[stt] attempts=%d durations_ms=%s outcome=error error_type=TotalBudgetExhausted",
                len(durations_ms), durations_ms,
            )
            err = TimeoutError("STT total budget exhausted")
            if use_fallback_budget and attempts:
                setattr(err, "stt_attempts", attempts)
            raise err
        per_call = min(float(att_to), remaining)
        use_words = want_words and cur_cap.supports_timestamp_granularities
        if want_words and not use_words:
            _warn_word_timestamps_ignored_once(cur_model)
        kwargs = _build_transcription_kwargs(cur_model, file_factory(), want_words=use_words)
        started = time.monotonic()
        try:
            resp = await asyncio.wait_for(
                client.audio.transcriptions.create(**kwargs, timeout=per_call),
                timeout=per_call,
            )
        except Exception as exc:
            elapsed_ms = int((time.monotonic() - started) * 1000)
            durations_ms.append(elapsed_ms)
            attempts.append({
                "model": cur_model,
                "status": "error",
                "error_code": _error_code_for_stt(exc),
                "latency_ms": elapsed_ms,
                "audio_seconds": 0.0,
            })
            is_408_or_429 = isinstance(exc, APIStatusError) and exc.status_code in (408, 429)
            retryable = is_408_or_429 or _should_fallback_stt(exc) or _is_retryable_stt_error(exc)
            budget_left = total_deadline_mono - time.monotonic()
            can_retry = attempt_idx < attempts_allowed and retryable and budget_left > 0
            if not can_retry:
                if attempt_idx < attempts_allowed and retryable and usable_fallback is not None and budget_left <= 0:
                    logger.error(
                        "[stt] fallback_skipped primary=%s fallback=%s reason=deadline_exhausted",
                        primary_model, usable_fallback[0],
                    )
                logger.warning(
                    "[stt] attempts=%d durations_ms=%s outcome=error error_type=%s",
                    len(durations_ms), durations_ms, type(exc).__name__,
                )
                if use_fallback_budget:
                    setattr(exc, "stt_attempts", attempts)
                raise
            if not is_408_or_429 and _should_fallback_stt(exc) and usable_fallback is not None and cur_model == primary_model:
                fb_model, fb_cap = usable_fallback
                logger.warning(
                    "[stt] fallback_attempt primary=%s fallback=%s error=%s",
                    primary_model, fb_model, _error_code_for_stt(exc),
                )
                cur_model, cur_cap = fb_model, fb_cap
            else:
                cur_model, cur_cap = primary_model, primary_cap
            continue

        elapsed_ms = int((time.monotonic() - started) * 1000)
        durations_ms.append(elapsed_ms)
        dur: float = getattr(resp, "duration", 0.0) or 0.0
        if dur <= 0:
            # ffprobe is a blocking subprocess: keep it off the event loop and
            # bounded by the remaining STT total budget.
            remaining = total_deadline_mono - time.monotonic()
            if remaining <= 0:
                logger.warning(
                    "[stt] probe_duration_skipped model=%s reason=deadline_exhausted",
                    cur_model,
                )
                dur = 0.0
            else:
                try:
                    if "deadline_mono" in inspect.signature(probe_duration_fn).parameters:
                        probe_call = functools.partial(
                            probe_duration_fn, cur_model, deadline_mono=total_deadline_mono
                        )
                    else:
                        probe_call = functools.partial(probe_duration_fn, cur_model)
                    dur = await asyncio.wait_for(
                        run_cpu_heavy(probe_call),
                        timeout=max(0.0, remaining),
                    )
                except TimeoutError:
                    logger.warning(
                        "[stt] probe_duration_timeout model=%s remaining_s=%.3f",
                        cur_model, max(0.0, remaining),
                    )
                    dur = 0.0
        dur_rounded = round(dur, 2)
        attempts.append({
            "model": cur_model,
            "status": "success",
            "error_code": None,
            "latency_ms": elapsed_ms,
            "audio_seconds": dur_rounded,
        })
        logger.info("[stt] attempts=%d durations_ms=%s outcome=ok", len(durations_ms), durations_ms)
        return cur_model, cur_cap, resp, use_words, dur_rounded, attempts

    raise TimeoutError("STT total budget exhausted")


def record_stt_usage_attempts(
    ai_usage_logger,
    *,
    attempts: list[dict],
    user_id: str | None,
    session_id: str | None,
    operation: str,
    resource_type: str,
    resource_id: str | None,
    fallback_model: str | None = None,
    fallback_audio_seconds: float = 0.0,
    fallback_latency_ms: int | None = None,
) -> None:
    """Schedule one AI usage ledger row per STT attempt (no grading_events writes).

    Failed primary attempts always record ``audio_seconds=0.0`` (zero cost) and
    ``status="error"`` with ``error_code`` so one recording is never billed twice.
    """
    # A paid call is always recorded; a result without its model name is logged
    # by the caller and lands here as "unknown" (unpriced), never dropped.
    rows = attempts or [{
        "model": fallback_model or "unknown",
        "status": "success",
        "error_code": None,
        "latency_ms": fallback_latency_ms,
        "audio_seconds": fallback_audio_seconds,
    }]
    for att in rows:
        is_error = att.get("status") == "error"
        extra: dict = {
            "feature": "speaking_stt",
            "operation": operation,
            "resource_type": resource_type,
            "resource_id": resource_id,
        }
        if att.get("latency_ms") is not None:
            extra["latency_ms"] = att["latency_ms"]
        if is_error:
            extra["status"] = "error"
            if att.get("error_code"):
                extra["error_code"] = att["error_code"]
        ai_usage_logger.schedule_usage_log(ai_usage_logger.log_whisper_async(
            user_id=user_id,
            session_id=session_id,
            model=att["model"],
            audio_seconds=0.0 if is_error else float(att.get("audio_seconds") or 0.0),
            **extra,
        ))


def _response_format_for(model: str) -> str:
    """Return the configured response format from ``STT_CAPABILITIES``."""
    cap = _capability_for(model)
    if cap is None:
        raise UnknownSTTModelError(f"Unsupported STT model: {model}")
    return cap.response_format


def _build_transcription_kwargs(
    model: str,
    file_arg,
    *,
    want_words: bool = False,
) -> dict:
    """Build OpenAI ``audio.transcriptions.create`` kwargs from ``STT_CAPABILITIES``."""
    cap = _capability_for(model)
    if cap is None:
        raise UnknownSTTModelError(f"Unsupported STT model: {model}")
    kwargs: dict = {
        "model": model,
        "file": file_arg,
        "response_format": cap.response_format,
    }
    if cap.language_param == "languages":
        kwargs["languages"] = ["en"]
    else:
        kwargs["language"] = "en"
    if cap.supports_prompt:
        kwargs["prompt"] = _VERBATIM_PROMPT
    if want_words and cap.supports_timestamp_granularities:
        kwargs["timestamp_granularities"] = ["segment", "word"]
    return kwargs


def _parse_last_pts_seconds(raw_stdout: str) -> float:
    last_val = 0.0
    for line in raw_stdout.splitlines():
        token = line.strip().rstrip(",")
        if not token or token.upper() == "N/A":
            continue
        try:
            val = float(token)
        except ValueError:
            continue
        if math.isfinite(val) and val > last_val:
            last_val = val
    return round(last_val, 2) if last_val > 0 else 0.0


def _probe_duration_seconds(
    *,
    audio_bytes: bytes | None = None,
    path: str | None = None,
    model: str | None = None,
    deadline_mono: float | None = None,
) -> float:
    """Best-effort audio duration via ffprobe (bytes over stdin, or a file path).

    Chrome MediaRecorder chunked WebM files often omit ``format=duration``
    (returning ``N/A``). When the header probe yields 0, fall back to the last
    audio packet's ``pts_time``. Returns 0.0 (and logs ``[stt] duration_unknown``)
    if neither probe succeeds. When ``deadline_mono`` is set, each subprocess
    call is bounded by ``min(20.0, remaining)`` and skipped if already expired.
    """
    whitelist = "file" if path is not None else "pipe"
    target = path if path is not None else "pipe:0"
    stdin_bytes = None if path is not None else audio_bytes

    def _run_probe(entries: list[str]) -> str | None:
        timeout = 20.0
        if deadline_mono is not None:
            rem = deadline_mono - time.monotonic()
            if rem <= 0:
                logger.warning("[whisper] ffprobe skipped — STT deadline exhausted")
                return None
            timeout = min(20.0, rem)
        cmd = ["ffprobe", "-v", "error", "-protocol_whitelist", whitelist, *entries, target]
        try:
            proc = subprocess.run(cmd, input=stdin_bytes, capture_output=True, timeout=timeout)
        except FileNotFoundError:
            logger.warning("[whisper] ffprobe not found — duration unavailable for non-verbose STT")
            return None
        except Exception as exc:
            logger.warning("[whisper] ffprobe duration probe failed: %s", exc)
            return None
        if proc.returncode != 0:
            logger.warning(
                "[whisper] ffprobe returned %d: %s",
                proc.returncode,
                proc.stderr.decode(errors="replace")[:200],
            )
            return None
        return proc.stdout.decode(errors="replace").strip()

    fmt_out = _run_probe(["-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1"])
    if fmt_out and fmt_out.upper() != "N/A":
        try:
            parsed = float(fmt_out)
            if math.isfinite(parsed) and parsed > 0:
                return round(parsed, 2)
        except ValueError:
            pass

    pts_out = _run_probe(["-select_streams", "a:0", "-show_entries", "packet=pts_time", "-of", "csv=p=0"])
    if pts_out:
        pts_duration = _parse_last_pts_seconds(pts_out)
        if pts_duration > 0:
            return pts_duration

    logger.warning("[stt] duration_unknown model=%s", model or "unknown")
    return 0.0

# Lazy client — instantiated on first call so import never raises even if key is missing.
_client: AsyncOpenAI | None = None

# Verbatim transcription prompt: biases Whisper to preserve speech disfluencies,
# fillers (uh, um, er), hesitations, and repetitions as-is.
#
# IMPORTANT — examples-only, NO instruction sentences.  whisper-1 treats the
# `prompt` arg as STYLE CONTEXT, not as a system instruction; instruction-style
# phrasing ("Transcribe every word…", "Do not fix grammar") leaks into the
# transcript output verbatim.  Phase 2.5 dogfood Day 2 caught one transcript
# echoing the old instruction sentence three times at the head of the output.
# Disfluency examples alone are enough to bias the model toward preserving
# speech artifacts.
_VERBATIM_PROMPT = (
    "Uh, um, er, I mean, you know, like, well, so..."
)


# Per-task budget override (set by routers/grading.py without breaking mocks
# or callers that expect the 2-arg `transcribe_from_bytes(audio, filename)` shape).
_STT_BUDGET_VAR: contextvars.ContextVar[tuple[float, float, int] | None] = (
    contextvars.ContextVar("whisper_stt_budget", default=None)
)


@contextlib.contextmanager
def stt_budget(
    *,
    attempt_timeout_seconds: float = STT_ATTEMPT_TIMEOUT_SECONDS,
    total_timeout_seconds: float = STT_TOTAL_TIMEOUT_SECONDS,
    max_attempts: int = STT_MAX_ATTEMPTS,
):
    token = _STT_BUDGET_VAR.set(
        (float(attempt_timeout_seconds), float(total_timeout_seconds), int(max_attempts))
    )
    try:
        yield
    finally:
        _STT_BUDGET_VAR.reset(token)


def _effective_stt_budget(
    attempt_timeout_seconds: float,
    total_timeout_seconds: float,
    max_attempts: int,
) -> tuple[float, float, int]:
    override = _STT_BUDGET_VAR.get()
    if override is not None:
        return (
            min(float(attempt_timeout_seconds), override[0]),
            min(float(total_timeout_seconds), override[1]),
            min(int(max_attempts), override[2]),
        )
    return float(attempt_timeout_seconds), float(total_timeout_seconds), int(max_attempts)


def _get_client() -> AsyncOpenAI:
    global _client
    if _client is None:
        if not settings.OPENAI_API_KEY:
            raise RuntimeError(
                "OPENAI_API_KEY chưa được cấu hình. "
                "Thêm OPENAI_API_KEY=sk-... vào file .env."
            )
        # Mục 973 (Bản 1.2): disable SDK hidden retries; explicit retry loop below
        # enforces 40s per attempt, 75s total, max 2 calls.
        _client = AsyncOpenAI(
            api_key=settings.OPENAI_API_KEY,
            timeout=STT_ATTEMPT_TIMEOUT_SECONDS,
            max_retries=0,
        )
    return _client


def _is_retryable_stt_error(exc: BaseException) -> bool:
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError, httpx.TimeoutException, APITimeoutError)):
        return True
    if isinstance(exc, (APIConnectionError, RateLimitError, InternalServerError, httpx.TransportError)):
        return True
    if isinstance(exc, APIStatusError):
        return exc.status_code in (408, 429) or exc.status_code >= 500
    return False


# ── Public functions ───────────────────────────────────────────────────────────

async def transcribe_audio(
    audio_file_path: str,
    *,
    attempt_timeout_seconds: float | None = None,
    total_timeout_seconds: float | None = None,
    max_attempts: int | None = None,
) -> dict:
    """
    Gọi OpenAI Whisper API để transcribe audio file local.

    Args:
        audio_file_path: Đường dẫn tới file MP3 / WAV / WebM / M4A / OGG.
                         File phải tồn tại và nhỏ hơn 25 MB (giới hạn Whisper API).

    Returns:
        {
            "transcript":        str,    # văn bản đã nhận dạng
            "duration_seconds":  float,  # độ dài audio (giây)
            "language":          str,    # ngôn ngữ phát hiện, e.g. "en"
            "confidence":        float,  # 0–1, ước tính từ avg_logprob
        }

    Raises:
        FileNotFoundError: Nếu file không tồn tại.
        RuntimeError: Nếu OPENAI_API_KEY chưa cấu hình.
        openai.OpenAIError: Nếu API trả lỗi.
    """
    if not os.path.isfile(audio_file_path):
        raise FileNotFoundError(f"File không tồn tại: {audio_file_path}")

    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("speaking_stt")

    model = _stt_model()
    cap = _guard_stt_model(model)

    client = _get_client()

    logger.info("Whisper: bắt đầu transcribe %s", audio_file_path)

    with open(audio_file_path, "rb") as f:
        def _file_arg():
            f.seek(0)
            return f

        used_model, _used_cap, response, _used_words, duration_seconds, attempts = await _run_stt_with_fallback(
            client,
            model,
            cap,
            _file_arg,
            want_words=False,
            probe_duration_fn=lambda m, deadline_mono=None: _probe_duration_seconds(
                path=audio_file_path, model=m, deadline_mono=deadline_mono
            ),
            attempt_timeout_seconds=attempt_timeout_seconds,
            total_timeout_seconds=total_timeout_seconds,
            max_attempts=max_attempts,
        )

    # ── Extract transcript ─────────────────────────────────────────────────────
    transcript = response.text.strip() if response.text else ""

    # ── Extract language ───────────────────────────────────────────────────────
    language: str = getattr(response, "language", "en") or "en"

    raw_segments = getattr(response, "segments", None)

    # ── Estimate confidence from segments' avg_logprob ─────────────────────────
    # avg_logprob is in range (−∞, 0]; −0.2 is good, −1.0+ is low confidence.
    # Map to [0, 1]: confidence = exp(avg_logprob), clamped to [0, 1].
    segments: list[dict] = _extract_segments(raw_segments)
    confidence: float = _estimate_confidence(raw_segments)
    _log_missing_reliability_signal(used_model, segments)

    result = {
        "transcript":        transcript,
        "duration_seconds":  round(duration_seconds, 2),
        "language":          language,
        "confidence":        round(confidence, 4),
        "transcript_model":  used_model,
        "segments":          segments,
        "attempts":          attempts,
    }

    logger.info(
        "Whisper: xong — %d ký tự, %.1fs, lang=%s, conf=%.2f, segments=%d",
        len(transcript), duration_seconds, language, confidence, len(segments),
    )

    return result


async def transcribe_from_bytes(
    audio_bytes: bytes,
    filename: str = "audio.webm",
    *,
    attempt_timeout_seconds: float | None = None,
    total_timeout_seconds: float | None = None,
    max_attempts: int | None = None,
) -> dict:
    """
    Transcribe audio directly from in-memory bytes — no temp file, no download.

    Preferred over transcribe_from_url when the bytes are already in memory
    (e.g. freshly uploaded via multipart form). Avoids CDN caching issues that
    arise when re-uploading to the same Supabase Storage path and then downloading
    back via the public URL.

    Args:
        audio_bytes: Raw audio bytes (WebM / MP3 / WAV / OGG / M4A).
        filename:    Logical filename including extension; passed to the API so
                     Whisper knows the container format.

    Returns:
        Same schema as :func:`transcribe_audio`.
    """
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("speaking_stt")
    from services import provider_fixtures
    if provider_fixtures.fixture_mode_enabled():
        return provider_fixtures.fixture_transcription(filename)

    size_mb = len(audio_bytes) / (1024 * 1024)
    logger.info("Whisper: transcribe_from_bytes — %.2f MB, filename=%s", size_mb, filename)

    if size_mb > 24.5:
        raise ValueError(
            f"File audio quá lớn ({size_mb:.1f} MB). "
            "Whisper API giới hạn 25 MB mỗi request."
        )

    model = _stt_model()
    cap = _guard_stt_model(model)

    client = _get_client()

    # audit #8 — request word-level timestamps when enabled (verbose_json only).
    # MUST include "segment" too: the API returns ONLY the requested granularities,
    # so asking for word alone would drop response.segments — which the reliability
    # pipeline (classify_reliability / transcript_logprobs) depends on.
    want_words = bool(settings.SPEAKING_WORD_TIMESTAMPS_ENABLED)
    used_model, _used_cap, response, used_words, duration_seconds, attempts = await _run_stt_with_fallback(
        client,
        model,
        cap,
        lambda: (filename, io.BytesIO(audio_bytes)),
        want_words=want_words,
        probe_duration_fn=lambda m, deadline_mono=None: _probe_duration_seconds(
            audio_bytes=audio_bytes, model=m, deadline_mono=deadline_mono
        ),
        attempt_timeout_seconds=attempt_timeout_seconds,
        total_timeout_seconds=total_timeout_seconds,
        max_attempts=max_attempts,
    )

    transcript = response.text.strip() if response.text else ""
    language: str = getattr(response, "language", "en") or "en"
    raw_segments = getattr(response, "segments", None)
    segments: list[dict] = _extract_segments(raw_segments)
    confidence: float = _estimate_confidence(raw_segments)
    _log_missing_reliability_signal(used_model, segments)
    words: list[dict] = _extract_words(getattr(response, "words", None)) if used_words else []

    result = {
        "transcript":        transcript,
        "duration_seconds":  round(duration_seconds, 2),
        "language":          language,
        "confidence":        round(confidence, 4),
        "transcript_model":  used_model,
        "segments":          segments,
        "words":             words,
        "attempts":          attempts,
    }

    logger.info(
        "Whisper: xong — %d ký tự, %.1fs, lang=%s, conf=%.2f, segments=%d",
        len(transcript), duration_seconds, language, confidence, len(segments),
    )

    return result


async def transcribe_from_url(audio_url: str) -> dict:
    """
    Download audio từ Supabase Storage URL, transcribe, rồi xóa file tạm.

    Args:
        audio_url: URL công khai của file audio trên Supabase Storage.

    Returns:
        Cùng schema với :func:`transcribe_audio`.

    Raises:
        httpx.HTTPError: Nếu download thất bại.
        RuntimeError: Nếu OPENAI_API_KEY chưa cấu hình.
    """
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("speaking_stt")
    from services import provider_fixtures
    if provider_fixtures.fixture_mode_enabled():
        return provider_fixtures.fixture_transcription()
    logger.info("Whisper: download audio từ URL: %s", audio_url[:80])

    # Đoán extension từ URL (giúp Whisper nhận đúng format)
    url_path = audio_url.split("?")[0]
    ext      = os.path.splitext(url_path)[1].lower() or ".webm"

    tmp_path = os.path.join(tempfile.gettempdir(), f"whisper_{uuid.uuid4().hex}{ext}")

    try:
        # Download với timeout rộng để xử lý file lớn
        async with httpx.AsyncClient(timeout=60.0) as http:
            async with http.stream("GET", audio_url) as resp:
                resp.raise_for_status()
                with open(tmp_path, "wb") as f:
                    async for chunk in resp.aiter_bytes(chunk_size=65_536):
                        f.write(chunk)

        file_size_mb = os.path.getsize(tmp_path) / (1024 * 1024)
        logger.info("Whisper: đã download %.2f MB → %s", file_size_mb, tmp_path)

        if file_size_mb > 24.5:
            raise ValueError(
                f"File audio quá lớn ({file_size_mb:.1f} MB). "
                "Whisper API giới hạn 25 MB mỗi request."
            )

        return await transcribe_audio(tmp_path)

    finally:
        # Luôn xóa file tạm dù có lỗi hay không
        if os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
                logger.debug("Whisper: đã xóa file tạm %s", tmp_path)
            except OSError as e:
                logger.warning("Whisper: không xóa được file tạm %s: %s", tmp_path, e)


# ── Internal helpers ───────────────────────────────────────────────────────────

def _optional_float(value) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) else None


def _log_missing_reliability_signal(model: str, segments: list[dict]) -> None:
    has_lp = any(
        isinstance(seg.get("avg_logprob"), (int, float))
        and not isinstance(seg.get("avg_logprob"), bool)
        and not math.isnan(float(seg["avg_logprob"]))
        for seg in segments
    )
    if not segments or not has_lp:
        logger.warning("[stt] reliability_signal_missing model=%s", model)


def _extract_segments(segments) -> list[dict]:
    """
    Extract per-segment metadata from verbose_json response into a serialisable list.

    Each item: {"start": float, "end": float, "text": str,
                 "avg_logprob": float | None, "no_speech_prob": float | None}
    Missing probabilities stay ``None`` (never coerced to 0.0, which would look
    like absolute confidence downstream).
    Used downstream by transcript_reliability.classify_reliability().
    """
    if not segments:
        return []

    result = []
    for seg in segments:
        if isinstance(seg, dict):
            result.append({
                "start":          float(seg.get("start") or 0),
                "end":            float(seg.get("end") or 0),
                "text":           str(seg.get("text") or "").strip(),
                "avg_logprob":    _optional_float(seg.get("avg_logprob")),
                "no_speech_prob": _optional_float(seg.get("no_speech_prob")),
            })
        else:
            result.append({
                "start":          float(getattr(seg, "start", 0) or 0),
                "end":            float(getattr(seg, "end", 0) or 0),
                "text":           str(getattr(seg, "text", "") or "").strip(),
                "avg_logprob":    _optional_float(getattr(seg, "avg_logprob", None)),
                "no_speech_prob": _optional_float(getattr(seg, "no_speech_prob", None)),
            })
    return result


def _extract_words(words) -> list[dict]:
    """Extract word-level timestamps from a verbose_json response (audit #8).

    Each item: {"word": str, "start": float, "end": float}. Only populated when
    SPEAKING_WORD_TIMESTAMPS_ENABLED requested timestamp_granularities=['word'];
    consumed by services.fluency_signals."""
    if not words:
        return []
    out = []
    for w in words:
        if isinstance(w, dict):
            word, start, end = w.get("word"), w.get("start"), w.get("end")
        else:
            word, start, end = getattr(w, "word", None), getattr(w, "start", None), getattr(w, "end", None)
        if start is None or end is None:
            continue
        out.append({"word": str(word or "").strip(), "start": float(start), "end": float(end)})
    return out


def _estimate_confidence(segments) -> float:
    """
    Tính confidence trung bình từ danh sách segments của verbose_json response.

    avg_logprob ∈ (−∞, 0]. Công thức: confidence = exp(avg_logprob), clamp [0, 1].
    Nếu không có segments (e.g. audio im lặng), trả 0.0.
    """
    if not segments:
        return 0.0

    log_probs = []
    for seg in segments:
        lp = None
        # verbose_json segments là object với thuộc tính hoặc dict tùy phiên bản SDK
        if isinstance(seg, dict):
            lp = seg.get("avg_logprob")
        else:
            lp = getattr(seg, "avg_logprob", None)

        if lp is not None and isinstance(lp, (int, float)) and not math.isnan(lp):
            log_probs.append(float(lp))

    if not log_probs:
        return 0.0

    avg = sum(log_probs) / len(log_probs)
    return max(0.0, min(1.0, math.exp(avg)))
