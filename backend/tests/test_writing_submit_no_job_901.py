"""Mục 901 (D-1173 · WRITING-SUBMIT-NO-JOB-1) tests.

Covers:
  - Missing-job recovery from writing_assignments (10m–24h, pending, no deleted_at,
    not flagged, no grading_skipped_at, no sitting_id, ZERO writing_jobs rows ever).
  - Condition 1: DB reads + claim_pending_for_grading run in worker thread (to_thread);
    _schedule_requeue runs on main event loop thread.
  - Condition 2: 100-ID chunking + pagination; ANY read error (including chunk 2 of
    writing_jobs) aborts the whole sweep without touching any essay and logs error.
  - Condition 3: summary reports missing_job_claimed and missing_job_over_24h.
  - Max 5 essays per sweep, oldest first, using stored tier/level/model.
  - Over 24h (e.g. 25h): counted and logged, NOT auto-claimed.
  - Two concurrent sweeps claim each essay only once.
  - Claim failure rolls back to pending (874 N1) and next sweep retries cleanly.
"""

from __future__ import annotations

import asyncio
import logging
import threading
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from services import essay_service

NOW = datetime(2026, 12, 25, 1, 0, 0, tzinfo=timezone.utc)


def _ts(minutes_ago: int) -> str:
    return (NOW - timedelta(minutes=minutes_ago)).isoformat()


class _FakeNot:
    def __init__(self, q: "_FakeQuery"):
        self.q = q

    def is_(self, col: str, val):
        self.q._filters.append(("not_is", col, val))
        return self.q


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self.not_ = _FakeNot(self)

    def select(self, *a, **kw):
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

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def lt(self, col, val):
        self._filters.append(("lt", col, val))
        return self

    def gte(self, col, val):
        self._filters.append(("gte", col, val))
        return self

    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col)
            if op == "eq" and rv != val:
                return False
            if op == "is" and val == "null" and rv is not None:
                return False
            if op == "not_is" and val == "null" and rv is None:
                return False
            if op == "in" and rv not in val:
                return False
            if op == "lt" and (rv is None or str(rv) >= str(val)):
                return False
            if op == "gte" and (rv is None or str(rv) < str(val)):
                return False
        return True

    def execute(self):
        return self.db.exec_query(self)


