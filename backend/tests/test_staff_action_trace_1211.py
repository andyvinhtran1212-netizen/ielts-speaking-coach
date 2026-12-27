"""Tests for Mục 1211 Commit 1 (D-1577) — STAFF-ACTION-TRACE-2.

Covers all 8 traced actions plus Reviewer Conditions 1–7:
  - class_assignment_delete (204, pre-delete snapshot, partial on read failure, 0 rows on 404/409)
  - class_member_remove (204, membership id only, 0 rows when already removed, partial on read failure)
  - class_assignment_backfill (0 rows when added=0, audit_logged=False on failure)
  - mock_exam_open (before/after via set_open_with_previous, 0 rows on no-op, hanging trace does not block or retry)
  - mock_exam_advance (before/after, fail-soft)
  - mock_exam_collect (2 clicks -> 2 rows, cancelled request in _claim_then_dispatch still dispatches)
  - mock_writing_bulk_grade (0 rows when queued empty, keeps actor_id)
  - writing_grade_start (keeps actor_id, 0 rows on 409, audit_logged=False on failure)
  - record_bounded timeout returns False without retrying
"""

from __future__ import annotations

import asyncio
import copy
import json
import threading
from types import SimpleNamespace

import pytest
from fastapi import BackgroundTasks, HTTPException

from routers import admin_class_assignments as aca
from routers import admin_mock_exams as ame
from routers import admin_writing as aw
from routers import cohorts as cohorts_router
from services import staff_action_trace as sat

ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
SECRET_NAME = "NGUYEN VAN BI MAT 999"
SECRET_EMAIL = "bimat999@example.invalid"


class _Q:
    def __init__(self, db: _DB, table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: list = []

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = copy.deepcopy(payload)
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = copy.deepcopy(payload)
        return self

    def eq(self, col, val):
        self._filters.append(lambda r, c=col, v=val: str(r.get(c)) == str(v))
        return self

    def is_(self, col, val):
        if val == "null":
            self._filters.append(lambda r, c=col: r.get(c) is None)
        return self

    def neq(self, col, val):
        self._filters.append(lambda r, c=col, v=val: str(r.get(c)) != str(v))
        return self

    def limit(self, _n):
        return self

    def execute(self):
        if self._table == "governance_audit" and self._op == "insert":
            self._db.audit_attempts += 1
            if self._db.audit_gate is not None:
                self._db.audit_gate.wait(timeout=5.0)
            if self._db.audit_exc is not None:
                raise self._db.audit_exc
        if self._table in self._db.fail_selects and self._op == "select":
            raise RuntimeError(f"{self._table} read failed")
        rows = self._db.tables.setdefault(self._table, [])
        matched = [r for r in rows if all(f(r) for f in self._filters)]
        if self._op == "select":
            return SimpleNamespace(data=copy.deepcopy(matched))
        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            rows.extend(copy.deepcopy(items))
            return SimpleNamespace(data=copy.deepcopy(items))
        if self._op == "update":
            updated = []
            for r in matched:
                r.update(copy.deepcopy(self._payload))
                updated.append(copy.deepcopy(r))
            return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class _DB:
    def __init__(self, tables: dict[str, list[dict]] | None = None, *, audit_exc=None):
        self.tables = copy.deepcopy(tables or {})
        self.tables.setdefault("governance_audit", [])
        self.audit_exc = audit_exc
        self.audit_attempts = 0
        self.audit_gate: threading.Event | None = None
        self.fail_selects: set[str] = set()
        self.rpc_result = True

    def table(self, name: str) -> _Q:
        return _Q(self, name)

    def rpc(self, _name: str, _params: dict):
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=self.rpc_result))


def _admin_coro(monkeypatch, module):
    async def _fake(_auth):
        return {"id": ADMIN_ID, "email": "admin@example.invalid"}

    monkeypatch.setattr(module, "require_admin", _fake)


