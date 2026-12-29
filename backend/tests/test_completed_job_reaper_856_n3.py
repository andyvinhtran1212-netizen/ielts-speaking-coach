"""Mục 856 · D-1090 · Nhánh 3 tests.

Verifies:
1. _schedule_requeue holds a strong task reference in _REQUEUE_TASKS until done.
2. Overdue queued/running job on a graded/reviewed/delivered essay is reconciled
   ONLY when base table writing_feedback has exact essay_id + provenance->>job_id.
3. Advances current_version conditionally on parent_version (never clobbers newer).
4. Runs mark_assignment_graded, _settle_writing_credit_after_grade, and
   create_review (ONLY when essay_status == 'graded') BEFORE closing writing_jobs.
5. Unproven job is left untouched and logged ONCE per job_id across sweeps.
6. Read error on writing_feedback is never treated as "no feedback".
7. Concurrent CAS change on writing_jobs skips closing cleanly.
8. KillAfterWriteDB mid-crash leaves job open for the next sweep; second sweep
   after completion is a no-op.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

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

    def _get_val(self, row: dict, col: str):
        if "->>" in col:
            top, key = col.split("->>", 1)
            nested = row.get(top)
            return nested.get(key) if isinstance(nested, dict) else None
        return row.get(col)

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = self._get_val(row, col)
            if op == "eq" and rv != val:
                return False
            if op == "in" and rv not in val:
                return False
            if op == "is" and val == "null" and rv is not None:
                return False
            if op == "lt" and (rv is None or str(rv) >= str(val)):
                return False
        return True

    def execute(self):
        if self._op == "select" and self.db.fail_select == self.table:
            raise RuntimeError(f"db read error on {self.table}")
        rows = self.db.tables.setdefault(self.table, [])
        if self._op == "select":
            out = [dict(r) for r in rows if self._matches(r)]
            if self._limit is not None:
                out = out[:self._limit]
            return SimpleNamespace(data=out)
        if self._op == "update":
            if self.db.kill_on == (self.table, tuple(sorted(self._payload.keys()))):
                self.db.kill_on = None
                raise RuntimeError("simulated mid-recovery crash")
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self._payload)
                    updated.append(dict(r))
            if self.table == "writing_essays" and "current_version" in self._payload and updated:
                self.db.events.append("advance_pointer")
            if self.table == "writing_jobs" and self._payload.get("status") == "completed" and updated:
                self.db.events.append("job_completed")
            return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_select=None, kill_on=None) -> None:
        self.tables = tables
        self.fail_select = fail_select
        self.kill_on = kill_on
        self.events: list[str] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)


def _base_tables(*, essay_status="graded", grading_tier="instructor", current_version=None,
                 parent_version=None, version=1, fb_job_id="j1"):
    old_ts = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    fb = []
    if fb_job_id is not None:
        fb.append({
            "essay_id": "e1",
            "version": version,
            "parent_version": parent_version,
            "provenance": {"job_id": fb_job_id},
        })
    return {
        "writing_essays": [{
            "id": "e1",
            "status": essay_status,
            "grading_tier": grading_tier,
            "selected_model": "gemini-2.5-pro",
            "deleted_at": None,
            "error_message": None,
            "current_version": current_version,
            "is_self_practice": False,
        }],
        "writing_jobs": [{
            "id": "j1",
            "essay_id": "e1",
            "status": "running",
            "created_at": old_ts,
            "started_at": old_ts,
            "attempt_count": 1,
            "max_attempts": 3,
            "job_payload": {},
        }],
        "writing_feedback": fb,
    }


def test_schedule_requeue_retains_strong_reference_until_done():
    async def _run():
        started = asyncio.Event()
        release = asyncio.Event()

        async def fake_bg(*_a, **_kw):
            started.set()
            await release.wait()

        with patch.object(essay_service, "_bg_grade_essay", fake_bg):
            essay_service._schedule_requeue("e1", "j1", delay=0.0, restore_status=None)
            assert len(essay_service._REQUEUE_TASKS) == 1
            await started.wait()
            assert len(essay_service._REQUEUE_TASKS) == 1
            release.set()
            await asyncio.sleep(0.05)
            assert len(essay_service._REQUEUE_TASKS) == 0

    asyncio.run(_run())


def test_reconciles_proven_job_in_order_and_second_sweep_is_noop():
    eid = "00000000-0000-0000-0000-000000000001"
    tables = _base_tables(essay_status="graded", grading_tier="instructor", current_version=None, parent_version=None, version=1)
    tables["writing_essays"][0]["id"] = eid
    tables["writing_jobs"][0]["essay_id"] = eid
    tables["writing_feedback"][0]["essay_id"] = eid
    db = _FakeDB(tables)
    now = datetime.now(timezone.utc)
    fake_iw = MagicMock()
    fake_iw.create_review = MagicMock(side_effect=lambda *_: db.events.append("create_review"))

    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.writing_assignment_status_sync, "mark_assignment_graded",
                      lambda *_: db.events.append("mark_assignment_graded") or True), \
         patch.object(essay_service, "_settle_writing_credit_after_grade",
                      lambda *_, **__: db.events.append("settle_credit") or True), \
         patch("services.instructor_workflow.create_review", fake_iw.create_review), \
         patch.object(essay_service, "observe_writing_batch", lambda *_: None):
        s1 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))
        s2 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))

    assert s1["completed_reconciled"] == 1
    assert s2["candidates"] == 0
    assert db.events == [
        "advance_pointer",
        "mark_assignment_graded",
        "settle_credit",
        "create_review",
        "job_completed",
    ]
    assert db.tables["writing_essays"][0]["current_version"] == 1
    assert db.tables["writing_jobs"][0]["status"] == "completed"


def test_delivered_essay_does_not_create_review_or_clobber_newer_version():
    db = _FakeDB(_base_tables(essay_status="delivered", grading_tier="instructor", current_version=3, parent_version=1, version=2))
    now = datetime.now(timezone.utc)
    fake_iw = MagicMock()

    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.writing_assignment_status_sync, "mark_assignment_graded",
                      lambda *_: db.events.append("mark_assignment_graded") or True), \
         patch.object(essay_service, "_settle_writing_credit_after_grade",
                      lambda *_, **__: db.events.append("settle_credit") or True), \
         patch("services.instructor_workflow.create_review", fake_iw.create_review), \
         patch.object(essay_service, "observe_writing_batch", lambda *_: None):
        s = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))

    assert s["completed_reconciled"] == 1
    assert db.tables["writing_essays"][0]["current_version"] == 3  # NOT clobbered!
    assert db.tables["writing_jobs"][0]["status"] == "completed"
    fake_iw.create_review.assert_not_called()


def test_unproven_job_skipped_and_logged_once_per_job_id(caplog):
    essay_service._LOGGED_UNPROVEN_JOBS.discard("j-unproven")
    tables = _base_tables(essay_status="graded", fb_job_id="other-job")
    tables["writing_jobs"][0]["id"] = "j-unproven"
    db = _FakeDB(tables)
    now = datetime.now(timezone.utc)

    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service, "_settle_writing_credit_after_grade", lambda *_, **__: db.events.append("settle")), \
         caplog.at_level(logging.WARNING):
        s1 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))
        s2 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))

    warns = [r for r in caplog.records if "skipping unproven job=j-unproven" in r.message]
    assert len(warns) == 1
    assert s1["skipped"] == 1 and s2["skipped"] == 1
    assert db.tables["writing_jobs"][0]["status"] == "running"
    assert db.events == []


def test_feedback_read_error_does_not_mark_job_unproven_or_close():
    essay_service._LOGGED_UNPROVEN_JOBS.discard("j-err")
    tables = _base_tables(essay_status="graded", fb_job_id="j-err")
    tables["writing_jobs"][0]["id"] = "j-err"
    db = _FakeDB(tables, fail_select="writing_feedback")
    now = datetime.now(timezone.utc)

    with patch.object(essay_service, "supabase_admin", db):
        s = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))

    assert s["skipped"] == 1
    assert "j-err" not in essay_service._LOGGED_UNPROVEN_JOBS
    assert db.tables["writing_jobs"][0]["status"] == "running"


def test_mid_crash_and_cas_conflict_keep_job_safe():
    # Mid-crash after pointer advance, before closing job
    db = _FakeDB(
        _base_tables(essay_status="graded", grading_tier="standard"),
        kill_on=("writing_jobs", ("completed_at", "status")),
    )
    now = datetime.now(timezone.utc)
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.writing_assignment_status_sync, "mark_assignment_graded", lambda *_: True), \
         patch.object(essay_service, "_settle_writing_credit_after_grade", lambda *_, **__: True), \
         patch.object(essay_service, "observe_writing_batch", lambda *_: None):
        s1 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))
        assert s1["skipped"] == 1
        assert db.tables["writing_essays"][0]["current_version"] == 1
        assert db.tables["writing_jobs"][0]["status"] == "running"

        s2 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))
        assert s2["completed_reconciled"] == 1
        assert db.tables["writing_jobs"][0]["status"] == "completed"

    # CAS mismatch: attempt_count changed while reconciling
    job = dict(_base_tables()["writing_jobs"][0], attempt_count=1)
    tables2 = _base_tables(grading_tier="standard")
    tables2["writing_jobs"][0]["attempt_count"] = 2
    db2 = _FakeDB(tables2)
    with patch.object(essay_service, "supabase_admin", db2), \
         patch.object(essay_service.writing_assignment_status_sync, "mark_assignment_graded", lambda *_: True), \
         patch.object(essay_service, "_settle_writing_credit_after_grade", lambda *_, **__: True):
        assert essay_service._reconcile_completed_job_sync(job, tables2["writing_essays"][0]) is False
    assert db2.tables["writing_jobs"][0]["status"] == "running"


def test_failed_follow_up_step_keeps_the_job_open_and_the_next_sweep_finishes_it():
    eid = "00000000-0000-0000-0000-000000000001"
    now = datetime.now(timezone.utc)
    for settle, review in (([False, True], [None, None]), ([True, True], [RuntimeError("db"), None])):
        tables = _base_tables(current_version=1)
        tables["writing_essays"][0]["id"] = eid
        tables["writing_jobs"][0]["essay_id"] = eid
        tables["writing_feedback"][0]["essay_id"] = eid
        db = _FakeDB(tables)
        with patch.object(essay_service, "supabase_admin", db), \
             patch.object(essay_service.writing_assignment_status_sync, "mark_assignment_graded", lambda *_: True), \
             patch.object(essay_service, "_settle_writing_credit_after_grade", side_effect=settle), \
             patch("services.instructor_workflow.create_review", side_effect=review), \
             patch.object(essay_service, "observe_writing_batch", lambda *_: None):
            asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))
            assert db.tables["writing_jobs"][0]["status"] == "running"
            asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))
            assert db.tables["writing_jobs"][0]["status"] == "completed"


def test_settle_reports_an_error_instead_of_hiding_it():
    with patch.object(essay_service.credits, "_metering_on_or_unknown", side_effect=RuntimeError("db")):
        assert essay_service._settle_writing_credit_after_grade("e1") is False


def test_sweep_does_not_need_the_self_practice_column():
    db = _FakeDB(_base_tables(grading_tier="standard"))
    seen: list[str] = []
    real_select = _FakeQuery.select

    def select(self, *a, **kw):
        seen.append(f"{self.table}:{a[0] if a else ''}")
        return real_select(self, *a, **kw)

    with patch.object(_FakeQuery, "select", select), patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.writing_assignment_status_sync, "mark_assignment_graded", lambda *_: True), \
         patch.object(essay_service, "_settle_writing_credit_after_grade", lambda *_, **__: True), \
         patch.object(essay_service, "observe_writing_batch", lambda *_: None):
        asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime.now(timezone.utc)))
    assert db.tables["writing_jobs"][0]["status"] == "completed"
    assert not [c for c in seen if "grading_tier, selected_model" in c and "is_self_practice" in c]


def test_superseded_job_on_graded_essay_does_not_settle_credit_or_reconcile():
    """Cluster rule (821 + 874 + 856): _has_newer_job_for_essay (874) runs BEFORE
    _reconcile_completed_job_sync (856), so a superseded old job on an already-
    graded essay never commits/settles credit, marks assignment, creates review,
    or advances current_version — it is only closed as failed."""
    now = datetime.now(timezone.utc)
    old_ts = (now - timedelta(hours=2)).isoformat()
    newer_ts = (now - timedelta(minutes=2)).isoformat()
    tables = _base_tables(essay_status="graded", grading_tier="instructor", current_version=1)
    tables["writing_jobs"][0]["id"] = "j-old"
    tables["writing_jobs"][0]["created_at"] = old_ts
    tables["writing_jobs"][0]["started_at"] = old_ts
    tables["writing_jobs"].append({
        "id": "j-new",
        "essay_id": "e1",
        "status": "running",
        "created_at": newer_ts,
        "started_at": newer_ts,
        "attempt_count": 1,
        "max_attempts": 3,
        "job_payload": {},
    })
    tables["writing_feedback"][0]["provenance"] = {"job_id": "j-old"}
    db = _FakeDB(tables)

    settle_calls: list[str] = []
    mark_calls: list[str] = []
    review_calls: list[object] = []
    commit_calls: list[tuple] = []

    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.writing_assignment_status_sync, "mark_assignment_graded",
                      side_effect=lambda eid: mark_calls.append(eid)), \
         patch.object(essay_service, "_settle_writing_credit_after_grade",
                      side_effect=lambda eid, **__: settle_calls.append(eid) or True), \
         patch.object(essay_service.credits, "commit_for_resource",
                      side_effect=lambda *a, **k: commit_calls.append(a)), \
         patch("services.instructor_workflow.create_review",
               side_effect=lambda eid: review_calls.append(eid)), \
         patch.object(essay_service, "observe_writing_batch", lambda *_: None):
        summary = asyncio.run(essay_service.reap_stuck_grading_jobs(now=now))

    assert summary["skipped"] == 1
    assert summary.get("completed_reconciled", 0) == 0
    assert settle_calls == []
    assert commit_calls == []
    assert mark_calls == []
    assert review_calls == []
    assert "advance_pointer" not in db.events
    assert "job_completed" not in db.events
    by_id = {j["id"]: j for j in db.tables["writing_jobs"]}
    assert by_id["j-old"]["status"] == "failed"
    assert by_id["j-new"]["status"] == "running"
    assert db.tables["writing_essays"][0]["current_version"] == 1
    assert db.tables["writing_essays"][0]["status"] == "graded"


def _sweep_with_flaky_rpc(tables: dict, broken_rpc: str):
    """Two sweeps over a database whose ``broken_rpc`` fails on its first call only.
    Runs the real settle and the real credit helpers. Returns (db, successes, states)."""
    db = _FakeDB(tables)
    essay = db.tables["writing_essays"][0]
    done: list[str] = []
    calls: list[str] = []

    def rpc(name, params):
        def execute():
            calls.append(name)
            if name == broken_rpc and calls.count(name) == 1:
                raise RuntimeError("connection reset")
            if name == "fn_credit_commit_for_resource":
                first = "commit" not in done
                if first:
                    done.append("commit")
                return SimpleNamespace(data={"status": "committed" if first else "none"})
            assert name == "fn_deliver_writing_essay_instant"
            if essay["status"] != "graded":
                return SimpleNamespace(data={"status": "not_graded"})
            essay["status"] = "delivered"
            done.append("deliver")
            return SimpleNamespace(data={"status": "delivered"})
        return SimpleNamespace(execute=execute)

    db.rpc = rpc
    states = []
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.credits, "supabase_admin", db), \
         patch.object(essay_service.credits, "_metering_on", lambda: True), \
         patch.object(essay_service.writing_assignment_status_sync, "supabase_admin", db), \
         patch.object(essay_service, "observe_writing_batch", lambda *_: None):
        for _ in range(2):
            asyncio.run(essay_service.reap_stuck_grading_jobs(now=datetime.now(timezone.utc)))
            states.append((db.tables["writing_jobs"][0]["status"], essay["status"]))
    return db, done, states


def test_failed_instant_delivery_rpc_keeps_the_job_open_and_delivers_once():
    tables = _base_tables(grading_tier="standard", current_version=1)
    tables["writing_essays"][0]["review_mode"] = "ai_instant"
    _db, done, states = _sweep_with_flaky_rpc(tables, "fn_deliver_writing_essay_instant")
    assert states == [("running", "graded"), ("completed", "delivered")]
    assert done == ["commit", "deliver"]


def test_failed_credit_commit_rpc_keeps_the_job_open_without_holding_back_delivery():
    tables = _base_tables(grading_tier="standard", current_version=1)
    tables["writing_essays"][0]["review_mode"] = "ai_instant"
    _db, done, states = _sweep_with_flaky_rpc(tables, "fn_credit_commit_for_resource")
    assert states == [("running", "delivered"), ("completed", "delivered")]
    assert sorted(done) == ["commit", "deliver"]
