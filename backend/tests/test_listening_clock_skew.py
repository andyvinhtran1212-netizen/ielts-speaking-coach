"""Listening GET in-progress carries a fresh UTC server_now timestamp (D-214)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

import routers.listening as listening
from routers.listening import attempts as attempts_mod
from services import mock_attempt_flags, mock_paper_policy


class _FakeQuery:
    def __init__(self, db, table: str):
        self.db = db
        self.table = table
        self.eq_filters: dict[str, object] = {}
        self.null_cols: set[str] = set()

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col: str, val: object):
        self.eq_filters[col] = val
        return self

    def is_(self, col: str, val: str):
        if val == "null":
            self.null_cols.add(col)
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, *_args, **_kwargs):
        return self

    def execute(self):
        rows = []
        for row in self.db.rows.get(self.table, []):
            if any(row.get(k) != v for k, v in self.eq_filters.items()):
                continue
            if any(row.get(c) is not None for c in self.null_cols):
                continue
            rows.append(row)
        return SimpleNamespace(data=rows[:1])


class _FakeDB:
    def __init__(self):
        self.rows: dict[str, list[dict]] = {}

    def table(self, name: str):
        return _FakeQuery(self, name)


@pytest.fixture
def listening_client(monkeypatch):
    db = _FakeDB()
    user_id = str(uuid4())
    monkeypatch.setattr(listening, "supabase_admin", db)
    monkeypatch.setattr(listening, "_require_auth", AsyncMock(return_value={"id": user_id}))
    monkeypatch.setattr(attempts_mod.blackeye, "test_identity", Mock(return_value=None))
    monkeypatch.setattr(attempts_mod.blackeye, "is_blackeye", Mock(return_value=False))
    monkeypatch.setattr(listening, "_attempt_write_guarded", Mock(return_value=True))
    monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", Mock())
    monkeypatch.setattr(
        mock_attempt_flags,
        "review_flag_state",
        Mock(return_value={"flag_protocol": "question-cas-v1", "review_flags": []}),
    )
    app = FastAPI()
    app.include_router(listening.user_router)
    with TestClient(app) as client:
        yield client, db, user_id


def test_in_progress_returns_fresh_utc_server_now(listening_client):
    client, db, user_id = listening_client
    test_id = str(uuid4())
    attempt_id = str(uuid4())
    now = datetime.now(timezone.utc)
    started_at = (now - timedelta(minutes=8)).isoformat()
    db.rows["listening_tests"] = [{"id": test_id, "test_type": "full"}]
    db.rows["listening_test_attempts"] = [
        {
            "id": attempt_id,
            "user_id": user_id,
            "test_id": test_id,
            "status": "in_progress",
            "started_at": started_at,
            "created_at": started_at,
            "resume_expires_at": (now + timedelta(hours=2)).isoformat(),
            "answers": [{"q_num": 1, "user_answer": "library"}, {"q_num": 2, "user_answer": "   "}],
            "renderer_affinity": "next",
            "playback_started_at": started_at,
            "sitting_id": None,
            "class_assignment_item_id": None,
            "attempt_purpose": "practice",
            "paper_revision": 1,
            "policy_revision": 1,
        }
    ]

    requested_at = datetime.now(timezone.utc)
    response = client.get(
        f"/api/listening/tests/{test_id}/attempts/in-progress?standalone=true",
        headers={"Authorization": "Bearer student-token"},
    )

    assert response.status_code == 200, response.text
    attempt = response.json()["attempt"]
    assert attempt["attempt_id"] == attempt_id
    assert attempt["started_at"] == started_at
    assert attempt["answers"] == [{"q_num": 1, "user_answer": "library"}]
    assert attempt["write_guarded"] is True
    assert isinstance(attempt["server_now"], str)
    stamped = datetime.fromisoformat(attempt["server_now"])
    assert stamped.tzinfo is not None
    assert stamped.utcoffset() == timedelta(0)
    assert requested_at <= stamped <= datetime.now(timezone.utc)


def test_in_progress_returns_null_attempt_when_none_open(listening_client):
    client, db, _user_id = listening_client
    test_id = str(uuid4())
    db.rows["listening_tests"] = [{"id": test_id, "test_type": "full"}]
    db.rows["listening_test_attempts"] = []

    response = client.get(
        f"/api/listening/tests/{test_id}/attempts/in-progress?standalone=true",
        headers={"Authorization": "Bearer student-token"},
    )

    assert response.status_code == 200, response.text
    assert response.json() == {"attempt": None}


def test_blackeye_models_do_not_expose_server_now():
    from models.listening_blackeye import BlackEyeAttemptState, BlackEyeInProgress

    assert "server_now" not in BlackEyeAttemptState.model_fields
    assert "server_now" not in BlackEyeInProgress.model_fields
