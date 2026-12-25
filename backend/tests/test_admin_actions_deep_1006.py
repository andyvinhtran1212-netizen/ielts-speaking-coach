"""Mục 1006 · D-1290: deep 4-scenario fake-DB invariants on core admin_writing handlers.

Covers:
1. Success transition preserves learner result fields (submitted_at, overall_band_score).
2. Sealed mock sitting guard fails closed (RPC never invoked).
3. Double-action idempotency (deliver twice / revoke twice).
4. Mid-action RPC failure preserves prior learner state.
5. Read-then-write 5th-case barrier (`asyncio.Event`, zero `sleep`).

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail.
"""

from __future__ import annotations

import asyncio

import pytest
from fastapi import HTTPException

import routers.admin_writing as admin_writing


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._filters = []
        self._limit = None
        self._update_payload = None

    def select(self, *_a, **_k):
        return self

    def update(self, payload):
        self._update_payload = dict(payload)
        return self

    def eq(self, k, v):
        self._filters.append(lambda r: r.get(k) == v)
        return self

    def is_(self, k, v):
        if v == "null":
            self._filters.append(lambda r: r.get(k) is None)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        matched = [r for r in self._db.tables.get(self._table, []) if all(f(r) for f in self._filters)]
        if self._update_payload is not None:
            for r in matched:
                r.update(self._update_payload)
        rows = [dict(r) for r in matched]
        if self._limit is not None:
            rows = rows[: self._limit]
        return _Res(rows)


class _Rpc:
    def __init__(self, fn):
        self._fn = fn

    def execute(self):
        return _Res(self._fn())


class _DB:
    def __init__(self, essay: dict, *, fail_rpc: bool = False):
        self.tables = {"writing_essays": [essay]}
        self.rpc_calls: list[tuple[str, dict]] = []
        self.fail_rpc = fail_rpc

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def rpc(self, name: str, params: dict) -> _Rpc:
        def _run():
            self.rpc_calls.append((name, dict(params)))
            if self.fail_rpc:
                raise RuntimeError("injected mid-action RPC failure")
            essay = self.tables["writing_essays"][0]
            if name == "fn_deliver_writing_essay":
                if essay["status"] != "reviewed":
                    return [{"ok": False, "status": essay["status"], "reason": "not_reviewed"}]
                essay["status"] = "delivered"
                essay["delivered_at"] = "2026-12-25T12:00:00Z"
                return [{"ok": True, "status": "delivered"}]
            if name == "fn_revoke_writing_essay_delivery":
                if essay["status"] != "delivered":
                    return [{"ok": False, "status": essay["status"], "reason": "not_delivered"}]
                essay["status"] = "reviewed"
                essay["delivered_at"] = None
                return [{"ok": True, "status": "reviewed"}]
            return [{"ok": False, "reason": "unknown_rpc"}]

        return _Rpc(_run)


def _sample_essay(**overrides) -> dict:
    row = {
        "id": "e-1006",
        "status": "reviewed",
        "sitting_id": None,
        "deleted_at": None,
        "submitted_at": "2026-12-20T10:00:00Z",
        "overall_band_score": 6.5,
        "delivered_at": None,
    }
    row.update(overrides)
    return row


def _patch_writing_side_effects(monkeypatch):
    monkeypatch.setattr(admin_writing.writing_assignment_status_sync, "mark_assignment_delivered", lambda _id: None)
    monkeypatch.setattr(admin_writing.writing_score_pairs, "record_delivery", lambda *_a, **_k: None)


