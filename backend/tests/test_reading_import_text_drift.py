"""Nhập đề Reading: YAML đổi chữ của tác giả thì phải báo, không lưu im lặng.

`9:30` thành 570, `1.50` thành 1.5, `no` thành False: học viên gõ đúng đáp án
trong bài vẫn bị chấm sai, và trang nhập từng báo "hợp lệ".
"""

from __future__ import annotations

import pytest

from services.content_import_service import (
    build_reading_question_payloads, parse_markdown_with_frontmatter, parse_reading_passage,
    parse_reading_test, validate_content, validate_reading_passage, validate_reading_test,
)
from services.listening_test_grader import normalize_answer


def _question(**over) -> str:
    fields = {"q_num": "1", "question_type": "short_answer", "prompt": '"When does it open?"',
              "answer": '"9:30"', "skill_tag": "detail", **over}
    lines = [f"{key}: {value}" for key, value in fields.items()]
    return "  - " + "\n    ".join(lines)


def _passage(question: str, *, kind="reading_passage_l1", extra="") -> str:
    focus = "skill_focus: detail\n" if kind == "reading_skill_exercise" else ""
    return (f"---\ncontent_type: {kind}\ntitle: A museum\n{focus}{extra}questions:\n{question}\n---\n\nBody text.\n")


def _test(question: str) -> str:
    nested = "\n".join("    " + line for line in question.splitlines())
    return ("---\ncontent_type: reading_full_test\ntest_id: AVR-READ-001\ntitle: A test\npassage_count: 1\n"
            "total_questions: 1\npassages:\n  - passage_order: 1\n    slug: a-museum\n    title: A museum\n"
            f"    body_markdown: Body text.\n    questions:\n{nested}\n---\n")


def _errors(question: str) -> list[list[dict]]:
    """Cùng một câu hỏi qua cả ba đường nhập L1, L2, L3."""
    return [
        validate_reading_passage(parse_reading_passage(_passage(question))),
        validate_reading_passage(parse_reading_passage(_passage(question, kind="reading_skill_exercise"))),
        validate_reading_test(parse_reading_test(_test(question))),
    ]


@pytest.mark.parametrize("written, stored", [
    ("9:30", "570"), ("1.50", "1.5"), ("no", "False"), ("on", "True"),
    ("0123", "83"), ("2024-01-05", "2024-01-05"),
])
def test_an_answer_yaml_changed_is_refused_on_every_import_path(written, stored):
    for errors in _errors(_question(answer=written)):
        assert len(errors) == 1, errors
        message = errors[0]["message"]
        assert "Câu 1: 'answer'" in message
        assert f"viết là {written} nhưng bị đọc thành {stored}" in message
        assert f'"{written}"' in message


@pytest.mark.parametrize("written", ['"9:30"', '"no"', '"1.50"', "1990", "3.5", "-4", "museum", "'on'"])
def test_an_answer_kept_as_written_is_accepted_and_graded(written):
    for errors in _errors(_question(answer=written)):
        assert errors == []
    rows = build_reading_question_payloads(
        parse_reading_passage(_passage(_question(answer=written))).questions, "p1")
    assert normalize_answer(str(rows[0]["answer"]["answer"])) == normalize_answer(written.strip("\"'"))


@pytest.mark.parametrize("over, where", [
    ({"alternatives": '["9.30", 9:30]'}, "alternatives, ô thứ 2"),
    ({"alternatives": "[null]"}, "alternatives, ô thứ 1"),
    ({"prompt": "yes"}, "prompt"),
    ({"explanation": "12:00"}, "explanation"),
])
def test_every_text_cell_names_its_place(over, where):
    for errors in _errors(_question(**over)):
        assert len(errors) == 1, errors
        assert f"'{where}'" in errors[0]["message"]


def test_option_text():
    question = _question(question_type="mcq_single", answer="A",
                         options="[{label: A, text: No}, {label: B, text: 9:30}, {label: C, text: 1990}]")
    for errors in _errors(question):
        assert [e["message"].split("'")[1] for e in errors] == [
            "options, ô thứ 1, text", "options, ô thứ 2, text"]


def test_glossary_term():
    text = _passage(_question(), extra="glossary:\n  - {term: Yes, definition: vâng}\n")
    errors = validate_reading_passage(parse_reading_passage(text))
    assert [(e["field"], "'term'" in e["message"]) for e in errors] == [("glossary", True)]


@pytest.mark.parametrize("value, ok", [("true", True), ("false", True), ('"false"', False), ('"true"', False), ("1", False)])
def test_published_must_be_a_real_boolean(value, ok):
    line = f"published: {value}\n"
    tip = f"---\ncontent_type: tip\ntitle: Mẹo\ntask_type: both\n{line}---\n\nNội dung.\n"
    results = [
        validate_reading_passage(parse_reading_passage(_passage(_question(), extra=line))),
        validate_reading_test(parse_reading_test(_test(_question()).replace("passages:\n", line + "passages:\n", 1))),
        validate_content(parse_markdown_with_frontmatter(tip)),
    ]
    for errors in results:
        assert [e["field"] for e in errors] == ([] if ok else ["published"])


def test_an_empty_optional_cell_is_not_a_drift():
    for errors in _errors(_question(explanation="null")):
        assert errors == []
    for errors in _errors(_question(answer="null")):
        assert len(errors) == 1 and "thiếu 'answer'" in errors[0]["message"]


@pytest.mark.parametrize("over, where", [
    ({"template": "{headers: [Day, Time], rows: [[Mon, 9:30], [Tue, 1990]]}"}, "template.rows, ô thứ 1, ô thứ 2"),
    ({"solution": "{band: 5.5, steps: [Tìm giờ, 12:00]}"}, "solution.steps, ô thứ 2"),
])
def test_table_and_solution_cells(over, where):
    for errors in _errors(_question(**over)):
        assert [e["message"].split("'")[1] for e in errors] == [where]


def test_plain_template_flags_and_numbers_are_accepted():
    for errors in _errors(_question(template="{choose: 2, shuffle: true, heading: Museum, note: null}")):
        assert errors == []
