"""Mục 914 (D-1186) — MOCK-SPEAKING-RECORD-BUTTON-1 backend tests."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import admin_mock_exams as admin_router
from services import mock_exam_service as svc


class _FakeQuery:
    def __init__(self, table_name: str, tables: dict[str, list[dict]], *, write_log: list[tuple[str, dict]]):
        self._table = table_name
        self._tables = tables
        self._write_log = write_log
        self._filters: list = []
        self._op = "select"
        self._payload: dict | None = None

    def select(self, _cols: str):
        self._op = "select"
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self._filters.append(lambda r, c=col, v=val: r.get(c) == v)
        return self

    def in_(self, col: str, vals):
        s = set(vals)
        self._filters.append(lambda r, c=col, vs=s: r.get(c) in vs)
        return self

    def is_(self, col: str, val):
        if str(val).lower() == "null":
            self._filters.append(lambda r, c=col: r.get(c) is None)
        else:
            self._filters.append(lambda r, c=col, v=val: r.get(c) == v)
        return self

    @property
    def not_(self):
        return _Negate(self)

    def execute(self):
        rows = [r for r in self._tables.get(self._table, []) if all(f(r) for f in self._filters)]
        if self._op == "update":
            assert self._payload is not None
            updated = []
            for r in rows:
                r.update(self._payload)
                updated.append(dict(r))
                self._write_log.append((self._table, dict(self._payload)))
            return type("Resp", (), {"data": updated})()
        return type("Resp", (), {"data": [dict(r) for r in rows]})()


class _Negate:
    def __init__(self, q: _FakeQuery):
        self._q = q

    def in_(self, col: str, vals):
        s = set(vals)
        self._q._filters.append(lambda r, c=col, vs=s: r.get(c) not in vs)
        return self._q


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables
        self.writes: list[tuple[str, dict]] = []

    def table(self, name: str):
        return _FakeQuery(name, self.tables, write_log=self.writes)


NOW = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
FUTURE = (NOW + timedelta(hours=4)).isoformat()
PAST = (NOW - timedelta(hours=4)).isoformat()
T1 = (NOW - timedelta(hours=3)).isoformat()
T2 = (NOW - timedelta(hours=1)).isoformat()


def _base_sitting(status: str = "speaking_pending", speaking_completed_at: str | None = None) -> dict:
    return {
        "id": "sit-914",
        "exam_id": "exam-914",
        "user_id": "user-914",
        "status": status,
        "sealed": True,
        "speaking_completed_at": speaking_completed_at,
        "speaking_session_ids": None,
        "assigned_skills": ["speaking"],
    }


def _setup(monkeypatch, *, sitting: dict, sessions: list[dict], responses: list[dict]):
    for s in sessions:
        s.setdefault("sitting_id", "sit-914")
    db = _FakeDB({
        "mock_exam_sittings": [sitting],
        "sessions": sessions,
        "responses": responses,
    })
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "get_sitting", lambda sid: db.tables["mock_exam_sittings"][0] if sid == "sit-914" else None)
    monkeypatch.setattr(svc, "_require_assigned_skill", lambda _s, _sk: None)
    monkeypatch.setattr(svc, "_reconcile_terminal", lambda sid: {**db.tables["mock_exam_sittings"][0], "reconciled": True})
    return db


def test_admin_record_speaking_all_three_parts_ok(monkeypatch):
    sessions = [
        {"id": "s1", "status": "completed", "part": 1, "started_at": T1, "resume_expires_at": FUTURE, "full_test_attempt_id": "a1"},
        {"id": "s2", "status": "completed", "part": 2, "started_at": T1, "resume_expires_at": FUTURE, "full_test_attempt_id": "a1"},
        {"id": "s3", "status": "completed", "part": 3, "started_at": T1, "resume_expires_at": FUTURE, "full_test_attempt_id": "a1"},
    ]
    responses = [{"session_id": sid} for sid in ("s1", "s2", "s3")]
    db = _setup(monkeypatch, sitting=_base_sitting(), sessions=sessions, responses=responses)

    out = svc.admin_record_speaking("sit-914", "admin-1", now=NOW)
    assert out["reconciled"] is True
    assert db.tables["mock_exam_sittings"][0]["speaking_session_ids"] == ["s1", "s2", "s3"]
    assert "missing_parts" not in out


def test_admin_record_speaking_missing_part_raises_409_and_allow_partial_succeeds(monkeypatch):
    sessions = [
        {"id": "s1", "status": "completed", "part": 1, "started_at": T1, "resume_expires_at": FUTURE, "full_test_attempt_id": "a1"},
        {"id": "s2", "status": "completed", "part": 2, "started_at": T1, "resume_expires_at": FUTURE, "full_test_attempt_id": "a1"},
    ]
    responses = [{"session_id": "s1"}, {"session_id": "s2"}]
    db = _setup(monkeypatch, sitting=_base_sitting(), sessions=sessions, responses=responses)

    with pytest.raises(svc.SpeakingIncompleteError) as exc_info:
        svc.admin_record_speaking("sit-914", "admin-1", allow_partial=False, now=NOW)
    detail = exc_info.value.to_detail()
    assert detail["error_code"] == "speaking_incomplete"
    assert detail["missing_parts"] == [3]
    assert detail["in_progress_parts"] == []
    assert db.writes == []

    out = svc.admin_record_speaking("sit-914", "admin-1", allow_partial=True, now=NOW)
    assert out["missing_parts"] == [3]
    assert db.tables["mock_exam_sittings"][0]["speaking_session_ids"] == ["s1", "s2"]


def test_admin_record_speaking_active_in_progress_blocks_even_if_old_attempt_complete(monkeypatch):
    sessions = [
        {"id": "o1", "status": "completed", "part": 1, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "old"},
        {"id": "o2", "status": "completed", "part": 2, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "old"},
        {"id": "o3", "status": "completed", "part": 3, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "old"},
        {"id": "n2", "status": "in_progress", "part": 2, "started_at": T2, "resume_expires_at": FUTURE, "full_test_attempt_id": "new"},
    ]
    responses = [{"session_id": sid} for sid in ("o1", "o2", "o3")]
    db = _setup(monkeypatch, sitting=_base_sitting(), sessions=sessions, responses=responses)

    with pytest.raises(svc.SpeakingIncompleteError) as exc_info:
        svc.admin_record_speaking("sit-914", "admin-1", now=NOW)
    detail = exc_info.value.to_detail()
    assert detail["error_code"] == "speaking_incomplete"
    assert detail["in_progress_parts"] == [2]
    assert db.writes == []


def test_admin_record_speaking_expired_in_progress_counts_as_missing_not_active(monkeypatch):
    sessions = [
        {"id": "s1", "status": "completed", "part": 1, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "a1"},
        {"id": "s2", "status": "completed", "part": 2, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "a1"},
        {"id": "s3", "status": "in_progress", "part": 3, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "a1"},
    ]
    responses = [{"session_id": "s1"}, {"session_id": "s2"}]
    db = _setup(monkeypatch, sitting=_base_sitting(), sessions=sessions, responses=responses)

    with pytest.raises(svc.SpeakingIncompleteError) as exc_info:
        svc.admin_record_speaking("sit-914", "admin-1", now=NOW)
    detail = exc_info.value.to_detail()
    assert detail["in_progress_parts"] == []
    assert detail["missing_parts"] == [3]
    assert db.writes == []


def test_admin_record_speaking_prefers_older_complete_attempt_over_newer_partial(monkeypatch):
    sessions = [
        {"id": "o1", "status": "completed", "part": 1, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "old"},
        {"id": "o2", "status": "completed", "part": 2, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "old"},
        {"id": "o3", "status": "completed", "part": 3, "started_at": T1, "resume_expires_at": PAST, "full_test_attempt_id": "old"},
        {"id": "n1", "status": "completed", "part": 1, "started_at": T2, "resume_expires_at": PAST, "full_test_attempt_id": "new"},
    ]
    responses = [{"session_id": sid} for sid in ("o1", "o2", "o3", "n1")]
    db = _setup(monkeypatch, sitting=_base_sitting(), sessions=sessions, responses=responses)

    svc.admin_record_speaking("sit-914", "admin-1", now=NOW)
    assert db.tables["mock_exam_sittings"][0]["speaking_session_ids"] == ["o1", "o2", "o3"]


def test_admin_record_speaking_no_responses_raises_plain_409(monkeypatch):
    _setup(monkeypatch, sitting=_base_sitting(), sessions=[], responses=[])
    with pytest.raises(svc.SittingConflictError) as exc_info:
        svc.admin_record_speaking("sit-914", "admin-1", now=NOW)
    assert not isinstance(exc_info.value, svc.SpeakingIncompleteError)
    assert "chưa có bài Speaking nào hoàn thành" in str(exc_info.value)


def test_admin_record_speaking_idempotent_when_already_recorded(monkeypatch):
    sitting = _base_sitting(status="all_submitted", speaking_completed_at=T1)
    sitting["speaking_session_ids"] = ["o1", "o2", "o3"]
    db = _setup(monkeypatch, sitting=sitting, sessions=[], responses=[])

    out = svc.admin_record_speaking("sit-914", "admin-1", now=NOW)
    assert out["reconciled"] is True
    assert db.writes == []


def test_record_speaking_condition_7_late_report_allowed_at_all_submitted_blocked_at_under_review(monkeypatch):
    # Allowed when status == all_submitted
    sitting_ok = _base_sitting(status="all_submitted", speaking_completed_at=T1)
    sitting_ok["speaking_session_ids"] = ["s1"]
    sessions = [
        {"id": "s1", "user_id": "user-914", "sitting_id": "sit-914", "status": "completed"},
        {"id": "s2", "user_id": "user-914", "sitting_id": "sit-914", "status": "completed"},
    ]
    responses = [{"session_id": "s1"}, {"session_id": "s2"}]
    db_ok = _setup(monkeypatch, sitting=sitting_ok, sessions=sessions, responses=responses)
    svc.record_speaking("sit-914", "user-914", ["s1", "s2"])
    assert db_ok.tables["mock_exam_sittings"][0]["speaking_session_ids"] == ["s1", "s2"]

    # Blocked (no overwrite) when status == under_review (teacher already claimed review)
    sitting_rev = _base_sitting(status="under_review", speaking_completed_at=T1)
    sitting_rev["speaking_session_ids"] = ["s1"]
    db_rev = _setup(monkeypatch, sitting=sitting_rev, sessions=sessions, responses=responses)
    with pytest.raises(svc.SittingConflictError):
        svc.record_speaking("sit-914", "user-914", ["s1", "s2"])
    assert db_rev.tables["mock_exam_sittings"][0]["speaking_session_ids"] == ["s1"]
    assert db_rev.writes == []


def test_admin_record_speaking_route_optional_body_and_409_detail(monkeypatch):
    monkeypatch.setattr(admin_router, "require_admin", AsyncMock(return_value={"id": "admin-1"}))

    def _incomplete(_sid, _aid, *, allow_partial=False):
        assert allow_partial is False
        raise svc.SpeakingIncompleteError(
            "Mới có Part 1, Part 2. Còn thiếu Part 3.",
            missing_parts=[3],
            in_progress_parts=[],
        )

    monkeypatch.setattr(svc, "admin_record_speaking", _incomplete)
    with pytest.raises(HTTPException) as err:
        asyncio.run(admin_router.admin_record_speaking("sit-914", body=None, authorization="Bearer tok"))
    assert err.value.status_code == 409
    assert err.value.detail == {
        "error_code": "speaking_incomplete",
        "message": "Mới có Part 1, Part 2. Còn thiếu Part 3.",
        "missing_parts": [3],
        "in_progress_parts": [],
    }