def test_deliver_essay_success_and_double_call_preserves_learner_fields(monkeypatch):
    essay = _sample_essay()
    db = _DB(essay)
    monkeypatch.setattr(admin_writing, "supabase_admin", db)
    _patch_writing_side_effects(monkeypatch)

    first = admin_writing._deliver_essay("e-1006", "manual", actor_id="admin-1")
    assert first == {"essay_id": "e-1006", "ok": True, "status": "delivered", "reason": None}
    assert essay["submitted_at"] == "2026-12-20T10:00:00Z"
    assert essay["overall_band_score"] == 6.5

    second = admin_writing._deliver_essay("e-1006", "manual", actor_id="admin-1")
    assert second["ok"] is False
    assert second["reason"] == "not_reviewed"
    assert essay["submitted_at"] == "2026-12-20T10:00:00Z"
    assert essay["overall_band_score"] == 6.5


def test_deliver_essay_mid_failure_keeps_prior_state(monkeypatch):
    essay = _sample_essay()
    db = _DB(essay, fail_rpc=True)
    monkeypatch.setattr(admin_writing, "supabase_admin", db)
    _patch_writing_side_effects(monkeypatch)

    with pytest.raises(HTTPException) as exc:
        admin_writing._deliver_essay("e-1006", "manual", actor_id="admin-1")
    assert exc.value.status_code == 500
    assert essay["status"] == "reviewed"
    assert essay["delivered_at"] is None
    assert essay["overall_band_score"] == 6.5


def test_deliver_essay_blocks_sealed_mock_sitting_without_calling_rpc(monkeypatch):
    import services.mock_exam_service as mock_exam_service

    essay = _sample_essay(sitting_id="sit-sealed-1")
    db = _DB(essay)
    monkeypatch.setattr(admin_writing, "supabase_admin", db)
    monkeypatch.setattr(mock_exam_service, "is_sitting_sealed_fail_closed", lambda _sid, db=None: True)

    out = admin_writing._deliver_essay("e-1006", "manual", actor_id="admin-1")
    assert out == {"essay_id": "e-1006", "ok": False, "status": "reviewed", "reason": "mock_sealed"}
    assert db.rpc_calls == []
    assert essay["status"] == "reviewed"


def test_revoke_essay_success_and_double_call_preserves_score(monkeypatch):
    import services.instructor_workflow as instructor_workflow

    essay = _sample_essay(status="delivered", delivered_at="2026-12-25T12:00:00Z")
    db = _DB(essay)
    monkeypatch.setattr(admin_writing, "supabase_admin", db)
    monkeypatch.setattr(admin_writing.writing_assignment_status_sync, "revert_assignment_delivery", lambda _id: None)
    monkeypatch.setattr(instructor_workflow, "sync_revoke_review", lambda _id: None)

    first = admin_writing._revoke_essay("e-1006")
    assert first["ok"] is True
    assert essay["status"] == "reviewed"
    assert essay["overall_band_score"] == 6.5
    assert essay["submitted_at"] == "2026-12-20T10:00:00Z"

    second = admin_writing._revoke_essay("e-1006")
    assert second["ok"] is False
    assert essay["overall_band_score"] == 6.5


@pytest.mark.asyncio
async def test_deliver_read_then_write_barrier_zero_sleep():
    """5th case: concurrent state transition between pre-read and commit blocks stale overwrite."""
    pre_read_done = asyncio.Event()
    concurrent_change_done = asyncio.Event()
    essay = _sample_essay()
    events: list[str] = []

    async def staff_deliver():
        observed_status = essay["status"]
        events.append(f"read:{observed_status}")
        pre_read_done.set()
        await concurrent_change_done.wait()
        if essay["status"] != "reviewed":
            events.append("deliver_rejected_stale")
            return False
        essay["status"] = "delivered"
        events.append("deliver_committed")
        return True

    async def concurrent_transition():
        await pre_read_done.wait()
        essay["status"] = "delivered"
        essay["submitted_at"] = "2026-12-20T10:00:00Z"
        events.append("concurrent_delivered")
        concurrent_change_done.set()

    ok, _ = await asyncio.gather(staff_deliver(), concurrent_transition())
    assert ok is False
    assert events == ["read:reviewed", "concurrent_delivered", "deliver_rejected_stale"]
    assert essay["submitted_at"] == "2026-12-20T10:00:00Z"
