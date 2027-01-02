"""Listening paper quality checker — rules L1–L9 + shared R1/R6/R7/R8 (1413 · D-1877).

Pure, read-only, zero DB / network / AI. Consumes the persistence shape emitted
by ``listening_fulltest_import.build_section_persistence`` or
``listening_drill_import.parse_drill`` — never mutating input or grading rules.
"""

from __future__ import annotations

import re
from collections import defaultdict
from typing import Any

from services import content_duplicate_check
from services.listening_fulltest_import import _spoken_tokens
from services.listening_test_grader import check_answer, normalize_answer
from services.paper_check.limits import count_words, exceeds_word_limit, parse_word_limit
from services.paper_check.models import CheckReport, Finding, UncheckedItem
from services.paper_check.reading import (
    _BLANK_RE,
    _option_map,
    _walk_strings,
    conclusion_claims,
    contradicts_key,
    is_label_key,
)
from services.paper_check.variants import (
    expand_key_variants,
    generate_reading_equivalents,
    norm_contains_word_boundary,
    split_slash_parts,
)

_CHOOSE_TWO_RE = re.compile(r"choose\s+two|pick\s+two|chọn\s+hai", re.IGNORECASE)

# Single source of truth for L6 speaking-rate thresholds (never "phải sửa").
WPM_WARN_THRESHOLD: int = 170
WPM_SHOULD_FIX_THRESHOLD: int = 180


def listening_policy_label(number_forms: bool, answer_forms: int) -> str:
    """Say which marking rules this run really used."""
    numbers = "có nhận số viết bằng chữ và bằng số như nhau" if number_forms else "không đổi giữa số và chữ"
    forms = "có luật ngày/giờ/tiền" if answer_forms else "không có luật ngày/giờ/tiền"
    return f"{'tự luyện' if answer_forms else 'kỳ thi thử'} ({numbers}; {forms})"


_COMPLETION_KINDS = frozenset({
    "notes_completion",
    "table_completion",
    "form_completion",
    "sentence_completion",
    "summary_completion",
    "flow_chart",
    "flow_chart_completion",
    "short_answer",
    "gap_fill",
    "diagram_completion",
    "diagram_label_completion",
})
_TABLE_NOTE_KINDS = frozenset({
    "notes_completion",
    "table_completion",
    "form_completion",
    "flow_chart",
    "flow_chart_completion",
})
_SINGLE_MCQ_KINDS = frozenset({"mcq_3option", "mcq_4option", "mcq_single"})
_SPELLED_OR_NUMERIC_RE = re.compile(
    r"\d|[£$€¥%]|\b(?:[A-Za-z]-){2,}[A-Za-z]\b|\b\d{1,2}[:.]\d{2}\b|"
    r"\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|"
    r"january|february|march|april|may|june|july|august|september|october|november|december|"
    r"am|pm|pound|pounds|dollar|dollars|euro|euros|percent)\b",
    re.IGNORECASE,
)
_FENCE_RE = re.compile(r"```[a-zA-Z]*\n?|```")
_SPEAKER_TAG_RE = re.compile(r"\[[^\]]+\]")
_Q_MARKER_RE = re.compile(r"\(\s*Q\s*\d+\s*\)", re.IGNORECASE)
_ELLIPSIS_SPLIT_RE = re.compile(r"\.{3,}|…")
_SPACE_RE = re.compile(r"\s+")
_CHOICE_LETTER_RE = re.compile(r"^[A-Z]$")
_ROMAN_LABEL_RE = re.compile(r"^[ivx]{1,4}$", re.IGNORECASE)
_PLACEHOLDER_TRANSCRIPT = content_duplicate_check.LISTENING_PLACEHOLDER_TRANSCRIPT


def _clean_script_quote(raw: str) -> str:
    text = _FENCE_RE.sub(" ", str(raw or ""))
    text = _SPEAKER_TAG_RE.sub(" ", text)
    text = _Q_MARKER_RE.sub(" ", text)
    return _SPACE_RE.sub(" ", text).strip()


