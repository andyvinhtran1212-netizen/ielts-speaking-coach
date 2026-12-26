"""READING-CONTENT-VALIDATE-INTERNAL-TAGS-1 (#423 / D-459) tests."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient
import pytest

from services import reading_explanation_lint as lint
from services.content_import_service import validate_reading_questions


def _base_question(**overrides) -> dict:
    q = {
        "q_num": 1,
        "question_type": "true_false_not_given",
        "prompt": "John's theory doesn't apply here.",
        "answer": "TRUE",
        "skill_tag": "detail",
        "explanation": "Đoạn 1 xác nhận giả thuyết của John's team don't contradict the data.",
    }
    q.update(overrides)
    return q


@pytest.mark.parametrize(
    "bad_text,expected",
    [
        ("Đáp án B sai (out-of-scope).", ["(out-of-scope)"]),
        ("Đáp án C chỉ là (lexical-overlap).", ["(lexical-overlap)"]),
        ("Đáp án D là (half-correct).", ["(half-correct)"]),
        ("Ghi chú ''cụm này'' chưa sửa.", ["''"]),
        ("Ghi chú \u2019\u2019cụm này\u2019\u2019 chưa sửa.", ["\u2019\u2019"]),
        (
            "Vừa (out-of-scope) vừa (half-correct) và ''lỗi''.",
            ["(out-of-scope)", "(half-correct)", "''"],
        ),
    ],
)
def test_find_internal_markup_catches_tags_and_doubled_quotes(bad_text: str, expected: list[str]):
    assert lint.find_internal_markup(bad_text) == expected


@pytest.mark.parametrize(
    "clean_text",
    [
        "",
        None,
        "John's answer doesn't match and don't confuse it with 'option B'.",
        "John\u2019s answer doesn\u2019t match \u2018quoted\u2019 text.",
        "This claim is (in-scope) and matches paragraph 2.",
        "Case-sensitive check: (OUT-OF-SCOPE) and out-of-scope without parens.",
    ],
)
def test_find_internal_markup_allows_apostrophes_and_clean_prose(clean_text):
    assert lint.find_internal_markup(clean_text) == []


def test_internal_tags_constant_has_exact_three_parenthesized_tags():
    assert lint.INTERNAL_TAGS == (
        "(out-of-scope)",
        "(lexical-overlap)",
        "(half-correct)",
    )


@pytest.mark.parametrize(
    "token",
    ["(out-of-scope)", "(lexical-overlap)", "(half-correct)", "''", "\u2019\u2019"],
)
def test_validate_reading_questions_blocks_explanation_markup(token: str):
    q = _base_question(q_num=7, explanation=f"Sai vì {token} trong đoạn 2.")
    errs = validate_reading_questions([q])
    assert len(errs) == 1
    assert errs[0]["field"] == "questions"
    assert "Câu 7" in errs[0]["message"]
    assert "'explanation'" in errs[0]["message"]
    assert token in errs[0]["message"]


@pytest.mark.parametrize(
    "solution,expected_field,expected_token",
    [
        (
            {"steps": ["Bước 1 hợp lệ", "Bước 2 (out-of-scope)"]},
            "solution.steps[1]",
            "(out-of-scope)",
        ),
        (
            {"trap_analysis": "Bẫy (lexical-overlap) với câu 1."},
            "solution.trap_analysis",
            "(lexical-overlap)",
        ),
        (
            {"tips": "Đừng chọn bẫy (half-correct)."},
            "solution.tips",
            "(half-correct)",
        ),
        (
            {"paraphrase": "Từ khoá ''gốc'' đổi thành đồng nghĩa."},
            "solution.paraphrase",
            "''",
        ),
        (
            {
                "solution_steps": [
                    {
                        "action": "eliminate",
                        "instruction_vi": "Loại B vì \u2019\u2019lệch ý\u2019\u2019.",
                    }
                ]
            },
            "solution.solution_steps[0].instruction_vi",
            "\u2019\u2019",
        ),
    ],
)
def test_validate_reading_questions_blocks_solution_string_fields(
    solution: dict, expected_field: str, expected_token: str
):
    q = _base_question(q_num=3, solution=solution)
    errs = validate_reading_questions([q])
    assert len(errs) == 1
    assert errs[0]["field"] == "questions"
    assert "Câu 3" in errs[0]["message"]
    assert f"'{expected_field}'" in errs[0]["message"]
    assert expected_token in errs[0]["message"]


def test_validate_reading_questions_allows_clean_apostrophes_and_in_scope():
    q = _base_question(
        q_num=2,
        explanation="John's idea don't conflict; detail is (in-scope).",
        solution={
            "steps": ["Check John's quote in paragraph 1."],
            "trap_analysis": "Learners often think it don't match, John\u2019s note clarifies it.",
            "tips": "Focus on 'exact match' wording.",
            "paraphrase": "won't → will not",
        },
    )
    assert validate_reading_questions([q]) == []


def test_import_dry_run_reports_internal_tags_in_explanation_and_solution():
    from main import app
    from routers import admin_reading

    md = """---
content_type: reading_passage_l1
title: Sample Passage
slug: sample-passage-lint-test
difficulty_level: intermediate
topic_tags: [science]
estimated_minutes: 5
published: false
questions:
  - q_num: 1
    question_type: true_false_not_given
    prompt: John's hypothesis holds.
    answer: "TRUE"
    skill_tag: detail
    explanation: Sai vì (out-of-scope).
    solution:
      trap_analysis: Lặp từ ''gốc'' ở đoạn 1.
---
Body paragraph with enough text for a valid passage.
"""
    db = MagicMock()
    admin_user = {"id": "00000000-0000-0000-0000-00000000aaaa", "email": "admin@x"}
    with (
        patch.object(admin_reading, "require_admin", new=AsyncMock(return_value=admin_user)),
        patch.object(admin_reading, "supabase_admin", db),
    ):
        resp = TestClient(app).post(
            "/admin/reading/content/import?dry_run=true",
            files={"file": ("lint-test.md", md.encode("utf-8"), "text/markdown")},
            headers={"Authorization": "Bearer fake.admin.jwt"},
        )
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["dry_run"] is True
    assert body["committed_id"] is None
    messages = " ".join(str(item) for item in body.get("validation_errors", []))
    assert "(out-of-scope)" in messages
    assert "explanation" in messages
    assert "solution.trap_analysis" in messages
    assert "''" in messages
    # Dry-run may perform read-only duplicate checks, never writes.
    write_verbs = {"insert", "update", "upsert", "delete"}
    write_calls = [
        call for call in db.mock_calls
        if any(part in write_verbs for part in call[0].split("."))
    ]
    assert write_calls == []
