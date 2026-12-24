"""Mục 772 (D-960): LISTENING-DRILL-KEY-GATE-1 behavioral tests."""

from __future__ import annotations

import json
from pathlib import Path

from services import listening_drill_import as ldi


def _base_drill(block: dict) -> dict:
    return {
        "test_id": "DRILL-GATE-1",
        "title": "Drill gate fixture",
        "sections": [{"section_number": 1, "question_blocks": [block]}],
    }


def test_missing_answer_empty_answer_extra_answer_duplicate_q_and_outside_option():
    # Two questions, one answer -> Q2 missing answer
    r_missing = ldi.parse_drill(_base_drill({
        "block_id": "b1",
        "render": "short_answer",
        "questions": [{"qnum": 1, "stem": "First?"}, {"qnum": 2, "stem": "Second?"}],
        "answers": [{"qnum": 1, "answer": "yes"}],
    }))
    assert any("Q2" in e and "thiếu đáp án" in e for e in r_missing.errors)

    # Empty answer -> error naming Q1
    r_empty = ldi.parse_drill(_base_drill({
        "block_id": "b1",
        "render": "short_answer",
        "questions": [{"qnum": 1, "stem": "First?"}],
        "answers": [{"qnum": 1, "answer": "   "}],
    }))
    assert any("Q1" in e and "rỗng" in e for e in r_empty.errors)

    # Extra answer Q2 without question
    r_extra = ldi.parse_drill(_base_drill({
        "block_id": "b1",
        "render": "short_answer",
        "questions": [{"qnum": 1, "stem": "First?"}],
        "answers": [{"qnum": 1, "answer": "yes"}, {"qnum": 2, "answer": "no"}],
    }))
    assert any("Q2" in e and "không có câu hỏi" in e for e in r_extra.errors)

    # Duplicate question number 1 and duplicate answer number 1
    r_dup = ldi.parse_drill(_base_drill({
        "block_id": "b1",
        "render": "short_answer",
        "questions": [{"qnum": 1, "stem": "A?"}, {"qnum": 1, "stem": "B?"}],
        "answers": [{"qnum": 1, "answer": "x"}, {"qnum": 1, "answer": "y"}],
    }))
    assert any("Q1" in e and "trùng số câu" in e for e in r_dup.errors)
    assert any("Q1" in e and "trùng số đáp án" in e for e in r_dup.errors)

    # MCQ with only option A but answer D
    r_outside = ldi.parse_drill(_base_drill({
        "block_id": "b1",
        "render": "mcq",
        "questions": [{"qnum": 1, "stem": "Pick?", "options": [{"letter": "A", "text": "Only A"}]}],
        "answers": [{"qnum": 1, "answer": "D"}],
    }))
    assert any("Q1" in e and "ngoài danh sách lựa chọn" in e for e in r_outside.errors)


def test_table_and_summary_slot_cases_never_block():
    # Missing slot -> warning only, zero errors
    r_miss_table = ldi.parse_drill(_base_drill({
        "block_id": "t1",
        "render": "table",
        "columns": ["Item", "Cost"],
        "rows": [["Room", "£50"]],
        "questions": [{"qnum": 1, "question": "Cost"}],
        "answers": [{"qnum": 1, "answer": "50"}],
    }))
    assert r_miss_table.errors == []
    assert any("Q1" in w and "bảng" in w for w in r_miss_table.warnings)

    # Inline "£{Q1} per day" and header slot -> zero errors, zero missing-slot warnings
    r_inline = ldi.parse_drill(_base_drill({
        "block_id": "t2",
        "render": "table",
        "columns": ["Item", "Rate {Q2}"],
        "rows": [["Room", "£{Q1} per day"]],
        "questions": [{"qnum": 1, "question": "Rate"}, {"qnum": 2, "question": "Unit"}],
        "answers": [{"qnum": 1, "answer": "50"}, {"qnum": 2, "answer": "daily"}],
    }))
    assert r_inline.errors == []
    assert not [w for w in r_inline.warnings if "bảng" in w]

    # Summary "(1) ..." -> zero errors, zero missing-slot warnings
    r_sum = ldi.parse_drill(_base_drill({
        "block_id": "s1",
        "render": "summary",
        "summary_text": "The trip takes (1) … days.",
        "questions": [{"qnum": 1, "sentence": "trip"}],
        "answers": [{"qnum": 1, "answer": "three"}],
    }))
    assert r_sum.errors == []
    assert not [w for w in r_sum.warnings if "tóm tắt" in w]


def test_unparseable_qnum_zero_questions_and_choose_two_pass():
    r_bad_q = ldi.parse_drill(_base_drill({
        "block_id": "b1",
        "render": "short_answer",
        "questions": [{"qnum": "abc", "stem": "Bad?"}],
        "answers": [{"qnum": "", "answer": "x"}],
    }))
    assert any("không đọc được số câu" in e and "câu hỏi" in e for e in r_bad_q.errors)
    assert any("không đọc được số câu" in e and "đáp án" in e for e in r_bad_q.errors)
    assert any("không có câu hỏi" in e for e in r_bad_q.errors)

    r_choose2 = ldi.parse_drill(_base_drill({
        "block_id": "m1",
        "render": "mcq_multi",
        "select": 2,
        "qnums": [1, 2],
        "prompt": "Choose two",
        "options": [
            {"letter": "A", "text": "a"},
            {"letter": "B", "text": "b"},
            {"letter": "C", "text": "c"},
            {"letter": "D", "text": "d"},
        ],
        "answers": [
            {"qnum": 1, "answer": "A, D"},
            {"qnum": 2, "answer": "A, D"},
        ],
    }))
    assert r_choose2.errors == []


def test_all_repo_drill_jsons_pass_without_errors():
    repo_root = Path(__file__).resolve().parent.parent.parent
    source_files = []
    for root_name in ("backend", "data"):
        root = repo_root / root_name
        if not root.exists():
            continue
        for path in sorted(root.rglob("*.json")):
            if "node_modules" in path.parts:
                continue
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except Exception:
                continue
            if (
                isinstance(data, dict)
                and isinstance(data.get("sections"), list)
                and data["sections"]
                and isinstance(data["sections"][0], dict)
                and "question_blocks" in data["sections"][0]
            ):
                source_files.append((path, data))
    assert len(source_files) == 11
    for path, data in source_files:
        res = ldi.parse_drill(data)
        assert res.errors == [], f"{path.name}: {res.errors}"
