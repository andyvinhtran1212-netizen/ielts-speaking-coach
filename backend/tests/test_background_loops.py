"""Unit tests for BG-LOOP-HEALTH-1 (#442 / D-503)."""

from __future__ import annotations

import asyncio
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from services import ai_model_overrides, background_loops
from services import error_log_alert

BASE_TS = datetime(2026, 12, 22, 6, 0, tzinfo=timezone.utc).timestamp()
BASE_DAY = "2026-12-22"


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, table):
        self.db, self.table = db, table
        self.filters = []
        self.cap = None
        self.insert_payload = None

    def select(self, _cols):
        return self

    def gte(self, col, val):
        self.filters.append(lambda r: r.get(col) is not None and r[col] >= val)
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def limit(self, n):
        self.cap = n
        return self

    def insert(self, payload):
        self.insert_payload = payload
        return self

    def execute(self):
        if self.db.fail_insert and self.insert_payload is not None:
            raise RuntimeError("secret-db-token-should-not-leak")
        if self.insert_payload is not None:
            self.db.writes.append(self.insert_payload)
            self.db.rows.append({**self.insert_payload, "occurred_at": datetime.fromtimestamp(BASE_TS, tz=timezone.utc).isoformat()})
            return _Result([self.insert_payload])
        found = [r for r in self.db.rows if all(f(r) for f in self.filters)]
        if self.cap is not None:
            found = found[: self.cap]
        return _Result(found)


class _FakeDb:
    def __init__(self, *, fail_insert: bool = False):
        self.rows: list[dict] = []
        self.writes: list[dict] = []
        self.fail_insert = fail_insert

    def table(self, name):
        assert name == "error_logs"
        return _Query(self, name)


@pytest.fixture(autouse=True)
def _clean_registry(monkeypatch):
    background_loops.reset()
    ai_model_overrides.reset()
    monkeypatch.setattr(background_loops, "_now", lambda: BASE_TS)
    yield
    background_loops.reset()
    ai_model_overrides.reset()


async def _flush_alerts() -> None:
    if background_loops._alert_tasks:
        await asyncio.gather(*list(background_loops._alert_tasks))


def _bind_fake_db(monkeypatch, db: _FakeDb) -> None:
    monkeypatch.setattr(
        background_loops,
        "_alert_fn",
        lambda key, day_start_iso, message, extra: error_log_alert.alert_once(
            key, day_start_iso, message, extra, url=background_loops.ALERT_URL, db=db
        ),
    )


def test_three_consecutive_errors_alert_once_fourth_dedupes_and_ok_resets(monkeypatch):
    db = _FakeDb()
    _bind_fake_db(monkeypatch, db)

    async def _run():
        background_loops.register("writing_reaper", interval_s=120, initial_delay_s=120, now=BASE_TS)
        background_loops.record_error("writing_reaper", "TimeoutError", now=BASE_TS + 1)
        background_loops.record_error("writing_reaper", "TimeoutError", now=BASE_TS + 2)
        await _flush_alerts()
        assert len(db.writes) == 0

        background_loops.record_error("writing_reaper", "RuntimeError", now=BASE_TS + 3)
        await _flush_alerts()
        assert len(db.writes) == 1

        # 4th error same day does not insert another row.
        background_loops.record_error("writing_reaper", "RuntimeError", now=BASE_TS + 4)
        await _flush_alerts()
        assert len(db.writes) == 1

        # Recovery resets consecutive_failures to 0 and updates last_ok_at.
        background_loops.record_ok("writing_reaper", now=BASE_TS + 5)
        snap = background_loops.snapshot(now=BASE_TS + 6)
        entry = snap["loops"][0]
        assert entry["consecutive_failures"] == 0
        assert entry["last_ok_at"] is not None

        # Hitting 3 failures again on the same UTC day still dedupes on key.
        for offset in (7, 8, 9):
            background_loops.record_error("writing_reaper", "RuntimeError", now=BASE_TS + offset)
        await _flush_alerts()
        assert len(db.writes) == 1

    asyncio.run(_run())
    [alert] = db.writes
    assert alert["level"] == "warning"
    assert alert["source"] == "backend"
    assert alert["url"] == background_loops.ALERT_URL
    assert alert["request_id"] == f"bg-loop-writing_reaper-{BASE_DAY}"
    assert alert["extra"] == {
        "kind": "background_loop_alert",
        "loop": "writing_reaper",
        "reason": "consecutive_failures",
        "error_type": "RuntimeError",
        "consecutive_failures": 3,
        "pid": os.getpid(),
    }


