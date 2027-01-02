"""Reading paper quality checker — rules R1–R8 (1412 · D-1876).

Pure, read-only, zero DB / network / AI. Advisory only: never mutates the
parsed paper, never blocks imports, and never replaces the parser or grader.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from collections.abc import Iterable
from typing import Any

from services import content_duplicate_check
from services.content_import_service import (
    _READING_CANONICAL_BINARY_ANSWERS,
    _READING_QUESTION_TYPES_REQUIRE_OPTIONS,
    _SUMMARY_GAP_RE,
    _is_valid_reading_option_list,
)
from services.listening_test_grader import check_answer, normalize_answer
from services.paper_check.limits import count_words, exceeds_word_limit, parse_word_limit
from services.paper_check.models import CheckReport, Finding, UncheckedItem
from services.paper_check.variants import (
    expand_key_variants,
    generate_reading_equivalents,
    norm_contains_word_boundary,
)
from services.reading_explanation_lint import find_internal_markup, lint_solution_fields
from services.reading_test_grader import collect_answer_key

DEFAULT_POLICY_LABEL = "kỳ thi thử (mặc định: Đọc không bật luật mở rộng số/dạng viết)"

COMPLETION_TYPES = frozenset({
    "summary_completion",
    "sentence_completion",
    "short_answer",
    "note_completion",
    "notes_completion",
    "table_completion",
    "form_completion",
    "gap_fill",
    "diagram_completion",
    "diagram_label_completion",
    "flow_chart",
    "flow_chart_completion",
})
TABLE_NOTE_TYPES = frozenset({
    "table_completion",
    "note_completion",
    "notes_completion",
    "form_completion",
    "flow_chart",
    "flow_chart_completion",
})
TFNG_VALUES = frozenset({"TRUE", "FALSE", "NOT GIVEN"})
YNNG_VALUES = frozenset({"YES", "NO", "NOT GIVEN"})

# R4: "là", "is" or ":" must follow the answer phrase directly. "Chốt:" is how the
# house solution template closes every explanation.
_R4_CONCLUSION_RE = re.compile(
    r"\b(?:đáp\s+án(?:\s+đúng)?|(?:correct\s+)?answer|chốt)\s*(?P<sep>là\s*:?|is\s*:?|:)\s*[\"“'‘]?",
    re.IGNORECASE,
)
# Case matters here: "is no longer", "is a boat" and "là carbon" are not labels.
_R4_LABEL_RE = re.compile(
    r"(?:NOT GIVEN|Not Given|Not given|TRUE|True|FALSE|False|YES|Yes|NO|No"
    r"|[A-Z](?:\s*(?:,|/|&|và|and)\s*[A-Z]\b)*"
    r"|[ivx]{1,5}|[IVX]{1,5})(?!\w)"
)
_R4_LABEL_KEY_RE = re.compile(r"NOT GIVEN|TRUE|FALSE|YES|NO|[A-Z]|[ivx]{1,5}", re.IGNORECASE)
# Words that make "the answer is ..." a remark about the answer, not the answer itself.
_R4_REMARK_WORDS = frozenset(
    "in on at from by for of to not no because based found given stated clear clearly obvious correct right wrong "
    "incorrect different here there above below this that what which it rõ đúng sai không ở trong nằm theo do vì "
    "được có khác câu đoạn dòng".split()
)
# A dot or comma inside "3.5" or "1,000" does not end the claim.
_R4_CLAIM_END_RE = re.compile(r"[.,;:!?](?=\s|$)|[\n\"“”’]")
_R4_NEGATION_BEFORE_RE = re.compile(
    r"(?:không\s+phải|chưa\s+phải|không\s+là|isn['’]t|is\s+not|aren['’]t|are\s+not|was\s+not|wasn['’]t|not\s+the|wrong|incorrect)\s*$",
    re.IGNORECASE,
)
_R5_QUOTED_RE = re.compile(r"[\"“]([^\"”]{12,})[\"”]")
_R6_PARA_REF_RE = re.compile(r"\b(?:Paragraph|Section|Đoạn)\s+([A-Z])\b")
# "**A**  Text" is what the prose importer writes; "**A.** Text" and "A. Text" are authored.
_R6_PARA_LABEL_RE = re.compile(
    r"^[ \t]*(?:#{1,4}[ \t]*)?(?:\*\*([A-Z])[.):]?\*\*[.):]?|([A-Z])[.):])(?=\s|$)", re.MULTILINE)
_ROMAN_LABEL_RE = re.compile(r"^[ivx]{1,4}$", re.IGNORECASE)
_CHOICE_LETTER_RE = re.compile(r"^[A-Z]$")
_BLANK_RE = re.compile(r"_{2,}|\(\s*\d+\s*\)\s*_{1,}|\[blank\]|\{\s*\d+\s*\}", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")
_ELLIPSIS_SPLIT_RE = re.compile(r"\.{3,}|…")
_MULTI_SELECT_TYPES = frozenset({"mcq_multi", "choose_two", "multi_select"})


def _walk_strings(node: Any, path: str = "") -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    if isinstance(node, str):
        if node.strip():
            out.append((path, node))
    elif isinstance(node, dict):
        for k, v in node.items():
            sub = f"{path}.{k}" if path else str(k)
            out.extend(_walk_strings(v, sub))
    elif isinstance(node, list):
        for idx, v in enumerate(node):
            out.extend(_walk_strings(v, f"{path}[{idx}]"))
    return out


def _flatten_template_text(template: Any) -> str:
    if not template:
        return ""
    if isinstance(template, str):
        return template
    # An image address is not text the learner reads.
    return " ".join(text for path, text in _walk_strings(template) if not path.endswith("_url"))


def _instruction_text(q: dict[str, Any]) -> str:
    """The importers store ``instruction``; ``instructions`` is kept for other callers."""
    return str(q.get("instruction") or q.get("instructions") or "")


def _answer_keys(q: dict[str, Any]) -> list[str]:
    """``mcq_multi`` stores its key as a list of labels, every other type as one string."""
    raw = q.get("answer")
    return [str(x).strip() for x in (raw if isinstance(raw, list) else [raw]) if str(x or "").strip()]


def conclusion_claims(
    text: str,
    *,
    label_key: bool,
    known_text: str = "",
    option_texts: Iterable[str] = (),
) -> list[tuple[str, bool]]:
    """Answers that ``text`` states as its conclusion, as ``(claim, is_label)``.

    For a label key (letter, numeral, TRUE...) only labels and whole option texts are
    meaningful, so prose claims are returned for the caller to compare with the options.
    Complete option text matches are checked before interpreting a leading capital letter
    as a label (e.g. option B = "A new system").
    For a written key, words after "is"/"là" count when ``known_text`` holds them word for
    word, or when they are one or two words that close the sentence and are no remark
    ("the answer is clear"). After ":" a short claim always counts.
    """
    clean = re.sub(r"[*`]+", "", text)
    option_norms = {norm for opt in option_texts if (norm := normalize_answer(opt))} if label_key else set()
    claims: list[tuple[str, bool]] = []
    for match in _R4_CONCLUSION_RE.finditer(clean):
        if _R4_NEGATION_BEFORE_RE.search(clean[max(0, match.start() - 24):match.start()]):
            continue
        rest = clean[match.end():]
        end = _R4_CLAIM_END_RE.search(rest)
        claim = _SPACE_RE.sub(" ", rest[:end.start()] if end else rest).strip(" \t'‘")
        if option_norms and claim and normalize_answer(claim) in option_norms:
            claims.append((claim, False))
            continue
        label = _R4_LABEL_RE.match(rest) if label_key else None
        if label:
            claims.append((_SPACE_RE.sub(" ", label.group(0)), True))
            continue
        if not claim:
            continue
        if not label_key:
            words = claim.lower().split()
            if len(words) > 6:
                continue
            closes = (len(words) <= 2 and (end is None or end.group(0) in ".!\n")
                      and not _R4_REMARK_WORDS.intersection(words))
            if not (":" in match.group("sep") or closes or norm_contains_word_boundary(known_text, claim)):
                continue
        claims.append((claim, False))
    return claims


def contradicts_key(claim: str, is_label: bool, keys: list[str], options: dict[str, str]) -> bool:
    """True when a claim from ``conclusion_claims`` disagrees with a label key."""
    wanted = {k.upper() for k in keys}
    if is_label:
        parts = re.split(r"\s*(?:,|/|&|\bvà\b|\band\b)\s*", claim)
        return any(part.upper() not in wanted for part in parts if part)
    norm = normalize_answer(claim)
    named = {label for label, text in options.items() if normalize_answer(text) == norm}
    return bool(named) and not named & wanted


def is_label_key(kind: str, keys: list[str], options: dict[str, str]) -> bool:
    if options:
        return True
    return kind not in COMPLETION_TYPES and all(_R4_LABEL_KEY_RE.fullmatch(k) for k in keys)


def _question_text(q: dict[str, Any]) -> str:
    prompt = str(q.get("prompt") or "").strip()
    tmpl = _flatten_template_text(q.get("template")).strip()
    if prompt and tmpl:
        return f"{prompt} {tmpl}"
    return prompt or tmpl


def _effective_options_for_passage(qs: list[dict[str, Any]]) -> list[Any]:
    """Mirror ``validate_reading_questions`` shared word-bank summary propagation."""
    effective: list[Any] = [q.get("options") for q in qs]
    active_summary: tuple[str, list[dict[str, Any]], set[int], str, str] | None = None

    for idx, q in enumerate(qs):
        qtype = str(q.get("question_type") or "")
        qn = q.get("q_num")
        opts = q.get("options")
        tmpl = q.get("template")
        summary_text = tmpl.get("summary_text") if isinstance(tmpl, dict) else None
        has_summary_text = isinstance(summary_text, str) and bool(summary_text.strip())
        q_instr = str(q.get("instruction") or "").strip()
        q_limit = str(q.get("word_limit") or "").strip().upper()

        if qtype in _READING_QUESTION_TYPES_REQUIRE_OPTIONS or qtype in _READING_CANONICAL_BINARY_ANSWERS:
            active_summary = None
            continue

        in_active_summary = (
            not has_summary_text
            and active_summary is not None
            and qtype == active_summary[0]
            and isinstance(qn, int)
            and not isinstance(qn, bool)
            and qn in active_summary[2]
            and (not q_instr or q_instr == active_summary[3])
            and (not q_limit or q_limit == active_summary[4])
        )
        if in_active_summary:
            assert active_summary is not None
            effective[idx] = active_summary[1]
        elif _is_valid_reading_option_list(opts):
            if has_summary_text:
                gap_qnums = {int(m.group(1)) for m in _SUMMARY_GAP_RE.finditer(summary_text)}
                active_summary = (
                    (qtype, opts, gap_qnums, q_instr, q_limit)
                    if gap_qnums
                    else None
                )
            else:
                active_summary = None
        else:
            active_summary = None

    return effective


def _resolve_passage_groups(
    qs: list[dict[str, Any]],
    passage_id: Any,
) -> tuple[list[str], dict[str, set[str]]]:
    """Return ``(group_key_per_idx, group_keys_map)`` for one passage.

    Priority:
      1. Explicit ``q["group"]`` -> ``f"group:{q['group']}"``.
      2. Consecutive ``mcq_single`` Choose TWO / THREE runs matched by
         ``reading_test_grader.collect_answer_key`` (same instruction/prompt,
         same options, same passage, consecutive ``q_num``, exact count 2/3).
      3. Legacy scalar-answer ``mcq_multi`` / ``choose_two`` / ``multi_select``
         runs without explicit ``group``: consecutive ``q_num`` sharing
         ``(question_type, instruction, prompt, options)``, keyed per run by
         ``f"pair:{qtype}:{first_q_num}"`` so two pairs in one passage never merge.
    """
    q_group_keys = [""] * len(qs)
    group_keys_map: dict[str, set[str]] = defaultdict(set)

    grader_rows: list[dict[str, Any]] = []
    idx_by_qnum: dict[int, int] = {}

    for idx, q in enumerate(qs):
        explicit_group = q.get("group")
        if explicit_group:
            gkey = f"group:{explicit_group}"
            q_group_keys[idx] = gkey
            if not isinstance(q.get("answer"), list):
                group_keys_map[gkey].update(k.upper() for k in _answer_keys(q))
            continue

        q_num = q.get("q_num")
        qtype = str(q.get("question_type") or "").lower()
        if isinstance(q_num, int) and not isinstance(q_num, bool) and qtype == "mcq_single":
            instr = _instruction_text(q).strip()
            prompt = str(q.get("prompt") or "").strip()
            combined_prompt = f"{instr}\n{prompt}".strip() if instr else prompt
            opts = q.get("options")
            if isinstance(opts, dict):
                opts = [{"label": k, "text": v} for k, v in opts.items()]
            grader_rows.append({
                "q_num": q_num,
                "question_type": "mcq_single",
                "prompt": combined_prompt,
                "passage_id": passage_id,
                "payload": {"options": opts or []},
                "answer": {
                    "answer": q.get("answer"),
                    "alternatives": list(q.get("alternatives") or []),
                },
            })
            idx_by_qnum[q_num] = -1 if q_num in idx_by_qnum else idx

    if grader_rows:
        for item in collect_answer_key(grader_rows):
            gkey = item.get("group_key")
            q_num = item.get("q_num")
            if not gkey or not isinstance(q_num, int):
                continue
            idx = idx_by_qnum.get(q_num, -1)
            if idx < 0:
                continue
            q_group_keys[idx] = gkey
            if not isinstance(qs[idx].get("answer"), list):
                group_keys_map[gkey].update(k.upper() for k in _answer_keys(qs[idx]))

    scalar_multi = [
        (idx, q)
        for idx, q in enumerate(qs)
        if not q_group_keys[idx]
        and str(q.get("question_type") or "").lower() in _MULTI_SELECT_TYPES
        and not isinstance(q.get("answer"), list)
        and isinstance(q.get("q_num"), int)
        and not isinstance(q.get("q_num"), bool)
    ]
    scalar_multi.sort(key=lambda pair: pair[1]["q_num"])
    pos = 0
    while pos < len(scalar_multi):
        start_idx, first = scalar_multi[pos]
        first_qtype = str(first.get("question_type") or "").lower()
        first_sig = (
            first_qtype,
            _instruction_text(first).strip(),
            str(first.get("prompt") or "").strip(),
            tuple(sorted(_option_map(first).items())),
        )
        run = [(start_idx, first)]
        end = pos + 1
        while end < len(scalar_multi):
            cur_idx, cur = scalar_multi[end]
            prev = run[-1][1]
            cur_sig = (
                str(cur.get("question_type") or "").lower(),
                _instruction_text(cur).strip(),
                str(cur.get("prompt") or "").strip(),
                tuple(sorted(_option_map(cur).items())),
            )
            if cur_sig != first_sig or cur["q_num"] != prev["q_num"] + 1:
                break
            run.append((cur_idx, cur))
            end += 1
        if len(run) >= 2:
            gkey = f"pair:{first_qtype}:{first['q_num']}"
            for r_idx, r_q in run:
                q_group_keys[r_idx] = gkey
                group_keys_map[gkey].update(k.upper() for k in _answer_keys(r_q))
        pos = end

    return q_group_keys, group_keys_map


def _option_map(q: dict[str, Any]) -> dict[str, str]:
    opts = q.get("options")
    mapping: dict[str, str] = {}
    if isinstance(opts, list):
        for item in opts:
            if isinstance(item, dict):
                key = str(item.get("label") or item.get("key") or item.get("letter") or "").strip()
                text = str(item.get("text") or item.get("value") or item.get("content") or "").strip()
                if key and text:
                    mapping[key.upper()] = text
            elif isinstance(item, str):
                m = re.match(r"^\s*([A-Z]|[ivxIVX]{1,4})[.)\s:-]+(.+)$", item)
                if m:
                    mapping[m.group(1).upper()] = m.group(2).strip()
    elif isinstance(opts, dict):
        for k, v in opts.items():
            if k and v:
                mapping[str(k).strip().upper()] = str(v).strip()
    return mapping


def _extract_passage_labels(passage: dict[str, Any], passage_text: str) -> set[str]:
    labels: set[str] = set()
    tmpl = passage.get("template")
    if isinstance(tmpl, dict):
        pl = tmpl.get("paragraph_labels")
        if isinstance(pl, list):
            for x in pl:
                val = str(x).strip().upper()
                if len(val) == 1 and val.isalpha():
                    labels.add(val)
    for m in _R6_PARA_LABEL_RE.finditer(passage_text or ""):
        labels.add(m.group(1) or m.group(2))
    for q in passage.get("questions") or []:
        if isinstance(q, dict) and isinstance(q.get("paragraph_labels"), list):
            labels.update(str(x).strip() for x in q["paragraph_labels"] if re.fullmatch(r"\s*[A-Z]\s*", str(x)))
    return labels


def _grader_accepts(q: dict[str, Any], candidate: str) -> bool:
    """Use the canonical grader (respecting ``response_policy`` if present)."""
    ak = {
        "answer": str(q.get("answer") or ""),
        "alternatives": list(q.get("alternatives") or []),
        "response_policy": q.get("response_policy"),
        "template_kind": q.get("template_kind"),
        "keep_change_action": q.get("keep_change_action"),
        "printed_value": q.get("printed_value"),
        "word_limit": q.get("word_limit"),
    }
    ok, _ = check_answer(ak, candidate)
    return ok


def _check_r1(
    q: dict[str, Any],
    q_num: int | None,
    loc: str,
    max_words: int | None,
    allows_number: bool,
    findings: list[Finding],
    unchecked: list[UncheckedItem],
) -> None:
    qtype = str(q.get("question_type") or "").lower()
    if qtype not in COMPLETION_TYPES or q.get("options"):
        return
    if max_words is None:
        unchecked.append(UncheckedItem(
            rule="R1",
            skill="reading",
            q_num=q_num,
            reason="Thiếu word_limit nên không kiểm được giới hạn số từ.",
            location=loc,
        ))
        return
    variants = expand_key_variants(str(q.get("answer") or ""), list(q.get("alternatives") or []))
    for variant in variants:
        if exceeds_word_limit(variant, max_words, allows_number=allows_number):
            rule_txt = f"{max_words} từ" + (" và/hoặc 1 số" if allows_number else "")
            findings.append(Finding(
                rule="R1",
                severity="phải sửa",
                skill="reading",
                q_num=q_num,
                message=(
                    f"Đáp án/cách viết “{variant}” vượt giới hạn {rule_txt}; "
                    f"rút gọn đáp án hoặc sửa lại hướng dẫn giới hạn số từ."
                ),
                location=f"{loc}.answer",
                detail={"variant": variant, "max_words": max_words, "allows_number": allows_number},
            ))
            break


def _check_r2(
    q: dict[str, Any],
    q_num: int | None,
    loc: str,
    passage_text: str,
    findings: list[Finding],
    unchecked: list[UncheckedItem],
) -> None:
    qtype = str(q.get("question_type") or "").lower()
    if qtype not in COMPLETION_TYPES or q.get("options"):
        return
    if not passage_text.strip():
        unchecked.append(UncheckedItem(
            rule="R2",
            skill="reading",
            q_num=q_num,
            reason="Bài đọc rỗng nên không đối chiếu được chữ trong bài.",
            location=loc,
        ))
        return
    variants = expand_key_variants(str(q.get("answer") or ""), list(q.get("alternatives") or []))
    if not variants:
        return
    if not any(norm_contains_word_boundary(passage_text, v) for v in variants):
        findings.append(Finding(
            rule="R2",
            severity="nên sửa",
            skill="reading",
            q_num=q_num,
            message=(
                f"Không cách viết nào của khoá “{q.get('answer')}” xuất hiện nguyên văn trong bài đọc; "
                f"kiểm tra lại chính tả hoặc bổ sung cách viết đúng trong bài."
            ),
            location=f"{loc}.answer",
            detail={"variants": variants},
        ))


def _check_r3(
    q: dict[str, Any],
    q_num: int | None,
    loc: str,
    passage_text: str,
    max_words: int | None,
    allows_number: bool,
    findings: list[Finding],
) -> None:
    if q.get("options"):
        return
    qtype = str(q.get("question_type") or "").lower()
    if qtype not in COMPLETION_TYPES:
        return
    expected = str(q.get("answer") or "").strip()
    if not expected:
        return
    missing: list[str] = []
    for base in expand_key_variants(expected, list(q.get("alternatives") or [])):
        for cand in generate_reading_equivalents(
            base,
            passage_text=passage_text,
            max_words=max_words,
            allows_number=allows_number,
        ):
            if not _grader_accepts(q, cand) and cand not in missing:
                missing.append(cand)
    if missing:
        shown = ", ".join(f"“{m}”" for m in missing[:4])
        findings.append(Finding(
            rule="R3",
            severity="nên sửa",
            skill="reading",
            q_num=q_num,
            message=f"Khoá “{expected}” chưa nhận cách viết tương đương {shown}; nên thêm vào alternatives.",
            location=f"{loc}.alternatives",
            detail={"suggested": missing},
        ))


def _check_r4(
    q: dict[str, Any],
    q_num: int | None,
    loc: str,
    group_keys: set[str],
    passage_text: str,
    findings: list[Finding],
) -> None:
    keys = _answer_keys(q)
    if not keys:
        return
    # A Choose TWO / THREE group split over multiple rows is compared with the whole group's keys.
    if group_keys and len(group_keys) >= 2:
        keys = sorted(group_keys)
    expected = ", ".join(keys)
    opts = _option_map(q)
    label_key = is_label_key(str(q.get("question_type") or "").lower(), keys, opts)
    variants = [] if label_key else expand_key_variants(expected, list(q.get("alternatives") or []))
    sources = _walk_strings(q.get("solution"), "solution") + _walk_strings(q.get("explanation"), "explanation")
    for sub_path, text in sources:
        for claimed, is_label in conclusion_claims(
            text,
            label_key=label_key,
            known_text=passage_text,
            option_texts=opts.values(),
        ):
            if label_key:
                if not contradicts_key(claimed, is_label, keys, opts):
                    continue
            elif _grader_accepts(q, claimed) or any(norm_contains_word_boundary(claimed, v) for v in variants):
                continue
            findings.append(Finding(
                rule="R4",
                severity="nên sửa",
                skill="reading",
                q_num=q_num,
                message=(
                    f"Lời giải chốt “{claimed}” nhưng khoá là “{expected}”; "
                    f"rà lại câu chốt trong lời giải hoặc đáp án chuẩn."
                ),
                location=f"{loc}.{sub_path}",
                detail={"claimed": claimed, "expected": expected},
            ))
            return


def _check_r5(
    q: dict[str, Any],
    q_num: int | None,
    loc: str,
    passage_text: str,
    findings: list[Finding],
    unchecked: list[UncheckedItem],
) -> None:
    solution = q.get("solution")
    explicit_quotes: list[tuple[str, str]] = []
    if isinstance(solution, dict):
        for field in ("source_excerpt", "evidence", "quote", "passage_quote", "evidence_quote"):
            val = solution.get(field)
            if isinstance(val, str) and val.strip():
                explicit_quotes.append((f"solution.{field}", val.strip()))
    # Also scan quoted excerpts (>= 4 words) inside solution / explanation.
    if not explicit_quotes:
        for sub_path, text in (
            _walk_strings(solution, "solution") + _walk_strings(q.get("explanation"), "explanation")
        ):
            for m in _R5_QUOTED_RE.finditer(text):
                chunk = m.group(1).strip()
                if count_words(chunk) >= 4:
                    explicit_quotes.append((sub_path, chunk))
    if not explicit_quotes:
        return
    if not passage_text.strip():
        unchecked.append(UncheckedItem(
            rule="R5",
            skill="reading",
            q_num=q_num,
            reason="Bài đọc rỗng nên không đối chiếu được đoạn trích trong lời giải.",
            location=loc,
        ))
        return
    for sub_path, quote in explicit_quotes:
        pieces = [p.strip() for p in _ELLIPSIS_SPLIT_RE.split(quote) if count_words(p.strip()) >= 3]
        if not pieces:
            pieces = [quote]
        missing = [p for p in pieces if not norm_contains_word_boundary(passage_text, p)]
        if missing:
            snippet = missing[0][:80]
            findings.append(Finding(
                rule="R5",
                severity="nên sửa",
                skill="reading",
                q_num=q_num,
                message=(
                    f"Đoạn trích “{snippet}” trong lời giải không có nguyên văn trong bài đọc; "
                    f"sửa lại trích dẫn đúng chữ trong bài."
                ),
                location=f"{loc}.{sub_path}",
                detail={"missing_quote": snippet},
            ))
            return


def _check_r6_question(
    q: dict[str, Any],
    q_num: int | None,
    loc: str,
    passage_labels: set[str],
    findings: list[Finding],
    unchecked: list[UncheckedItem],
) -> None:
    qtype = str(q.get("question_type") or "").lower()
    expected = str(q.get("answer") or "").strip()
    qtext = _question_text(q)
    # 6a. Answer leaked in the question's own prompt/template.
    if (
        not q.get("options")
        and qtype in COMPLETION_TYPES
        and len(expected) > 1
        and not _CHOICE_LETTER_RE.match(expected)
        and not _ROMAN_LABEL_RE.match(expected)
    ):
        scrubbed = _BLANK_RE.sub(" ", qtext)
        if norm_contains_word_boundary(scrubbed, expected):
            findings.append(Finding(
                rule="R6",
                severity="nên sửa",
                skill="reading",
                q_num=q_num,
                message=(
                    f"Đáp án “{expected}” lộ nguyên văn ngay trong câu hỏi/khuôn điền; "
                    f"diễn đạt lại câu hỏi hoặc thay chỗ trống."
                ),
                location=loc,
                detail={"kind": "answer_leak", "answer": expected},
            ))

    # 6c. Referenced Paragraph X / Section X / Đoạn X missing from passage.
    ref_sources = [("question", qtext)] + _walk_strings(q.get("solution"), "solution")
    if not passage_labels and any(_R6_PARA_REF_RE.search(text) for _src, text in ref_sources):
        unchecked.append(UncheckedItem(
            rule="R6",
            skill="reading",
            q_num=q_num,
            reason="Câu hỏi hoặc lời giải dẫn tới một đoạn có nhãn nhưng không đọc được nhãn đoạn nào trong bài.",
            location=loc,
        ))
    if passage_labels:
        reported: set[str] = set()
        for src_name, text in ref_sources:
            for m in _R6_PARA_REF_RE.finditer(text):
                label = m.group(1).upper()
                if label not in passage_labels and label not in reported:
                    reported.add(label)
                    findings.append(Finding(
                        rule="R6",
                        severity="nên sửa",
                        skill="reading",
                        q_num=q_num,
                        message=(
                            f"Nhắc tới đoạn {label} nhưng bài đọc chỉ có các đoạn "
                            f"{', '.join(sorted(passage_labels))}; sửa lại nhãn đoạn."
                        ),
                        location=f"{loc}.{src_name}",
                        detail={"kind": "missing_paragraph", "label": label},
                    ))


def _check_r7_and_stats(
    passages: list[dict[str, Any]],
    findings: list[Finding],
) -> list[dict[str, Any]]:
    missing_kinds: list[dict[str, Any]] = []
    for p_idx, passage in enumerate(passages, 1):
        qs = [q for q in (passage.get("questions") or []) if isinstance(q, dict)]
        by_type: dict[str, list[dict[str, Any]]] = defaultdict(list)
        for q in qs:
            qt = str(q.get("question_type") or "").lower()
            if qt in ("true_false_not_given", "yes_no_not_given"):
                by_type[qt].append(q)
        for qt, grp in by_type.items():
            answers = [str(q.get("answer") or "").strip().upper() for q in grp if str(q.get("answer") or "").strip()]
            unique = set(answers)
            expected_set = TFNG_VALUES if qt == "true_false_not_given" else YNNG_VALUES
            absent = sorted(expected_set - unique)
            if absent:
                missing_kinds.append({
                    "passage": p_idx,
                    "question_type": qt,
                    "missing": absent,
                })
            if len(grp) >= 4 and len(unique) == 1:
                only = next(iter(unique))
                findings.append(Finding(
                    rule="R7",
                    severity="tuỳ anh",
                    skill="reading",
                    q_num=grp[0].get("q_num"),
                    message=(
                        f"Nhóm {qt} ({len(grp)} câu ở đoạn {p_idx}) cùng có đáp án “{only}”; "
                        f"anh cân nhắc có nên cân lại phân bố đáp án."
                    ),
                    location=f"passage {p_idx} ({qt})",
                    detail={"question_type": qt, "count": len(grp), "only_answer": only},
                ))
    return missing_kinds


def check_reading_test(
    parsed: Any,
    *,
    existing_tests: list[dict[str, Any]] | None = None,
    policy_label: str | None = None,
) -> CheckReport:
    """Inspect a ``ParsedReadingTest`` (from any of the 3 Reading parsers)."""
    passages = [p for p in (getattr(parsed, "passages", None) or []) if isinstance(p, dict)]
    report = CheckReport(
        skill="reading",
        test_id=getattr(parsed, "test_id", None),
        policy_label=policy_label or DEFAULT_POLICY_LABEL,
    )

    findings = report.findings
    unchecked = report.unchecked

    words_per_passage: list[dict[str, Any]] = []
    seen_texts: dict[str, list[int | None]] = defaultdict(list)
    total_questions = 0

    for p_idx, passage in enumerate(passages, 1):
        passage_text = str(passage.get("body_markdown") or passage.get("body") or passage.get("text") or "")
        passage_words = passage.get("word_count") or count_words(passage_text)
        words_per_passage.append({
            "passage": passage.get("passage_order") or p_idx,
            "words": int(passage_words),
        })
        passage_labels = _extract_passage_labels(passage, passage_text)
        qs = [q for q in (passage.get("questions") or []) if isinstance(q, dict)]
        total_questions += len(qs)

        effective_opts_list = _effective_options_for_passage(qs)
        q_group_keys, group_keys_map = _resolve_passage_groups(qs, p_idx)

        for idx, q in enumerate(qs):
            effective_opts = effective_opts_list[idx]
            eff_q = q if effective_opts is q.get("options") else {**q, "options": effective_opts}
            q_num = eff_q.get("q_num")
            loc = f"passage {p_idx} / q {q_num}"
            max_words, allows_number = parse_word_limit(
                eff_q.get("word_limit"),
                _instruction_text(eff_q),
                passage.get("instructions"),
            )

            _check_r1(eff_q, q_num, loc, max_words, allows_number, findings, unchecked)
            _check_r2(eff_q, q_num, loc, passage_text, findings, unchecked)
            _check_r3(eff_q, q_num, loc, passage_text, max_words, allows_number, findings)

            gkey = q_group_keys[idx]
            _check_r4(eff_q, q_num, loc, group_keys_map.get(gkey, set()) if gkey else set(), passage_text, findings)
            _check_r5(eff_q, q_num, loc, passage_text, findings, unchecked)
            _check_r6_question(eff_q, q_num, loc, passage_labels, findings, unchecked)

            # Reuse reading_explanation_lint for internal authoring tags.
            sol_issues = lint_solution_fields(eff_q.get("solution")) if isinstance(eff_q.get("solution"), dict) else []
            exp_hits = find_internal_markup(eff_q.get("explanation"))
            if sol_issues or exp_hits:
                tags = sorted({tag for _fp, hits in sol_issues for tag in hits} | set(exp_hits))
                findings.append(Finding(
                    rule="LINT",
                    severity="nên sửa",
                    skill="reading",
                    q_num=q_num,
                    message=(
                        f"Lời giải còn nhãn nội bộ/dấu nháy kép {', '.join(tags)}; "
                        f"xoá trước khi đăng đề."
                    ),
                    location=f"{loc}.solution",
                    detail={"tags": tags},
                ))

            # Track normalized question text for R6 duplicate detection
            # (skip grouped Choose TWO/THREE runs and table/note/form/flow completion rows).
            qtype = str(eff_q.get("question_type") or "").lower()
            if not gkey and qtype not in TABLE_NOTE_TYPES:
                norm_q = normalize_answer(_BLANK_RE.sub(" ", _question_text(eff_q)))
                if len(norm_q) >= 8:
                    seen_texts[norm_q].append(q_num)

    # 6b. Duplicate questions (verbatim after normalize).
    for norm_q, qnums in seen_texts.items():
        if len(qnums) > 1:
            findings.append(Finding(
                rule="R6",
                severity="nên sửa",
                skill="reading",
                q_num=qnums[0],
                message=(
                    f"Các câu {', '.join(str(n) for n in qnums)} trùng nguyên văn câu hỏi/khuôn điền; "
                    f"kiểm tra lại có bị chép đúp không."
                ),
                location=f"questions {qnums}",
                detail={"kind": "duplicate_question", "q_nums": qnums, "text": norm_q[:80]},
            ))

    # Reuse content_duplicate_check when caller supplies existing_tests.
    if existing_tests is None:
        unchecked.append(UncheckedItem(
            rule="DUP",
            skill="reading",
            q_num=None,
            reason="Chưa truyền danh sách đề có sẵn nên chưa kiểm tra đề trùng.",
            location="test",
        ))
    else:
        code_hits = content_duplicate_check.find_code_matches(
            getattr(parsed, "test_id", None) or "", existing_tests, code_key="test_id",
        )
        title_hits = content_duplicate_check.find_title_matches(
            getattr(parsed, "title", None) or "", existing_tests, code_key="test_id",
        )
        for hit in code_hits + title_hits:
            findings.append(Finding(
                rule="DUP",
                severity="nên sửa",
                skill="reading",
                q_num=None,
                message=(
                    f"Đề có khả năng trùng với {hit.get('ma_trung')} "
                    f"(loại {hit.get('loai')}, tỉ lệ {hit.get('ti_le')}); kiểm tra lại trước khi đăng."
                ),
                location="test",
                detail=dict(hit),
            ))

    r7_missing_kinds = _check_r7_and_stats(passages, findings)

    # R8: stats only, zero severity attached.
    report.stats = {
        "question_count": total_questions,
        "passage_count": len(passages),
        "words_per_passage": words_per_passage,
        "time_limit_minutes": getattr(parsed, "time_limit_minutes", None),
        "r7_missing_kinds": r7_missing_kinds,
        "parser_warnings": list(getattr(parsed, "warnings", None) or []),
    }
    return report
