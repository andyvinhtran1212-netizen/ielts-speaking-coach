"""LIS-ANSWER-NUMBER-FORMS-1 (D-368, backlog 348): "fifteen" = "15" on Listening.

``canonical_numbers`` rewrites every run of English number words in an
already-normalised answer (``listening_test_grader.normalize_answer``) as
digits, so "fifteen minutes" and "15 minutes" compare equal. It is an extra
branch only: the grader always tries the old exact rules first, so an answer
that matched before still matches.

In scope (design 1.1, table): cardinals 0-999 999 999 ("twenty-five",
"one hundred and five", "a hundred"), thousands commas between 3-digit groups
("1,500"), ordinals except a lone "second" ("fifth" = "5th",
"twenty-second" = "22nd"), number + unit, and years only through cardinals
("two thousand and ten" = "2010").

Deliberately out of scope, compared as text exactly as before: times
("7.30", "half past seven"), fractions and decimals ("two-thirds", "half",
"2.5"), "oh" / "nought", "dozen", "fifteen hundred", year readings such as
"twenty ten", leading-zero codes ("07"), and "2,5".
"""

from __future__ import annotations

import re

_UNITS = {
    "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
    "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11, "twelve": 12,
    "thirteen": 13, "fourteen": 14, "fifteen": 15, "sixteen": 16,
    "seventeen": 17, "eighteen": 18, "nineteen": 19,
}
_TENS = {
    "twenty": 20, "thirty": 30, "forty": 40, "fifty": 50, "sixty": 60,
    "seventy": 70, "eighty": 80, "ninety": 90,
}
_ORDINAL_UNITS = {
    "first": 1, "second": 2, "third": 3, "fourth": 4, "fifth": 5, "sixth": 6,
    "seventh": 7, "eighth": 8, "ninth": 9, "tenth": 10, "eleventh": 11,
    "twelfth": 12, "thirteenth": 13, "fourteenth": 14, "fifteenth": 15,
    "sixteenth": 16, "seventeenth": 17, "eighteenth": 18, "nineteenth": 19,
}
_ORDINAL_TENS = {
    "twentieth": 20, "thirtieth": 30, "fortieth": 40, "fiftieth": 50,
    "sixtieth": 60, "seventieth": 70, "eightieth": 80, "ninetieth": 90,
}
_SCALES = {"thousand": 1_000, "million": 1_000_000}
_NUMBER_WORDS = (set(_UNITS) | set(_TENS) | set(_ORDINAL_UNITS)
                 | set(_ORDINAL_TENS) | set(_SCALES) | {"hundred"})

# A run that is only "one" becomes 1 only before one of these (or when the
# whole answer is "one"): "one bedroom" = "1 bedroom", but "the blue one",
# "no one" and "one of them" stay text. Both spellings of each unit are kept
# because the caller has already applied the UK/US canonical spelling map.
_COUNT_NOUNS = frozenset("""
    minute minutes hour hours day days week weeks month months year years
    night nights morning afternoon evening weekend second seconds
    metre metres meter meters kilometre kilometres kilometer kilometers km
    centimetre centimetres centimeter centimeters cm millimetre millimetres
    millimeter millimeters mm mile miles foot feet inch inches yard yards
    kilo kilos kilogram kilograms kilogramme kilogrammes kg gram grams g
    litre litres liter liters l
    pound pounds dollar dollars euro euros pence penny cent cents p percent
    room rooms bedroom bedrooms bathroom bathrooms floor floors bed beds
    person people adult adults child children student students ticket tickets
    page pages bag bags box boxes car cars bus buses train trains seat seats
    table tables chair chairs piece pieces copy copies item items unit units
    time times trip trips visit visits session sessions lesson lessons class
    classes course courses member members player players guest guests
    bottle bottles cup cups glass glasses packet packets set sets pair pairs
    option options way ways
""".split())

_FRACTION_WORDS = frozenset("""
    half halves third thirds quarter quarters fourth fourths fifth fifths
    sixth sixths seventh sevenths eighth eighths ninth ninths tenth tenths
""".split())

_THOUSANDS_COMMA_RE = re.compile(r"^\d{1,3}(?:,\d{3})+(?:st|nd|rd|th)?$")


def _ordinal_suffix(n: int) -> str:
    if 10 <= n % 100 <= 20:
        return "th"
    return {1: "st", 2: "nd", 3: "rd"}.get(n % 10, "th")


def _tokens(norm: str) -> list[str]:
    """Split on spaces; split a hyphenated token only when every part is a
    number word ("twenty-five"), so "two-thirds" or "fifteen-minute" stay whole."""
    out: list[str] = []
    for tok in norm.split(" "):
        parts = tok.split("-")
        if len(parts) > 1 and all(p in _NUMBER_WORDS for p in parts):
            out.extend(parts)
        else:
            out.append(tok)
    return out


