"""Server-side self-study quiz grader in parity with ``quiz-engine.js`` (SERVERCHECK-0108 FR-005).

Matches JavaScript ``trim`` / ``\\s`` whitespace rules and UTF-16 code-unit lengths
and edit distance so browser and server verdicts never diverge.
"""

from __future__ import annotations

import re
import struct
import unicodedata
from typing import Any

from services.grammar_quiz_policy import _TEXT_TYPES

# Exact ECMAScript WhiteSpace + LineTerminator set (note: includes U+FEFF BOM,
# excludes Python-only U+001C..U+001F).
_JS_WS_CHARS = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_JS_WS_RE = re.compile(f"[{_JS_WS_CHARS}]+")
_JS_EDGE_TRIM_RE = re.compile(f"^[{_JS_WS_CHARS}]+|[{_JS_WS_CHARS}]+$")
_JS_NORMALIZE_EDGE_RE = re.compile(
    f"^[{_JS_WS_CHARS}\"'.,;:!?(){{}}\\[\\]]+|[{_JS_WS_CHARS}\"'.,;:!?(){{}}\\[\\]]+$"
)

FUZZY_MIN_LEN = 5
FUZZY_PHRASE_MIN_WORDS = 3
FUZZY_PHRASE_MIN_LEN = 15


def _js_trim(value: str) -> str:
    return _JS_EDGE_TRIM_RE.sub("", value)


def _utf16_units(value: str) -> tuple[int, ...]:
    encoded = value.encode("utf-16-le", errors="surrogatepass")
    if not encoded:
        return ()
    return struct.unpack(f"<{len(encoded) // 2}H", encoded)


def _valid_accept_entry(value: object) -> bool:
    if type(value) is not str or not _js_trim(value):
        return False
    try:
        value.encode("utf-8")
    except UnicodeError:
        return False
    return True


def quiz_text_match_eligible(question: dict[str, Any]) -> bool:
    """Derived eligibility matching ``quiz-text-match-policy.js`` (SERVERCHECK-0108 FR-009/FR-010)."""
    if question.get("input") != "text" or question.get("type") not in _TEXT_TYPES:
        return False
    accept = question.get("accept")
    if not isinstance(accept, list) or not accept:
        return False
    return all(_valid_accept_entry(entry) for entry in accept)


# Same letters as VIETNAMESE_LETTER_RE in ``frontend/lib/exam-text-input.ts``.
_VIETNAMESE_LETTER_RE = re.compile(
    "[đĐăĂâÂêÊôÔơƠưƯ\u1ea0-\u1ef9áàãÁÀÃèÈíìĩÍÌĨóòõÓÒÕúùũÚÙŨýÝ]"
)


def quiz_accepts_vietnamese(question: dict[str, Any]) -> bool:
    """Whether an accepted form has Vietnamese letters, as ``acceptsVietnameseAnswer`` decides."""
    accept = question.get("accept")
    return question.get("input") == "text" and isinstance(accept, list) and any(
        isinstance(entry, str) and _VIETNAMESE_LETTER_RE.search(unicodedata.normalize("NFC", entry))
        for entry in accept
    )


def quiz_answer_word_count(question: dict[str, Any]) -> int | None:
    """Shared word count of accepted text answers, matching ``quiz-player.tsx``."""
    if question.get("input") != "text":
        return None
    accept = question.get("accept")
    if not isinstance(accept, list) or not accept:
        return None
    counts: list[int] = []
    for entry in accept:
        trimmed = _js_trim(str(entry))
        parts = _JS_WS_RE.split(trimmed) if trimmed else [""]
        counts.append(len(parts))
    first = counts[0]
    if first > 0 and all(count == first for count in counts):
        return first
    return None


def normalize_text(value: Any, *, case_sensitive: bool = False) -> str:
    """Normalize text identically to ``quiz-engine.js`` ``normalizeText``."""
    text = "" if value is None else str(value)
    text = _JS_WS_RE.sub(" ", _js_trim(text))
    # Phone keyboards type ’ for ' (backlog 160): both spell the same answer.
    text = text.replace("\u2019", "'").replace("\u2018", "'")
    text = _JS_NORMALIZE_EDGE_RE.sub("", text)
    return text if case_sensitive else text.lower()


def _is_long_phrase(value: Any) -> bool:
    trimmed = _js_trim("" if value is None else str(value))
    if len(_utf16_units(trimmed)) < FUZZY_PHRASE_MIN_LEN:
        return False
    words = [part for part in _JS_WS_RE.split(trimmed) if part]
    return len(words) >= FUZZY_PHRASE_MIN_WORDS


