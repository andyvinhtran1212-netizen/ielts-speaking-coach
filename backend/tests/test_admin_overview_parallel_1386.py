"""Mục 1386 (D-1843): shared 4-worker parallel reads in routers/admin_overview.py.

Verifies:
  1. 50ms-per-read fake DB: parallel runtime is < 1/2 sequential, peak in-flight
     queries <= 4 even across 2 overlapping requests, and all leaf reads run on
     the shared module-level ``_OVERVIEW_EXECUTOR`` threads.
  2. Exact parity with >1,000 rows (reading attempts & access codes).
  3. Exact ``partial_failures`` list order and repeat count (including multiple
     failing ``study_sources`` tables).
  4. Hidden listening test lookup failure skips BOTH ``listening_test_attempts``
     and ``class_assignment_items`` and reports ``study_sources``.
  5. Concurrent vocab failure + other block failure preserves exact dedup
     behavior at the vocab position while preserving later ``study_sources`` repeats.
  6. ``contextvars.copy_context().run`` propagates request context into every worker.
  7. Unexpected failure drains all already-submitted futures before returning/raising.
"""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import contextvars
from datetime import datetime, timedelta, timezone
import json
import threading
import time
from unittest.mock import AsyncMock, patch

import pytest

from routers import admin_overview
from test_admin_overview import _FakeSupabase, _iso


_REQ_CTX: contextvars.ContextVar[str] = contextvars.ContextVar("req_ctx_1386", default="unset")


def _slow_fake(delay_s: float = 0.05):
    fake = _FakeSupabase()
    lock = threading.Lock()
    state = {"in_flight": 0, "peak": 0, "threads": set(), "ctx_values": set(), "calls": 0}
    orig_table = fake.table

    def timed_table(name: str):
        q = orig_table(name)
        orig_exec = q.execute

        def slow_exec():
            with lock:
                state["in_flight"] += 1
                state["calls"] += 1
                if state["in_flight"] > state["peak"]:
                    state["peak"] = state["in_flight"]
                state["threads"].add(threading.current_thread().name)
                state["ctx_values"].add(_REQ_CTX.get())
            try:
                time.sleep(delay_s)
                return orig_exec()
            finally:
                with lock:
                    state["in_flight"] -= 1

        q.execute = slow_exec
        return q

    fake.table = timed_table
    return fake, state


def test_parallel_speedup_shared_four_worker_cap_and_contextvars(monkeypatch):
    fake, state = _slow_fake(delay_s=0.05)
    monkeypatch.setattr(admin_overview, "supabase_admin", fake)
    monkeypatch.setattr(admin_overview.blackeye, "hidden_test_ids", lambda _sb: [])
    monkeypatch.setattr(admin_overview, "_has_committed_essay_cols_sync", lambda: True)

    tok = _REQ_CTX.set("req-single")
    try:
        t0 = time.monotonic()
        resp = admin_overview._build_admin_overview()
        parallel_s = time.monotonic() - t0
    finally:
        _REQ_CTX.reset(tok)

    assert resp.status_code == 200
    body = json.loads(resp.body)
    assert body["partial_failures"] == []
    expected_seq_s = state["calls"] * 0.05
    assert parallel_s < expected_seq_s * 0.5, (
        f"parallel {parallel_s:.3f}s not < 50% of sequential {expected_seq_s:.3f}s ({state['calls']} calls)"
    )
    assert 2 <= state["peak"] <= 4
    assert all(name.startswith("admin-overview") for name in state["threads"])
    assert state["ctx_values"] == {"req-single"}

    # Two overlapping admin requests MUST share the same 4-worker pool.
    state["peak"] = 0
    state["threads"].clear()
    state["ctx_values"].clear()
    barrier = threading.Barrier(2)

    def run_req(tag: str):
        token = _REQ_CTX.set(tag)
        try:
            barrier.wait(5)
            return admin_overview._build_admin_overview().status_code
        finally:
            _REQ_CTX.reset(token)

    with ThreadPoolExecutor(max_workers=2) as callers:
        statuses = list(callers.map(run_req, ["admin-A", "admin-B"]))

    assert statuses == [200, 200]
    assert 2 <= state["peak"] <= 4, f"2 overlapping requests exceeded 4 workers: peak={state['peak']}"
    assert all(name.startswith("admin-overview") for name in state["threads"])
    assert state["ctx_values"] == {"admin-A", "admin-B"}


def test_hidden_listening_lookup_failure_skips_class_assignment_items(monkeypatch):
    fake = _FakeSupabase()
    monkeypatch.setattr(admin_overview, "supabase_admin", fake)
    monkeypatch.setattr(admin_overview, "_has_committed_essay_cols_sync", lambda: True)

    def boom(_sb):
        raise RuntimeError("hidden list down")

    monkeypatch.setattr(admin_overview.blackeye, "hidden_test_ids", boom)
    body = json.loads(admin_overview._build_admin_overview().body)
    assert body["partial_failures"] == ["listening_recent", "listening_total", "study_sources"]
    tables_read = [t for t, _, _ in fake.executions]
    assert "listening_test_attempts" not in tables_read
    assert "class_assignment_items" not in tables_read