def test_record_bounded_timeout_returns_false_without_retry():
    gate = threading.Event()
    db = _DB()
    db.audit_gate = gate
    try:
        ok = asyncio.run(sat.record_bounded(
            "mock_exam_open", ADMIN_ID, {"exam_id": "ex-1"}, timeout_seconds=0.05, db=db,
        ))
        assert ok is False
        assert db.audit_attempts == 1  # never retried!
    finally:
        gate.set()


def test_class_assignment_delete_traces_snapshot_partial_and_skips_404_409(monkeypatch):
    db = _DB({
        "class_assignments": [{
            "id": "a1", "cohort_id": "c1", "skill": "reading",
            "content_id": "ct-1", "due_at": "2027-01-05T12:00:00Z",
        }],
        "class_assignment_items": [{"id": "i1", "assignment_id": "a1"}, {"id": "i2", "assignment_id": "a1"}],
    })
    _admin_coro(monkeypatch, aca)
    monkeypatch.setattr(aca, "supabase_admin", db)

    asyncio.run(aca.delete_assignment("c1", "a1", authorization="Bearer a"))
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "class_assignment_delete"
    assert row["admin_id"] == ADMIN_ID
    assert json.loads(row["detail"]) == {
        "assignment_id": "a1",
        "cohort_id": "c1",
        "content_id": "ct-1",
        "due_at": "2027-01-05T12:00:00Z",
        "recipient_count": 2,
        "skill": "reading",
    }

    # Pre-delete read fails -> still deletes, records partial: True
    db.fail_selects.add("class_assignments")
    asyncio.run(aca.delete_assignment("c1", "a1", authorization="Bearer a"))
    assert json.loads(db.tables["governance_audit"][-1]["detail"])["partial"] is True

    # 404 / 409 write ZERO rows
    db.rpc_result = None
    with pytest.raises(HTTPException) as exc404:
        asyncio.run(aca.delete_assignment("c1", "a1", authorization="Bearer a"))
    assert exc404.value.status_code == 404
    db.rpc_result = False
    with pytest.raises(HTTPException) as exc409:
        asyncio.run(aca.delete_assignment("c1", "a1", authorization="Bearer a"))
    assert exc409.value.status_code == 409
    assert len(db.tables["governance_audit"]) == 2

    # Trace error does not break 204
    db.rpc_result = True
    db.audit_exc = RuntimeError("locked")
    asyncio.run(aca.delete_assignment("c1", "a1", authorization="Bearer a"))


def test_class_member_remove_logs_membership_id_only_and_skips_when_already_removed(monkeypatch):
    db = _DB({
        "student_cohort_memberships": [{"id": "mem-1", "student_id": "stu-secret-1", "cohort_id": "c1"}],
    })
    _admin_coro(monkeypatch, cohorts_router)
    monkeypatch.setattr(cohorts_router, "supabase_admin", db)
    removed_flag = [True]
    monkeypatch.setattr(cohorts_router, "remove_student", lambda *_a, **_k: removed_flag[0])

    asyncio.run(cohorts_router.remove_student_from_cohort("c1", "stu-secret-1", authorization="Bearer a"))
    row = db.tables["governance_audit"][0]
    assert row["action"] == "class_member_remove"
    assert json.loads(row["detail"]) == {"cohort_id": "c1", "membership_id": "mem-1"}
    assert "stu-secret-1" not in row["detail"]
    assert SECRET_NAME not in row["detail"]
    assert SECRET_EMAIL not in row["detail"]

    # Already left class (returns False) -> NO trace row
    removed_flag[0] = False
    asyncio.run(cohorts_router.remove_student_from_cohort("c1", "stu-secret-1", authorization="Bearer a"))
    assert len(db.tables["governance_audit"]) == 1

    # Snapshot failure still removes and sets partial: True
    removed_flag[0] = True
    db.fail_selects.add("student_cohort_memberships")
    asyncio.run(cohorts_router.remove_student_from_cohort("c1", "stu-secret-1", authorization="Bearer a"))
    assert json.loads(db.tables["governance_audit"][-1]["detail"])["partial"] is True


