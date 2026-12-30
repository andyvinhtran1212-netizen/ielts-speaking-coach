"""Skill-drill importer — turn a drill Source_JSON into the SAME row shapes the
Cambridge full/mini-test pipeline produces, so the existing player + grader +
review consume drills unchanged.

A skill drill is, structurally, a 1-section mini test that isolates ONE IELTS
listening question type (flowchart, form, note, sentence, summary, table, mcq,
mcq_multi, matching, map, short_answer). We reuse
``listening_convert.build_exercises`` (block-shaped exercises → the player/grader
contract) and mirror ``listening_fulltest_import.build_section_persistence``'s
payload enrichment (per-question ``audio_windows`` + ``solutions`` +
``transcript_anchors``).

Public API:
    parse_drill(source_json, timings) -> DrillParseResult

The router stamps ids / test_id / content_id and inserts (see the
``/admin/listening/drills/import`` commit route). ``parse_drill`` is pure and
deterministic — no DB, no network — so it is unit-testable against the real
Source_JSON files.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from . import listening_convert as lc
from .listening_fulltest_import import (
    answer_outside_options,
    mcq_multi_key_issue,
    parse_solution_blocks,
    split_slash_parts,
)
from .listening_grader import build_turn_segments
from .listening_test_grader import normalize_answer


# ── render → (q_type, template_kind) ───────────────────────────────────────
# Keyed off the drill block's ``render`` field. Values reuse the canonical
# marker map in listening_convert so a drill's exercises are byte-identical to
# what Andy's markdown importer emits (same variant + template_kind the player
# switches on).
_RENDER_TO_MARKER: dict[str, str] = {
    "flowchart":    "flow_chart",
    "form":         "form_completion",
    "note":         "notes_completion",
    "sentence":     "sentence_completion",
    "summary":      "summary_completion",
    "table":        "table_completion",
    "short_answer": "short_answer",
    "mcq":          "mcq_3option",
    "mcq_multi":    "mcq_multi",
    "matching":     "matching",
    "map":          "plan_label",
}

# Short, stable skill key for grouping on the Skills-Practice page. Same set of
# 11 keys the frontend renders section cards for.
_RENDER_TO_SKILL: dict[str, str] = {
    "flowchart":    "flowchart",
    "form":         "form",
    "note":         "note",
    "sentence":     "sentence",
    "summary":      "summary",
    "table":        "table",
    "short_answer": "short_answer",
    "mcq":          "mcq",
    "mcq_multi":    "mcq_multi",
    "matching":     "matching",
    "map":          "map",
}

# A run of underscores (the drill's gap placeholder, e.g. "__________") OR a
# lone "___". Used to split completion prompts into prefix / suffix.
_GAP_RE = re.compile(r"_{2,}")

# TTS / authoring markers embedded in a drill's audio_script. We keep the
# stressed word, drop the rest, so the review transcript pane reads cleanly.
_STRESS_RE = re.compile(r"\[stress:\s*([^\]]+?)\s*\]", re.IGNORECASE)
# CONTENT-BEARING marker: "[digits:07700 924168]" is a TTS read-as-digits cue
# whose payload IS spoken. Unwrapping (not dropping) it keeps the number in
# the transcript — otherwise the pane reads "my mobile is ." and the dictation
# reference (split_turns → _BRACKET_RE drops any leftover bracket) marks a
# learner who typed the number correctly as having typed extra words.
_DIGITS_RE = re.compile(r"\[digits:\s*([^\]]+?)\s*\]", re.IGNORECASE)
_BRACKET_CUE_RE = re.compile(
    r"\[(?:emotion|pace|pause|sfx|emphasis|tone|hesitate|breath|sigh|chuckle)[^\]]*\]",
    re.IGNORECASE)
_QMARK_RE = re.compile(r"\(Q\d+\)", re.IGNORECASE)


@dataclass
class DrillParseResult:
    """Everything the commit route needs to persist one drill. The router stamps
    ids and inserts; ``parse_drill`` never touches the DB."""
    test_metadata: dict[str, Any] = field(default_factory=dict)
    content_row: dict[str, Any] = field(default_factory=dict)
    exercise_rows: list[dict[str, Any]] = field(default_factory=list)
    cue_points: list[dict[str, Any]] = field(default_factory=list)
    section_num: int = 0
    question_count: int = 0
    has_audio: bool = False
    audio_duration_seconds: float | None = None
    errors: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


# ── small helpers ──────────────────────────────────────────────────────────

def _to_int(q: Any) -> int | None:
    try:
        return int(str(q).strip())
    except (TypeError, ValueError):
        return None


def _split_gap(text: str) -> tuple[str, str]:
    """Split a completion prompt on its gap placeholder into (prefix, suffix).
    If there's no placeholder, the whole text is the prefix (gap rendered
    after it)."""
    m = _GAP_RE.search(text or "")
    if not m:
        return (text or "").strip(), ""
    return text[: m.start()].strip(), text[m.end():].strip()


def _strip_placeholder(text: str) -> str:
    """Remove the gap placeholder from a prompt (flow-chart / short-answer
    render puts the gap AFTER the prompt, so a literal blank would double up)."""
    return re.sub(r"\s{2,}", " ", _GAP_RE.sub(" ", text or "")).strip()


def _clean_transcript_text(text: str) -> str:
    out = _STRESS_RE.sub(r"\1", text or "")
    out = _DIGITS_RE.sub(r"\1", out)
    out = _BRACKET_CUE_RE.sub(" ", out)
    out = _QMARK_RE.sub(" ", out)
    out = re.sub(r"[ \t]+", " ", out)
    # A dropped cue can leave " ." / " ," behind ("mobile is [sfx:beep] .").
    out = re.sub(r"\s+([.,;:!?])", r"\1", out)
    return out.strip()


def _expand_accept(answer: str, raw_alts: list[Any]) -> list[str]:
    """Enumerate the word-level forms the grader can actually match.

    ``listening_test_grader.answer_matches`` compares NORMALISED strings and
    only strips punctuation at the ends, so an authoring shorthand like
    ``"(the) entrance"`` normalises to ``"the) entrance"`` — matching nothing
    a learner would ever type. Expand the two conventions the drill JSONs use
    (same rules as ``listening_fulltest_import.split_answer_variants``):
      • ``"(the) entrance"`` → ``"entrance"`` + ``"the entrance"``
      • ``"30 / thirty"``    → ``"30"`` + ``"thirty"``
    The canonical answer is dropped from the result (it is compared
    separately) and order is preserved so the admin preview stays readable.
    It IS expanded too, though: many drills key the answer itself as
    ``"(a) dog"``, which no learner types verbatim — the bare/expanded forms
    have to reach the grader as alternatives while the key keeps its
    conventional display form.
    """
    seen = {answer.strip().casefold()} if answer else set()
    out: list[str] = []

    def add(form: str) -> None:
        form = re.sub(r"\s+", " ", form).strip()
        key = form.casefold()
        if form and key not in seen:
            seen.add(key)
            out.append(form)

    sources = list(raw_alts)
    if "(" in answer or "/" in answer:
        sources.insert(0, answer)
    for raw in sources:
        parts, _warnings = split_slash_parts(str(raw), include_literal=False)
        for part in parts:
            part = part.strip()
            if not part:
                continue
            if "(" in part and ")" in part:
                add(re.sub(r"\s*\([^)]*\)\s*", " ", part))   # without the optional words
                add(part.replace("(", "").replace(")", ""))  # with them
            else:
                add(part)
    return out


def _answer_entry(a: dict[str, Any]) -> dict[str, Any] | None:
    q = _to_int(a.get("qnum") if "qnum" in a else a.get("q_num"))
    if q is None:
        return None
    answer = str(a.get("answer") or "").strip()
    return {
        "q_num":           q,
        "answer":          answer,
        "alternatives":    _expand_accept(
            answer, list(a.get("accept") or a.get("alternatives") or [])),
        "notes":           a.get("notes") or "",
        "trap_mechanisms": list(a.get("trap_mechanisms") or []),
    }


def _solution_answer_key(value: str, canonical: str) -> str:
    """Remove display-only annotations without discarding the keyed answer."""
    answer = re.sub(r"\s*\*\(accept [\s\S]*?\)\*\s*$", "", value.strip(), flags=re.I)
    if re.fullmatch(r"[A-Z]", canonical, flags=re.I):
        match = re.match(r"^(?:\*\*([A-Z])\*\*|([A-Z])(?=\s*[—(-]))", answer, flags=re.I)
        if match:
            return match.group(1) or match.group(2)
    return answer


# ── per-render internal-block builders ─────────────────────────────────────
# Each returns the internal block shape build_exercises() consumes:
#   {q_type, template_kind, instruction, questions[], template?/metadata?, q_range}

def _block_flowchart(blk: dict, q_type: str, tk: str) -> dict:
    qs = [{"q_num": _to_int(s.get("qnum")), "prompt": _strip_placeholder(s.get("label", ""))}
          for s in blk.get("steps", []) if _to_int(s.get("qnum")) is not None]
    return _wrap(q_type, tk, blk, qs)


def _block_form(blk: dict, q_type: str, tk: str) -> dict:
    rows: list[dict[str, Any]] = []
    qs: list[dict[str, Any]] = []
    for ln in blk.get("lines", []):
        if isinstance(ln, str):
            rows.append({"text": ln})
            continue
        q = _to_int(ln.get("qnum"))
        label = ln.get("label", "")
        suffix = ln.get("suffix")
        if q is None:
            # Non-gap labelled line, possibly an "(Example)" hint in suffix.
            if suffix and "(example)" in str(suffix).lower():
                rows.append({"label": label, "example": re.sub(r"\s*\(example\)\s*$", "", suffix, flags=re.IGNORECASE)})
            else:
                rows.append({"label": label, "text": suffix or ""})
            continue
        row: dict[str, Any] = {"label": label, "q_num": q}
        if suffix:
            row["suffix"] = suffix
        rows.append(row)
        qs.append({"q_num": q, "prompt": label})
    return _wrap(q_type, tk, blk, qs, template={"title": blk.get("title", ""), "heading": blk.get("title", ""), "rows": rows})


def _block_note(blk: dict, q_type: str, tk: str) -> dict:
    items: list[dict[str, Any]] = []
    qs: list[dict[str, Any]] = []
    for ln in blk.get("lines", []):
        if isinstance(ln, str):
            items.append({"text": ln})
            continue
        q = _to_int(ln.get("qnum"))
        label = ln.get("label", "")
        if q is None:
            items.append({"text": label})
            continue
        prefix, suffix = _split_gap(label)
        item: dict[str, Any] = {"q_num": q, "prefix": prefix}
        if suffix:
            item["suffix"] = suffix
        items.append(item)
        qs.append({"q_num": q, "prompt": label})
    template = {"heading": blk.get("title", ""), "groups": [{"items": items}]}
    return _wrap(q_type, tk, blk, qs, template=template)


def _block_sentence(blk: dict, q_type: str, tk: str) -> dict:
    sentences: list[dict[str, Any]] = []
    qs: list[dict[str, Any]] = []
    for ln in blk.get("lines", []):
        q = _to_int(ln.get("qnum"))
        if q is None:
            continue
        prefix, suffix = _split_gap(ln.get("text", ""))
        sentences.append({"q_num": q, "prefix": prefix, "suffix": suffix})
        qs.append({"q_num": q, "prompt": ln.get("text", "")})
    return _wrap(q_type, tk, blk, qs, template={"title": blk.get("title", ""), "sentences": sentences})


def _block_summary(blk: dict, q_type: str, tk: str) -> dict:
    # Drill: "(1) ___" tokens → renderer wants "{{Q1}}".
    paragraph = re.sub(r"\(\s*(\d+)\s*\)\s*_{2,}", lambda m: "{{Q%s}}" % m.group(1), blk.get("summary_text", ""))
    qs = [{"q_num": _to_int(q.get("qnum")), "prompt": q.get("sentence", "")}
          for q in blk.get("questions", []) if _to_int(q.get("qnum")) is not None]
    return _wrap(q_type, tk, blk, qs, template={"title": blk.get("title", ""), "paragraph": paragraph})


def _block_table(blk: dict, q_type: str, tk: str) -> dict:
    def cell(c: Any) -> Any:
        m = re.fullmatch(r"\{Q(\d+)\}", str(c).strip())
        return {"q_num": int(m.group(1))} if m else c
    rows = [[cell(c) for c in row] for row in blk.get("rows", [])]
    prompts = {_to_int(q.get("qnum")): q.get("question", "") for q in blk.get("questions", [])}
    qs = [{"q_num": q, "prompt": prompts.get(q, "")} for q in sorted(p for p in prompts if p is not None)]
    template = {"heading": blk.get("title", ""), "headers": blk.get("columns", []), "rows": rows}
    return _wrap(q_type, tk, blk, qs, template=template)


def _block_mcq(blk: dict, q_type: str, tk: str) -> dict:
    qs = []
    for q in blk.get("questions", []):
        qn = _to_int(q.get("qnum"))
        if qn is None:
            continue
        qs.append({"q_num": qn, "prompt": q.get("stem", ""), "options": q.get("options", [])})
    return _wrap(q_type, tk, blk, qs)


def _block_short(blk: dict, q_type: str, tk: str) -> dict:
    qs = [{"q_num": _to_int(q.get("qnum")), "prompt": q.get("stem", "")}
          for q in blk.get("questions", []) if _to_int(q.get("qnum")) is not None]
    return _wrap(q_type, tk, blk, qs)


def _block_matching(blk: dict, q_type: str, tk: str) -> dict:
    options = blk.get("options", [])
    qs = [{"q_num": _to_int(q.get("qnum")), "prompt": q.get("text", "")}
          for q in blk.get("questions", []) if _to_int(q.get("qnum")) is not None]
    meta = {"match_options": options, "letter_options": [o.get("letter") for o in options if o.get("letter")]}
    return _wrap(q_type, tk, blk, qs, metadata=meta)


def _block_mcq_multi(blk: dict, q_type: str, tk: str) -> dict:
    prompt = blk.get("prompt", "")
    qnums = [_to_int(x) for x in blk.get("qnums", [])]
    qs = [{"q_num": q, "prompt": prompt} for q in qnums if q is not None]
    meta = {"match_options": blk.get("options", []), "choose": blk.get("select") or len(qs)}
    return _wrap(q_type, tk, blk, qs, metadata=meta)


def _block_map(blk: dict, q_type: str, tk: str, answers: list[dict]) -> dict:
    qs = [{"q_num": _to_int(q.get("qnum")), "prompt": q.get("location", q.get("prompt", ""))}
          for q in blk.get("questions", []) if _to_int(q.get("qnum")) is not None]
    meta = {"letter_options": _map_letter_options(blk, answers)}
    return _wrap(q_type, tk, blk, qs, metadata=meta)


_MAP_RANGE_RE = re.compile(r"\b([A-Z])\s*[-–—]\s*([A-Z])\b")
_MAP_SVG_LABEL_RE = re.compile(r">\s*([A-Z])\s*<")


def _map_letter_options(blk: dict, answers: list[dict]) -> list[str]:
    """Mọi chữ đánh trên bản đồ, không chỉ các chữ là đáp án.

    Báo cáo săn lỗi #86: dựng nút chọn từ đáp án thì chữ gây nhiễu (vd. C
    trong "A-F", năm chữ là đáp án) không bao giờ hiện, nên câu hỏi tự lộ
    đáp án. Lấy dải chữ từ rubric ("Write the correct letter, A-F"), rồi
    nhãn chữ trong SVG; hợp thêm đáp án để không đáp án nào thiếu nút.
    """
    letters: set[str] = set()
    m = _MAP_RANGE_RE.search(blk.get("rubric") or "")
    if m and m.group(1) <= m.group(2):
        letters.update(chr(c) for c in range(ord(m.group(1)), ord(m.group(2)) + 1))
    if not letters:
        letters.update(_MAP_SVG_LABEL_RE.findall(blk.get("map_svg") or ""))
    if not letters:
        letters.update("ABCDEFGH")
    letters.update(str(a["answer"]).strip().upper() for a in answers
                   if a.get("answer") and len(str(a["answer"]).strip()) == 1)
    return sorted(letters)


def _wrap(q_type: str, tk: str, blk: dict, questions: list[dict],
          template: dict | None = None, metadata: dict | None = None) -> dict:
    qnums = [q["q_num"] for q in questions if q.get("q_num") is not None]
    q_range = (min(qnums), max(qnums)) if qnums else (0, 0)
    block: dict[str, Any] = {
        "q_type":        q_type,
        "template_kind": tk,
        "instruction":   blk.get("rubric", ""),
        "questions":     questions,
        "q_range":       q_range,
    }
    if template:
        block["template"] = template
    if metadata:
        block["metadata"] = metadata
    return block


_RENDER_BUILDERS = {
    "flowchart":    _block_flowchart,
    "form":         _block_form,
    "note":         _block_note,
    "sentence":     _block_sentence,
    "summary":      _block_summary,
    "table":        _block_table,
    "mcq":          _block_mcq,
    "short_answer": _block_short,
    "matching":     _block_matching,
    "mcq_multi":    _block_mcq_multi,
}


# ── transcript (display pane) ──────────────────────────────────────────────

def _build_transcript(section: dict) -> tuple[str, dict[int, int]]:
    """Join the section's audio_script into a display transcript
    (``**Name:** text`` paragraphs, TTS markers stripped) and compute a
    per-question paragraph anchor from the ``(Qn)`` markers."""
    tag_to_name: dict[str, str] = {}
    for sp in section.get("speakers", []):
        vp = sp.get("voice_profile")
        if vp and sp.get("name"):
            tag_to_name[vp] = sp["name"]
    paras: list[str] = []
    anchors: dict[int, int] = {}
    for turn in section.get("audio_script", []):
        raw = turn.get("text", "")
        for qn in re.findall(r"\(Q(\d+)\)", raw, re.IGNORECASE):
            anchors.setdefault(int(qn), len(paras))
        name = tag_to_name.get(turn.get("speaker_tag", ""), "")
        clean = _clean_transcript_text(raw)
        paras.append(f"**{name}:** {clean}" if name else clean)
    return "\n\n".join(paras), anchors


_INLINE_Q_TOKEN_RE = re.compile(r"\{\{?Q(\d+)\}?\}")
_SUMMARY_PAREN_Q_RE = re.compile(r"\(\s*(\d+)\s*\)")


def _validate_drill_keys(
    blocks_json: list[dict[str, Any]],
    internal_blocks: list[dict[str, Any]],
    flat_answers: list[dict[str, Any]],
    res: DrillParseResult,
) -> None:
    """Final key/slot gate for ``parse_drill`` (LISTENING-DRILL-KEY-GATE-1)."""
    # 1. Unparseable question numbers in source blocks (position only, no raw input echo).
    for b_idx, blk in enumerate(blocks_json, start=1):
        render = blk.get("render")
        b_label = blk.get("block_id") or f"block#{b_idx}"
        if render == "mcq_multi":
            for pos, raw_q in enumerate(blk.get("qnums") or [], start=1):
                if _to_int(raw_q) is None:
                    res.errors.append(f"Block {b_label}: qnums vị trí {pos} không đọc được số câu.")
        elif render == "sentence":
            for pos, ln in enumerate(blk.get("lines") or [], start=1):
                if isinstance(ln, dict) and _to_int(ln.get("qnum")) is None:
                    res.errors.append(f"Block {b_label}: dòng {pos} không đọc được số câu.")
        elif render in ("form", "note"):
            key = "fields" if render == "form" else "lines"
            for pos, ln in enumerate(blk.get(key) or [], start=1):
                if isinstance(ln, dict) and "qnum" in ln and ln.get("qnum") is not None:
                    if _to_int(ln.get("qnum")) is None:
                        res.errors.append(f"Block {b_label}: mục {pos} không đọc được số câu.")
        elif render == "flowchart":
            for pos, step in enumerate(blk.get("steps") or [], start=1):
                if isinstance(step, dict) and "qnum" in step and step.get("qnum") is not None:
                    if _to_int(step.get("qnum")) is None:
                        res.errors.append(f"Block {b_label}: bước {pos} không đọc được số câu.")
        elif render in ("mcq", "short_answer", "matching", "map", "table", "summary"):
            for pos, item in enumerate(blk.get("questions") or [], start=1):
                if isinstance(item, dict) and _to_int(item.get("qnum")) is None:
                    res.errors.append(f"Block {b_label}: câu hỏi vị trí {pos} không đọc được số câu.")

    # 2. Question and answer counts across the whole drill.
    q_counts: dict[int, int] = {}
    for ib in internal_blocks:
        for q in ib.get("questions") or []:
            qn = q.get("q_num")
            if isinstance(qn, int):
                q_counts[qn] = q_counts.get(qn, 0) + 1
    if not q_counts:
        res.errors.append("Bài luyện không có câu hỏi nào.")

    ans_counts: dict[int, int] = {}
    ans_by_q: dict[int, dict[str, Any]] = {}
    for a in flat_answers:
        qn = a.get("q_num")
        if not isinstance(qn, int):
            continue
        ans_counts[qn] = ans_counts.get(qn, 0) + 1
        ans_by_q.setdefault(qn, a)
        if not str(a.get("answer") or "").strip():
            res.errors.append(f"Q{qn}: đáp án đang rỗng.")

    for qn, count in sorted(q_counts.items()):
        if count > 1:
            res.errors.append(f"Q{qn}: trùng số câu ({count} lần).")
    for qn, count in sorted(ans_counts.items()):
        if count > 1:
            res.errors.append(f"Q{qn}: trùng số đáp án ({count} lần).")
    for qn in sorted(set(q_counts) - set(ans_counts)):
        res.errors.append(f"Q{qn}: thiếu đáp án.")
    for qn in sorted(set(ans_counts) - set(q_counts)):
        res.errors.append(f"Q{qn}: có đáp án nhưng không có câu hỏi.")

    # 3. Answer outside options (skip map: _map_letter_options unions answer letters).
    for ib in internal_blocks:
        if ib.get("q_type") == "mcq_letter_label":
            continue
        meta = ib.get("metadata") or {}
        for q in ib.get("questions") or []:
            qn = q.get("q_num")
            ans = ans_by_q.get(qn) if isinstance(qn, int) else None
            if not ans or not str(ans.get("answer") or "").strip():
                continue
            outside = answer_outside_options(
                ans.get("answer"),
                ans.get("alternatives"),
                options=q.get("options"),
                metadata=meta,
            )
            if outside:
                res.errors.append(f"Q{qn}: đáp án nằm ngoài danh sách lựa chọn.")

    # 3b. Group-level mcq_multi key readability check (matches grader _expected_letters).
    for ib in internal_blocks:
        if ib.get("template_kind") != "mcq_multi":
            continue
        ib_qnums = [q.get("q_num") for q in (ib.get("questions") or []) if isinstance(q.get("q_num"), int)]
        if not ib_qnums or any(qn not in ans_by_q for qn in ib_qnums):
            continue
        group_rows = [ans_by_q[qn] for qn in ib_qnums]
        multi_err = mcq_multi_key_issue(group_rows)
        if multi_err:
            res.errors.append(multi_err)

    # 4. Non-blocking slot warnings for table and summary templates.
    for ib in internal_blocks:
        tk = ib.get("template_kind")
        tpl = ib.get("template") or {}
        if tk == "table_completion":
            found: set[int] = set()
            for cell in [*(tpl.get("headers") or [])]:
                for m in _INLINE_Q_TOKEN_RE.finditer(str(cell)):
                    found.add(int(m.group(1)))
            for row in tpl.get("rows") or []:
                for cell in row:
                    if isinstance(cell, dict) and isinstance(cell.get("q_num"), int):
                        found.add(cell["q_num"])
                    else:
                        for m in _INLINE_Q_TOKEN_RE.finditer(str(cell)):
                            found.add(int(m.group(1)))
            for q in ib.get("questions") or []:
                qn = q.get("q_num")
                if isinstance(qn, int) and qn not in found:
                    res.warnings.append(
                        f"Q{qn}: không có ô trong bảng (giao diện sẽ dùng đường lùi)."
                    )
        elif tk == "summary_completion":
            para = str(tpl.get("paragraph") or "")
            found = {int(m.group(1)) for m in _INLINE_Q_TOKEN_RE.finditer(para)}
            found |= {int(m.group(1)) for m in _SUMMARY_PAREN_Q_RE.finditer(para)}
            for q in ib.get("questions") or []:
                qn = q.get("q_num")
                if isinstance(qn, int) and qn not in found:
                    res.warnings.append(
                        f"Q{qn}: không có chỗ trống trong đoạn tóm tắt (giao diện sẽ dùng đường lùi)."
                    )


# ── main entry ─────────────────────────────────────────────────────────────

def parse_drill(source_json: dict[str, Any], timings: dict[str, Any] | None = None,
                solution_text: str | None = None) -> DrillParseResult:
    """Parse one drill Source_JSON (+ optional timings and rich Solution.md) into persistable
    rows. Pure/deterministic. Collects errors (block/import invalid) and
    warnings (missing audio → publishable metadata but not student-ready)."""
    res = DrillParseResult()
    sj = source_json or {}
    test_ext = (sj.get("test_id") or sj.get("drill_id") or "").strip()
    if not test_ext:
        res.errors.append("Thiếu test_id / drill_id trong Source JSON.")
    sections = sj.get("sections") or []
    if len(sections) != 1:
        res.warnings.append(f"Drill có {len(sections)} section (kỳ vọng 1).")
    if not sections:
        res.errors.append("Drill không có section nào.")
        return res

    section = sections[0]
    section_num = int(section.get("section_number") or 1)
    res.section_num = section_num

    # Determine the drill's single skill from its (single) render.
    blocks_json = section.get("question_blocks") or []
    renders = {b.get("render") for b in blocks_json}
    if not blocks_json:
        res.errors.append("Section không có question_block nào.")
        return res
    skill_render = blocks_json[0].get("render")
    skill = _RENDER_TO_SKILL.get(skill_render or "", skill_render or "unknown")

    # Build internal blocks + the flat answer list, then reuse build_exercises.
    internal_blocks: list[dict[str, Any]] = []
    flat_answers: list[dict[str, Any]] = []
    map_svg_by_range: dict[tuple[int, int], str] = {}

    for blk in blocks_json:
        render = blk.get("render")
        marker = _RENDER_TO_MARKER.get(render or "")
        if not marker or marker not in lc._MARKER_TO_TYPE:
            res.errors.append(f"Không hỗ trợ render '{render}' (block {blk.get('block_id')}).")
            continue
        q_type, tk = lc._MARKER_TO_TYPE[marker]

        if render == "mcq_multi" and blk.get("select") is not None:
            sel = _to_int(blk.get("select"))
            qnums = blk.get("qnums") or []
            if sel != len(qnums):
                res.errors.append(
                    f"Block {blk.get('block_id') or render}: select={blk.get('select')} "
                    f"không khớp số câu ({len(qnums)}) trong qnums={qnums}."
                )

        # answers: mcq_multi keeps its per-qnum answers[] like the others.
        block_answers = []
        b_label = blk.get("block_id") or render
        for a_pos, raw_a in enumerate(blk.get("answers", []), start=1):
            entry = _answer_entry(raw_a)
            if not entry:
                res.errors.append(f"Block {b_label}: đáp án vị trí {a_pos} không đọc được số câu.")
                continue
            block_answers.append(entry)
            for src in [entry.get("answer") or "", *(raw_a.get("accept") or [])]:
                for warn in split_slash_parts(str(src), include_literal=False)[1]:
                    res.warnings.append(f"Q{entry['q_num']}: {warn}")
        flat_answers.extend(block_answers)

        if render == "map":
            ib = _block_map(blk, q_type, tk, block_answers)
        else:
            builder = _RENDER_BUILDERS.get(render)
            if builder is None:
                res.errors.append(f"Thiếu builder cho render '{render}'.")
                continue
            ib = builder(blk, q_type, tk)
        internal_blocks.append(ib)
        if render == "map" and blk.get("map_svg"):
            map_svg_by_range[ib["q_range"]] = blk["map_svg"]

    exercises = lc.build_exercises(internal_blocks, flat_answers, section_num)

    # The standalone Listening editors allow only one published gist, T/F or
    # MCQ block per content/type (migration 209). A skill drill is played as a
    # test, where separate blocks must remain separate for their instructions
    # and visuals (MAP drills have two different SVGs). Store repeated blocks
    # as test exercises; the player and grader use payload.template_kind and
    # payload.variant, so their question behavior and source UUIDs are kept.
    standalone_types = {"gist", "true_false", "mcq"}
    repeated_types = {
        kind for kind in standalone_types
        if sum(ex["exercise_type"] == kind for ex in exercises) > 1
    }
    for ex in exercises:
        if ex["exercise_type"] in repeated_types:
            ex["exercise_type"] = "mini_test"

    # Enrich payloads: audio_windows + solutions + transcript_anchors + map_svg.
    transcript, anchors = _build_transcript(section)
    q_windows = _question_windows(timings)
    solutions_by_q = {a["q_num"]: {"answer": a["answer"], "why_correct": a["notes"],
                                   "trap": ", ".join(a["trap_mechanisms"])}
                      for a in flat_answers}
    if solution_text is not None:
        rich = parse_solution_blocks(solution_text)
        expected = set(solutions_by_q)
        if set(rich) != expected:
            res.errors.append(
                f"Solution.md questions differ from Source JSON: "
                f"missing={sorted(expected - set(rich))}, extra={sorted(set(rich) - expected)}")
        for q, details in rich.items():
            if q not in solutions_by_q:
                continue
            source_answer = next(a for a in flat_answers if a["q_num"] == q)
            solution_answer = _solution_answer_key(str(details.get("answer") or ""), source_answer["answer"])
            accepted = [source_answer["answer"], *source_answer["alternatives"]]
            if not solution_answer or normalize_answer(solution_answer) not in {
                normalize_answer(str(answer)) for answer in accepted
            }:
                res.errors.append(f"Q{q}: Solution.md answer differs from Source JSON.")
            solution_window = details.get("audio_window")
            timing_window = q_windows.get(q)
            if solution_window and timing_window and any(
                abs(float(solution_window[k]) - float(timing_window[k])) > 0.1
                for k in ("start", "end")
            ):
                res.errors.append(f"Q{q}: Solution.md audio window differs from timings.json.")
            for field in ("translation_vi", "vocab_focus", "vocab", "paraphrase",
                          "paraphrase_map", "why_correct", "script", "trap",
                          "skills", "relisten"):
                if details.get(field):
                    solutions_by_q[q][field] = details[field]
    for ex in exercises:
        lo, hi = ex["q_range"]
        rng = range(lo, hi + 1)
        ex["payload"]["audio_windows"] = {str(q): q_windows[q] for q in rng if q in q_windows}
        ex["payload"]["solutions"] = {str(q): solutions_by_q[q] for q in rng if q in solutions_by_q}
        ex["payload"]["transcript_anchors"] = {str(q): anchors[q] for q in rng if q in anchors}
        svg = map_svg_by_range.get((lo, hi))
        if svg:
            ex["payload"]["map_svg"] = svg

    res.exercise_rows = exercises
    res.question_count = sum(len(ex["payload"].get("answers", [])) for ex in exercises)
    _validate_drill_keys(blocks_json, internal_blocks, flat_answers, res)

    # Audio presence (from timings/manifest passed by the router).
    res.has_audio = bool(timings and (timings.get("full_test") or timings.get("sections")))
    if timings:
        res.audio_duration_seconds = _timings_duration(timings)
    if not res.has_audio:
        res.warnings.append("Chưa có audio cho drill này — import metadata nhưng chưa mở cho học sinh (Sắp có).")

    accent = lc.infer_accent_tag([{"accent": a} for a in (sj.get("accent_profile") or [])])
    cefr = lc.infer_cefr_level(sj.get("target_band"))
    sec_id = f"S{section_num}"

    res.cue_points = [{"type": "section", "section_num": section_num, "timestamp_seconds": 0}]
    res.test_metadata = {
        "test_id":        test_ext,
        "title":          sj.get("title") or test_ext,
        "band_target":    sj.get("target_band"),
        "accent_profile": list(sj.get("accent_profile") or []),
        "themes":         dict(sj.get("topic_tags") or {}),
        # Mig 157 — test_type là cột thật (CHECK full|mini|drill).
        "test_type":      "drill",
        "metadata": {
            "source_format":   "listening-drill-v1",
            "section_offsets": {sec_id: 0},
            "drill_type":      skill,
            "level":           sj.get("level") or "",
            "task":            _task_from_id(test_ext),
            "cluster":         sj.get("cluster") or "",
        },
    }
    # Per-turn dictation segments (audio-clip windows) from timings turns.
    # A drill's audio IS the section file (starts at 0) → offset 0. Empty
    # when timings has no turns or they don't align → free scrub.
    content_metadata = {
        "source_format": "listening-drill-v1",
        "drill_type":    skill,
        "level":         sj.get("level") or "",
    }
    dictation_segments = build_turn_segments(
        transcript, _section_turns(timings, section_num), offset=0.0)
    if dictation_segments:
        content_metadata["dictation_segments"] = dictation_segments

    res.content_row = {
        "source_type":            "test_section",
        "section_num":            section_num,
        "audio_storage_path":     None,   # full_premixed: audio on the test row
        "audio_duration_seconds": 0,
        "audio_size_bytes":       0,
        "title":         f"{test_ext} — {sj.get('title') or 'Skill drill'}",
        "transcript":    transcript,
        "accent_tag":    accent,
        "cefr_level":    cefr,
        "ielts_section": section_num,
        "topic_tags":    [test_ext, skill, sj.get("level") or ""],
        "status":        "draft",
        "is_premium":    False,
        "metadata":      content_metadata,
    }
    return res


# ── timings helpers ────────────────────────────────────────────────────────

def _section_turns(timings: dict[str, Any] | None, section_num: int) -> list[dict]:
    """timings.json → the matching section's ``turns[]`` as [{start, end}]
    (section-relative). Matched by section id number (S2 → 2)."""
    if not timings:
        return []
    for sec in (timings.get("sections") or []):
        digits = "".join(c for c in str(sec.get("id") or "") if c.isdigit())
        if digits and int(digits) == section_num:
            return [{"start": t["start"], "end": t["end"]}
                    for t in (sec.get("turns") or [])
                    if t.get("start") is not None and t.get("end") is not None]
    return []


def _question_windows(timings: dict[str, Any] | None) -> dict[int, dict[str, Any]]:
    """Flatten timings.json question windows → {q_num: {start, end, section}}.
    A drill is single-section, so windows are section-relative == absolute
    (section offset 0), matching the mini-test rebase."""
    out: dict[int, dict[str, Any]] = {}
    if not timings:
        return out
    for sec in timings.get("sections", []):
        sid = sec.get("id")
        for q, w in (sec.get("questions") or {}).items():
            qn = _to_int(q)
            if qn is None or not isinstance(w, dict):
                continue
            if w.get("start") is None or w.get("end") is None:
                continue
            out[qn] = {"start": round(float(w["start"]), 2),
                       "end": round(float(w["end"]), 2), "section": sid}
    return out


def _timings_duration(timings: dict[str, Any]) -> float | None:
    ft = timings.get("full_test") or {}
    if ft.get("duration"):
        return round(float(ft["duration"]), 2)
    secs = timings.get("sections") or []
    if secs and secs[0].get("duration"):
        return round(float(secs[0]["duration"]), 2)
    return None


def _task_from_id(test_id: str) -> str:
    m = re.search(r"-T(\d+)\b", test_id or "", re.IGNORECASE)
    return f"T{m.group(1)}" if m else ""
