"""Mục 575 (D-680): the /tests page tells a retake exam apart and says how long
results usually take, only while that is still true."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from services import student_tests as stt
from tests.test_mock_exam_learner_audience import _learner_flag
from tests.test_mock_exam_workflow import (  # noqa: F401 — fixtures
    _seed_exam,
    _seed_retake,
    fake_db,
    svc,
)

# 00:30 on 20 December in Vietnam, still 19 December in UTC.
SAT_AT = datetime(2026, 12, 19, 17, 30, tzinfo=timezone.utc)


@pytest.fixture()
def learner(fake_db, svc, monkeypatch):  # noqa: F811
    _learner_flag(monkeypatch, False)
    return str(uuid4())


def _sit(fake, exam, user_id, *, status="lrw_submitted", **stamps):
    row = {
        "id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": user_id, "status": status,
        "assigned_skills": None, "writing_not_applicable_at": None,
        "created_at": (SAT_AT - timedelta(days=9)).isoformat(),
        "listening_submitted_at": None, "reading_submitted_at": None,
        "writing_submitted_at": SAT_AT.isoformat(), "speaking_completed_at": None, **stamps,
    }
    fake.seed("mock_exam_sittings", row)
    return row


def _clock(monkeypatch, now: datetime):
    monkeypatch.setattr(stt, "_now", lambda: now)


def _row(fake, user_id):
    rows = stt.build_assigned_exams(fake, user_id)
    assert len(rows) == 1
    return rows[0]


def _vn(day: int, hour: int = 12) -> datetime:
    return datetime(2026, 12, day, hour, tzinfo=timezone(timedelta(hours=7)))


def test_a_retake_exam_is_marked_before_during_and_after(fake_db, learner):  # noqa: F811
    exam = _seed_retake(fake_db, learner, ["writing"])
    assert _row(fake_db, learner)["is_retake"] is True
    sitting = _sit(fake_db, exam, learner, status="lrw_in_progress", assigned_skills=["writing"])
    assert _row(fake_db, learner)["is_retake"] is True
    sitting["status"] = "lrw_submitted"
    assert _row(fake_db, learner)["is_retake"] is True


def test_an_ordinary_exam_is_not_marked(fake_db, learner):  # noqa: F811
    _sit(fake_db, _seed_exam(fake_db), learner)
    assert _row(fake_db, learner)["is_retake"] is False


@pytest.mark.parametrize("now, expected", [
    (_vn(20), 3),                 # the day it was sat
    (_vn(23, 0), 3),
    (_vn(23, 23), 3),             # exactly N days after the exam day, to the end of that day
    (_vn(24, 0), None),           # later than promised: say nothing
    (_vn(30), None),
])
def test_the_usual_wait_is_given_until_it_has_passed(fake_db, learner, monkeypatch, now, expected):  # noqa: F811
    exam = _seed_exam(fake_db)
    exam["review_sla_days"] = 3
    _sit(fake_db, exam, learner)
    _clock(monkeypatch, now)
    row = _row(fake_db, learner)
    assert row["state"] == "submitted"
    assert row["result_wait_days"] == expected


def test_the_exam_day_is_the_last_part_handed_in(fake_db, learner, monkeypatch):  # noqa: F811
    exam = _seed_exam(fake_db)
    exam["review_sla_days"] = 2
    _sit(fake_db, exam, learner, writing_submitted_at="2026-12-10T03:00:00+00:00",
         speaking_completed_at="2026-12-15T03:00:00+00:00")
    _clock(monkeypatch, _vn(17))
    assert _row(fake_db, learner)["result_wait_days"] == 2


@pytest.mark.parametrize("days", [None, 0, -1])
def test_no_number_set_for_the_exam_means_no_number_shown(fake_db, learner, monkeypatch, days):  # noqa: F811
    exam = _seed_exam(fake_db)
    exam["review_sla_days"] = days
    _sit(fake_db, exam, learner)
    _clock(monkeypatch, _vn(20))
    assert _row(fake_db, learner)["result_wait_days"] is None


def test_open_and_released_exams_carry_no_wait(fake_db, learner, monkeypatch):  # noqa: F811
    exam = _seed_retake(fake_db, learner, ["writing"])
    exam["review_sla_days"] = 3
    _clock(monkeypatch, _vn(20))
    assert _row(fake_db, learner)["result_wait_days"] is None
    _sit(fake_db, exam, learner, status="released")
    row = _row(fake_db, learner)
    assert (row["state"], row["result_wait_days"]) == ("released", None)


def test_the_route_sends_both_fields(fake_db, learner, monkeypatch):  # noqa: F811
    from routers import student_home
    from services import activation_gate

    exam = _seed_retake(fake_db, learner, ["writing"])
    exam["review_sla_days"] = 3
    _sit(fake_db, exam, learner, assigned_skills=["writing"])
    _clock(monkeypatch, _vn(20))
    monkeypatch.setattr(stt, "_credits_for", lambda _u: None)
    monkeypatch.setattr(stt, "build_results", lambda *_a: {"results": [], "results_next_cursor": None})
    app = FastAPI()
    app.include_router(student_home.router)

    async def _user(_authorization):
        return {"id": learner, "email": "a@x.test", "user_metadata": {}}

    async def _true(*_a, **_k):
        return True

    monkeypatch.setattr(student_home, "get_supabase_user", _user)
    monkeypatch.setattr(activation_gate, "aaccount_is_active", _true)
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: fake_db)
    res = TestClient(app).get("/api/student/tests", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    [row] = res.json()["assigned_exams"]
    assert (row["is_retake"], row["result_wait_days"], row["skills"]) == (True, 3, ["writing"])