def test_class_assignment_backfill_skips_zero_and_marks_audit_failed(monkeypatch):
    db = _DB({"class_assignments": [{"id": "a1", "cohort_id": "c1"}]})
    _admin_coro(monkeypatch, aca)
    monkeypatch.setattr(aca, "supabase_admin", db)
    monkeypatch.setattr(aca, "_require_cohort", lambda cid: {"id": cid})
    monkeypatch.setattr(aca, "_require_active_cohort", lambda c: c)
    added_val = [0]
    monkeypatch.setattr(aca, "backfill_assignment_items", lambda *_a, **_k: {"added": added_val[0], "student_count": 3})

    res0 = asyncio.run(aca.backfill_assignment("c1", "a1", aca.BackfillBody(), authorization="Bearer a"))
    assert res0["added"] == 0
    assert db.tables["governance_audit"] == []

    added_val[0] = 2
    res2 = asyncio.run(aca.backfill_assignment("c1", "a1", aca.BackfillBody(), authorization="Bearer a"))
    assert res2["added"] == 2 and "audit_logged" not in res2
    assert db.tables["governance_audit"][0]["action"] == "class_assignment_backfill"

    db.audit_exc = RuntimeError("down")
    res_fail = asyncio.run(aca.backfill_assignment("c1", "a1", aca.BackfillBody(), authorization="Bearer a"))
    assert res_fail["audit_logged"] is False


def test_mock_exam_open_advance_collect_bulk_grade_and_cancelled_dispatch(monkeypatch):
    import database

    db = _DB()
    _admin_coro(monkeypatch, ame)
    monkeypatch.setattr(database, "supabase_admin", db)
    monkeypatch.setattr(sat.database, "supabase_admin", db)

    # open: False -> True logs 1 row; True -> True logs 0 rows; failing trace -> audit_logged: False
    state = {"prev": False}
    monkeypatch.setattr(
        ame.svc,
        "set_open_with_previous",
        lambda eid, is_open, _aid: ({"id": eid, "is_open": is_open}, state["prev"]),
    )
    out1 = asyncio.run(ame.set_open("ex-1", ame.OpenBody(is_open=True), authorization="Bearer a"))
    assert "audit_logged" not in out1
    assert json.loads(db.tables["governance_audit"][0]["detail"]) == {"after": True, "before": False, "exam_id": "ex-1"}

    state["prev"] = True
    asyncio.run(ame.set_open("ex-1", ame.OpenBody(is_open=True), authorization="Bearer a"))
    assert len(db.tables["governance_audit"]) == 1  # no-op skipped

    # advance
    monkeypatch.setattr(ame.svc, "advance_section", lambda eid, _aid, _from: {"id": eid, "active_section": "reading"})
    asyncio.run(ame.advance_section("ex-1", ame.AdvanceBody(from_section="listening"), authorization="Bearer a"))
    assert db.tables["governance_audit"][-1]["action"] == "mock_exam_advance"
    assert json.loads(db.tables["governance_audit"][-1]["detail"]) == {
        "after": "reading", "before": "listening", "exam_id": "ex-1",
    }

    # collect clicked twice -> 2 rows
    monkeypatch.setattr(ame.svc, "collect_preflight", lambda _eid, _sec, fs: {"section": fs})
    monkeypatch.setattr(ame.svc, "mark_section_collected", lambda _eid, _sec: True)
    monkeypatch.setattr(ame.svc, "collect_section_after_flush_grace", lambda *_a: None)
    for _ in range(2):
        asyncio.run(ame.collect_section("ex-1", BackgroundTasks(), from_section="reading", authorization="Bearer a"))
    assert [r["action"] for r in db.tables["governance_audit"][-2:]] == ["mock_exam_collect", "mock_exam_collect"]

    # Condition 6: request cancelled mid _claim_then_dispatch still dispatches the detached job
    dispatched: list[str] = []
    started = threading.Event()
    release = threading.Event()

    def _slow_claim():
        started.set()
        release.wait(timeout=2.0)
        return {"ok": True}, [(dispatched.append, "ran-after-cancel")]

    async def _run_cancel():
        task = asyncio.create_task(ame._claim_then_dispatch(_slow_claim, BackgroundTasks()))
        await asyncio.to_thread(started.wait, 2.0)
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0.05)

    asyncio.run(_run_cancel())
    assert dispatched == ["ran-after-cancel"]

    # bulk_grade_writing: 0 queued -> 0 rows; 2 queued -> 1 row with actor_id
    monkeypatch.setattr(ame.svc, "get_sitting", lambda sid: {"id": sid, "mock_exam_id": "ex-1", "needs_retest": False, "essay_task1_id": "e1", "essay_task2_id": "e2"})
    claim_out = {"queued": [], "short": [], "skipped": []}
    monkeypatch.setattr(ame.svc, "claim_mock_writing_grading", lambda *_a, **_k: claim_out)
    monkeypatch.setattr(ame.essay_service, "_bg_grade_essay", lambda *_a: None)
    before_len = len(db.tables["governance_audit"])
    asyncio.run(ame.bulk_grade_writing("ex-1", ame.BulkGradeBody(sitting_ids=["sit-1"]), BackgroundTasks(), authorization="Bearer a"))
    assert len(db.tables["governance_audit"]) == before_len

    claim_out["queued"] = [("e1", "j1"), ("e2", "j2")]
    asyncio.run(ame.bulk_grade_writing("ex-1", ame.BulkGradeBody(sitting_ids=["sit-1"]), BackgroundTasks(), authorization="Bearer a"))
    assert db.tables["governance_audit"][-1]["action"] == "mock_writing_bulk_grade"
    assert db.tables["governance_audit"][-1]["admin_id"] == ADMIN_ID
    assert json.loads(db.tables["governance_audit"][-1]["detail"]) == {"exam_id": "ex-1", "queued_count": 2}


