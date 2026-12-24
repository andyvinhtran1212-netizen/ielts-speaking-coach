"""Mục 856 (D-1090) — Nhánh 2: Writing Task 1 stuck-pending prompt analysis reaper.

Covers:
  - KillAfterWriteDB after mark_analysis_pending -> stuck 'pending' -> reaper
    flips to 'failed' with exact Vietnamese message + NEW timestamp token, 0 AI.
  - Under-15m pending stays untouched.
  - Two consecutive sweeps: second sweep does 0 writes.
  - CAS guard: new reanalysis starting between SELECT and UPDATE is untouched.
  - Phản biện Order 1: sweep marks failed (new token) -> admin saves manual
    answer key -> late AI result (and late AI error) with old token discarded,
    manual answer key preserved.
  - Phản biện Order 2: late AI finishes first ('ready') -> sweep leaves untouched.
  - Missing / malformed prompt_image_analysis_at: untouched + warning logged.
  - Query read failure: returns read_failed=True + error logged (never silent empty).
"""
from __future__ import annotations

import asyncio
import copy
import logging
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest

import database
from models.writing_feedback import PromptImageAnalysis
from services import writing_prompt_analysis as wpa


class _SimulatedSIGKILL(BaseException):
    pass


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None

    def select(self, *_args):
        self._op = "select"
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def or_(self, expr):
        self._filters.append(("or", "", expr))
        return self

    def limit(self, n):
        self._limit = int(n)
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            if op == "eq":
                if row.get(col) != val:
                    return False
            elif op == "or":
                if not any(
                    (row.get("prompt_image_analysis_status") is None and "is.null" in expr)
                    or (
                        row.get("prompt_image_analysis_status") in ("ready", "failed")
                        and "in.(ready,failed)" in expr
                    )
                    for expr in [str(val)]
                ):
                    return False
        return True

    def execute(self):
        if self._op == "select":
            if self._db.fail_select:
                raise RuntimeError("db read exploded")
            rows = [
                copy.deepcopy(r)
                for r in self._db.tables.get(self._table, [])
                if self._matches(r)
            ]
            if self._limit is not None:
                rows = rows[: self._limit]
            if self._db.on_select is not None:
                self._db.on_select(self._table, rows)
            return SimpleNamespace(data=rows)

        if self._db.killed:
            self._db.blocked_after_kill.append((self._op, self._table))
            raise _SimulatedSIGKILL("write refused after kill")

        updated = []
        for row in self._db.tables.get(self._table, []):
            if self._matches(row):
                row.update(copy.deepcopy(self._payload))
                updated.append(copy.deepcopy(row))
        self._db.write_log.append((self._op, self._table, copy.deepcopy(self._payload)))
        if (
            self._db.kill_after is not None
            and len(self._db.write_log) == self._db.kill_after
        ):
            self._db.snapshot_at_kill = copy.deepcopy(self._db.tables)
            self._db.killed = True
            raise _SimulatedSIGKILL("killed after write")
        return SimpleNamespace(data=updated)


class _FakeDB:
    def __init__(
        self,
        prompts: list[dict],
        *,
        kill_after: int | None = None,
        fail_select: bool = False,
        on_select=None,
    ):
        self.tables = {"writing_prompts": copy.deepcopy(prompts)}
        self.kill_after = kill_after
        self.fail_select = fail_select
        self.on_select = on_select
        self.write_log: list[tuple[str, str, dict]] = []
        self.blocked_after_kill: list[tuple[str, str]] = []
        self.killed = False
        self.snapshot_at_kill: dict | None = None

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)


def _base_prompt(**overrides) -> dict:
    base = {
        "id": "p1",
        "task_type": "task1_academic",
        "prompt_text": "Describe the bar chart.",
        "prompt_image_url": "https://example.test/chart.png",
        "prompt_image_public_id": "img-1",
        "prompt_image_analysis": None,
        "prompt_image_analysis_status": None,
        "prompt_image_analysis_reviewed": False,
        "prompt_image_analysis_error": None,
        "prompt_image_analysis_at": None,
        "prompt_image_analysis_model": None,
        "prompt_image_analysis_public_id": None,
    }
    base.update(overrides)
    return base


