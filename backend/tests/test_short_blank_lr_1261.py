"""Mục 1261 · Commit 1 (D-1654): short blank Listening and Reading both report no_answers.

TESTPOLICY-0057 compliant: exercises real `mock_exam_service.lr_skill_states` over FakeSupabase.
"""
from __future__ import annotations

from uuid import uuid4

import pytest

from tests.test_mock_exam_workflow import FakeSupabase


@pytest.fixture
def fake_db(monkeypatch):
    fake = FakeSupabase()
    monkeypatch.setattr("services.mock_exam_service.supabase_admin", fake)
    return fake


@pytest.fixture
def svc():
    from services import mock_exam_service
    return mock_exam_service


def _seed_lr_sitting(fake, *, l_details, r_details, l_band=None, r_band=None):
    lid, rid = str(uuid4()), str(uuid4())
    fake.seed("listening_test_attempts", {
        "id": lid, "score": 0, "band_estimate": l_band, "grading_details": l_details,
    })
    fake.seed("reading_test_attempts", {
        "id": rid, "test_id": str(uuid4()), "score": 0, "band_estimate": r_band, "grading_details": r_details,
    })
    return {
        "listening_attempt_id": lid,
        "reading_attempt_id": rid,
        "assigned_skills": ["listening", "reading"],
    }


def _short_scored(count: int, answered_count: int) -> list[dict]:
    return [
        {"q_num": i, "user_answer": "a" if i <= answered_count else "", "correct": i <= answered_count, "score_mode": "scored"}
        for i in range(1, count + 1)
    ]


def test_short_blank_listening_and_reading_both_no_answers(fake_db, svc):
    sitting = _seed_lr_sitting(
        fake_db,
        l_details=_short_scored(10, 0),
        r_details=_short_scored(13, 0),
    )
    states = {r["skill"]: r for r in svc.lr_skill_states(sitting)}
    assert states["listening"]["state"] == "no_answers"
    assert states["listening"]["answered"] == 0
    assert states["reading"]["state"] == "no_answers"
    assert states["reading"]["answered"] == 0


def test_short_with_one_answer_both_no_band(fake_db, svc):
    sitting = _seed_lr_sitting(
        fake_db,
        l_details=_short_scored(10, 1),
        r_details=_short_scored(13, 1),
    )
    states = {r["skill"]: r for r in svc.lr_skill_states(sitting)}
    assert states["listening"]["state"] == "no_band"
    assert states["listening"]["answered"] == 1
    assert states["reading"]["state"] == "no_band"
    assert states["reading"]["answered"] == 1


def test_listening_self_check_only_and_mixed_states_preserved(fake_db, svc):
    self_check = [{"q_num": 1, "user_answer": "", "self_check": True}]
    mixed = [
        {"q_num": 1, "user_answer": "", "self_check": False},
        {"q_num": 2, "user_answer": "", "self_check": True},
    ]
    s1 = _seed_lr_sitting(fake_db, l_details=self_check, r_details=_short_scored(13, 0))
    s2 = _seed_lr_sitting(fake_db, l_details=mixed, r_details=_short_scored(13, 0))
    assert {r["skill"]: r["state"] for r in svc.lr_skill_states(s1)}["listening"] == "self_check_only"
    assert {r["skill"]: r["state"] for r in svc.lr_skill_states(s2)}["listening"] == "mixed_no_band"
