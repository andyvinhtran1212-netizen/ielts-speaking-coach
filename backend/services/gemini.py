"""
services/gemini.py — IELTS question generation via Gemini 2.0 Flash (gemini-2.0-flash)

Cache table required in Supabase (run once):

    CREATE TABLE IF NOT EXISTS question_cache (
        id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        part       smallint    NOT NULL,
        topic      text        NOT NULL,
        questions  jsonb       NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX IF NOT EXISTS idx_qcache_part_topic_ts
        ON question_cache (part, lower(topic), created_at DESC);

Test:
    python3 -c "
    import asyncio
    from services.gemini import generate_part1_questions
    print(asyncio.run(generate_part1_questions('Technology')))
    "
"""

import asyncio
import json
import logging
import re
from datetime import datetime, timedelta, timezone

import google.generativeai as genai

from config import settings
from database import supabase_admin
from services import ai_router, ai_usage_logger

logger = logging.getLogger(__name__)

# ── Gemini client ──────────────────────────────────────────────────────────────

genai.configure(api_key=settings.GEMINI_API_KEY)

_MODEL_NAME = "gemini-2.5-flash"
_GEMINI_TIMEOUT_SECONDS = 60.0   # Mục 9 (B4): bound a hung generate_content call

_model = genai.GenerativeModel(
    model_name=_MODEL_NAME,
    generation_config=genai.types.GenerationConfig(
        response_mime_type="application/json",
        temperature=0.7,        # lowered from 0.9 — reduces verbosity, less token pressure
        max_output_tokens=8192, # raised from 1024 — prevents truncation when thinking is active
    ),
)

# ── Cache ──────────────────────────────────────────────────────────────────────

_CACHE_TTL_HOURS = 24


def _cache_get(part: int, topic: str):
    """Return cached questions (list or dict) if fresh, else None."""
    try:
        cutoff = (
            datetime.now(timezone.utc) - timedelta(hours=_CACHE_TTL_HOURS)
        ).isoformat()

        result = (
            supabase_admin.table("question_cache")
            .select("questions")
            .eq("part", part)
            .ilike("topic", topic.strip())
            .gte("created_at", cutoff)
            .order("created_at", desc=True)
            .limit(1)
            .execute()
        )

        if result.data:
            logger.debug("Cache hit: part=%d topic=%r", part, topic)
            return result.data[0]["questions"]

    except Exception as exc:
        logger.debug("Cache read skipped (table may not exist): %s", exc)

    return None


def _cache_set(part: int, topic: str, questions) -> None:
    """Write questions to cache, silently ignore failures."""
    try:
        supabase_admin.table("question_cache").insert({
            "part": part,
            "topic": topic.strip().lower(),
            "questions": questions,
        }).execute()
    except Exception as exc:
        logger.debug("Cache write skipped (table may not exist): %s", exc)


# ── Internal Gemini call ───────────────────────────────────────────────────────

_FENCE_RE = re.compile(r"^```[a-z]*\n?|\n?```$", re.MULTILINE)


_CLAUDE_SYSTEM = (
    "You write IELTS Speaking questions. Return ONLY the JSON the user message "
    "asks for: no markdown fences, no explanation."
)
_CLAUDE_MAX_TOKENS = 1024


def _parse_question_json(text: str, expect: type | None):
    """Same fence-stripping + json.loads as the Gemini path, plus shape check."""
    text = text.strip()
    if text.startswith("```"):
        text = _FENCE_RE.sub("", text).strip()
    parsed = json.loads(text)
    if expect is not None and not isinstance(parsed, expect):
        raise ValueError(f"expected JSON {expect.__name__}")
    # Required fields are checked here, before anything is cached: a Claude
    # answer that parses but lacks them must fall back to Gemini.
    if isinstance(parsed, list):
        if not parsed or not all(_has_question_fields(q) for q in parsed):
            raise ValueError("question list items need question_text and question_type")
    elif isinstance(parsed, dict):
        if not (_nonempty_str(parsed.get("question_text"))
                and isinstance(parsed.get("cue_card_bullets"), list)
                and parsed["cue_card_bullets"]
                and all(_nonempty_str(b) for b in parsed["cue_card_bullets"])):
            raise ValueError("cue card needs question_text and cue_card_bullets")
    return parsed


