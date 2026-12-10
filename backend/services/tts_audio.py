"""services/tts_audio.py — Slice-2 vocab audio: TTS synth + bucket store.

Shared by the live /tts endpoint (routers/tts.py) and the offline pregen script
(scripts/pregen_vocab_audio.py). The OpenAI call is extracted here so both reuse
exactly one synth path (no behaviour change to /tts).

Pregen flow: text → synth mp3 → upload to the `vocab-audio` bucket at a
content-addressed path (sha256 of text+voice+accent) → return its public URL.
The hash path makes it idempotent + de-duped: identical text+voice is generated
once (get_or_create_audio skips the TTS call when the object already exists), and
a future engine swap (different accent tag) lands at clean new paths.

NOTE: OpenAI tts-1 accent is voice-determined (American-leaning), NOT guaranteed
RP British — acceptable for accent-neutral IELTS practice; a true en-GB engine is
a later swap (the accent tag in the hash keeps that swap clean).
"""

from __future__ import annotations

import asyncio
import base64
from dataclasses import dataclass
import hashlib
import io
import logging
import time

from config import settings
from database import supabase_admin
from services import ai_usage_logger
from services.model_retirement import ModelRetiredError, guard_model
from services.vocab_speech_text import vocabulary_speech_text

logger = logging.getLogger(__name__)

VOCAB_AUDIO_BUCKET = "vocab-audio"
DEFAULT_VOICE = "nova"            # legacy tts-1 default (preserved for old hash lookups)
_MODEL = "tts-1"
# Cache-bust tag baked into the path hash. Bump (or make voice-derived) when the
# engine/accent changes so old + new audio don't collide at the same object key.
_ACCENT_TAG = "openai-tts-1"
REALTIME_MODEL = "gpt-realtime-2.1-mini"
REALTIME_ENGINE = "openai_realtime"
REALTIME_DEFAULT_VOICE = "marin"
_REALTIME_ACCENT_TAG = "openai-rt-2.1-mini"
_REALTIME_SAMPLE_RATE = 24000
_REALTIME_TIMEOUT_SECONDS = 30.0
_REALTIME_VERBATIM_INSTRUCTIONS = (
    "You are a literal text-to-speech reader for an IELTS speaking prompt. "
    "Read the user's input text aloud verbatim, word for word, in clear natural English. "
    "Do not answer, explain, add greetings, translate, paraphrase, or say anything "
    "before or after the exact text."
)
# Post-processing version, ALSO baked into the path hash. Bump when the bytes we
# upload for the SAME synth input change (e.g. silence padding) so old + new audio
# land at different keys → existing clips are regenerated, never reused. "pad1" =
# leading/trailing silence wrapped around each clip (fixes short-word edge clipping).
_POST_TAG = "pad1"
OPENAI_VOICES = frozenset({"alloy", "echo", "fable", "onyx", "nova", "shimmer"})
REALTIME_VOICES = frozenset({
    "alloy", "ash", "ballad", "coral", "echo",
    "sage", "shimmer", "verse", "marin", "cedar",
})
VALID_TTS_CONFIG_ENGINES = frozenset({"gpt-realtime-2.1-mini", "openai_tts1", "off"})

# Leading/trailing silence (ms) wrapped around every PREGENERATED clip. OpenAI
# tts-1 renders short single-word headwords with almost no edge silence, so audio
# players trim the onset/coda — users hear the first/last sound cut off. Padding
# keeps the spoken content off the very edge of the file. Applied to the pregen/
# cached path only; the live /tts read-aloud (synthesize_mp3) stays byte-for-byte
# unchanged.
_PAD_LEAD_MS = 180
_PAD_TRAIL_MS = 320


class TTSDisabledError(RuntimeError):
    """Raised when QUESTION_TTS_ENGINE is explicitly set to 'off'."""


@dataclass(frozen=True)
class FailedTTSAttempt:
    result: TTSResult
    error: str


@dataclass(frozen=True)
class TTSResult:
    audio_bytes: bytes
    model: str
    service: str
    voice: str
    input_tokens: int | None = None
    output_tokens: int | None = None
    cache_read_tokens: int = 0
    audio_input_tokens: int = 0
    audio_output_tokens: int | None = None
    text_output_tokens: int | None = None
    has_usage: bool = False
    transcript: str = ""
    prior_failures: tuple[FailedTTSAttempt, ...] = ()


class RealtimeTTSError(RuntimeError):
    """Realtime TTS failure preserving any billable usage captured before failing."""

    def __init__(
        self,
        message: str,
        *,
        result: TTSResult | None = None,
        transient: bool = False,
        cause: BaseException | None = None,
        prior_failures: tuple[FailedTTSAttempt, ...] = (),
    ) -> None:
        super().__init__(message)
        self.result = result
        self.transient = transient
        self.prior_failures = prior_failures
        if cause is not None:
            self.__cause__ = cause


_REALTIME_CONNECT_OPTIONS = {
    "max_retries": 0,
    "websocket_connection_options": {
        "open_timeout": _REALTIME_TIMEOUT_SECONDS,
        "close_timeout": 5,
    },
}


