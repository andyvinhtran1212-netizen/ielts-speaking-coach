"""
services/listening_gist_grader.py — Sprint 11.4 (DEBT-LISTENING-
MODULE 4/5).

Grades a user's free-text "main idea / gist" response against a
rubric containing the admin-authored model answer + rubric keywords.

Why Haiku (configured through LISTENING_GIST_MODEL):
  Gist grading is semantic-equivalence judgement — \"did the user
  capture the main point?\" — which LLMs do well. Cost is low (model
  answers are short, prompts ≤ ~800 tokens, response ~150 tokens →
  pennies per grading). Sprint 10.x established the Haiku tier as
  the default for cheap-grading paths; we reuse the same client.

Fail-soft contract:
  If Haiku 3x retry fails OR returns un-parseable JSON, fall back to
  pure keyword-coverage scoring. Score = (matched_keywords /
  rubric_keywords). Feedback message degrades gracefully — \"AI
  scoring temporarily unavailable; keyword-based score shown.\" The
  user MUST get a score back regardless of API health.
"""

from __future__ import annotations

import json
import logging
import re
import time
from typing import Any

import anthropic

from config import settings
from services.d1_question_generator import (
    _RATE_LIMIT_DELAYS_S as _RETRY_RATE_LIMIT_DELAYS_S,
    _call_with_retry,
    _is_rate_limit,
)
from services import ai_usage_logger
from services.claude_compat import json_request_kwargs, response_text

logger = logging.getLogger(__name__)


_DEFAULT_MODEL = "claude-haiku-5-5"
_MAX_TOKENS = 400
_TEMPERATURE = 0.3

# GIST-GRADE-OFFLOOP-1 (834 · D-1059): keep SDK retries disabled so only
# `_call_with_retry` retries, cap each HTTP call timeout, and abort before
# sleeping past the 30s retry budget (note: httpx applies timeout per phase,
# so this bounds planned retry budget rather than strictly guaranteeing total wall-clock time).
_GIST_MAX_ATTEMPTS = 3
_GIST_BASE_DELAY_MS = 500
_GIST_CALL_TIMEOUT_S = 10.0
_GIST_TOTAL_DEADLINE_S = 30.0


class _GistDeadlineExceeded(Exception):
    """Non-retryable sentinel so `_call_with_retry` stops before sleeping past budget."""


_SYSTEM_PROMPT = """\
You are an IELTS Listening examiner grading a "main idea" / gist response.

The student has heard an audio clip and written what they think the speaker
is mainly discussing. Grade their response against:
  1. The model answer (ground truth)
  2. The rubric keywords (concepts that should appear)

Scoring:
  - 90-100: response captures the main idea + most rubric keywords
  - 70-89:  response captures the main idea, partial keyword coverage
  - 50-69:  partial main idea, weak keyword coverage
  - 30-49:  off-topic or near-miss
  - 0-29:   wrong topic or no content

Output JSON ONLY (no prose around it):
{
  "score": 0-100,
  "feedback": "1-2 sentence Vietnamese feedback for the student",
  "keyword_matches": ["matched_keyword_1", "matched_keyword_2"]
}
"""


def _build_user_message(
    *,
    user_response: str,
    model_answer: str,
    rubric_keywords: list[str],
) -> str:
    return (
        f"MODEL ANSWER:\n{model_answer}\n\n"
        f"RUBRIC KEYWORDS: {', '.join(rubric_keywords) if rubric_keywords else '(none)'}\n\n"
        f"STUDENT RESPONSE:\n{user_response}\n\n"
        "Grade and return JSON only."
    )


# ── Lazy sync client (BackgroundTask-safe — no asyncio loop needed) ──


_client: anthropic.Anthropic | None = None


def _get_client() -> anthropic.Anthropic:
    global _client
    if _client is None:
        if not settings.ANTHROPIC_API_KEY:
            raise RuntimeError("ANTHROPIC_API_KEY not configured")
        _client = anthropic.Anthropic(
            api_key=settings.ANTHROPIC_API_KEY,
            timeout=_GIST_CALL_TIMEOUT_S,
            max_retries=0,
        )
    return _client


def _extract_json(text: str) -> dict:
    """Tolerant JSON extraction — Haiku sometimes wraps the JSON in a code fence
    or adds a leading sentence. Decode the FIRST complete object starting at the
    first '{' (Mục 30/B4): the old greedy /\\{[\\s\\S]*\\}/ spanned the first '{'
    to the LAST '}', so two objects in the output merged into one invalid blob."""
    start = text.find("{")
    if start == -1:
        raise json.JSONDecodeError("no JSON object found in model output", text, 0)
    try:
        obj, _ = json.JSONDecoder().raw_decode(text, start)
    except json.JSONDecodeError as exc:
        raise json.JSONDecodeError("no valid JSON object found", text, exc.pos) from exc
    if not isinstance(obj, dict):
        raise ValueError("extracted JSON is not a JSON object")
    return obj


# ── Keyword fallback ─────────────────────────────────────────────────


