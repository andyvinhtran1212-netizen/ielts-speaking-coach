"""Item 1312: GET /sessions/{id} names Part 1 of a finished three-Part attempt.

The list already does, but only for the rows on the page it returns.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import sessions as sessions_router
from services import mock_exam_service

USER = "u-1"


class _Query:
    def __init__(self, db, table):
        self.db, self.name, self.filters, self.window, self.sort = db, table, [], None, None

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col, value):
        self.filters.append(lambda row: row.get(col) == value)
        return self

    def neq(self, col, value):
        self.filters.append(lambda row: row.get(col) != value)
        return self

    def in_(self, col, values):
        self.filters.append(lambda row: row.get(col) in values)
        return self

    def order(self, col, desc=False, **_kwargs):
        self.sort = (col, desc)
        return self

    def limit(self, count):
        self.window = count
        return self

    def execute(self):
        self.db.reads.append(self.name)
        if self.name in self.db.broken and len(self.db.reads) > self.db.broken[self.name]:
            raise RuntimeError("database down")
        rows = [dict(r) for r in self.db.tables.get(self.name, []) if all(f(r) for f in self.filters)]
        if self.sort:
            rows.sort(key=lambda r: r.get(self.sort[0]) or 0, reverse=self.sort[1])
        return SimpleNamespace(data=rows[: self.window], count=len(rows))


class _Db:
    def __init__(self, sessions, questions):
        self.tables = {"sessions": sessions, "questions": questions}
        self.reads: list[str] = []
        self.broken: dict[str, int] = {}

    def table(self, name):
        return _Query(self, name)


def _session(sid, part, **extra):
    return {
        "id": sid, "user_id": USER, "mode": "test_full", "part": part, "topic": "Fake topic",
        "status": "completed", "started_at": "2026-01-01T00:00:00+00:00", "sitting_id": None,
        "full_test_attempt_id": "att", **extra,
    }


def _attempt(counts=(9, 1, 5), parts=(1, 2, 3), **extra):
    sessions = [_session(f"p{part}", part, **extra) for part in parts]
    questions = [
        {"id": f"q{part}-{n}", "session_id": f"p{part}", "order_num": n, "question_text": "Fake?"}
        for part in parts for n in range(counts[part - 1])
    ]
    return sessions, questions


@pytest.fixture
def api(monkeypatch):
    def build(sessions, questions):
        db = _Db(sessions, questions)
        monkeypatch.setattr(sessions_router, "supabase_admin", db)
        monkeypatch.setattr(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": USER}))
        monkeypatch.setattr(sessions_router, "attach_playback_urls", AsyncMock())
        monkeypatch.setattr(sessions_router, "_class_task_state", lambda _s: None)
        monkeypatch.setattr(
            sessions_router.retention_policy, "content_window",
            lambda _u: sessions_router.retention_policy.DEFAULT_WINDOW,
        )
        monkeypatch.setattr(mock_exam_service, "is_sealed", lambda _s: False)
        return db
    return build


def _client():
    app = FastAPI()
    app.include_router(sessions_router.router)
    return TestClient(app)


def _detail(sid):
    """The JSON a browser gets, after the response model has filtered it."""
    answer = _client().get(f"/sessions/{sid}", headers={"Authorization": "Bearer t"})
    assert answer.status_code == 200
    assert "full_test_p1_id" in answer.json()
    return SimpleNamespace(**answer.json())


@pytest.mark.parametrize("status", ["completed", "submitted", "analysis_failed"])
@pytest.mark.parametrize("sid", ["p1", "p2", "p3"])
def test_every_part_of_an_old_attempt_names_part_one(api, status, sid):
    sessions, questions = _attempt(status=status)
    newer = [
        _session(f"new-{n}", int(sid[1]), mode="test_part", full_test_attempt_id=None,
                 started_at=f"2026-02-01T00:00:{n:02d}+00:00")
        for n in range(55)
    ]
    api(sessions + newer, questions)
    assert _detail(sid).full_test_p1_id == "p1"


@pytest.mark.parametrize("sessions,questions", [
    _attempt(parts=(2, 3)),
    _attempt(counts=(8, 1, 5)),
    _attempt(full_test_attempt_id=None),
    _attempt(mode="test_part"),
], ids=["part missing", "question missing", "no attempt", "single part"])
def test_an_attempt_without_a_three_part_result_names_nothing(api, sessions, questions):
    api(sessions, questions)
    assert _detail("p3").full_test_p1_id is None


def test_parts_of_different_sittings_name_nothing(api):
    sessions, questions = _attempt()
    sessions[0]["sitting_id"] = "sit"
    api(sessions, questions)
    assert _detail("p3").full_test_p1_id is None


def test_an_open_session_reads_no_more_than_before(api):
    sessions, questions = _attempt(status="in_progress")
    db = api(sessions, questions)
    assert _detail("p3").full_test_p1_id is None
    # The session, its questions, its answers, and the Parts of the attempt.
    assert db.reads == ["sessions", "questions", "responses", "sessions"]


@pytest.mark.parametrize("table,after", [("sessions", 4), ("questions", 5)])
def test_a_failed_lookup_keeps_the_page_and_is_logged(api, caplog, table, after):
    sessions, questions = _attempt()
    db = api(sessions, questions)
    db.broken = {table: after}
    detail = _detail("p3")
    assert detail.full_test_p1_id is None
    assert len(detail.questions) == 5
    assert [p["id"] for p in detail.full_test_parts] == ["p1", "p2", "p3"]
    assert "lookup failed" in caplog.text


def test_an_unexpected_error_in_the_rule_keeps_the_page(api, monkeypatch):
    from services import speaking_session_links

    def boom(*_args):
        raise RuntimeError("unexpected")

    api(*_attempt())
    monkeypatch.setattr(speaking_session_links, "resolve_complete_full_test_p1_map", boom)
    assert _detail("p3").full_test_p1_id is None


@pytest.mark.parametrize("counts,expected", [((9, 1, 5), "p1"), ((9, 1, 4), None)])
def test_the_list_and_the_session_agree(api, counts, expected):
    api(*_attempt(counts=counts))
    listed = _client().get("/sessions?part=3&limit=50&include_hidden=true", headers={"Authorization": "Bearer t"}).json()
    assert [row["id"] for row in listed] == ["p3"]
    assert listed[0].get("full_test_p1_id") == _detail("p3").full_test_p1_id == expected
