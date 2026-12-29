"""Mục 656 (D-790): MOCK-BIND-ORPHAN-SESSION-1 behavioral tests."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import sessions as sessions_router


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.filters: list[tuple[str, str, object]] = []
        self.payload = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col, val):
        self.filters.append((col, "eq", val))
        return self

    def is_(self, col, val):
        self.filters.append((col, "is", val))
        return self

    def limit(self, _n):
        return self

    def execute(self):
        if self.op == "delete":
            self.db.delete_calls.append((self.table, list(self.filters)))
            if self.db.fail_delete:
                raise RuntimeError("delete failed")
            kept = []
            for row in self.db.sessions:
                if self._matches(row):
                    continue
                kept.append(row)
            self.db.sessions = kept
            return _Res([])
        if self.op == "update":
            if self.db.update_hook:
                return self.db.update_hook(self.payload, self.filters)
        return _Res([])

    def _matches(self, row: dict) -> bool:
        for col, op, val in self.filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "is" and val == "null" and row.get(col) is not None:
                return False
        return True


class _RpcCall:
    def __init__(self, db: _FakeDB, params: dict, *, created: bool = True):
        self.db = db
        self.params = params
        self.created = created

    def execute(self):
        row = {
            "id": "s-new",
            "user_id": self.params["p_user_id"],
            "mode": self.params["p_mode"],
            "part": self.params["p_part"],
            "topic": self.params["p_topic"],
            "started_at": "2026-12-23T00:00:00+00:00",
            "status": "in_progress",
            "sitting_id": None,
            "full_test_attempt_id": "ft-1" if self.params["p_mode"] == "test_full" else None,
        }
        self.db.sessions.append(row)
        if self.db.use_receipt:
            return _Res([{"created": self.created, "session_data": dict(row)}])
        return _Res([dict(row)])


class _FakeDB:
    def __init__(self, *, use_receipt=False, created=True, fail_delete=False, update_hook=None):
        self.sessions: list[dict] = []
        self.delete_calls: list[tuple[str, list]] = []
        self.use_receipt = use_receipt
        self.created = created
        self.fail_delete = fail_delete
        self.update_hook = update_hook

    def table(self, name: str):
        return _Query(self, name)

    def rpc(self, _name: str, params: dict):
        return _RpcCall(self, params, created=self.created)


def _setup(monkeypatch, db: _FakeDB, *, user_id="u-1"):
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": user_id, "email": "u@example.test"}))
    monkeypatch.setattr(sessions_router, "_require_active", lambda _uid: None)
    monkeypatch.setattr(sessions_router, "_require_permission", lambda _uid, _m: None)
    # Item 847 admits a mock Speaking part (sitting, exam, topic) before the create;
    # these tests start after an admitted sitting.
    monkeypatch.setattr(
        sessions_router, "_prepare_mock_speaking_create_sync",
        lambda _uid, _sitting, part, _topic: {
            "server_topic": None, "active_part1": None,
            "mock_session_id": "00000000-0000-4000-8000-000000000847" if part == 1 else None,
        },
    )
    monkeypatch.setattr(sessions_router, "_resolve_full_test_attempt_id", lambda _uid, _b: None)
    monkeypatch.setattr(sessions_router, "_find_replayable_full_test_part", lambda _uid, _a, _b: None)
    monkeypatch.setattr(sessions_router, "ablock_new_work_unless_resuming", AsyncMock(return_value=None))
    monkeypatch.setattr(sessions_router.staff_guard, "holds_admin_privilege", lambda *_a, **_k: False)
    monkeypatch.setattr(sessions_router, "get_user_session_quota", lambda _uid: {"unlimited": True, "used": 0, "limit": None})
    monkeypatch.setattr(sessions_router, "admit_start", lambda **_k: None)
    monkeypatch.setattr(sessions_router, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(sessions_router.settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", db.use_receipt)
    monkeypatch.setattr(sessions_router.settings, "SPEAKING_CREATION_RECEIPT_ENABLED", db.use_receipt)


def _body(**overrides):
    data = {"mode": "test_full", "part": 1, "topic": "Work", "sitting_id": "sit-1"}
    data.update(overrides)
    return sessions_router.CreateSessionBody(**data)


def test_mock_bind_400_deletes_new_session_with_all_three_filters_and_preserves_error(monkeypatch):
    db = _FakeDB()
    _setup(monkeypatch, db)
    original = HTTPException(status_code=400, detail="Không gắn được session vào kỳ thi: conflict")

    def _boom(*_a, **_k):
        raise original

    monkeypatch.setattr(sessions_router, "_bind_session_to_mock_if_requested", _boom)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(sessions_router.create_session(_body(), authorization="Bearer tok"))

    assert exc.value is original
    assert db.sessions == []
    assert db.delete_calls == [(
        "sessions",
        [("id", "eq", "s-new"), ("user_id", "eq", "u-1"), ("sitting_id", "is", "null")],
    )]


def test_mock_bind_network_error_deletes_new_session_and_reraises_original(monkeypatch):
    db = _FakeDB()
    _setup(monkeypatch, db)
    original = ConnectionError("network dropped while reading sitting")

    monkeypatch.setattr(sessions_router, "_bind_session_to_mock_if_requested", lambda *_a, **_k: (_ for _ in ()).throw(original))

    with pytest.raises(ConnectionError) as exc:
        asyncio.run(sessions_router.create_session(_body(), authorization="Bearer tok"))

    assert exc.value is original
    assert db.sessions == []
    assert len(db.delete_calls) == 1


def test_mock_bind_committed_before_response_lost_keeps_session_intact(monkeypatch):
    db = _FakeDB()
    _setup(monkeypatch, db)
    original = TimeoutError("response lost after update committed")

    def _commit_then_fail(_sid, _uid, sitting_id):
        # Simulate update succeeding in DB before transport timeout fires.
        db.sessions[0]["sitting_id"] = sitting_id
        raise original

    monkeypatch.setattr(sessions_router, "_bind_session_to_mock_if_requested", _commit_then_fail)

    with pytest.raises(TimeoutError) as exc:
        asyncio.run(sessions_router.create_session(_body(), authorization="Bearer tok"))

    assert exc.value is original
    # Conditional delete (sitting_id IS NULL) MUST leave the bound session alive.
    assert len(db.sessions) == 1
    assert db.sessions[0]["sitting_id"] == "sit-1"
    assert db.delete_calls == [(
        "sessions",
        [("id", "eq", "s-new"), ("user_id", "eq", "u-1"), ("sitting_id", "is", "null")],
    )]


def test_mock_bind_delete_failure_logs_and_still_reraises_original(monkeypatch, caplog):
    db = _FakeDB(fail_delete=True)
    _setup(monkeypatch, db)
    original = HTTPException(status_code=400, detail="Không gắn được session vào kỳ thi: invalid")

    monkeypatch.setattr(sessions_router, "_bind_session_to_mock_if_requested", lambda *_a, **_k: (_ for _ in ()).throw(original))

    with caplog.at_level("WARNING"), pytest.raises(HTTPException) as exc:
        asyncio.run(sessions_router.create_session(_body(), authorization="Bearer tok"))

    assert exc.value is original
    assert any("could not roll back unlinked mock session=s-new" in r.message for r in caplog.records)


def test_mock_bind_failure_never_deletes_replayed_or_existing_sessions(monkeypatch):
    # Case A: created=False on the main path (receipt says replay).
    db = _FakeDB(use_receipt=True, created=False)
    _setup(monkeypatch, db)
    monkeypatch.setattr(
        sessions_router,
        "_bind_session_to_mock_if_requested",
        lambda *_a, **_k: (_ for _ in ()).throw(HTTPException(status_code=400, detail="bad sitting")),
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(sessions_router.create_session(_body(), authorization="Bearer tok"))
    assert exc.value.status_code == 400
    assert db.delete_calls == []
    assert len(db.sessions) == 1

    # Case B: replay branch 1 (preflight found existing Part 2 session).
    db2 = _FakeDB()
    _setup(monkeypatch, db2)
    existing = {
        "id": "s-existing", "user_id": "u-1", "mode": "test_full", "part": 2,
        "topic": "Work", "started_at": "2026-12-23T00:00:00+00:00", "status": "in_progress",
    }
    monkeypatch.setattr(sessions_router, "_find_replayable_full_test_part", lambda _u, _a, _b: existing)
    monkeypatch.setattr(
        sessions_router,
        "_bind_session_to_mock_if_requested",
        lambda *_a, **_k: (_ for _ in ()).throw(ConnectionError("offline")),
    )
    with pytest.raises(ConnectionError):
        asyncio.run(sessions_router.create_session(_body(part=2), authorization="Bearer tok"))
    assert db2.delete_calls == []

    # Case C: replay branch 2 (Part 2 unique conflict replay inside Block 3).
    def _dup_update(_payload, _filters):
        raise RuntimeError("uq_sessions_full_test_attempt_part")

    db3 = _FakeDB(update_hook=_dup_update)
    _setup(monkeypatch, db3)
    monkeypatch.setattr(sessions_router, "_resolve_full_test_attempt_id", lambda _u, _b: "ft-1")
    seq = iter([None, existing])
    monkeypatch.setattr(sessions_router, "_find_replayable_full_test_part", lambda _u, _a, _b: next(seq))
    monkeypatch.setattr(
        sessions_router,
        "_bind_session_to_mock_if_requested",
        lambda *_a, **_k: (_ for _ in ()).throw(HTTPException(status_code=400, detail="bad sitting")),
    )
    with pytest.raises(HTTPException) as exc:
        asyncio.run(sessions_router.create_session(_body(part=2), authorization="Bearer tok"))
    assert exc.value.status_code == 400
    # Only _rollback_unstarted_session deleted the newly inserted row "s-new" —
    # never the existing replay row "s-existing".
    assert all(
        ("id", "eq", "s-existing") not in filters
        for _tbl, filters in db3.delete_calls
    )
