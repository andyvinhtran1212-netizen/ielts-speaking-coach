"""Pure readback comparator: source importer output vs downloaded admin JSON (1416 · D-1880).

Zero DB, zero network, zero AI. Compares what the real importers build
(``build_reading_test_payloads`` for Reading, ``build_section_persistence`` for
Listening) against the JSON downloaded from existing admin GET endpoints.

Privacy invariant: CLI callers must only print counts, field names, and missing
filenames from ``summary_for_stdout()`` — never question text, options, keys, or
explanations. Full values live only in report files written outside git.
"""

from __future__ import annotations

import json
import re
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from services.listening_audit import hydrate_test, structural_checks
from services.listening_test_grader import normalize_answer
from services.paper_check.limits import parse_word_limit
from services.paper_check.variants import expand_key_variants

_SPACE_RE = re.compile(r"\s+")
_AUDIO_DURATION_TOLERANCE_S = 1.0


@dataclass(frozen=True)
class ReadbackMismatch:
    scope: str  # "paper" | "section" | "question"
    field: str
    q_num: int | None
    section_num: int | None
    expected: Any
    actual: Any
    note: str = ""


@dataclass(frozen=True)
class ReadbackUnchecked:
    item: str
    reason: str
    filename: str | None = None
    section_num: int | None = None


@dataclass
class ReadbackReport:
    skill: str
    mismatches: list[ReadbackMismatch] = field(default_factory=list)
    unchecked: list[ReadbackUnchecked] = field(default_factory=list)
    structural_issues: list[dict[str, Any]] = field(default_factory=list)
    compared_questions: int = 0
    compared_sections: int = 0

    def affected_question_count(self) -> int:
        return len({m.q_num for m in self.mismatches if m.q_num is not None})

    def mismatched_fields(self) -> list[str]:
        return sorted({m.field for m in self.mismatches})

    def summary_for_stdout(self) -> dict[str, Any]:
        """Safe summary for stdout/stderr: counts, field names, and missing filenames only."""
        return {
            "skill": self.skill,
            "compared_sections": self.compared_sections,
            "compared_questions": self.compared_questions,
            "mismatch_count": len(self.mismatches),
            "affected_question_count": self.affected_question_count(),
            "mismatched_fields": self.mismatched_fields(),
            "unchecked_count": len(self.unchecked),
            "unchecked_items": sorted({u.filename or u.item for u in self.unchecked}),
            "structural_issue_count": len(self.structural_issues),
            "structural_issue_codes": sorted(
                {str(issue.get("code") or "unknown") for issue in self.structural_issues}
            ),
        }

    def to_dict(self) -> dict[str, Any]:
        """Full report payload for writing ONLY to ``--out`` outside every git repo."""
        return {
            "skill": self.skill,
            "summary": self.summary_for_stdout(),
            "mismatches": [asdict(m) for m in self.mismatches],
            "unchecked": [asdict(u) for u in self.unchecked],
            "structural_issues": list(self.structural_issues),
        }


def _norm_text(value: Any) -> str:
    if value is None:
        return ""
    return _SPACE_RE.sub(" ", str(value)).strip()


def _norm_options(options: Any) -> list[dict[str, str]] | list[str] | None:
    if options is None:
        return None
    if not isinstance(options, list):
        return [_norm_text(options)]
    if not options:
        return []
    normed: list[Any] = []
    for item in options:
        if isinstance(item, dict):
            key = _norm_text(item.get("label") or item.get("letter") or item.get("key") or item.get("id") or "")
            val = _norm_text(item.get("text") or item.get("value") or item.get("content") or "")
            normed.append({"key": key.upper(), "text": val})
        else:
            normed.append(_norm_text(item))
    return normed


def _norm_dict(value: Any) -> Any:
    if isinstance(value, dict):
        out: dict[str, Any] = {}
        for k in sorted(value.keys()):
            v = value[k]
            if v in (None, "", [], {}):
                continue
            out[str(k)] = _norm_dict(v)
        return out
    if isinstance(value, list):
        return [_norm_dict(v) for v in value]
    if isinstance(value, str):
        return _norm_text(value)
    return value


