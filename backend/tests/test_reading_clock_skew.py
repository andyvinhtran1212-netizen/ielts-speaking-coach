"""Reading start and resume responses carry a fresh UTC server clock."""

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import reading_student as reading
from services import mock_paper_policy
from tests.test_reading_access_share import _DB, _shared_test


@pytest.fixture
def reading_client(monkeypatch):
    db = _DB({"reading_tests": [_shared_test()]})
    monkeypatch.setattr(reading, "supabase_admin", db)
    monkeypatch.setattr(reading, "_require_auth", AsyncMock(return_value={"id": "student-1"}))
    monkeypatch.setattr(
        reading, "_assert_exam_content_allowed", Mock(return_value={"attempt_purpose": "practice"})
    )
    monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", Mock())
    monkeypatch.setattr(reading, "block_new_work", Mock())
    monkeypatch.setattr(reading, "ablock_new_work", AsyncMock())
    monkeypatch.setattr(reading, "_share_start_hits", {})
    monkeypatch.setattr(reading.settings, "READING_ANON_SALT", "test-salt")
    app = FastAPI()
    app.include_router(reading.router)
    with TestClient(app) as client:
        yield client, db


def _assert_fresh_utc_clock(payload, requested_at):
    value = payload["server_now"]
    assert isinstance(value, str)
    stamped_at = datetime.fromisoformat(value)
    assert stamped_at.tzinfo is not None
    assert stamped_at.utcoffset() == timedelta(0)
    assert requested_at <= stamped_at <= datetime.now(timezone.utc)


@pytest.mark.parametrize(
    ("path", "headers"),
    [
        ("/api/reading/test/T1/boot", {"Authorization": "Bearer student-token"}),
        ("/api/reading/test/share/TOK/boot", {"X-Reading-Anon": "anon-token"}),
    ],
    ids=["authenticated", "share-link"],
)
def test_boot_in_progress_returns_server_now(reading_client, path, headers):
    client, db = reading_client
    now = datetime.now(timezone.utc)
    attempt = {
        "id": "existing-attempt",
        "test_id": "t-uuid",
        "user_id": None if "X-Reading-Anon" in headers else "student-1",
        "anon_id": headers.get("X-Reading-Anon"),
        "status": "in_progress",
        "started_at": (now - timedelta(minutes=10)).isoformat(),
        "resume_expires_at": (now + timedelta(hours=1)).isoformat(),
    }
    db.data["reading_test_attempts"] = [attempt]

    response = client.get(path, headers=headers)

    assert response.status_code == 200, response.text
    payload = response.json()["in_progress"]
    assert payload["attempt_id"] == attempt["id"]
    assert payload["started_at"] == attempt["started_at"]
    _assert_fresh_utc_clock(payload, now)


@pytest.mark.parametrize(
    ("path", "headers"),
    [
        ("/api/reading/test/T1/attempts", {"Authorization": "Bearer student-token"}),
        ("/api/reading/test/share/TOK/attempts", {}),
    ],
    ids=["authenticated", "share-link"],
)
def test_start_returns_server_now(reading_client, path, headers):
    client, db = reading_client
    requested_at = datetime.now(timezone.utc)

    response = client.post(path, headers=headers)

    assert response.status_code == 200, response.text
    payload = response.json()
    _assert_fresh_utc_clock(payload, requested_at)
    [(table, attempt)] = db.inserts
    assert table == "reading_test_attempts"
    assert payload["attempt_id"] == attempt["id"]
    assert "server_now" not in attempt


def test_mock_delivery_start_keeps_admission_response(reading_client, monkeypatch):
    client, db = reading_client
    sitting_id = "33333333-3333-4333-8333-333333333333"
    reading._assert_exam_content_allowed.return_value = {
        "attempt_purpose": "mock_delivery",
        "mock_sitting_id": sitting_id,
    }
    admitted = {
        "attempt_id": "mock-attempt",
        "status": "in_progress",
        "mock_sitting_id": sitting_id,
        "acquired_existing": True,
    }
    admit = Mock(return_value=admitted)
    monkeypatch.setattr(mock_paper_policy, "admit_mock_attempt", admit)

    response = client.post(
        "/api/reading/test/T1/attempts",
        headers={"Authorization": "Bearer student-token"},
        json={"purpose": "mock_delivery", "mock_sitting_id": sitting_id},
    )

    assert response.status_code == 200, response.text
    assert response.json() == {
        **admitted,
        "flag_protocol": "question-cas-v1",
        "review_flags": [],
        "test_id": "T1",
    }
    admit.assert_called_once_with(
        db, "reading", "t-uuid", "student-1", sitting_id, affinity_protocol=None
    )
