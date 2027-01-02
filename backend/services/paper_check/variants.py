"""Answer expansion, boundary matching, and R3 equivalent generation (1412 · D-1876)."""

from __future__ import annotations

import re

from services.listening_test_grader import _optional_paren_variants, normalize_answer
from services.paper_check.limits import exceeds_word_limit

_SPACE_RE = re.compile(r"\s+")
_WORD_CHAR_KEEP_RE = re.compile(r"[^\w' -]+", re.UNICODE)

_NUM_WORDS = {
    "0": "zero", "1": "one", "2": "two", "3": "three", "4": "four",
    "5": "five", "6": "six", "7": "seven", "8": "eight", "9": "nine",
    "10": "ten", "11": "eleven", "12": "twelve", "13": "thirteen",
    "14": "fourteen", "15": "fifteen", "16": "sixteen", "17": "seventeen",
    "18": "eighteen", "19": "nineteen", "20": "twenty",
}
_WORD_NUMS = {v: k for k, v in _NUM_WORDS.items()}

# Small, high-precision UK/US spelling pairs common in IELTS Reading/Listening.
_SPELLING_PAIRS: tuple[tuple[str, str], ...] = (
    ("analyse", "analyze"),
    ("analysed", "analyzed"),
    ("analysing", "analyzing"),
    ("apologise", "apologize"),
    ("behaviour", "behavior"),
    ("catalogue", "catalog"),
    ("centre", "center"),
    ("centres", "centers"),
    ("colour", "color"),
    ("colours", "colors"),
    ("defence", "defense"),
    ("emphasise", "emphasize"),
    ("favour", "favor"),
    ("favourite", "favorite"),
    ("flavour", "flavor"),
    ("flavours", "flavors"),
    ("honour", "honor"),
    ("humour", "humor"),
    ("labour", "labor"),
    ("licence", "license"),
    ("minimise", "minimize"),
    ("maximise", "maximize"),
    ("modernise", "modernize"),
    ("neighbour", "neighbor"),
    ("neighbours", "neighbors"),
    ("neighbourhood", "neighborhood"),
    ("organisation", "organization"),
    ("organisations", "organizations"),
    ("organise", "organize"),
    ("organised", "organized"),
    ("programme", "program"),
    ("programmes", "programs"),
    ("realise", "realize"),
    ("realised", "realized"),
    ("recognise", "recognize"),
    ("recognised", "recognized"),
    ("theatre", "theater"),
    ("travelling", "traveling"),
    ("travelled", "traveled"),
    ("traveller", "traveler"),
    ("travellers", "travelers"),
)
_SPELLING_MAP: dict[str, str] = {}
for _uk, _us in _SPELLING_PAIRS:
    _SPELLING_MAP[_uk] = _us
    _SPELLING_MAP[_us] = _uk


def split_slash_parts(text: str) -> list[str]:
    """Match ``listening_test_grader.answer_matches`` whitespace-delimited slash split."""
    raw = str(text or "").strip()
    if not raw:
        return []
    if re.search(r"\s/\s", raw):
        return [part.strip() for part in re.split(r"\s+/\s+", raw) if part.strip()]
    return [raw]


def expand_key_variants(expected: str, alternatives: list[str] | None = None) -> list[str]:
    """Expand authored ``" / "`` and optional ``(word)`` shorthand into explicit strings."""
    variants: list[str] = []
    seen: set[str] = set()
    for cand in [expected, *(alternatives or [])]:
        if not cand:
            continue
        for part in split_slash_parts(str(cand)):
            for expanded in _optional_paren_variants(part):
                cleaned = _SPACE_RE.sub(" ", str(expanded or "")).strip()
                if cleaned and cleaned not in seen:
                    seen.add(cleaned)
                    variants.append(cleaned)
    return variants


def _boundary_norm(text: str | None) -> str:
    norm = normalize_answer(text)
    cleaned = _WORD_CHAR_KEEP_RE.sub(" ", norm)
    return _SPACE_RE.sub(" ", cleaned).strip()


def norm_contains_word_boundary(haystack: str | None, needle: str | None) -> bool:
    """True when ``needle`` appears verbatim in ``haystack`` after ``normalize_answer``."""
    n = _boundary_norm(needle)
    if not n:
        return False
    h = _boundary_norm(haystack)
    if not h:
        return False
    pattern = r"(?<![\w])" + re.escape(n) + r"(?![\w])"
    return bool(re.search(pattern, h))