def _nonempty_str(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _has_question_fields(q) -> bool:
    return (isinstance(q, dict) and _nonempty_str(q.get("question_text"))
            and _nonempty_str(q.get("question_type")))


async def _call_gemini(prompt: str, *, _retry: bool = True,
                       user_id: str | None = None, session_id: str | None = None,
                       expect: type | None = None):
    """Question-generation JSON call: Claude first (services.ai_router), then
    the unchanged Gemini path. Returns parsed JSON (list or dict); raises
    ValueError when every provider fails, exactly as the Gemini path did."""

    async def _claude():
        _, parsed = await ai_router.call_anthropic(
            "question_generation",
            system=_CLAUDE_SYSTEM,
            user=prompt,
            max_tokens=_CLAUDE_MAX_TOKENS,
            operation="generate_questions",
            validate=lambda text: _parse_question_json(text, expect),
            user_id=user_id,
            session_id=session_id,
        )
        return parsed

    return await ai_router.with_fallback(
        "question_generation",
        legacy_provider="gemini",
        anthropic_call=_claude,
        legacy_call=lambda: _gemini_generate(
            prompt, _retry=_retry, user_id=user_id, session_id=session_id,
        ),
    )


async def _gemini_generate(prompt: str, *, _retry: bool = True,
                           user_id: str | None = None, session_id: str | None = None):
    """Send prompt, return parsed JSON (list or dict). Raises ValueError on failure.

    Defensive measures applied in order:
      1. Strip optional markdown code fences (``` json ... ```)
      2. Retry once on JSONDecodeError before giving up
    """
    logger.debug("[gemini] calling model=%s retry_allowed=%s", _MODEL_NAME, _retry)
    from services.rate_limit import enforce_ai_kill_switch
    enforce_ai_kill_switch("question_generation")

    try:
        # Mục 9 (B4): a hung Gemini request must not block question generation
        # indefinitely — bound it with an explicit timeout.
        response = await asyncio.wait_for(
            _model.generate_content_async(prompt), timeout=_GEMINI_TIMEOUT_SECONDS
        )
    except asyncio.TimeoutError as exc:
        logger.error("[gemini] generate_content timed out after %ss", _GEMINI_TIMEOUT_SECONDS)
        raise ValueError("Gemini request timed out") from exc
    except Exception as exc:
        # Mục 29 (B4): normalise raw SDK / network / quota errors to ValueError so
        # callers fall back to their hardcoded questions instead of leaking an
        # unhandled SDK error up to (admin) endpoints.
        logger.error("[gemini] generate_content failed: %s", exc)
        # PR #592 review: the raw SDK error stays in the server log ONLY. This
        # message propagates to admin bulk-generate responses (str(exc)), so keep
        # it generic — don't leak provider quota/auth/API error bodies.
        raise ValueError("Gemini request failed") from exc

    # Log token usage and persist to ai_usage_logs
    try:
        usage = response.usage_metadata
        tokens = ai_usage_logger.gemini_usage_tokens(usage)
        in_tok = tokens["input_tokens"]
        out_tok = tokens["output_tokens"]
        thinking_tok = tokens["thinking_tokens"]
        logger.debug(
            "[gemini] tokens — prompt=%s candidates=%s total=%s",
            in_tok, out_tok,
            getattr(usage, "total_token_count", "?"),
        )
        ai_usage_logger.schedule_usage_log(ai_usage_logger.log_gemini_async(
            user_id=user_id,
            session_id=session_id,
            model=_MODEL_NAME,
            input_tokens=in_tok,
            output_tokens=out_tok,
            thinking_tokens=thinking_tok,
            feature="question_generation",
            operation="generate_questions",
        ))
    except Exception as exc:
        logger.warning("[gemini] usage extraction failed: %s", exc)

    text = response.text.strip()

    # Strip markdown code fences the model occasionally wraps output in
    if text.startswith("```"):
        text = _FENCE_RE.sub("", text).strip()

    try:
        return json.loads(text)
    except json.JSONDecodeError as exc:
        preview = text[:200].replace("\n", " ")
        if _retry:
            logger.warning(
                "[gemini] JSON parse failed (will retry once) — preview: %r | error: %s",
                preview, exc,
            )
            return await _gemini_generate(prompt, _retry=False, user_id=user_id, session_id=session_id)

        logger.error(
            "[gemini] JSON parse failed after retry — preview: %r | error: %s",
            preview, exc,
        )
        # Generic message (PR #592 review) — detail is in the log + the chained
        # cause; admin responses surface str(exc).
        raise ValueError("Gemini response was not valid JSON") from exc


# ── Public API ─────────────────────────────────────────────────────────────────

_PART1_FALLBACK_QUESTIONS = [
    {"question_text": "Do you enjoy spending time outdoors?",                "question_type": "personal"},
    {"question_text": "How often do you use public transportation?",         "question_type": "time"},
    {"question_text": "What kind of music do you like listening to?",        "question_type": "personal"},
    {"question_text": "Do you think technology has improved daily life?",    "question_type": "opinion"},
    {"question_text": "Where did you grow up, and do you still live there?", "question_type": "place"},
]

_PART3_FALLBACK_QUESTIONS = [
    {"question_text": "How has this changed in recent years?",                  "question_type": "comparison"},
    {"question_text": "Do you think this will be different in the future?",     "question_type": "prediction"},
    {"question_text": "Why do some people hold a different view on this?",      "question_type": "opinion"},
    {"question_text": "What role does government play in addressing this?",     "question_type": "solution"},
    {"question_text": "How does this issue affect younger generations?",        "question_type": "cause_effect"},
    {"question_text": "Why is this topic significant in modern society?",       "question_type": "opinion"},
    {"question_text": "How do different cultures approach this differently?",   "question_type": "comparison"},
]


class InsufficientQuestionsError(RuntimeError):
    """Raised when AI cannot supply enough unique questions without fallback padding."""


def _norm_question_text(text: str) -> str:
    return " ".join(str(text or "").split()).lower()


async def generate_part1_questions(
    topic: str,
    count: int = 3,
    user_id: str | None = None,
    *,
    fresh: bool = False,
    exclude_texts: set[str] | None = None,
    reject_fallback: bool = False,
) -> list[dict]:
    """
    Tạo câu hỏi Part 1 IELTS Speaking về topic cho sẵn.

    Guarantees up to `count` unique results — retries Gemini once if the first call
    yields fewer than needed, then pads with unused fallbacks.
    Skips cache read when `fresh=True`. Never caches sets containing fallback items.
    Raises `InsufficientQuestionsError` when `reject_fallback=True` and padding was needed.

    Returns list of:
        {
            "question_text":  str,
            "question_type":  "personal" | "opinion" | "comparison" | "time" | "place"
        }
    """
    excluded = {_norm_question_text(t) for t in (exclude_texts or ()) if str(t or "").strip()}

    def _dedup(questions, seen: set[str]) -> list[dict]:
        out: list[dict] = []
        for q in (questions or []):
            if not (
                isinstance(q, dict)
                and isinstance(q.get("question_text"), str)
                and q["question_text"].strip()
                and isinstance(q.get("question_type"), str)
            ):
                continue
            key = _norm_question_text(q["question_text"])
            if key in seen:
                continue
            seen.add(key)
            out.append(q)
        return out

    if not fresh:
        cached = await asyncio.to_thread(_cache_get, part=1, topic=topic)
        if cached is not None:
            cached_unique = _dedup(cached, set(excluded))
            if len(cached_unique) >= count:
                return cached_unique[:count]

    def _build_prompt(n: int) -> str:
        return f"""You are an experienced IELTS Speaking examiner.

Create exactly {n} Part 1 questions about the topic: "{topic}".

Rules:
- Each question must be one sentence, natural and conversational.
- Suitable for IELTS Part 1: personal, everyday topics.
- Assign exactly one question_type from this list: personal, opinion, comparison, time, place.
  personal   = asks about the candidate's own habits/preferences/experiences
  opinion    = asks what the candidate thinks or feels
  comparison = asks to compare past vs present, or two things
  time       = asks about frequency, how long, when
  place      = asks about where

Return ONLY a valid JSON array — no markdown, no explanation, nothing else:
[
  {{"question_text": "...", "question_type": "personal"}},
  ...
]"""

    seen = set(excluded)
    # First attempt
    valid = _dedup(await _call_gemini(_build_prompt(count), user_id=user_id, expect=list), seen)

    # Retry if we got fewer than needed
    if len(valid) < count:
        deficit = count - len(valid)
        logger.warning(
            "[gemini] Part 1 topic=%r: got %d/%d valid questions — retrying for %d more",
            topic, len(valid), count, deficit,
        )
        try:
            extra = _dedup(await _call_gemini(_build_prompt(deficit), user_id=user_id, expect=list), seen)
            valid = valid + extra
        except Exception as exc:
            logger.warning("[gemini] Part 1 retry failed for topic=%r: %s", topic, exc)

    # Pad with safe defaults if still short (never duplicate across session)
    used_fallback = False
    if len(valid) < count:
        pad_needed = count - len(valid)
        logger.warning(
            "[gemini] Part 1 topic=%r: still %d short after retry — padding with defaults",
            topic, pad_needed,
        )
        used_fallback = True
        for fb in _PART1_FALLBACK_QUESTIONS:
            if len(valid) >= count:
                break
            key = _norm_question_text(fb["question_text"])
            if key not in seen:
                seen.add(key)
                valid.append(fb)

    result = valid[:count]
    if reject_fallback and (used_fallback or len(result) < count):
        raise InsufficientQuestionsError(
            f"Part 1 topic={topic!r} returned fewer than {count} unique AI questions"
        )
    if not used_fallback:
        await asyncio.to_thread(_cache_set, part=1, topic=topic, questions=result)
    return result


async def generate_part2_cuecard(
    topic: str,
    user_id: str | None = None,
    *,
    fresh: bool = False,
) -> dict:
    """
    Tạo cue card Part 2 IELTS Speaking.

    Returns:
        {
            "question_text":       str,   e.g. "Describe a memorable trip..."
            "cue_card_bullets":    [str, str, str],
            "cue_card_reflection": str    e.g. "and explain why this trip was memorable."
        }

    Example (topic="A memorable trip"):
        question_text:       "Describe a memorable trip you have taken."
        cue_card_bullets:    ["Where you went", "Who you went with", "What you did there"]
        cue_card_reflection: "and explain why this trip was so memorable to you."
    """
    if not fresh:
        cached = await asyncio.to_thread(_cache_get, part=2, topic=topic)
        if cached is not None:
            return cached

    prompt = f"""You are an experienced IELTS Speaking examiner.

Create a Part 2 cue card for the topic: "{topic}".

Return ONLY a valid JSON object — no markdown, no explanation:
{{
  "question_text":       "Describe ...",
  "cue_card_bullets":    ["...", "...", "..."],
  "cue_card_reflection": "and explain ..."
}}

Rules:
- question_text: one sentence starting with "Describe"
- cue_card_bullets: exactly 3 strings; each starts with Who / What / Where / When / How
- cue_card_reflection: one clause starting with "and explain why/how/what"
"""

    cuecard: dict = await _call_gemini(prompt, user_id=user_id, expect=dict)

    # Ensure bullets is a list of exactly 3
    bullets = cuecard.get("cue_card_bullets", [])
    if not isinstance(bullets, list):
        bullets = []
    cuecard["cue_card_bullets"] = (bullets + ["", "", ""])[:3]

    await asyncio.to_thread(_cache_set, part=2, topic=topic, questions=cuecard)
    return cuecard


async def generate_part3_questions(
    topic: str,
    count: int = 3,
    user_id: str | None = None,
    *,
    fresh: bool = False,
    exclude_texts: set[str] | None = None,
    reject_fallback: bool = False,
) -> list[dict]:
    """
    Tạo câu hỏi Part 3 IELTS Speaking — abstract, analytical, discussion-based.

    Returns list of:
        {
            "question_text":  str,
            "question_type":  "opinion" | "comparison" | "prediction" | "cause_effect" | "solution"
        }
    """
    excluded = {_norm_question_text(t) for t in (exclude_texts or ()) if str(t or "").strip()}

    def _filter(raw, seen: set[str]) -> list[dict]:
        result = []
        for q in (raw or []):
            if not isinstance(q, dict):
                continue
            text = q.get("question_text", "")
            qtype = q.get("question_type", "")
            if not isinstance(text, str) or not text.strip() or not isinstance(qtype, str):
                continue
            word_count = len(text.split())
            if word_count > 20:
                logger.warning(
                    "[warn] Part 3 question too long (%d words), skipping: %r",
                    word_count, text,
                )
                continue
            key = _norm_question_text(text)
            if key in seen:
                continue
            seen.add(key)
            result.append(q)
        return result

    if not fresh:
        cached = await asyncio.to_thread(_cache_get, part=3, topic=topic)
        if cached is not None:
            cached_unique = _filter(cached, set(excluded))
            if len(cached_unique) >= count:
                return cached_unique[:count]

    prompt = f"""You are an experienced IELTS Speaking examiner.

Create exactly {count} Part 3 questions related to the topic: "{topic}".

Part 3 questions must be abstract and analytical — they discuss broader societal issues,
not personal experiences. They require the candidate to speculate, compare, or argue.

STRICT RULES FOR EACH QUESTION:
- Each question must be ONE single question — never combine two questions into one sentence.
- Maximum 20 words per question. Short, direct, clear.
- Do NOT use "and" to join two separate questions (e.g. "Why X and how does Y?" is WRONG).
- End with exactly one question mark.

Assign exactly one question_type from: opinion, comparison, prediction, cause_effect, solution.
  opinion      = "Do you think society should...?"
  comparison   = "How has X changed compared to...?"
  prediction   = "What do you think will happen to X in the future?"
  cause_effect = "Why do you think X leads to Y?"
  solution     = "What could governments/people do to address X?"

Return ONLY a valid JSON array — no markdown, no explanation:
[
  {{"question_text": "...", "question_type": "opinion"}},
  ...
]"""

    seen = set(excluded)
    questions: list[dict] = await _call_gemini(prompt, user_id=user_id, expect=list)
    valid = _filter(questions, seen)

    # Retry once for the deficit when filtering removed questions
    if len(valid) < count:
        deficit = count - len(valid)
        logger.warning(
            "[gemini] Part 3 topic=%r: got %d/%d valid questions — retrying for %d more",
            topic, len(valid), count, deficit,
        )
        try:
            extra_raw = await _call_gemini(prompt, user_id=user_id, expect=list)
            for q in _filter(extra_raw, seen):
                valid.append(q)
                if len(valid) >= count:
                    break
        except Exception as exc:
            logger.warning("[gemini] Part 3 retry failed for topic=%r: %s", topic, exc)

    # Pad with safe defaults if still short
    used_fallback = False
    if len(valid) < count:
        pad_needed = count - len(valid)
        logger.warning(
            "[gemini] Part 3 topic=%r: still %d short after retry — padding with defaults",
            topic, pad_needed,
        )
        used_fallback = True
        for fb in _PART3_FALLBACK_QUESTIONS:
            if len(valid) >= count:
                break
            key = _norm_question_text(fb["question_text"])
            if key not in seen:
                seen.add(key)
                valid.append(fb)

    result = valid[:count]
    if reject_fallback and (used_fallback or len(result) < count):
        raise InsufficientQuestionsError(
            f"Part 3 topic={topic!r} returned fewer than {count} unique AI questions"
        )
    if not used_fallback:
        await asyncio.to_thread(_cache_set, part=3, topic=topic, questions=result)
    return result
