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


def test_alert_send_failure_retries_after_5_minutes_and_writes_exactly_once(monkeypatch):
    db = _FakeDb(fail_insert=True)
    _bind_fake_db(monkeypatch, db)

    async def _run():
        background_loops.register("writing_reaper", interval_s=120, initial_delay_s=120, now=BASE_TS)
        for offset in (1, 2, 3):
            background_loops.record_error("writing_reaper", "ReadFailed", now=BASE_TS + offset)
        await _flush_alerts()
        assert len(db.writes) == 0

        # DB recovers, but inside the 5-minute retry cooldown -> no retry yet.
        db.fail_insert = False
        background_loops.record_error("writing_reaper", "ReadFailed", now=BASE_TS + 120)
        await _flush_alerts()
        assert len(db.writes) == 0

        # After 5 minutes (300s from first attempt at BASE_TS + 3) -> retries and succeeds once.
        background_loops.record_error("writing_reaper", "ReadFailed", now=BASE_TS + 304)
        await _flush_alerts()
        assert len(db.writes) == 1
        assert db.writes[0]["extra"]["consecutive_failures"] == 5

        # Further failures on the same UTC day (even >5 min later) do not resend.
        background_loops.record_error("writing_reaper", "ReadFailed", now=BASE_TS + 900)
        await _flush_alerts()
        assert len(db.writes) == 1

    asyncio.run(_run())


def test_four_loops_mark_read_failed_and_ignore_single_item_failures(monkeypatch):
    from services import essay_service, mock_exam_service, row_growth_alert, writing_prompt_analysis
    from services.quiz_service import sentence_lab

    # 1) writing_reaper: candidate query error returns read_failed=True
    class _BoomDB:
        def table(self, _name):
            raise RuntimeError("db down")

    monkeypatch.setattr(essay_service, "supabase_admin", _BoomDB())
    assert asyncio.run(essay_service.reap_stuck_grading_jobs()).get("read_failed") is True

    # 2) retake_reaper: exam lookup error returns read_failed=True AND still runs janitors
    janitors: list[str] = []
    monkeypatch.setattr(mock_exam_service, "supabase_admin", _BoomDB())
    monkeypatch.setattr(mock_exam_service, "reconcile_stalled_sittings", lambda: janitors.append("reconcile"))
    monkeypatch.setattr(mock_exam_service, "retire_abandoned_sittings", lambda: janitors.append("retire"))
    retake_res = mock_exam_service.reap_expired_retake_sittings()
    assert retake_res.get("read_failed") is True
    assert janitors == ["reconcile", "retire"]

    # 3) course_timer_reaper: assignment read error returns read_failed=True
    monkeypatch.setattr(sentence_lab, "_report_pages", lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError("db down")))
    course_res = sentence_lab.reap_expired_course_assessments()
    assert course_res.get("read_failed") is True

    # 4) row_growth_alert: failing table populates failed_tables
    monkeypatch.setattr(row_growth_alert, "_count_new_rows", lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError("db down")))
    monkeypatch.setattr(row_growth_alert, "_alert_once", lambda *_a, **_k: False)
    rg_res = row_growth_alert.run_row_growth_check(threshold=10)
    assert rg_res["failed_tables"]

    # 5) Main lifespan loop wiring: 3 read_failed ticks -> alert; single-item failed:1 -> healthy.
    import main as app_main
    from types import SimpleNamespace

    db = _FakeDb()
    _bind_fake_db(monkeypatch, db)

    class _StopLoop(BaseException):
        pass

    async def _run_loop_ticks(loop_name: str, results: list[dict], *, sleep_first: bool = True):
        idx = 0

        async def _fake_sleep(_s):
            nonlocal idx
            if idx >= len(results):
                raise _StopLoop()

        async def _fake_to_thread(fn, *args, **kwargs):
            if fn is background_loops._alert_fn:
                return fn(*args, **kwargs)
            if fn is writing_prompt_analysis.reap_stuck_prompt_analyses:
                return {"candidates": 0, "failed": 0, "skipped": 0}
            nonlocal idx
            if idx >= len(results):
                raise _StopLoop()
            val = results[idx]
            idx += 1
            return val

        async def _fake_essay_reap():
            nonlocal idx
            if idx >= len(results):
                raise _StopLoop()
            val = results[idx]
            idx += 1
            return val

        monkeypatch.setattr(app_main.settings, "WRITING_REAPER_ENABLED", loop_name == "writing_reaper")
        monkeypatch.setattr(app_main.settings, "RETAKE_REAPER_ENABLED", loop_name == "retake_reaper")
        monkeypatch.setattr(app_main.settings, "COURSE_TIMER_REAPER_ENABLED", loop_name == "course_timer_reaper")
        monkeypatch.setattr(app_main.settings, "ROW_GROWTH_ALERT_ENABLED", loop_name == "row_growth_alert")
        monkeypatch.setattr(app_main.settings, "USE_ASYNC_DB", False)
        monkeypatch.setattr(app_main.settings, "SENTRY_DSN", "")

        import database
        from services import loop_monitor

        monkeypatch.setattr(database, "init_supabase_http_client", lambda: None)
        monkeypatch.setattr(loop_monitor, "start", lambda: None)

        captured: list = []
        orig_start_loop = background_loops.start_loop
        monkeypatch.setattr(
            background_loops,
            "start_loop",
            lambda name, coro, **kw: (
                background_loops.register(
                    name,
                    interval_s=kw.get("interval_s", 120),
                    initial_delay_s=kw.get("initial_delay_s", 0),
                    enabled=True,
                ),
                captured.append((name, coro)),
                SimpleNamespace(cancel=lambda: None),
            )[-1],
        )
        try:
            monkeypatch.setattr(essay_service, "reap_stuck_grading_jobs", _fake_essay_reap)
            monkeypatch.setattr(asyncio, "sleep", _fake_sleep)
            monkeypatch.setattr(asyncio, "to_thread", _fake_to_thread)
            await app_main.startup_event()
            target_coro = next(c for n, c in captured if n == loop_name)
            try:
                with pytest.raises(_StopLoop):
                    await target_coro
            finally:
                for n, c in captured:
                    if n != loop_name:
                        c.close()
            await _flush_alerts()
        finally:
            monkeypatch.setattr(background_loops, "start_loop", orig_start_loop)

    async def _run_all():
        # Three read failures on each of the 4 loops -> count 3 and 1 alert each.
        cases = [
            ("writing_reaper", {"read_failed": True}),
            ("retake_reaper", {"read_failed": True}),
            ("course_timer_reaper", {"read_failed": True}),
            ("row_growth_alert", {"failed_tables": ["vocab_cards"]}),
        ]
        for loop_name, bad_result in cases:
            background_loops.reset()
            db.writes.clear()
            db.rows.clear()
            await _run_loop_ticks(
                loop_name,
                [bad_result, bad_result, bad_result],
                sleep_first=(loop_name != "row_growth_alert"),
            )
            entry = next(r for r in background_loops.snapshot(now=BASE_TS)["loops"] if r["name"] == loop_name)
            assert entry["consecutive_failures"] == 3, (loop_name, entry)
            assert len(db.writes) == 1, (loop_name, db.writes)

        # Single item failure without read_failed does NOT increment consecutive_failures or alert.
        background_loops.reset()
        db.writes.clear()
        db.rows.clear()
        await _run_loop_ticks(
            "course_timer_reaper",
            [{"examined": 1, "finalized": 0, "failed": 1}] * 3,
        )
        entry = next(r for r in background_loops.snapshot(now=BASE_TS)["loops"] if r["name"] == "course_timer_reaper")
        assert entry["consecutive_failures"] == 0
        assert entry["last_ok_at"] is not None
        assert len(db.writes) == 0

    asyncio.run(_run_all())