def _currency_word_variants(answer: str) -> list[str]:
    """Never suggest bare £/$/% (grader strips those); suggest word forms only."""
    raw = answer.strip()
    out: list[str] = []
    m_pct = re.fullmatch(r"(\d+(?:[.,]\d+)?)\s*%", raw)
    if m_pct:
        out.append(f"{m_pct.group(1)} percent")
    m_gbp = re.fullmatch(r"£\s*(\d+(?:[.,]\d+)?)", raw)
    if m_gbp:
        num = m_gbp.group(1)
        out.append(f"{num} pound" if num == "1" else f"{num} pounds")
    m_usd = re.fullmatch(r"\$\s*(\d+(?:[.,]\d+)?)", raw)
    if m_usd:
        num = m_usd.group(1)
        out.append(f"{num} dollar" if num == "1" else f"{num} dollars")
    return out


def _hyphen_variants_if_both_in_passage(answer: str, passage_text: str) -> list[str]:
    """Suggest hyphen/space/joined variants ONLY when both forms appear in ``passage_text``."""
    raw = _SPACE_RE.sub(" ", answer.strip())
    if not raw or not passage_text:
        return []
    candidates: list[str] = []
    if "-" in raw:
        spaced = _SPACE_RE.sub(" ", raw.replace("-", " ")).strip()
        joined = raw.replace("-", "")
        candidates.extend([spaced, joined])
    elif " " in raw:
        hyphened = raw.replace(" ", "-")
        joined = raw.replace(" ", "")
        candidates.extend([hyphened, joined])
    else:
        return []

    raw_in_passage = norm_contains_word_boundary(passage_text, raw)
    if not raw_in_passage:
        return []
    return [
        cand for cand in dict.fromkeys(candidates)
        if cand.lower() != raw.lower() and norm_contains_word_boundary(passage_text, cand)
    ]


def _number_variants(answer: str) -> list[str]:
    tokens = answer.strip().split()
    out: list[str] = []
    for idx, tok in enumerate(tokens):
        low = tok.lower()
        repl: str | None = None
        if low in _WORD_NUMS:
            repl = _WORD_NUMS[low]
        elif low in _NUM_WORDS:
            repl = _NUM_WORDS[low]
        if repl is not None:
            new_tokens = list(tokens)
            new_tokens[idx] = repl
            out.append(" ".join(new_tokens))
    return out


def _spelling_variants(answer: str) -> list[str]:
    tokens = answer.strip().split()
    out: list[str] = []
    for idx, tok in enumerate(tokens):
        low = tok.lower()
        alt = _SPELLING_MAP.get(low)
        if alt:
            new_tokens = list(tokens)
            new_tokens[idx] = alt
            out.append(" ".join(new_tokens))
    return out


def generate_reading_equivalents(
    answer: str,
    *,
    passage_text: str,
    max_words: int | None,
    allows_number: bool,
) -> list[str]:
    """Generate a small, low-noise set of equivalent forms for R3 checking.

    Rules (1412 · D-1876):
      - Respect ``word_limit`` (skip any candidate that exceeds it).
      - Number words <-> digits ONLY when ``allows_number=True``.
      - Hyphen/space/joined forms ONLY when the passage uses both forms.
      - Never suggest leading/trailing ``£``, ``$``, ``%``; DO suggest
        ``pounds`` / ``dollars`` / ``percent``.
      - UK/US spelling equivalents for common IELTS pairs.
    """
    raw = str(answer or "").strip()
    if not raw:
        return []
    candidates: list[str] = []
    candidates.extend(_currency_word_variants(raw))
    candidates.extend(_spelling_variants(raw))
    if allows_number:
        candidates.extend(_number_variants(raw))
    candidates.extend(_hyphen_variants_if_both_in_passage(raw, passage_text))

    seen = {normalize_answer(raw)}
    filtered: list[str] = []
    for cand in candidates:
        norm = normalize_answer(cand)
        if not norm or norm in seen:
            continue
        if max_words is not None and exceeds_word_limit(cand, max_words, allows_number=allows_number):
            continue
        seen.add(norm)
        filtered.append(cand)
    return filtered
