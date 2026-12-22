"""SPK-FOLLOWUP-1 (D-085 / D-475): optional Part 3 follow-up question helpers.

Single source of truth for:
- ``FOLLOWUP_QUESTION_TYPE`` (``"followup"``)
- Session eligibility checks (Part 3, self-selected practice, unlinked, open)
- Filtering follow-up responses out of session band aggregates without relying
  on PostgREST FK embeds
- Generating one concise follow-up question via ``services.ai_router`` (so
  ``ai_usage_logs`` records ``feature="speaking_followup"`` and the model comes
  from ``backend/config.py`` — never hardcoded in a router)
"""

from __future__ import annotations

import logging
import re
from types import SimpleNamespace
from typing import Any

from config import settings
from services import ai_router

logger = logging.getLogger(__name__)

FOLLOWUP_QUESTION_TYPE = "followup"
FOLLOWUP_FEATURE = "speaking_followup"

_MAX_ORIGINAL_CHARS = 400
_MAX_TRANSCRIPT_CHARS = 1200
_MIN_FOLLOWUP_CHARS = 10
_MAX_FOLLOWUP_CHARS = 280
_FOLLOWUP_MAX_TOKENS = 120
_FOLLOWUP_TIMEOUT_SECONDS = 15.0

_SYSTEM_PROMPT = (
    "You are an IELTS Speaking Part 3 examiner. Ask ONE brief, natural "
    "follow-up question in English (one sentence, at most 35 words) that "
    "directly builds on the candidate's previous answer. Return ONLY the "
    "question text with no preamble, numbering, quotes, or markdown."
)


def is_followup_eligible_session(session: dict | None) -> bool:
    """True only for an open, self-selected Part 3 practice session."""
    if not session:
        return False
    return (
        session.get("part") == 3
        and (session.get("mode") or "") == "practice"
        and session.get("sitting_id") is None
        and session.get("class_assignment_item_id") is None
        and session.get("status") != "completed"
    )


def load_followup_question_ids(db: Any, question_ids: list[str] | set[str]) -> set[str]:
    """Read ``questions.question_type`` separately and return follow-up IDs."""
    ids = [str(qid) for qid in question_ids if qid]
    if not ids:
        return set()
    res = (
        db.table("questions")
        .select("id, question_type")
        .in_("id", ids)
        .execute()
    )
    return {
        str(row["id"])
        for row in (res.data or [])
        if row.get("id") and row.get("question_type") == FOLLOWUP_QUESTION_TYPE
    }


def filter_followup_responses(db: Any, responses: list[dict]) -> list[dict]:
    """Exclude responses whose question has ``question_type == 'followup'``."""
    if not responses:
        return responses
    qids = {
        str(row["question_id"])
        for row in responses
        if row.get("question_id")
    }
    followup_ids = load_followup_question_ids(db, qids) if qids else set()
    if not followup_ids:
        return [
            row for row in responses
            if row.get("question_type") != FOLLOWUP_QUESTION_TYPE
        ]
    return [
        row for row in responses
        if row.get("question_type") != FOLLOWUP_QUESTION_TYPE
        and str(row.get("question_id") or "") not in followup_ids
    ]


def clean_followup_text(raw: str) -> str:
    """Normalise and validate the generated follow-up question."""
    text = re.sub(r"\s+", " ", str(raw or "")).strip()
    text = text.strip("\"'`“”‘’").strip()
    text = re.sub(r"^(?:follow[- ]?up(?:\s+question)?\s*[:\-]\s*)", "", text, flags=re.IGNORECASE).strip()
    if len(text) < _MIN_FOLLOWUP_CHARS or len(text) > _MAX_FOLLOWUP_CHARS:
        raise ValueError(f"follow-up length out of range: {len(text)}")
    if not text.endswith("?"):
        raise ValueError("follow-up must be a question ending with '?'")
    return text


def _settings_with_followup_model(settings_obj: Any | None) -> Any:
    base = settings_obj if settings_obj is not None else settings
    specific = (getattr(base, "ANTHROPIC_MODEL_SPEAKING_FOLLOWUP", "") or "").strip()
    if specific:
        return base
    configured = (getattr(base, "SPEAKING_FOLLOWUP_MODEL", "") or "").strip()
    if not configured:
        return base
    # Copy attributes into a lightweight namespace so ai_router uses
    # SPEAKING_FOLLOWUP_MODEL without mutating the global settings object.
    attrs = {
        name: getattr(base, name)
        for name in dir(base)
        if name.isupper()
    }
    attrs["ANTHROPIC_MODEL_SPEAKING_FOLLOWUP"] = configured
    return SimpleNamespace(**attrs)


async def generate_followup_question(
    *,
    original_question: str,
    transcript: str,
    user_id: str,
    session_id: str,
    client: Any | None = None,
    settings_obj: Any | None = None,
) -> str:
    """Generate one follow-up question via ``ai_router.call_anthropic``.

    Logs usage to ``ai_usage_logs`` with ``feature='speaking_followup'``.
    Raises ``ai_router.AnthropicAttemptError`` on provider/validation failure.
    """
    q_trimmed = str(original_question or "").strip()[:_MAX_ORIGINAL_CHARS]
    t_trimmed = str(transcript or "").strip()[:_MAX_TRANSCRIPT_CHARS]
    user_prompt = (
        f"Original Part 3 question:\n{q_trimmed}\n\n"
        f"Candidate answer transcript:\n{t_trimmed}\n\n"
        "Ask one concise follow-up question."
    )
    proxy_settings = _settings_with_followup_model(settings_obj)
    _result, followup_text = await ai_router.call_anthropic(
        FOLLOWUP_FEATURE,
        system=_SYSTEM_PROMPT,
        user=user_prompt,
        max_tokens=_FOLLOWUP_MAX_TOKENS,
        operation="generate_followup",
        validate=clean_followup_text,
        user_id=user_id,
        session_id=session_id,
        timeout_seconds=_FOLLOWUP_TIMEOUT_SECONDS,
        settings_obj=proxy_settings,
        client=client,
    )
    return followup_text