def _keyword_fallback_score(
    *,
    user_response: str,
    model_answer: str,
    rubric_keywords: list[str],
) -> dict[str, Any]:
    """Sprint 11.4 fail-soft — when Haiku is unreachable, score on
    keyword coverage alone. Conservative (no semantic credit), but
    guarantees the user gets a score back."""
    lowered = user_response.casefold()
    matches: list[str] = []
    for kw in rubric_keywords or []:
        if kw and kw.casefold() in lowered:
            matches.append(kw)
    rubric_n = max(1, len(rubric_keywords or []))
    pct = round(60 * (len(matches) / rubric_n))  # cap at 60 — semantic check skipped
    return {
        "score":           pct,
        "feedback":        (
            "AI chấm tự động tạm thời chưa khả dụng — điểm hiện tại dựa trên "
            f"khớp từ khóa ({len(matches)}/{rubric_n})."
        ),
        "keyword_matches": matches,
        "ai_used":         False,
    }


# ── Public grader ─────────────────────────────────────────────────────


def grade_gist_response(
    *,
    user_response: str,
    model_answer: str,
    rubric_keywords: list[str] | None = None,
    usage_user_id: str | None = None,
) -> dict[str, Any]:
    """Grade one gist response. Returns dict ready for INSERT into
    listening_attempts.user_answer + verbatim return to the client.

    Shape:
        {
          "score":           0-100 int,
          "feedback":        VN string for student display,
          "keyword_matches": [matched keyword strings],
          "ai_used":         bool — true if Haiku produced the score
        }
    """
    rubric_keywords = rubric_keywords or []
    if not user_response.strip():
        return {
            "score":           0,
            "feedback":        "Bạn chưa viết câu trả lời nào.",
            "keyword_matches": [],
            "ai_used":         False,
        }
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("listening_gist")
    if not settings.ANTHROPIC_API_KEY:
        # Test environments + dev without key → fallback path.
        return _keyword_fallback_score(
            user_response=user_response,
            model_answer=model_answer,
            rubric_keywords=rubric_keywords,
        )

    model = settings.LISTENING_GIST_MODEL or _DEFAULT_MODEL
    deadline = time.monotonic() + _GIST_TOTAL_DEADLINE_S
    attempt_counter = [0]

    def _do_call() -> dict[str, Any]:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise _GistDeadlineExceeded(
                f"listening gist grading exceeded {_GIST_TOTAL_DEADLINE_S:.0f}s deadline"
            )
        attempt_counter[0] += 1
        call_num = attempt_counter[0]
        call_timeout = min(_GIST_CALL_TIMEOUT_S, remaining)
        client = _get_client()
        user_msg = _build_user_message(
            user_response=user_response,
            model_answer=model_answer,
            rubric_keywords=rubric_keywords,
        )
        try:
            resp = client.messages.create(
                **json_request_kwargs(model, max_tokens=_MAX_TOKENS, temperature=_TEMPERATURE),
                system=_SYSTEM_PROMPT,
                messages=[{"role": "user", "content": user_msg}],
                timeout=call_timeout,
            )
        except Exception as exc:
            ai_usage_logger.log_unpriced_usage(
                service="claude",
                model=model,
                user_id=usage_user_id,
                feature="listening_gist",
                operation="grade_gist",
                status="error",
                error_code=type(exc).__name__,
            )
            if call_num < _GIST_MAX_ATTEMPTS:
                remaining_after = deadline - time.monotonic()
                if _is_rate_limit(exc):
                    needed_s = _RETRY_RATE_LIMIT_DELAYS_S[
                        min(call_num - 1, len(_RETRY_RATE_LIMIT_DELAYS_S) - 1)
                    ]
                else:
                    needed_s = (_GIST_BASE_DELAY_MS / 1000.0) * (2 ** (call_num - 1))
                if remaining_after < needed_s + _GIST_CALL_TIMEOUT_S:
                    raise _GistDeadlineExceeded(
                        f"listening gist grading exceeded {_GIST_TOTAL_DEADLINE_S:.0f}s deadline"
                    ) from exc
            raise
        status, error_code = "error", "invalid_response"
        try:
            text = response_text(resp)
            parsed = _extract_json(text)
            # Coerce types defensively.
            score = max(0, min(100, int(parsed.get("score", 0))))
            result = {
                "score": score,
                "feedback": str(parsed.get("feedback") or "").strip() or "Đã chấm xong.",
                "keyword_matches": list(parsed.get("keyword_matches") or []),
                "ai_used": True,
            }
            status, error_code = "success", None
            return result
        except Exception as exc:
            error_code = getattr(exc, "error_code", type(exc).__name__)
            if call_num < _GIST_MAX_ATTEMPTS:
                remaining_after = deadline - time.monotonic()
                needed_s = (_GIST_BASE_DELAY_MS / 1000.0) * (2 ** (call_num - 1))
                if remaining_after < needed_s + _GIST_CALL_TIMEOUT_S:
                    raise _GistDeadlineExceeded(
                        f"listening gist grading exceeded {_GIST_TOTAL_DEADLINE_S:.0f}s deadline"
                    ) from exc
            raise
        finally:
            ai_usage_logger.log_claude_response(
                resp,
                model=model,
                user_id=usage_user_id,
                feature="listening_gist",
                operation="grade_gist",
                status=status,
                error_code=error_code,
            )

    try:
        return _call_with_retry(
            _do_call,
            provider="anthropic",
            vocab_id="gist",
            max_attempts=_GIST_MAX_ATTEMPTS,
            base_delay_ms=_GIST_BASE_DELAY_MS,
        )
    except Exception as e:
        logger.warning(
            "[listening_gist_grader] Haiku grading failed after retries; "
            "falling back to keyword score: %s", e,
        )
        return _keyword_fallback_score(
            user_response=user_response,
            model_answer=model_answer,
            rubric_keywords=rubric_keywords,
        )
