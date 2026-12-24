"""SERVERCHECK-0108 T002: Python parity runner for ``quiz_grader_parity.json``."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from services.quiz_answer_grader import (
    grade_quiz_answer,
    normalize_text,
    quiz_answer_word_count,
    quiz_text_match_eligible,
)

_FIXTURE = json.loads(
    (Path(__file__).parent / "fixtures" / "quiz_grader_parity.json").read_text(encoding="utf-8")
)


@pytest.mark.parametrize("case", _FIXTURE["normalize"], ids=lambda c: c["name"])
def test_normalize_text_parity(case):
    assert normalize_text(case["input"]) == case["expected"]


@pytest.mark.parametrize("case", _FIXTURE["cases"], ids=lambda c: c["name"])
def test_grade_quiz_answer_parity(case):
    result = grade_quiz_answer(
        case["question"],
        case["answer_given"],
        case.get("text_match_mode"),
    )
    assert result["is_correct"] is case["expected_correct"]
    assert result["corrected"] == case["expected_corrected"]


@pytest.mark.parametrize("case", _FIXTURE["documented_divergences"], ids=lambda c: c["name"])
def test_grade_quiz_answer_documented_divergences(case):
    result = grade_quiz_answer(
        case["question"],
        case["answer_given"],
        case.get("text_match_mode"),
    )
    assert result["is_correct"] is case["server_expected_correct"]


def test_case_sensitive_flag_is_ignored_server_side():
    q = {"input": "text", "type": "gap_text", "accept": ["London"], "case_sensitive": True}
    assert grade_quiz_answer(q, "london") == {"is_correct": True, "corrected": None}


def test_boolean_blank_grades_false_even_for_zero_key():
    q = {"input": "boolean", "type": "tf", "answer": 0}
    assert grade_quiz_answer(q, "") == {"is_correct": False, "corrected": None}
    assert grade_quiz_answer(q, "false") == {"is_correct": True, "corrected": None}


def test_derived_fields_word_count_and_eligibility():
    assert quiz_answer_word_count({"input": "text", "accept": ["go away", "run out"]}) == 2
    assert quiz_answer_word_count({"input": "text", "accept": ["go away", "leave"]}) is None
    assert quiz_answer_word_count({"input": "choice", "accept": ["a"]}) is None

    assert quiz_text_match_eligible({"input": "text", "type": "gap_text", "accept": ["hello"]}) is True
    assert quiz_text_match_eligible({"input": "text", "type": "spelling", "accept": ["hello"]}) is True
    assert quiz_text_match_eligible({"input": "text", "type": "missing_letters", "accept": ["hello"]}) is True
    assert quiz_text_match_eligible({"input": "text", "type": "other", "accept": ["hello"]}) is False
    assert quiz_text_match_eligible({"input": "text", "type": "gap_text", "accept": ["   "]}) is False
    assert quiz_text_match_eligible({"input": "text", "type": "gap_text", "accept": []}) is False
    assert quiz_text_match_eligible({"input": "choice", "type": "gap_text", "accept": ["hello"]}) is False