def active_tts_engine() -> str:
    engine = (getattr(settings, "QUESTION_TTS_ENGINE", "") or REALTIME_MODEL).strip()
    if engine not in VALID_TTS_CONFIG_ENGINES:
        raise ValueError(f"Unsupported QUESTION_TTS_ENGINE: {engine!r}")
    return engine


def active_tts_model() -> str:
    engine = active_tts_engine()
    if engine == "off":
        return ""
    return _MODEL if engine == "openai_tts1" else REALTIME_MODEL


def active_realtime_voice() -> str:
    configured = (getattr(settings, "QUESTION_TTS_VOICE", "") or "").strip()
    return configured if configured in REALTIME_VOICES else REALTIME_DEFAULT_VOICE


def resolve_tts_voice(
    voice: str | None,
    *,
    engine: str | None = None,
    allow_override: bool = False,
) -> str:
    """Resolve voice for the active/specified TTS engine (AUDIODEPR-0051 FR-010)."""
    target = engine or active_tts_engine()
    candidate = (voice or "").strip()
    if target in ("openai_tts1", "openai"):
        return candidate if candidate in OPENAI_VOICES else DEFAULT_VOICE
    if allow_override and candidate in REALTIME_VOICES:
        return candidate
    return active_realtime_voice()


def _realtime_max_output_tokens(text: str) -> int:
    # Conservative bound against chatty/runaway responses (AUDIODEPR-0051 FR-011).
    return max(256, min(4096, len(text or "") * 8 + 128))


def _realtime_response_payload(text: str, voice: str) -> dict:
    return {
        "conversation": "none",
        "output_modalities": ["audio"],
        "instructions": _REALTIME_VERBATIM_INSTRUCTIONS,
        "input": [
            {
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": text}],
            }
        ],
        "audio": {
            "output": {
                "voice": voice,
                "format": {"type": "audio/pcm", "rate": _REALTIME_SAMPLE_RATE},
            }
        },
        "max_output_tokens": _realtime_max_output_tokens(text),
    }


