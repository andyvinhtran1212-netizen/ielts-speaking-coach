"""
routers/tts.py — Text-to-speech endpoint using OpenAI TTS API

POST /tts
  JSON body: { "text": "...", "voice": "nova", "session_id": "<uuid>"? }
  Returns:   audio/mpeg bytes

Voice options (OpenAI): alloy, echo, fable, onyx, nova, shimmer
  nova    — bright, clear, female  (recommended for IELTS examiner)
  shimmer — warm, female
  onyx    — deep, male

Cost: tts-1 = $0.015 / 1K chars  (~1–2 cents per question read-aloud)

Guards (F05): per-IP minute throttle, Speaking entitlement, then a per-user
daily quota — all before the OpenAI call. Signup is open, so an account that
never redeemed a code must not be able to spend TTS budget. An optional owned
session_id lets a class-assignment session pass the guard without a Speaking
access-code scope, as it does for the other Speaking steps. Both quotas fail
closed (AIBUDGET-0033 FR-006): a cap of zero or less, or a quota lookup error,
answers 503 ``ai_budget_exhausted`` and never reaches OpenAI.
"""

import asyncio
import logging
import time
from collections import deque
from uuid import UUID

from fastapi import APIRouter, HTTPException, Header, Request
from fastapi.responses import Response

from services.model_retirement import ModelRetiredError
from pydantic import BaseModel, Field

from config import settings
from database import supabase_admin
from routers.auth import get_supabase_user
from routers.sessions import require_speaking_entitlement
from services import activation_gate, ai_usage_logger, runtime_flags, tts_audio
from services.ai_budget import AIBudgetRefused
from services.rate_limit import (
    PaidAIQuotaRefused,
    counted_rows,
    enforce_ai_kill_switch,
    refuse_paid_ai,
    require_paid_ai_cap,
    vn_today_start,
    vn_tomorrow_start,
)
from services.request_safety import request_client_ip
from services.tts_audio import RealtimeTTSError, TTSDisabledError, synthesize_mp3

logger = logging.getLogger(__name__)

router = APIRouter(tags=["tts"])

_MAX_TEXT_LEN = 4096   # OpenAI TTS hard limit is 4096 chars


class TTSRequest(BaseModel):
    question_id: UUID | None = None
    text: str | None = Field(default=None, max_length=_MAX_TEXT_LEN)
    voice: str = Field(default="nova")
    session_id: UUID | None = None


# ── Per-IP throttle ───────────────────────────────────────────────────────────
# In-memory sliding window, per worker (same posture as RequestSafetyMiddleware
# and /auth/activate): N workers/instances allow N× the budget. The per-user
# daily quota below is the durable cap; this only blunts bursts from one IP.
_IP_WINDOW_SECONDS = 60
_IP_SWEEP_THRESHOLD = 10_000
_ip_hits: dict[str, deque] = {}
_FEATURE = "question_tts"


def _client_ip(request: Request | None) -> str | None:
    # Same key as RequestSafetyMiddleware: X-Real-IP → rightmost untrusted
    # XFF hop → peer. Only configured proxy CIDRs may be skipped; an invalid
    # hop stops the scan (PC-J202/J183, PC-J520).
    return request_client_ip(request)


def _throttle_ip(request: Request | None) -> None:
    budget = require_paid_ai_cap(settings.TTS_IP_MAX_PER_MINUTE,
                                 quota="TTS_IP_MAX_PER_MINUTE", feature=_FEATURE)
    ip = _client_ip(request)
    if not ip:
        return
    now = time.monotonic()
    cutoff = now - _IP_WINDOW_SECONDS
    if len(_ip_hits) > _IP_SWEEP_THRESHOLD:
        for key in [k for k, q in _ip_hits.items() if not q or q[-1] <= cutoff]:
            del _ip_hits[key]
    hits = _ip_hits.setdefault(ip, deque())
    while hits and hits[0] <= cutoff:
        hits.popleft()
    if len(hits) >= budget:
        retry_after = max(1, int(hits[0] - cutoff) + 1)
        logger.info("[tts] BLOCK ip budget=%d/min", budget)
        raise HTTPException(
            status_code=429,
            detail={
                "error": "rate_limit_exceeded",
                "message": "Quá nhiều yêu cầu đọc câu hỏi. Vui lòng thử lại sau.",
                "exercise_type": "TTS_IP",
                "limit": budget,
                "retry_after": retry_after,
            },
            headers={"Retry-After": str(retry_after)},
        )
    hits.append(now)


