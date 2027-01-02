"""
services/azure_pronunciation.py — Azure Cognitive Services Pronunciation Assessment

Uses the Azure Speech REST API with a Pronunciation-Assessment header.
No Azure SDK required — just httpx (already in the project).

Supported audio content-types (pass as content_type):
  audio/webm; codecs=opus   — browser MediaRecorder default
  audio/ogg; codecs=opus
  audio/wav                 — PCM WAV
  audio/mpeg                — MP3

IELTS context:
  reference_text is optional. When omitted, Azure runs in free-speech mode —
  it transcribes what it hears and then assesses pronunciation against that
  transcription. This is more appropriate for IELTS speaking (open answers)
  than strict reading-aloud comparison.

Required env vars:
  AZURE_SPEECH_KEY     — Azure Cognitive Services subscription key
  AZURE_SPEECH_REGION  — region slug, e.g. "eastus", "southeastasia"

Azure docs:
  https://learn.microsoft.com/azure/ai-services/speech-service/rest-speech-to-text-short
  https://learn.microsoft.com/azure/ai-services/speech-service/pronunciation-assessment-tool
"""

import asyncio
import base64
import json
import logging
import struct
import subprocess
import time
from contextvars import ContextVar
from typing import Optional

from services.io_threads import run_cpu_heavy

# Set when a caller (e.g. grading._azure_assess_bounded) already ran
# _convert_to_wav via run_cpu_heavy BEFORE starting its outer wait_for timeout,
# so wait time for the CPU slot never eats into the Azure timeout (1142).
_skip_inline_wav: ContextVar[bool] = ContextVar("azure_skip_inline_wav", default=False)

import httpx

from config import settings
from services import ai_usage_logger

logger = logging.getLogger(__name__)

_API_TIMEOUT = 90  # generous — 2-3 min audio can take ~30 s to process


# ── Audio conversion ───────────────────────────────────────────────────────────