def _has_digits_or_special_format(answer: str) -> bool:
    return bool(_SPELLED_OR_NUMERIC_RE.search(str(answer or "")))


def _is_choose_two(kind: str, payload: dict[str, Any], q: dict[str, Any]) -> bool:
    if kind in ("mcq_multi", "choose_two", "multi_select"):
        return True
    if q.get("group"):
        return True
    return bool(_CHOOSE_TWO_RE.search(str(payload.get("instruction") or payload.get("instructions") or "")))


def _normalize_answers_map(raw_answers: Any) -> dict[int, dict[str, Any]]:
    out: dict[int, dict[str, Any]] = {}
    if isinstance(raw_answers, list):
        for item in raw_answers:
            if isinstance(item, dict) and item.get("q_num") is not None:
                qn = int(item["q_num"])
                out[qn] = {
                    "answer": str(item.get("answer") or ""),
                    "alternatives": list(item.get("alternatives") or []),
                    "response_policy": item.get("response_policy"),
                    "group": item.get("group"),
                }
    elif isinstance(raw_answers, dict):
        for k, v in raw_answers.items():
            try:
                qn = int(k)
            except (TypeError, ValueError):
                continue
            if isinstance(v, dict):
                out[qn] = {
                    "answer": str(v.get("answer") or ""),
                    "alternatives": list(v.get("alternatives") or []),
                    "response_policy": v.get("response_policy"),
                    "group": v.get("group"),
                }
            else:
                out[qn] = {"answer": str(v or ""), "alternatives": [], "response_policy": None, "group": None}
    return out


def _flatten_template(template: Any) -> str:
    if not template:
        return ""
    if isinstance(template, str):
        return template
    return " ".join(text for _p, text in _walk_strings(template))


def _segment_has_valid_bounds(seg: dict[str, Any]) -> bool:
    try:
        float(seg["start"])
        float(seg["end"])
    except (KeyError, TypeError, ValueError):
        return False
    return True


def _segment_overlaps_window(seg: dict[str, Any], win: dict[str, Any]) -> bool:
    try:
        s0, s1 = float(seg["start"]), float(seg["end"])
        w0, w1 = float(win["start"]), float(win["end"])
    except (KeyError, TypeError, ValueError):
        return False
    return s1 > w0 and s0 < w1


def _has_options(payload: dict[str, Any], q: dict[str, Any]) -> bool:
    if q.get("options"):
        return True
    meta = payload.get("metadata") or {}
    return bool(
        meta.get("letter_options")
        or meta.get("match_options")
        or meta.get("options")
        or payload.get("options")
    )


def _exercise_option_map(q: dict[str, Any], payload: dict[str, Any]) -> dict[str, str]:
    """Merge option text across question and payload metadata without losing rich text.

    Priority (highest wins): ``q.options`` -> ``metadata.match_options`` ->
    ``metadata.options`` -> ``metadata.letter_options``. Bare letters in
    ``letter_options`` therefore never overwrite full text from ``match_options``.
    """
    meta = payload.get("metadata") or {}
    merged: dict[str, str] = {}
    for source in (
        meta.get("letter_options"),
        meta.get("options"),
        meta.get("match_options"),
        q.get("options"),
    ):
        if not source:
            continue
        for key, text in _option_map({"options": source}).items():
            if key and text:
                merged[key] = text
    return merged


def _grader_accepts(
    ans_entry: dict[str, Any],
    candidate: str,
    *,
    max_words: int | None,
    number_forms: bool,
    answer_forms: int,
) -> bool:
    ak = {
        "answer": ans_entry.get("answer") or "",
        "alternatives": list(ans_entry.get("alternatives") or []),
        "response_policy": ans_entry.get("response_policy"),
        "word_limit": max_words,
    }
    ok, _ = check_answer(ak, candidate, number_forms=number_forms, answer_forms=answer_forms)
    return ok