# ── Per-user daily quota ──────────────────────────────────────────────────────
# Counts this endpoint's own ledger rows (ai_usage_logs, feature="question_tts",
# written only after a successful synth) since UTC midnight. Fail-CLOSED on a
# lookup error (FR-006): the call is refused with `budget_unavailable` instead
# of counting 0. Practice keeps its browser speech fallback (ui-states.md).
# The ledger write is scheduled in the background, so concurrent requests can
# overshoot by the number in flight; daily row count limits total requests per user.

def _count_tts_today(user_id: str) -> int:
    try:
        res = (
            supabase_admin.table("ai_usage_logs")
            .select("id", count="exact")
            .eq("user_id", user_id)
            .eq("feature", "question_tts")
            .gte("created_at", vn_today_start().isoformat())
            .or_("status.is.null,status.neq.error")
            .execute()
        )
    except Exception as e:
        logger.warning("[tts] quota lookup failed user=%s: %s", user_id, e)
        raise refuse_paid_ai("budget_unavailable", feature=_FEATURE,
                             quota="TTS_DAILY_LIMIT_PER_USER") from e
    return counted_rows(res, quota="TTS_DAILY_LIMIT_PER_USER", feature=_FEATURE)


def _enforce_daily_quota(user_id: str) -> None:
    daily_limit = require_paid_ai_cap(settings.TTS_DAILY_LIMIT_PER_USER,
                                      quota="TTS_DAILY_LIMIT_PER_USER", feature=_FEATURE)
    used = _count_tts_today(user_id)
    if used >= daily_limit:
        reset_at = vn_tomorrow_start().isoformat()
        logger.info(
            "[tts] BLOCK user=%s used=%d limit=%d reset_at=%s",
            user_id, used, daily_limit, reset_at,
        )
        raise HTTPException(
            status_code=429,
            detail={
                "error": "rate_limit_exceeded",
                "message": f"Đã đạt giới hạn {daily_limit} lượt đọc câu hỏi trong ngày. Vui lòng thử lại sau.",
                "exercise_type": "TTS",
                "limit": daily_limit,
                "used": used,
                "reset_at": reset_at,
            },
        )


def _load_owned_session(user_id: str, session_id: UUID | None) -> dict | None:
    # No resume-window check (require_resume_active): reading an already-loaded
    # question aloud writes nothing to the session, and a review or resumed
    # player must keep its voice. Spend stays bounded by entitlement + quotas.
    if session_id is None:
        return None
    try:
        result = (
            supabase_admin.table("sessions")
            .select("id, mode, status, class_assignment_item_id")
            .eq("id", str(session_id))
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[tts] session lookup failed session=%s: %s", session_id, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi tải phiên luyện. Vui lòng thử lại.") from None
    if not result.data:
        raise HTTPException(status_code=404, detail="Session không tồn tại")
    return result.data[0]


def _resolve_db_question_text(
    user_id: str,
    question_id: UUID,
    session_id: UUID | None,
) -> str:
    """Resolve authoritative question_text from DB for POST /tts (G4-3).

    Arbitrary client text outside DB questions is never synthesized.
    """
    qid = str(question_id)
    try:
        q_res = (
            supabase_admin.table("questions")
            .select("id, session_id, question_text")
            .eq("id", qid)
            .limit(1)
            .execute()
        )
    except Exception as e:
        logger.error("[tts] question lookup failed question=%s: %s", qid, e, exc_info=True)
        raise HTTPException(status_code=500, detail="Lỗi khi tải câu hỏi. Vui lòng thử lại.") from None

    canonical = ""
    if q_res.data:
        q_row = q_res.data[0]
        q_session_id = q_row.get("session_id")
        if session_id is not None:
            if str(q_session_id or "") != str(session_id):
                raise HTTPException(status_code=404, detail="Câu hỏi không tồn tại trong session này")
        else:
            try:
                s_res = (
                    supabase_admin.table("sessions")
                    .select("id")
                    .eq("id", str(q_session_id or ""))
                    .eq("user_id", user_id)
                    .limit(1)
                    .execute()
                )
            except Exception as e:
                logger.error("[tts] question session lookup failed question=%s: %s", qid, e, exc_info=True)
                raise HTTPException(status_code=500, detail="Lỗi khi tải câu hỏi. Vui lòng thử lại.") from None
            if not s_res.data:
                raise HTTPException(status_code=404, detail="Câu hỏi không tồn tại")
        canonical = str(q_row.get("question_text") or "").strip()
    elif session_id is None:
        try:
            tq_res = (
                supabase_admin.table("topic_questions")
                .select("id, question_text")
                .eq("id", qid)
                .eq("is_active", True)
                .limit(1)
                .execute()
            )
        except Exception as e:
            logger.error("[tts] topic question lookup failed question=%s: %s", qid, e, exc_info=True)
            raise HTTPException(status_code=500, detail="Lỗi khi tải câu hỏi. Vui lòng thử lại.") from None
        if not tq_res.data:
            raise HTTPException(
                status_code=404,
                detail={"error_code": "tts_question_not_found", "message": "Câu hỏi không tồn tại trong ngân hàng đề."},
            )
        canonical = str(tq_res.data[0].get("question_text") or "").strip()
    else:
        raise HTTPException(status_code=404, detail="Câu hỏi không tồn tại trong session này")

    if not canonical:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "tts_question_empty", "message": "Câu hỏi không có nội dung văn bản để đọc."},
        )
    return canonical


