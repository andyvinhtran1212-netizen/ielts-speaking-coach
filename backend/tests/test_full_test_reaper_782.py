"""Tests for Mục 782 (D-976) — SPEAKING-FULLTEST-RECOVER-1."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pydantic
import pytest

from config import Settings
from routers import sessions as m
from services import background_loops

NOW = datetime(2026, 12, 24, 2, 0, tzinfo=timezone.utc)


class _Q:
    def __init__(self, db, table):
        self.db = db
        self.table = table
        self.filters = []
        self.payload = None
        self.order_by = None
        self.limit_n = None

    def select(self, *args, **kwargs):
        return self

    def update(self, payload):
        self.payload = payload
        return self

    def eq(self, col, val):
        def _pred(r):
            return r.get(col) == val
        _pred._col = col
        self.filters.append(_pred)
        return self

    def gte(self, col, val):
        self.filters.append(lambda r: r[col] >= val)
        return self

    def order(self, col, desc=False):
        self.order_by = (col, desc)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        op = "read" if self.payload is None else "write"
        if (self.table, op) in self.db.boom:
            raise RuntimeError("db")
        if op == "read" and self.table == "sessions" and self.db.boom_sibling and any(
            getattr(f, "_col", None) == "full_test_attempt_id" for f in self.filters
        ):
            raise RuntimeError("sib boom")
        rows = [r for r in self.db.t[self.table] if all(f(r) for f in self.filters)]
        if self.payload is not None:
            for r in rows:
                r.update(self.payload)
        if self.order_by:
            rows = sorted(rows, key=lambda r: r[self.order_by[0]], reverse=self.order_by[1])
        return SimpleNamespace(data=[dict(r) for r in (rows[: self.limit_n] if self.limit_n else rows)])


class _DB:
    def __init__(self):
        self.boom = set()
        self.boom_sibling = False
        self.t = {"sessions": [], "questions": [], "responses": []}
        self.hand = []

    def table(self, table):
        return _Q(self, table)

    def add(
        self,
        sid,
        graded=2,
        total=2,
        start=NOW - timedelta(hours=1),
        status="submitted",
        mode="test_full",
        attempt_id="a",
    ):
        self.t["sessions"].append(
            dict(
                id=sid,
                mode=mode,
                status=status,
                started_at=start.isoformat(),
                full_test_attempt_id=attempt_id,
                class_assignment_item_id=None,
            )
        )
        for i in range(total):
            self.t["questions"].append(dict(id=f"{sid}q{i}", session_id=sid))
            self.t["responses"].append(
                dict(
                    id=f"{sid}r{i}",
                    question_id=f"{sid}q{i}",
                    session_id=sid,
                    persisted_at=f"2026-12-24T01:0{i}:00+00:00",
                    grading_status="completed" if i < graded else "processing",
                    overall_band=6.0 if i < graded else None,
                )
            )

    def s(self, sid):
        return next(r for r in self.t["sessions"] if r["id"] == sid)


@pytest.fixture
def db(monkeypatch):
    d = _DB()
    monkeypatch.setattr(m, "supabase_admin", d)
    monkeypatch.setattr(m, "_submitted_last_sweep", set())
    monkeypatch.setattr(m, "_complete_fail_counts", {})
    monkeypatch.setattr(m, "_compute_session_bands", lambda sid: {"overall_band": 6.0})
    monkeypatch.setattr(
        m,
        "_record_class_submission",
        lambda s, **k: d.hand.append((s["id"], s["completed_at"])),
    )
    return d


def _two():
    return m.reap_stuck_full_tests(now=NOW), m.reap_stuck_full_tests(now=NOW)


# ── Five cases from 782-ca-thu.py ────────────────────────────────────────────


def test_done(db):
    db.add("p1")
    db.add("p2")
    db.add("p3", graded=1)
    a, b = _two()
    assert a["candidates"] == 0 and (b["completed"], b["failed"]) == (2, 1)
    assert db.s("p1")["status"] == "completed" and db.s("p1")["completed_at"] == "2026-12-24T01:01:00+00:00"
    assert db.hand[0] == ("p1", "2026-12-24T01:01:00+00:00")
    assert db.s("p3")["status"] == "analysis_failed"
    assert b["observe_groups"] == [["p1", "p2", "p3"]]
    assert m.reap_stuck_full_tests(now=NOW)["candidates"] == 0


def test_live_finalizer_wins(db):
    db.add("p1")
    m.reap_stuck_full_tests(now=NOW)
    db.s("p1")["status"] = "completed"
    db.add("p9")
    assert m.reap_stuck_full_tests(now=NOW)["candidates"] == 0 and db.s("p9")["status"] == "submitted"


def test_scope(db):
    db.add("old", start=NOW - timedelta(days=8))
    db.add("prac", mode="practice")
    db.add("open", status="in_progress")
    _two()
    assert [r["status"] for r in db.t["sessions"]] == ["submitted", "submitted", "in_progress"]


def test_read_error_never_fails_a_part(db):
    db.add("p1")
    m.reap_stuck_full_tests(now=NOW)
    db.boom = {("responses", "read")}
    assert m.reap_stuck_full_tests(now=NOW)["skipped"] == 1 and db.s("p1")["status"] == "submitted"
    # Even after 4 consecutive response-read failures, the part stays 'submitted'.
    for _ in range(3):
        assert m.reap_stuck_full_tests(now=NOW)["skipped"] == 1
        assert db.s("p1")["status"] == "submitted"
    db.boom = set()
    assert m.reap_stuck_full_tests(now=NOW)["completed"] == 1


def test_list_error(db):
    db.boom = {("sessions", "read")}
    assert m.reap_stuck_full_tests(now=NOW)["read_failed"]


# ── Point 1: interval ge=300 ─────────────────────────────────────────────────


def test_interval_requires_at_least_300_seconds():
    with pytest.raises(pydantic.ValidationError):
        Settings(
            SUPABASE_URL="http://localhost:54321",
            SUPABASE_SERVICE_KEY="dummy",
            FULL_TEST_REAPER_INTERVAL_SECONDS=240,
        )
    with pytest.raises(pydantic.ValidationError):
        Settings(
            SUPABASE_URL="http://localhost:54321",
            SUPABASE_SERVICE_KEY="dummy",
            FULL_TEST_REAPER_INTERVAL_SECONDS=299,
        )
    cfg = Settings(
        SUPABASE_URL="http://localhost:54321",
        SUPABASE_SERVICE_KEY="dummy",
        FULL_TEST_REAPER_INTERVAL_SECONDS=300,
    )
    assert cfg.FULL_TEST_REAPER_INTERVAL_SECONDS == 300


# ── Point 2: observe_speaking_background grouped by full_test_attempt_id ─────


def test_observe_groups_wait_for_all_three_parts_and_include_prior_completed(db):
    # p1 was already completed before the crash; p2 is stuck; p3 is newly submitted (not yet stuck).
    db.add("p1", status="completed", attempt_id="att-1")
    db.add("p2", status="submitted", attempt_id="att-1")
    m.reap_stuck_full_tests(now=NOW)
    # Now p3 shows up as submitted right before sweep 2.
    db.add("p3", status="submitted", attempt_id="att-1")
    r2 = m.reap_stuck_full_tests(now=NOW)
    assert r2["completed"] == 1
    assert db.s("p2")["status"] == "completed"
    # p3 is still 'submitted' -> must NOT emit observe_groups yet.
    assert r2["observe_groups"] == []

    # Sweep 3: p3 is now stuck and completed -> all 3 finalized -> emit group once.
    r3 = m.reap_stuck_full_tests(now=NOW)
    assert r3["completed"] == 1
    assert r3["observe_groups"] == [["p1", "p2", "p3"]]


def test_observe_groups_do_not_mix_separate_attempts(db):
    db.add("a1", attempt_id="att-a")
    db.add("a2", attempt_id="att-a")
    db.add("a3", attempt_id="att-a")
    db.add("b1", attempt_id="att-b")
    db.add("b2", status="completed", attempt_id="att-b")
    _, r2 = _two()
    # att-a has 3 finalized sessions; att-b only has 2.
    assert r2["observe_groups"] == [["a1", "a2", "a3"]]


def test_sibling_query_error_does_not_fail_sweep(db):
    db.add("p1", attempt_id="att-err")
    db.add("p2", attempt_id="att-err")
    db.add("p3", attempt_id="att-err")
    db.boom_sibling = True
    _, r2 = _two()
    assert r2["completed"] == 3
    assert r2["observe_groups"] == []
    assert not r2.get("read_failed")


# ── Point 3: max 3 retries on _complete_session_internal error ───────────────


def test_complete_error_retries_three_times_then_marks_analysis_failed(db, monkeypatch):
    db.add("p1", status="completed", attempt_id="att-r")
    db.add("p2", status="completed", attempt_id="att-r")
    db.add("p3", status="submitted", attempt_id="att-r")

    calls = 0

    def _boom(_sid, **_kw):
        nonlocal calls
        calls += 1
        raise RuntimeError("compute failed")

    monkeypatch.setattr(m, "_complete_session_internal", _boom)

    # Sweep 1: discovery only.
    assert m.reap_stuck_full_tests(now=NOW)["candidates"] == 0
    # Sweep 2 (fail 1/3): still submitted, skipped.
    r2 = m.reap_stuck_full_tests(now=NOW)
    assert r2["skipped"] == 1 and r2["failed"] == 0
    assert db.s("p3")["status"] == "submitted"
    assert r2["observe_groups"] == []
    # Sweep 3 (fail 2/3): still submitted, skipped.
    r3 = m.reap_stuck_full_tests(now=NOW)
    assert r3["skipped"] == 1 and r3["failed"] == 0
    assert db.s("p3")["status"] == "submitted"
    assert r3["observe_groups"] == []
    # Sweep 4 (fail 3/3): marked analysis_failed and attempt group emitted.
    r4 = m.reap_stuck_full_tests(now=NOW)
    assert calls == 3
    assert r4["failed"] == 1 and r4["skipped"] == 0
    assert db.s("p3")["status"] == "analysis_failed"
    assert r4["observe_groups"] == [["p1", "p2", "p3"]]


def test_complete_error_recovers_before_third_attempt(db, monkeypatch):
    db.add("p1", attempt_id="att-rec")
    orig_complete = m._complete_session_internal
    state = {"n": 0}

    def _flaky(sid, **kw):
        state["n"] += 1
        if state["n"] <= 2:
            raise RuntimeError("transient")
        return orig_complete(sid, **kw)

    monkeypatch.setattr(m, "_complete_session_internal", _flaky)

    m.reap_stuck_full_tests(now=NOW)  # discovery
    assert m.reap_stuck_full_tests(now=NOW)["skipped"] == 1
    assert m.reap_stuck_full_tests(now=NOW)["skipped"] == 1
    r4 = m.reap_stuck_full_tests(now=NOW)
    assert r4["completed"] == 1 and r4["failed"] == 0
    assert db.s("p1")["status"] == "completed"
    assert "p1" not in m._complete_fail_counts


# ── Point 5 & main.py loop wiring ────────────────────────────────────────────


def test_background_loops_lists_full_test_reaper():
    doc = background_loops.__doc__ or ""
    assert "full_test_reaper" in doc
    assert "6 background loops" in doc


def test_main_loop_registers_full_test_reaper_and_calls_observe(monkeypatch):
    import database
    import main as app_main
    from services import loop_monitor

    background_loops.reset()
    monkeypatch.setattr(app_main.settings, "WRITING_REAPER_ENABLED", False)
    monkeypatch.setattr(app_main.settings, "RETAKE_REAPER_ENABLED", False)
    monkeypatch.setattr(app_main.settings, "COURSE_TIMER_REAPER_ENABLED", False)
    monkeypatch.setattr(app_main.settings, "ROW_GROWTH_ALERT_ENABLED", False)
    monkeypatch.setattr(app_main.settings, "FULL_TEST_REAPER_ENABLED", True)
    monkeypatch.setattr(app_main.settings, "USE_ASYNC_DB", False)
    monkeypatch.setattr(app_main.settings, "SENTRY_DSN", "")
    monkeypatch.setattr(database, "init_supabase_http_client", lambda: None)
    monkeypatch.setattr(loop_monitor, "start", lambda: None)

    captured: list = []
    observed: list[list[str]] = []

    class _Stop(BaseException):
        pass

    ticks = [{"candidates": 3, "completed": 3, "failed": 0, "skipped": 0, "observe_groups": [["p1", "p2", "p3"]]}]
    idx = 0

    async def _fake_sleep(_s):
        nonlocal idx
        if idx >= len(ticks):
            raise _Stop()

    async def _fake_to_thread(fn, *args, **kwargs):
        nonlocal idx
        if fn is m.reap_stuck_full_tests:
            val = ticks[idx]
            idx += 1
            return val
        return fn(*args, **kwargs)

    async def _fake_observe(ids):
        observed.append(ids)

    monkeypatch.setattr(m, "observe_speaking_background", _fake_observe)
    monkeypatch.setattr(
        background_loops,
        "start_loop",
        lambda name, coro, **kw: (
            background_loops.register(
                name,
                interval_s=kw.get("interval_s", 300),
                initial_delay_s=kw.get("initial_delay_s", 300),
                enabled=True,
            ),
            captured.append((name, coro)),
            SimpleNamespace(cancel=lambda: None),
        )[-1],
    )
    monkeypatch.setattr(asyncio, "sleep", _fake_sleep)
    monkeypatch.setattr(asyncio, "to_thread", _fake_to_thread)

    async def _run():
        try:
            await app_main.startup_event()
            target = next(c for n, c in captured if n == "full_test_reaper")
            with pytest.raises(_Stop):
                await target
        finally:
            for _n, c in captured:
                c.close()

    asyncio.run(_run())
    assert observed == [["p1", "p2", "p3"]]
    names = [row["name"] for row in background_loops.snapshot()["loops"]]
    assert "full_test_reaper" in names
    entry = next(row for row in background_loops.snapshot()["loops"] if row["name"] == "full_test_reaper")
    assert entry["consecutive_failures"] == 0
    assert entry["last_ok_at"] is not None
