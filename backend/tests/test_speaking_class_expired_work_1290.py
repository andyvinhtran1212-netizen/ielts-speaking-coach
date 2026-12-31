"""1290 PR 1 · SPEAKING-CLASS-SHEET-LOST-AFTER-24H-1 (D-1693).

Covers all 13 cases in ``1290.md`` via the real ``GET /sessions/{id}`` route
(including Pydantic ``SessionDetailResponse`` validation).
"""

from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).parent.parent))

import main
from routers import sessions as sessions_router


# The route reads the real clock for the due date, so the data follows it.
_NOW = datetime.now(timezone.utc).replace(microsecond=0)
_FUTURE_EXPIRY = (_NOW + timedelta(hours=20)).isoformat()
_PAST_EXPIRY = (_NOW - timedelta(hours=2)).isoformat()
_DUE_AT = (_NOW + timedelta(days=3)).isoformat()
_HEADERS = {"Authorization": "Bearer fake-token"}


def _session_row(
    sid: str,
    *,
    user_id: str = "u-1",
    item_id: str | None = "item-1",
    status: str = "in_progress",
    started_at: str | None = None,
    resume_expires_at: str | None = _FUTURE_EXPIRY,
    content_purged_at: str | None = None,
) -> dict:
    return {
        "id": sid,
        "user_id": user_id,
        "mode": "practice",
        "part": 1,
        "topic": "Work",
        "status": status,
        "started_at": started_at or _NOW.isoformat(),
        "resume_expires_at": resume_expires_at,
        "class_assignment_item_id": item_id,
        "content_purged_at": content_purged_at,
        "sitting_id": None,
        "full_test_attempt_id": None,
    }


class _Resp:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters: list[tuple[str, str, object]] = []
        self.order_by: tuple[str, bool] | None = None
        self.limit_n: int | None = None
        self.selected: str = "*"

    def select(self, cols: str = "*"):
        self.selected = cols
        return self

    def eq(self, col: str, val: object):
        self.filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val: object):
        self.filters.append(("neq", col, val))
        return self

    def lt(self, col: str, val: object):
        self.filters.append(("lt", col, val))
        return self

    def in_(self, col: str, values):
        self.filters.append(("in", col, set(values)))
        return self

    def order(self, col: str, desc: bool = False):
        self.order_by = (col, desc)
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def execute(self):
        self.db.queries.append({
            "table": self.table,
            "selected": self.selected,
            "filters": list(self.filters),
            "order": self.order_by,
            "limit": self.limit_n,
        })
        if self.table == "sessions" and self.db.fail_candidate_sessions and any(
            op == "lt" and col == "resume_expires_at" for op, col, _ in self.filters
        ):
            raise RuntimeError("sessions expired read boom")
        if self.table == "responses" and self.db.fail_candidate_responses and any(
            op == "in" and col == "session_id" for op, col, _ in self.filters
        ):
            raise RuntimeError("responses candidate read boom")

        rows = [dict(r) for r in self.db.tables.get(self.table, [])]
        for op, col, val in self.filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "neq":
                rows = [r for r in rows if r.get(col) != val]
            elif op == "lt":
                rows = [r for r in rows if r.get(col) is not None and str(r.get(col)) < str(val)]
            elif op == "in":
                rows = [r for r in rows if r.get(col) in val]
        if self.order_by is not None:
            col, desc = self.order_by
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        return _Resp(rows)


class _FakeDB:
    def __init__(
        self,
        *,
        sessions: list[dict],
        responses: list[dict] | None = None,
        questions: list[dict] | None = None,
        items: list[dict] | None = None,
        assignments: list[dict] | None = None,
        fail_candidate_sessions: bool = False,
        fail_candidate_responses: bool = False,
    ):
        self.tables = {
            "sessions": sessions,
            "responses": responses or [],
            "questions": questions or [],
            "class_assignment_items": (
                items
                if items is not None
                else [{"id": "item-1", "assignment_id": "asg-1", "submitted_at": None}]
            ),
            "class_assignments": (
                assignments
                if assignments is not None
                else [{"id": "asg-1", "title": "Speaking HW", "due_at": _DUE_AT, "status": "published"}]
            ),
        }
        self.queries: list[dict] = []
        self.fail_candidate_sessions = fail_candidate_sessions
        self.fail_candidate_responses = fail_candidate_responses

    def table(self, name: str):
        return _Query(self, name)