@router.post("/tts")
async def text_to_speech(
    body: TTSRequest,
    authorization: str | None = Header(default=None),
    request: Request = None,
) -> Response:
    """
    Convert a DB-backed Speaking question to speech via OpenAI TTS. Returns audio/mpeg bytes.
    Used by the practice page to read questions aloud with a natural voice.
    """
    _throttle_ip(request)
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user["id"]

    # W-03 — activation before any lookup: an inactive account gets the
    # activation 403 whether or not session_id exists (the router gate already
    # confirmed this request, so this costs no query).
    activation_gate.ensure_account_active(user_id)
    require_speaking_entitlement(user_id, _load_owned_session(user_id, body.session_id))
    enforce_ai_kill_switch(_FEATURE)

    if body.question_id is None:
        raise HTTPException(
            status_code=422,
            detail={"error_code": "tts_question_required", "message": "Chỉ hỗ trợ đọc câu hỏi có trong ngân hàng đề."},
        )

    canonical_text = await asyncio.to_thread(
        _resolve_db_question_text, user_id, body.question_id, body.session_id,
    )
    if body.text is not None and body.text.strip():
        if " ".join(body.text.split()) != " ".join(canonical_text.split()):
            raise HTTPException(
                status_code=422,
                detail={"error_code": "tts_text_mismatch", "message": "Chỉ hỗ trợ đọc đúng nội dung câu hỏi trong đề."},
            )

    try:
        engine = tts_audio.active_tts_engine()
    except ValueError as e:
        logger.error("[tts] invalid QUESTION_TTS_ENGINE: %s", e)
        raise HTTPException(502, "Dịch vụ đọc mẫu đang lỗi. Vui lòng thử lại.") from None

    if engine == "off":
        logger.info("[tts] QUESTION_TTS_ENGINE=off — returning 503 for client speechSynthesis fallback")
        raise HTTPException(
            503,
            detail={
                "error_code": "tts_disabled",
                "message": "Dịch vụ đọc mẫu đang tạm tắt. Trình duyệt sẽ dùng giọng đọc dự phòng.",
            },
        )

    flag_enabled = await asyncio.to_thread(
        runtime_flags.is_enabled, "question_tts_ai", True, on_error=False,
    )
    if not flag_enabled:
        logger.info("[tts] question_tts_ai disabled/unavailable — returning 503 for client speechSynthesis fallback")
        raise HTTPException(
            503,
            detail={
                "error_code": "tts_disabled",
                "message": "Dịch vụ đọc mẫu đang tạm tắt. Trình duyệt sẽ dùng giọng đọc dự phòng.",
            },
        )

    if not settings.OPENAI_API_KEY:
        raise HTTPException(503, "OpenAI API key not configured — TTS unavailable")

    voice = tts_audio.resolve_tts_voice(body.voice, engine=engine)

    _enforce_daily_quota(user_id)

    try:
        # Single synth path; preserve monkeypatch compatibility when tests patch
        # routers.tts.synthesize_mp3 directly.
        if synthesize_mp3 is tts_audio.synthesize_mp3:
            tts_res = await tts_audio.synthesize_mp3_with_usage(canonical_text, voice)
            for pf in tts_res.prior_failures:
                ai_usage_logger.schedule_usage_log(ai_usage_logger.log_tts_async(
                    user_id=user_id,
                    session_id=None,
                    model=pf.result.model,
                    text_chars=len(canonical_text),
                    input_tokens=pf.result.input_tokens,
                    output_tokens=pf.result.output_tokens,
                    cache_read_tokens=pf.result.cache_read_tokens,
                    audio_input_tokens=pf.result.audio_input_tokens,
                    audio_output_tokens=pf.result.audio_output_tokens,
                    text_output_tokens=pf.result.text_output_tokens,
                    has_usage=pf.result.has_usage,
                    feature="question_tts",
                    operation="synthesize",
                    status="error",
                    error_code=pf.error,
                    metadata={"voice": pf.result.voice, "failed": True, "error": pf.error},
                ))
            audio_bytes = tts_res.audio_bytes
            log_kwargs = {
                "model": tts_res.model,
                "input_tokens": tts_res.input_tokens,
                "output_tokens": tts_res.output_tokens,
                "cache_read_tokens": tts_res.cache_read_tokens,
                "audio_input_tokens": tts_res.audio_input_tokens,
                "audio_output_tokens": tts_res.audio_output_tokens,
                "text_output_tokens": tts_res.text_output_tokens,
                "has_usage": tts_res.has_usage,
                "metadata": {"voice": tts_res.voice},
            }
        else:
            audio_bytes = await synthesize_mp3(canonical_text, voice)
            log_kwargs = {
                "model": tts_audio.active_tts_model() or "tts-1",
                "metadata": {"voice": voice},
            }
        logger.info(
            "[tts] generated %d bytes for %d chars (model=%s voice=%s)",
            len(audio_bytes), len(canonical_text), log_kwargs["model"], voice,
        )

        ai_usage_logger.schedule_usage_log(ai_usage_logger.log_tts_async(
            user_id=user_id,
            session_id=None,
            text_chars=len(canonical_text),
            feature="question_tts",
            operation="synthesize",
            **log_kwargs,
        ))

        return Response(
            content=audio_bytes,
            media_type="audio/mpeg",
            headers={"Cache-Control": "no-store"},
        )

    except TTSDisabledError:
        logger.info("[tts] OpenAI TTS disabled — returning 503 for client speechSynthesis fallback")
        raise HTTPException(
            503,
            detail={
                "error_code": "tts_disabled",
                "message": "Dịch vụ đọc mẫu đang tạm tắt. Trình duyệt sẽ dùng giọng đọc dự phòng.",
            },
        ) from None
    except ModelRetiredError:
        logger.warning("[tts] OpenAI TTS model retired — returning 503 for client speechSynthesis fallback")
        raise HTTPException(503, "Dịch vụ đọc mẫu đang tạm ngừng. Trình duyệt sẽ dùng giọng đọc dự phòng.") from None
    except RealtimeTTSError as e:
        for pf in e.prior_failures:
            ai_usage_logger.schedule_usage_log(ai_usage_logger.log_tts_async(
                user_id=user_id,
                session_id=None,
                model=pf.result.model,
                text_chars=len(canonical_text),
                input_tokens=pf.result.input_tokens,
                output_tokens=pf.result.output_tokens,
                cache_read_tokens=pf.result.cache_read_tokens,
                audio_input_tokens=pf.result.audio_input_tokens,
                audio_output_tokens=pf.result.audio_output_tokens,
                text_output_tokens=pf.result.text_output_tokens,
                has_usage=pf.result.has_usage,
                feature="question_tts",
                operation="synthesize",
                status="error",
                error_code=pf.error,
                metadata={"voice": pf.result.voice, "failed": True, "error": pf.error},
            ))
        if e.result is not None:
            err_name = type(e.__cause__ or e).__name__
            ai_usage_logger.schedule_usage_log(ai_usage_logger.log_tts_async(
                user_id=user_id,
                session_id=None,
                model=e.result.model,
                text_chars=len(canonical_text),
                input_tokens=e.result.input_tokens,
                output_tokens=e.result.output_tokens,
                cache_read_tokens=e.result.cache_read_tokens,
                audio_input_tokens=e.result.audio_input_tokens,
                audio_output_tokens=e.result.audio_output_tokens,
                text_output_tokens=e.result.text_output_tokens,
                has_usage=e.result.has_usage,
                feature="question_tts",
                operation="synthesize",
                status="error",
                error_code=err_name,
                metadata={
                    "voice": e.result.voice,
                    "failed": True,
                    "error": err_name,
                },
            ))
        logger.error("[tts] OpenAI TTS failed: %s", e, exc_info=True)
        raise HTTPException(502, "Dịch vụ đọc mẫu đang lỗi. Vui lòng thử lại.") from None
    except AIBudgetRefused as e:
        raise PaidAIQuotaRefused(e, feature=_FEATURE) from None
    except HTTPException:
        raise
    except Exception as e:
        logger.error("[tts] OpenAI TTS failed: %s", e, exc_info=True)
        raise HTTPException(502, "Dịch vụ đọc mẫu đang lỗi. Vui lòng thử lại.") from None
