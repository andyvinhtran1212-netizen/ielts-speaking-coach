"""services/listening_fulltest_import.py — listening-fulltest-md-import (Phase A).

ADDITIVE importer for a listening FULL TEST authored as a 4-file pack (v1.1
"mass-production ready"):

    <ID>_Question_Paper.md   — student-facing prompts (same format the existing
                               2-file convert already parses → REUSED here)
    <ID>_Solution.md         — per-question rich chữa-bài: answer, audio:// window,
                               skills, VN translation, vocab+IPA, paraphrase,
                               traps, script extract, why-correct + a Quick
                               Answer Key table + band-conversion table
    timings.json             — section_offsets + per-question windows (section-rel)
    full_test.mp3            — one premixed file (uploaded to Supabase Storage,
                               NOT parsed here)

The legacy 2-file convert (`listening_convert.parse_from_text`) is untouched.
This module reuses its Question-Paper parsing (sections, question blocks,
templates, IMG-PROMPT) and layers the NEW Solution + timings parsing on top,
merging answer + audio window + rich solution into each question.

Authoritative replay window (commission 2026-06-06, Andy): the absolute
full_test window from the Solution `audio://` links, VALIDATED at import to
equal `timings.questions[q] + section_offsets[section]` within ±0.1s — fail-loud
on divergence (this is the "increase accuracy" lever). No migration: everything
rides existing JSONB (Pattern #15); solution is stripped during the live test
and revealed only in the review (reading #376 pattern).

Pure functions — the router decodes bytes + does the supabase writes.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import parse_qs, urlparse

from services import listening_convert as lc
from services.listening_grader import build_turn_segments
from services.listening_test_grader import _expected_letters, _letter_set, _optional_paren_variants
from services.mock_response_policy import authored_response_policies

# Tolerance for the audio:// ↔ timings cross-check (seconds). Generous enough
# for float rounding, tight enough to catch a real section-offset mistake.
_WINDOW_TOLERANCE_S = 0.1
_EXPECTED_QUESTIONS = 40
_EXPECTED_SECTIONS = 4

# Stored when a package ships no transcript at all. Readers that need the real
# words (test-linked dictation) must treat it as "no transcript".
TRANSCRIPT_PLACEHOLDER = "(Transcript chi tiết theo từng câu — xem bài chữa.)"

_AUDIO_RE = re.compile(r"audio://[^\s)\"']+")
_QBLOCK_RE = re.compile(r"^###\s+Q(\d+)\b(.*?)(?=^###\s+Q\d+\b|\Z)", re.MULTILINE | re.DOTALL)
# A field label at line start: **<label>:**  (value may be inline OR multi-line
# until the next label — captured by slicing between label positions).
_FIELD_LABEL_RE = re.compile(r"^\*\*([^*\n][^\n]*?):\*\*[ \t]*", re.MULTILINE)


@dataclass
class FullTestParseResult:
    metadata: dict = field(default_factory=dict)
    sections: list = field(default_factory=list)
    questions: list = field(default_factory=list)   # 40 merged question dicts
    errors: list = field(default_factory=list)
    warnings: list = field(default_factory=list)
    display_transcript: dict = field(default_factory=dict)   # section_num -> [paragraph str]
    transcript_anchors: dict = field(default_factory=dict)    # q_num -> paragraph index
    turns_by_section: dict = field(default_factory=dict)      # section_num -> [{start, end}]

    @property
    def ok(self) -> bool:
        return not self.errors

    def as_preview(self) -> dict:
        return {
            "metadata":       self.metadata,
            "section_count":  len(self.sections),
            "question_count": len(self.questions),
            "questions":      self.questions,
            "errors":         self.errors,
            "warnings":       self.warnings,
            "ok":             self.ok,
        }


# ── audio:// link ──────────────────────────────────────────────────────────

def parse_audio_link(url: str) -> dict | None:
    """`audio://full_test.mp3?start=126.32&end=135.64&q=1&section=S1` →
    {file, start, end, q, section}. Returns None on a malformed link."""
    try:
        p = urlparse(url)
        qs = parse_qs(p.query)
        return {
            "file":    (p.netloc or p.path).lstrip("/"),
            "start":   float(qs["start"][0]),
            "end":     float(qs["end"][0]),
            "q":       int(qs["q"][0]),
            "section": qs.get("section", [None])[0],
        }
    except (KeyError, ValueError, IndexError):
        return None


# ── Quick Answer Key table ─────────────────────────────────────────────────

_QAK_CELL_RE = re.compile(r"\*\*(\d+)\.\*\*\s*([^|]+?)\s*(?=\||$)")


_NUMERIC_SLASH_RE = re.compile(r"(?<![\d.,:])\d+(?:/\d+)+(?![.,:]?\d)")
_SPACED_SLASH_RE = re.compile(r"\s+/\s+|\s+/|/\s+")
_PAREN_ALT_RE = re.compile(
    r"\s*\*{0,2}\(\s*(?:hoặc|or)\b:?\s*((?:[^()]|\([^()]*\))+?)\s*\)\*{0,2}",
    re.IGNORECASE,
)
_EMPTY_PAREN_ALT_RE = re.compile(r"\(\s*(?:hoặc|or)\b\s*:?\s*\)(?!\w)", re.IGNORECASE)
_BARE_ALT_WORD_RE = re.compile(r"\bhoặc\b|\s+or\s+", re.IGNORECASE)
_NON_NUMERIC_COMMA_RE = re.compile(r"(?<!\d),(?!\d)")


def split_slash_parts(raw: str, *, include_literal: bool = True) -> tuple[list[str], list[str]]:
    """Shared slash splitter for fulltest and drill importers (LISTENING-KEY-SLASH-LITERAL-1).

    Returns ``(parts, warnings)``:
      0. Inline parenthetical alternatives "(hoặc …)" / "(or …)" (including
         optional markdown * / **, optional ':', and one level of nested parens)
         are extracted as separate forms before slash splitting (Mục 1280).
      1. A slash with whitespace on at least one side splits as before.
      2. Digit/digit sequences (even inside a phrase: "1/2 kilometre", "open 24/7")
         stay whole; digits touching '.', ',' or ':' ("2.30/2:30", "1,000/1000") still split.
      3. Other tight slashes ("km/h", "$15/hour", "12/twelve") still split; when
         ``include_literal`` is True (fulltest only), the whole chunk is prepended
         as the canonical form unless all pieces are single letters ("A/D") or the
         chunk contains parentheses ("car(s)/van(s)").
      4. Preview warnings describe every tight-slash chunk and malformed
         "hoặc"/"or" forms checked on the resulting parts after splitting.
    """
    raw = (raw or "").strip()
    if not raw:
        return [], []
    warnings: list[str] = []
    paren_alts: list[str] = []

    def _extract_paren_alt(match: re.Match[str]) -> str:
        alt = match.group(1).strip()
        if alt:
            paren_alts.append(alt)
        return " "

    cleaned = re.sub(r"\s+", " ", _PAREN_ALT_RE.sub(_extract_paren_alt, raw)).strip()
    segments = [seg for seg in (cleaned, *paren_alts) if seg]
    parts: list[str] = []
    for segment in segments:
        for chunk in _SPACED_SLASH_RE.split(segment):
            chunk = chunk.strip()
            if not chunk:
                continue
            if "/" not in chunk:
                parts.append(chunk)
                continue
            saved: list[str] = []

            def _mask(match: re.Match[str]) -> str:
                token = f"\x00NUMSLASH{len(saved)}\x00"
                saved.append(match.group(0))
                return token

            masked = _NUMERIC_SLASH_RE.sub(_mask, chunk)
            if "/" not in masked:
                parts.append(chunk)
                warnings.append(
                    f"'{chunk}' có dấu '/' viết liền giữa số — máy đang hiểu là MỘT đáp án '{chunk}'."
                )
                continue
            sub_parts: list[str] = []
            for piece in masked.split("/"):
                for idx, lit in enumerate(saved):
                    piece = piece.replace(f"\x00NUMSLASH{idx}\x00", lit)
                piece = piece.strip()
                if piece:
                    sub_parts.append(piece)
            if not sub_parts:
                continue
            all_single_letters = all(len(p) == 1 and p.isalpha() for p in sub_parts)
            has_parens = "(" in chunk and ")" in chunk
            if include_literal and not all_single_letters and not has_parens:
                parts.append(chunk)
            parts.extend(sub_parts)
            if not all_single_letters:
                shown_list = ", ".join(f"'{p}'" for p in sub_parts)
                warnings.append(
                    f"'{chunk}' có dấu '/' viết liền — máy đang hiểu là nhiều đáp án "
                    f"({shown_list}); nếu là hai đáp án thì viết ' / '."
                )
    for alt in paren_alts:
        if _NON_NUMERIC_COMMA_RE.search(alt):
            warnings.append(
                f"'{alt}' trong ngoặc 'hoặc'/'or' có dấu phẩy — máy đang hiểu là MỘT đáp án "
                f"'{alt}'; nếu là nhiều đáp án thì tách bằng ' / '."
            )
    for part in parts:
        if _EMPTY_PAREN_ALT_RE.search(part):
            warnings.append(
                f"'{part}' có '(hoặc)'/'(or)' rỗng — kiểm tra lại đáp án thay thế."
            )
        elif _BARE_ALT_WORD_RE.search(part):
            warnings.append(
                f"'{part}' có từ nối 'hoặc'/'or' không nằm trong ngoặc — máy đang hiểu là "
                f"MỘT đáp án '{part}'; nếu là đáp án thay thế thì viết ' / ' hoặc '(hoặc ...)'."
            )
    return parts, warnings


def _expand_answer_forms(parts: list[str]) -> list[str]:
    forms: list[str] = []
    for p in parts:
        # optional words in parentheses → both with and without
        if "(" in p and ")" in p:
            with_opt = re.sub(r"[()]", "", p)
            with_opt = re.sub(r"\s+", " ", with_opt).strip()
            without_opt = re.sub(r"\s*\([^)]*\)\s*", " ", p)
            without_opt = re.sub(r"\s+", " ", without_opt).strip()
            combos = [without_opt, with_opt]
            if without_opt and p.count("(") > 1:
                # "(the) 24(th) (of) March": each optional word stands or falls
                # alone, so "24th of March" is right too. Same expansion as the grader.
                combos += [" ".join(v.split()) for v in _optional_paren_variants(p)]
            for f in combos:
                if f and f not in forms:
                    forms.append(f)
        elif p not in forms:
            forms.append(p)
    return forms


def split_answer_variants(raw: str) -> tuple[str, list[str]]:
    """A Quick-Answer-Key cell → (canonical, alternatives) for the grader."""
    raw = (raw or "").strip()
    if not raw:
        return "", []
    parts, _warnings = split_slash_parts(raw, include_literal=True)
    forms = _expand_answer_forms(parts)
    if not forms:
        return raw, []
    return forms[0], forms[1:]


def parse_quick_answer_key(solution_text: str) -> dict[int, str]:
    """The `## Quick Answer Key` table → {q_num: answer}. Cells look like
    `**1.** Brighton`. Robust to the 4-column section layout."""
    out: dict[int, str] = {}
    # Bound to the QAK section so stray `**N.**` elsewhere can't leak in.
    m = re.search(r"##\s*Quick Answer Key(.*?)(?=\n##\s|\Z)", solution_text, re.DOTALL)
    region = m.group(1) if m else solution_text
    for cell in _QAK_CELL_RE.finditer(region):
        q = int(cell.group(1))
        ans = cell.group(2).strip().strip("|").strip()
        if ans:
            out[q] = ans
    return out


def parse_keep_change_answer(raw: str, q_num: int) -> tuple[str, str, list[str]]:
    """Return action and corrected-text forms; KEEP has no correction text."""
    raw = (raw or "").strip()
    if raw.upper() == "KEEP":
        return "KEEP", "KEEP", []
    match = re.fullmatch(r"CHANGE:\s*(\S[\s\S]*)", raw, re.IGNORECASE)
    if match:
        correction = match.group(1).strip()
        if "|" not in correction and all(part.strip() for part in correction.split("/")):
            canonical, alternatives = split_answer_variants(correction)
            return "CHANGE", canonical, alternatives
    raise ValueError(f"Q{q_num}: keep_change cần KEEP hoặc CHANGE: <corrected text> (biến thể dùng /).")


# ── Band-conversion table ──────────────────────────────────────────────────

def parse_band_conversion(solution_text: str) -> list[dict]:
    """`Raw score (40) | Band` table → [{raw_min, raw_max, band}]."""
    out: list[dict] = []
    m = re.search(r"Band conversion[\s\S]*?\n((?:[ \t]*\|.*\n)+)", solution_text)
    if not m:
        return out
    for row in m.group(1).splitlines():
        cells = [c.strip() for c in row.strip().strip("|").split("|")]
        if len(cells) != 2 or "Raw" in cells[0] or set(cells[0]) <= set("-: "):
            continue
        rng = re.findall(r"\d+", cells[0])
        band = re.findall(r"\d+(?:\.\d+)?", cells[1])
        if rng and band:
            out.append({
                "raw_min": int(rng[-1]), "raw_max": int(rng[0]),
                "band": float(band[0]),
            })
    return out


# ── Per-question Solution blocks ───────────────────────────────────────────

# Ordered, COLLISION-FREE label → key rules. Order matters: the most specific
# predicate wins first. (e.g. "📝 Dịch sát đoạn chứa đáp án (VN)" contains
# "đáp án" but must NOT be read as the answer — so `answer` requires the label
# to START with "Answer". "Keyword ↔ Paraphrase mapping" must beat the bare
# "Paraphrase" rule, so it's listed earlier.)
def _classify_field(label: str) -> str | None:
    L = label.strip()
    low = L.lower()
    rules = [
        ("answer",          lambda: low.startswith("answer")),
        ("relisten",        lambda: "re-listen" in low or "relisten" in low),
        ("translation_vi",  lambda: "dịch" in low),
        ("vocab_focus",     lambda: "trọng tâm" in low),
        ("vocab",           lambda: "từ vựng" in low or low.startswith("vocab")),
        # A valid explanation label may include "keyword-free". Classify its
        # purpose before the broad keyword/paraphrase mapping rule below.
        ("why_correct",     lambda: "why correct" in low or "vì sao" in low),
        ("paraphrase_map",  lambda: "keyword" in low or "mapping" in low),
        ("paraphrase",      lambda: "paraphrase" in low),
        ("trap_mechanisms", lambda: "mechanism" in low or "cơ chế" in low),
        ("trap",            lambda: "bẫy" in low or "trap" in low),
        ("skills",          lambda: "kĩ năng" in low or "kỹ năng" in low or "skill" in low),
        ("script",          lambda: "script" in low or "đoạn audio" in low or "trích" in low),
    ]
    for key, pred in rules:
        if pred():
            return key
    return None


def parse_solution_blocks(solution_text: str) -> dict[int, dict]:
    """Each `### Q{n}` block → {q_num: {answer, audio_window, skills,
    translation_vi, vocab(_focus), paraphrase(_map), trap(_mechanisms),
    script, why_correct, relisten}}. Field VALUES are captured multi-line
    (label position → next label), so list/table fields survive. Rich prose is
    kept as raw markdown — the review UI renders it (XSS-safe)."""
    out: dict[int, dict] = {}
    for m in _QBLOCK_RE.finditer(solution_text):
        q_num = int(m.group(1))
        body = m.group(2)
        rec: dict[str, Any] = {}

        # audio:// window (authoritative replay window for this question)
        am = _AUDIO_RE.search(body)
        if am:
            link = parse_audio_link(am.group(0))
            if link:
                rec["audio_window"] = {
                    "start": link["start"], "end": link["end"],
                    "section": link["section"], "file": link["file"],
                }

        labels = list(_FIELD_LABEL_RE.finditer(body))
        for i, fm in enumerate(labels):
            key = _classify_field(fm.group(1))
            if not key:
                continue
            val_start = fm.end()
            val_end = labels[i + 1].start() if i + 1 < len(labels) else len(body)
            val = body[val_start:val_end].strip()
            if key == "answer":
                val = re.sub(r"^\*\*(.*?)\*\*$", r"\1", val).strip()
            if val and key not in rec:
                rec[key] = val
        out[q_num] = rec
    return out


# ── timings.json ───────────────────────────────────────────────────────────

def parse_timings(timings: dict) -> dict:
    """Flatten timings.json → {section_offsets, questions:{q:{start,end,
    section, abs_start, abs_end}}} where abs_* are full_test-relative."""
    offsets = (timings.get("full_test") or {}).get("section_offsets") or {}
    questions: dict[int, dict] = {}
    for sec in timings.get("sections") or []:
        sid = sec.get("id")
        off = float(offsets.get(sid, 0.0))
        for q_str, w in (sec.get("questions") or {}).items():
            q = int(q_str)
            start = float(w["start"]); end = float(w["end"])
            questions[q] = {
                "section": sid, "start": start, "end": end,
                "abs_start": round(start + off, 2), "abs_end": round(end + off, 2),
            }
    return {"section_offsets": offsets, "questions": questions}


def parse_section_turns(timings: dict) -> dict[int, list[dict]]:
    """timings.json → {section_num: [{start, end}, …]} (section-relative
    speaker turns). Aligns 1:1 with the display transcript's turns, so the
    importer can attach a per-turn audio window for dictation auto-clip."""
    out: dict[int, list[dict]] = {}
    for sec in (timings.get("sections") or []):
        digits = "".join(c for c in str(sec.get("id") or "") if c.isdigit())
        if not digits:
            continue
        out[int(digits)] = [
            {"start": float(t["start"]), "end": float(t["end"])}
            for t in (sec.get("turns") or [])
            if t.get("start") is not None and t.get("end") is not None
        ]
    return out


# ── Full transcript (pack v1.2) ────────────────────────────────────────────
# v1.2 Solution.md adds two blocks at the tail:
#   `# Transcript (bản đọc …)`  — DISPLAY copy: `## Section N`, each turn a
#       blank-line-separated paragraph `**Name (role):** spoken text`. No cues,
#       no (Qn) markers. → what the review pane shows.
#   `# Audio Transcript / Script đầy đủ` — SOURCE copy: `### SECTION N (SN)`,
#       turns split by `**[VOICE-CODE]**` speaker lines, carrying `[cue]`
#       directives + `(Qn)` answer markers. → used ONLY to anchor each Qn to a
#       display paragraph (the two copies are the same dialogue, same order).
_DISPLAY_BLOCK_RE = re.compile(
    r"^#[ \t]+Transcript[ \t]*\(bản đọc[^\n]*\n(.*?)(?=^#[ \t])", re.MULTILINE | re.DOTALL)
_FULLSCRIPT_BLOCK_RE = re.compile(
    r"^#[ \t]+Audio Transcript[ \t]*/[ \t]*Script đầy đủ[^\n]*\n(.*?)(?=^#[ \t])",
    re.MULTILINE | re.DOTALL)
_DISPLAY_SEC_RE = re.compile(r"^##[ \t]+Section[ \t]+(\d+)\b[^\n]*$", re.MULTILINE)
_FULL_SEC_RE = re.compile(r"^###[ \t]+SECTION[ \t]+(\d+)\b[^\n]*$", re.MULTILINE)
_SPEAKER_LINE_RE = re.compile(r"^\*\*\[[^\]]+\]\*\*[ \t]*$", re.MULTILINE)
_SPEAKER_PREFIX_RE = re.compile(r"^\*\*[^*]+\*\*")     # **Name (role):** at a display paragraph head


def _spoken_tokens(text: str, strip_speaker: bool = False) -> list[str]:
    """Normalise a turn/paragraph to its spoken words for matching: drop the
    leading **speaker** label (display side), `[cue]` directives, `(Qn)` markers
    and punctuation; lowercase; split. Spelled-out letters (B-R-I-G-H-T-O-N)
    survive as single-char tokens — which makes the answer turn distinctive."""
    if strip_speaker:
        text = _SPEAKER_PREFIX_RE.sub(" ", text.strip())
    text = re.sub(r"\[[^\]]*\]", " ", text)        # production cues
    text = re.sub(r"\(Q\d+\)", " ", text)          # answer markers
    text = re.sub(r"[^\w\s]", " ", text, flags=re.UNICODE)
    return [t for t in text.lower().split() if t]


_TRANSCRIPT_FENCE_RE = re.compile(r"^[ \t]*```\w*[ \t]*$|```", re.MULTILINE)


def parse_display_transcript(solution_text: str) -> dict[int, list[str]]:
    """`# Transcript (bản đọc)` → {section_num: [paragraph, …]} verbatim (label
    + spoken text kept; the frontend renders the **bold** label). {} if absent."""
    m = _DISPLAY_BLOCK_RE.search(solution_text)
    if not m:
        return {}
    parts = _DISPLAY_SEC_RE.split(m.group(1))   # [pre, '1', body1, '2', body2, …]
    out: dict[int, list[str]] = {}
    for i in range(1, len(parts), 2):
        sec = int(parts[i])
        # De-fence before splitting: a fence standing alone would otherwise count as a
        # paragraph for the anchors and then vanish from the stored transcript.
        body = _TRANSCRIPT_FENCE_RE.sub("", parts[i + 1])
        paras = [p.strip() for p in re.split(r"\n[ \t]*\n", body) if p.strip()]
        if paras:
            out[sec] = paras
    return out


def parse_fullscript_qturns(solution_text: str) -> dict[int, list[str]]:
    """`# Audio Transcript / Script đầy đủ` → {q_num: spoken_tokens_of_its_turn}.
    A turn carrying two markers (e.g. Q7 & Q8 share one sentence) maps both to
    the same tokens → both anchor to the same display paragraph (dedup falls out
    naturally). {} if absent."""
    m = _FULLSCRIPT_BLOCK_RE.search(solution_text)
    if not m:
        return {}
    parts = _FULL_SEC_RE.split(m.group(1))
    out: dict[int, list[str]] = {}
    for i in range(1, len(parts), 2):
        for turn in _SPEAKER_LINE_RE.split(parts[i + 1]):
            qs = [int(x) for x in re.findall(r"\(Q(\d+)\)", turn)]
            if not qs:
                continue
            toks = _spoken_tokens(turn)
            for q in qs:
                out[q] = toks
    return out


def compute_transcript_anchors(
    display: dict[int, list[str]],
    qturns: dict[int, list[str]],
    questions: list[dict],
) -> dict[int, int]:
    """For each question, pick the display paragraph (within the question's
    section) whose spoken words best contain the question's source turn → return
    {q_num: paragraph_index}. Best = max shared-token count, tie-broken by
    containment ratio. Questions with no usable turn are left unanchored (the
    caller warns); we never emit a wrong index."""
    para_tokens: dict[int, list[set]] = {
        sec: [set(_spoken_tokens(p, strip_speaker=True)) for p in paras]
        for sec, paras in display.items()
    }
    anchors: dict[int, int] = {}
    for q in questions:
        n = q["q_num"]
        src = qturns.get(n)
        sec = q.get("section_num")
        paras = para_tokens.get(sec)
        if not src or not paras:
            continue
        src_set = set(src)
        best_i, best_overlap, best_ratio = -1, 0, 0.0
        for i, pt in enumerate(paras):
            overlap = len(src_set & pt)
            ratio = overlap / max(1, len(src_set))
            if overlap > best_overlap or (overlap == best_overlap and ratio > best_ratio):
                best_i, best_overlap, best_ratio = i, overlap, ratio
        # require a real match (≥4 shared tokens AND ≥40% of the turn present)
        if best_i >= 0 and best_overlap >= 4 and best_ratio >= 0.4:
            anchors[n] = best_i
    return anchors


def _extract_option_letters(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    letters: list[str] = []
    for item in raw:
        if isinstance(item, dict):
            # Fulltest import writes `letter`; the Cambridge canonical importer writes `label`.
            letter = ""
            for key in ("letter", "label"):
                value = item.get(key)
                if isinstance(value, str) and value.strip():
                    letter = value.strip().upper()
                    break
        elif isinstance(item, str):
            letter = item.strip().upper()
        else:
            letter = ""
        if letter and letter not in letters:
            letters.append(letter)
    return letters


def option_letters_for_question(*, options: Any = None, metadata: dict | None = None) -> list[str]:
    """Return the first populated option-letter set in priority order:
    metadata.match_options -> metadata.letter_options -> question.options."""
    meta = metadata if isinstance(metadata, dict) else {}
    for source in (meta.get("match_options"), meta.get("letter_options"), options):
        letters = _extract_option_letters(source)
        if letters:
            return letters
    return []


def answer_outside_options(
    answer: Any = None,
    alternatives: Any = None,
    *,
    options: Any = None,
    metadata: dict | None = None,
    reject_blank_answer: bool = False,
) -> list[str]:
    """Return answer/alternative forms whose tokens fall outside the question's valid option letters.

    One surrounding parenthesis pair is stripped (``(B, E)`` -> ``B, E``, as the grader does), then
    each candidate form is split on ``[,;/\\s]+``; every token must be a single character in the
    first populated option-letter set (`match_options` -> `letter_options` -> `options`).
    Questions without any option-letter set (gap-fill, het-block short-answer, keep_change) return ``[]``.
    """
    valid_letters = option_letters_for_question(options=options, metadata=metadata)
    if not valid_letters:
        return []
    valid_set = set(valid_letters)

    forms: list[Any] = []
    if isinstance(answer, list):
        if answer:
            forms.extend(answer)
        elif reject_blank_answer:
            forms.append("")
    elif answer is not None:
        if isinstance(answer, str):
            if answer.strip() or reject_blank_answer:
                forms.append(answer)
        else:
            forms.append(answer)
    elif reject_blank_answer:
        forms.append("")

    if isinstance(alternatives, list):
        forms.extend(alternatives)

    invalid: list[str] = []
    for raw_form in forms:
        text = raw_form.strip() if isinstance(raw_form, str) else str(raw_form).strip()
        # Persisted multi-select sets may be parenthesized ("(B, E)"); the grader's
        # `_letter_set` strips exactly one surrounding pair, so validation must too.
        if text.startswith("(") and text.endswith(")") and text.count("(") == text.count(")") == 1:
            text = text[1:-1].strip()
        parts = [p for p in re.split(r"[,;/\s]+", text) if p]
        if not parts or any(len(p) != 1 or p.upper() not in valid_set for p in parts):
            label = raw_form if isinstance(raw_form, str) else str(raw_form)
            if label not in invalid:
                invalid.append(label)
    return invalid


def _mcq_multi_range_label(rows: list[dict[str, Any]]) -> str:
    q_nums = sorted(int(r["q_num"]) for r in rows if isinstance(r.get("q_num"), int))
    if not q_nums:
        return "?"
    if q_nums[0] == q_nums[-1]:
        return str(q_nums[0])
    return f"{q_nums[0]}-{q_nums[-1]}"


def _is_single_ascii_letter(value: Any) -> bool:
    return isinstance(value, str) and len(value) == 1 and value.isascii() and value.isalpha()


def _alternatives_match_letter_set(answer: Any, alternatives: Any) -> bool:
    ans_set = _letter_set(answer) if isinstance(answer, str) else None
    if not isinstance(alternatives, list) or ans_set is None:
        return False
    target = sorted(ans_set)
    for alt in alternatives:
        alt_set = _letter_set(alt) if isinstance(alt, str) else None
        if alt_set is None or sorted(alt_set) != target:
            return False
    return True


def mcq_multi_key_issue(rows: list[dict[str, Any]]) -> str | None:
    """Validate that the grader's ``_expected_letters`` can score an mcq_multi group.

    Skips empty groups, groups containing ``self_check`` rows, and groups that
    still have a blank answer (reported separately). Returns one Vietnamese
    error message for the whole group, or ``None`` when valid.
    """
    if not rows:
        return None
    if any(r.get("scoring") == "self_check" for r in rows):
        return None
    if any(not str(r.get("answer") or "").strip() for r in rows):
        return None

    label = _mcq_multi_range_label(rows)
    scope = "cả hai câu" if len(rows) == 2 else f"tất cả {len(rows)} câu"
    for row in rows:
        alts = row.get("alternatives") or []
        if alts and not _alternatives_match_letter_set(row.get("answer"), alts):
            return (
                f"Câu {label}: khoá mcq_multi có cách viết khác (alternatives) mà máy chấm nhóm không đọc. "
                f"Ghi khoá 'A, D' ở {scope}, hoặc mỗi câu một chữ khác nhau, và bỏ cách viết khác khác bộ chữ."
            )

    expected = _expected_letters(rows)
    if (
        len(expected) != len(rows)
        or not all(_is_single_ascii_letter(item) for item in expected)
        or len(set(expected)) != len(expected)
    ):
        return (
            f"Câu {label}: khoá mcq_multi chưa đọc được bởi máy chấm nhóm — "
            f"ghi khoá 'A, D' ở {scope}, hoặc mỗi câu một chữ khác nhau."
        )
    return None


def mcq_multi_answer_form_error(answer: Any, alternatives: Any, group_size: int) -> str | None:
    """Validate a single mcq_multi row edited in the admin audit editor."""
    text = answer.strip() if isinstance(answer, str) else ""
    if not _is_single_ascii_letter(text):
        ans_set = _letter_set(text)
        if not ans_set or len(ans_set) != group_size or len(set(ans_set)) != group_size:
            return (
                f"Câu mcq_multi: ghi một chữ cái (vd 'A') hoặc bộ {group_size} chữ cái khác nhau "
                f"cách nhau bằng dấu phẩy (vd 'A, D')."
            )
    alts = alternatives or []
    if alts and not _alternatives_match_letter_set(text, alts):
        return (
            "Câu mcq_multi: máy chấm nhóm không đọc ô cách viết khác (Alternatives) khác bộ chữ đáp án. "
            "Xoá ô cách viết khác (Alternatives) rồi lưu lại."
        )
    return None


_CHOOSE_LETTERS_QUOTE_RE = re.compile(
    r"\bchoose\s+(?:two|three|2|3)\s+letters?\b",
    re.IGNORECASE,
)
_BOLD_SUBRANGE_RE = re.compile(
    r"^[ \t]*(?:>\s*)?\*\*\s*Questions?\s+(\d+)(?:\s*[-–—]\s*|\s+and\s+)(\d+)\s*\*\*[ \t]*$",
    re.MULTILINE | re.IGNORECASE,
)


def _check_mcq_multi_raw_section(
    section_num: int,
    section_text: str,
    blocks: list[dict],
    res: FullTestParseResult,
) -> None:
    """Validate Choose TWO/THREE blocks against raw section text without changing parser splitting."""
    cleaned_section = lc._LESSON_FOOTER_RE.split(section_text, maxsplit=1)[0]
    block_matches = list(lc._QUESTION_BLOCK_RE.finditer(cleaned_section))
    raw_sub_bodies: list[tuple[int, int, str]] = []
    for i, match in enumerate(block_matches):
        lo = int(match.group(1))
        hi = int(match.group(2)) if match.group(2) else lo
        start = match.end()
        end = block_matches[i + 1].start() if i + 1 < len(block_matches) else len(cleaned_section)
        body = cleaned_section[start:end]
        for sub_match in _BOLD_SUBRANGE_RE.finditer(body):
            line = sub_match.group(0)
            if lc._SUBGROUP_MARKER_RE.match(line):
                continue
            s_lo, s_hi = int(sub_match.group(1)), int(sub_match.group(2))
            if s_lo <= s_hi and lo <= s_lo and s_hi <= hi and (s_lo, s_hi) != (lo, hi):
                res.warnings.append(
                    f"Section {section_num}, câu {lo}-{hi}: tiêu đề con '{line.strip()}' "
                    f"chưa đúng định dạng tách nhóm; sửa thành `> **Questions {s_lo} and {s_hi}**`."
                )
        raw_sub_bodies.extend(lc._split_subgroups(body, lo, hi))

    if len(raw_sub_bodies) != len(blocks):
        return
    for block, (sub_lo, sub_hi, sub_body) in zip(blocks, raw_sub_bodies):
        if block.get("q_type") == "mcq_multi":
            continue
        for raw_line in sub_body.splitlines():
            if not raw_line.lstrip().startswith(">"):
                continue
            stripped = re.sub(r"[*_`]+", "", raw_line)
            if _CHOOSE_LETTERS_QUOTE_RE.search(stripped):
                res.errors.append(
                    f"Section {section_num}, câu {sub_lo}-{sub_hi}: khối không phải "
                    f"mcq_multi nhưng dòng trích dẫn có 'Choose TWO/THREE letters'. "
                    f"Hãy tách riêng nhóm bằng `> **Questions {sub_lo} and {sub_hi}**`."
                )
                break


# ── Public entry point ─────────────────────────────────────────────────────

def parse_fulltest(qp_text: str, solution_text: str, timings: dict) -> FullTestParseResult:
    """Parse + cross-validate the 3 text artifacts into a merged 40-question
    structure ready for persistence. Fail-loud: every gap is an explicit error."""
    res = FullTestParseResult()

    # ── Question Paper (REUSE the existing convert parser) ──
    qp_meta = lc.parse_test_metadata(qp_text, solution_text)
    qp_sections = lc.split_qp_sections(qp_text)
    # Mini test: accept 1–4 sections (a full test is exactly 4, a mini is 1).
    # The DB CHECK is section_num BETWEEN 1 AND 4, so 1–4 is always valid; the
    # rest of the pipeline (questions, persistence) is already data-driven.
    if not (1 <= len(qp_sections) <= _EXPECTED_SECTIONS):
        res.errors.append(
            f"Question Paper có {len(qp_sections)} section (kỳ vọng 1–{_EXPECTED_SECTIONS} "
            f"dòng `## SECTION N`).")

    qak = parse_quick_answer_key(solution_text)
    sol_blocks = parse_solution_blocks(solution_text)
    tim = parse_timings(timings)

    res.metadata = {
        "test_id":           qp_meta.get("test_id"),
        "title":             qp_meta.get("title"),
        "band_target":       qp_meta.get("band_target"),
        "accent_profile":    qp_meta.get("accent_profile") or [],
        "topic_distribution": lc.parse_topic_distribution(solution_text),
        "band_conversion":   parse_band_conversion(solution_text),
        "section_offsets":   tim["section_offsets"],
        "format_version":    "listening-fulltest-v1.1",
    }

    # ── Per-section question blocks → merged questions ──
    seen_q: set[int] = set()
    for section_num in sorted(qp_sections):
        # W-0 — a `### Question(s) …` heading the parser can't read yields NO
        # block, so its items vanish with no trace. Surface it as a hard error
        # (data loss has no fallback) instead of silently dropping questions.
        for orphan in lc.find_orphan_question_headings(qp_sections[section_num]):
            res.errors.append(
                f"Section {section_num}: heading '{orphan}' không tạo được câu hỏi "
                f"nào (sai định dạng — kỳ vọng `### Questions N-M` hoặc `### Question N`). "
                f"Các câu dưới nó sẽ bị bỏ qua — sửa heading rồi import lại."
            )
        try:
            blocks = lc.parse_question_blocks(qp_sections[section_num])
        except ValueError as exc:
            res.errors.append(f"Section {section_num}: {exc}")
            continue
        _check_mcq_multi_raw_section(section_num, qp_sections[section_num], blocks, res)
        sec_id = f"S{section_num}"
        sec_qcount = 0
        for block in blocks:
            if block.get("q_type") == "mcq_multi":
                lo, hi = block["q_range"]
                choose = (block.get("metadata") or {}).get("choose")
                q_count = len(block.get("questions", []))
                if q_count > 0 and isinstance(choose, int) and q_count != choose:
                    if q_count > choose:
                        split_hi = lo + choose - 1
                        res.errors.append(
                            f"Câu {lo}-{hi}: đề ghi chọn {choose} nhưng nhóm có {q_count} câu. "
                            f"Hãy tách nhóm bằng dòng `> **Questions {lo} and {split_hi}**`."
                        )
                    else:
                        res.errors.append(
                            f"Câu {lo}-{hi}: đề ghi chọn {choose} nhưng nhóm chỉ có {q_count} câu. "
                            f"Hãy kiểm mỗi số câu nằm trên một dòng `**N.** ___`, hoặc sửa số đáp án trong đề."
                        )
            if block.get("q_type") == "keep_change":
                lo, hi = block["q_range"]
                extracted = [q["q_num"] for q in block.get("questions", [])]
                for n in range(lo, hi + 1):
                    if extracted.count(n) != 1:
                        res.errors.append(f"Q{n}: keep_change cần đúng một printed value dạng **N.** <text>.")
            # W-0 — never classify a block as a guess silently. An `unknown`
            # q_type means the instruction matched no marker + no regex; warn so
            # the admin preview shows a red banner instead of mis-rendering.
            if block.get("q_type") == "unknown":
                q_nums = [q.get("q_num") for q in block.get("questions", [])]
                res.warnings.append(
                    f"Câu {q_nums}: không nhận diện được dạng câu hỏi "
                    f"(thiếu marker <!-- qtype --> và không khớp regex) — "
                    f"web sẽ render fallback, cần kiểm tra."
                )
            block_rows: list[dict[str, Any]] = []
            for q in block.get("questions", []):
                q_num = q["q_num"]
                seen_q.add(q_num)
                sec_qcount += 1
                raw_qak = qak.get(q_num) or ""
                canonical, alternatives = split_answer_variants(raw_qak)
                for warn in split_slash_parts(raw_qak, include_literal=True)[1]:
                    res.warnings.append(f"Q{q_num}: {warn}")
                keep_change = {}
                if block["q_type"] == "keep_change":
                    try:
                        action, canonical, alternatives = parse_keep_change_answer(raw_qak, q_num)
                        keep_change = {"keep_change_action": action, "printed_value": q["printed_value"]}
                        solution_answer = (sol_blocks.get(q_num) or {}).get("answer")
                        sol_action, _, _ = parse_keep_change_answer(solution_answer or "", q_num)
                        if sol_action != action:
                            raise ValueError(f"Q{q_num}: KEEP/CHANGE trong Solution khác Quick Answer Key.")
                    except ValueError as exc:
                        res.errors.append(str(exc))
                merged = {
                    **keep_change,
                    "q_num":         q_num,
                    "section":       sec_id,
                    "section_num":   section_num,
                    "question_type": block["q_type"],
                    "template_kind": block.get("template_kind"),
                    "prompt":        q.get("prompt", ""),
                    "options":       q.get("options"),
                    "img_prompt":    (block.get("metadata") or {}).get("map_image_custom_prompt"),
                    "answer":        canonical or None,
                    "alternatives":  alternatives,
                    "solution":      sol_blocks.get(q_num, {}),
                    **({"scoring": "self_check"}
                       if (block.get("metadata") or {}).get("scoring") == "self_check" else {}),
                }
                block_meta = block.get("metadata") or {}
                valid_letters = option_letters_for_question(options=q.get("options"), metadata=block_meta)
                if valid_letters:
                    outside = answer_outside_options(
                        merged["answer"],
                        merged["alternatives"],
                        options=q.get("options"),
                        metadata=block_meta,
                    )
                    choices_str = "/".join(valid_letters)
                    for bad in outside:
                        res.errors.append(
                            f'Q{q_num}: đáp án "{bad}" không có trong lựa chọn {choices_str}.'
                        )
                    qak_raw = (qak.get(q_num) or "").strip()
                    sol_raw = str((sol_blocks.get(q_num) or {}).get("answer") or "").strip()
                    if qak_raw and sol_raw:
                        qak_tokens = {p.upper() for p in re.split(r"[,;/\s]+", qak_raw) if p}
                        sol_tokens = {p.upper() for p in re.split(r"[,;/\s]+", sol_raw) if p}
                        if qak_tokens != sol_tokens:
                            res.warnings.append(
                                f'Q{q_num}: đáp án trong Quick Answer Key ("{qak_raw}") '
                                f'khác Solution ("{sol_raw}").'
                            )
                # Replay window: audio:// is authoritative; validate vs timings.
                sol = sol_blocks.get(q_num) or {}
                win = sol.get("audio_window")
                merged["audio_window"] = (
                    {"start": win["start"], "end": win["end"], "section": win.get("section") or sec_id}
                    if win else None
                )
                block_rows.append(merged)
                res.questions.append(merged)
            if block.get("q_type") == "mcq_multi":
                multi_err = mcq_multi_key_issue(block_rows)
                if multi_err:
                    res.errors.append(multi_err)
        res.sections.append({"id": sec_id, "section_num": section_num, "question_count": sec_qcount})

    res.questions.sort(key=lambda x: x["q_num"])

    # Per-section speaker turns (for dictation audio-clip windows).
    res.turns_by_section = parse_section_turns(timings)

    # ── Full transcript (v1.2) + per-question anchors ──
    res.display_transcript = parse_display_transcript(solution_text)
    if res.display_transcript:
        qturns = parse_fullscript_qturns(solution_text)
        res.transcript_anchors = compute_transcript_anchors(
            res.display_transcript, qturns, res.questions)
        res.metadata["format_version"] = "listening-fulltest-v1.2"
        res.metadata["transcript_source"] = "fulltext"
        missing = [q["q_num"] for q in res.questions
                   if q["q_num"] not in res.transcript_anchors]
        if missing:
            res.warnings.append(
                f"Transcript anchor thiếu cho câu {missing} — bản đọc highlight "
                f"sẽ không nhảy tới đoạn cho các câu này (kiểm tra (Qn) trong "
                f"'Script đầy đủ').")
    else:
        # Backward-compat: pack v1.1 has no transcript block → joined-extracts
        # fallback (build_section_persistence) + a dry-run warning, not a hard fail.
        res.metadata["transcript_source"] = "joined-extracts"
        res.warnings.append(
            "Pack không có block '# Transcript (bản đọc)' — dùng fallback "
            "joined-extracts (v1.1). Transcript pane sẽ chỉ là các trích đoạn "
            "theo câu, không phải bản đọc đầy đủ.")

    # ── Fail-loud validation ──
    _validate(res, qak, sol_blocks, tim, seen_q)
    return res


# ── Persistence builders (A2) — pure; the router stamps ids + does I/O ──────

_ACCENT_MAP = {"bre": "uk_rp", "ame": "us_general", "ame_": "us_general",
               "use": "us_general", "us": "us_general", "ause": "au",
               "aue": "au", "au": "au", "cae": "ca", "ca": "ca"}


def _accent_tag(profile: list | None) -> str:
    mapped = {_ACCENT_MAP.get(re.sub(r"[^a-z]", "", (a or "").lower()), "other")
              for a in (profile or [])}
    if not mapped:
        return "other"
    return mapped.pop() if len(mapped) == 1 else "other"


def build_cue_points(section_offsets: dict) -> list[dict]:
    """section_offsets {S1:31.22,…} → cue_points for the student player
    (full_premixed mode highlights sections at these full_test timestamps)."""
    out = []
    for sid, off in (section_offsets or {}).items():
        m = re.search(r"\d+", sid or "")
        if not m:
            continue
        out.append({"type": "section", "section_num": int(m.group()),
                    "timestamp_seconds": round(float(off), 2)})
    return sorted(out, key=lambda c: c["section_num"])


def join_section_transcript(
    display_transcript: dict[int, list[str]] | None,
    questions: list[dict],
    section_num: int,
    *,
    placeholder: str = "",
) -> str:
    """Assemble and de-fence one section's transcript (shared by persistence and dup-check).

    Strips markdown triple-backtick fences (whole fence lines and stray inline
    triple-backtick markers) so both stored transcripts and duplicate detection
    see identical text (Mục 1280).
    """
    disp = (display_transcript or {}).get(section_num)
    if disp:
        raw = "\n\n".join(disp)
    else:
        by_q = {
            q["q_num"]: q
            for q in questions
            if isinstance(q, dict) and q.get("q_num") is not None
        }
        script_bits = [
            (by_q[q].get("solution") or {}).get("script")
            for q in sorted(by_q)
            if by_q[q].get("section_num") == section_num
        ]
        raw = "\n\n".join(s for s in script_bits if s)
    cleaned = _TRANSCRIPT_FENCE_RE.sub("", raw).strip()
    return cleaned or placeholder


def build_section_persistence(res: "FullTestParseResult", qp_text: str) -> list[dict]:
    """Per section → {section_num, content_row, exercise_rows}. Exercises are
    BLOCK-SHAPED (one row per Question-Paper block, via the existing
    build_exercises) so the existing player + grader consume them unchanged;
    each payload is ENRICHED with per-question audio_windows + solutions for the
    review. The router stamps id / test_id / content_id and inserts."""
    qp_sections = lc.split_qp_sections(qp_text)
    # The persistence adapter must carry the reviewed marking contract with
    # its answer. Validate before projecting the merged authoring records.
    policies = authored_response_policies("listening", [{"payload": {"answers": res.questions}}])
    by_q = {q["q_num"]: q for q in res.questions}
    accent = _accent_tag(res.metadata.get("accent_profile"))
    cefr = lc.infer_cefr_level(res.metadata.get("band_target"))
    topic = res.metadata.get("topic_distribution") or {}
    offsets = res.metadata.get("section_offsets") or {}
    test_ext = res.metadata.get("test_id") or "test"
    # A mini = 1 section (its audio is that section's own file, starts at 0);
    # a full test = 4 sections over one premixed track. This drives the
    # dictation segment offset (0 for mini, section start for full).
    is_mini = len(qp_sections) == 1

    out: list[dict] = []
    for section_num in sorted(qp_sections):
        sec_id = f"S{section_num}"
        sec_questions = [q for q in res.questions if q["section_num"] == section_num]
        blocks = lc.parse_question_blocks(qp_sections[section_num])
        answers = [{"q_num": q["q_num"], "answer": q["answer"] or "",
                    "alternatives": q.get("alternatives") or [],
                    **({"scoring": "self_check"} if q.get("scoring") == "self_check" else {}),
                    **({"keep_change_action": q["keep_change_action"]} if "keep_change_action" in q else {}),
                    **({"response_policy": policies[q["q_num"]]} if q["q_num"] in policies else {})}
                   for q in sec_questions]
        exercises = lc.build_exercises(blocks, answers, section_num)
        anchors = res.transcript_anchors or {}
        for ex in exercises:
            lo, hi = ex["q_range"]
            ex["payload"]["audio_windows"] = {
                str(q): by_q[q]["audio_window"]
                for q in range(lo, hi + 1) if by_q.get(q) and by_q[q].get("audio_window")
            }
            ex["payload"]["solutions"] = {
                str(q): by_q[q]["solution"]
                for q in range(lo, hi + 1) if by_q.get(q)
            }
            # v1.2: per-question paragraph index into the section's display
            # transcript (Pattern #15 — rides the payload JSONB, no migration).
            ex["payload"]["transcript_anchors"] = {
                str(q): anchors[q] for q in range(lo, hi + 1) if q in anchors
            }

        # v1.2: the full DISPLAY transcript (bản đọc) is the source of truth for
        # the pane. v1.1 fallback: synthesise from the per-question script
        # extracts (the review still shows them per question).
        transcript = join_section_transcript(
            res.display_transcript,
            res.questions,
            section_num,
            placeholder=TRANSCRIPT_PLACEHOLDER,
        )
        theme = topic.get(sec_id.lower()) or topic.get(f"s{section_num}") or ""
        theme_slug = re.sub(r"[^a-z0-9]+", "-", theme.lower()).strip("-")

        # Per-turn dictation audio windows. A full test plays the premixed
        # audio → segment times are absolute (turn + section_offset). A mini
        # plays its SINGLE section's own file (starts at 0) → offset 0, so
        # the window matches the served audio. Empty → free scrub.
        seg_offset = 0.0 if is_mini else float(offsets.get(sec_id) or 0)
        section_meta = {
            "source_format":     res.metadata.get("format_version", "listening-fulltest-v1.1"),
            "transcript_source": res.metadata.get("transcript_source", "joined-extracts"),
            "theme":             theme,
            "section_offset":    offsets.get(sec_id),
        }
        dictation_segments = build_turn_segments(
            transcript, res.turns_by_section.get(section_num), offset=seg_offset)
        if dictation_segments:
            section_meta["dictation_segments"] = dictation_segments

        out.append({
            "section_num": section_num,
            "content_row": {
                "source_type":            "test_section",
                "section_num":            section_num,
                "audio_storage_path":     None,    # full-premixed: audio on the test row
                "audio_duration_seconds": 0,
                "audio_size_bytes":       0,
                "title":                  f"{test_ext} — Section {section_num}: {theme or 'Untitled'}",
                "transcript":             transcript,
                "accent_tag":             accent,
                "cefr_level":             cefr,
                "ielts_section":          section_num,
                "topic_tags":             [test_ext, f"section-{section_num}"] + ([theme_slug] if theme_slug else []),
                "status":                 "draft",
                "is_premium":             False,
                "metadata":               section_meta,
            },
            "exercise_rows": exercises,
        })
    if policies:
        from services.listening_test_grader import collect_answer_key
        # Check the actual persisted block/group shape, including dropped
        # identities and key/accepted-form disagreement, before returning rows.
        collect_answer_key([exercise for section in out for exercise in section["exercise_rows"]],
                           pinned_policies=policies)
    return out


def _validate(res: FullTestParseResult, qak: dict, sol_blocks: dict,
              tim: dict, seen_q: set[int]) -> None:
    # Questions must be contiguous from 1..max (no gaps). A full test runs 1..40;
    # a mini runs 1..M (M = however many the QP declares). Don't hard-require 40
    # so a 1-section mini imports cleanly.
    last_q = max(seen_q) if seen_q else 0
    missing_qp = [q for q in range(1, last_q + 1) if q not in seen_q]
    if missing_qp:
        res.errors.append(f"Question Paper thiếu câu: {missing_qp} (kỳ vọng liên tục 1–{last_q}).")
    if not seen_q:
        res.errors.append("Question Paper không có câu hỏi nào.")
    elif len(seen_q) > _EXPECTED_QUESTIONS:
        res.warnings.append(f"Question Paper có {len(seen_q)} câu (> {_EXPECTED_QUESTIONS}).")

    # W-0 — the contiguity check above only catches HOLES (1..max). A TAIL-drop
    # (e.g. L02 Q5/Q6 lost to an unreadable heading) leaves 1..max contiguous and
    # passes silently. Cross-check the Answer Key: any answered q_num with no
    # parsed question is a dropped item → hard error, not a silent loss.
    orphan_keys = sorted(set(qak) - seen_q)
    if orphan_keys:
        res.errors.append(
            f"Answer Key có đáp án cho câu {orphan_keys} nhưng Question Paper không "
            f"tạo được câu hỏi tương ứng — câu bị bỏ qua (kiểm tra heading "
            f"`### Question(s) N`). Sửa rồi import lại."
        )

    # Mixed full tests still receive a raw-score band on the 40-point scale.
    # Target band / conversion-table metadata does not disable that grading.
    # All-self-check tests have no scored items and therefore no band.
    self_check = [q for q in res.questions if q.get("scoring") == "self_check"]
    if (len(seen_q) == _EXPECTED_QUESTIONS and self_check
            and len(self_check) < len(res.questions)):
        res.errors.append(
            "self-check items are not allowed on 40-question band-bearing tests."
        )

    for q in res.questions:
        n = q["q_num"]
        # every question must have an answer (Quick Answer Key)
        if not q.get("answer"):
            res.errors.append(f"Q{n}: thiếu đáp án trong Quick Answer Key.")
        if q.get("scoring") == "self_check":
            solution = sol_blocks.get(n) or {}
            if not solution.get("answer") or not solution.get("why_correct"):
                res.errors.append(f"Q{n}: tự đối chiếu cần đáp án tham khảo và lời giải trong Solution.")
        # every question must have a replay window (audio://)
        win = q.get("audio_window")
        if not win:
            res.errors.append(f"Q{n}: thiếu audio:// replay window trong Solution.")
            continue
        if win["end"] <= win["start"]:
            res.errors.append(f"Q{n}: audio window không hợp lệ (end ≤ start: {win['start']}–{win['end']}).")
        # cross-check audio:// == timings.questions[q] + section_offset (±0.1s)
        t = tim["questions"].get(n)
        if not t:
            res.warnings.append(f"Q{n}: không có timing trong timings.json để đối chiếu.")
        else:
            if abs(win["start"] - t["abs_start"]) > _WINDOW_TOLERANCE_S or \
               abs(win["end"] - t["abs_end"]) > _WINDOW_TOLERANCE_S:
                res.errors.append(
                    f"Q{n}: audio:// window ({win['start']}–{win['end']}) lệch với "
                    f"timings+offset ({t['abs_start']}–{t['abs_end']}) quá ±{_WINDOW_TOLERANCE_S}s "
                    f"— section {t['section']}.")

    # exactly 4 sections, each with 10 questions
    if len(res.sections) == _EXPECTED_SECTIONS:
        for s in res.sections:
            if s["question_count"] != 10:
                res.warnings.append(f"{s['id']}: {s['question_count']} câu (kỳ vọng 10).")