class _FakeDB:
    def __init__(self, assignments=None, essays=None, jobs=None):
        self.lock = threading.Lock()
        self.tables = {
            "writing_assignments": [dict(r) for r in (assignments or [])],
            "writing_essays": [dict(r) for r in (essays or [])],
            "writing_jobs": [dict(r) for r in (jobs or [])],
        }
        self.chunk_sizes: dict[str, list[int]] = {}
        self.read_calls: dict[str, int] = {}
        self.fail_on: dict[tuple[str, int], Exception] = {}

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def exec_query(self, q: _FakeQuery):
        with self.lock:
            rows = self.tables.setdefault(q.table, [])
            if q._op == "select":
                idx = self.read_calls.get(q.table, 0) + 1
                self.read_calls[q.table] = idx
                for op, col, val in q._filters:
                    if op == "in" and col in ("id", "essay_id") and isinstance(val, list):
                        self.chunk_sizes.setdefault(q.table, []).append(len(val))
                if (q.table, idx) in self.fail_on:
                    raise self.fail_on[(q.table, idx)]
                matched = [dict(r) for r in rows if q._matches(r)]
                for col, desc in reversed(q._orders):
                    matched.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
                if q._range is not None:
                    s, e = q._range
                    if not q._orders and (s // (e - s + 1)) % 2:
                        # Without ORDER BY the database may answer each page in another order.
                        matched.reverse()
                    matched = matched[s : e + 1]
                if q._limit is not None:
                    matched = matched[: q._limit]
                return SimpleNamespace(data=matched)

            if q._op == "update":
                updated = []
                for r in rows:
                    if q._matches(r):
                        r.update(q._payload)
                        updated.append(dict(r))
                return SimpleNamespace(data=updated)

            if q._op == "insert":
                new_row = dict(q._payload)
                if "id" not in new_row:
                    new_row["id"] = f"job-{len(rows) + 1}"
                rows.append(new_row)
                return SimpleNamespace(data=[dict(new_row)])

        return SimpleNamespace(data=[])


def _make_pair(eid: str, *, minutes_ago: int = 30, essay_over: dict | None = None, asg_over: dict | None = None):
    asg = {"id": f"asg-{eid}", "essay_id": eid, "status": "submitted", "submitted_at": _ts(minutes_ago)}
    if asg_over:
        asg.update(asg_over)
    essay = {
        "id": eid,
        "status": "pending",
        "deleted_at": None,
        "is_flagged": False,
        "grading_skipped_at": None,
        "sitting_id": None,
        "grading_tier": "deep",
        "analysis_level": 3,
        "selected_model": "claude-test",
    }
    if essay_over:
        essay.update(essay_over)
    return asg, essay


def _patch_reaper(monkeypatch, db: _FakeDB):
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(essay_service, "note_writing_mutation", lambda _eid: None)
    monkeypatch.setattr(essay_service, "_reap_uncommitted_self_practice_orphans_sync", lambda _now: None)
    monkeypatch.setattr(essay_service, "_reap_failed_self_practice_quota_sync", lambda: None)
    monkeypatch.setattr(essay_service, "_reap_orphan_grading_essays_sync", lambda _now: {"restored": 0, "failed": 0})
    async def _noop_obs(_ids): return None
    monkeypatch.setattr(essay_service, "observe_writing_batch", _noop_obs)


def test_missing_job_claimed_on_worker_thread_and_scheduled_on_event_loop(monkeypatch):
    asg, essay = _make_pair("e1", minutes_ago=30)
    db = _FakeDB(assignments=[asg], essays=[essay], jobs=[])
    _patch_reaper(monkeypatch, db)

    main_tid = threading.get_ident()
    claim_tids: list[int] = []
    claim_args: list[dict] = []
    sched_tids: list[int] = []
    sched_calls: list[tuple] = []

    orig_claim = essay_service.claim_pending_for_grading

    def _wrap_claim(eid, **kw):
        claim_tids.append(threading.get_ident())
        claim_args.append({"essay_id": eid, **kw})
        return orig_claim(eid, **kw)

    def _fake_sched(eid, jid, *, delay, restore_status):
        sched_tids.append(threading.get_ident())
        sched_calls.append((eid, jid, delay, restore_status))

    monkeypatch.setattr(essay_service, "claim_pending_for_grading", _wrap_claim)
    monkeypatch.setattr(essay_service, "_schedule_requeue", _fake_sched)

    res = asyncio.run(essay_service.reap_stuck_grading_jobs(now=NOW))
    assert res["missing_job_claimed"] == 1
    assert res["missing_job_over_24h"] == 0
    assert len(claim_tids) == 1 and claim_tids[0] != main_tid
    assert len(sched_tids) == 1 and sched_tids[0] == main_tid
    assert claim_args[0] == {
        "essay_id": "e1",
        "grading_tier": "deep",
        "analysis_level": 3,
        "selected_model": "claude-test",
    }
    assert sched_calls[0][0] == "e1" and sched_calls[0][2] == 0.0 and sched_calls[0][3] is None
    assert db.tables["writing_essays"][0]["status"] == "grading"


def test_missing_job_batch_limit_5_oldest_first(monkeypatch):
    pairs = [_make_pair(f"e{i}", minutes_ago=100 + i * 10) for i in range(7)]
    db = _FakeDB(assignments=[p[0] for p in pairs], essays=[p[1] for p in pairs])
    _patch_reaper(monkeypatch, db)
    scheduled: list[str] = []
    monkeypatch.setattr(essay_service, "_schedule_requeue", lambda eid, _jid, **kw: scheduled.append(eid))

    res = asyncio.run(essay_service.reap_stuck_grading_jobs(now=NOW))
    assert res["missing_job_claimed"] == 5
    # Oldest 5 are e6 (160m), e5 (150m), e4 (140m), e3 (130m), e2 (120m)
    assert scheduled == ["e6", "e5", "e4", "e3", "e2"]
    by_id = {r["id"]: r["status"] for r in db.tables["writing_essays"]}
    assert by_id["e0"] == "pending" and by_id["e1"] == "pending"


def test_missing_job_exclusions_and_over_24h(monkeypatch, caplog):
    a_ok, e_ok = _make_pair("ok", minutes_ago=30)
    a_25h, e_25h = _make_pair("old25h", minutes_ago=25 * 60)
    a_recent, e_recent = _make_pair("recent", minutes_ago=5)
    a_unsub, e_unsub = _make_pair("unsub", minutes_ago=30, asg_over={"status": "assigned"})
    a_grading, e_grading = _make_pair("grading", minutes_ago=30, essay_over={"status": "grading"})
    a_del, e_del = _make_pair("del", minutes_ago=30, essay_over={"deleted_at": _ts(10)})
    a_flag, e_flag = _make_pair("flag", minutes_ago=30, essay_over={"is_flagged": True})
    a_skip, e_skip = _make_pair("skip", minutes_ago=30, essay_over={"grading_skipped_at": _ts(10)})
    a_mock, e_mock = _make_pair("mock", minutes_ago=30, essay_over={"sitting_id": "sit-1"})
    a_hasjob, e_hasjob = _make_pair("hasjob", minutes_ago=30)

    db = _FakeDB(
        assignments=[a_ok, a_25h, a_recent, a_unsub, a_grading, a_del, a_flag, a_skip, a_mock, a_hasjob],
        essays=[e_ok, e_25h, e_recent, e_unsub, e_grading, e_del, e_flag, e_skip, e_mock, e_hasjob],
        jobs=[{"id": "j-old", "essay_id": "hasjob", "status": "failed"}],
    )
    _patch_reaper(monkeypatch, db)
    scheduled: list[str] = []
    monkeypatch.setattr(essay_service, "_schedule_requeue", lambda eid, _jid, **kw: scheduled.append(eid))

    with caplog.at_level(logging.WARNING, logger=essay_service.logger.name):
        res = asyncio.run(essay_service.reap_stuck_grading_jobs(now=NOW))

    assert scheduled == ["ok"]
    assert res["missing_job_claimed"] == 1
    assert res["missing_job_over_24h"] == 1
    assert any("over 24h" in rec.message and "1" in rec.message for rec in caplog.records)


def test_missing_job_chunk_100_and_read_failure_aborts_sweep(monkeypatch, caplog):
    pairs = [_make_pair(f"e{i:03d}", minutes_ago=30 + i) for i in range(125)]
    db = _FakeDB(assignments=[p[0] for p in pairs], essays=[p[1] for p in pairs])
    _patch_reaper(monkeypatch, db)
    scheduled: list[str] = []
    monkeypatch.setattr(essay_service, "_schedule_requeue", lambda eid, _jid, **kw: scheduled.append(eid))

    # Call 1 on writing_jobs is the main reaper query; call 2 is missing-job chunk 1; call 3 is chunk 2!
    db.fail_on[("writing_jobs", 3)] = RuntimeError("db chunk 2 boom")

    with caplog.at_level(logging.ERROR, logger=essay_service.logger.name):
        res = asyncio.run(essay_service.reap_stuck_grading_jobs(now=NOW))

    assert res.get("read_failed") is True
    assert res["missing_job_claimed"] == 0
    assert scheduled == []
    assert all(r["status"] == "pending" for r in db.tables["writing_essays"])
    # Chunk 1 of writing_essays returns 100 rows (== page size), so pagination fetches a 2nd page;
    # chunk 2 (25 IDs) runs right before writing_jobs chunk 2 fails.
    assert db.chunk_sizes["writing_essays"] == [100, 100, 25]
    assert db.chunk_sizes["writing_jobs"] == [100, 25]
    assert any("missing-job detail query failed" in rec.message for rec in caplog.records)


def test_two_concurrent_sweeps_claim_only_once(monkeypatch):
    asg, essay = _make_pair("race1", minutes_ago=30)
    db = _FakeDB(assignments=[asg], essays=[essay], jobs=[])
    _patch_reaper(monkeypatch, db)
    scheduled: list[str] = []
    monkeypatch.setattr(essay_service, "_schedule_requeue", lambda eid, _jid, **kw: scheduled.append(eid))

    async def _both():
        return await asyncio.gather(
            essay_service.reap_stuck_grading_jobs(now=NOW),
            essay_service.reap_stuck_grading_jobs(now=NOW),
        )

    r1, r2 = asyncio.run(_both())
    assert r1.get("missing_job_claimed", 0) + r2.get("missing_job_claimed", 0) == 1
    assert scheduled == ["race1"]
    assert len(db.tables["writing_jobs"]) == 1


def test_claim_failure_restores_pending_then_next_sweep_succeeds(monkeypatch):
    asg, essay = _make_pair("flaky1", minutes_ago=30)
    db = _FakeDB(assignments=[asg], essays=[essay], jobs=[])
    _patch_reaper(monkeypatch, db)
    scheduled: list[str] = []
    monkeypatch.setattr(essay_service, "_schedule_requeue", lambda eid, _jid, **kw: scheduled.append(eid))

    orig_sched = essay_service.schedule_grading_job
    calls = {"n": 0}

    def _fail_once(**kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("transient insert error")
        return orig_sched(**kw)

    monkeypatch.setattr(essay_service, "schedule_grading_job", _fail_once)

    r1 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=NOW))
    assert r1.get("missing_job_claimed", 0) == 0
    assert db.tables["writing_essays"][0]["status"] == "pending"

    r2 = asyncio.run(essay_service.reap_stuck_grading_jobs(now=NOW))
    assert r2["missing_job_claimed"] == 1
    assert scheduled == ["flaky1"]
    assert db.tables["writing_essays"][0]["status"] == "grading"