def _below_hundred(toks: list[str], i: int) -> tuple[int, bool, int] | None:
    """``(value, is_ordinal, next_index)`` for 1-99 starting at ``i``."""
    if i >= len(toks):
        return None
    t = toks[i]
    if t in _TENS:
        nxt = toks[i + 1] if i + 1 < len(toks) else None
        if nxt in _UNITS and 1 <= _UNITS[nxt] <= 9:
            return _TENS[t] + _UNITS[nxt], False, i + 2
        if nxt in _ORDINAL_UNITS and 1 <= _ORDINAL_UNITS[nxt] <= 9:
            return _TENS[t] + _ORDINAL_UNITS[nxt], True, i + 2
        return _TENS[t], False, i + 1
    if t in _ORDINAL_TENS:
        return _ORDINAL_TENS[t], True, i + 1
    if t in _UNITS and t != "zero":
        return _UNITS[t], False, i + 1
    if t in _ORDINAL_UNITS:
        return _ORDINAL_UNITS[t], True, i + 1
    return None


def _below_thousand(toks: list[str], i: int) -> tuple[int, bool, int] | None:
    """1-999: ``[unit|a] hundred [and] [1-99]`` or ``1-99``."""
    if i >= len(toks):
        return None
    head = toks[i]
    if i + 1 < len(toks) and toks[i + 1] == "hundred" and (
            head == "a" or (head in _UNITS and 1 <= _UNITS[head] <= 9)):
        value = 100 * (1 if head == "a" else _UNITS[head])
        j = i + 2
        k = j + 1 if j < len(toks) and toks[j] == "and" else j
        rest = _below_hundred(toks, k)
        if rest is not None:
            return value + rest[0], rest[1], rest[2]
        return value, False, j
    if head == "a":
        return None
    return _below_hundred(toks, i)


def _parse_run(toks: list[str], i: int) -> tuple[int, bool, int] | None:
    """Longest cardinal/ordinal run at ``i`` → ``(value, is_ordinal, next_index)``."""
    if toks[i] == "zero":
        return 0, False, i + 1
    total = 0
    j = i
    ordinal = False
    seen_scale: int | None = None
    while True:
        # "a thousand" / "a million": "a" only directly before the scale word.
        if (j + 1 < len(toks) and toks[j] == "a" and toks[j + 1] in _SCALES
                and j == i):
            group: tuple[int, bool, int] | None = (1, False, j + 1)
        else:
            group = _below_thousand(toks, j)
        if group is None:
            break
        value, is_ord, nxt = group
        scale_tok = toks[nxt] if nxt < len(toks) else None
        if not is_ord and scale_tok in _SCALES and (
                seen_scale is None or _SCALES[scale_tok] < seen_scale):
            seen_scale = _SCALES[scale_tok]
            total += value * seen_scale
            j = nxt + 1
            # British "one thousand and five".
            if (j < len(toks) and toks[j] == "and" and j + 1 < len(toks)
                    and _below_thousand(toks, j + 1) is not None):
                j += 1
            continue
        total += value
        j = nxt
        ordinal = is_ord
        break
    if j == i:
        return None
    if toks[j - 1] == "and":
        j -= 1
    return total, ordinal, j


def canonical_numbers(norm: str) -> str:
    """Rewrite number-word runs in a normalised answer as digits."""
    if not norm:
        return norm
    toks = _tokens(norm)
    out: list[str] = []
    i = 0
    while i < len(toks):
        tok = toks[i]
        if _THOUSANDS_COMMA_RE.match(tok):
            out.append(tok.replace(",", ""))
            i += 1
            continue
        starts = tok in _NUMBER_WORDS or (tok == "a" and i + 1 < len(toks)
                                          and toks[i + 1] in ({"hundred"} | set(_SCALES)))
        parsed = _parse_run(toks, i) if starts else None
        if parsed is None:
            out.append(tok)
            i += 1
            continue
        value, ordinal, j = parsed
        run = toks[i:j]
        nxt = toks[j] if j < len(toks) else None
        keep_text = (
            # A lone "second" is the unit of time far more often than 2nd.
            run == ["second"]
            # Fractions stay out of scope: never "2 thirds".
            or nxt in _FRACTION_WORDS
            # "one" as a pronoun: only before a counted noun, or alone.
            or (run == ["one"] and not (nxt in _COUNT_NOUNS or len(toks) == 1))
        )
        if keep_text:
            out.extend(run)
            if nxt in _FRACTION_WORDS:
                # "one third" stays "one third", never "one 3rd".
                out.append(nxt)
                j += 1
        else:
            out.append(f"{value}{_ordinal_suffix(value)}" if ordinal else str(value))
        i = j
    return " ".join(out)


_CAPITALISED_WORD_RE = re.compile(r"[A-Za-z]+")


def has_capitalised_number_word(raw: str | None) -> bool:
    """True when the ORIGINAL answer-key text has a capitalised number word
    ("Seven Oaks", "Five Ways"): a proper name, so the question keeps the old
    rules and "7 Oaks" is not accepted."""
    for word in _CAPITALISED_WORD_RE.findall(str(raw or "")):
        if word[0].isupper() and word.lower() in _NUMBER_WORDS:
            return True
    return False
