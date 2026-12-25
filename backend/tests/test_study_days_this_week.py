"""LEARNERCORE-0063 FR-090: `summary.study_days_this_week` of GET /sessions/stats.

Study days of the current Vietnam week (Monday 00:00 to now), on the same set of days as
`current_streak`. A source that cannot be read makes the count null, never lower.
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import sessions as sessions_router
from services import study_day
from test_study_day_vn_streak_quota import _freeze_clock, _UnifiedFakeDB

UID = "11111111-1111-4111-8111-111111111111"
SID = "22222222-2222-4222-8222-222222222222"
# Monday 2026-06-22 00:00 Vietnam time.
MONDAY = "2026-06-21T17:00:00+00:00"
SUNDAY_2359 = datetime(2026, 6, 28, 16, 59, tzinfo=timezone.utc)
FRIDAY_NOON = datetime(2026, 6, 26, 5, 0, tzinfo=timezone.utc)


class _DB(_UnifiedFakeDB):
    """Records tables read; `errors[table]` is raised when that table is read."""

    def __init__(self, **rows):
        super().__init__()
        self.rows.update({table: [{"user_id": UID, **row} for row in data] for table, data in rows.items()})
        self.errors: dict[str, Exception] = {}

    def table(self, name):
        query = super().table(name)
        if name in self.errors:
            def _raise():
                raise self.errors[name]
            query.execute = _raise
        return query


def _summary(monkeypatch, db, now) -> dict:
    _freeze_clock(monkeypatch, now)
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": UID}))
    app = FastAPI()
    app.include_router(sessions_router.router)
    res = TestClient(app).get("/sessions/stats?limit=1", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    return res.json()["summary"]


def _quiz(*stamps):
    return [{"id": f"q{i}", "started_at": stamp} for i, stamp in enumerate(stamps)]


def test_the_week_runs_from_monday_0000_to_sunday_2359_vietnam(monkeypatch):
    db = _DB(quiz_sessions=_quiz(
        "2026-06-21T16:59:59+00:00",  # Sunday 23:59:59: last week
        MONDAY,                       # Monday 00:00
        "2026-06-22T10:00:00+00:00",  # Monday again: still one day
        "2026-06-28T16:59:00+00:00",  # Sunday 23:59
    ))
    assert _summary(monkeypatch, db, SUNDAY_2359)["study_days_this_week"] == 2


def test_a_new_week_starts_at_zero_on_monday_0000(monkeypatch):
    db = _DB(quiz_sessions=_quiz("2026-06-21T16:59:59+00:00", "2026-06-20T05:00:00+00:00"))
    now = datetime(2026, 6, 21, 17, 0, tzinfo=timezone.utc)
    summary = _summary(monkeypatch, db, now)
    assert summary["study_days_this_week"] == 0
    assert summary["current_streak"] == 2


def test_days_from_different_skills_are_counted_once_each(monkeypatch):
    db = _DB(
        sessions=[{"id": "s1", "started_at": "2026-06-23T05:00:00+00:00", "status": "completed",
                   "mode": "practice", "part": 1, "topic": "Home"}],
        quiz_sessions=_quiz("2026-06-23T06:00:00+00:00", "2026-06-24T05:00:00+00:00"),
        students=[{"id": SID}],
        writing_assignments=[{"id": "w1", "student_id": SID, "submitted_at": "2026-06-26T01:00:00+00:00"}],
    )
    assert _summary(monkeypatch, db, FRIDAY_NOON)["study_days_this_week"] == 3


@pytest.mark.parametrize("table", ["quiz_sessions", "sessions_streak", "dictation_sessions", "students", "writing_assignments"])
def test_one_unreadable_source_gives_null_and_leaves_the_streak(monkeypatch, caplog, table):
    def _db():
        return _DB(
            flashcard_review_log=[
                {"id": "f1", "reviewed_at": "2026-06-25T05:00:00+00:00"},
                {"id": "f2", "reviewed_at": "2026-06-26T01:00:00+00:00"},
            ],
            students=[{"id": SID}],
        )

    healthy = _summary(monkeypatch, _db(), FRIDAY_NOON)
    assert (healthy["study_days_this_week"], healthy["current_streak"]) == (2, 2)

    db = _db()
    if table == "sessions_streak":
        # /sessions/stats reads `sessions` itself first; fail only the study-day read.
        real, table = study_day._fetch_table_days, "sessions"

        def _fetch(sb, name, *args, **kwargs):
            if name == "sessions":
                raise RuntimeError("timeout")
            return real(sb, name, *args, **kwargs)

        monkeypatch.setattr(study_day, "_fetch_table_days", _fetch)
    else:
        db.errors[table] = RuntimeError(f"57014: statement timeout for {UID}")
    with caplog.at_level(logging.WARNING, logger="services.study_day"):
        summary = _summary(monkeypatch, db, FRIDAY_NOON)
    assert summary["study_days_this_week"] is None
    assert summary["current_streak"] == healthy["current_streak"]
    messages = [r.getMessage() for r in caplog.records if r.name == "services.study_day"]
    assert len(messages) == 1 and table in messages[0]
    assert UID not in messages[0]


OPTIONAL = sorted({table for table, _ in study_day.OPTIONAL_STUDY_USER_SOURCES})


@pytest.mark.parametrize("table", OPTIONAL)
def test_an_optional_table_not_migrated_yet_counts_as_empty(monkeypatch, caplog, table):
    db = _DB(quiz_sessions=_quiz("2026-06-24T05:00:00+00:00"))
    db.errors[table] = RuntimeError("PGRST205: Could not find the table in the schema cache")
    with caplog.at_level(logging.WARNING, logger="services.study_day"):
        assert _summary(monkeypatch, db, FRIDAY_NOON)["study_days_this_week"] == 1
    assert not [r for r in caplog.records if r.name == "services.study_day"]


def test_a_core_table_reported_missing_is_a_failure(monkeypatch):
    db = _DB()
    db.errors["article_views"] = RuntimeError("PGRST205: Could not find the table in the schema cache")
    assert _summary(monkeypatch, db, FRIDAY_NOON)["study_days_this_week"] is None


@pytest.mark.parametrize("table,first,again", [
    ("article_views", "created_at", "last_viewed_at"),
    ("course_lesson_progress", "completed_at", "opened_at"),
])
def test_reopening_the_same_item_does_not_lower_the_count(monkeypatch, table, first, again):
    tuesday, thursday = "2026-06-23T05:00:00+00:00", "2026-06-25T05:00:00+00:00"
    before = _DB(**{table: [{"id": "x", "lesson_id": "x", first: tuesday, again: tuesday}]})
    assert _summary(monkeypatch, before, FRIDAY_NOON)["study_days_this_week"] == 1
    after = _DB(**{table: [{"id": "x", "lesson_id": "x", first: tuesday, again: thursday}]})
    assert _summary(monkeypatch, after, FRIDAY_NOON)["study_days_this_week"] == 2


def test_a_learner_without_a_student_profile_still_gets_a_number(monkeypatch):
    db = _DB(quiz_sessions=_quiz("2026-06-24T05:00:00+00:00"))
    assert _summary(monkeypatch, db, FRIDAY_NOON)["study_days_this_week"] == 1