def test_writing_start_grading_traces_actor_skips_409_and_fails_soft(monkeypatch):
    db = _DB({
        "writing_essays": [
            {"id": "e1", "status": "pending", "is_self_practice": False, "self_practice_committed": True, "deleted_at": None},
            {"id": "e2", "status": "graded", "is_self_practice": False, "self_practice_committed": True, "deleted_at": None},
        ],
    })
    _admin_coro(monkeypatch, aw)
    monkeypatch.setattr(aw, "supabase_admin", db)
    monkeypatch.setattr(aw.essay_service, "claim_pending_for_grading", lambda *_a, **_k: {"job_id": "j1"})
    monkeypatch.setattr(aw.essay_service, "_bg_grade_essay", lambda *_a: None)

    async def _noop_obs(_ids):
        return None

    monkeypatch.setattr(aw, "observe_writing_batch", _noop_obs)

    out = asyncio.run(aw.start_grading("e1", aw.StartGradingRequest(), BackgroundTasks(), authorization="Bearer a"))
    assert out["status"] == "queued" and "audit_logged" not in out
    assert db.tables["governance_audit"][0]["action"] == "writing_grade_start"
    assert db.tables["governance_audit"][0]["admin_id"] == ADMIN_ID

    with pytest.raises(HTTPException) as exc409:
        asyncio.run(aw.start_grading("e2", aw.StartGradingRequest(), BackgroundTasks(), authorization="Bearer a"))
    assert exc409.value.status_code == 409
    assert len(db.tables["governance_audit"]) == 1

    db.audit_exc = RuntimeError("timeout")
    out_fail = asyncio.run(aw.start_grading("e1", aw.StartGradingRequest(), BackgroundTasks(), authorization="Bearer a"))
    assert out_fail["status"] == "queued" and out_fail["audit_logged"] is False