def has_wav_audio_samples(wav_bytes: bytes) -> bool:
    """Return True iff `wav_bytes` is a RIFF/WAVE stream containing >=1 byte
    of actual audio payload after the ``data`` chunk header.

    When ffmpeg writes WAV to a pipe, the ``data`` chunk's declared size field
    is often ``0xFFFFFFFF`` (unknown length). We therefore count actual bytes
    remaining in ``wav_bytes`` instead of trusting the header field alone, so
    a 78-byte header-only WAV is rejected while very short real clips pass.
    """
    if not wav_bytes or len(wav_bytes) < 12:
        return False
    if wav_bytes[:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        return False
    pos = 12
    total = len(wav_bytes)
    while pos + 8 <= total:
        chunk_id = wav_bytes[pos : pos + 4]
        chunk_size = struct.unpack_from("<I", wav_bytes, pos + 4)[0]
        data_start = pos + 8
        if chunk_id == b"data":
            if chunk_size == 0xFFFFFFFF:
                actual_bytes = total - data_start
            else:
                actual_bytes = min(chunk_size, total - data_start)
            return actual_bytes > 0
        if chunk_size == 0xFFFFFFFF:
            return False
        pos = data_start + chunk_size + (chunk_size & 1)
    return False


def _convert_to_wav(audio_bytes: bytes) -> bytes | None:
    """
    Convert any browser audio (WebM/Opus, OGG, MP4, etc.) to WAV PCM 16 kHz
    mono 16-bit using ffmpeg via stdin→stdout (no temp files).

    WAV PCM is the most reliably decoded format by the Azure Speech REST API;
    WebM containers can cause InitialSilenceTimeout even when the audio is valid.

    Returns converted WAV bytes, or None if ffmpeg is unavailable or fails.
    Callers should fall back to the original bytes when None is returned.
    """
    try:
        proc = subprocess.run(
            [
                "ffmpeg", "-y",
                "-protocol_whitelist", "pipe",
                "-i", "pipe:0",         # read from stdin
                "-ar", "16000",         # 16 kHz — Azure Speech optimal sample rate
                "-ac", "1",             # mono
                "-sample_fmt", "s16",   # 16-bit signed PCM
                "-f", "wav",
                "pipe:1",               # write to stdout
            ],
            input=audio_bytes,
            capture_output=True,
            timeout=30,
        )
        if proc.returncode == 0 and has_wav_audio_samples(proc.stdout):
            logger.info(
                "[azure_pron] ffmpeg WAV conversion OK: %d B → %d B",
                len(audio_bytes), len(proc.stdout),
            )
            return proc.stdout
        else:
            logger.warning(
                "[azure_pron] ffmpeg returned code %d (bytes=%d)  stderr=%s",
                proc.returncode,
                len(proc.stdout),
                proc.stderr.decode(errors="replace")[:300],
            )
            return None
    except FileNotFoundError:
        logger.warning("[azure_pron] ffmpeg not found in PATH — skipping WAV conversion")
        return None
    except subprocess.TimeoutExpired:
        logger.warning("[azure_pron] ffmpeg conversion timed out (>30 s)")
        return None
    except Exception as exc:
        logger.warning("[azure_pron] ffmpeg conversion error: %s", exc)
        return None


# ── Assessment config ──────────────────────────────────────────────────────────

def _assessment_header(
    reference_text: str = "",
    *,
    enable_miscue: bool = False,
    enable_prosody: bool = True,
) -> str:
    """Build the base64-encoded Pronunciation-Assessment header value."""
    config = {
        "ReferenceText":          reference_text,
        "GradingSystem":          "HundredMark",
        "Granularity":            "Phoneme",       # Sprint 15.1 — phoneme scores (superset of Word) for the drill-down
        "Dimension":              "Comprehensive", # Returns all 4 sub-scores (PronScore, Fluency, Accuracy, Completeness)
        "EnableMiscue":           enable_miscue,   # True only for strict reading assessment
        "EnableProsodyAssessment": enable_prosody, # Prosody is currently en-US only
    }
    encoded = base64.b64encode(json.dumps(config, separators=(",", ":")).encode()).decode()
    logger.debug(f"[PRON] assessment_header config={json.dumps(config)}  encoded_len={len(encoded)}")
    return encoded


# ── Weak-phoneme extraction (Sprint 15.1) ───────────────────────────────────────

def extract_weak_phonemes(
    azure_response: dict,
    threshold: float = 70.0,
    top_n: int = 5,
) -> list[dict]:
    """Flatten Azure's per-word ``Phonemes`` (Granularity=Phoneme) into the
    session's weakest phonemes for the drill-down.

    Symbols are SAPI phones (e.g. ``ih``, ``ay`` — verified from a live capture,
    NOT IPA); scores are HundredMark 0–100. Returns up to ``top_n`` phonemes
    scoring below ``threshold``, ascending by score, each with its word context.
    Returns ``[]`` when there is no phoneme data (e.g. legacy Word-granularity
    payloads) — Pattern #29 graceful degradation.
    """
    nbest = (azure_response or {}).get("NBest") or []
    if not nbest:
        return []
    weak: list[dict] = []
    for w_idx, w in enumerate(nbest[0].get("Words") or []):
        word_str = w.get("Word", "")
        for p in (w.get("Phonemes") or []):
            sym = p.get("Phoneme")
            score = p.get("AccuracyScore")
            if sym is None or score is None:
                continue
            if float(score) < threshold:
                weak.append({
                    "symbol":     sym,
                    "score":      round(float(score), 1),
                    "word":       word_str,
                    "word_index": w_idx,
                })
    weak.sort(key=lambda x: x["score"])
    return weak[:top_n]


# ── Normalizer ─────────────────────────────────────────────────────────────────

def _normalize(azure_response: dict) -> dict:
    """
    Flatten Azure's nested JSON into a clean app-friendly structure.

    Returns:
    {
        "pronunciation_score":     float | None,  # PronScore 0–100
        "fluency_score":           float | None,
        "accuracy_score":          float | None,
        "completeness_score":      float | None,
        "words":                   list[dict],    # word-level results
        "short_summary":           list[str],     # 2–3 human-readable comments
        "raw_payload":             dict,          # stored verbatim in DB
    }
    """
    nbest = azure_response.get("NBest", [])
    if not nbest:
        return {
            "pronunciation_score":  None,
            "fluency_score":        None,
            "accuracy_score":       None,
            "completeness_score":   None,
            "words":                [],
            "weak_phonemes":        [],
            "short_summary":        [
                "Lần này chưa thu được đủ dữ liệu để nhận xét phát âm — bạn thử nói to và rõ hơn một chút nhé."
            ],
            "raw_payload": azure_response,
        }

    best = nbest[0]

    # Scores are flat on NBest[0] (not nested under PronunciationAssessment)
    pron_score   = best.get("PronScore")
    fluency      = best.get("FluencyScore")
    accuracy     = best.get("AccuracyScore")
    completeness = best.get("CompletenessScore")
    prosody      = best.get("ProsodyScore")   # present when EnableProsodyAssessment=True

    logger.debug(
        f"[PRON] scores: PronScore={pron_score}  Fluency={fluency}  "
        f"Accuracy={accuracy}  Completeness={completeness}  Prosody={prosody}"
    )

    # Word-level: fields are flat on each word object (not nested under PronunciationAssessment)
    raw_words     = best.get("Words", [])
    words         = []
    mispronounced = []

    for w in raw_words:
        acc      = w.get("AccuracyScore")
        err      = w.get("ErrorType", "None")
        feedback = w.get("Feedback")          # present when EnableProsodyAssessment=True
        word_str = w.get("Word", "")

        # Sprint 15.1 — per-word phoneme scores (Granularity=Phoneme). Empty for
        # legacy Word-granularity payloads, so old sessions degrade gracefully.
        phonemes = [
            {"symbol": p.get("Phoneme"), "score": round(float(p["AccuracyScore"]), 1)}
            for p in (w.get("Phonemes") or [])
            if p.get("Phoneme") is not None and p.get("AccuracyScore") is not None
        ]

        words.append({
            "word":           word_str,
            "accuracy_score": acc,
            "error_type":     err,
            "feedback":       feedback,
            "phonemes":       phonemes,
        })

        if (err and err != "None") or (acc is not None and acc < 60):
            mispronounced.append((word_str, acc))

    summary = _build_summary(pron_score, fluency, accuracy, completeness, mispronounced)

    def _r(v):
        return round(v, 1) if v is not None else None

    return {
        "pronunciation_score":  _r(pron_score),
        "fluency_score":        _r(fluency),
        "accuracy_score":       _r(accuracy),
        "completeness_score":   _r(completeness),
        "prosody_score":        _r(prosody),
        "words":                words,
        "weak_phonemes":        extract_weak_phonemes(azure_response),
        "short_summary":        summary,
        "raw_payload":          azure_response,
    }


def _weakest_words(flagged: list[tuple[str, Optional[float]]], limit: int = 4) -> list[str]:
    """Distinct words to practise, lowest score first; unscored words last."""
    lowest: dict[str, tuple[float, str]] = {}
    for word, score in flagged:
        word = (word or "").strip()
        rank = float(score) if score is not None else float("inf")
        key = word.casefold()
        if word and (key not in lowest or rank < lowest[key][0]):
            lowest[key] = (rank, word)
    return [word for _, word in sorted(lowest.values(), key=lambda item: item[0])[:limit]]


def _build_summary(
    pron:          Optional[float],
    fluency:       Optional[float],
    accuracy:      Optional[float],
    completeness:  Optional[float],
    mispronounced: list[tuple[str, Optional[float]]],
) -> list[str]:
    lines: list[str] = []

    if pron is not None:
        if pron >= 80:
            lines.append("Phát âm của bạn khá tốt — người nghe hoàn toàn có thể hiểu rõ ý bạn muốn truyền đạt.")
        elif pron >= 65:
            lines.append("Bạn đã truyền đạt khá rõ ý, tuy nhiên sẽ tốt hơn nếu chú ý thêm đến độ rõ của từng từ.")
        else:
            lines.append("Hãy chú ý làm rõ từng âm khi nói — luyện chậm trước, sau đó tăng tốc dần sẽ giúp ích nhiều.")

    if fluency is not None and fluency < 65:
        lines.append("Bạn có thể luyện thêm cách nói liên tục, tránh dừng lại giữa chừng để câu nói nghe tự nhiên hơn.")
    elif fluency is not None and fluency >= 80 and pron is not None and pron >= 80:
        lines.append("Tốc độ và nhịp nói khá tự nhiên — đây là điểm cộng lớn trong IELTS Speaking.")

    sample = _weakest_words(mispronounced)
    if sample:
        joined = ", ".join(f'"{w}"' for w in sample)
        lines.append(f"Bạn nên dành thêm thời gian luyện phát âm các từ: {joined}.")

    if not lines:
        lines.append("Nhìn chung phần trả lời khá ổn — hãy tiếp tục duy trì phong cách nói tự nhiên này.")

    return lines[:3]


def _preflight_assessment() -> tuple[dict | None, str, str]:
    """Run pronunciation early-exit checks before any ffmpeg WAV conversion.

    Returns ``(fixture_result, key, region)``. Raises the same errors as
    ``assess_pronunciation`` when the kill switch is on or Azure credentials
    are missing. Shared by ``assess_pronunciation`` and
    ``grading._azure_assess_bounded`` so rules live in one place (1142 / #4080).
    """
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("pronunciation")
    from services import provider_fixtures
    if provider_fixtures.fixture_mode_enabled():
        return provider_fixtures.fixture_pronunciation(), "", ""
    key = getattr(settings, "AZURE_SPEECH_KEY", "") or ""
    region = getattr(settings, "AZURE_SPEECH_REGION", "") or ""
    if not key or not region:
        raise ValueError(
            "AZURE_SPEECH_KEY và AZURE_SPEECH_REGION phải được khai báo trong .env"
        )
    return None, key, region


# ── Public API ─────────────────────────────────────────────────────────────────

async def assess_pronunciation(
    audio_bytes:    bytes,
    content_type:   str = "audio/webm; codecs=opus",
    locale:         str = "en-US",
    reference_text: str = "",
    enable_miscue:  bool = False,
    enable_prosody: bool = True,
    usage_user_id: str | None = None,
    usage_session_id: str | None = None,
    usage_resource_type: str | None = None,
    usage_resource_id: str | None = None,
    usage_event_id: str | None = None,
    audio_seconds: float | None = None,
) -> dict:
    """
    Call Azure Pronunciation Assessment REST API.

    Args:
        audio_bytes:    Raw audio bytes from Supabase Storage.
        content_type:   MIME type passed verbatim as Content-Type to Azure.
        locale:         BCP-47 locale, default "en-US".
        reference_text: Optional transcript for comparison (free-speech if empty).
        enable_miscue:  Detect omissions/insertions for strict read-aloud work.
        enable_prosody: Request the paid prosody add-on (currently en-US only).

    Returns: Normalized dict from _normalize().
    Raises:
        ValueError:   AZURE_SPEECH_KEY or AZURE_SPEECH_REGION not set.
        RuntimeError: Azure returned a non-200 or non-JSON response.
    """
    fixture_result, key, region = _preflight_assessment()
    if fixture_result is not None:
        return fixture_result

    url = (
        f"https://{region}.stt.speech.microsoft.com"
        f"/speech/recognition/conversation/cognitiveservices/v1"
        f"?language={locale}&format=detailed"
    )

    # Convert to WAV PCM before sending — WAV is universally decoded by Azure
    # without container-parsing issues that cause InitialSilenceTimeout on WebM.
    # Audit 2026-07-02: _convert_to_wav shells out to ffmpeg via a BLOCKING
    # subprocess.run (up to 30s). 1142: run via run_cpu_heavy so queued ffmpeg
    # calls wait on the event loop before borrowing a worker thread.
    if _skip_inline_wav.get():
        wav_bytes = None
    else:
        wav_bytes = await run_cpu_heavy(_convert_to_wav, audio_bytes)
    if wav_bytes:
        send_bytes        = wav_bytes
        send_content_type = "audio/wav"
        logger.debug(f"[PRON] WAV conversion OK: {content_type} {len(audio_bytes)}B → WAV {len(wav_bytes)}B")
    else:
        # ffmpeg unavailable or failed — fall back to original bytes
        send_bytes        = audio_bytes
        send_content_type = content_type
        logger.debug(f"[PRON] WAV conversion SKIPPED — sending original {content_type} {len(audio_bytes)}B")

    headers = {
        "Ocp-Apim-Subscription-Key": key,
        "Content-Type":              send_content_type,
        "Pronunciation-Assessment":  _assessment_header(
            reference_text,
            enable_miscue=enable_miscue,
            enable_prosody=enable_prosody,
        ),
        # NOTE: No Transfer-Encoding header — httpx sets Content-Length automatically
        # for pre-buffered bytes. Adding chunked here conflicted with Content-Length
        # and caused Azure to misparse the audio container start.
    }

    logger.debug(f"[PRON] → Azure POST {len(send_bytes)}B  content_type={send_content_type}  locale={locale}")

    request_started = time.monotonic()
    try:
        async with httpx.AsyncClient(timeout=_API_TIMEOUT) as client:
            resp = await client.post(url, headers=headers, content=send_bytes)
    except asyncio.CancelledError:
        # wait_for cancellation may arrive after Azure accepted the request, so
        # keep an explicit reconciliation row even though no response exists.
        ai_usage_logger.schedule_usage_log(ai_usage_logger.log_unpriced_usage_async(
            service="azure_speech",
            model="pronunciation-assessment",
            user_id=usage_user_id,
            session_id=usage_session_id,
            audio_seconds=audio_seconds,
            feature="pronunciation",
            operation="assess",
            status="cancelled",
            error_code="cancelled",
            latency_ms=int((time.monotonic() - request_started) * 1000),
            resource_type=(usage_resource_type or "response") if usage_resource_id else None,
            resource_id=usage_resource_id,
            usage_event_id=usage_event_id,
            metadata={"locale": locale, "prosody": enable_prosody},
        ))
        raise
    except Exception as exc:
        ai_usage_logger.schedule_usage_log(ai_usage_logger.log_unpriced_usage_async(
            service="azure_speech",
            model="pronunciation-assessment",
            user_id=usage_user_id,
            session_id=usage_session_id,
            audio_seconds=audio_seconds,
            feature="pronunciation",
            operation="assess",
            status="error",
            error_code=type(exc).__name__,
            latency_ms=int((time.monotonic() - request_started) * 1000),
            resource_type=(usage_resource_type or "response") if usage_resource_id else None,
            resource_id=usage_resource_id,
            usage_event_id=usage_event_id,
            metadata={"locale": locale, "prosody": enable_prosody},
        ))
        raise

    ai_usage_logger.schedule_usage_log(ai_usage_logger.log_unpriced_usage_async(
        service="azure_speech",
        model="pronunciation-assessment",
        user_id=usage_user_id,
        session_id=usage_session_id,
        audio_seconds=audio_seconds,
        feature="pronunciation",
        operation="assess",
        status="success" if resp.status_code == 200 else "error",
        error_code=(str(resp.status_code) if resp.status_code != 200 else None),
        latency_ms=int((time.monotonic() - request_started) * 1000),
        provider_request_id=(
            resp.headers.get("apim-request-id") or resp.headers.get("x-requestid")
        ),
        resource_type=(usage_resource_type or "response") if usage_resource_id else None,
        resource_id=usage_resource_id,
        usage_event_id=usage_event_id,
        metadata={
            "locale": locale,
            "prosody": enable_prosody,
            "http_status": resp.status_code,
        },
    ))

    logger.debug(f"[PRON] ← Azure HTTP {resp.status_code}  response_size={len(resp.content)}B")

    if resp.status_code != 200:
        logger.error(f"[PRON] Azure API error {resp.status_code}: {resp.text[:300]}")
        raise RuntimeError(
            f"Azure trả về lỗi {resp.status_code}: {resp.text[:200]}"
        )

    try:
        data = resp.json()
    except Exception as exc:
        logger.warning(f"[PRON] Non-JSON response: {resp.text[:200]}")
        raise RuntimeError(f"Azure response không phải JSON hợp lệ: {exc}") from exc

    recognition_status = data.get("RecognitionStatus", "MISSING")
    nbest = data.get("NBest", [])
    display_text = data.get("DisplayText", "")

    logger.debug(f"[PRON] RecognitionStatus={recognition_status}  NBest={len(nbest)}  DisplayText={display_text[:60]!r}")

    if nbest:
        best = nbest[0]
        # Scores are flat on NBest[0] (confirmed from actual Azure response shape)
        logger.debug(
            f"[PRON] NBest[0] PronScore={best.get('PronScore')}  Fluency={best.get('FluencyScore')}  "
            f"Accuracy={best.get('AccuracyScore')}  Completeness={best.get('CompletenessScore')}  "
            f"Prosody={best.get('ProsodyScore')}  Words={len(best.get('Words', []))}"
        )
    else:
        safe_keys = {k: (v if not isinstance(v, (dict, list)) else type(v).__name__) for k, v in data.items()}
        logger.warning("[azure_pron] NBest is empty. Full response shape: %s", safe_keys)

    return _normalize(data)
