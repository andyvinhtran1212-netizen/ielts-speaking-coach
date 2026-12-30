"""850 P4 (D-1080 / ADMIN-REST-OFFLOOP-1): admin speaking regrade & session routes.

Covers all required G4 invariants (850.md + G-1 + G-2):
  (a) Concurrent regrade finalize calls on the same session serialize under the
      per-session worker-thread lock so a stale band cannot overwrite a newer band.
  (b) G-1 re-read inside the lock detects a concurrent band change and rewrites
      `sessions` BEFORE calling `sync_class_item_score`.
  (c) Three-part `admin_rebuild_summary` acquires and releases session locks
      strictly sequentially (never holding >1 lock at once) and auto-prunes
      `_SESSION_LOCKS` back to empty.
  (d) Fallback write when `last_regraded_*` columns do not exist succeeds on
      all three finalize paths.
  (e) Slow fake AI and slow fake DB do NOT block `GET /health` (<100 ms), and
      AI grading never holds `_session_finalize_lock`.
"""
from __future__ import annotations

import asyncio
import gc
import json
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest


@pytest.fixture(autouse=True)
def _no_gc_pause():
    """A full (gen 2) collection can pause the loop ~0.4 s late in a long run. It is
    not sync I/O, so keep the collector out of the /health timing."""
    was_enabled = gc.isenabled()
    gc.collect()
    gc.disable()
    try:
        yield
    finally:
        if was_enabled:
            gc.enable()

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin  # noqa: E402
from routers.admin import sessions as admin_sessions  # noqa: E402


async def _fake_admin(_authorization=None):
    return {"id": "admin-1", "email": "admin@example.test", "role": "admin"}


def _resp_row(rid: str, sid: str, qid: str, band: float, status: str = "completed") -> dict:
    fb = {
        "band_fc": band,
        "band_lr": band,
        "band_gra": band,
        "band_p": band,
        "overall_band": band,
    }
    return {
        "id": rid,
        "session_id": sid,
        "question_id": qid,
        "transcript": "I really enjoy learning new languages every single day.",
        "audio_storage_path": None,
        "grading_status": status,
        "overall_band": band,
        "final_band_p": band,
        "feedback": json.dumps(fb),
        "regrade_count": 0,
    }


class _InMemDB:
    """Thread-safe in-memory DB stub supporting select/update, optional delay, and meta-column failure."""

    def __init__(
        self,
        *,
        sessions=None,
        questions=None,
        responses=None,
        fail_last_regraded: bool = False,
        db_delay: float = 0.0,
        on_update=None,
    ):
        self.lock = threading.Lock()
        self.sessions = [dict(r) for r in (sessions or [])]
        self.questions = [dict(r) for r in (questions or [])]
        self.responses = [dict(r) for r in (responses or [])]
        self.fail_last_regraded = fail_last_regraded
        self.db_delay = db_delay
        self.on_update = on_update
        self.updates: list[tuple[str, dict]] = []

    def table(self, name: str):
        return _InMemQuery(self, name)


