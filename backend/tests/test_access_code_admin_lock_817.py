"""Mục 817 — In-process per-code lock serializes delete_access_code and reassign_code."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

from fastapi import HTTPException

from routers.admin import access_code_admin as mod


class _LockedFakeDB:
    """Thread-safe minimal PostgREST mock with optional hook after SELECT."""

    def __init__(self, codes: list[dict], assignments: list[dict], on_select=None):
        self._guard = threading.Lock()
        self.codes = [dict(r) for r in codes]
        self.assignments = [dict(r) for r in assignments]
        self._on_select = on_select

    def table(self, name: str):
        return _Query(self, name)


class _Query:
    def __init__(self, db: _LockedFakeDB, name: str):
        self._db = db
        self._name = name
        self._op = "select"
        self._count = None
        self._payload = None
        self._filters: list[tuple[str, object]] = []
        self._limit: int | None = None

    def select(self, _cols="*", count=None):
        self._op = "select"
        self._count = count
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def upsert(self, payload: dict, on_conflict=None):
        self._op = "upsert"
        self._payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self._filters.append((col, val))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def _rows(self):
        return self._db.codes if self._name == "access_codes" else self._db.assignments

    def _matches(self, row: dict) -> bool:
        return all(row.get(k) == v for k, v in self._filters)

    def execute(self):
        with self._db._guard:
            rows = self._rows()
            matched = [r for r in rows if self._matches(r)]
            if self._op == "select":
                out = [dict(r) for r in (matched[: self._limit] if self._limit else matched)]
                cnt = len(matched) if self._count == "exact" else None
                res = SimpleNamespace(data=out, count=cnt)
            elif self._op == "update":
                out = []
                for r in matched:
                    r.update(self._payload)
                    out.append(dict(r))
                res = SimpleNamespace(data=out, count=None)
            elif self._op == "upsert":
                existing = next(
                    (r for r in rows if r.get("code_id") == self._payload.get("code_id")
                     and r.get("user_id") == self._payload.get("user_id")),
                    None,
                )
                if existing is not None:
                    existing.update(self._payload)
                    res = SimpleNamespace(data=[dict(existing)], count=None)
                else:
                    row = {"id": f"a-{len(rows) + 1}", **self._payload}
                    rows.append(row)
                    res = SimpleNamespace(data=[dict(row)], count=None)
            else:
                raise AssertionError(f"unexpected op {self._op}")
        if self._op == "select" and self._db._on_select is not None:
            self._db._on_select(self._name, list(self._filters))
        return res


def _patch_common(monkeypatch, db: _LockedFakeDB) -> list[tuple]:
    audits: list[tuple] = []

    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    def _fake_assign(code_id, user_id, admin_id, reason):
        db.table("user_code_assignments").upsert(
            {"code_id": code_id, "user_id": user_id, "is_active": True, "assigned_by": admin_id, "reason": reason}
        ).execute()

    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "require_admin", _fake_admin)
    monkeypatch.setattr(mod, "_assign_user_to_code", _fake_assign)
    monkeypatch.setattr(mod, "_activate_user_for_code", lambda *_a, **_k: None)
    monkeypatch.setattr(mod, "_audit_entitlement", lambda *a, **k: audits.append((a, k)))
    return audits


def _run_pair(fn_a, fn_b):
    results = [None, None]

    def _wrap(idx, fn):
        try:
            results[idx] = asyncio.run(fn())
        except HTTPException as exc:
            results[idx] = exc.status_code

    t1 = threading.Thread(target=_wrap, args=(0, fn_a))
    t2 = threading.Thread(target=_wrap, args=(1, fn_b))
    t1.start()
    t2.start()
    t1.join(timeout=10)
    t2.join(timeout=10)
    assert not t1.is_alive() and not t2.is_alive()
    return results


def test_concurrent_reassign_same_code_is_serialized(monkeypatch):
    barrier = threading.Barrier(2, timeout=0.3)

    def _on_select(table, filters):
        if table == "user_code_assignments" and ("user_id", "u1") in filters:
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass

    db = _LockedFakeDB(
        codes=[{
            "id": "code-1", "code": "AB12", "permissions": [], "is_revoked": False,
            "is_used": True, "used_by": "u1", "used_at": "2026-01-01T00:00:00Z", "product_id": None,
        }],
        assignments=[{"id": "a-1", "code_id": "code-1", "user_id": "u1", "is_active": True}],
        on_select=_on_select,
    )
    _patch_common(monkeypatch, db)

    r1, r2 = _run_pair(
        lambda: mod.reassign_code("code-1", mod.ReassignRequest(from_user_id="u1", to_user_id="u2"), "Bearer x"),
        lambda: mod.reassign_code("code-1", mod.ReassignRequest(from_user_id="u1", to_user_id="u3"), "Bearer x"),
    )
    statuses = [200 if isinstance(r, dict) else r for r in (r1, r2)]
    assert sorted(statuses) == [200, 404], f"expected [200, 404], got {statuses}"
    active_users = {r["user_id"] for r in db.assignments if r.get("is_active")}
    assert len(active_users) == 1 and active_users <= {"u2", "u3"}
    assert db.codes[0]["is_used"] is True
    assert db.codes[0]["used_by"] == "u1"
    assert db.codes[0]["used_at"] == "2026-01-01T00:00:00Z"
    assert mod._access_code_locks == {}


def test_concurrent_delete_and_reassign_same_code_is_serialized(monkeypatch):
    barrier = threading.Barrier(2, timeout=0.3)

    def _on_select(table, _filters):
        if table == "access_codes":
            try:
                barrier.wait()
            except threading.BrokenBarrierError:
                pass

    db = _LockedFakeDB(
        codes=[{
            "id": "code-1", "code": "AB12", "permissions": [], "is_revoked": False,
            "is_used": False, "used_by": None, "used_at": None, "product_id": None,
        }],
        assignments=[{"id": "a-1", "code_id": "code-1", "user_id": "u1", "is_active": True}],
        on_select=_on_select,
    )
    _patch_common(monkeypatch, db)

    r_del, r_rea = _run_pair(
        lambda: mod.delete_access_code("code-1", "Bearer x"),
        lambda: mod.reassign_code("code-1", mod.ReassignRequest(from_user_id="u1", to_user_id="u2"), "Bearer x"),
    )
    assert r_del == 400 and isinstance(r_rea, dict) and r_rea["ok"] is True
    assert db.codes[0]["is_revoked"] is False
    assert db.codes[0]["is_used"] is False
    assert db.codes[0]["used_by"] is None
    assert db.codes[0]["used_at"] is None
    assert mod._access_code_locks == {}


def test_concurrent_different_codes_do_not_block_each_other(monkeypatch):
    barrier = threading.Barrier(2, timeout=5.0)

    def _on_select(table, filters):
        if table == "user_code_assignments" and any(k == "user_id" and v == "u1" for k, v in filters):
            barrier.wait()

    db = _LockedFakeDB(
        codes=[
            {"id": "code-1", "code": "C1", "permissions": [], "is_revoked": False, "product_id": None},
            {"id": "code-2", "code": "C2", "permissions": [], "is_revoked": False, "product_id": None},
        ],
        assignments=[
            {"id": "a-1", "code_id": "code-1", "user_id": "u1", "is_active": True},
            {"id": "a-2", "code_id": "code-2", "user_id": "u1", "is_active": True},
        ],
        on_select=_on_select,
    )
    _patch_common(monkeypatch, db)

    r1, r2 = _run_pair(
        lambda: mod.reassign_code("code-1", mod.ReassignRequest(from_user_id="u1", to_user_id="u2"), "Bearer x"),
        lambda: mod.reassign_code("code-2", mod.ReassignRequest(from_user_id="u1", to_user_id="u3"), "Bearer x"),
    )
    assert isinstance(r1, dict) and r1["ok"] is True
    assert isinstance(r2, dict) and r2["ok"] is True
    assert mod._access_code_locks == {}


def test_access_code_lock_sorts_keys_and_cleans_up():
    with mod._access_code_lock("code-b", "code-a", "code-b"):
        assert list(mod._access_code_locks.keys()) == ["code-a", "code-b"]
        assert all(entry[1] == 1 for entry in mod._access_code_locks.values())
    assert mod._access_code_locks == {}
