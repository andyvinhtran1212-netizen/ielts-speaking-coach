"""LIS-ANSWER-FORMS-RULES-1 (D-376, backlog 356): more accepted spellings on Listening.

An extra branch after the old rules and after 348's number words, behind the
same flag. Every rule is read from the KEY's shape, so a key never loses a
match it had:

1. time: a key with ``H:MM`` (H 0-23, MM 00-59) accepts ``H.MM`` and a leading
   zero ("07.30"); "7.3" does not match, and a key written "7.30" (price,
   decimal) never accepts "7:30";
2. am/pm right after a digit: am / a.m / a.m. / a m (same for pm), with or
   without a space; "9 a.m." never matches "9 p.m." and "9" never matches
   "9 p.m.";
3. titles Mr / Mrs / Ms / Dr / St with or without a dot before a word;
   Ms != Mrs, Street / Saint != St;
4. months: full name and standard abbreviation (Sep / Sept; May stays) when
   the token is alone or next to a number; "January Smith" != "Jan Smith";
   weekdays are not touched;
5. dates: a key that is exactly day + month accepts the reverse order and
   st / nd / rd / th;
6. money: the learner's £ / $ / € / Np on the RAW text become pounds /
   dollars / euros / pence, so only the right currency matches a key such as
   "15 pounds" ("pounds" may also be weight: accepted risk);
7. units km, m, cm, mm, kg, g, ml, l with or without a space; kms / kgs;
8. a hyphen between two words equals a space, except on a ONE WORD
   question (word_limit 1); "carpark" is never split.

LIS-ANSWER-FORMS-RULES-2 (``matches_v2``) is a second, separately marked level
(``answer_forms_2``), so an attempt marked with level 1 is re-checked with
level 1 for good:

9. a phone or reference number of 7+ digits ignores spaces and hyphens;
10. percent: "20%" = "20 percent" = "20 per cent" (not "per cent" on a ONE
    WORD question); a bare "20" for "20 percent" stays wrong;
11. a key written with a money symbol ("£15", "70p") accepts the word form;
12. unit names: kilometre(s) = km, kilo(s) / kilogram(s) = kg, metre(s) = m ...
    right after a digit;
13. next to am / pm a dot is a time separator whichever way the key is
    written, and ":00" may be left out ("9.00 am" = "9 am");
14. full dates: day + month with an optional leading weekday and optional
    year, either order, with or without commas and st / nd / rd / th. "of" /
    "the" only when the question's word_limit is known and has room for them.
"""

from __future__ import annotations

import re

_CURRENCY_SYMBOLS = {"£": "pounds", "$": "dollars", "€": "euros"}
_CURRENCY_WORDS = {"pound": "pounds", "pounds": "pounds", "dollar": "dollars",
                   "dollars": "dollars", "euro": "euros", "euros": "euros",
                   "pence": "pence", "penny": "pence"}