def test_course_timer_reaper_marks_read_failed_on_student_and_session_read_errors(monkeypatch):
    from services.quiz_service import sentence_lab

    assignments = [{
        "id": "a-1",
        "content_id": "bank-1",
        "status": "published",
        "due_at": "2026-12-20T00:00:00+00:00",
        "content_config": {"time_limit_minutes": 10},
    }]
    items = [{
        "id": "item-1",
        "assignment_id": "a-1",
        "student_id": "stu-1",
        "opened_at": "2026-12-19T00:00:00+00:00",
        "timed_limit_minutes": 10,
        "timed_expires_at": "2026-12-19T00:10:00+00:00",
    }]

    def _fake_pages_student_fail(table, *_a, **_k):
        if table == "class_assignments":
            return assignments
        if table == "class_assignment_items":
            return items
        if table == "students":
            raise RuntimeError("students read down")
        raise AssertionError(f"unexpected table {table}")

    monkeypatch.setattr(sentence_lab, "_report_pages", _fake_pages_student_fail)
    res_student = sentence_lab.reap_expired_course_assessments()
    assert res_student["failed"] == 1
    assert res_student.get("read_failed") is True

    def _fake_pages_session_fail(table, *_a, **_k):
        if table == "class_assignments":
            return assignments
        if table == "class_assignment_items":
            return items
        if table == "students":
            return [{"id": "stu-1", "user_id": "user-1"}]
        if table == "quiz_sessions":
            raise RuntimeError("quiz_sessions read down")
        raise AssertionError(f"unexpected table {table}")

    monkeypatch.setattr(sentence_lab, "_report_pages", _fake_pages_session_fail)
    res_session = sentence_lab.reap_expired_course_assessments()
    assert res_session["failed"] == 1
    assert res_session.get("read_failed") is True
