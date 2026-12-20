"""Canonical IELTS-style word counter for Writing essays (WR-WORD-COUNT-RULE-1 / D-221).

Shared rules (byte-identical to ``frontend/lib/writing-word-count.mjs``):
1. Normalize NFC and split on whitespace, treating ``U+FEFF`` (BOM) and
   ``U+200B`` (ZWSP) as whitespace.
2. Em dash (``—``, ``U+2014``) always splits adjacent tokens.
3. En dash (``–``, ``U+2013``) splits when flanked by Unicode letters
   (``well–known`` -> 2), but stays intact between digits (``2010–2015`` -> 1,
   matching hyphen ``2010-2015``). Spaced dashes (``" – "``, ``" — "``) become
   punctuation-only tokens and are dropped.
4. Keep hyphenated words, contractions, formatted numbers, abbreviations, and
   percentages intact; drop any token that contains neither a Unicode letter
   (General Category ``L*``) nor a Unicode decimal digit (``Nd``).
"""

from __future__ import annotations

import re
import unicodedata

_WS_RE = re.compile(
    r"[\t\n\v\f\r \u0085\u00a0\u1680\u2000-\u200b\u2028\u2029\u202f\u205f\u3000\ufeff]+"
)


def _is_letter(ch: str) -> bool:
    return unicodedata.category(ch)[0] == "L"


def _is_mark(ch: str) -> bool:
    return unicodedata.category(ch)[0] == "M"


def _has_letter_or_number(token: str) -> bool:
    return any(
        unicodedata.category(ch)[0] == "L" or unicodedata.category(ch) == "Nd"
        for ch in token
    )


def _split_dashes(text: str) -> str:
    if "\u2014" not in text and "\u2013" not in text:
        return text
    out: list[str] = []
    n = len(text)
    for i, ch in enumerate(text):
        if ch == "\u2014":
            out.append(" ")
            continue
        if ch == "\u2013":
            left = i - 1
            while left >= 0 and _is_mark(text[left]):
                left -= 1
            if left >= 0 and _is_letter(text[left]) and i + 1 < n and _is_letter(text[i + 1]):
                out.append(" ")
                continue
        out.append(ch)
    return "".join(out)


def writing_word_count(text: str | None) -> int:
    """Count IELTS Writing words in ``text``."""
    if not isinstance(text, str) or not text:
        return 0
    normalized = _split_dashes(unicodedata.normalize("NFC", text))
    return sum(1 for tok in _WS_RE.split(normalized) if tok and _has_letter_or_number(tok))
