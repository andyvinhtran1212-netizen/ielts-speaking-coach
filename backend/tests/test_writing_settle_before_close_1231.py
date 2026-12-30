"""Mục 1231 · D-1601 — WRITING-SETTLE-BEFORE-CLOSE-1.

Real `_bg_grade_essay`, `_settle_writing_credit_after_grade`,
`_reconcile_completed_job_sync`, `reap_stuck_grading_jobs`,
`mark_assignment_graded`, and `mark_assignment_delivered` against an in-memory
fake DB (zero real AI calls, zero network, TESTPOLICY-0057 compliant).

Covers all 9 `Xong khi` cases plus Step 1 transient fence error and Step 5
`settle_ts` vs old `persist_ts` CAS check.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from services import credits, essay_service, writing_assignment_status_sync as sync
from tests.test_essay_service import _valid_feedback_obj


class _MemQuery:
    def __init__(self, db: "_MemDB", table: str) -> None:
        self.db = db
        self.table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def delete(self):
        self._op = "delete"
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

    def order(self, *_a, **_kw):
        return self

    def limit(self, n):
        self._limit = int(n)
        return self

    def _get(self, row: dict, col: str):
        if "->>" in col:
            top, key = col.split("->>", 1)
            nested = row.get(top)
            return nested.get(key) if isinstance(nested, dict) else None
        return row.get(col)

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = self._get(row, col)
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
        hook = self.db.before_execute
        if hook is not None:
            override = hook(self)
            if override is not None:
                return override
        rows = self.db.tables.setdefault(self.table, [])
        if self._op == "select":
            out = [dict(r) for r in rows if self._matches(r)]
            if self._limit is not None:
                out = out[:self._limit]
            return SimpleNamespace(data=out)
        if self._op == "insert":
            row = dict(self._payload)
            rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        if self._op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self._payload)
                    updated.append(dict(r))
            self.db.updates.append({
                "table": self.table,
                "payload": dict(self._payload),
                "filters": list(self._filters),
                "matched": len(updated),
            })
            return SimpleNamespace(data=updated)
        if self._op == "delete":
            kept = [r for r in rows if not self._matches(r)]
            removed = len(rows) - len(kept)
            self.db.tables[self.table] = kept
            return SimpleNamespace(data=[{}] * removed)
        return SimpleNamespace(data=[])


class _MemDB:
    def __init__(self, tables: dict[str, list[dict]], *, before_execute=None) -> None:
        self.tables = tables
        self.before_execute = before_execute
        self.updates: list[dict] = []

    def table(self, name: str) -> _MemQuery:
        resolved = "writing_feedback" if name == "writing_feedback_current" else name
        return _MemQuery(self, resolved)


def _seed(
    *,
    essay_id: str = "00000000-0000-0000-0000-000000001231",
    job_id: str = "00000000-0000-0000-0000-000000009991",
    review_mode: str = "ai_instant",
    sitting_id: str | None = None,
    grading_tier: str = "standard",
    assignment_status: str = "submitted",
):
    return {
        "writing_essays": [{
            "id": essay_id,
            "student_id": "00000000-0000-0000-0000-000000000011",
            "task_type": "task2",
            "prompt_text": "Prompt text",
            "essay_text": "This is a full essay text with plenty of words for testing.",
            "analysis_level": 3,
            "grading_tier": grading_tier,
            "instructor_ai_tier": "standard",
            "form_of_address": "em",
            "selected_model": "gemini-2.5-pro",
            "review_mode": review_mode,
            "sitting_id": sitting_id,
            "status": "pending",
            "is_self_practice": False,
            "deleted_at": None,
            "error_message": None,
            "current_version": None,
        }],
        "writing_jobs": [{
            "id": job_id,
            "essay_id": essay_id,
            "job_type": "analyze",
            "status": "queued",
            "attempt_count": 0,
            "max_attempts": 3,
            "started_at": None,
            "created_at": "2026-12-28T00:00:00+00:00",
        }],
        "writing_assignments": [{
            "id": "a1",
            "essay_id": essay_id,
            "status": assignment_status,
            "graded_at": None,
            "delivered_at": None,
        }],
        "writing_feedback": [],
        "students": [{"id": "00000000-0000-0000-0000-000000000011", "user_id": "u1"}],
    }


def _fake_grader(calls: list[str], *, tier: str = "standard"):
    grader = MagicMock()

    async def grade_essay(_cfg):
        calls.append("ai")
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            grading_tier=tier,
            tier_metadata={},
            prompt_version="v1",
            tokens_input=10,
            tokens_output=10,
            cost_usd=0.01,
            grading_duration_ms=50,
        )

    grader.grade_essay = grade_essay
    return grader


def _patches(db: _MemDB, grader, *, commit_fn, deliver_fn):
    return (
        patch.object(essay_service, "supabase_admin", db),
        patch.object(sync, "supabase_admin", db),
        patch.object(credits, "supabase_admin", db),
        patch.object(credits, "_metering_on_or_unknown", return_value=True),
        patch.object(credits, "commit_for_resource", side_effect=commit_fn),
        patch.object(credits, "deliver_writing_essay_instant", side_effect=deliver_fn),
        patch.object(essay_service, "get_grader", return_value=grader),
        patch.object(essay_service, "get_recurring_patterns", return_value=None),
        patch.object(essay_service, "get_band_trajectory", return_value=None),
        patch.object(essay_service, "get_sentence_structure_history", return_value=None),
        patch.object(essay_service, "observe_writing_background", new=AsyncMock()),
        patch.object(essay_service, "observe_writing_batch", lambda *_: None),
    )


def _run_with_patches(patches, coro):
    from contextlib import ExitStack
    with ExitStack() as stack:
        for p in patches:
            stack.enter_context(p)
        return asyncio.run(coro)


def _expire_job(db: _MemDB, job_idx: int = 0) -> datetime:
    old = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    db.tables["writing_jobs"][job_idx]["started_at"] = old
    db.tables["writing_jobs"][job_idx]["created_at"] = old
    return datetime.now(timezone.utc)


def test_case1_delivery_fails_once_then_reaper_delivers_and_closes_ai_once():
    db = _MemDB(_seed())
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    ai_calls: list[str] = []
    commits: list[str] = []
    deliveries = [None, "delivered"]

    def commit_fn(_rt, rid):
        commits.append(rid)
        return "committed"

    def deliver_fn(essay_id):
        res = deliveries.pop(0)
        if res == "delivered":
            db.tables["writing_essays"][0]["status"] = "delivered"
        return res

    ps = _patches(db, _fake_grader(ai_calls), commit_fn=commit_fn, deliver_fn=deliver_fn)
    _run_with_patches(ps, essay_service._bg_grade_essay(eid, jid, cas_queued=True))

    assert ai_calls == ["ai"]
    assert db.tables["writing_jobs"][0]["status"] == "running"
    assert db.tables["writing_essays"][0]["status"] == "graded"

    now = _expire_job(db)
    summary = _run_with_patches(ps, essay_service.reap_stuck_grading_jobs(now=now))
    assert summary["completed_reconciled"] == 1
    assert db.tables["writing_essays"][0]["status"] == "delivered"
    assert db.tables["writing_assignments"][0]["status"] == "delivered"
    assert db.tables["writing_jobs"][0]["status"] == "completed"
    assert ai_calls == ["ai"]


def test_case2_commit_fails_once_delivers_immediately_and_reaper_commits_once():
    db = _MemDB(_seed())
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    ai_calls: list[str] = []
    committed_once = False
    commit_outcomes = [None, "committed"]

    def commit_fn(_rt, _rid):
        nonlocal committed_once
        outcome = commit_outcomes.pop(0)
        if outcome == "committed":
            assert not committed_once
            committed_once = True
        return outcome

    def deliver_fn(_eid):
        if db.tables["writing_essays"][0]["status"] == "delivered":
            return "already_delivered"
        db.tables["writing_essays"][0]["status"] = "delivered"
        return "delivered"

    ps = _patches(db, _fake_grader(ai_calls), commit_fn=commit_fn, deliver_fn=deliver_fn)
    _run_with_patches(ps, essay_service._bg_grade_essay(eid, jid, cas_queued=True))

    # Delivered immediately even though hold commit failed.
    assert db.tables["writing_essays"][0]["status"] == "delivered"
    assert db.tables["writing_jobs"][0]["status"] == "running"
    assert committed_once is False

    now = _expire_job(db)
    _run_with_patches(ps, essay_service.reap_stuck_grading_jobs(now=now))
    assert committed_once is True
    assert db.tables["writing_jobs"][0]["status"] == "completed"
    assert ai_calls == ["ai"]


def test_case3_close_job_raises_never_requeues_or_fails_essay():
    fail_close = True

    def hook(q: _MemQuery):
        nonlocal fail_close
        if fail_close and q.table == "writing_jobs" and q._op == "update" and (q._payload or {}).get("status") == "completed":
            fail_close = False
            raise RuntimeError("transient close error")
        return None

    db = _MemDB(_seed(), before_execute=hook)
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    ai_calls: list[str] = []

    def deliver_fn(_eid):
        db.tables["writing_essays"][0]["status"] = "delivered"
        return "delivered"

    ps = _patches(
        db, _fake_grader(ai_calls),
        commit_fn=lambda *_: "committed",
        deliver_fn=deliver_fn,
    )
    with patch.object(essay_service, "_handle_grade_failure", new=AsyncMock()) as fail_handler:
        _run_with_patches(ps, essay_service._bg_grade_essay(eid, jid, cas_queued=True))
        fail_handler.assert_not_called()

    assert db.tables["writing_essays"][0]["status"] == "delivered"
    assert db.tables["writing_jobs"][0]["status"] == "running"
    assert ai_calls == ["ai"]

    now = _expire_job(db)
    _run_with_patches(ps, essay_service.reap_stuck_grading_jobs(now=now))
    assert db.tables["writing_jobs"][0]["status"] == "completed"
    assert ai_calls == ["ai"]


def test_instructor_review_row_fails_once_then_reaper_creates_it_and_closes():
    from services import instructor_workflow

    db = _MemDB(_seed(review_mode="teacher_review", grading_tier="instructor"))
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    ai_calls: list[str] = []
    review_calls: list[str] = []

    def create_review(essay_id):
        review_calls.append(str(essay_id))
        if len(review_calls) == 1:
            raise RuntimeError("transient review insert error")

    ps = _patches(
        db, _fake_grader(ai_calls, tier="instructor"),
        commit_fn=lambda *_: "committed",
        deliver_fn=lambda _eid: pytest.fail("a teacher-reviewed essay must not be delivered here"),
    ) + (patch.object(instructor_workflow, "create_review", side_effect=create_review),)
    with patch.object(essay_service, "_handle_grade_failure", new=AsyncMock()) as fail_handler:
        _run_with_patches(ps, essay_service._bg_grade_essay(eid, jid, cas_queued=True))
        fail_handler.assert_not_called()

    assert review_calls == [eid]
    assert db.tables["writing_essays"][0]["status"] == "graded"
    assert db.tables["writing_jobs"][0]["status"] == "running"

    now = _expire_job(db)
    _run_with_patches(ps, essay_service.reap_stuck_grading_jobs(now=now))
    assert review_calls == [eid, eid]
    assert db.tables["writing_jobs"][0]["status"] == "completed"
    assert ai_calls == ["ai"]


def test_case4_and_step1_network_error():
    # Case 4: lost ownership before settle -> no commit, no deliver, no assign sync.
    db = _MemDB(_seed())
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    side_effects: list[str] = []
    ai_calls: list[str] = []
    ps = _patches(
        db, _fake_grader(ai_calls),
        commit_fn=lambda *_: side_effects.append("commit") or "committed",
        deliver_fn=lambda *_: side_effects.append("deliver") or "delivered",
    )
    fence_calls = [True, False]
    with patch.object(essay_service, "_fence_running_job_for_persist", side_effect=lambda *_: fence_calls.pop(0)):
        _run_with_patches(ps, essay_service._bg_grade_essay(eid, jid, cas_queued=True))
    assert side_effects == []
    assert db.tables["writing_assignments"][0]["status"] == "submitted"

    # Step 1 network error: leave job running, never call _handle_grade_failure.
    db2 = _MemDB(_seed())
    eid2 = db2.tables["writing_essays"][0]["id"]
    jid2 = db2.tables["writing_jobs"][0]["id"]
    side_effects2: list[str] = []
    ps2 = _patches(
        db2, _fake_grader([]),
        commit_fn=lambda *_: side_effects2.append("commit") or "committed",
        deliver_fn=lambda *_: side_effects2.append("deliver") or "delivered",
    )
    fence_errs = [True, RuntimeError("network timeout")]

    def fence_or_boom(*_a):
        v = fence_errs.pop(0)
        if isinstance(v, Exception):
            raise v
        return v

    with patch.object(essay_service, "_fence_running_job_for_persist", side_effect=fence_or_boom), \
         patch.object(essay_service, "_handle_grade_failure", new=AsyncMock()) as fail_handler:
        _run_with_patches(ps2, essay_service._bg_grade_essay(eid2, jid2, cas_queued=True))
        fail_handler.assert_not_called()
    assert side_effects2 == []
    assert db2.tables["writing_jobs"][0]["status"] == "running"
    assert db2.tables["writing_essays"][0]["status"] == "graded"


def test_case5_regrade_while_old_job_open_commits_credit_once():
    db = _MemDB(_seed())
    eid = db.tables["writing_essays"][0]["id"]
    j_old = db.tables["writing_jobs"][0]["id"]
    j_new = "00000000-0000-0000-0000-000000009992"
    old_ts = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    new_ts = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    db.tables["writing_essays"][0]["status"] = "graded"
    db.tables["writing_essays"][0]["current_version"] = 1
    db.tables["writing_jobs"][0]["status"] = "running"
    db.tables["writing_jobs"][0]["attempt_count"] = 1
    db.tables["writing_jobs"][0]["started_at"] = old_ts
    db.tables["writing_jobs"][0]["created_at"] = old_ts
    db.tables["writing_feedback"].append({
        "essay_id": eid, "version": 1, "parent_version": None, "provenance": {"job_id": j_old},
    })
    db.tables["writing_jobs"].append({
        "id": j_new, "essay_id": eid, "job_type": "regrade", "status": "queued",
        "attempt_count": 0, "max_attempts": 3, "started_at": None, "created_at": new_ts,
    })

    commits: list[str] = []

    def deliver_fn(_eid):
        db.tables["writing_essays"][0]["status"] = "delivered"
        return "delivered"

    ps = _patches(
        db, _fake_grader([]),
        commit_fn=lambda *_: commits.append("commit") or "committed",
        deliver_fn=deliver_fn,
    )
    _run_with_patches(ps, essay_service.reap_stuck_grading_jobs(now=datetime.now(timezone.utc)))
    assert commits == []  # superseded old job must NOT settle

    _run_with_patches(ps, essay_service._bg_grade_essay(eid, j_new, cas_queued=True))
    assert commits == ["commit"]
    assert db.tables["writing_jobs"][1]["status"] == "completed"


def test_case6_sealed_mock_not_delivered_early():
    db = _MemDB(_seed(sitting_id="sit-sealed-1"))
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    deliver_calls: list[str] = []
    ps = _patches(
        db, _fake_grader([]),
        commit_fn=lambda *_: "committed",
        deliver_fn=lambda _eid: deliver_calls.append(_eid) or "delivered",
    )
    with patch("services.mock_exam_service.is_sitting_sealed_fail_closed", return_value=True):
        _run_with_patches(ps, essay_service._bg_grade_essay(eid, jid, cas_queued=True))
    assert deliver_calls == []
    assert db.tables["writing_essays"][0]["status"] == "graded"
    assert db.tables["writing_jobs"][0]["status"] == "completed"


def test_case7_happy_path_closes_immediately_using_step1_settle_ts():
    db = _MemDB(_seed())
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    ticks = iter([
        "2026-12-28T01:00:01+00:00",  # claim
        "2026-12-28T01:00:02+00:00",  # persist_ts
        "2026-12-28T01:00:03+00:00",  # feedback created_at
        "2026-12-28T01:00:04+00:00",  # settle_ts (Step 1)
        "2026-12-28T01:00:05+00:00",  # completed_at (Step 5)
    ])

    def deliver_fn(_eid):
        db.tables["writing_essays"][0]["status"] = "delivered"
        return "delivered"

    ps = _patches(
        db, _fake_grader([]),
        commit_fn=lambda *_: "committed",
        deliver_fn=deliver_fn,
    )
    with patch.object(essay_service, "_now", side_effect=lambda: next(ticks)):
        _run_with_patches(ps, essay_service._bg_grade_essay(eid, jid, cas_queued=True))

    assert db.tables["writing_jobs"][0]["status"] == "completed"
    assert db.tables["writing_essays"][0]["status"] == "delivered"
    assert db.tables["writing_assignments"][0]["status"] == "delivered"
    close_update = [
        u for u in db.updates
        if u["table"] == "writing_jobs" and u["payload"].get("status") == "completed"
    ][0]
    started_filter = [v for op, col, v in close_update["filters"] if op == "eq" and col == "started_at"][0]
    assert started_filter == "2026-12-28T01:00:04+00:00"  # Step 1 settle_ts, NOT old persist_ts!


def test_case9_delivered_essay_assignment_sync_fails_once_then_reaper_updates_without_redeliver():
    fail_delivered_sync = True

    def hook(q: _MemQuery):
        nonlocal fail_delivered_sync
        if fail_delivered_sync and q.table == "writing_assignments" and q._op == "update" and (q._payload or {}).get("status") == "delivered":
            fail_delivered_sync = False
            raise RuntimeError("transient assignment db blip")
        return None

    db = _MemDB(_seed(), before_execute=hook)
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    deliver_calls = 0

    def deliver_fn(_eid):
        nonlocal deliver_calls
        if db.tables["writing_essays"][0]["status"] == "delivered":
            return "already_delivered"
        deliver_calls += 1
        db.tables["writing_essays"][0]["status"] = "delivered"
        return "delivered"

    ps = _patches(
        db, _fake_grader([]),
        commit_fn=lambda *_: "committed",
        deliver_fn=deliver_fn,
    )
    _run_with_patches(ps, essay_service._bg_grade_essay(eid, jid, cas_queued=True))

    assert deliver_calls == 1
    assert db.tables["writing_essays"][0]["status"] == "delivered"
    assert db.tables["writing_assignments"][0]["status"] == "graded"
    assert db.tables["writing_jobs"][0]["status"] == "running"

    now = _expire_job(db)
    _run_with_patches(ps, essay_service.reap_stuck_grading_jobs(now=now))
    assert deliver_calls == 1  # NOT delivered twice
    assert db.tables["writing_assignments"][0]["status"] == "delivered"
    assert db.tables["writing_jobs"][0]["status"] == "completed"


def test_assignment_sync_bool_contract_and_reconciler_leaves_job_open():
    empty_db = _MemDB({"writing_assignments": []})
    with patch.object(sync, "supabase_admin", empty_db):
        assert sync.mark_assignment_graded("missing-essay") is True
        assert sync.mark_assignment_delivered("missing-essay") is True

    db = _MemDB(_seed())
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    db.tables["writing_essays"][0]["status"] = "graded"
    db.tables["writing_jobs"][0]["status"] = "running"
    db.tables["writing_feedback"].append({
        "essay_id": eid, "version": 1, "parent_version": None, "provenance": {"job_id": jid},
    })
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(sync, "mark_assignment_graded", return_value=False):
        assert essay_service._reconcile_completed_job_sync(
            db.tables["writing_jobs"][0], db.tables["writing_essays"][0],
        ) is False
    assert db.tables["writing_jobs"][0]["status"] == "running"


def test_reopen_review_647_runs_after_settle_and_before_job_close_1231():
    from types import SimpleNamespace
    from services import instructor_workflow

    order = []
    db = _MemDB(_seed())
    eid = db.tables["writing_essays"][0]["id"]
    jid = db.tables["writing_jobs"][0]["id"]
    db.tables["writing_essays"][0]["status"] = "graded"
    db.tables["writing_jobs"][0]["status"] = "running"
    db.tables["writing_jobs"][0]["attempt_count"] = 1
    db.tables["writing_jobs"][0]["started_at"] = "2026-12-29T00:00:00+00:00"
    essay = dict(db.tables["writing_essays"][0])
    result = SimpleNamespace(grading_tier="standard")

    def _mark(essay_id):
        assert essay_id == eid
        order.append("mark_graded")
        return True

    def _settle(essay_id, **_kw):
        assert essay_id == eid
        order.append("settle_credit")
        return True

    def _reopen(_uuid):
        assert db.tables["writing_jobs"][0]["status"] == "running"
        order.append("reopen_review")

    orig_table = db.table

    class _OrderDB(_MemDB):
        def table(self, name):
            q = orig_table(name)
            real_exec = q.execute

            def _exec():
                if name == "writing_jobs" and q._op == "update" and (q._payload or {}).get("status") == "completed":
                    order.append("job_completed")
                return real_exec()

            q.execute = _exec
            return q

    odb = _OrderDB(db.tables)

    def _fence(job_id, attempt_no, old_ts, new_ts):
        assert job_id == jid
        db.tables["writing_jobs"][0]["started_at"] = new_ts
        return True

    with patch.object(essay_service, "supabase_admin", odb), \
         patch.object(essay_service, "_persist_grade"), \
         patch.object(essay_service, "_fence_running_job_for_persist", side_effect=_fence), \
         patch.object(sync, "mark_assignment_graded", side_effect=_mark), \
         patch.object(essay_service, "_settle_writing_credit_after_grade", side_effect=_settle), \
         patch.object(instructor_workflow, "reopen_review_after_regrade", side_effect=_reopen):
        assert essay_service._persist_grade_and_follow_up(
            essay, jid, 1, {"essay_id": eid}, result, "2026-12-29T00:00:00+00:00", reopen_review=True,
        ) is True

    assert order == ["mark_graded", "settle_credit", "reopen_review", "job_completed"]

    # If assignment sync fails, reopen_review must NOT run and job stays open.
    order.clear()
    db2 = _MemDB(_seed())
    db2.tables["writing_essays"][0]["status"] = "graded"
    db2.tables["writing_jobs"][0]["status"] = "running"
    with patch.object(essay_service, "supabase_admin", db2), \
         patch.object(essay_service, "_persist_grade"), \
         patch.object(essay_service, "_fence_running_job_for_persist", return_value=True), \
         patch.object(sync, "mark_assignment_graded", return_value=False), \
         patch.object(instructor_workflow, "reopen_review_after_regrade", side_effect=_reopen):
        assert essay_service._persist_grade_and_follow_up(
            essay, jid, 1, {"essay_id": eid}, result, "2026-12-29T00:00:00+00:00", reopen_review=True,
        ) is False
    assert order == []
    assert db2.tables["writing_jobs"][0]["status"] == "running"


@pytest.mark.parametrize("broken_step", ["assignment", "reopen"])
def test_sweep_reopens_the_review_when_the_live_run_stopped_early_647_1231(broken_step):
    """An instructor regrade whose post-grade steps fail once: the sweep must hand the
    delivered review back to the instructor before it closes the job."""
    from types import SimpleNamespace

    db = _MemDB(_seed(review_mode="instructor"))
    essay, job = db.tables["writing_essays"][0], db.tables["writing_jobs"][0]
    eid, jid = essay["id"], job["id"]
    essay["status"] = "graded"
    job.update(status="running", attempt_count=1, started_at="2026-12-29T00:00:00+00:00",
               job_payload={"restore_status": "delivered", "reopen_review": True})
    db.tables["writing_feedback"].append({
        "essay_id": eid, "version": 1, "parent_version": None, "provenance": {"job_id": jid},
    })
    review = {"id": "r1", "essay_id": eid, "status": "delivered", "delivered_at": "2026-12-28T00:00:00+00:00"}
    db.tables["instructor_reviews"] = [review]
    broken = {"on": True}

    def _fail_once(q):
        if broken["on"] and broken_step == "reopen" and q.table == "instructor_reviews":
            raise RuntimeError("connection dropped")
        return None

    db.before_execute = _fail_once

    from services import instructor_workflow
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(instructor_workflow, "supabase_admin", db), \
         patch.object(instructor_workflow, "_row_to_review", side_effect=lambda row: row), \
         patch.object(essay_service, "_persist_grade"), \
         patch.object(essay_service, "_fence_running_job_for_persist", return_value=True), \
         patch.object(sync, "mark_assignment_graded",
                      side_effect=lambda _e: not (broken["on"] and broken_step == "assignment")), \
         patch.object(essay_service, "_settle_writing_credit_after_grade", return_value=True):
        assert essay_service._persist_grade_and_follow_up(
            dict(essay), jid, 1, {"essay_id": eid}, SimpleNamespace(grading_tier="standard"),
            job["started_at"], reopen_review=True,
        ) is False
        assert job["status"] == "running" and review["status"] == "delivered"
        broken["on"] = False
        assert essay_service._reconcile_completed_job_sync(dict(job), dict(essay)) is True
    assert job["status"] == "completed"
    assert review["status"] == "claimed" and review["delivered_at"] is None