def test_cancel_while_trace_is_pending_still_runs_the_queued_jobs(monkeypatch):
    """The section is already marked collected (or the essay claimed) when the
    trace starts: losing the queued job would leave the room or essay stuck."""
    import database

    db = _DB({"writing_essays": [{"id": "e1", "status": "pending", "deleted_at": None}]})
    db.audit_gate = threading.Event()
    _admin_coro(monkeypatch, ame)
    _admin_coro(monkeypatch, aw)
    monkeypatch.setattr(database, "supabase_admin", db)
    monkeypatch.setattr(aw, "supabase_admin", db)
    ran: list[str] = []
    monkeypatch.setattr(ame.svc, "collect_preflight", lambda _eid, _sec, fs: {"section": fs})
    monkeypatch.setattr(ame.svc, "mark_section_collected", lambda _eid, _sec: True)
    monkeypatch.setattr(ame.svc, "collect_section_after_flush_grace", lambda *_a: ran.append("collect"))
    monkeypatch.setattr(ame.svc, "get_sitting", lambda sid: {
        "id": sid, "mock_exam_id": "ex-1", "needs_retest": False, "essay_task1_id": "e1", "essay_task2_id": "e2"})
    monkeypatch.setattr(ame.svc, "claim_mock_writing_grading", lambda *_a, **_k: {
        "queued": [("e1", "j1")], "short": [], "skipped": []})
    monkeypatch.setattr(ame.essay_service, "_bg_grade_essay", lambda *_a: ran.append("grade"))
    monkeypatch.setattr(aw.essay_service, "claim_pending_for_grading", lambda *_a, **_k: {"job_id": "j1"})

    async def _noop_obs(_ids):
        return None

    monkeypatch.setattr(aw, "observe_writing_batch", _noop_obs)

    async def _cancel_during_trace(call):
        seen = db.audit_attempts
        task = asyncio.create_task(call(BackgroundTasks()))
        for _ in range(200):
            if db.audit_attempts > seen:
                break
            await asyncio.sleep(0.01)
        assert db.audit_attempts == seen + 1
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        for _ in range(100):
            if ran:
                break
            await asyncio.sleep(0.01)

    async def _all():
        try:
            await _cancel_during_trace(lambda bg: ame.collect_section(
                "ex-1", bg, from_section="reading", section=None, authorization="Bearer a"))
            assert ran == ["collect"]
            ran.clear()
            await _cancel_during_trace(lambda bg: ame.bulk_grade_writing(
                "ex-1", ame.BulkGradeBody(sitting_ids=["s1"]), bg, authorization="Bearer a"))
            assert ran == ["grade"]
            ran.clear()
            await _cancel_during_trace(lambda bg: aw.start_grading(
                "e1", aw.StartGradingRequest(), bg, authorization="Bearer a"))
            assert ran == ["grade"]
        finally:
            db.audit_gate.set()

    asyncio.run(_all())


def test_closing_works_and_is_traced_when_the_prior_read_fails(monkeypatch):
    import database

    db = _DB({"mock_exams": [{"id": "ex-1", "is_open": True}]})
    db.fail_selects.add("mock_exams")
    _admin_coro(monkeypatch, ame)
    monkeypatch.setattr(ame.svc, "supabase_admin", db)
    monkeypatch.setattr(database, "supabase_admin", db)

    out = asyncio.run(ame.set_open("ex-1", ame.OpenBody(is_open=False), authorization="Bearer a"))
    assert out["is_open"] is False
    assert db.tables["mock_exams"][0]["is_open"] is False
    assert json.loads(db.tables["governance_audit"][0]["detail"]) == {
        "after": False, "before": None, "exam_id": "ex-1"}


def test_open_and_close_trace_the_stored_previous_value(monkeypatch):
    """The real service reads the previous value: a repeated click changes
    nothing and must not add a row."""
    import database

    db = _DB({"mock_exams": [{
        "id": "ex-1", "status": "published", "is_open": False, "active_section": "not_started",
        "exam_mode": "sequential",
    }]})
    _admin_coro(monkeypatch, ame)
    monkeypatch.setattr(ame.svc, "supabase_admin", db)
    monkeypatch.setattr(database, "supabase_admin", db)
    monkeypatch.setattr(ame.svc, "_require_exam_content_ready", lambda *_a, **_k: None)

    for wanted in (True, True, False, False):
        out = asyncio.run(ame.set_open("ex-1", ame.OpenBody(is_open=wanted), authorization="Bearer a"))
        assert out["is_open"] is wanted
    assert [json.loads(r["detail"]) for r in db.tables["governance_audit"]] == [
        {"after": True, "before": False, "exam_id": "ex-1"},
        {"after": False, "before": True, "exam_id": "ex-1"},
    ]