_MONTHS = {
    "january": "jan", "february": "feb", "march": "mar", "april": "apr",
    "may": "may", "june": "jun", "july": "jul", "august": "aug",
    "september": "sep", "sept": "sep", "october": "oct", "november": "nov",
    "december": "dec",
}
for _abbr in ("jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "oct", "nov", "dec"):
    _MONTHS[_abbr] = _abbr

_UNITS = {"kms": "km", "km": "km", "kgs": "kg", "kg": "kg", "cm": "cm", "mm": "mm",
          "ml": "ml", "m": "m", "g": "g", "l": "l"}

_TIME_KEY_RE = re.compile(r"(?<![\d.:])\d{1,2}:\d{2}(?![\d:])")
_TIME_RE = re.compile(r"(?<![\d.:,])(\d{1,2})[.:](\d{2})(?![\d.:,])")
_AMPM_RE = re.compile(r"(\d)\s*([ap])\.?\s?m\b\.?")
_TITLE_RE = re.compile(r"\b(mr|mrs|ms|dr|st)\.\s*(?=[a-z])")
_UNIT_RE = re.compile(r"(\d)\s*(kms|km|kgs|kg|cm|mm|ml|m|g|l)\b")
_CURRENCY_WORD_RE = re.compile(r"(\d)\s+(pounds?|dollars?|euros?|pence|penny)\b")
_PENCE_RE = re.compile(r"(?<![\d.])(\d+)p\b")
_SYMBOL_RE = re.compile(r"([£$€])\s*(\d[\d,]*(?:\.\d+)?)")
_HYPHEN_RE = re.compile(r"(?<=[a-z])-(?=[a-z])")
_DAY_RE = re.compile(r"^(\d{1,2})(?:st|nd|rd|th)?$")
_NUMBERISH_RE = re.compile(r"^\d+(?:st|nd|rd|th)?$")


def learner_raw(raw: str) -> str:
    """Money symbols on the learner's RAW text (normalisation would strip
    them): "$4.50" -> "4.50 dollars". Pence ("50p") is handled later."""
    return _SYMBOL_RE.sub(lambda m: f"{m.group(2)} {_CURRENCY_SYMBOLS[m.group(1)]}", raw)


class KeyShape:
    """What the KEY looks like; every rule that depends on shape reads this."""

    def __init__(self, key_norm: str, word_limit: int | None):
        self.has_time = bool(_TIME_KEY_RE.search(key_norm))
        self.hyphen_ok = word_limit != 1
        self.pence = bool(re.search(r"\bpence\b", key_norm))
        self.is_date = _date_tokens(_months(_basic(key_norm, self)).split(" ")) is not None


def _basic(s: str, shape: "KeyShape | None") -> str:
    s = _AMPM_RE.sub(lambda m: f"{m.group(1)} {m.group(2)}m", s)
    if shape is not None and shape.has_time:
        def _time(m: re.Match) -> str:
            hour, minute = int(m.group(1)), int(m.group(2))
            if hour <= 23 and minute <= 59:
                return f"{hour}:{m.group(2)}"
            return m.group(0)
        s = _TIME_RE.sub(_time, s)
    s = _TITLE_RE.sub(lambda m: f"{m.group(1)} ", s)
    s = _UNIT_RE.sub(lambda m: f"{m.group(1)} {_UNITS[m.group(2)]}", s)
    s = _CURRENCY_WORD_RE.sub(lambda m: f"{m.group(1)} {_CURRENCY_WORDS[m.group(2)]}", s)
    return s


def _months(s: str) -> str:
    toks = s.split(" ")
    out = []
    for i, tok in enumerate(toks):
        bare = tok[:-1] if tok.endswith(".") else tok
        month = _MONTHS.get(bare)
        if month is not None:
            prev = toks[i - 1] if i > 0 else ""
            nxt = toks[i + 1] if i + 1 < len(toks) else ""
            if len(toks) == 1 or _NUMBERISH_RE.match(prev) or _NUMBERISH_RE.match(nxt):
                out.append(month)
                continue
        out.append(tok)
    return " ".join(out)


def _date_tokens(toks: list[str]) -> str | None:
    """"15 jan" for exactly day + month in either order, else None."""
    if len(toks) != 2:
        return None
    a, b = toks
    if a in _MONTHS.values() and _DAY_RE.match(b):
        a, b = b, a
    day = _DAY_RE.match(a)
    if day and b in _MONTHS.values() and 1 <= int(day.group(1)) <= 31:
        return f"{int(day.group(1))} {b}"
    return None


def canonical_forms(norm: str, shape: KeyShape, *, learner: bool) -> str:
    """Apply rules 1-8 to an answer already through ``normalize_answer`` (and
    348's ``canonical_numbers``)."""
    if not norm:
        return norm
    s = norm
    if learner and shape.pence:
        s = _PENCE_RE.sub(lambda m: f"{m.group(1)} pence", s)
    s = _months(_basic(s, shape))
    if shape.is_date:
        date = _date_tokens(s.split(" "))
        if date is not None:
            s = date
    if shape.hyphen_ok:
        s = _HYPHEN_RE.sub(" ", s)
    return s


# ── LIS-ANSWER-FORMS-RULES-2 ───────────────────────────────────────────────

_SYMBOL_V2_RE = re.compile(r"([£$€])\s*(\d[\d,]*(?:\.\d+)?)(?![.,]?\w)")
_PENCE_V2_RE = re.compile(r"(?<![\d.])(\d+)p\b(?!\.)", re.IGNORECASE)
_PERCENT_SIGN_RE = re.compile(r"(\d)\s*%")
_PER_CENT_RE = re.compile(r"(\d) per cent\b")
# 348's numbers turn a lone "one" into 1 only before a unit they know, and
# "per" is not one: join the two words before the number pass.
_ONE_PER_CENT_RE = re.compile(r"\b(one)\s+per\s+cent\b", re.IGNORECASE)
_LONG_UNITS = {
    "km": r"kilomet(?:re|er)s?", "cm": r"centimet(?:re|er)s?", "mm": r"millimet(?:re|er)s?",
    "m": r"met(?:re|er)s?", "kg": r"kilo(?:gram(?:me)?)?s?", "g": r"gram(?:me)?s?",
    "ml": r"millilit(?:re|er)s?", "l": r"lit(?:re|er)s?",
}
_LONG_UNIT_RES = [(re.compile(rf"(\d)\s*{pattern}\b"), unit) for unit, pattern in _LONG_UNITS.items()]
_CLOCK_RE = re.compile(r"(?<![\d.:,])(\d{1,2})(?:[.:](\d{2}))? ([ap]m)\b")
_LONG_NUMBER_RE = re.compile(r"^\+?\d[\d\s-]*\d$")
# "1990-2000", "15-01-2024" and "2024-01-15" are not phone numbers.
_YEARS_OR_DATE_RE = re.compile(
    r"^(?:(?:1[5-9]|20)\d\d\s*[\s-]\s*(?:1[5-9]|20)\d\d"
    r"|\d{1,2}[\s-]\d{1,2}[\s-]\d{2,4}|\d{4}[\s-]\d{1,2}[\s-]\d{1,2})$")
_WEEKDAYS = frozenset(("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"))


def _long_number(raw: str) -> str | None:
    """The digits of a phone-like number (7+), else None. Not a year range or a numeric date."""
    text = raw.strip().rstrip(".")
    if not _LONG_NUMBER_RE.match(text) or _YEARS_OR_DATE_RE.match(text):
        return None
    digits = re.sub(r"[\s-]", "", text)
    return digits if len(digits.lstrip("+")) >= 7 else None


def _raw_v2(raw: str) -> str:
    """Symbols that ``normalize_answer`` would strip, as words."""
    raw = _SYMBOL_V2_RE.sub(lambda m: f"{m.group(2)} {_CURRENCY_SYMBOLS[m.group(1)]}", raw)
    raw = _PENCE_V2_RE.sub(lambda m: f"{m.group(1)} pence", raw)
    return _PERCENT_SIGN_RE.sub(lambda m: f"{m.group(1)} percent", raw)


def _clock(m: re.Match) -> str:
    hour, minute = int(m.group(1)), int(m.group(2) or 0)
    if hour > 23 or minute > 59:
        return m.group(0)
    return f"{hour}{f':{minute:02d}' if minute else ''} {m.group(3)}"


def _full_date(s: str, word_limit: int | None, *, learner: bool) -> tuple | None:
    """``(weekday, day, month, year)`` when the whole answer is a date."""
    toks = [t for t in (tok.strip(",") for tok in s.split(" ")) if t]
    # "the" only right before the day, "of" only between the day and the month;
    # anywhere else ("15 of of January") the word stays and the date fails.
    core = [t for i, t in enumerate(toks) if not (
        (t == "the" and i + 1 < len(toks) and _DAY_RE.match(toks[i + 1]))
        or (t == "of" and 0 < i < len(toks) - 1 and _DAY_RE.match(toks[i - 1])
            and toks[i + 1].rstrip(".") in _MONTHS))]
    if learner and len(core) != len(toks):
        words = sum(1 for t in toks if not t[0].isdigit())
        if word_limit is None or words > word_limit:
            return None
    weekday = core.pop(0) if core and core[0] in _WEEKDAYS else None
    year = core.pop() if len(core) == 3 and re.match(r"^\d{4}$", core[-1]) else None
    pair = _date_tokens([_MONTHS.get(t.rstrip("."), t) for t in core])
    return None if pair is None else (weekday, pair, year)


def matches_v2(key_raw: str, user_raw: str, word_limit: int | None, prep) -> bool:
    """Rules 9-14 on one printed key form. ``prep`` is the caller's own
    normalisation (``normalize_answer`` + 348's numbers when allowed)."""
    key_digits = _long_number(key_raw)
    if key_digits is not None and key_digits == _long_number(user_raw):
        return True

    def _fold(raw: str, *, learner: bool) -> str:
        two_words_fit = not learner or word_limit != 1
        if two_words_fit:
            raw = _ONE_PER_CENT_RE.sub(r"\1 percent", raw)
        s = prep(_raw_v2(raw))
        if two_words_fit:
            s = _PER_CENT_RE.sub(r"\1 percent", s)
        for pattern, unit in _LONG_UNIT_RES:
            s = pattern.sub(rf"\1 {unit}", s)
        s = _AMPM_RE.sub(lambda m: f"{m.group(1)} {m.group(2)}m", s)
        return _CLOCK_RE.sub(_clock, s)

    key, user = _fold(key_raw, learner=False), _fold(user_raw, learner=True)
    if not key or not user:
        return False
    key_date = _full_date(key, word_limit, learner=False)
    if key_date is not None:
        return key_date == _full_date(user, word_limit, learner=True)
    shape = KeyShape(key, word_limit)
    return canonical_forms(key, shape, learner=False) == canonical_forms(user, shape, learner=True)