def _norm_template(value: Any) -> Any:
    """A template without its picture addresses, which the server signs or renames."""
    if isinstance(value, dict):
        kept = {k: _norm_template(v) for k, v in value.items() if not str(k).endswith(("_url", "_storage_path"))}
        return _norm_dict(kept)
    if isinstance(value, list):
        return [_norm_template(v) for v in value]
    return _norm_dict(value)


def _shared_text(kind: Any, payload: dict[str, Any]) -> dict[str, Any]:
    """What the learner reads around the questions. Form, table, note and summary questions
    keep their whole wording in ``template`` and leave ``prompt`` empty."""
    meta = payload.get("metadata") or {}
    return {
        "question_type": _norm_text(kind),
        "instruction": _norm_text(payload.get("instruction")),
        "template": _norm_template(payload.get("template") or {}),
        "paragraph_labels": _norm_dict(payload.get("paragraph_labels") or []),
        "letter_options": _norm_dict(meta.get("letter_options") or []),
        "map_description": _norm_text(meta.get("map_description")),
    }


def _compare_fields(
    expected: dict[str, Any],
    actual: dict[str, Any],
    *,
    scope: str,
    q_num: int | None,
    section_num: int | None,
    mismatches: list[ReadbackMismatch],
) -> None:
    for name, value in expected.items():
        if value != actual.get(name):
            mismatches.append(ReadbackMismatch(
                scope=scope, field=name, q_num=q_num, section_num=section_num,
                expected=value, actual=actual.get(name),
            ))


def _compare_answer_and_alternatives(
    *,
    q_num: int,
    section_num: int | None,
    exp_answer: Any,
    exp_alts: list[Any] | None,
    act_answer: Any,
    act_alts: list[Any] | None,
    mismatches: list[ReadbackMismatch],
) -> None:
    """Compare answer key and accepted forms, treating ``' / '`` splits as equivalent."""
    exp_ans_str = _norm_text(exp_answer)
    act_ans_str = _norm_text(act_answer)
    exp_alt_list = [_norm_text(a) for a in (exp_alts or []) if _norm_text(a)]
    act_alt_list = [_norm_text(a) for a in (act_alts or []) if _norm_text(a)]

    # Support list answers (e.g. mcq_multi slots stored as lists).
    if isinstance(exp_answer, list) or isinstance(act_answer, list):
        exp_list = sorted(normalize_answer(x) for x in (exp_answer if isinstance(exp_answer, list) else [exp_answer]) if _norm_text(x))
        act_list = sorted(normalize_answer(x) for x in (act_answer if isinstance(act_answer, list) else [act_answer]) if _norm_text(x))
        if exp_list != act_list:
            mismatches.append(ReadbackMismatch(
                scope="question", field="answer", q_num=q_num, section_num=section_num,
                expected=exp_answer, actual=act_answer,
            ))
        exp_alt_set = {normalize_answer(v) for v in expand_key_variants("", exp_alt_list)}
        act_alt_set = {normalize_answer(v) for v in expand_key_variants("", act_alt_list)}
        if exp_alt_set != act_alt_set:
            mismatches.append(ReadbackMismatch(
                scope="question", field="alternatives", q_num=q_num, section_num=section_num,
                expected=exp_alt_list, actual=act_alt_list,
            ))
        return

    src_ans_parts = {normalize_answer(v) for v in expand_key_variants(exp_ans_str, [])}
    web_ans_parts = {normalize_answer(v) for v in expand_key_variants(act_ans_str, [])}
    src_all = {normalize_answer(v) for v in expand_key_variants(exp_ans_str, exp_alt_list)}
    web_all = {normalize_answer(v) for v in expand_key_variants(act_ans_str, act_alt_list)}

    answer_ok = (
        src_ans_parts == web_ans_parts
        or (src_all == web_all and len(src_ans_parts) > 1 and web_ans_parts <= src_ans_parts)
        or (src_all == web_all and len(web_ans_parts) > 1 and src_ans_parts <= web_ans_parts)
    )
    if not answer_ok:
        mismatches.append(ReadbackMismatch(
            scope="question", field="answer", q_num=q_num, section_num=section_num,
            expected=exp_ans_str, actual=act_ans_str,
        ))
    if src_all != web_all and (answer_ok or exp_alt_list != act_alt_list):
        mismatches.append(ReadbackMismatch(
            scope="question", field="alternatives", q_num=q_num, section_num=section_num,
            expected=exp_alt_list, actual=act_alt_list,
            note="Tập cách viết được nhận (sau khi tách ' / ') khác nhau.",
        ))