def test_stale_respects_initial_delay_floor_and_disabled_without_writing_error_logs(monkeypatch):
    db = _FakeDb()
    _bind_fake_db(monkeypatch, db)

    # 30s interval uses the 180s floor.
    background_loops.register("ai_model_overrides", interval_s=30, initial_delay_s=0, now=BASE_TS)
    # Writing reaper sleeps 120s before first run.
    background_loops.register("writing_reaper", interval_s=120, initial_delay_s=120, now=BASE_TS)
    # Row growth sleeps 600s before first run, 86400s interval.
    background_loops.register("row_growth_alert", interval_s=86400, initial_delay_s=600, now=BASE_TS)
    # Disabled loop is still registered with enabled=False, stale=False.
    background_loops.register("retake_reaper", interval_s=60, initial_delay_s=60, enabled=False, now=BASE_TS)

    # Right at startup: none stale.
    snap0 = {row["name"]: row for row in background_loops.snapshot(now=BASE_TS + 10)["loops"]}
    assert snap0["ai_model_overrides"]["stale"] is False
    assert snap0["writing_reaper"]["stale"] is False
    assert snap0["row_growth_alert"]["stale"] is False
    assert snap0["retake_reaper"]["enabled"] is False
    assert snap0["retake_reaper"]["stale"] is False

    # At 181s: 30s loop (floor 180s) is stale; writing_reaper (120 + 360 = 480s) is not.
    snap1 = {row["name"]: row for row in background_loops.snapshot(now=BASE_TS + 181)["loops"]}
    assert snap1["ai_model_overrides"]["stale"] is True
    assert snap1["writing_reaper"]["stale"] is False
    assert snap1["row_growth_alert"]["stale"] is False
    assert snap1["retake_reaper"]["stale"] is False

    # At 481s: writing_reaper is stale; row_growth_alert is still fresh; disabled stays false.
    snap2 = {row["name"]: row for row in background_loops.snapshot(now=BASE_TS + 481)["loops"]}
    assert snap2["writing_reaper"]["stale"] is True
    assert snap2["row_growth_alert"]["stale"] is False
    assert snap2["retake_reaper"]["stale"] is False

    # Stale never writes to error_logs.
    assert db.writes == []


def test_ai_model_overrides_refresher_counts_unavailable_not_migrated_as_healthy(monkeypatch):
    background_loops.register("ai_model_overrides", interval_s=30, initial_delay_s=0, now=BASE_TS)

    # Run step-by-step via separate single-shot checks so we inspect intermediate states.
    async def _step(status_val: str):
        async def _r():
            return status_val

        async def _s(_s):
            raise asyncio.CancelledError

        monkeypatch.setattr(ai_model_overrides, "refresh", _r)
        monkeypatch.setattr(asyncio, "sleep", _s)
        with pytest.raises(asyncio.CancelledError):
            await ai_model_overrides.run_refresher()

    async def _verify():
        await _step("unavailable")
        assert background_loops.snapshot(now=BASE_TS)["loops"][0]["consecutive_failures"] == 1
        assert background_loops.snapshot(now=BASE_TS)["loops"][0]["last_error_type"] == "Unavailable"

        # not_migrated is expected and must NOT count as an error.
        await _step("not_migrated")
        entry = background_loops.snapshot(now=BASE_TS)["loops"][0]
        assert entry["consecutive_failures"] == 0
        assert entry["last_ok_at"] is not None

        await _step("unavailable")
        assert background_loops.snapshot(now=BASE_TS)["loops"][0]["consecutive_failures"] == 1

        await _step("ok")
        assert background_loops.snapshot(now=BASE_TS)["loops"][0]["consecutive_failures"] == 0

    asyncio.run(_verify())


