"""Shared word-limit parsing and word counting for paper_check (1412 · D-1876).

``LIMIT_RE`` and ``canon_limit`` are extracted verbatim from
``backend/scripts/audit_imported_test_content.py`` so callers never trigger a
database connection on import.
"""

from __future__ import annotations

import re

# "AND/OR A NUMBER" and "OR A NUMBER" đều có thật (mẫu chuẩn trong
# test_listening_convert.py dùng "ONE WORD OR A NUMBER"), và OCR hay đọc dấu
# gạch chéo thành chữ I → "ANDIOR".
_NUM = r"(?:AND\s*[/I|]\s*OR|OR)\s+A\s+NUMBER"
# THỨ TỰ QUAN TRỌNG: dạng DÀI đứng trước. Và tuyệt đối KHÔNG cho "ONE WORD"
# đứng một mình thành đáp án — nếu cho, "ONE WORD ANDIOR A NUMBER" (OCR hỏng)
# sẽ khớp mẩu "ONE WORD" và báo lệch giả.
LIMIT_RE = re.compile(
    r"(ONE WORD ONLY"
    r"|ONE WORD\s+" + _NUM +
    r"|NO MORE THAN THREE WORDS\s+" + _NUM +
    r"|NO MORE THAN THREE WORDS"
    r"|NO MORE THAN TWO WORDS\s+" + _NUM +
    r"|NO MORE THAN TWO WORDS"
    # "Write ONE WORD for each answer." (không ONLY) là cách viết THẬT — kiểm
    # 700dpi ở Cambridge 17 Test 4 Part 1, và 10/10 đáp án đều một từ không số.
    # Đặt CUỐI + lookahead phủ định để nó không bao giờ cắn mẩu đầu của hai
    # dạng dài phía trên.
    r"|ONE WORD(?!\s+(?:ONLY|(?:AND\s*[/I|]\s*OR|OR)\s+A\s+NUMBER))"
    r")", re.I)

_NUMBER_TOKEN_RE = re.compile(
    r"^[£$€¥]?\d+(?:[.,]\d+)*(?:%|st|nd|rd|th)?$",
    re.IGNORECASE,
)
_WORD_SPLIT_RE = re.compile(r"\s+")
_SURROUNDING_PUNCT = ".,;:!?\"'“”‘’()[]{}"

_MAX_WORDS_BY_PHRASE = {
    "ONE WORD ONLY": (1, False),
    "ONE WORD": (1, False),
    "ONE WORD AND/OR A NUMBER": (1, True),
    "ONE WORD OR A NUMBER": (1, True),
    "NO MORE THAN TWO WORDS": (2, False),
    "NO MORE THAN TWO WORDS AND/OR A NUMBER": (2, True),
    "NO MORE THAN TWO WORDS OR A NUMBER": (2, True),
    "NO MORE THAN THREE WORDS": (3, False),
    "NO MORE THAN THREE WORDS AND/OR A NUMBER": (3, True),
    "NO MORE THAN THREE WORDS OR A NUMBER": (3, True),
}


def canon_limit(s: str) -> str:
    """Chuẩn hoá cụm giới hạn (gộp biến thể OCR 'ANDIOR' → 'AND/OR')."""
    s = re.sub(r"AND\s*[/I|]\s*OR", "AND/OR", s.upper())
    return re.sub(r"\s+", " ", s).strip()


_canon_limit = canon_limit


def _tokens_of(text: str | None) -> list[str]:
    raw = str(text or "").strip()
    if not raw:
        return []
    out: list[str] = []
    for piece in _WORD_SPLIT_RE.split(raw):
        cleaned = piece.strip(_SURROUNDING_PUNCT)
        if cleaned:
            out.append(cleaned)
    return out


def is_number_token(token: str) -> bool:
    """True for numeric tokens like ``12``, ``1,000``, ``£50``, ``25%``, ``13th``."""
    return bool(_NUMBER_TOKEN_RE.match(token.strip(_SURROUNDING_PUNCT)))


def count_words(text: str | None) -> int:
    """Canonical answer word count: hyphenated words count as 1, numbers count as 1."""
    return len(_tokens_of(text))


_PHONE_LIKE_RE = re.compile(r"^\+?\d(?:[\s-]*\d){5,}$")


def count_words_and_numbers(text: str | None) -> tuple[int, int]:
    """Return ``(non_number_words, numbers)`` for IELTS AND/OR A NUMBER checks.

    A spaced phone number such as ``07000 900 318`` counts as 1 number in IELTS.
    """
    raw = str(text or "").strip()
    if raw and _PHONE_LIKE_RE.fullmatch(raw.strip(_SURROUNDING_PUNCT)):
        return 0, 1
    words = 0
    numbers = 0
    for token in _tokens_of(text):
        if is_number_token(token):
            numbers += 1
        else:
            words += 1
    return words, numbers


# Wordings LIMIT_RE reads only up to the number of words: "AND/OR NUMBERS", "OR ONE NUMBER".
_NUMBER_TAIL_RE = re.compile(r"\s*,?\s*(?:AND\s*/\s*OR|AND|OR)(?:\s+(?:A|ONE))?\s+NUMBERS?\b", re.I)


def _read_limit(text: str) -> tuple[int | None, bool] | None:
    clean = re.sub(r"[*_]", "", text)
    match = LIMIT_RE.search(clean)
    if not match:
        return None
    words, number = _MAX_WORDS_BY_PHRASE.get(canon_limit(match.group(1)), (None, False))
    return words, number or bool(_NUMBER_TAIL_RE.match(clean, match.end()))


def parse_word_limit(limit_value: str | int | None, *extra_texts: str | None) -> tuple[int | None, bool]:
    """Parse ``(max_words, allows_number)`` from a question's ``word_limit`` or instructions."""
    if isinstance(limit_value, str) and limit_value.strip():
        parsed = _read_limit(limit_value)
        if parsed:
            return parsed

    allows_number = False
    matched_words: int | None = None
    for text in extra_texts:
        if not text:
            continue
        parsed = _read_limit(str(text))
        if parsed and parsed[0] is not None:
            matched_words, allows_number = parsed
            break

    if isinstance(limit_value, int) and not isinstance(limit_value, bool) and limit_value > 0:
        if matched_words == limit_value:
            return limit_value, allows_number
        return limit_value, allows_number
    return matched_words, allows_number


def exceeds_word_limit(text: str, max_words: int, *, allows_number: bool) -> bool:
    """True when ``text`` violates the IELTS ``max_words`` (+ optional single number) rule."""
    if allows_number:
        words, numbers = count_words_and_numbers(text)
        # "ONE WORD AND/OR A NUMBER" allows <= max_words words AND <= 1 number.
        return words > max_words or numbers > 1
    return count_words(text) > max_words