def _is_archived(row: dict[str, Any] | None) -> bool:
    if not isinstance(row, dict):
        return False
    return str(row.get("status") or "").strip().lower() == "archived"


def _to_int(value: Any) -> int | None:
    try:
        return int(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _to_float(value: Any) -> float | None:
    try:
        return float(value) if value is not None else None
    except (TypeError, ValueError):
        return None


def _reading_question_image_flag(row: dict[str, Any]) -> bool:
    payload = row.get("payload") or {}
    tmpl = payload.get("template") or {}
    return bool(
        payload.get("image_url")
        or payload.get("image_storage_path")
        or tmpl.get("image_url")
        or tmpl.get("image_storage_path")
    )


def _reading_word_limit(row: dict[str, Any]) -> tuple[int | None, bool]:
    payload = row.get("payload") or {}
    tmpl = payload.get("template") or {}
    return parse_word_limit(
        payload.get("word_limit") or tmpl.get("word_limit"),
        payload.get("instruction"),
        payload.get("group_instruction"),
        payload.get("section_instruction"),
        tmpl.get("instruction"),
        row.get("prompt"),
    )


def _reading_answer_parts(row: dict[str, Any]) -> tuple[Any, list[Any]]:
    ans = row.get("answer")
    if isinstance(ans, dict):
        return ans.get("answer"), list(ans.get("alternatives") or [])
    return ans, []


def compare_reading_readback(
    expected_plan: dict[str, Any],
    web_test: dict[str, Any],
) -> ReadbackReport:
    """Compare ``build_reading_test_payloads(parsed)`` output vs ``GET /admin/reading/content/tests/{test_id}`` JSON."""
    report = ReadbackReport(skill="reading")

    exp_passages = [
        p for p in (expected_plan.get("passage_rows") or []) if not _is_archived(p)
    ]
    web_passages_all = list(web_test.get("passages") or [])
    web_passages = [p for p in web_passages_all if not _is_archived(p)]
    archived_passage_ids = {
        p.get("id") for p in web_passages_all if _is_archived(p) and p.get("id") is not None
    }
    archived_passage_orders = {
        p.get("passage_order") for p in web_passages_all if _is_archived(p) and p.get("passage_order") is not None
    }

    report.compared_sections = len(exp_passages)
    if len(exp_passages) != len(web_passages):
        report.mismatches.append(ReadbackMismatch(
            scope="paper", field="section_count", q_num=None, section_num=None,
            expected=len(exp_passages), actual=len(web_passages),
        ))

    web_passage_by_order = {_to_int(p.get("passage_order")): p for p in web_passages}
    for passage in exp_passages:
        order = _to_int(passage.get("passage_order"))
        web_passage = web_passage_by_order.get(order)
        if web_passage is None:
            continue  # already counted by section_count
        exp_text, web_text = (
            {"title": _norm_text(p.get("title")), "body_markdown": _norm_text(p.get("body_markdown"))}
            for p in (passage, web_passage)
        )
        _compare_fields(exp_text, web_text, scope="section", q_num=None, section_num=order,
                        mismatches=report.mismatches)

    # Build expected question map from passage_questions tuples (slug, [q_row]).
    slug_to_order = {
        p.get("slug"): _to_int(p.get("passage_order")) for p in exp_passages
    }
    exp_by_q: dict[int, tuple[int | None, dict[str, Any]]] = {}
    for slug, q_rows in (expected_plan.get("passage_questions") or []):
        sec_order = slug_to_order.get(slug)
        if slug not in slug_to_order:
            continue
        for q in (q_rows or []):
            qn = _to_int(q.get("q_num"))
            if qn is not None:
                exp_by_q[qn] = (sec_order, q)

    web_by_q: dict[int, dict[str, Any]] = {}
    for q in (web_test.get("questions") or []):
        if _is_archived(q):
            continue
        if q.get("passage_id") in archived_passage_ids:
            continue
        if q.get("passage_id") is None and q.get("passage_order") in archived_passage_orders:
            continue
        qn = _to_int(q.get("q_num"))
        if qn is not None:
            web_by_q[qn] = q

    # Admin Reading endpoint pops passage metadata except img_prompts.
    if any((p.get("metadata") or {}).get("translation_vi") for p in exp_passages):
        report.unchecked.append(ReadbackUnchecked(
            item="translation_vi",
            reason="GET /admin/reading/content/tests/{test_id} lược bỏ metadata.translation_vi ở máy chủ.",
        ))

    report.compared_questions = len(exp_by_q)
    all_q_nums = sorted(set(exp_by_q) | set(web_by_q))
    for qn in all_q_nums:
        exp_entry = exp_by_q.get(qn)
        web_q = web_by_q.get(qn)
        if exp_entry is None:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="question_presence", q_num=qn,
                section_num=_to_int((web_q or {}).get("passage_order")),
                expected="absent", actual="present",
            ))
            continue
        sec_order, exp_q = exp_entry
        if web_q is None:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="question_presence", q_num=qn,
                section_num=sec_order, expected="present", actual="absent",
            ))
            continue

        if _norm_text(exp_q.get("prompt")) != _norm_text(web_q.get("prompt")):
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="prompt", q_num=qn, section_num=sec_order,
                expected=_norm_text(exp_q.get("prompt")), actual=_norm_text(web_q.get("prompt")),
            ))

        exp_payload = exp_q.get("payload") or {}
        web_payload = web_q.get("payload") or {}

        _compare_fields(
            _shared_text(exp_q.get("question_type"), exp_payload),
            _shared_text(web_q.get("question_type"), web_payload),
            scope="question", q_num=qn, section_num=sec_order, mismatches=report.mismatches,
        )

        exp_opts = _norm_options(exp_payload.get("options"))
        web_opts = _norm_options(web_payload.get("options"))
        if exp_opts != web_opts:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="options", q_num=qn, section_num=sec_order,
                expected=exp_opts, actual=web_opts,
            ))

        exp_ans, exp_alts = _reading_answer_parts(exp_q)
        web_ans, web_alts = _reading_answer_parts(web_q)
        _compare_answer_and_alternatives(
            q_num=qn, section_num=sec_order,
            exp_answer=exp_ans, exp_alts=exp_alts,
            act_answer=web_ans, act_alts=web_alts,
            mismatches=report.mismatches,
        )

        exp_limit = _reading_word_limit(exp_q)
        web_limit = _reading_word_limit(web_q)
        if exp_limit != web_limit:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="word_limit", q_num=qn, section_num=sec_order,
                expected=list(exp_limit), actual=list(web_limit),
            ))

        if _norm_text(exp_q.get("explanation")) != _norm_text(web_q.get("explanation")):
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="explanation", q_num=qn, section_num=sec_order,
                expected=_norm_text(exp_q.get("explanation")), actual=_norm_text(web_q.get("explanation")),
            ))

        exp_sol = _norm_dict(exp_payload.get("solution") or {})
        web_sol = _norm_dict(web_payload.get("solution") or {})
        if exp_sol != web_sol:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="solution", q_num=qn, section_num=sec_order,
                expected=exp_sol, actual=web_sol,
            ))

        exp_img = _reading_question_image_flag(exp_q)
        web_img = _reading_question_image_flag(web_q)
        if exp_img != web_img:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="has_image", q_num=qn, section_num=sec_order,
                expected=exp_img, actual=web_img,
            ))

    return report


