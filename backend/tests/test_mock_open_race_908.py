"""Mục 908 (D-1180, MOCK-OPEN-TWO-PROCESSES-400-1): concurrent create_sitting race."""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from routers import mock_exams as router
from services import mock_exam_service as svc

USER_ID = "u-908"
EXAM = {
    "id": "exam-908",
    "code": "MOCK-908",
    "status": "published",
    "is_open": True,
    "active_section": "not_started",
    "collected_section": None,
    "cohort_id": None,
    "exam_mode": "sequential",
    "listening_test_id": None,
}


class _FakeQuery:
    def __init__(self, db: "_RaceDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._not_in: list[str] = []

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, _payload):
        self._op = "insert"
        return self

    def eq(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    @property
    def not_(self):
        return self

    def in_(self, col: str, vals):
        if col == "status":
            self._not_in = list(vals)
        return self

    def execute(self):
        if self._table != "mock_exam_sittings":
            return SimpleNamespace(data=[])
        if self._op == "insert":
            raise self._db.insert_exc
        self._db.select_calls += 1
        if self._db.select_calls == 1:
            return SimpleNamespace(data=[])
        if self._db.reread_exc is not None:
            raise self._db.reread_exc
        rows = [
            dict(r) for r in self._db.reread_rows
            if r.get("status") not in self._not_in
        ]
        return SimpleNamespace(data=rows)


class _RaceDB:
    def __init__(self, *, insert_exc: Exception, reread_rows=(), reread_exc: Exception | None = None):
        self.insert_exc = insert_exc
        self.reread_rows = list(reread_rows)
        self.reread_exc = reread_exc
        self.select_calls = 0

    def table(self, name: str):
        return _FakeQuery(self, name)


def _patch_open_path_clean(monkeypatch, db: _RaceDB):
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "get_published_exam", lambda _code: dict(EXAM))
    monkeypatch.setattr(svc, "_audience_gate", lambda _exam, _uid: None)
    monkeypatch.setattr(svc, "_guard_listening_scoring", lambda *_a, **_k: None)
    monkeypatch.setattr(svc, "_assert_window_open", lambda _exam: None)
    monkeypatch.setattr("services.maintenance_guard.block_new_work", lambda: None)
    monkeypatch.setattr(svc, "is_retake", lambda _exam: False)
    monkeypatch.setattr(svc, "_sitting_sections", lambda *_a: [])

    def _forbidden_live(*_a, **_k):
        # Allowed ONLY on the pre-insert C3 check (when insert has not yet run).
        if db.select_calls >= 2:
            raise AssertionError("race re-read must not use live_sitting_for_user")
        return None

    monkeypatch.setattr(svc, "live_sitting_for_user", _forbidden_live)


@pytest.mark.parametrize("constraint", ["uq_mock_sitting_active", "uq_mock_sitting_one_live_per_user"])
def test_race_same_exam_returns_existing_sitting_created_false(monkeypatch, constraint):
    raced_row = {
        "id": "sit-winner",
        "mock_exam_id": EXAM["id"],
        "user_id": USER_ID,
        "status": "registered",
        "assigned_skills": ["listening", "reading"],
    }
    db = _RaceDB(insert_exc=RuntimeError(f'duplicate key violates "{constraint}"'), reread_rows=[raced_row])
    _patch_open_path_clean(monkeypatch, db)

    out = svc.create_sitting(USER_ID, EXAM["code"])
    assert out == {**raced_row, "created": False}
    assert db.select_calls == 2


def test_race_speaking_only_speaking_pending_and_reconcile(monkeypatch):
    # speaking_pending is ignored by live_sitting_for_user, so this proves re-read queries directly.
    pending_row = {
        "id": "sit-spk-pending",
        "mock_exam_id": EXAM["id"],
        "user_id": USER_ID,
        "status": "speaking_pending",
        "assigned_skills": ["speaking"],
    }
    db = _RaceDB(insert_exc=RuntimeError("uq_mock_sitting_active"), reread_rows=[pending_row])
    _patch_open_path_clean(monkeypatch, db)
    assert svc.create_sitting(USER_ID, EXAM["code"]) == {**pending_row, "created": False}

    # registered speaking-only sitting passes through _reconcile_terminal via shared helper.
    reg_row = {
        "id": "sit-spk-reg",
        "mock_exam_id": EXAM["id"],
        "user_id": USER_ID,
        "status": "registered",
        "assigned_skills": ["speaking"],
    }
    reconciled_calls: list[str] = []

    def _fake_reconcile(sid: str, _exam=None):
        reconciled_calls.append(sid)
        return {**reg_row, "status": "speaking_pending"}

    monkeypatch.setattr(svc, "_reconcile_terminal", _fake_reconcile)
    db2 = _RaceDB(insert_exc=RuntimeError("uq_mock_sitting_active"), reread_rows=[reg_row])
    _patch_open_path_clean(monkeypatch, db2)
    out = svc.create_sitting(USER_ID, EXAM["code"])
    assert reconciled_calls == ["sit-spk-reg"]
    assert out == {**reg_row, "status": "speaking_pending", "created": False}


def test_race_missing_same_exam_maps_each_constraint_to_409(monkeypatch):
    # uq_mock_sitting_one_live_per_user -> existing 409 message.
    db_other = _RaceDB(insert_exc=RuntimeError("uq_mock_sitting_one_live_per_user"), reread_rows=[])
    _patch_open_path_clean(monkeypatch, db_other)
    with pytest.raises(svc.SittingConflictError, match="bài thi chưa hoàn thành") as exc_other:
        svc.create_sitting(USER_ID, EXAM["code"])
    with pytest.raises(HTTPException) as http_other:
        router._raise_for(exc_other.value)
    assert http_other.value.status_code == 409

    # uq_mock_sitting_active with row gone -> 409 "vừa thay đổi, tải lại trang".
    db_same = _RaceDB(insert_exc=RuntimeError("uq_mock_sitting_active"), reread_rows=[])
    _patch_open_path_clean(monkeypatch, db_same)
    with pytest.raises(svc.SittingConflictError, match="vừa thay đổi") as exc_same:
        svc.create_sitting(USER_ID, EXAM["code"])
    assert "tải lại trang" in str(exc_same.value)
    with pytest.raises(HTTPException) as http_same:
        router._raise_for(exc_same.value)
    assert http_same.value.status_code == 409


@pytest.mark.parametrize("constraint", ["uq_mock_sitting_active", "uq_mock_sitting_one_live_per_user"])
def test_race_reread_error_raises_typed_503(monkeypatch, constraint):
    db = _RaceDB(
        insert_exc=RuntimeError(constraint),
        reread_exc=RuntimeError("db read failed"),
    )
    _patch_open_path_clean(monkeypatch, db)
    with pytest.raises(svc.SittingLookupUnavailableError) as exc_info:
        svc.create_sitting(USER_ID, EXAM["code"])
    with pytest.raises(HTTPException) as http_exc:
        router._raise_for(exc_info.value)
    assert http_exc.value.status_code == 503


def test_non_unique_write_error_propagates_unchanged(monkeypatch):
    db = _RaceDB(insert_exc=RuntimeError("connection reset during insert"))
    _patch_open_path_clean(monkeypatch, db)
    with pytest.raises(RuntimeError, match="connection reset during insert"):
        svc.create_sitting(USER_ID, EXAM["code"])
    assert db.select_calls == 1
