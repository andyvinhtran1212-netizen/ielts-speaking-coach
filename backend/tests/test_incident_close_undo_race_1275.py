"""Mục 1275 (D-1671, INCIDENT-CLOSE-UNDO-RACE-1): close vs undo feedback races.

TESTPOLICY-0057 compliant: behavioral tests over real incident_inbox + router.
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import admin_incidents
from services import incident_inbox as inbox

T1 = "2026-12-28T01:00:00+00:00"
T2 = "2026-12-28T02:00:00+00:00"
T_HAND = "2026-12-28T00:30:00+00:00"
ADMIN_ID = "admin-1275"
FP = "a" * 40


def _rows_45() -> list[dict]:
    return [
        {
            "id": f"fb-{i:02d}",
            "type": "bug",
            "skill": "reading",
            "test_id": "t1",
            "rating_de": 1,
            "rating_audio": None,
            "status": "new",
            "resolved_at": None,
            "resolved_by": None,
            "created_by": f"u-{i:02d}",
            "created_at": "2026-12-28T00:00:00+00:00",
        }
        for i in range(1, 46)
    ]


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, str, object]] = []

    def select(self, _cols: str = "*"):
        self.op = "select"
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in", col, tuple(vals)))
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeDB:
    def __init__(self, rows: list[dict], *, group_status: str = "resolved", resolved_at: str | None = T1):
        self.rows = [dict(r) for r in rows]
        self.group = {
            "source": "feedback",
            "fingerprint": FP,
            "status": group_status,
            "resolved_at": resolved_at,
            "last_seen_at": "2026-12-28T00:00:00+00:00",
        }
        self.on_close_chunk = None
        self.close_chunks = 0

    def table(self, name: str):
        return _Query(self, name)

    def _matches(self, r: dict, filters) -> bool:
        for op, col, val in filters:
            if op == "eq" and r.get(col) != val:
                return False
            if op == "in" and r.get(col) not in val:
                return False
        return True

    def execute(self, q: _Query):
        assert q.table == "user_feedback"
        if q.op == "update":
            if q.payload.get("status") == "resolved":
                self.close_chunks += 1
                matched = []
                for r in self.rows:
                    if self._matches(r, q.filters):
                        r.update(q.payload)
                        matched.append(dict(r))
                if self.on_close_chunk:
                    self.on_close_chunk(self.close_chunks)
                return SimpleNamespace(data=matched)
            matched = []
            for r in self.rows:
                if self._matches(r, q.filters):
                    r.update(q.payload)
                    matched.append(dict(r))
            return SimpleNamespace(data=matched)
        raise AssertionError(f"Unexpected op: {q.op}")


def _make_group(rows: list[dict]):
    return SimpleNamespace(
        source="feedback",
        fingerprint=FP,
        count=len(rows),
        open_count=sum(1 for r in rows if r["status"] == "new"),
        first_at="2026-12-28T00:00:00+00:00",
        last_at="2026-12-28T00:00:00+00:00",
        record_ids=[r["id"] for r in rows],
        open_record_ids=[r["id"] for r in rows if r["status"] == "new"],
        times=["2026-12-28T00:00:00+00:00"] * len(rows),
        unrecovered_times=["2026-12-28T00:00:00+00:00"] * len(rows),
        recovered_count=0,
        all_closed=all(r["status"] != "new" for r in rows),
        learner_ids={r["created_by"] for r in rows},
    )


def _wire_inbox(monkeypatch, db: _FakeDB):
    monkeypatch.setattr(inbox, "_ID_CHUNK", 20)
    monkeypatch.setattr(inbox, "supabase_admin", db)
    monkeypatch.setattr(inbox, "stored_states", lambda _keys=None: {("feedback", FP): dict(db.group)})


def _wire_app(monkeypatch, db: _FakeDB):
    _wire_inbox(monkeypatch, db)
    app = FastAPI()
    app.include_router(admin_incidents.router)

    async def fake_admin(_auth=None):
        return {"id": ADMIN_ID}

    monkeypatch.setattr(admin_incidents, "require_admin", fake_admin)

    def fake_snapshot(_sources):
        g = _make_group(db.rows)
        return inbox.Snapshot(groups={("feedback", FP): g})

    monkeypatch.setattr(inbox, "snapshot", fake_snapshot)

    def fake_transition(_src, _fp, action, _actor, _last_seen, _note, _closed_before=False):
        if action == "reopen":
            db.group["status"] = "new"
            db.group["resolved_at"] = None
            return {"status": "new", "changed": True}
        raise AssertionError(action)

    monkeypatch.setattr(inbox, "transition", fake_transition)
    return TestClient(app)


def test_race_1_undo_before_close_writes_refuses_and_keeps_45_new(monkeypatch):
    db = _FakeDB(_rows_45(), group_status="new", resolved_at=None)
    _wire_inbox(monkeypatch, db)
    with pytest.raises(RuntimeError, match="not closed"):
        inbox.close_feedback_rows(FP, [r["id"] for r in db.rows], ADMIN_ID)
    assert db.close_chunks == 0
    assert all(r["status"] == "new" for r in db.rows)


def test_race_2_undo_between_chunks_rolls_back_all_45_rows(monkeypatch):
    db = _FakeDB(_rows_45(), group_status="resolved", resolved_at=T1)
    _wire_inbox(monkeypatch, db)

    def undo_after_chunk_1(n: int):
        if n == 1:
            db.group["status"] = "new"
            db.group["resolved_at"] = None

    db.on_close_chunk = undo_after_chunk_1
    inbox.close_feedback_rows(FP, [r["id"] for r in db.rows], ADMIN_ID)
    assert db.close_chunks == 3  # 20 + 20 + 5
    assert all(r["status"] == "new" and r["resolved_at"] is None for r in db.rows)


def test_race_3_undo_after_close_reread_reopens_all_45_rows_on_second_pass(monkeypatch):
    """Interleaving 3: close re-reads group (still sees T1) and exits; then
    rows stamped T1 appear BEFORE undo's transition clears T1 from the group.
    The post-transition reopen pass in admin_incidents MUST reopen all 45."""
    rows = _rows_45()
    db = _FakeDB(rows, group_status="resolved", resolved_at=T1)
    client = _wire_app(monkeypatch, db)

    real_transition = inbox.transition

    def transition_after_late_close_write(*args):
        # Simulate close writing all 45 rows stamped T1 right AFTER undo's pre-pass
        # and close's own re-read saw resolved_at = T1.
        for r in db.rows:
            r["status"] = "resolved"
            r["resolved_at"] = T1
            r["resolved_by"] = ADMIN_ID
        return real_transition(*args)

    monkeypatch.setattr(inbox, "transition", transition_after_late_close_write)

    res = client.post("/admin/incidents/groups/bulk", json={
        "action": "reopen",
        "groups": [{"source": "feedback", "fingerprint": FP, "expected_count": 45}],
    })
    assert res.status_code == 200
    assert res.json()["changed"] == 1
    assert db.group["status"] == "new"
    assert all(r["status"] == "new" and r["resolved_at"] is None for r in db.rows)


def test_t2_and_manual_closed_rows_are_never_reopened(monkeypatch):
    rows = _rows_45()
    # Row 0 closed manually earlier, row 1 re-closed later under T2.
    rows[0].update({"status": "resolved", "resolved_at": T_HAND, "resolved_by": "hand"})
    rows[1].update({"status": "resolved", "resolved_at": T2, "resolved_by": "other"})
    for r in rows[2:]:
        r.update({"status": "resolved", "resolved_at": T1, "resolved_by": ADMIN_ID})

    db = _FakeDB(rows, group_status="resolved", resolved_at=T1)
    client = _wire_app(monkeypatch, db)

    res = client.post("/admin/incidents/groups/bulk", json={
        "action": "reopen",
        "groups": [{"source": "feedback", "fingerprint": FP, "expected_count": 45}],
    })
    assert res.status_code == 200
    assert db.rows[0]["status"] == "resolved" and db.rows[0]["resolved_at"] == T_HAND
    assert db.rows[1]["status"] == "resolved" and db.rows[1]["resolved_at"] == T2
    assert all(r["status"] == "new" and r["resolved_at"] is None for r in db.rows[2:])


def test_close_rollback_leaves_t2_and_manual_rows_alone(monkeypatch):
    rows = _rows_45()
    rows[0].update({"status": "resolved", "resolved_at": T_HAND, "resolved_by": "hand"})
    db = _FakeDB(rows, group_status="resolved", resolved_at=T1)
    _wire_inbox(monkeypatch, db)

    def race_t2(n: int):
        if n == 2:
            # Row 1 gets re-closed with T2 while group flips to T2.
            db.rows[1]["resolved_at"] = T2
            db.group["resolved_at"] = T2

    db.on_close_chunk = race_t2
    inbox.close_feedback_rows(FP, [r["id"] for r in db.rows], ADMIN_ID)
    assert db.rows[0]["status"] == "resolved" and db.rows[0]["resolved_at"] == T_HAND
    assert db.rows[1]["status"] == "resolved" and db.rows[1]["resolved_at"] == T2
    assert all(r["status"] == "new" for r in db.rows[2:])


def test_post_transition_reopen_retries_once_then_warns_and_logs(monkeypatch, caplog):
    rows = _rows_45()
    for r in rows:
        r.update({"status": "resolved", "resolved_at": T1, "resolved_by": ADMIN_ID})
    db = _FakeDB(rows, group_status="resolved", resolved_at=T1)
    client = _wire_app(monkeypatch, db)

    real_reopen = inbox.reopen_feedback_rows
    calls = {"n": 0}

    def flaky_reopen(group, stored):
        calls["n"] += 1
        if calls["n"] >= 2:
            raise RuntimeError("transient boom")
        return real_reopen(group, stored)

    monkeypatch.setattr(inbox, "reopen_feedback_rows", flaky_reopen)
    with caplog.at_level(logging.ERROR):
        res = client.post("/admin/incidents/groups/bulk", json={
            "action": "reopen",
            "groups": [{"source": "feedback", "fingerprint": FP, "expected_count": 45}],
        })
    assert res.status_code == 200
    body = res.json()
    assert body["changed"] == 1
    assert calls["n"] == 3  # 1 pre-transition + 1 post-transition + 1 retry
    assert body["warnings"] == [
        "Đã mở lại nhóm nhưng chưa mở lại được hết dòng phản hồi. Hãy kiểm tra trang Phản hồi."
    ]
    assert any("post-transition reopen failed after retry" in r.getMessage() for r in caplog.records)


def test_close_that_fails_after_undo_reopens_the_chunks_it_already_wrote(monkeypatch):
    db = _FakeDB(_rows_45(), group_status="resolved", resolved_at=T1)
    _wire_inbox(monkeypatch, db)

    def undo_then_lose_the_reply(n: int):
        if n == 1:
            db.group.update(status="new", resolved_at=None)
        if n == 2:  # applied, but the reply never came back
            raise RuntimeError("read timeout")

    db.on_close_chunk = undo_then_lose_the_reply
    with pytest.raises(RuntimeError, match="read timeout"):
        inbox.close_feedback_rows(FP, [r["id"] for r in db.rows], ADMIN_ID)
    assert db.close_chunks == 2
    assert all(r["status"] == "new" and r["resolved_at"] is None for r in db.rows)


def test_close_retries_the_check_after_its_writes_once(monkeypatch):
    db = _FakeDB(_rows_45(), group_status="resolved", resolved_at=T1)
    _wire_inbox(monkeypatch, db)
    reads = {"n": 0}

    def flaky_stored_states(_keys=None):
        reads["n"] += 1
        if reads["n"] == 2:
            db.group.update(status="new", resolved_at=None)
            raise RuntimeError("connect timeout")
        return {("feedback", FP): dict(db.group)}

    monkeypatch.setattr(inbox, "stored_states", flaky_stored_states)
    inbox.close_feedback_rows(FP, [r["id"] for r in db.rows], ADMIN_ID)
    assert reads["n"] == 3
    assert all(r["status"] == "new" and r["resolved_at"] is None for r in db.rows)
