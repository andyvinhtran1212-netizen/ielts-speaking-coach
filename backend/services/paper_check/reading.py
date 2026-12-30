"""Reading paper quality checker — rules R1–R8 (1412 · D-1876).

Pure, read-only, zero DB / network / AI. Advisory only: never mutates the
parsed paper, never blocks imports, and never replaces the parser or grader.
"""

from __future__ import annotations

import re
from collections import Counter, defaultdict
from typing import Any

from services import content_duplicate_check
from services.listening_test_grader import answer_matches, check_answer, normalize_answer
from services.paper_check.limits import count_words, exceeds_word_limit, parse_word_limit
from services.paper_check.models import CheckReport, Finding, UncheckedItem
from services.paper_check.variants import (
    expand_key_variants,
    generate_reading_equivalents,
    norm_contains_word_boundary,
)
from services.reading_explanation_lint import find_internal_markup, lint_solution_fields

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

# R4: require "là", "is", or ":" immediately after the answer keyword phrase.
_R4_CONCLUSION_RE = re.compile(
    r"(?:đáp\s+án(?:\s+đúng)?|correct\s+answer|answer)\s*(?:là\s*:?|is\s*:?|:)\s*"
    r"[\"“'‘]?"
    r"(NOT\s+GIVEN|TRUE|FALSE|YES|NO|[A-H]|[ivxIVX]{1,4}(?![a-zA-Z])|[^.,;:\n\"”'’]+)",
    re.IGNORECASE,
)
_R4_NEGATION_BEFORE_RE = re.compile(
    r"(?:không\s+phải|chưa\s+phải|không\s+là|isn['’]t|is\s+not|aren['’]t|are\s+not|was\s+not|wasn['’]t|not\s+the)\s*$",
    re.IGNORECASE,
)
_R5_QUOTED_RE = re.compile(r"[\"“]([^\"”]{12,})[\"”]")
_R6_PARA_REF_RE = re.compile(r"\b(?:Paragraph|Section|Đoạn)\s+([A-Z])\b")
_R6_PARA_LABEL_RE = re.compile(r"(?:^|\n)\s*(?:\*\*|#{1,4}\s*)?([A-Z])[.\):]\s*(?:\*\*)?\s+", re.MULTILINE)
_ROMAN_LABEL_RE = re.compile(r"^[ivx]{1,4}$", re.IGNORECASE)
_CHOICE_LETTER_RE = re.compile(r"^[A-Z]$")
_BLANK_RE = re.compile(r"_{2,}|\(\s*\d+\s*\)\s*_{1,}|\[blank\]|\{\s*\d+\s*\}", re.IGNORECASE)
_SPACE_RE = re.compile(r"\s+")
_ELLIPSIS_SPLIT_RE = re.compile(r"\.{3,}|…")
_CHOOSE_TWO_RE = re.compile(r"choose\s+two|pick\s+two|chọn\s+hai", re.IGNORECASE)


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
    return " ".join(text for _p, text in _walk_strings(template))


def _question_text(q: dict[str, Any]) -> str:
    prompt = str(q.get("prompt") or "").strip()
    tmpl = _flatten_template_text(q.get("template")).strip()
    if prompt and tmpl:
        return f"{prompt} {tmpl}"
    return prompt or tmpl


def _is_choose_two(q: dict[str, Any]) -> bool:
    qtype = str(q.get("question_type") or "").lower()
    if qtype in ("mcq_multi", "choose_two", "multi_select"):
        return True
    if q.get("group"):
        return True
    return bool(_CHOOSE_TWO_RE.search(str(q.get("instructions") or "")))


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
        labels.add(m.group(1).upper())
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
    findings: list[Finding],
) -> None:
    expected = str(q.get("answer") or "").strip()
    if not expected:
        return
    alts = list(q.get("alternatives") or [])
    opts = _option_map(q)
    choose_two = _is_choose_two(q) and len(group_keys) >= 2
    accepted_texts = {normalize_answer(opts[k]) for k in (group_keys if choose_two else {expected.upper()}) if k in opts}
    # Only scan solution / explanation strings.
    sources = _walk_strings(q.get("solution"), "solution") + _walk_strings(q.get("explanation"), "explanation")
    for sub_path, text in sources:
        for match in _R4_CONCLUSION_RE.finditer(text):
            before = text[max(0, match.start() - 24):match.start()]
            if _R4_NEGATION_BEFORE_RE.search(before):
                continue
            claimed = _SPACE_RE.sub(" ", match.group(1)).strip(" \t.,;:\"'“”‘’()[]{}")
            if not claimed:
                continue
            # Trim trailing explanation prose after a bare answer word if regex grabbed too much.
            if not re.fullmatch(r"NOT\s+GIVEN|TRUE|FALSE|YES|NO|[A-Z]|[ivx]{1,4}", claimed, re.IGNORECASE):
                claimed_tokens = claimed.split()
                if len(claimed_tokens) > 6:
                    continue
            norm_claimed = normalize_answer(claimed)
            if not norm_claimed:
                continue
            # Accept matching option text when key is a letter / roman numeral.
            if norm_claimed in accepted_texts:
                continue
            # Choose TWO compares against the whole group's key set.
            if choose_two:
                if any(answer_matches(claimed, k, alts) for k in group_keys):
                    continue
            else:
                if answer_matches(claimed, expected, alts, response_policy=q.get("response_policy")):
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
    if passage_labels:
        ref_sources = [("question", qtext)] + _walk_strings(q.get("solution"), "solution")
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

        # Pre-compute Choose TWO key sets per group.
        group_keys_map: dict[str, set[str]] = defaultdict(set)
        for q in qs:
            if _is_choose_two(q):
                gkey = str(q.get("group") or f"pair:{q.get('question_type')}")
                ans = str(q.get("answer") or "").strip().upper()
                if ans:
                    group_keys_map[gkey].add(ans)

        for q in qs:
            q_num = q.get("q_num")
            loc = f"passage {p_idx} / q {q_num}"
            max_words, allows_number = parse_word_limit(
                q.get("word_limit"),
                q.get("instructions"),
                passage.get("instructions"),
            )

            _check_r1(q, q_num, loc, max_words, allows_number, findings, unchecked)
            _check_r2(q, q_num, loc, passage_text, findings, unchecked)
            _check_r3(q, q_num, loc, passage_text, max_words, allows_number, findings)

            gkey = str(q.get("group") or f"pair:{q.get('question_type')}") if _is_choose_two(q) else ""
            _check_r4(q, q_num, loc, group_keys_map.get(gkey, set()), findings)
            _check_r5(q, q_num, loc, passage_text, findings, unchecked)
            _check_r6_question(q, q_num, loc, passage_labels, findings)

            # Reuse reading_explanation_lint for internal authoring tags.
            sol_issues = lint_solution_fields(q.get("solution")) if isinstance(q.get("solution"), dict) else []
            exp_hits = find_internal_markup(q.get("explanation"))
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
            # (skip Choose TWO pairs and table/note/form/flow completion rows).
            qtype = str(q.get("question_type") or "").lower()
            if not _is_choose_two(q) and qtype not in TABLE_NOTE_TYPES:
                norm_q = normalize_answer(_BLANK_RE.sub(" ", _question_text(q)))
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
