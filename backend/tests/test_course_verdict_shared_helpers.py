"""Unit tests for shared helpers extracted from course_verdict (LESSONREPORT-0043 T001)."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest
from fastapi import HTTPException

from services import quiz_service


def test_course_bank_key_fingerprint_matches_legacy_hardcoded_value():
    # Hardcoded from the pre-extraction expression on sorted(key.items()):
    # "Q1:3|Q10:0|Q2:1" -> hashlib.sha256(...).hexdigest()[:12] == "b1cd48ac4ac5".
    key = {
        "Q2": {"qid": "Q2", "answer": 1},
        "Q1": {"qid": "Q1", "answer": 3},
        "Q10": {"qid": "Q10", "answer": 0},
    }
    fp = quiz_service.course_bank_key_fingerprint(key)
    assert fp == "b1cd48ac4ac5"
    assert len(fp) == 12


def test_select_first_quiz_answers_keeps_earliest_server_timestamp():
    key = {"Q1": {"qid": "Q1", "answer": 1}, "Q2": {"qid": "Q2", "answer": 2}}
    att = [
        {"qid": "Q1", "answer_given": 1, "created_at": "2026-12-01T10:05:00+00:00"},
        {"qid": "Q1", "answer_given": 0, "created_at": "2026-12-01T10:01:00+00:00"},
        {"qid": "Q2", "answer_given": 2, "created_at": "2026-12-01T10:02:00+00:00"},
    ]
    seen = quiz_service.select_first_quiz_answers(
        att, key=key, known_non_quiz=set(),
    )
    assert set(seen) == {"Q1", "Q2"}
    assert seen["Q1"]["answer_given"] == 0
    assert seen["Q2"]["answer_given"] == 2


def test_select_first_quiz_answers_drops_attempts_after_or_missing_cutoff_timestamp():
    key = {"Q1": {"qid": "Q1", "answer": 1}, "Q2": {"qid": "Q2", "answer": 2}}
    cutoff = datetime(2026, 12, 1, 10, 0, 0, tzinfo=timezone.utc)
    att = [
        {"qid": "Q1", "answer_given": 1, "created_at": "2026-12-01T10:00:00+00:00"},
        {"qid": "Q2", "answer_given": 2, "created_at": "2026-12-01T10:00:01+00:00"},
        {"qid": "Q2", "answer_given": 2, "created_at": None},
    ]
    seen = quiz_service.select_first_quiz_answers(
        att, key=key, known_non_quiz=set(), cutoff=cutoff,
    )
    assert list(seen) == ["Q1"]


def test_select_first_quiz_answers_skips_known_non_quiz_and_rejects_foreign_qid():
    key = {"Q1": {"qid": "Q1", "answer": 1}}
    seen = quiz_service.select_first_quiz_answers(
        [
            {"qid": "SUP-1", "answer_given": 0, "created_at": "2026-12-01T10:00:00+00:00"},
            {"qid": "Q1", "answer_given": 1, "created_at": "2026-12-01T10:01:00+00:00"},
        ],
        key=key,
        known_non_quiz={"SUP-1"},
    )
    assert list(seen) == ["Q1"]

    with pytest.raises(HTTPException) as caught:
        quiz_service.select_first_quiz_answers(
            [{"qid": "FOREIGN-99", "answer_given": 0, "created_at": "2026-12-01T10:00:00+00:00"}],
            key=key,
            known_non_quiz={"SUP-1"},
        )
    assert caught.value.status_code == 422
    assert caught.value.detail == "Có lượt làm không thuộc bộ đề này"
