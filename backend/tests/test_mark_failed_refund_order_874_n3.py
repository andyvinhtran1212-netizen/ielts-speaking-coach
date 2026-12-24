"""Mục 874 · D-1111 · Nhánh 3 tests.

Verifies:
1. _mark_failed executes idempotent resource returns BEFORE closing writing_jobs.
2. credit release uses release_for_resource_verified; 'failed' keeps the job open
   for the reaper without incrementing attempt_count and logs once per sweep.
3. self-practice release failure does not block closing the job (separate sweep).
4. KillAfterWriteDB mid-crash leaves job open; next reaper sweep finishes refund
   and closes the job cleanly without double-refunding.
5. Stale-job trap: when a newer job exists on the same essay (e.g. admin regrade),
   the reaper closes the old job only — never requeues, never touches essay or refunds.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from services import essay_service


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str) -> None:
        self.db = db
        self.table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None

    def select(self, *a, **kw):
        self._op = "select"
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col, val):
        self._filters.append(("neq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def lt(self, col, val):
        self._filters.append(("lt", col, val))
        return self

    def limit(self, n):
        self._limit = int(n)
        return self

    def order(self, *a, **kw):
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col)
            if op == "eq" and rv != val:
                return False
            if op == "neq" and rv == val:
                return False
            if op == "in" and rv not in val:
                return False
            if op == "is" and val == "null" and rv is not None:
                return False
            if op == "lt" and (rv is None or str(rv) >= str(val)):
                return False
        return True

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self._op == "select":
            out = [dict(r) for r in rows if self._matches(r)]
            if self._limit is not None:
                out = out[:self._limit]
            return SimpleNamespace(data=out)
        if self._op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    if self.db.kill_on == (self.table, self._payload.get("status")):
                        self.db.kill_on = None
                        raise RuntimeError("simulated crash")
                    r.update(self._payload)
                    updated.append(dict(r))
            if self.table == "writing_jobs" and self._payload.get("status") == "failed":
                self.db.events.append("job_closed")
            return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, kill_on=None) -> None:
        self.tables = tables
        self.kill_on = kill_on
        self.events: list[str] = []
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict):
        self.rpc_calls.append((name, dict(params)))
        self.events.append(f"rpc:{name}")
        return SimpleNamespace(execute=lambda: SimpleNamespace(data={"status": "refunded"}))


def _base_tables(is_sp: bool = False) -> dict[str, list[dict]]:
    old_ts = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    return {
        "writing_essays": [{
            "id": "e1", "status": "grading", "grading_tier": "standard",
            "selected_model": "gemini-2.5-pro", "deleted_at": None,
            "error_message": None, "is_self_practice": is_sp,
        }],
        "writing_jobs": [{
            "id": "j1", "essay_id": "e1", "status": "running",
            "created_at": old_ts, "started_at": old_ts,
            "attempt_count": 2, "max_attempts": 2, "job_payload": {},
        }],
        "writing_assignments": [{
            "id": "a1", "essay_id": "e1", "status": "graded",
            "graded_at": old_ts, "delivered_at": None,
        }],
    }


def test_mark_failed_refunds_before_closing_job_and_is_idempotent():
    db = _FakeDB(_base_tables(is_sp=True))
    released = {"count": 0}

    def fake_revert(eid):
        db.events.append("revert_assignment")
        for r in db.tables["writing_assignments"]:
            if r["essay_id"] == eid and r["status"] == "graded":
                r["status"] = "submitted"

    def fake_credit_release(rtype, rid, reason):
        db.events.append("credit_release")
        if released["count"] == 0:
            released["count"] += 1
            return "released"
        return "already_released"

    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.writing_assignment_status_sync, "revert_assignment_to_submitted", fake_revert), \
         patch.object(essay_service.credits, "release_for_resource_verified", fake_credit_release):
        ok1 = essay_service._mark_failed(
            "e1", "j1", RuntimeError("boom"), kind="TestError",
            expected_job_status="running", expected_attempt_count=2, enforce_cas=True,
        )
        ok2 = essay_service._mark_failed(
            "e1", "j1", RuntimeError("boom"), kind="TestError",
            expected_job_status="running", expected_attempt_count=2, enforce_cas=True,
        )

    assert ok1 is True
    assert ok2 is False
    assert db.events == [
        "revert_assignment",
        "credit_release",
        "rpc:fn_writing_self_practice_release",
        "job_closed",
    ]
    assert released["count"] == 1
    assert db.tables["writing_assignments"][0]["status"] == "submitted"
    assert db.tables["writing_jobs"][0]["status"] == "failed"


def test_credit_release_failure_leaves_job_open_no_attempt_bump_logs_once(caplog):
    db = _FakeDB(_base_tables())
    credit_state = {"result": "failed"}

    def fake_credit_release(_rtype, _rid, _reason):
        return credit_state["result"]

    def fake_revert(eid):
        for r in db.tables["writing_assignments"]:
            if r["essay_id"] == eid and r["status"] == "graded":
                r["status"] = "submitted"

    later = datetime.now(timezone.utc) + timedelta(hours=3)
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.writing_assignment_status_sync, "revert_assignment_to_submitted", fake_revert), \
         patch.object(essay_service.credits, "release_for_resource_verified", fake_credit_release), \
         patch.object(essay_service, "observe_writing_batch", lambda *_: None), \
         caplog.at_level(logging.WARNING):
        # First terminal write fails credit release → job stays open
        ok = essay_service._mark_failed(
            "e1", "j1", RuntimeError("boom"), kind="TestError",
            expected_job_status="running", expected_attempt_count=2, enforce_cas=True,
        )
        assert ok is False
        assert db.tables["writing_essays"][0]["status"] == "failed"
        assert db.tables["writing_jobs"][0]["status"] == "running"
        assert db.tables["writing_jobs"][0]["attempt_count"] == 2

        # Sweep 1 (after timeout): still failing → 1 warning, job stays open, attempt_count unchanged
        caplog.clear()
        s1 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=later))
        warns1 = [r for r in caplog.records if "leaving job open for reaper" in r.message]
        assert len(warns1) == 1
        assert s1["skipped"] == 1 and s1["failed"] == 0
        assert db.tables["writing_jobs"][0]["status"] == "running"
        assert db.tables["writing_jobs"][0]["attempt_count"] == 2

        # Sweep 2 (after timeout): credit release succeeds → job closes cleanly
        credit_state["result"] = "released"
        s2 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=later + timedelta(hours=3)))
        assert s2["failed"] == 1
        assert db.tables["writing_jobs"][0]["status"] == "failed"
        assert db.tables["writing_jobs"][0]["attempt_count"] == 2


def test_kill_after_essay_write_recovered_on_next_sweep():
    db = _FakeDB(_base_tables(), kill_on=("writing_jobs", "failed"))
    credits_released = {"n": 0}

    def fake_credit_release(_rtype, _rid, _reason):
        credits_released["n"] += 1
        return "released" if credits_released["n"] == 1 else "already_released"

    def fake_revert(eid):
        for r in db.tables["writing_assignments"]:
            if r["essay_id"] == eid and r["status"] == "graded":
                r["status"] = "submitted"

    later = datetime.now(timezone.utc) + timedelta(hours=3)
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.writing_assignment_status_sync, "revert_assignment_to_submitted", fake_revert), \
         patch.object(essay_service.credits, "release_for_resource_verified", fake_credit_release), \
         patch.object(essay_service, "observe_writing_batch", lambda *_: None):
        ok = essay_service._mark_failed(
            "e1", "j1", RuntimeError("boom"), kind="TestError",
            expected_job_status="running", expected_attempt_count=2, enforce_cas=True,
        )
        assert ok is False
        assert db.tables["writing_essays"][0]["status"] == "failed"
        assert db.tables["writing_jobs"][0]["status"] == "running"

        s = asyncio.run(essay_service.reap_stuck_grading_jobs(now=later))
        assert s["failed"] == 1
        assert db.tables["writing_jobs"][0]["status"] == "failed"
        assert db.tables["writing_assignments"][0]["status"] == "submitted"


def test_stale_old_job_closed_only_when_newer_job_exists():
    now = datetime.now(timezone.utc)
    old_ts = (now - timedelta(hours=2)).isoformat()
    new_ts = (now - timedelta(minutes=1)).isoformat()
    db = _FakeDB({
        "writing_essays": [{
            "id": "e1", "status": "grading", "grading_tier": "standard",
            "selected_model": "gemini-2.5-pro", "deleted_at": None,
            "error_message": None, "is_self_practice": False,
        }],
        "writing_jobs": [
            {
                "id": "j-old", "essay_id": "e1", "status": "running",
                "created_at": old_ts, "started_at": old_ts,
                "attempt_count": 1, "max_attempts": 2, "job_payload": {},
            },
            {
                "id": "j-new", "essay_id": "e1", "status": "queued",
                "created_at": new_ts, "started_at": None,
                "attempt_count": 0, "max_attempts": 2, "job_payload": {},
            },
        ],
        "writing_assignments": [{
            "id": "a1", "essay_id": "e1", "status": "graded",
            "graded_at": old_ts, "delivered_at": None,
        }],
    })
    requeued = []
    refunded = []
    recorded = []

    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service, "_schedule_requeue", lambda *a, **kw: requeued.append(a)), \
         patch.object(essay_service, "_record_attempt_failure", lambda *a, **kw: recorded.append(a)), \
         patch.object(essay_service.credits, "release_for_resource_verified", lambda *a: refunded.append(a) or "released"):
        summary = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))

    assert summary["requeued"] == 0
    assert summary["failed"] == 0
    assert summary["skipped"] == 1
    assert requeued == []
    assert refunded == []
    assert recorded == []
    assert db.tables["writing_essays"][0]["status"] == "grading"
    assert db.tables["writing_assignments"][0]["status"] == "graded"
    by_id = {j["id"]: j for j in db.tables["writing_jobs"]}
    assert by_id["j-old"]["status"] == "failed"
    assert by_id["j-new"]["status"] == "queued"


def test_self_practice_release_failure_does_not_block_job_close():
    db = _FakeDB(_base_tables(is_sp=True))

    def broken_rpc(_name, _params):
        raise RuntimeError("sp rpc down")

    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(db, "rpc", broken_rpc), \
         patch.object(essay_service.credits, "release_for_resource_verified", lambda *_: "no_hold"):
        ok = essay_service._mark_failed(
            "e1", "j1", RuntimeError("boom"), kind="TestError",
            expected_job_status="running", expected_attempt_count=2, enforce_cas=True,
        )

    assert ok is True
    assert db.tables["writing_jobs"][0]["status"] == "failed"