def test_task_crash_marks_task_exited_and_alerts_without_exc_message(monkeypatch):
    db = _FakeDb()
    _bind_fake_db(monkeypatch, db)

    async def _boom():
        await asyncio.sleep(0)
        raise RuntimeError("https://secret-url.example/?key=TOPSECRET")

    async def _run():
        task = background_loops.start_loop("course_timer_reaper", _boom(), interval_s=60, initial_delay_s=60)
        assert background_loops._loops["course_timer_reaper"].task is task
        with pytest.raises(RuntimeError):
            await task
        await asyncio.sleep(0)
        await _flush_alerts()

    asyncio.run(_run())
    entry = background_loops.snapshot(now=BASE_TS)["loops"][0]
    assert entry["task_exited"] is True
    assert entry["last_error_type"] == "RuntimeError"
    assert len(db.writes) == 1
    [alert] = db.writes
    assert alert["request_id"] == f"bg-loop-course_timer_reaper-{BASE_DAY}"
    assert alert["extra"]["reason"] == "task_exited"
    assert alert["extra"]["error_type"] == "RuntimeError"
    assert "TOPSECRET" not in alert["message"]
    assert "TOPSECRET" not in str(alert["extra"])
    assert "secret-url" not in alert["message"]


def test_task_cancel_on_shutdown_does_not_mark_exited_or_alert(monkeypatch):
    db = _FakeDb()
    _bind_fake_db(monkeypatch, db)

    async def _forever():
        await asyncio.sleep(60)

    async def _run():
        task = background_loops.start_loop("retake_reaper", _forever(), interval_s=60, initial_delay_s=60)
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        await asyncio.sleep(0)
        await _flush_alerts()

    asyncio.run(_run())
    entry = background_loops.snapshot(now=BASE_TS)["loops"][0]
    assert entry["task_exited"] is False
    assert db.writes == []


def test_alert_insert_failure_does_not_crash_loop(monkeypatch, caplog):
    db = _FakeDb(fail_insert=True)
    _bind_fake_db(monkeypatch, db)

    async def _run():
        background_loops.register("row_growth_alert", interval_s=86400, initial_delay_s=600, now=BASE_TS)
        for offset in (1, 2, 3):
            background_loops.record_error("row_growth_alert", "RuntimeError", now=BASE_TS + offset)
        await _flush_alerts()
        # Registry remains healthy and continues accepting updates.
        background_loops.record_ok("row_growth_alert", now=BASE_TS + 4)

    with caplog.at_level("WARNING"):
        asyncio.run(_run())

    entry = background_loops.snapshot(now=BASE_TS + 5)["loops"][0]
    assert entry["consecutive_failures"] == 0
    assert any("alert insert failed" in rec.message for rec in caplog.records)
    assert all("secret-db-token" not in rec.message for rec in caplog.records)


def test_health_runtime_non_admin_unchanged_and_admin_includes_background_loops(monkeypatch):
    from routers import health

    background_loops.register("writing_reaper", interval_s=120, initial_delay_s=120, now=BASE_TS)

    # Non-admin response must match the exact pre-change dict (C6).
    async def _non_admin(_auth):
        return False

    monkeypatch.setattr(health, "_is_admin", _non_admin)
    resp = asyncio.run(health.health_runtime(authorization=None))
    expected = {
        "status": "ok",
        "timestamp": resp["timestamp"],
        "git_sha": health._REDACTED,
        "git_branch": health._REDACTED,
        "deployment_id": health._REDACTED,
        "service_name": health._REDACTED,
        "environment_name": health._REDACTED,
        "grammar_mappings": health._REDACTED,
    }
    assert resp == expected
    assert "background_loops" not in resp

    # Admin response includes background_loops with scope='process' and pid.
    async def _admin(_auth):
        return True

    monkeypatch.setattr(health, "_is_admin", _admin)
    monkeypatch.setattr(health.grammar_service, "_load_mappings", lambda: {})
    admin_resp = asyncio.run(health.health_runtime(authorization="Bearer test"))
    bg = admin_resp["background_loops"]
    assert bg["scope"] == "process"
    assert bg["pid"] == os.getpid()
    assert [row["name"] for row in bg["loops"]] == ["writing_reaper"]