def test_essay_whose_job_is_on_the_second_page_is_not_graded_again(monkeypatch):
    # One essay with 100 old jobs fills page 1; the other essay's only job is on page 2.
    a_many, e_many = _make_pair("many", minutes_ago=40)
    a_last, e_last = _make_pair("last", minutes_ago=30)
    jobs = [{"id": f"j{i:03d}", "essay_id": "many", "status": "failed"} for i in range(100)]
    jobs.append({"id": "j100", "essay_id": "last", "status": "failed"})
    db = _FakeDB(assignments=[a_many, a_last], essays=[e_many, e_last], jobs=jobs)
    _patch_reaper(monkeypatch, db)
    scheduled: list[str] = []
    monkeypatch.setattr(essay_service, "_schedule_requeue", lambda eid, _jid, **kw: scheduled.append(eid))

    asyncio.run(essay_service.reap_stuck_grading_jobs(now=NOW))
    assert scheduled == []


def test_assignments_older_than_the_lookback_are_neither_counted_nor_claimed(monkeypatch):
    a_6d, e_6d = _make_pair("six-days", minutes_ago=6 * 24 * 60)
    a_8d, e_8d = _make_pair("eight-days", minutes_ago=8 * 24 * 60)
    db = _FakeDB(assignments=[a_6d, a_8d], essays=[e_6d, e_8d])
    _patch_reaper(monkeypatch, db)
    monkeypatch.setattr(essay_service, "_schedule_requeue", lambda *a, **kw: pytest.fail("must not grade"))

    res = asyncio.run(essay_service.reap_stuck_grading_jobs(now=NOW))
    assert res["missing_job_claimed"] == 0
    assert res["missing_job_over_24h"] == 1