def test_kill_after_pending_reaped_after_15m_no_ai_and_idempotent(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    db_kill = _FakeDB([_base_prompt()], kill_after=1)
    monkeypatch.setattr(database, "supabase_admin", db_kill)

    with pytest.raises(_SimulatedSIGKILL):
        wpa.mark_analysis_pending("p1", "img-1")
    assert db_kill.tables == db_kill.snapshot_at_kill
    row_at_kill = db_kill.snapshot_at_kill["writing_prompts"][0]
    assert row_at_kill["prompt_image_analysis_status"] == "pending"
    old_token = t0.isoformat()
    row_at_kill["prompt_image_analysis_at"] = old_token

    # Never calls AI.
    async def _forbid_ai(**_kw):
        raise AssertionError("reaper must never call AI")

    monkeypatch.setattr(wpa, "analyze_prompt_image", _forbid_ai)

    db = _FakeDB([row_at_kill])
    monkeypatch.setattr(database, "supabase_admin", db)

    # 14m59s: NOT reaped yet.
    s_early = wpa.reap_stuck_prompt_analyses(now=t0 + timedelta(minutes=14, seconds=59))
    assert s_early == {"candidates": 1, "failed": 0, "skipped": 1}
    assert db.tables["writing_prompts"][0]["prompt_image_analysis_status"] == "pending"
    assert db.write_log == []

    # 15m01s: reaped with exact message + NEW timestamp token.
    t_reap = t0 + timedelta(minutes=15, seconds=1)
    s_reap = wpa.reap_stuck_prompt_analyses(now=t_reap)
    assert s_reap == {"candidates": 1, "failed": 1, "skipped": 0}
    row_after = db.tables["writing_prompts"][0]
    assert row_after["prompt_image_analysis_status"] == "failed"
    assert row_after["prompt_image_analysis_error"] == (
        "Máy chủ khởi động lại khi đang phân tích. Bấm phân tích lại."
    )
    assert row_after["prompt_image_analysis_at"] != old_token
    assert row_after["prompt_image_analysis_at"] == t_reap.isoformat()

    # Second consecutive sweep changes nothing.
    writes_before = len(db.write_log)
    s_second = wpa.reap_stuck_prompt_analyses(now=t_reap + timedelta(minutes=2))
    assert s_second == {"candidates": 0, "failed": 0, "skipped": 0}
    assert len(db.write_log) == writes_before


def test_cas_prevents_overwriting_newly_started_reanalysis(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    old_token = t0.isoformat()
    new_token = (t0 + timedelta(minutes=16)).isoformat()

    db_holder: dict[str, _FakeDB] = {}

    def _simulate_concurrent_reanalysis(_table, _rows):
        # Right after reaper reads stale old_token, admin starts a fresh reanalysis.
        db_holder["db"].tables["writing_prompts"][0]["prompt_image_analysis_at"] = new_token

    db = _FakeDB(
        [_base_prompt(prompt_image_analysis_status="pending", prompt_image_analysis_at=old_token)],
        on_select=_simulate_concurrent_reanalysis,
    )
    db_holder["db"] = db
    monkeypatch.setattr(database, "supabase_admin", db)

    summary = wpa.reap_stuck_prompt_analyses(now=t0 + timedelta(minutes=20))
    assert summary == {"candidates": 1, "failed": 0, "skipped": 1}
    row = db.tables["writing_prompts"][0]
    assert row["prompt_image_analysis_status"] == "pending"
    assert row["prompt_image_analysis_at"] == new_token


def test_phan_bien_order1_sweep_then_manual_save_then_late_ai_preserves_manual(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    old_token = t0.isoformat()
    db = _FakeDB(
        [_base_prompt(prompt_image_analysis_status="pending", prompt_image_analysis_at=old_token)],
    )
    monkeypatch.setattr(database, "supabase_admin", db)

    # 1) Sweep marks failed and stamps a NEW prompt_image_analysis_at token.
    s = wpa.reap_stuck_prompt_analyses(now=t0 + timedelta(minutes=16))
    assert s["failed"] == 1
    assert db.tables["writing_prompts"][0]["prompt_image_analysis_at"] != old_token

    # 2) Admin saves manual answer key (prompt_image_analysis_status is now 'failed', unlocked).
    manual_key = {"overview": "Manual admin answer key", "key_features": ["Manual fact"], "chart_type": "bar"}
    save_res = (
        db.table("writing_prompts")
        .update({
            "prompt_image_analysis": manual_key,
            "prompt_image_analysis_reviewed": True,
            "prompt_image_analysis_status": "ready",
            "prompt_image_analysis_error": None,
            "prompt_image_analysis_public_id": "img-1",
        })
        .eq("id", "p1")
        .eq("prompt_image_public_id", "img-1")
        .or_("prompt_image_analysis_status.is.null,prompt_image_analysis_status.in.(ready,failed)")
        .execute()
    )
    assert len(save_res.data) == 1

    # 3) Late AI run from BEFORE the restart finishes with old_token -> discarded!
    late_ai = PromptImageAnalysis(overview="Stale AI output", key_features=["Old"], chart_type="line")

    async def _late_ai(**_kw):
        return late_ai, "gemini-2.5-pro"

    monkeypatch.setattr(wpa, "analyze_prompt_image", _late_ai)
    asyncio.run(wpa.run_and_store_analysis("p1", old_token, trigger="reanalyze"))
    row = db.tables["writing_prompts"][0]
    assert row["prompt_image_analysis"] == manual_key
    assert row["prompt_image_analysis_reviewed"] is True
    assert row["prompt_image_analysis_status"] == "ready"

    # 4) Late AI error with old_token also discarded!
    async def _late_ai_fail(**_kw):
        raise RuntimeError("late timeout")

    monkeypatch.setattr(wpa, "analyze_prompt_image", _late_ai_fail)
    asyncio.run(wpa.run_and_store_analysis("p1", old_token, trigger="reanalyze"))
    row2 = db.tables["writing_prompts"][0]
    assert row2["prompt_image_analysis"] == manual_key
    assert row2["prompt_image_analysis_status"] == "ready"


def test_phan_bien_order2_late_ai_finishes_first_then_sweep_leaves_ready(monkeypatch):
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    old_token = t0.isoformat()
    db = _FakeDB(
        [_base_prompt(prompt_image_analysis_status="pending", prompt_image_analysis_at=old_token)],
    )
    monkeypatch.setattr(database, "supabase_admin", db)

    ai_key = PromptImageAnalysis(overview="AI finished on time", key_features=["Fact"], chart_type="bar")

    async def _ai_ok(**_kw):
        return ai_key, "gemini-2.5-pro"

    monkeypatch.setattr(wpa, "analyze_prompt_image", _ai_ok)
    asyncio.run(wpa.run_and_store_analysis("p1", old_token, trigger="reanalyze"))
    assert db.tables["writing_prompts"][0]["prompt_image_analysis_status"] == "ready"

    writes_before = len(db.write_log)
    summary = wpa.reap_stuck_prompt_analyses(now=t0 + timedelta(minutes=30))
    assert summary == {"candidates": 0, "failed": 0, "skipped": 0}
    assert len(db.write_log) == writes_before
    assert db.tables["writing_prompts"][0]["prompt_image_analysis"]["overview"] == "AI finished on time"


@pytest.mark.parametrize("late_error", [False, True])
def test_sweep_and_manual_save_while_the_old_run_waits_for_ai(monkeypatch, late_error):
    """The old run already passed its first token check, so only the conditional
    write at the end can protect the manual key."""
    t0 = datetime(2026, 12, 24, 10, 0, tzinfo=timezone.utc)
    old_token = t0.isoformat()
    db = _FakeDB([_base_prompt(prompt_image_analysis_status="pending", prompt_image_analysis_at=old_token)])
    monkeypatch.setattr(database, "supabase_admin", db)
    row = db.tables["writing_prompts"][0]
    manual_key = {"overview": "Manual", "key_features": ["Fact"], "chart_type": "bar"}

    async def _slow_ai(**_kw):
        assert wpa.reap_stuck_prompt_analyses(now=t0 + timedelta(minutes=16))["failed"] == 1
        row.update(prompt_image_analysis=manual_key, prompt_image_analysis_status="ready",
                   prompt_image_analysis_reviewed=True, prompt_image_analysis_error=None)
        if late_error:
            raise RuntimeError("late timeout")
        return PromptImageAnalysis(overview="Stale", key_features=["Old"], chart_type="line"), "m"

    monkeypatch.setattr(wpa, "analyze_prompt_image", _slow_ai)
    asyncio.run(wpa.run_and_store_analysis("p1", old_token, trigger="reanalyze"))
    assert row["prompt_image_analysis"] == manual_key
    assert row["prompt_image_analysis_status"] == "ready"
    assert row["prompt_image_analysis_reviewed"] is True


def test_token_read_back_without_trailing_zeros_is_the_same_request(monkeypatch):
    """Postgres returns ``.1234`` for ``.123400``; the run must not skip itself
    and leave the prompt pending."""
    sent = "2026-12-24T10:00:00.123400+00:00"
    db = _FakeDB([_base_prompt(prompt_image_analysis_status="pending",
                              prompt_image_analysis_at="2026-12-24T10:00:00.1234+00:00")])
    monkeypatch.setattr(database, "supabase_admin", db)
    calls = []

    async def _ai(**_kw):
        calls.append(1)
        # The filter compares timestamptz values in Postgres; mirror that here.
        db.tables["writing_prompts"][0]["prompt_image_analysis_at"] = sent
        return PromptImageAnalysis(overview="Done", key_features=["Fact"], chart_type="bar"), "m"

    monkeypatch.setattr(wpa, "analyze_prompt_image", _ai)
    asyncio.run(wpa.run_and_store_analysis("p1", sent, trigger="reanalyze"))
    assert calls == [1]
    assert db.tables["writing_prompts"][0]["prompt_image_analysis_status"] == "ready"

    # A different instant is still a stale request.
    asyncio.run(wpa.run_and_store_analysis("p1", "2026-12-24T10:00:00.123500+00:00", trigger="reanalyze"))
    assert calls == [1]


def test_missing_and_invalid_timestamp_untouched_and_logged(monkeypatch, caplog):
    db = _FakeDB(
        [
            _base_prompt(id="p-null", prompt_image_analysis_status="pending", prompt_image_analysis_at=None),
            _base_prompt(id="p-empty", prompt_image_analysis_status="pending", prompt_image_analysis_at=""),
            _base_prompt(id="p-bad", prompt_image_analysis_status="pending", prompt_image_analysis_at="not-a-date"),
        ]
    )
    monkeypatch.setattr(database, "supabase_admin", db)

    with caplog.at_level(logging.WARNING, logger=wpa.logger.name):
        summary = wpa.reap_stuck_prompt_analyses(now=datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc))

    assert summary == {"candidates": 3, "failed": 0, "skipped": 3}
    assert db.write_log == []
    assert all(r["prompt_image_analysis_status"] == "pending" for r in db.tables["writing_prompts"])
    assert "p-null" in caplog.text
    assert "p-empty" in caplog.text
    assert "p-bad" in caplog.text


def test_read_failure_returns_read_failed_and_logs(monkeypatch, caplog):
    db = _FakeDB([], fail_select=True)
    monkeypatch.setattr(database, "supabase_admin", db)

    with caplog.at_level(logging.ERROR, logger=wpa.logger.name):
        summary = wpa.reap_stuck_prompt_analyses(now=datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc))

    assert summary == {"candidates": 0, "failed": 0, "skipped": 0, "read_failed": True}
    assert "candidate query failed" in caplog.text


def test_writing_reaper_loop_reports_prompt_analysis_read_failed(monkeypatch):
    import database as _db
    import main as app_main
    from services import background_loops, essay_service, loop_monitor

    background_loops.reset()
    monkeypatch.setattr(app_main.settings, "WRITING_REAPER_ENABLED", True)
    monkeypatch.setattr(app_main.settings, "RETAKE_REAPER_ENABLED", False)
    monkeypatch.setattr(app_main.settings, "COURSE_TIMER_REAPER_ENABLED", False)
    monkeypatch.setattr(app_main.settings, "ROW_GROWTH_ALERT_ENABLED", False)
    monkeypatch.setattr(app_main.settings, "USE_ASYNC_DB", False)
    monkeypatch.setattr(app_main.settings, "SENTRY_DSN", "")
    monkeypatch.setattr(_db, "init_supabase_http_client", lambda: None)
    monkeypatch.setattr(loop_monitor, "start", lambda: None)

    prompt_calls = []

    class _Stop(BaseException):
        pass

    async def _run():
        ticks = 0

        async def _fake_sleep(_s):
            nonlocal ticks
            if ticks >= 1:
                raise _Stop()
            ticks += 1

        async def _fake_essay():
            return {"candidates": 0, "requeued": 0, "failed": 0, "skipped": 0}

        async def _fake_to_thread(fn, *args, **kwargs):
            if fn is wpa.reap_stuck_prompt_analyses:
                prompt_calls.append(True)
                return {"candidates": 0, "failed": 0, "skipped": 0, "read_failed": True}
            return fn(*args, **kwargs)

        captured = []
        monkeypatch.setattr(essay_service, "reap_stuck_grading_jobs", _fake_essay)
        monkeypatch.setattr(asyncio, "sleep", _fake_sleep)
        monkeypatch.setattr(asyncio, "to_thread", _fake_to_thread)
        monkeypatch.setattr(
            background_loops,
            "start_loop",
            lambda name, coro, **_kw: (
                background_loops.register(name, interval_s=120, initial_delay_s=0, enabled=True),
                captured.append((name, coro)),
                SimpleNamespace(cancel=lambda: None),
            )[-1],
        )
        try:
            await app_main.startup_event()
            target = next(c for n, c in captured if n == "writing_reaper")
            with pytest.raises(_Stop):
                await target
        finally:
            for n, c in captured:
                if n != "writing_reaper":
                    c.close()

    asyncio.run(_run())
    assert prompt_calls == [True]
    entry = next(r for r in background_loops.snapshot()["loops"] if r["name"] == "writing_reaper")
    assert entry["consecutive_failures"] == 1
    assert entry["last_error_type"] == "ReadFailed"
    background_loops.reset()