def _safe_nonneg_int(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return max(0, int(value))


class _RealtimeStreamAccumulator:
    """Collect PCM16 audio chunks and final token usage across async/sync WS streams."""

    def __init__(self, voice: str) -> None:
        self.voice = voice
        self._pcm_chunks: list[bytes] = []
        self._transcript_chunks: list[str] = []
        self.done: bool = False
        self.has_usage: bool = False
        self.input_tokens: int | None = None
        self.output_tokens: int | None = None
        self.cache_read_tokens: int = 0
        self.audio_input_tokens: int = 0
        self.audio_output_tokens: int | None = None
        self.text_output_tokens: int | None = None

    def partial_result(self, *, audio_bytes: bytes = b"") -> TTSResult:
        return TTSResult(
            audio_bytes=audio_bytes,
            model=REALTIME_MODEL,
            service="tts",
            voice=self.voice,
            input_tokens=self.input_tokens,
            output_tokens=self.output_tokens,
            cache_read_tokens=self.cache_read_tokens,
            audio_input_tokens=self.audio_input_tokens,
            audio_output_tokens=self.audio_output_tokens,
            text_output_tokens=self.text_output_tokens,
            has_usage=self.has_usage,
            transcript=self.transcript(),
        )

    def consume(self, event: object) -> bool:
        """Process one Realtime server event; returns True once response.done arrives."""
        etype = getattr(event, "type", "")
        if etype in ("response.output_audio.delta", "response.audio.delta"):
            delta = getattr(event, "delta", "")
            if delta:
                self._pcm_chunks.append(base64.b64decode(delta))
            return False
        if etype in ("response.output_audio_transcript.delta", "response.audio_transcript.delta"):
            delta = getattr(event, "delta", "")
            if delta:
                self._transcript_chunks.append(delta)
            return False
        if etype == "error":
            err = getattr(event, "error", None)
            err_type = getattr(err, "type", None)
            code = getattr(err, "code", None) or "realtime_error"
            msg = getattr(err, "message", None) or str(err or "Realtime error")
            transient = err_type in ("server_error", "rate_limit_exceeded") or code in (
                "server_error", "rate_limit_exceeded",
            )
            raise RealtimeTTSError(
                f"OpenAI Realtime TTS error ({code}): {msg}",
                result=self.partial_result(),
                transient=transient,
            )
        if etype == "response.done":
            resp = getattr(event, "response", None)
            self._capture_usage(getattr(resp, "usage", None))
            status = getattr(resp, "status", None)
            if status != "completed":
                details = getattr(resp, "status_details", None)
                reason = getattr(details, "reason", None) or status or "missing_status"
                err_type = getattr(getattr(details, "error", None), "type", None)
                transient = status == "failed" and err_type in (
                    "server_error", "rate_limit_exceeded",
                )
                raise RealtimeTTSError(
                    f"OpenAI Realtime TTS incomplete ({reason})",
                    result=self.partial_result(),
                    transient=transient,
                )
            self.done = True
            return True
        return False

    def _capture_usage(self, usage: object | None) -> None:
        if usage is None:
            return
        in_tok = _safe_nonneg_int(getattr(usage, "input_tokens", None))
        out_tok = _safe_nonneg_int(getattr(usage, "output_tokens", None))
        if in_tok is None and out_tok is None:
            return
        self.has_usage = True
        self.input_tokens = in_tok or 0
        self.output_tokens = out_tok or 0
        in_det = getattr(usage, "input_token_details", None)
        out_det = getattr(usage, "output_token_details", None)
        self.cache_read_tokens = _safe_nonneg_int(getattr(in_det, "cached_tokens", None)) or 0
        self.audio_input_tokens = _safe_nonneg_int(getattr(in_det, "audio_tokens", None)) or 0
        self.audio_output_tokens = _safe_nonneg_int(getattr(out_det, "audio_tokens", None))
        self.text_output_tokens = _safe_nonneg_int(getattr(out_det, "text_tokens", None))

    def pcm_bytes(self) -> bytes:
        return b"".join(self._pcm_chunks)

    def transcript(self) -> str:
        return "".join(self._transcript_chunks).strip()


def _pcm16_to_mp3(pcm_bytes: bytes) -> bytes:
    if not pcm_bytes:
        raise RuntimeError("OpenAI Realtime TTS returned empty audio")
    from pydub import AudioSegment
    seg = AudioSegment(
        data=pcm_bytes,
        sample_width=2,
        frame_rate=_REALTIME_SAMPLE_RATE,
        channels=1,
    )
    buf = io.BytesIO()
    seg.export(buf, format="mp3")
    mp3 = buf.getvalue()
    if not mp3:
        raise RuntimeError("OpenAI Realtime MP3 encode returned empty bytes")
    return mp3


async def _synth_tts1_async(
    text: str,
    voice: str,
    *,
    max_retries: int | None = None,
    feature: str = "question_tts",
) -> bytes:
    guard_model(_MODEL)
    _guard_tts_estimate_and_cap("openai", _MODEL, text, feature=feature)
    import openai
    client_kwargs: dict[str, object] = {
        "api_key": settings.OPENAI_API_KEY,
        "timeout": 30.0,  # Mục 12 (B4): bound a hung TTS call
    }
    if max_retries is not None:
        client_kwargs["max_retries"] = max_retries
    client = openai.AsyncOpenAI(**client_kwargs)  # type: ignore[arg-type]
    response = await client.audio.speech.create(
        model=_MODEL,
        voice=voice,        # type: ignore[arg-type]
        input=text,
        response_format="mp3",
    )
    return response.content


def _guard_tts_estimate_and_cap(
    provider: str,
    model: str,
    text: str,
    *,
    feature: str,
) -> float:
    """Fail closed before any provider connection when pricing or cap is missing/invalid/exceeded.

    Strictly fail-closed in all modes (including ``AI_BUDGET_MODE=shadow``) per
    AUDIODEPR-0051 FR-006 / AIBUDGET-0033 FR-004, and does not open a DB budget
    reservation (T004 remains reverted).
    """
    from services import ai_budget, ai_budget_config
    from services.rate_limit import PaidAIQuotaRefused

    est = ai_budget.estimate_or_none(provider, model, text_chars=text)
    if est is None:
        logger.warning(
            "[ai_budget] decision=refuse feature=%s reason=config_invalid scope=%s model=%s detail=no_estimate",
            feature, provider, model,
        )
        raise PaidAIQuotaRefused(
            ai_budget.AIBudgetRefused("config_invalid", scope=provider, detail=f"no_estimate:{model}"),
            feature=feature,
        )

    configs = ai_budget_config.load_scope_configs()
    cfg = configs.get(provider)
    if cfg is None or (cfg.mode == "hard" and cfg.config_invalid):
        detail = getattr(cfg, "env_var", None) or ai_budget_config.env_var_for(provider)
        logger.warning(
            "[ai_budget] decision=refuse feature=%s reason=config_invalid scope=%s model=%s detail=%s",
            feature, provider, model, detail,
        )
        raise PaidAIQuotaRefused(
            ai_budget.AIBudgetRefused("config_invalid", scope=provider, detail=detail),
            feature=feature,
        )

    if cfg.mode == "hard":
        # Check monthly cap first because daily_usd = monthly_usd / 30 * 2 < monthly_usd.
        if cfg.monthly_usd is not None and est > cfg.monthly_usd:
            logger.warning(
                "[ai_budget] decision=refuse feature=%s reason=monthly_cap scope=%s model=%s est=%.6f cap=%.6f",
                feature, provider, model, est, cfg.monthly_usd,
            )
            raise PaidAIQuotaRefused(
                ai_budget.AIBudgetRefused(
                    "monthly_cap", scope=provider, period_kind="month", detail=f"estimate_exceeds_monthly_cap:{model}",
                ),
                feature=feature,
            )
        if cfg.daily_usd is not None and est > cfg.daily_usd:
            logger.warning(
                "[ai_budget] decision=refuse feature=%s reason=daily_cap scope=%s model=%s est=%.6f cap=%.6f",
                feature, provider, model, est, cfg.daily_usd,
            )
            raise PaidAIQuotaRefused(
                ai_budget.AIBudgetRefused(
                    "daily_cap", scope=provider, period_kind="day", detail=f"estimate_exceeds_daily_cap:{model}",
                ),
                feature=feature,
            )

    return est


def _is_transient_realtime_error(exc: BaseException) -> bool:
    """True only for network/timeout/WebSocket/5xx provider outages."""
    from services.ai_budget import AIBudgetRefused
    from services.rate_limit import PaidAIQuotaRefused

    if isinstance(exc, (TTSDisabledError, ModelRetiredError, ValueError, PaidAIQuotaRefused, AIBudgetRefused)):
        return False
    if isinstance(exc, RealtimeTTSError):
        return exc.transient
    if isinstance(exc, (TimeoutError, asyncio.TimeoutError, ConnectionError, OSError)):
        return True
    try:
        from websockets.exceptions import InvalidStatus, InvalidURI, WebSocketException
        if isinstance(exc, InvalidURI):
            return False
        if isinstance(exc, InvalidStatus):
            status_code = getattr(getattr(exc, "response", None), "status_code", None)
            return status_code in (429, 500, 502, 503, 504)
        if isinstance(exc, WebSocketException):
            return True
    except ImportError:
        pass
    try:
        import openai
        transient_types = tuple(
            cls for cls in (
                getattr(openai, "APITimeoutError", None),
                getattr(openai, "APIConnectionError", None),
                getattr(openai, "InternalServerError", None),
                getattr(openai, "RateLimitError", None),
            )
            if isinstance(cls, type)
        )
        if transient_types and isinstance(exc, transient_types):
            return True
    except ImportError:
        pass
    return getattr(exc, "status_code", None) in (429, 500, 502, 503, 504)


def _apply_sync_socket_timeout(conn: object, deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("OpenAI Realtime TTS timed out")
    raw_ws = getattr(conn, "_connection", None)
    sock = getattr(raw_ws, "socket", None) or getattr(conn, "socket", None)
    if sock is not None and callable(getattr(sock, "settimeout", None)):
        sock.settimeout(remaining)
    return remaining


def _iter_sync_realtime_events(conn: object, deadline: float):
    """Yield sync Realtime events with per-receive deadline enforcement (fail closed)."""
    try:
        from websockets.exceptions import ConnectionClosedOK
    except ImportError:
        ConnectionClosedOK = ()  # type: ignore[assignment, misc]

    raw_ws = getattr(conn, "_connection", None)
    parse_event = getattr(conn, "parse_event", None)
    if raw_ws is not None and callable(parse_event) and callable(getattr(raw_ws, "recv", None)):
        while True:
            remaining = _apply_sync_socket_timeout(conn, deadline)
            try:
                raw_msg = raw_ws.recv(timeout=remaining, decode=False)
            except ConnectionClosedOK:
                return
            except TimeoutError as exc:
                raise TimeoutError("OpenAI Realtime TTS timed out") from exc
            yield parse_event(raw_msg)
        return

    recv_fn = getattr(conn, "recv", None)
    if callable(recv_fn):
        while True:
            remaining = _apply_sync_socket_timeout(conn, deadline)
            try:
                event = recv_fn(timeout=remaining)
            except (StopIteration, EOFError):
                return
            except ConnectionClosedOK:
                return
            except TimeoutError as exc:
                raise TimeoutError("OpenAI Realtime TTS timed out") from exc
            if event is None:
                return
            yield event
        return

    raise RuntimeError("OpenAI Realtime sync connection lacks bounded recv timeout")


async def _synth_realtime_with_usage(
    text: str,
    voice: str,
    *,
    feature: str = "question_tts",
) -> TTSResult:
    guard_model(REALTIME_MODEL)
    _guard_tts_estimate_and_cap("openai", REALTIME_MODEL, text, feature=feature)
    import openai
    client = openai.AsyncOpenAI(
        api_key=settings.OPENAI_API_KEY, timeout=_REALTIME_TIMEOUT_SECONDS,
    )
    acc = _RealtimeStreamAccumulator(voice)
    payload = _realtime_response_payload(text, voice)

    async def _run_ws() -> None:
        async with client.realtime.connect(
            model=REALTIME_MODEL, **_REALTIME_CONNECT_OPTIONS,
        ) as conn:
            await conn.response.create(response=payload)
            async for event in conn:
                if acc.consume(event):
                    break
        if not acc.done:
            raise RealtimeTTSError(
                "OpenAI Realtime TTS closed before response.done",
                result=acc.partial_result(),
                transient=True,
            )

    try:
        await asyncio.wait_for(_run_ws(), timeout=_REALTIME_TIMEOUT_SECONDS)
    except RealtimeTTSError:
        raise
    except Exception as exc:
        raise RealtimeTTSError(
            str(exc) or type(exc).__name__,
            result=acc.partial_result(),
            transient=_is_transient_realtime_error(exc),
            cause=exc,
        ) from exc

    try:
        mp3_bytes = await asyncio.to_thread(_pcm16_to_mp3, acc.pcm_bytes())
    except Exception as exc:
        raise RealtimeTTSError(
            str(exc) or type(exc).__name__,
            result=acc.partial_result(),
            transient=False,
            cause=exc,
        ) from exc
    return acc.partial_result(audio_bytes=mp3_bytes)


def _synth_realtime_sync_with_usage(
    text: str,
    voice: str,
    *,
    feature: str = "speaking_question_tts",
) -> TTSResult:
    guard_model(REALTIME_MODEL)
    _guard_tts_estimate_and_cap("openai", REALTIME_MODEL, text, feature=feature)
    import openai
    client = openai.OpenAI(
        api_key=settings.OPENAI_API_KEY, timeout=_REALTIME_TIMEOUT_SECONDS,
    )
    acc = _RealtimeStreamAccumulator(voice)
    payload = _realtime_response_payload(text, voice)
    deadline = time.monotonic() + _REALTIME_TIMEOUT_SECONDS
    try:
        with client.realtime.connect(
            model=REALTIME_MODEL, **_REALTIME_CONNECT_OPTIONS,
        ) as conn:
            raw_ws = getattr(conn, "_connection", None)
            parse_event = getattr(conn, "parse_event", None)
            has_bounded_recv = (
                (raw_ws is not None and callable(parse_event) and callable(getattr(raw_ws, "recv", None)))
                or callable(getattr(conn, "recv", None))
            )
            if not has_bounded_recv:
                raise RuntimeError("OpenAI Realtime sync connection lacks bounded recv timeout")
            _apply_sync_socket_timeout(conn, deadline)
            conn.response.create(response=payload)
            for event in _iter_sync_realtime_events(conn, deadline):
                if acc.consume(event):
                    break
        if not acc.done:
            raise RealtimeTTSError(
                "OpenAI Realtime TTS closed before response.done",
                result=acc.partial_result(),
                transient=True,
            )
    except RealtimeTTSError:
        raise
    except Exception as exc:
        raise RealtimeTTSError(
            str(exc) or type(exc).__name__,
            result=acc.partial_result(),
            transient=_is_transient_realtime_error(exc),
            cause=exc,
        ) from exc

    try:
        mp3_bytes = _pcm16_to_mp3(acc.pcm_bytes())
    except Exception as exc:
        raise RealtimeTTSError(
            str(exc) or type(exc).__name__,
            result=acc.partial_result(),
            transient=False,
            cause=exc,
        ) from exc
    return acc.partial_result(audio_bytes=mp3_bytes)


def _is_question_tts_flag_enabled() -> bool:
    from services import runtime_flags
    return runtime_flags.is_enabled("question_tts_ai", default=True, on_error=False)


async def synthesize_mp3_with_usage(
    text: str,
    voice: str | None = None,
    *,
    allow_voice_override: bool = False,
) -> TTSResult:
    """Text → MP3 + usage metadata via the configured OpenAI TTS engine."""
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("question_tts")
    engine = active_tts_engine()
    if engine == "off":
        raise TTSDisabledError("QUESTION_TTS_ENGINE is set to 'off'")
    if not await asyncio.to_thread(_is_question_tts_flag_enabled):
        raise TTSDisabledError("question_tts_ai runtime flag is disabled")
    if not settings.OPENAI_API_KEY:
        raise RuntimeError("OPENAI_API_KEY not configured — TTS unavailable")

    resolved_voice = resolve_tts_voice(
        voice, engine=engine, allow_override=allow_voice_override,
    )
    if engine == "openai_tts1":
        audio = await _synth_tts1_async(text, resolved_voice)
        return TTSResult(
            audio_bytes=audio,
            model=_MODEL,
            service="tts",
            voice=resolved_voice,
            has_usage=True,
        )

    try:
        return await _synth_realtime_with_usage(text, resolved_voice)
    except RealtimeTTSError as exc:
        if not (exc.transient and getattr(settings, "QUESTION_TTS_FALLBACK_TTS1", False)):
            raise
        primary_failure = FailedTTSAttempt(
            result=exc.result or TTSResult(
                audio_bytes=b"", model=REALTIME_MODEL, service="tts", voice=resolved_voice,
            ),
            error=type(exc.__cause__ or exc).__name__,
        )
        try:
            legacy_voice = resolve_tts_voice(voice, engine="openai_tts1")
            audio = await _synth_tts1_async(text, legacy_voice, max_retries=0)
            logger.warning(
                "[tts] realtime_fallback_tts1 err=%s", primary_failure.error,
            )
            return TTSResult(
                audio_bytes=audio,
                model=_MODEL,
                service="tts",
                voice=legacy_voice,
                has_usage=True,
                prior_failures=(primary_failure,),
            )
        except ModelRetiredError:
            logger.warning("[tts] fallback_skipped_retired model=%s", _MODEL)
            raise exc from None
        except Exception as fb_exc:
            from services.ai_budget import AIBudgetRefused
            from services.rate_limit import PaidAIQuotaRefused
            if isinstance(fb_exc, (PaidAIQuotaRefused, AIBudgetRefused)):
                fb_exc.prior_failures = (  # type: ignore[attr-defined]
                    primary_failure,
                    *tuple(getattr(fb_exc, "prior_failures", ()) or ()),
                )
                raise
            fb_failure = TTSResult(
                audio_bytes=b"",
                model=_MODEL,
                service="tts",
                voice=legacy_voice,
                has_usage=False,
            )
            raise RealtimeTTSError(
                f"OpenAI Realtime TTS failed and tts-1 fallback failed ({type(fb_exc).__name__})",
                result=fb_failure,
                transient=False,
                cause=fb_exc,
                prior_failures=(primary_failure,),
            ) from fb_exc


async def synthesize_mp3(text: str, voice: str = DEFAULT_VOICE) -> bytes:
    """Text → mp3 bytes via OpenAI TTS. Raises RuntimeError if no key configured.
    This is the SINGLE synth path — /tts awaits it too."""
    return (await synthesize_mp3_with_usage(text, voice)).audio_bytes


_DEFAULT_SYNTHESIZE_MP3 = synthesize_mp3


def _engine_tag(engine: str) -> str:
    """Per-engine cache-bust tag baked into the path hash so each engine's audio
    for the SAME text lands at a DIFFERENT object key (switching engine never
    overwrites the other; audio_url just points at whichever was generated last)."""
    if engine == "elevenlabs":
        return f"elevenlabs-{settings.VOCAB_TTS_ELEVENLABS_VOICE_ID}-{_POST_TAG}"
    if engine == "kokoro":
        # Voice is already in the hash key, so only the engine + model version
        # belong here. Bump KOKORO_MODEL_TAG on a model upgrade so old clips are
        # re-rendered at fresh paths instead of silently mixing two voices.
        return f"kokoro-{KOKORO_MODEL_TAG}-{_POST_TAG}"
    if engine in (REALTIME_ENGINE, REALTIME_MODEL):
        return f"{_REALTIME_ACCENT_TAG}-{_POST_TAG}"
    return f"{_ACCENT_TAG}-{_POST_TAG}"   # pad version in the key → padded audio at new paths


def audio_path(text: str, voice: str = DEFAULT_VOICE, engine: str = "openai") -> str:
    """Content-addressed object key: sha256(text|voice|engineTag).mp3. Same text +
    voice + engine → same path → generate-once / de-dup; different engine → new path."""
    if engine == "kokoro":
        text = vocabulary_speech_text(text)
    key = f"{text}|{voice}|{_engine_tag(engine)}"
    return hashlib.sha256(key.encode("utf-8")).hexdigest() + ".mp3"


def audio_exists(path: str) -> bool:
    """True if the object is already in the bucket (hash-skip). Best-effort:
    any storage error (incl. a missing bucket) → False so the caller proceeds to
    synth/upload, where a real error surfaces clearly."""
    try:
        res = supabase_admin.storage.from_(VOCAB_AUDIO_BUCKET).list(
            "", {"search": path})
        return any((o or {}).get("name") == path for o in (res or []))
    except Exception as exc:  # noqa: BLE001
        logger.debug("[tts_audio] exists-check failed for %s: %s", path, exc)
        return False


def public_url(path: str) -> str:
    return supabase_admin.storage.from_(VOCAB_AUDIO_BUCKET).get_public_url(path)


def upload_mp3(path: str, data: bytes) -> None:
    from services.storage_limits import check_upload, raise_storage_error
    check_upload(VOCAB_AUDIO_BUCKET, len(data), "audio/mpeg")
    validate_vocab_audio(data)
    try:
        supabase_admin.storage.from_(VOCAB_AUDIO_BUCKET).upload(
            path=path,
            file=data,
            file_options={"content-type": "audio/mpeg", "upsert": "true"},
        )
    except Exception as exc:
        raise_storage_error(VOCAB_AUDIO_BUCKET, exc)
        raise


def validate_vocab_audio(data: bytes) -> None:
    """Reject valid MP3 containers whose pronunciation is effectively inaudible."""
    from pydub import AudioSegment
    try:
        clip = AudioSegment.from_file(io.BytesIO(data), format="mp3")
    except Exception as exc:
        raise ValueError("Audio từ vựng không giải mã được.") from exc
    if len(clip) < 80 or clip.rms == 0 or clip.dBFS < -45:
        raise ValueError("Audio từ vựng im lặng hoặc quá nhỏ; cần render lại.")


def pad_silence_mp3(data: bytes, lead_ms: int = _PAD_LEAD_MS, trail_ms: int = _PAD_TRAIL_MS) -> bytes:
    """Wrap mp3 bytes in leading + trailing digital silence and re-encode to mp3.

    Fixes the user-reported "âm thanh bị trim mất phần đầu/cuối": OpenAI tts-1
    renders a short single-word headword starting at t≈0 and ending at EOF, so the
    player clips the first/last sound. Padding moves the spoken content off both
    edges. Best-effort: if pydub/ffmpeg is unavailable or the bytes don't decode,
    log and return the ORIGINAL bytes — generation must never hard-fail on a
    cosmetic post-process step."""
    if not data:
        return data
    try:
        from pydub import AudioSegment
        seg = AudioSegment.from_file(io.BytesIO(data), format="mp3")
        lead = AudioSegment.silent(duration=lead_ms, frame_rate=seg.frame_rate)
        trail = AudioSegment.silent(duration=trail_ms, frame_rate=seg.frame_rate)
        out = lead + seg + trail
        buf = io.BytesIO()
        out.export(buf, format="mp3")
        return buf.getvalue()
    except Exception as exc:  # noqa: BLE001 — never fail generation on padding
        logger.warning("[tts_audio] silence-pad failed (%s) — using unpadded audio", exc)
        return data


async def get_or_create_audio(text: str, voice: str = DEFAULT_VOICE) -> tuple[str, bool]:
    """Async OpenAI path (used by /tts-adjacent flows + the #551 pregen script).
    Hash-skip: existing object → URL without calling TTS (did_synthesize=False)."""
    engine = active_tts_engine()
    if engine == "off":
        raise TTSDisabledError("QUESTION_TTS_ENGINE is set to 'off'")
    resolved_voice = resolve_tts_voice(voice, engine=engine, allow_override=True)
    path_engine = "openai" if engine == "openai_tts1" else REALTIME_ENGINE
    path = audio_path(text, resolved_voice, path_engine)
    if audio_exists(path):
        return public_url(path), False
    if synthesize_mp3 is _DEFAULT_SYNTHESIZE_MP3:
        res = await synthesize_mp3_with_usage(
            text, resolved_voice, allow_voice_override=True,
        )
        actual_engine = "openai" if res.model == _MODEL else REALTIME_ENGINE
        actual_path = audio_path(text, res.voice, actual_engine)
        if actual_path != path and await asyncio.to_thread(audio_exists, actual_path):
            return public_url(actual_path), False
        path = actual_path
        data = res.audio_bytes
    else:
        data = await synthesize_mp3(text, resolved_voice)
    data = pad_silence_mp3(data)
    upload_mp3(path, data)
    return public_url(path), True


# ── Engine-selectable SYNC path (V-eleven; used by the admin BackgroundTask) ───
# The admin "Generate voice" job runs as a FastAPI BackgroundTask (sync → thread
# pool), so both engines use blocking calls here — no event-loop blocking.

ELEVENLABS_MODEL_DEFAULT = "eleven_multilingual_v2"
VALID_ENGINES = ("openai", REALTIME_ENGINE, "elevenlabs")


def _synth_openai_sync(text: str, voice: str = DEFAULT_VOICE, *, feature: str = "vocab_tts") -> bytes:
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("question_tts")
    if not settings.OPENAI_API_KEY:
        raise RuntimeError("OPENAI_API_KEY not configured")
    guard_model(_MODEL)
    _guard_tts_estimate_and_cap("openai", _MODEL, text, feature=feature)
    import openai
    client = openai.OpenAI(api_key=settings.OPENAI_API_KEY, timeout=30.0)  # Mục 12 (B4): bound a hung TTS call
    resp = client.audio.speech.create(
        model=_MODEL,
        voice=(voice if voice in OPENAI_VOICES else DEFAULT_VOICE),  # type: ignore[arg-type]
        input=text,
        response_format="mp3",
    )
    return resp.content


def _synth_elevenlabs_sync(text: str, *, feature: str = "vocab_tts") -> bytes:
    """ElevenLabs TTS (en-GB voice from config). Mirrors listening_renderer's REST
    call: POST /v1/text-to-speech/{voice_id} with xi-api-key → mp3 bytes."""
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("question_tts")
    if not settings.ELEVENLABS_API_KEY:
        raise RuntimeError("ELEVENLABS_API_KEY not configured")
    el_model = settings.VOCAB_TTS_ELEVENLABS_MODEL or ELEVENLABS_MODEL_DEFAULT
    _guard_tts_estimate_and_cap("elevenlabs", el_model, text, feature=feature)
    import requests
    voice_id = settings.VOCAB_TTS_ELEVENLABS_VOICE_ID
    url = f"https://api.elevenlabs.io/v1/text-to-speech/{voice_id}"
    headers = {
        "xi-api-key": settings.ELEVENLABS_API_KEY,
        "Content-Type": "application/json",
        "Accept": "audio/mpeg",
    }
    payload = {
        "text": text,
        "model_id": settings.VOCAB_TTS_ELEVENLABS_MODEL or ELEVENLABS_MODEL_DEFAULT,
        "voice_settings": {"stability": 0.5, "similarity_boost": 0.5},
    }
    resp = requests.post(url, headers=headers, json=payload, timeout=120)
    resp.raise_for_status()
    return resp.content


KOKORO_MODEL_TAG = "v1.0"
KOKORO_DEFAULT_VOICE = "bf_emma"      # British female — IELTS examiner register
# Keep the operational allow-list explicit. A voice must be verified with the
# pinned Kokoro model before batch jobs may select it.
KOKORO_VOICES = frozenset({KOKORO_DEFAULT_VOICE})
_KOKORO_SAMPLE_RATE = 24000
# Kokoro voice ids are `<lang><gender>_<name>`; the first letter picks the
# grapheme-to-phoneme language. 'b' = British English, which is what an IELTS
# examiner sounds like — 'a' (American) would teach the wrong listening target.
_KOKORO_LANG_OF = {"a": "a", "b": "b"}


def _synth_kokoro_sync(text: str, voice: str = KOKORO_DEFAULT_VOICE) -> bytes:
    """Kokoro TTS (chạy CỤC BỘ) → mp3 bytes.

    Runs on this machine rather than through an API: question audio is rendered
    once, in bulk, for a fixed bank — there is no per-request latency to pay and
    no reason to send the same few hundred sentences to a paid endpoint every
    time the bank grows.

    Raises RuntimeError with an actionable message when the package is missing,
    because the alternative — silently falling back to another engine — would mix
    two different voices inside one exam paper without anyone noticing.
    """
    try:
        from kokoro import KPipeline
    except ImportError as exc:
        raise RuntimeError(
            "kokoro chưa được cài. Cài bằng: pip install kokoro soundfile "
            "(kèm torch). Không tự rơi về engine khác — trộn hai giọng trong "
            "cùng một đề thi là lỗi không ai nhìn ra."
        ) from exc

    import numpy as np
    from pydub import AudioSegment

    lang = _KOKORO_LANG_OF.get((voice or "")[:1], "b")
    pipeline = _kokoro_pipeline(lang)
    chunks = [audio for _gs, _ps, audio in pipeline(vocabulary_speech_text(text), voice=voice)]
    if not chunks:
        raise RuntimeError(f"Kokoro không sinh được audio cho: {text[:60]!r}")

    samples = np.concatenate([np.asarray(c, dtype="float32") for c in chunks])
    # float32 [-1, 1] → PCM16, the only format pydub reads without a temp file.
    pcm16 = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()
    seg = AudioSegment(data=pcm16, sample_width=2,
                       frame_rate=_KOKORO_SAMPLE_RATE, channels=1)
    buf = io.BytesIO()
    seg.export(buf, format="mp3")
    return buf.getvalue()


_KOKORO_PIPELINES: dict = {}


def _kokoro_pipeline(lang: str):
    """One pipeline per language, reused.

    Building it loads the model — several seconds and a few hundred MB. Rendering
    a bank of hundreds of questions would otherwise pay that on every single
    line."""
    if lang not in _KOKORO_PIPELINES:
        from kokoro import KPipeline
        _KOKORO_PIPELINES[lang] = KPipeline(lang_code=lang)
    return _KOKORO_PIPELINES[lang]


def synth_sync(
    text: str,
    engine: str = "openai",
    voice: str = DEFAULT_VOICE,
    *,
    feature: str = "vocab_tts",
) -> bytes:
    """Engine-dispatch (sync). engine='openai' | 'openai_realtime' | 'elevenlabs' | 'kokoro'."""
    if engine == "elevenlabs":
        data = _synth_elevenlabs_sync(text, feature=feature)
        ai_usage_logger.log_tts(
            user_id=None,
            session_id=None,
            service="elevenlabs",
            model=settings.VOCAB_TTS_ELEVENLABS_MODEL or ELEVENLABS_MODEL_DEFAULT,
            text_chars=len(text),
            feature=feature,
            operation="synthesize",
            metadata={"voice_id": settings.VOCAB_TTS_ELEVENLABS_VOICE_ID},
        )
        return data
    if engine == "kokoro":
        return _synth_kokoro_sync(text, voice)
    if engine in (REALTIME_ENGINE, REALTIME_MODEL):
        from services.rate_limit import enforce_ai_kill_switch
        enforce_ai_kill_switch("question_tts")
        if not settings.OPENAI_API_KEY:
            raise RuntimeError("OPENAI_API_KEY not configured")
        resolved_voice = resolve_tts_voice(
            voice, engine=REALTIME_ENGINE, allow_override=True,
        )
        try:
            res = _synth_realtime_sync_with_usage(text, resolved_voice, feature=feature)
        except RealtimeTTSError as exc:
            if exc.result is not None:
                ai_usage_logger.log_tts(
                    user_id=None,
                    session_id=None,
                    model=exc.result.model,
                    text_chars=len(text),
                    input_tokens=exc.result.input_tokens,
                    output_tokens=exc.result.output_tokens,
                    cache_read_tokens=exc.result.cache_read_tokens,
                    audio_input_tokens=exc.result.audio_input_tokens,
                    audio_output_tokens=exc.result.audio_output_tokens,
                    text_output_tokens=exc.result.text_output_tokens,
                    has_usage=exc.result.has_usage,
                    feature=feature,
                    operation="synthesize",
                    status="error",
                    error_code=type(exc.__cause__ or exc).__name__,
                    metadata={
                        "voice": exc.result.voice,
                        "failed": True,
                        "error": type(exc.__cause__ or exc).__name__,
                    },
                )
            raise
        ai_usage_logger.log_tts(
            user_id=None,
            session_id=None,
            model=res.model,
            text_chars=len(text),
            input_tokens=res.input_tokens,
            output_tokens=res.output_tokens,
            cache_read_tokens=res.cache_read_tokens,
            audio_input_tokens=res.audio_input_tokens,
            audio_output_tokens=res.audio_output_tokens,
            text_output_tokens=res.text_output_tokens,
            has_usage=res.has_usage,
            feature=feature,
            operation="synthesize",
            metadata={"voice": res.voice},
        )
        return res.audio_bytes
    data = _synth_openai_sync(text, voice, feature=feature)
    ai_usage_logger.log_tts(
        user_id=None,
        session_id=None,
        model=_MODEL,
        text_chars=len(text),
        feature=feature,
        operation="synthesize",
    )
    return data


def get_or_create_audio_sync(
    text: str, engine: str = "openai", voice: str = DEFAULT_VOICE,
) -> tuple[str, bool]:
    """Sync (public_url, did_synthesize) for the chosen engine. Hash-skip per
    (text, voice, engine): same engine re-run → skip; different engine → new path."""
    path = audio_path(text, voice, engine)
    if audio_exists(path):
        return public_url(path), False
    data = synth_sync(text, engine, voice)
    data = pad_silence_mp3(data)
    upload_mp3(path, data)
    return public_url(path), True