def _extract_listening_questions_from_sections(
    sections: list[dict[str, Any]],
) -> tuple[dict[int, dict[str, Any]], dict[int, float | None], dict[int, bool]]:
    """Flatten ``build_section_persistence`` output into question, duration, and map-image views."""
    by_q: dict[int, dict[str, Any]] = {}
    dur_by_sec: dict[int, float | None] = {}
    has_img_by_sec: dict[int, bool] = {}

    for sec in sections:
        sec_num = _to_int(sec.get("section_num"))
        content = sec.get("content_row") or {}
        if _is_archived(content):
            continue
        if sec_num is not None:
            dur = _to_float(content.get("audio_duration_seconds"))
            dur_by_sec[sec_num] = dur if (dur is not None and dur > 0) else None
            has_img_by_sec[sec_num] = False

        for ex in (sec.get("exercise_rows") or []):
            if _is_archived(ex):
                continue
            p = ex.get("payload") or {}
            tk = p.get("template_kind")
            meta = p.get("metadata") or {}
            if sec_num is not None and (p.get("map_image_storage_path") or p.get("has_map_image")):
                has_img_by_sec[sec_num] = True
            answers = {_to_int(a.get("q_num")): a for a in (p.get("answers") or [])}
            sols = {_to_int(k): v for k, v in (p.get("solutions") or {}).items()}
            for q in (p.get("questions") or []):
                qn = _to_int(q.get("q_num"))
                if qn is None:
                    continue
                ans = answers.get(qn) or {}
                opts = meta.get("match_options") if tk in ("matching", "mcq_multi") else q.get("options")
                word_limit = parse_word_limit(
                    q.get("word_limit") or meta.get("word_limit"),
                    meta.get("instruction"),
                    p.get("instruction"),
                    q.get("instruction"),
                    q.get("prompt"),
                )
                by_q[qn] = {
                    "q_num": qn,
                    "section_num": sec_num,
                    "prompt": q.get("prompt") or "",
                    "options": opts,
                    "answer": ans.get("answer"),
                    "alternatives": ans.get("alternatives") or [],
                    "word_limit": word_limit,
                    "solution": sols.get(qn) or {},
                    "has_image": bool(p.get("map_image_storage_path") or p.get("has_map_image")),
                    "shared": _shared_text(tk, p),
                    "first_in_block": q is p["questions"][0],
                }
    return by_q, dur_by_sec, has_img_by_sec