class _InMemQuery:
    def __init__(self, db: _InMemDB, table: str):
        self.db = db
        self.table = table
        self.action = "select"
        self.payload = None
        self.filters: list[tuple[str, str, object]] = []

    def select(self, *_a, **_k):
        self.action = "select"
        return self

    def update(self, payload: dict):
        self.action = "update"
        self.payload = dict(payload)
        return self

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in_", col, set(vals)))
        return self

    def or_(self, *_a, **_k):
        return self

    def is_(self, *_a, **_k):
        return self

    def filter(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def _rows(self):
        return getattr(self.db, self.table, [])

    def _match(self, row: dict) -> bool:
        for kind, col, val in self.filters:
            if kind == "eq" and row.get(col) != val:
                return False
            if kind == "in_" and row.get(col) not in val:
                return False
        return True

    def execute(self):
        if self.db.db_delay:
            time.sleep(self.db.db_delay)
        if self.action == "update":
            if self.db.fail_last_regraded and "last_regraded_at" in (self.payload or {}):
                raise RuntimeError("column last_regraded_at does not exist")
            if self.db.on_update:
                self.db.on_update(self.table, dict(self.payload))
            with self.db.lock:
                matched = []
                for row in self._rows():
                    if self._match(row):
                        row.update(self.payload)
                        matched.append(dict(row))
                self.db.updates.append((self.table, dict(self.payload)))
                return SimpleNamespace(data=matched)
        with self.db.lock:
            return SimpleNamespace(data=[dict(row) for row in self._rows() if self._match(row)])


def test_a_concurrent_regrade_finalize_serializes_no_stale_overwrite(monkeypatch):
    """Two concurrent finalize calls on the same session must never overlap inside
    the critical section; stale band (5.0) must not overwrite newer band (7.5)."""
    db = _InMemDB(
        sessions=[{"id": "s1", "part": 1, "mode": "test_part", "user_id": "u1", "status": "completed", "overall_band": 5.0}],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Q1"}],
        responses=[_resp_row("r1", "s1", "q1", 5.0)],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_a: True)

    state_lock = threading.Lock()
    in_critical = 0
    max_in_critical = 0
    first_entered = threading.Event()
    calls = 0

    orig_compute = admin_sessions._regrade_compute_session_bands

    def instrumented_compute(sid: str):
        nonlocal in_critical, max_in_critical, calls
        with state_lock:
            in_critical += 1
            max_in_critical = max(max_in_critical, in_critical)
            calls += 1
            my_call = calls
        try:
            if my_call == 1:
                first_entered.set()
                # Hold critical section briefly so thread 2 races directly against thread 1.
                time.sleep(0.12)
            return orig_compute(sid)
        finally:
            with state_lock:
                in_critical -= 1

    monkeypatch.setattr(admin, "_regrade_compute_session_bands", instrumented_compute)

    errors: list[BaseException] = []

    def run_t1():
        try:
            admin_sessions._finalize_regrade_response_sync("s1", "a1@example.test")
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    def run_t2():
        try:
            first_entered.wait(timeout=2.0)
            # Newer band lands before thread 2 reads; thread 2 must win at the end.
            with db.lock:
                db.responses[0] = _resp_row("r1", "s1", "q1", 7.5)
            admin_sessions._finalize_regrade_response_sync("s1", "a2@example.test")
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    t1 = threading.Thread(target=run_t1)
    t2 = threading.Thread(target=run_t2)
    t1.start()
    t2.start()
    t1.join(timeout=5.0)
    t2.join(timeout=5.0)

    assert not errors
    assert max_in_critical == 1, f"Expected serialized finalize, saw {max_in_critical} concurrent"
    assert db.sessions[0]["overall_band"] == 7.5
    assert admin_sessions._SESSION_LOCKS == {}


@pytest.mark.parametrize("route", ["response", "session", "rebuild"])
def test_b_g1_reread_rewrites_session_before_class_sync(monkeypatch, route):
    """G-1: if a concurrent learner write shifts bands between initial write and
    re-read inside the lock, sessions is rewritten with the new band BEFORE
    sync_class_item_score runs."""
    db = _InMemDB(
        sessions=[{"id": "s1", "part": 1, "mode": "test_part", "user_id": "u1", "status": "completed", "regrade_count": 0}],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Q1"}],
        responses=[_resp_row("r1", "s1", "q1", 6.0)],
    )
    events: list[tuple] = []
    compute_calls = 0

    def fake_compute(_sid: str):
        nonlocal compute_calls
        compute_calls += 1
        # Initial read sees 6.0; G-1 re-read sees 7.5 from concurrent learner write.
        val = 6.0 if compute_calls == 1 else 7.5
        return {"overall_band": val, "band_fc": val, "band_lr": val, "band_gra": val, "band_p": val}

    def on_update(table: str, payload: dict):
        if table == "sessions":
            events.append(("write", payload.get("overall_band")))

    db.on_update = on_update

    def fake_sync(_db, sid: str):
        events.append(("sync", db.sessions[0].get("overall_band"), sid))
        return True

    async def fake_run_regrade(*_a, **_k):
        return {"overall_band": 6.0, "re_transcribed": False}

    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _fake_admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", fake_compute)
    monkeypatch.setattr(admin, "_regrade_incomplete_response_ids", lambda _sid, **_k: [])
    monkeypatch.setattr(admin, "sync_class_item_score", fake_sync)
    monkeypatch.setattr(admin, "_run_regrade_response", fake_run_regrade)

    if route == "response":
        res = asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer t"))
        assert res["session_band"] == 7.5
    elif route == "session":
        res = asyncio.run(admin.admin_regrade_session("s1", force=False, authorization="Bearer t"))
        assert res["overall_band"] == 7.5
    else:
        res = asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer t"))
        assert res["sessions"][0]["overall_band"] == 7.5

    assert events == [("write", 6.0), ("write", 7.5), ("sync", 7.5, "s1")]
    assert admin_sessions._SESSION_LOCKS == {}


def test_c_rebuild_three_parts_locks_sequentially_and_prunes(monkeypatch):
    """G-2: three-part rebuild acquires one lock at a time (s1 -> s2 -> s3) and
    leaves `_SESSION_LOCKS` completely empty afterwards."""
    sessions = [
        {"id": f"s{p}", "user_id": "u1", "mode": "test_full", "part": p, "status": "completed", "full_test_attempt_id": "att-1"}
        for p in (1, 2, 3)
    ]
    db = _InMemDB(sessions=sessions)
    lock_snapshots: list[list[str]] = []

    def spy_compute(sid: str):
        with admin_sessions._SESSION_LOCK_GUARD:
            lock_snapshots.append(sorted(admin_sessions._SESSION_LOCKS.keys()))
        return {"overall_band": 6.5, "band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5}

    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _fake_admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", spy_compute)
    monkeypatch.setattr(admin, "_regrade_incomplete_response_ids", lambda _sid, **_k: [])
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_a: True)

    res = asyncio.run(admin.admin_rebuild_summary("s1", p2_id="s2", p3_id="s3", authorization="Bearer t"))
    assert [row["session_id"] for row in res["sessions"]] == ["s1", "s2", "s3"]
    assert all(row["ok"] for row in res["sessions"])
    # Each compute sees ONLY its own session lock (never 2 or 3 held together).
    assert lock_snapshots == [["s1"], ["s1"], ["s2"], ["s2"], ["s3"], ["s3"]]
    assert admin_sessions._SESSION_LOCKS == {}


@pytest.mark.parametrize("route", ["response", "session", "rebuild"])
def test_d_missing_last_regraded_columns_falls_back_cleanly(monkeypatch, route):
    """When `last_regraded_*` columns do not exist, all three finalize paths
    fall back to base_update and persist the band scores without failing."""
    db = _InMemDB(
        sessions=[{"id": "s1", "part": 1, "mode": "test_part", "user_id": "u1", "status": "grading_failed", "regrade_count": 0}],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Q1"}],
        responses=[_resp_row("r1", "s1", "q1", 6.5)],
        fail_last_regraded=True,
    )
    synced: list[str] = []

    async def fake_run_regrade(*_a, **_k):
        return {"overall_band": 6.5, "re_transcribed": False}

    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _fake_admin)
    monkeypatch.setattr(admin, "_regrade_incomplete_response_ids", lambda _sid, **_k: [])
    monkeypatch.setattr(admin, "sync_class_item_score", lambda _db, sid: synced.append(sid))
    monkeypatch.setattr(admin, "_run_regrade_response", fake_run_regrade)

    if route == "response":
        res = asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer t"))
        assert res["session_updated"] is True
    elif route == "session":
        res = asyncio.run(admin.admin_regrade_session("s1", force=False, authorization="Bearer t"))
        assert res["ok"] is True
    else:
        res = asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer t"))
        assert res["sessions"][0]["ok"] is True

    assert db.sessions[0]["status"] == "completed"
    assert db.sessions[0]["overall_band"] == 6.5
    assert "last_regraded_at" not in db.updates[-1][1]
    assert synced == ["s1"]