def _text_fuzzy_allowed(question: dict[str, Any]) -> bool:
    # FR-005: `case_sensitive` is not a learner-visible column; server treats it as false.
    qtype = str(question.get("type") or "")
    if qtype not in ("spelling", "missing_letters"):
        return True
    accept = question.get("accept")
    if not isinstance(accept, list) or not accept:
        return False
    return all(_is_long_phrase(entry) for entry in accept)


def within_edit_distance_1(left: str, right: str) -> bool:
    """Levenshtein distance <= 1 in UTF-16 code units (matches ``withinEditDistance1``)."""
    ua = _utf16_units(left)
    ub = _utf16_units(right)
    la, lb = len(ua), len(ub)
    if abs(la - lb) > 1:
        return False
    if la > lb:
        ua, ub = ub, ua
        la, lb = lb, la
    i = 0
    j = 0
    seen_diff = False
    while i < la and j < lb:
        if ua[i] == ub[j]:
            i += 1
            j += 1
            continue
        if seen_diff:
            return False
        seen_diff = True
        if la == lb:
            i += 1
            j += 1
        else:
            j += 1
    return True


def grade_text(
    question: dict[str, Any],
    answer: Any,
    text_match_mode: str | None = None,
) -> dict[str, Any]:
    """Grade one text answer: ``{correct, exact, canonical}``."""
    if text_match_mode is not None and text_match_mode not in ("exact", "typo_tolerant"):
        raise ValueError("Invalid quiz text-match mode")
    accept = question.get("accept")
    forms = accept if isinstance(accept, list) else []
    raw_answer = "" if answer is None else str(answer)
    trimmed_answer = _js_trim(raw_answer)
    norm = normalize_text(answer, case_sensitive=False)
    for form in forms:
        form_str = "" if form is None else str(form)
        na = normalize_text(form, case_sensitive=False)
        if na == "" or norm == "":
            trimmed_form = _js_trim(form_str)
            if trimmed_form != "" and trimmed_form == trimmed_answer:
                return {"correct": True, "exact": True, "canonical": form}
            continue
        if na == norm:
            return {"correct": True, "exact": True, "canonical": form}
    if text_match_mode == "exact":
        return {"correct": False, "exact": False, "canonical": None}
    if not _text_fuzzy_allowed(question):
        return {"correct": False, "exact": False, "canonical": None}
    unorm = _utf16_units(norm)
    for form in forms:
        na = normalize_text(form, case_sensitive=False)
        ua = _utf16_units(na)
        if (
            len(ua) >= FUZZY_MIN_LEN
            and unorm
            and unorm[0] == ua[0]
            and within_edit_distance_1(na, norm)
        ):
            return {"correct": True, "exact": False, "canonical": form}
    return {"correct": False, "exact": False, "canonical": None}


def grade_choice_attempt(answer_given: Any, answer: Any) -> bool | None:
    """Integer choice/syllable grader matching ``quiz_service.sessions.grade_attempt``."""
    if isinstance(answer, bool) or not isinstance(answer, int):
        return None
    try:
        picked = int(str(answer_given).strip())
    except (TypeError, ValueError):
        return False
    return picked == answer


def grade_quiz_answer(
    question: dict[str, Any],
    answer_given: Any,
    text_match_mode: str | None = None,
) -> dict[str, Any]:
    """Unified server grader (FR-005): returns ``{is_correct: bool, corrected: str | None}``."""
    inp = question.get("input")
    if inp in ("choice", "syllable"):
        return {
            "is_correct": grade_choice_attempt(answer_given, question.get("answer")) is True,
            "corrected": None,
        }
    if inp == "boolean":
        if answer_given is None:
            return {"is_correct": False, "corrected": None}
        if isinstance(answer_given, bool):
            parsed = answer_given
        else:
            raw = _js_trim(str(answer_given)).lower()
            if raw == "":
                return {"is_correct": False, "corrected": None}
            if raw == "true":
                parsed = True
            elif raw == "false":
                parsed = False
            else:
                return {"is_correct": False, "corrected": None}
        key_val = question.get("answer")
        expected = key_val is True or (type(key_val) is int and key_val == 1)
        return {"is_correct": parsed == expected, "corrected": None}
    if inp == "text":
        result = grade_text(question, answer_given, text_match_mode)
        corrected = (
            str(result["canonical"])
            if result["correct"] and not result["exact"] and result["canonical"] is not None
            else None
        )
        return {"is_correct": bool(result["correct"]), "corrected": corrected}
    return {"is_correct": False, "corrected": None}
