"""Tests for Mục 786 · D-983 (QUIZ-IMPORT-SILENT-ACCEPT-1)."""

from __future__ import annotations

import pytest

from services.quiz_import import import_quiz_file


def _bank(body: str, *, eol: str = "\n") -> str:
    text = (
        "---\nkind: quiz\ncode: T\nskill_area: grammar\nrequire_production_to_master: false\n"
        "require_distinct_skill: false\nprovisional_on_single_mcq: false\n---\n\n---\nid: Q1\nheadword: w\n"
        f"type: mcq\nskill: s\nprompt: P\n{body}\n---\n"
    )
    return text.replace("\n", eol) if eol != "\n" else text


def _errs(body: str, *, eol: str = "\n") -> list[tuple[str, str]]:
    return [
        (e["field"], e["message"])
        for e in import_quiz_file(_bank(body, eol=eol), dry_run=True)["validation_errors"]
    ]


@pytest.mark.parametrize(
    "body",
    [
        'input: choice\noptions: ["Yes", "No"]\nanswer: 0',
        "input: choice\noptions: [1, 2, 10]\nanswer: 0",
        "input: choice\noptions: [Go, go]\nanswer: 0",
        "input: choice\noptions:\n  - in\n  - 'on'\nanswer: 0",
        'input: text\naccept: ["no", "9:30"]',
        "input: boolean\nanswer: yes",
        'input: choice\noptions: ["(no article)", "a"]\nanswer: 0',
    ],
)
def test_ok(body: str):
    assert _errs(body) == []


@pytest.mark.parametrize(
    "body,part",
    [
        ("input: choice\noptions: [Yes, No]\nanswer: 0", "bị đọc thành"),
        ("input: choice\noptions: [in, on]\nanswer: 0", "bị đọc thành"),
        ("input: text\naccept: [no]", "bị đọc thành"),
        ("input: text\naccept: [9:30]", "bị đọc thành"),
        ("input: text\naccept: [1.50]", "bị đọc thành"),
        ("input: text\naccept: ['']", "đang trống"),
        ("input: text\naccept: [a, null]", "bị đọc thành"),
        ("input: choice\noptions: [a, '', b]\nanswer: 0", "đang trống"),
        ("input: choice\noptions: [go, went, go]\nanswer: 0", "giống hệt nhau"),
        ("input: choice\noptions: [a, b]\nanswer: 0\nhint: no", "bị đọc thành"),
    ],
)
def test_bad(body: str, part: str):
    errors = _errs(body)
    assert any(part in m for _, m in errors), errors


def test_indented_dashes_in_explain_does_not_break_block():
    body = (
        "input: choice\n"
        "options: [alpha, beta]\n"
        "answer: 0\n"
        "explain: |\n"
        "  Line one.\n"
        "  ---\n"
        "  Line two."
    )
    assert _errs(body) == []


def test_unquoted_date_reports_date_time_message():
    errors = _errs("input: text\naccept: [2024-01-01]")
    assert any("bị đọc thành ngày giờ" in m for _, m in errors), errors


def test_option_with_colon_reports_group_error():
    errors = _errs("input: choice\noptions:\n  - Yes: I do\n  - No\nanswer: 0")
    assert any("bị đọc thành một nhóm" in m for _, m in errors), errors


def test_crlf_file_line_endings():
    assert _errs('input: choice\noptions: ["Yes", "No"]\nanswer: 0', eol="\r\n") == []
    errors = _errs("input: choice\noptions: [Yes, No]\nanswer: 0", eol="\r\n")
    assert any("bị đọc thành" in m for _, m in errors), errors


@pytest.mark.parametrize(
    "answer_literal,expected_bool",
    [
        ("true", True),
        ("false", False),
    ],
)
def test_boolean_true_false_allowed_unchanged_for_c5_adv(answer_literal: str, expected_bool: bool):
    """D-1166 (00:10 25/12): C5-ADV ghi Đúng/Sai là true/false (90 câu) — không chặn, không đổi dạng."""
    from services.quiz_import import _written_scalars, validate_text_values

    chunk = f"---\nid: Q1\nheadword: w\ntype: mcq\nskill: s\nprompt: P\ninput: boolean\nanswer: {answer_literal}\n---\n"
    res = import_quiz_file(_bank(f"input: boolean\nanswer: {answer_literal}"), dry_run=True)
    assert res["validation_errors"] == []
    assert validate_text_values({"input": "boolean", "answer": expected_bool}, _written_scalars(chunk)) == []
    assert _written_scalars(chunk)["answer"] == answer_literal
    assert _errs(f'input: text\naccept: ["{answer_literal}"]') == []