def _load_json_file(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def load_listening_web_bundle(web_dir: Path) -> tuple[dict[str, Any] | None, list[dict[str, Any]], list[dict[str, Any]], list[ReadbackUnchecked]]:
    """Load downloaded Listening admin JSON files from ``web_dir`` (expected layout in docs/paper-readback.md)."""
    unchecked: list[ReadbackUnchecked] = []
    test_path = web_dir / "test.json"
    if not test_path.is_file():
        unchecked.append(ReadbackUnchecked(
            item="listening_test_detail",
            filename="test.json",
            reason="Thiếu tệp chi tiết đề từ GET /admin/listening/tests/{test_id}.",
        ))
        return None, [], [], unchecked

    web_test = _load_json_file(test_path)
    sections_meta = [s for s in (web_test.get("sections") or []) if not _is_archived(s)]
    contents: list[dict[str, Any]] = []
    exercises: list[dict[str, Any]] = []

    for s in sections_meta:
        sec_num = _to_int(s.get("section_num"))
        cid = s.get("id")

        content_candidates = [
            web_dir / f"content_s{sec_num}.json",
            web_dir / f"content_{cid}.json",
        ] if sec_num is not None else [web_dir / f"content_{cid}.json"]
        content_file = next((p for p in content_candidates if p.is_file()), None)
        if content_file is None:
            expected_name = f"content_s{sec_num}.json" if sec_num is not None else f"content_{cid}.json"
            unchecked.append(ReadbackUnchecked(
                item="listening_content",
                filename=expected_name,
                section_num=sec_num,
                reason="Thiếu tệp nội dung phần từ GET /admin/listening/content/{content_id}.",
            ))
        else:
            row = _load_json_file(content_file)
            if not _is_archived(row):
                contents.append(row)

        ex_candidates = [
            web_dir / f"exercises_s{sec_num}.json",
            web_dir / f"exercises_{cid}.json",
        ] if sec_num is not None else [web_dir / f"exercises_{cid}.json"]
        ex_file = next((p for p in ex_candidates if p.is_file()), None)
        if ex_file is None:
            expected_name = f"exercises_s{sec_num}.json" if sec_num is not None else f"exercises_{cid}.json"
            unchecked.append(ReadbackUnchecked(
                item="listening_exercises",
                filename=expected_name,
                section_num=sec_num,
                reason="Thiếu tệp bài tập phần từ GET /admin/listening/exercises?content_id=.",
            ))
        else:
            data = _load_json_file(ex_file)
            rows = data.get("exercises") if isinstance(data, dict) else data
            for ex in (rows or []):
                if not _is_archived(ex):
                    exercises.append(ex)

    return web_test, contents, exercises, unchecked


def compare_listening_readback(
    expected_sections: list[dict[str, Any]],
    web_test: dict[str, Any] | None,
    web_contents: list[dict[str, Any]],
    web_exercises: list[dict[str, Any]],
    *,
    expected_audio_duration_s: float | None = None,
    initial_unchecked: list[ReadbackUnchecked] | None = None,
) -> ReadbackReport:
    """Compare ``build_section_persistence`` output vs downloaded Listening admin JSON."""
    report = ReadbackReport(skill="listening")
    if initial_unchecked:
        report.unchecked.extend(initial_unchecked)
    if web_test is None:
        return report

    exp_active_sections = [
        s for s in expected_sections if not _is_archived(s.get("content_row"))
    ]
    web_active_contents = [c for c in web_contents if not _is_archived(c)]
    archived_content_ids = {
        c.get("id") for c in web_contents if _is_archived(c) and c.get("id") is not None
    }
    for s in (web_test.get("sections") or []):
        if _is_archived(s) and s.get("id") is not None:
            archived_content_ids.add(s.get("id"))

    web_active_exercises = [
        ex for ex in web_exercises
        if not _is_archived(ex) and ex.get("content_id") not in archived_content_ids
    ]

    # Reuse structural_checks from listening_audit on hydrated active rows.
    hydrated = hydrate_test(web_test, web_active_contents, web_active_exercises)
    report.structural_issues = structural_checks(hydrated)

    exp_sec_count = len(exp_active_sections)
    web_sec_meta_active = [s for s in (web_test.get("sections") or []) if not _is_archived(s)]
    web_sec_count = len(web_sec_meta_active) if web_sec_meta_active else len(web_active_contents)
    report.compared_sections = exp_sec_count
    if exp_sec_count != web_sec_count:
        report.mismatches.append(ReadbackMismatch(
            scope="paper", field="section_count", q_num=None, section_num=None,
            expected=exp_sec_count, actual=web_sec_count,
        ))

    exp_by_q, exp_dur_by_sec, exp_img_by_sec = _extract_listening_questions_from_sections(exp_active_sections)

    # Check audio duration (test-level fallback matching hydrate_test).
    web_test_dur = _to_float(
        web_test.get("full_audio_duration_seconds")
        or web_test.get("assembled_audio_duration_seconds")
    )
    if web_test_dur is not None and web_test_dur <= 0:
        web_test_dur = None

    if expected_audio_duration_s is not None and expected_audio_duration_s > 0:
        actual_total_dur = web_test_dur
        if actual_total_dur is None:
            sec_durs = [_to_float(c.get("audio_duration_seconds")) for c in web_active_contents]
            pos = [d for d in sec_durs if d is not None and d > 0]
            actual_total_dur = sum(pos) if pos else None
        if actual_total_dur is None or abs(expected_audio_duration_s - actual_total_dur) > _AUDIO_DURATION_TOLERANCE_S:
            report.mismatches.append(ReadbackMismatch(
                scope="paper", field="audio_duration_seconds", q_num=None, section_num=None,
                expected=expected_audio_duration_s, actual=actual_total_dur,
            ))
    else:
        for sec_num, exp_dur in sorted(exp_dur_by_sec.items()):
            sec_content = next(
                (c for c in web_active_contents if _to_int(c.get("section_num")) == sec_num),
                None,
            )
            web_dur = None
            if sec_content is not None:
                raw_d = _to_float(sec_content.get("audio_duration_seconds"))
                web_dur = raw_d if (raw_d is not None and raw_d > 0) else web_test_dur
            if exp_dur is None and web_dur is None:
                report.unchecked.append(ReadbackUnchecked(
                    item="audio_duration_seconds",
                    section_num=sec_num,
                    reason="Nguồn và bản web chưa ghi độ dài tiếng (> 0 giây).",
                ))
            elif exp_dur is not None and (web_dur is None or abs(exp_dur - web_dur) > _AUDIO_DURATION_TOLERANCE_S):
                report.mismatches.append(ReadbackMismatch(
                    scope="section", field="audio_duration_seconds", q_num=None, section_num=sec_num,
                    expected=exp_dur, actual=web_dur,
                ))

    # Build web question & map-image maps from active exercises.
    content_sec_map = {
        c.get("id"): _to_int(c.get("section_num")) for c in web_active_contents if c.get("section_num") is not None
    }
    for s in web_sec_meta_active:
        content_sec_map.setdefault(s.get("id"), _to_int(s.get("section_num")))

    web_content_by_sec = {content_sec_map.get(c.get("id")): c for c in web_active_contents}
    for sec in exp_active_sections:
        sec_num = _to_int(sec.get("section_num"))
        web_content = web_content_by_sec.get(sec_num)
        if web_content is None:
            continue  # its missing file is already listed as not compared
        exp_text, web_text = (
            {
                "transcript": _norm_text(c.get("transcript")),
                "dictation_segments": [
                    _norm_text(seg.get("text"))
                    for seg in ((c.get("metadata") or {}).get("dictation_segments") or [])
                ],
            }
            for c in (sec.get("content_row") or {}, web_content)
        )
        _compare_fields(exp_text, web_text, scope="section", q_num=None, section_num=sec_num,
                        mismatches=report.mismatches)

    plan_label_has_img: dict[str, bool] = {
        str(pl.get("id")): bool(pl.get("has_map_image"))
        for pl in (web_test.get("plan_label_exercises") or [])
        if pl.get("id") is not None
    }

    web_by_q: dict[int, dict[str, Any]] = {}
    web_img_by_sec: dict[int, bool] = {
        sec_num: False for sec_num in exp_img_by_sec
    }
    for ex in web_active_exercises:
        sec_num = content_sec_map.get(ex.get("content_id"))
        p = ex.get("payload") or {}
        tk = p.get("template_kind")
        meta = p.get("metadata") or {}
        has_img = bool(
            p.get("map_image_storage_path")
            or p.get("has_map_image")
            or plan_label_has_img.get(str(ex.get("id")), False)
        )
        if sec_num is not None and has_img:
            web_img_by_sec[sec_num] = True
        answers = {_to_int(a.get("q_num")): a for a in (p.get("answers") or [])}
        sols = {_to_int(k): v for k, v in (p.get("solutions") or {}).items()}
        for q in (p.get("questions") or []):
            qn = _to_int(q.get("q_num"))
            if qn is None:
                continue
            ans = answers.get(qn) or {}
            opts = meta.get("match_options") if tk in ("matching", "mcq_multi") else q.get("options")
            word_limit = parse_word_limit(
                q.get("word_limit") or meta.get("word_limit"),
                meta.get("instruction"),
                p.get("instruction"),
                q.get("instruction"),
                q.get("prompt"),
            )
            web_by_q[qn] = {
                "q_num": qn,
                "section_num": sec_num,
                "prompt": q.get("prompt") or "",
                "options": opts,
                "answer": ans.get("answer"),
                "alternatives": ans.get("alternatives") or [],
                "word_limit": word_limit,
                "solution": sols.get(qn) or {},
                "has_image": has_img,
                "shared": _shared_text(tk, p),
            }

    # Only compare sections whose exercises file was loaded (avoid false "absent" when file missing).
    missing_ex_secs = {
        u.section_num for u in report.unchecked
        if u.item == "listening_exercises" and u.section_num is not None
    }
    report.compared_questions = len(exp_by_q)

    for sec_num in sorted(exp_img_by_sec):
        if sec_num in missing_ex_secs:
            continue
        if exp_img_by_sec[sec_num] != web_img_by_sec.get(sec_num, False):
            report.mismatches.append(ReadbackMismatch(
                scope="section", field="has_image", q_num=None, section_num=sec_num,
                expected=exp_img_by_sec[sec_num], actual=web_img_by_sec.get(sec_num, False),
            ))

    for qn in sorted(set(exp_by_q) | set(web_by_q)):
        exp_q = exp_by_q.get(qn)
        web_q = web_by_q.get(qn)
        if exp_q is not None and exp_q.get("section_num") in missing_ex_secs:
            continue
        if exp_q is None:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="question_presence", q_num=qn,
                section_num=(web_q or {}).get("section_num"),
                expected="absent", actual="present",
            ))
            continue
        sec_num = exp_q.get("section_num")
        if web_q is None:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="question_presence", q_num=qn,
                section_num=sec_num, expected="present", actual="absent",
            ))
            continue

        if _norm_text(exp_q["prompt"]) != _norm_text(web_q["prompt"]):
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="prompt", q_num=qn, section_num=sec_num,
                expected=_norm_text(exp_q["prompt"]), actual=_norm_text(web_q["prompt"]),
            ))

        # One block shares its instruction and template: report a difference once.
        if exp_q["first_in_block"]:
            _compare_fields(exp_q["shared"], web_q["shared"], scope="question", q_num=qn,
                            section_num=sec_num, mismatches=report.mismatches)

        exp_opts = _norm_options(exp_q["options"])
        web_opts = _norm_options(web_q["options"])
        if exp_opts != web_opts:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="options", q_num=qn, section_num=sec_num,
                expected=exp_opts, actual=web_opts,
            ))

        _compare_answer_and_alternatives(
            q_num=qn, section_num=sec_num,
            exp_answer=exp_q["answer"], exp_alts=exp_q["alternatives"],
            act_answer=web_q["answer"], act_alts=web_q["alternatives"],
            mismatches=report.mismatches,
        )

        if exp_q["word_limit"] != web_q["word_limit"]:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="word_limit", q_num=qn, section_num=sec_num,
                expected=list(exp_q["word_limit"]), actual=list(web_q["word_limit"]),
            ))

        exp_sol = _norm_dict(exp_q["solution"])
        web_sol = _norm_dict(web_q["solution"])
        if exp_sol != web_sol:
            report.mismatches.append(ReadbackMismatch(
                scope="question", field="explanation", q_num=qn, section_num=sec_num,
                expected=exp_sol, actual=web_sol,
            ))

    return report