def _get(monkeypatch, db: _FakeDB, session_id: str = "sess-cur"):
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(
        sessions_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})
    )
    monkeypatch.setattr(sessions_router, "_touch_last_accessed", lambda *_a, **_k: None)
    monkeypatch.setattr(
        sessions_router.retention_policy,
        "content_window",
        lambda _owner_id: sessions_router.DEFAULT_WINDOW,
    )
    monkeypatch.setattr(
        sessions_router,
        "is_resume_active",
        lambda row, now=None: (
            row.get("status") == "in_progress"
            and row.get("resume_expires_at") is not None
            and str(row["resume_expires_at"]) > _NOW.isoformat()
        ),
    )
    client = TestClient(main.app)
    res = client.get(f"/sessions/{session_id}", headers=_HEADERS)
    assert res.status_code == 200, res.text
    return res.json()


def _expired_queries(db: _FakeDB) -> list[dict]:
    return [
        q for q in db.queries
        if (q["table"] == "sessions" and any(op == "lt" and col == "resume_expires_at" for op, col, _ in q["filters"]))
        or (q["table"] == "responses" and any(op == "in" and col == "session_id" for op, col, _ in q["filters"]))
    ]


def test_expired_full_answers_returns_expired_work(monkeypatch):
    old_started = (_NOW - timedelta(hours=30)).isoformat()
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row("sess-old", started_at=old_started, resume_expires_at=_PAST_EXPIRY),
        ],
        questions=[{"id": "q1", "session_id": "sess-cur"}, {"id": "q2", "session_id": "sess-cur"}],
        responses=[
            {"id": "r1", "session_id": "sess-old", "question_id": "q1"},
            {"id": "r2", "session_id": "sess-old", "question_id": "q2"},
        ],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] == {
        "session_id": "sess-old",
        "started_at": old_started,
        "saved": 2,
        "reviewable": True,
    }


def test_expired_partial_answers_returns_saved_count(monkeypatch):
    old_started = (_NOW - timedelta(hours=28)).isoformat()
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row("sess-old", started_at=old_started, resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[{"id": "r1", "session_id": "sess-old", "question_id": "q1"}],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] == {
        "session_id": "sess-old",
        "started_at": old_started,
        "saved": 1,
        "reviewable": True,
    }


def test_same_question_recorded_twice_counts_as_one(monkeypatch):
    old_started = (_NOW - timedelta(hours=28)).isoformat()
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row("sess-old", started_at=old_started, resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[
            {"id": "r1", "session_id": "sess-old", "question_id": "q1"},
            {"id": "r2", "session_id": "sess-old", "question_id": "q1"},
        ],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"]["saved"] == 1


def test_expired_without_saved_answers_returns_null(monkeypatch):
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row("sess-old", started_at=(_NOW - timedelta(hours=28)).isoformat(), resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] is None


def test_two_expired_with_answers_picks_newer(monkeypatch):
    older_started = (_NOW - timedelta(hours=50)).isoformat()
    newer_started = (_NOW - timedelta(hours=26)).isoformat()
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row("sess-older", started_at=older_started, resume_expires_at=_PAST_EXPIRY),
            _session_row("sess-newer", started_at=newer_started, resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[
            {"id": "r1", "session_id": "sess-older", "question_id": "q1"},
            {"id": "r2", "session_id": "sess-older", "question_id": "q2"},
            {"id": "r3", "session_id": "sess-newer", "question_id": "q1"},
        ],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] == {
        "session_id": "sess-newer",
        "started_at": newer_started,
        "saved": 1,
        "reviewable": True,
    }


def test_newest_expired_empty_falls_back_to_previous_with_answers(monkeypatch):
    older_started = (_NOW - timedelta(hours=50)).isoformat()
    newer_started = (_NOW - timedelta(hours=26)).isoformat()
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row("sess-newer-empty", started_at=newer_started, resume_expires_at=_PAST_EXPIRY),
            _session_row("sess-older-saved", started_at=older_started, resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[{"id": "r1", "session_id": "sess-older-saved", "question_id": "q1"}],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] == {
        "session_id": "sess-older-saved",
        "started_at": older_started,
        "saved": 1,
        "reviewable": True,
    }


def test_purged_expired_session_sets_reviewable_false(monkeypatch):
    old_started = (_NOW - timedelta(days=65)).isoformat()
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row(
                "sess-purged",
                started_at=old_started,
                resume_expires_at=_PAST_EXPIRY,
                content_purged_at=(_NOW - timedelta(days=5)).isoformat(),
            ),
        ],
        responses=[{"id": "r1", "session_id": "sess-purged", "question_id": "q1"}],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] == {
        "session_id": "sess-purged",
        "started_at": old_started,
        "saved": 1,
        "reviewable": False,
    }


