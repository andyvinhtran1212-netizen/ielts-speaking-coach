"""Mục 653 (D-787): SPEAKING-CREATE-OFFLOOP-1 behavioral tests."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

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

    def execute(self):
        self.db.threads.append((f"{self.table}.{self.op}", threading.get_ident()))
        if self.op == "delete":
            self.db.deletes.append((self.table, list(self.filters)))
            return _Res([])
        if self.op == "update":
            if self.db.update_hook:
                return self.db.update_hook(self.table, self.payload, self.filters)
            return _Res([])
        return _Res([])


class _RpcCall:
    def __init__(self, db: _FakeDB, name: str, params: dict):
        self.db = db
        self.name = name
        self.params = params

    def execute(self):
        self.db.threads.append((f"rpc.{self.name}", threading.get_ident()))
        self.db.rpc_calls.append((self.name, dict(self.params)))
        if self.db.rpc_hook:
            return self.db.rpc_hook(self.name, self.params)
        sid = self.params.get("p_session_id") or str(uuid4())
        row = {
            "id": sid,
            "user_id": self.params["p_user_id"],
            "mode": self.params["p_mode"],
            "part": self.params["p_part"],
            "topic": self.params["p_topic"],
            "started_at": "2026-12-23T00:00:00+00:00",
            "status": "in_progress",
            "full_test_attempt_id": "ft-attempt-1" if self.params["p_mode"] == "test_full" else None,
        }
        return _Res([row])


class _FakeDB:
    def __init__(self, *, rpc_hook=None, update_hook=None):
        self.rpc_hook = rpc_hook
        self.update_hook = update_hook
        self.rpc_calls: list[tuple[str, dict]] = []
        self.deletes: list[tuple[str, list]] = []
        self.threads: list[tuple[str, int]] = []

    def table(self, name: str):
        return _Query(self, name)

    def rpc(self, name: str, params: dict):
        return _RpcCall(self, name, params)


def _patch_common(monkeypatch, db: _FakeDB, *, user_id="u-1"):
    events: list[tuple[str, int]] = []
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "get_supabase_user", AsyncMock(return_value={"id": user_id, "email": "u@example.test"}))
    monkeypatch.setattr(sessions_router, "_require_active", lambda _uid: events.append(("require_active", threading.get_ident())))
    monkeypatch.setattr(sessions_router, "_require_permission", lambda _uid, _m: events.append(("require_permission", threading.get_ident())))
    monkeypatch.setattr(sessions_router, "_resolve_full_test_attempt_id", lambda _uid, _b: None)
    monkeypatch.setattr(sessions_router, "_find_replayable_full_test_part", lambda _uid, _a, _b: None)
    monkeypatch.setattr(sessions_router, "ablock_new_work_unless_resuming", AsyncMock(return_value=None))
    monkeypatch.setattr(sessions_router.staff_guard, "holds_admin_privilege", lambda *_a, **_k: (events.append(("admin_check", threading.get_ident())) or False))
    monkeypatch.setattr(sessions_router, "get_user_session_quota", lambda _uid: (events.append(("quota", threading.get_ident())) or {"unlimited": True, "used": 0, "limit": None}))
    monkeypatch.setattr(sessions_router, "admit_start", lambda **_k: events.append(("admit_start", threading.get_ident())))
    monkeypatch.setattr(sessions_router, "bind_owned_attempt", lambda s, started=False: events.append((f"bind:{started}", threading.get_ident())))
    monkeypatch.setattr(sessions_router.settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", False)
    monkeypatch.setattr(sessions_router.settings, "SPEAKING_CREATION_RECEIPT_ENABLED", False)
    return events


def _body(**overrides):
    data = {
        "mode": "practice",
        "part": 1,
        "topic": "Work",
    }
    data.update(overrides)
    return sessions_router.CreateSessionBody(**data)


def test_create_session_offloads_all_three_blocks_and_keeps_event_loop_responsive(monkeypatch):
    entered = threading.Event()
    release = threading.Event()

    def _blocking_rpc(_name, params):
        entered.set()
        assert release.wait(timeout=2.0)
        return _Res([{
            "id": "s-1", "user_id": params["p_user_id"], "mode": params["p_mode"],
            "part": params["p_part"], "topic": params["p_topic"], "started_at": "2026-12-23T00:00:00+00:00", "status": "in_progress",
        }])

    db = _FakeDB(rpc_hook=_blocking_rpc)
    events = _patch_common(monkeypatch, db)

    async def _run():
        loop_tid = threading.get_ident()
        task = asyncio.create_task(sessions_router.create_session(_body(), authorization="Bearer tok"))
        while not entered.is_set():
            await asyncio.sleep(0.005)
        # While Block 3 holds the DB thread, another coroutine must run immediately.
        other_ran = True
        release.set()
        out = await task
        return loop_tid, other_ran, out

    loop_tid, other_ran, out = asyncio.run(_run())
    assert other_ran is True
    assert out["session_id"] == "s-1"

    ev_map = dict(events)
    assert ev_map["require_active"] != loop_tid
    assert ev_map["require_permission"] != loop_tid
    assert ev_map["admin_check"] != loop_tid
    assert ev_map["quota"] != loop_tid
    assert ev_map["admit_start"] == loop_tid
    assert ev_map["bind:True"] == loop_tid
    assert all(tid != loop_tid for _op, tid in db.threads)

    names = [name for name, _tid in events]
    assert names.index("quota") < names.index("admit_start") < names.index("bind:True")


def test_create_session_order_quota_then_credits_402_before_admit_start(monkeypatch):
    db = _FakeDB()
    events = _patch_common(monkeypatch, db)
    from services import credits

    def _no_credits(*_a, **_k):
        events.append(("credits", threading.get_ident()))
        return {"metered": True, "balance": 0, "required": 3, "credit_source": "personal"}

    monkeypatch.setattr(credits, "check_full_test_credits", _no_credits)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(sessions_router.create_session(_body(mode="test_full", part=1), authorization="Bearer tok"))

    assert exc.value.status_code == 402
    names = [name for name, _tid in events]
    assert names.index("quota") < names.index("credits")
    assert "admit_start" not in names
    assert db.rpc_calls == []


def test_double_click_same_client_session_id_returns_one_session(monkeypatch):
    stored: dict[str, dict] = {}
    lock = threading.Lock()
    client_id = uuid4()

    def _rpc(_name, params):
        sid = params["p_session_id"]
        with lock:
            if sid in stored:
                return _Res([{"created": False, "session_data": stored[sid]}])
            row = {
                "id": sid, "user_id": params["p_user_id"], "mode": params["p_mode"],
                "part": params["p_part"], "topic": params["p_topic"], "started_at": "2026-12-23T00:00:00+00:00", "status": "in_progress",
            }
            stored[sid] = row
            return _Res([{"created": True, "session_data": row}])

    db = _FakeDB(rpc_hook=_rpc)
    events = _patch_common(monkeypatch, db)
    monkeypatch.setattr(sessions_router.settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", True)
    monkeypatch.setattr(sessions_router.settings, "SPEAKING_CREATION_RECEIPT_ENABLED", True)
    monkeypatch.setattr(sessions_router, "_owned_session_exists", lambda _u, _c: False)

    async def _run():
        return await asyncio.gather(
            sessions_router.create_session(_body(client_session_id=client_id), authorization="Bearer tok"),
            sessions_router.create_session(_body(client_session_id=client_id), authorization="Bearer tok"),
        )

    r1, r2 = asyncio.run(_run())
    assert r1["session_id"] == r2["session_id"] == str(client_id)
    assert len(stored) == 1
    binds = sorted(name for name, _tid in events if name.startswith("bind:"))
    assert binds == ["bind:False", "bind:True"]


def test_concurrent_part2_conflict_replays_with_started_false_or_409(monkeypatch):
    existing = {
        "id": "s-p2-existing", "user_id": "u-1", "mode": "test_full",
        "part": 2, "topic": "Work", "started_at": "2026-12-23T00:00:00+00:00",
        "status": "in_progress", "full_test_attempt_id": "ft-1",
    }

    def _dup_update(_table, _payload, _filters):
        raise RuntimeError("duplicate key value violates unique constraint uq_sessions_full_test_attempt_part")

    db = _FakeDB(update_hook=_dup_update)
    events = _patch_common(monkeypatch, db)
    monkeypatch.setattr(sessions_router, "_resolve_full_test_attempt_id", lambda _u, _b: "ft-1")
    seq = iter([None, existing])
    monkeypatch.setattr(sessions_router, "_find_replayable_full_test_part", lambda _u, _a, _b: next(seq))

    out = asyncio.run(sessions_router.create_session(_body(mode="test_full", part=2), authorization="Bearer tok"))
    assert out["session_id"] == "s-p2-existing"
    assert db.deletes
    assert any(name == "bind:False" for name, _tid in events)
    assert not any(name == "bind:True" for name, _tid in events)

    # Without replayable row -> 409
    monkeypatch.setattr(sessions_router, "_find_replayable_full_test_part", lambda _u, _a, _b: None)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(sessions_router.create_session(_body(mode="test_full", part=2), authorization="Bearer tok"))
    assert exc.value.status_code == 409


def test_class_item_bind_failure_deletes_session_and_returns_500(monkeypatch):
    db = _FakeDB()
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(sessions_router, "validate_class_item_for_session", lambda *_a, **_k: None)
    monkeypatch.setattr(sessions_router, "attach_session_to_class_item", lambda *_a, **_k: False)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(sessions_router.create_session(_body(class_assignment_item_id="item-1"), authorization="Bearer tok"))

    assert exc.value.status_code == 500
    assert len(db.deletes) == 1
    assert db.deletes[0][0] == "sessions"


def test_cancel_after_rpc_still_completes_class_item_binding_in_block3(monkeypatch):
    rpc_entered = threading.Event()
    rpc_release = threading.Event()
    bound = threading.Event()

    def _rpc(_name, params):
        rpc_entered.set()
        assert rpc_release.wait(timeout=2.0)
        return _Res([{
            "id": "s-cancel", "user_id": params["p_user_id"], "mode": params["p_mode"],
            "part": params["p_part"], "topic": params["p_topic"], "started_at": "2026-12-23T00:00:00+00:00", "status": "in_progress",
        }])

    db = _FakeDB(rpc_hook=_rpc)
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(sessions_router, "validate_class_item_for_session", lambda *_a, **_k: None)
    monkeypatch.setattr(
        sessions_router,
        "attach_session_to_class_item",
        lambda *_a, **_k: (bound.set() or True),
    )

    async def _run():
        task = asyncio.create_task(
            sessions_router.create_session(_body(class_assignment_item_id="item-1"), authorization="Bearer tok"),
        )
        while not rpc_entered.is_set():
            await asyncio.sleep(0.005)
        task.cancel()
        rpc_release.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(_run())
    assert bound.wait(timeout=2.0) is True


def test_v4_timeout_does_not_call_legacy_rpc_fallback(monkeypatch):
    def _timeout(_name, _params):
        raise TimeoutError("statement timeout")

    db = _FakeDB(rpc_hook=_timeout)
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(sessions_router.settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", True)
    monkeypatch.setattr(sessions_router.settings, "SPEAKING_CREATION_RECEIPT_ENABLED", True)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(sessions_router.create_session(_body(), authorization="Bearer tok"))

    assert exc.value.status_code == 500
    assert [name for name, _p in db.rpc_calls] == ["fn_create_session_daily_capped_v4"]


def test_v4_pgrst202_falls_back_to_legacy_rpc(monkeypatch):
    class _MissingRpc(Exception):
        code = "PGRST202"
        message = "Could not find the function public.fn_create_session_daily_capped_v4"

    def _hook(name, params):
        if name == "fn_create_session_daily_capped_v4":
            raise _MissingRpc()
        return _Res([{
            "id": "s-legacy", "user_id": params["p_user_id"], "mode": params["p_mode"],
            "part": params["p_part"], "topic": params["p_topic"], "started_at": "2026-12-23T00:00:00+00:00", "status": "in_progress",
        }])

    db = _FakeDB(rpc_hook=_hook)
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(sessions_router.settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", True)
    monkeypatch.setattr(sessions_router.settings, "SPEAKING_CREATION_RECEIPT_ENABLED", True)

    out = asyncio.run(sessions_router.create_session(_body(), authorization="Bearer tok"))
    assert out["session_id"] == "s-legacy"
    assert [name for name, _p in db.rpc_calls] == [
        "fn_create_session_daily_capped_v4",
        "fn_create_session_daily_capped",
    ]