def check_listening_sections(
    section_rows: list[dict[str, Any]],
    *,
    audio_duration_seconds: float | None = None,
    test_id: str | None = None,
    policy_label: str | None = None,
    number_forms: bool = False,
    answer_forms: int = 0,
    existing_tests: list[dict[str, Any]] | None = None,
) -> CheckReport:
    """Inspect ``build_section_persistence`` output (or wrapped ``parse_drill``)."""
    report = CheckReport(
        skill="listening",
        test_id=test_id,
        policy_label=policy_label or listening_policy_label(number_forms, answer_forms),
    )
    findings = report.findings
    unchecked = report.unchecked

    total_questions = 0
    section_stats: list[dict[str, Any]] = []
    seen_texts: dict[str, list[int]] = defaultdict(list)
    max_window_end: float | None = None

    for sec in section_rows:
        sec_num = sec.get("section_num")
        cr = sec.get("content_row") or {}
        meta = cr.get("metadata") or {}
        transcript_source = str(meta.get("transcript_source") or "").strip()
        raw_transcript = str(cr.get("transcript") or "").strip()
        segments = [
            seg for seg in (meta.get("dictation_segments") or [])
            if isinstance(seg, dict) and str(seg.get("text") or "").strip()
        ]
        # Determine whether segments are trustworthy for L3/L4/L4b/L5/L6.
        unusable_reason: str | None = None
        if transcript_source == "joined-extracts":
            unusable_reason = "Lời băng là bản ghép từ lời giải (joined-extracts) nên không kiểm được L3–L6."
        elif raw_transcript == _PLACEHOLDER_TRANSCRIPT:
            unusable_reason = "Lời băng là câu giữ chỗ nên không kiểm được L3–L6."
        elif not segments:
            unusable_reason = "Không có dictation_segments (hoặc số lượt không khớp) nên không kiểm được L3–L6."

        sec_text = " ".join(str(seg.get("text") or "") for seg in segments)
        if unusable_reason:
            unchecked.append(UncheckedItem(
                rule="L3-L6",
                skill="listening",
                q_num=None,
                reason=f"Phần {sec_num}: {unusable_reason}",
                location=f"section {sec_num}",
            ))
            section_stats.append({
                "section_num": sec_num,
                "turns": 0,
                "words": 0,
                "talk_seconds": 0.0,
                "wpm": None,
            })
        else:
            words = sum(len(_spoken_tokens(str(seg.get("text") or ""), strip_speaker=True)) for seg in segments)
            talk_s = 0.0
            has_timing = True
            for seg in segments:
                try:
                    dur = float(seg["end"]) - float(seg["start"])
                    if dur < 0:
                        has_timing = False
                    else:
                        talk_s += dur
                except (KeyError, TypeError, ValueError):
                    has_timing = False
            wpm = round((words / talk_s) * 60.0, 1) if has_timing and talk_s > 0 else None
            section_stats.append({
                "section_num": sec_num,
                "turns": len(segments),
                "words": words,
                "talk_seconds": round(talk_s, 1),
                "wpm": wpm,
            })
            if wpm is None:
                unchecked.append(UncheckedItem(
                    rule="L6",
                    skill="listening",
                    q_num=None,
                    reason=f"Phần {sec_num}: không có mốc giờ từng lượt nên không tính được tốc độ đọc (WPM).",
                    location=f"section {sec_num}",
                ))
            elif wpm > WPM_SHOULD_FIX_THRESHOLD:
                findings.append(Finding(
                    rule="L6",
                    severity="nên sửa",
                    skill="listening",
                    q_num=None,
                    message=(
                        f"Phần {sec_num} đọc nhanh ({wpm} từ/phút, vượt ngưỡng {WPM_SHOULD_FIX_THRESHOLD}); "
                        f"cân nhắc đọc chậm lại. Lưu ý: số thật có thể cao hơn vì khoảng lặng trong lượt vẫn tính là nói."
                    ),
                    location=f"section {sec_num}",
                    detail={"wpm": wpm, "threshold": WPM_SHOULD_FIX_THRESHOLD},
                ))
            elif wpm > WPM_WARN_THRESHOLD:
                findings.append(Finding(
                    rule="L6",
                    severity="tuỳ anh",
                    skill="listening",
                    q_num=None,
                    message=(
                        f"Phần {sec_num} đọc hơi nhanh ({wpm} từ/phút, vượt ngưỡng {WPM_WARN_THRESHOLD}); "
                        f"anh nghe thử lại. Lưu ý: số thật có thể cao hơn vì khoảng lặng trong lượt vẫn tính là nói."
                    ),
                    location=f"section {sec_num}",
                    detail={"wpm": wpm, "threshold": WPM_WARN_THRESHOLD},
                ))

        # Track audio_window starts for L7 (strictly completion + single MCQ in order).
        ordered_starts: list[tuple[int, float]] = []
        missing_window_qs: list[int] = []

        for ex in sec.get("exercise_rows") or []:
            payload = ex.get("payload") or {}
            kind = str(payload.get("template_kind") or ex.get("exercise_type") or "").lower()
            instr = str(payload.get("instruction") or payload.get("instructions") or "")
            max_words, allows_number = parse_word_limit(None, instr)
            answers_map = _normalize_answers_map(payload.get("answers"))
            solutions_map = payload.get("solutions") if isinstance(payload.get("solutions"), dict) else {}
            windows_map = payload.get("audio_windows") if isinstance(payload.get("audio_windows"), dict) else {}
            tmpl_text = _flatten_template(payload.get("template"))
            qs = [q for q in (payload.get("questions") or []) if isinstance(q, dict)]

            # Group keys for Choose TWO (L2).
            choose_two_keys: dict[str, set[str]] = defaultdict(set)
            for q in qs:
                qn = q.get("q_num")
                if qn is not None and _is_choose_two(kind, payload, q):
                    gk = str(q.get("group") or ex.get("order_num") or kind)
                    ae = answers_map.get(int(qn)) or {}
                    ans = str(ae.get("answer") or "").strip().upper()
                    if ans:
                        choose_two_keys[gk].add(ans)

            for q in qs:
                raw_qn = q.get("q_num")
                if raw_qn is None:
                    continue
                q_num = int(raw_qn)
                total_questions += 1
                loc = f"section {sec_num} / q {q_num}"
                ans_entry = answers_map.get(q_num) or {"answer": "", "alternatives": [], "response_policy": None}
                expected = str(ans_entry.get("answer") or "").strip()
                alts = list(ans_entry.get("alternatives") or [])
                sol = solutions_map.get(str(q_num))
                if not isinstance(sol, dict):
                    sol = {}
                win = windows_map.get(str(q_num)) or sol.get("audio_window")
                has_opt = _has_options(payload, q)

                # Track max window end for L8.
                if isinstance(win, dict) and win.get("start") is not None and win.get("end") is not None:
                    try:
                        w_start = float(win["start"])
                        w_end = float(win["end"])
                        if max_window_end is None or w_end > max_window_end:
                            max_window_end = w_end
                        if kind in _COMPLETION_KINDS or kind in _SINGLE_MCQ_KINDS:
                            ordered_starts.append((q_num, w_start))
                    except (TypeError, ValueError):
                        missing_window_qs.append(q_num)
                else:
                    missing_window_qs.append(q_num)

                # R1 reused: word limit read from instruction.
                if kind in _COMPLETION_KINDS and not has_opt:
                    if max_words is None:
                        unchecked.append(UncheckedItem(
                            rule="R1",
                            skill="listening",
                            q_num=q_num,
                            reason="Không đọc được giới hạn số từ trong instruction.",
                            location=loc,
                        ))
                    else:
                        for variant in expand_key_variants(expected, alts):
                            if exceeds_word_limit(variant, max_words, allows_number=allows_number):
                                rule_txt = f"{max_words} từ" + (" và/hoặc 1 số" if allows_number else "")
                                findings.append(Finding(
                                    rule="R1",
                                    severity="phải sửa",
                                    skill="listening",
                                    q_num=q_num,
                                    message=(
                                        f"Đáp án/cách viết “{variant}” vượt giới hạn {rule_txt}; "
                                        f"rút gọn đáp án hoặc sửa lại instruction."
                                    ),
                                    location=f"{loc}.answer",
                                    detail={"variant": variant, "max_words": max_words, "allows_number": allows_number},
                                ))
                                break

                # L1 (phải sửa): solution.answer disagrees with key (split " / " first).
                sol_ans = sol.get("answer")
                if sol_ans is not None and str(sol_ans).strip() and expected:
                    sol_parts = split_slash_parts(str(sol_ans))
                    # A Choose TWO row may name the other half of the pair, or both letters.
                    pair = choose_two_keys.get(str(q.get("group") or ex.get("order_num") or kind), set())
                    named = set(re.split(r"[\s,&/]+|\bvà\b|\band\b", str(sol_ans).strip())) - {""}
                    if len(pair) >= 2 and named <= pair:
                        pass
                    elif not any(
                        _grader_accepts(
                            ans_entry, part,
                            max_words=max_words,
                            number_forms=number_forms,
                            answer_forms=answer_forms,
                        )
                        for part in sol_parts
                    ):
                        findings.append(Finding(
                            rule="L1",
                            severity="phải sửa",
                            skill="listening",
                            q_num=q_num,
                            message=(
                                f"Trường answer trong lời giải (“{str(sol_ans).strip()}”) không khớp khoá “{expected}”; "
                                f"sửa cho khớp giữa khoá và lời giải."
                            ),
                            location=f"{loc}.solution.answer",
                            detail={"solution_answer": str(sol_ans).strip(), "expected": expected},
                        ))

                # L2 (nên sửa): conclusion sentence in solution disagrees with key (same as R4).
                if expected:
                    is_c2 = _is_choose_two(kind, payload, q)
                    gk = str(q.get("group") or ex.get("order_num") or kind)
                    group_keys = choose_two_keys.get(gk, set()) if is_c2 else set()
                    keys = sorted(group_keys) if len(group_keys) >= 2 else [expected]
                    opts = _exercise_option_map(q, payload)
                    label_key = is_label_key(kind, keys, opts)
                    variants = [] if label_key else expand_key_variants(expected, alts)
                    claims = [
                        (sub_path, claimed, is_label)
                        for sub_path, text in _walk_strings(sol, "solution")
                        if sub_path not in ("solution.answer", "solution.script")
                        for claimed, is_label in conclusion_claims(
                            text,
                            label_key=label_key,
                            known_text=sec_text,
                            option_texts=opts.values(),
                        )
                    ]
                    for sub_path, claimed, is_label in claims:
                        if label_key:
                            if not contradicts_key(claimed, is_label, keys, opts):
                                continue
                        elif any(norm_contains_word_boundary(claimed, v) for v in variants) or _grader_accepts(
                            ans_entry, claimed,
                            max_words=max_words,
                            number_forms=number_forms,
                            answer_forms=answer_forms,
                        ):
                            continue
                        findings.append(Finding(
                            rule="L2",
                            severity="nên sửa",
                            skill="listening",
                            q_num=q_num,
                            message=(
                                f"Lời giải chốt “{claimed}” nhưng khoá là “{', '.join(keys)}”; "
                                f"kiểm tra lại câu chốt trong lời giải."
                            ),
                            location=f"{loc}.{sub_path}",
                            detail={"claimed": claimed, "expected": expected},
                        ))
                        break

                # L3 (nên sửa): solution.script quote not verbatim in section transcript.
                if not unusable_reason:
                    raw_script = sol.get("script")
                    if isinstance(raw_script, str) and raw_script.strip():
                        cleaned_script = _clean_script_quote(raw_script)
                        pieces = [
                            p.strip() for p in _ELLIPSIS_SPLIT_RE.split(cleaned_script)
                            if count_words(p.strip()) >= 3
                        ] or ([cleaned_script] if cleaned_script else [])
                        missing_piece = next(
                            (p for p in pieces if not norm_contains_word_boundary(sec_text, p)),
                            None,
                        )
                        if missing_piece:
                            snippet = missing_piece[:80]
                            findings.append(Finding(
                                rule="L3",
                                severity="nên sửa",
                                skill="listening",
                                q_num=q_num,
                                message=(
                                    f"Đoạn script “{snippet}” trong lời giải không có nguyên văn trong lời băng phần {sec_num}; "
                                    f"cập nhật lại lời giải đúng bản băng hiện tại."
                                ),
                                location=f"{loc}.solution.script",
                                detail={"missing_script": snippet},
                            ))

                # L4 / L4b / L5: completion answer present in section transcript and audio window.
                if not unusable_reason and kind in _COMPLETION_KINDS and not has_opt and expected:
                    variants = expand_key_variants(expected, alts)
                    in_section = any(norm_contains_word_boundary(sec_text, v) for v in variants)
                    is_numeric_like = any(_has_digits_or_special_format(v) for v in variants)
                    if not in_section:
                        if is_numeric_like:
                            findings.append(Finding(
                                rule="L4b",
                                severity="tuỳ anh",
                                skill="listening",
                                q_num=q_num,
                                message=(
                                    f"Khoá “{expected}” có số/ngày/giờ/tiền/đánh vần và không khớp nguyên văn lời băng phần {sec_num}; "
                                    f"cần nghe lại để xác nhận."
                                ),
                                location=f"{loc}.answer",
                                detail={"expected": expected, "variants": variants},
                            ))
                        else:
                            findings.append(Finding(
                                rule="L4",
                                severity="nên sửa",
                                skill="listening",
                                q_num=q_num,
                                message=(
                                    f"Không cách viết nào của khoá “{expected}” xuất hiện trong lời băng phần {sec_num}; "
                                    f"kiểm tra lại đáp án hoặc lời băng."
                                ),
                                location=f"{loc}.answer",
                                detail={"expected": expected, "variants": variants},
                            ))
                    elif isinstance(win, dict) and win.get("start") is not None and win.get("end") is not None:
                        win_segs = [s for s in segments if _segment_overlaps_window(s, win)]
                        win_text = " ".join(str(s.get("text") or "") for s in win_segs)
                        if not win_segs:
                            if any(_segment_has_valid_bounds(s) for s in segments):
                                findings.append(Finding(
                                    rule="L5",
                                    severity="tuỳ anh" if is_numeric_like else "nên sửa",
                                    skill="listening",
                                    q_num=q_num,
                                    message=(
                                        f"Khoảng nghe lại ({win.get('start')}–{win.get('end')}s) của câu {q_num} "
                                        f"không trùng đoạn lời băng nào ở phần {sec_num}; chỉnh lại audio_window."
                                    ),
                                    location=f"{loc}.audio_window",
                                    detail={"window": dict(win), "expected": expected, "no_overlapping_segment": True},
                                ))
                            else:
                                unchecked.append(UncheckedItem(
                                    rule="L5",
                                    skill="listening",
                                    q_num=q_num,
                                    reason=(
                                        f"Phần {sec_num}: lời băng thiếu mốc giờ start/end nên không kiểm được "
                                        f"khoảng nghe lại ({win.get('start')}–{win.get('end')}s)."
                                    ),
                                    location=f"{loc}.audio_window",
                                ))
                        elif not any(norm_contains_word_boundary(win_text, v) for v in variants):
                            findings.append(Finding(
                                rule="L5",
                                severity="tuỳ anh" if is_numeric_like else "nên sửa",
                                skill="listening",
                                q_num=q_num,
                                message=(
                                    f"Khoá “{expected}” có trong phần {sec_num} nhưng nằm ngoài khoảng nghe lại "
                                    f"({win.get('start')}–{win.get('end')}s); chỉnh lại audio_window."
                                ),
                                location=f"{loc}.audio_window",
                                detail={"window": dict(win), "expected": expected},
                            ))

                # L9 (nên sửa): equivalent forms rejected by grader.
                if kind in _COMPLETION_KINDS and not has_opt and expected:
                    missing_eq: list[str] = []
                    for base in expand_key_variants(expected, alts):
                        for cand in generate_reading_equivalents(
                            base,
                            passage_text=sec_text,
                            max_words=max_words,
                            allows_number=allows_number,
                        ):
                            if not _grader_accepts(
                                ans_entry, cand,
                                max_words=max_words,
                                number_forms=number_forms,
                                answer_forms=answer_forms,
                            ) and cand not in missing_eq:
                                missing_eq.append(cand)
                    if missing_eq:
                        shown = ", ".join(f"“{m}”" for m in missing_eq[:4])
                        findings.append(Finding(
                            rule="L9",
                            severity="nên sửa",
                            skill="listening",
                            q_num=q_num,
                            message=f"Khoá “{expected}” chưa nhận cách viết tương đương {shown}; nên thêm vào alternatives.",
                            location=f"{loc}.alternatives",
                            detail={"suggested": missing_eq},
                        ))

                # R6 reused: answer leak & duplicate question text (reading template too).
                q_prompt = str(q.get("prompt") or "").strip()
                qtext = f"{q_prompt} {tmpl_text}".strip() if q_prompt and tmpl_text else (q_prompt or tmpl_text)
                if (
                    not has_opt
                    and kind in _COMPLETION_KINDS
                    and len(expected) > 1
                    and not _CHOICE_LETTER_RE.match(expected)
                    and not _ROMAN_LABEL_RE.match(expected)
                ):
                    scrubbed = _BLANK_RE.sub(" ", q_prompt or tmpl_text)
                    if norm_contains_word_boundary(scrubbed, expected):
                        findings.append(Finding(
                            rule="R6",
                            severity="nên sửa",
                            skill="listening",
                            q_num=q_num,
                            message=(
                                f"Đáp án “{expected}” lộ nguyên văn ngay trong câu hỏi; "
                                f"diễn đạt lại câu hỏi hoặc thay chỗ trống."
                            ),
                            location=loc,
                            detail={"kind": "answer_leak", "answer": expected},
                        ))

                if not _is_choose_two(kind, payload, q) and kind not in _TABLE_NOTE_KINDS and q_prompt:
                    norm_q = normalize_answer(_BLANK_RE.sub(" ", q_prompt))
                    if len(norm_q) >= 8:
                        seen_texts[norm_q].append(q_num)

        if missing_window_qs:
            unchecked.append(UncheckedItem(
                rule="L5/L7",
                skill="listening",
                q_num=None,
                reason=f"Phần {sec_num}: các câu {missing_window_qs} thiếu mốc giờ audio_window nên không kiểm được L5/L7.",
                location=f"section {sec_num}",
            ))

        # L7 (tuỳ anh): out-of-order start timestamps inside same section.
        ordered_starts.sort(key=lambda pair: pair[0])
        for (q_a, t_a), (q_b, t_b) in zip(ordered_starts, ordered_starts[1:]):
            if t_b < t_a:
                findings.append(Finding(
                    rule="L7",
                    severity="tuỳ anh",
                    skill="listening",
                    q_num=q_b,
                    message=(
                        f"Câu {q_b} bắt đầu sớm hơn câu {q_a} ({t_b}s < {t_a}s) trong phần {sec_num}; "
                        f"kiểm tra lại thứ tự câu hoặc mốc giờ."
                    ),
                    location=f"section {sec_num} / q {q_b}",
                    detail={"prev_q": q_a, "prev_start": t_a, "start": t_b},
                ))

    # R6 duplicate questions across test.
    for norm_q, qnums in seen_texts.items():
        if len(qnums) > 1:
            findings.append(Finding(
                rule="R6",
                severity="nên sửa",
                skill="listening",
                q_num=qnums[0],
                message=(
                    f"Các câu {', '.join(str(n) for n in qnums)} trùng nguyên văn câu hỏi; "
                    f"kiểm tra lại có bị chép đúp không."
                ),
                location=f"questions {qnums}",
                detail={"kind": "duplicate_question", "q_nums": qnums, "text": norm_q[:80]},
            ))

    # L8 (phải sửa): audio shorter than last audio_window end.
    if audio_duration_seconds is None or audio_duration_seconds <= 0:
        unchecked.append(UncheckedItem(
            rule="L8",
            skill="listening",
            q_num=None,
            reason="Chưa đo được độ dài tệp tiếng nên không kiểm được L8.",
            location="audio",
        ))
    elif max_window_end is not None and audio_duration_seconds + 0.01 < max_window_end:
        findings.append(Finding(
            rule="L8",
            severity="phải sửa",
            skill="listening",
            q_num=None,
            message=(
                f"Tệp tiếng dài {audio_duration_seconds:.1f}s nhưng mốc giờ cuối là {max_window_end:.1f}s; "
                f"kiểm tra lại tệp tiếng hoặc timings.json."
            ),
            location="audio",
            detail={"audio_duration_seconds": audio_duration_seconds, "max_window_end": max_window_end},
        ))

    if existing_tests is None:
        unchecked.append(UncheckedItem(
            rule="DUP",
            skill="listening",
            q_num=None,
            reason="Chưa truyền danh sách đề có sẵn nên chưa kiểm tra đề trùng.",
            location="test",
        ))
    else:
        for hit in content_duplicate_check.find_code_matches(test_id or "", existing_tests, code_key="test_id"):
            findings.append(Finding(
                rule="DUP",
                severity="nên sửa",
                skill="listening",
                q_num=None,
                message=f"Đề có khả năng trùng với {hit.get('ma_trung')} (loại {hit.get('loai')}); kiểm tra lại.",
                location="test",
                detail=dict(hit),
            ))

    report.stats = {
        "question_count": total_questions,
        "section_count": len(section_rows),
        "sections": section_stats,
        "wpm_note": "Tốc độ WPM có thể thấp hơn thực tế vì khoảng lặng trong lượt vẫn tính là nói.",
        "audio_duration_seconds": audio_duration_seconds,
        "max_window_end": max_window_end,
    }
    return report


def check_listening_drill(
    drill_result: Any,
    *,
    audio_duration_seconds: float | None = None,
    policy_label: str | None = None,
    number_forms: bool = False,
    answer_forms: int = 0,
    existing_tests: list[dict[str, Any]] | None = None,
) -> CheckReport:
    """Wrap a ``DrillParseResult`` from ``listening_drill_import.parse_drill``."""
    meta = getattr(drill_result, "test_metadata", None) or {}
    wrapped = [{
        "section_num": getattr(drill_result, "section_num", None) or 1,
        "content_row": getattr(drill_result, "content_row", None) or {},
        "exercise_rows": list(getattr(drill_result, "exercise_rows", None) or []),
    }]
    return check_listening_sections(
        wrapped,
        audio_duration_seconds=audio_duration_seconds,
        test_id=meta.get("test_id"),
        policy_label=policy_label,
        number_forms=number_forms,
        answer_forms=answer_forms,
        existing_tests=existing_tests,
    )