def test_submitted_item_returns_null_without_extra_reads(monkeypatch):
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row("sess-old", started_at=(_NOW - timedelta(hours=30)).isoformat(), resume_expires_at=_PAST_EXPIRY),
        ],
        items=[{"id": "item-1", "assignment_id": "asg-1", "submitted_at": (_NOW - timedelta(hours=1)).isoformat()}],
        responses=[{"id": "r1", "session_id": "sess-old", "question_id": "q1"}],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] is None
    assert _expired_queries(db) == []


def test_other_users_expired_session_ignored(monkeypatch):
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur", user_id="u-1"),
            _session_row("sess-other", user_id="u-2", started_at=(_NOW - timedelta(hours=30)).isoformat(), resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[{"id": "r1", "session_id": "sess-other", "question_id": "q1"}],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] is None


def test_other_item_expired_session_ignored(monkeypatch):
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur", item_id="item-1"),
            _session_row("sess-other-item", item_id="item-2", started_at=(_NOW - timedelta(hours=30)).isoformat(), resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[{"id": "r1", "session_id": "sess-other-item", "question_id": "q1"}],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] is None


def test_current_session_already_expired_skips_extra_reads(monkeypatch):
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur", resume_expires_at=_PAST_EXPIRY),
            _session_row("sess-old", started_at=(_NOW - timedelta(hours=30)).isoformat(), resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[{"id": "r1", "session_id": "sess-old", "question_id": "q1"}],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] is None
    assert _expired_queries(db) == []


def test_self_practice_session_skips_class_and_expired_reads(monkeypatch):
    db = _FakeDB(
        sessions=[_session_row("sess-cur", item_id=None)],
        responses=[],
    )
    body = _get(monkeypatch, db)
    assert body["class_task"] is None
    assert _expired_queries(db) == []
    assert not any(q["table"] in {"class_assignment_items", "class_assignments"} for q in db.queries)


@pytest.mark.parametrize("fail_target", ["sessions", "responses"])
def test_expired_lookup_failure_keeps_class_task_intact(monkeypatch, fail_target):
    db = _FakeDB(
        sessions=[
            _session_row("sess-cur"),
            _session_row("sess-old", started_at=(_NOW - timedelta(hours=30)).isoformat(), resume_expires_at=_PAST_EXPIRY),
        ],
        responses=[{"id": "r1", "session_id": "sess-old", "question_id": "q1"}],
        fail_candidate_sessions=(fail_target == "sessions"),
        fail_candidate_responses=(fail_target == "responses"),
    )
    body = _get(monkeypatch, db)
    assert body["class_task"]["expired_work"] is None
    assert body["class_task"]["accepting"] is True
    assert body["class_task"]["due_at"] == _DUE_AT
