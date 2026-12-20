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