def test_e_slow_ai_and_db_do_not_block_health_or_hold_session_lock(monkeypatch):
    """Slow fake AI (0.35s) and slow fake DB (0.35s) must keep /health < 100ms,
    and AI grading must never hold `_session_finalize_lock`."""
    db = _InMemDB(
        sessions=[{"id": "s1", "part": 1, "mode": "test_part", "user_id": "u1", "status": "completed", "regrade_count": 0}],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Q1"}],
        responses=[_resp_row("r1", "s1", "q1", 6.5)],
        db_delay=0.35,
    )
    lock_held_during_ai: list[bool] = []
    ai_in_flight = 0
    max_ai_in_flight = 0
    both_in_flight = asyncio.Event()

    async def slow_fake_grade(**_kwargs):
        nonlocal ai_in_flight, max_ai_in_flight
        with admin_sessions._SESSION_LOCK_GUARD:
            lock_held_during_ai.append("s1" in admin_sessions._SESSION_LOCKS)
        ai_in_flight += 1
        max_ai_in_flight = max(max_ai_in_flight, ai_in_flight)
        if ai_in_flight == 2:
            both_in_flight.set()
        try:
            await asyncio.sleep(0.35)
            # Meet the other request here: on a loaded machine it may arrive later
            # than 0.35s. It never arrives if grading waits for a lock.
            try:
                await asyncio.wait_for(both_in_flight.wait(), 10)
            except asyncio.TimeoutError:
                pass
            return {"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "overall_band": 7.0}
        finally:
            ai_in_flight -= 1

    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _fake_admin)
    monkeypatch.setattr(admin, "_claude_grade", slow_fake_grade)
    monkeypatch.setattr(admin, "log_fallback_events", lambda **_k: None)
    monkeypatch.setattr(admin, "_reattach_pronunciation_for_regrade", lambda *_a, **_k: None)
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_a: True)

    async def _run():
        from main import app

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            warm = await client.get("/health")
            assert warm.status_code == 200

            t1 = asyncio.create_task(client.post("/admin/responses/r1/regrade", headers={"Authorization": "Bearer t"}))
            t2 = asyncio.create_task(client.post("/admin/responses/r1/regrade", headers={"Authorization": "Bearer t"}))
            await asyncio.sleep(0.05)
            t0 = time.perf_counter()
            health = await client.get("/health")
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            r1, r2 = await asyncio.gather(t1, t2)

        assert health.status_code == 200
        assert elapsed_ms < 100.0, f"/health blocked for {elapsed_ms:.1f}ms during slow regrade"
        assert r1.status_code == 200 and r2.status_code == 200

    asyncio.run(_run())
    assert lock_held_during_ai == [False, False]
    assert max_ai_in_flight == 2
    assert admin_sessions._SESSION_LOCKS == {}


def test_e_get_admin_sessions_and_rebuild_do_not_block_health(monkeypatch):
    """Slow DB on GET /admin/sessions and POST /admin/sessions/s1/rebuild-summary
    must keep /health < 100ms."""
    db = _InMemDB(
        sessions=[{"id": "s1", "part": 1, "mode": "test_part", "user_id": "u1", "status": "completed"}],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Q1"}],
        responses=[_resp_row("r1", "s1", "q1", 6.5)],
        db_delay=0.35,
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _fake_admin)
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_a: True)

    async def _run():
        from main import app

        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            assert (await client.get("/health")).status_code == 200
            for method, url in (
                ("GET", "/admin/sessions"),
                ("POST", "/admin/sessions/s1/rebuild-summary"),
            ):
                task = asyncio.create_task(client.request(method, url, headers={"Authorization": "Bearer t"}))
                await asyncio.sleep(0.05)
                t0 = time.perf_counter()
                health = await client.get("/health")
                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                resp = await task
                assert health.status_code == 200
                assert resp.status_code == 200, (url, resp.status_code, resp.text)
                assert elapsed_ms < 100.0, f"{method} {url} blocked /health for {elapsed_ms:.1f}ms"

    asyncio.run(_run())