def test_partial_failures_order_and_vocab_dedup_match_legacy(monkeypatch):
    fake = _FakeSupabase()
    fake.tables["user_vocabulary"] = [{"id": "v1", "is_archived": False}]
    fake.tables["flashcard_reviews"] = [
        {"id": "r1", "vocabulary_id": "v1", "interval_days": 30, "lapse_count": 0, "review_count": 5}
    ]
    fake.failing["listening_test_attempts"] = RuntimeError("lis down")
    fake.failing["flashcard_reviews"] = RuntimeError("vocab mastered down")
    fake.failing["quiz_sessions"] = RuntimeError("quiz down")
    fake.failing["class_assignment_items"] = RuntimeError("cai down")
    monkeypatch.setattr(admin_overview, "supabase_admin", fake)
    monkeypatch.setattr(admin_overview.blackeye, "hidden_test_ids", lambda _sb: [])
    monkeypatch.setattr(admin_overview, "_has_committed_essay_cols_sync", lambda: True)

    body = json.loads(admin_overview._build_admin_overview().body)
    assert body["skills"]["vocab"]["due_review_today"] == 0
    # Vocab dedup happens BEFORE study_sources are appended, so BOTH study_sources remain.
    assert body["partial_failures"] == [
        "listening_recent",
        "listening_total",
        "vocab_learning",
        "study_sources",
        "study_sources",
    ]


def test_both_vocab_counts_failing_report_the_block_once(monkeypatch):
    fake = _FakeSupabase()
    fake.failing["user_vocabulary"] = RuntimeError("vocab down")
    fake.failing["flashcard_reviews"] = RuntimeError("vocab mastered down")
    monkeypatch.setattr(admin_overview, "supabase_admin", fake)
    monkeypatch.setattr(admin_overview.blackeye, "hidden_test_ids", lambda _sb: [])
    monkeypatch.setattr(admin_overview, "_has_committed_essay_cols_sync", lambda: True)

    body = json.loads(admin_overview._build_admin_overview().body)
    assert body["partial_failures"][:2] == ["vocab_total", "vocab_learning"]
    assert body["partial_failures"].count("vocab_learning") == 1


def test_over_1000_rows_parity_across_reading_and_access_codes(monkeypatch):
    fake = _FakeSupabase()
    fake.response_cap = 1000
    now = datetime.now(timezone.utc)
    fake.tables["reading_test_attempts"] = [
        {
            "id": f"r-{i:04d}",
            "user_id": f"ru-{i}",
            "anon_src": None,
            "test_id": "rt-1",
            "status": "submitted",
            "score": 20,
            "grading_details": [{"q_num": q + 1} for q in range(20)],
            "created_at": (now - timedelta(days=1) - timedelta(seconds=i)).isoformat(),
            "submitted_at": (now - timedelta(days=1) - timedelta(seconds=i)).isoformat(),
        }
        for i in range(1050)
    ]
    fake.tables["access_codes"] = [
        {"id": f"ac-{i:04d}", "code_type": "mass" if i < 700 else "direct", "is_active": True, "is_revoked": False}
        for i in range(1100)
    ]
    monkeypatch.setattr(admin_overview, "supabase_admin", fake)
    monkeypatch.setattr(admin_overview.blackeye, "hidden_test_ids", lambda _sb: [])
    monkeypatch.setattr(admin_overview, "_has_committed_essay_cols_sync", lambda: True)

    body = json.loads(admin_overview._build_admin_overview().body)
    assert body["partial_failures"] == []
    assert body["skills"]["reading"]["attempts_total"] == 1050
    assert body["skills"]["reading"]["attempts_7d"] == 1050
    assert body["students"]["active_7d"] == 1050
    assert body["access_codes"]["active"] == 1100
    assert body["access_codes"]["by_type"] == {"mass": 700, "direct": 400, "staff": 0}


def test_drains_all_submitted_futures_before_raising(monkeypatch):
    fake = _FakeSupabase()
    finished = threading.Event()
    orig_table = fake.table

    # access_codes is collected after memberships, so only the final wait drains it.
    def delayed_access_codes(name: str):
        q = orig_table(name)
        if name == "access_codes":
            orig_exec = q.execute

            def _exec():
                time.sleep(0.3)
                finished.set()
                return orig_exec()

            q.execute = _exec
        return q

    fake.table = delayed_access_codes
    monkeypatch.setattr(admin_overview, "supabase_admin", fake)
    monkeypatch.setattr(admin_overview.blackeye, "hidden_test_ids", lambda _sb: [])
    monkeypatch.setattr(admin_overview, "_has_committed_essay_cols_sync", lambda: True)

    def boom_memberships(*_a, **_kw):
        raise BaseException("forced fatal error")

    monkeypatch.setattr(admin_overview, "active_memberships_for_students", boom_memberships)

    with pytest.raises(BaseException, match="forced fatal error"):
        admin_overview._build_admin_overview()

    # The slow access_codes future must already be completely done when the exception exits.
    assert finished.is_set()
