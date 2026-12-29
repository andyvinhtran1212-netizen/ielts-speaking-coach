"""Tests for Mục 1202 (D-1564) — LEARNER-PROFILE-READS-1.

Covers:
  - `/admin/learners/{ref}/overview` reads ``class_work`` once and shares it
    with both ``alerts`` and ``assigned`` (0 duplicate class_work reads, depth <= 14)
  - `/admin/learners/{ref}` runs cohorts, bands, care_notes, and class_work leaf
    reads concurrently (total reads unchanged, depth <= 14)
  - Shared ``class_work`` failure puts BOTH ``alerts`` and ``assigned`` into
    ``sources_failed`` while other blocks stay populated
  - ``thresholds=None`` fails ONLY ``alerts``; ``assigned`` still renders
  - ``_activity`` enforces <= 4 concurrent in-flight reads per request, ignores
    missing optional tables individually, waits for all reads before raising the
    earliest real error in original order
  - Teacher scope (``cohort_ids``) propagates to worker threads in
    ``directory.summary`` / ``/instructor/learners/{ref}``
  - 12 concurrent requests with ``POOL_MAX_WORKERS = 4`` all finish without deadlock
  - Default ``class_work(..., parallel=False)`` stays strictly sequential
    (``staff_attention.build`` unchanged)
  - ``> 8 week`` streak learner returns exact continuity data (measured, no cap)
"""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import Executor, Future, ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Callable
from unittest.mock import AsyncMock

import pytest

from routers import admin_learner_profile as profile_router
from routers import admin_learners as learners_router
from services import admin_learner_directory as directory
from services import admin_learner_profile as profile
from services import (
    learner_attention,
    learner_care_notes,
    learner_read_pool,
    ops_thresholds,
    staff_scope,
    test_data_visibility,
)
from test_admin_learners import (
    C_A,
    C_B,
    DEFAULTS,
    NOW,
    S_LAN,
    S_OFFLINE,
    U_ADMIN,
    U_LAN,
    U_MINH,
    _DB,
    _ago,
)


class _MissingTableError(Exception):
    code = "42P01"


@dataclass(frozen=True)
class ReadEvent:
    table: str
    cols: str
    filters: tuple[tuple[str, str, Any], ...]
    start_ns: int
    end_ns: int
    thread_id: int


def _max_chain_depth(events: list[ReadEvent]) -> int:
    """Longest sequence r_1, r_2, ..., r_k with r_{i+1}.start_ns >= r_i.end_ns."""
    if not events:
        return 0
    ordered = sorted(events, key=lambda e: (e.end_ns, e.start_ns))
    dp = [1] * len(ordered)
    for i, ev in enumerate(ordered):
        best = 1
        for j in range(i):
            if ordered[j].end_ns <= ev.start_ns and dp[j] + 1 > best:
                best = dp[j] + 1
        dp[i] = best
    return max(dp)


def _max_concurrency(events: list[ReadEvent]) -> int:
    points: list[tuple[int, int]] = []
    for ev in events:
        points.append((ev.start_ns, 1))
        points.append((ev.end_ns, -1))
    # Close intervals before opening at the exact same timestamp.
    points.sort(key=lambda p: (p[0], p[1]))
    cur = peak = 0
    for _, delta in points:
        cur += delta
        if cur > peak:
            peak = cur
    return peak


class _RecordingQuery:
    def __init__(self, recorder: _RecordingDB, table: str, inner: Any):
        self._rec = recorder
        self._table = table
        self._inner = inner
        self._cols = ""
        self._filters: list[tuple[str, str, Any]] = []

    def select(self, cols: str = "*", *a: Any, **k: Any) -> _RecordingQuery:
        self._cols = str(cols)
        self._inner = self._inner.select(cols, *a, **k)
        return self

    def _wrap(self, op: str, *a: Any, **k: Any) -> _RecordingQuery:
        self._filters.append((op, str(a[0]) if a else "", repr(a[1:]) if len(a) > 1 else repr(k)))
        self._inner = getattr(self._inner, op)(*a, **k)
        return self

    def eq(self, *a: Any, **k: Any) -> _RecordingQuery:
        return self._wrap("eq", *a, **k)

    def in_(self, *a: Any, **k: Any) -> _RecordingQuery:
        return self._wrap("in_", *a, **k)

    def gte(self, *a: Any, **k: Any) -> _RecordingQuery:
        return self._wrap("gte", *a, **k)

    def lt(self, *a: Any, **k: Any) -> _RecordingQuery:
        return self._wrap("lt", *a, **k)

    def is_(self, *a: Any, **k: Any) -> _RecordingQuery:
        return self._wrap("is_", *a, **k)

    def or_(self, *a: Any, **k: Any) -> _RecordingQuery:
        return self._wrap("or_", *a, **k)

    def order(self, *a: Any, **k: Any) -> _RecordingQuery:
        self._inner = self._inner.order(*a, **k)
        return self

    def limit(self, *a: Any, **k: Any) -> _RecordingQuery:
        self._inner = self._inner.limit(*a, **k)
        return self

    def range(self, *a: Any, **k: Any) -> _RecordingQuery:
        self._inner = self._inner.range(*a, **k)
        return self

    @property
    def not_(self) -> _RecordingQuery:
        self._inner = self._inner.not_
        self._filters.append(("not", "", ""))
        return self

    def execute(self) -> Any:
        start_ns = time.monotonic_ns()
        if self._rec.delay_sec > 0:
            time.sleep(self._rec.delay_sec)
        err = self._rec.fail_tables.get(self._table)
        end_ns: int
        try:
            if err is not None:
                raise err
            return self._inner.execute()
        finally:
            end_ns = time.monotonic_ns()
            ev = ReadEvent(
                table=self._table,
                cols=self._cols,
                filters=tuple(self._filters),
                start_ns=start_ns,
                end_ns=end_ns,
                thread_id=threading.get_ident(),
            )
            with self._rec._lock:
                self._rec.events.append(ev)
                if self._rec.on_execute is not None:
                    self._rec.on_execute(self._table)


class _RecordingDB:
    def __init__(self, inner: _DB, *, delay_sec: float = 0.015):
        self._inner = inner
        self.delay_sec = delay_sec
        self.fail_tables: dict[str, Exception] = {}
        self.events: list[ReadEvent] = []
        self._lock = threading.Lock()
        self.on_execute: Callable[[str], None] | None = None

    def table(self, name: str) -> _RecordingQuery:
        return _RecordingQuery(self, name, self._inner.table(name))

    def rpc(self, *a: Any, **k: Any) -> Any:
        return self._inner.rpc(*a, **k)

    def reset_events(self) -> None:
        with self._lock:
            self.events.clear()


def _make_full_db(*, delay_sec: float = 0.015, long_streak: bool = False) -> _RecordingDB:
    base = _DB()
    # Add rich sample rows: submitted on time, unledgered speaking evidence,
    # unconfirmed course lesson item, released mock exam, writing assignment.
    base.rows["class_assignments"].extend([
        {
            "id": "a-spk-ev",
            "cohort_id": C_A,
            "title": "Speaking Evidence Task",
            "skill": "speaking",
            "due_at": _ago(days=2),
            "status": "published",
            "content_config": None,
        },
        {
            "id": "a-course-unc",
            "cohort_id": C_A,
            "title": "Course Lesson Unconfirmed",
            "skill": "course",
            "due_at": _ago(days=4),
            "status": "published",
            "content_config": None,
        },
        {
            "id": "a-cb",
            "cohort_id": C_B,
            "title": "Other Teacher Class Work",
            "skill": "reading",
            "due_at": _ago(days=3),
            "status": "published",
            "content_config": None,
        },
    ])
    base.rows["class_assignment_items"].extend([
        {
            "id": "i-spk-ev",
            "assignment_id": "a-spk-ev",
            "student_id": S_LAN,
            "state": "pending",
            "submitted_at": None,
        },
        {
            "id": "i-course-unc",
            "assignment_id": "a-course-unc",
            "student_id": S_LAN,
            "state": "pending",
            "submitted_at": None,
        },
        {
            "id": "i-cb",
            "assignment_id": "a-cb",
            "student_id": S_LAN,
            "state": "pending",
            "submitted_at": None,
        },
    ])
    base.rows["student_cohort_memberships"].append({
        "id": "m4",
        "student_id": S_LAN,
        "cohort_id": C_B,
        "is_active": True,
    })
    base.rows["sessions"].append({
        "id": "s-ev-1",
        "user_id": U_LAN,
        "class_assignment_item_id": "i-spk-ev",
        "status": "completed",
        "completed_at": _ago(days=3),
        "started_at": _ago(days=3),
        "overall_band": 7.0,
        "sitting_id": None,
        "full_test_attempt_id": None,
        "topic": "Technology",
    })
    base.rows.setdefault("quiz_sessions", []).append({
        "id": "qs-unc-1",
        "user_id": U_LAN,
        "class_assignment_item_id": "i-course-unc",
        "started_at": _ago(days=5),
        "ended_at": _ago(days=5),
        "ended_by": "completed",
        "duration_sec": 300,
        "accuracy": 0.8,
        "kind": "run",
        "bank_id": "b-1",
    })
    base.rows.setdefault("course_writing_submissions", [])
    base.rows.setdefault("writing_assignments", [])
    base.rows.setdefault("responses", [])
    base.rows.setdefault("mock_exam_sittings", []).append({
        "id": "sit-1",
        "user_id": U_LAN,
        "status": "released",
        "writing_submitted_at": None,
    })
    base.rows.setdefault("mock_exam_reviews", []).append({
        "id": "rev-1",
        "sitting_id": "sit-1",
        "status": "released",
        "released_at": _ago(days=10),
        "final_bands": {"listening": 7.0, "reading": 7.0, "writing": 6.5, "speaking": 6.5, "overall": 7.0},
    })
    if long_streak:
        # 70 consecutive days back (more than one 8-week grid!)
        for d in range(70):
            when = (NOW - timedelta(days=d)).isoformat()
            base.rows.setdefault("article_views", []).append({
                "id": f"av-{d}",
                "user_id": U_LAN,
                "last_viewed_at": when,
            })
    return _RecordingDB(base, delay_sec=delay_sec)


def _patch_all(monkeypatch, rec: _RecordingDB, *, thresholds=DEFAULTS):
    from services import listening_blackeye

    for module in (directory, learner_attention, staff_scope, profile, learner_care_notes):
        monkeypatch.setattr(module, "supabase_admin", rec)
    monkeypatch.setattr(listening_blackeye, "hidden_test_ids", lambda _db: frozenset())
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(thresholds) if thresholds is not None else None))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    monkeypatch.setattr(profile_router, "require_admin", AsyncMock(return_value={"id": U_ADMIN, "email": "admin@example.com"}))
    monkeypatch.setattr(learners_router, "require_admin", AsyncMock(return_value={"id": U_ADMIN, "email": "admin@example.com"}))


def _cw_duplicates(events: list[ReadEvent]) -> int:
    cw_tables = {
        "class_assignment_items",
        "writing_assignments",
        "class_assignments",
        "writing_prompts",
        "course_writing_submissions",
    }
    seen: set[tuple[str, str, tuple[tuple[str, str, Any], ...]]] = set()
    dupes = 0
    for ev in events:
        if ev.table not in cw_tables:
            continue
        key = (ev.table, ev.cols, ev.filters)
        if key in seen:
            dupes += 1
        else:
            seen.add(key)
    return dupes


def test_overview_reads_class_work_once_and_hits_depth_budget(monkeypatch):
    rec = _make_full_db(delay_sec=0.015)
    _patch_all(monkeypatch, rec)

    out = asyncio.run(profile_router.get_learner_overview(f"u-{U_LAN}", "Bearer admin"))
    events = list(rec.events)
    dupes = _cw_duplicates(events)
    depth = _max_chain_depth(events)

    assert dupes == 0, f"expected 0 duplicate class_work reads, got {dupes}"
    assert depth <= 14, f"expected overview depth <= 14, got {depth} (total={len(events)})"
    assert len(events) <= 44, f"expected overview reads <= 44, got {len(events)}"
    assert out["assigned"] is not None
    assert out["alerts"] is not None
    assert out["goal"] is not None
    assert out["continuity"] is not None
    assert out["scores"] is not None


def test_detail_summary_depth_and_teacher_scope(monkeypatch):
    rec = _make_full_db(delay_sec=0.015)
    _patch_all(monkeypatch, rec)

    # Admin full detail
    detail = asyncio.run(learners_router.get_learner(f"u-{U_LAN}", "Bearer admin"))
    depth = _max_chain_depth(rec.events)
    assert depth <= 14, f"expected detail depth <= 14, got {depth} (total={len(rec.events)})"
    assert detail["summary"]["recent_bands"]["writing"] is not None
    assert detail["summary"]["recent_bands"]["speaking"] is not None
    assert {c["id"] for c in detail["summary"]["cohorts"]} == {C_A, C_B}

    # Teacher restricted strictly to C_A (cohort_ids MUST propagate to worker threads)
    rec.reset_events()
    teacher_scope = staff_scope.StaffScope(role="instructor", user_id="teacher-1", cohort_ids=frozenset({C_A}))
    monkeypatch.setattr(learners_router, "resolve_staff_scope", AsyncMock(return_value=teacher_scope))
    t_detail = asyncio.run(learners_router.get_instructor_learner(f"u-{U_LAN}", "Bearer teacher"))
    assert {c["id"] for c in t_detail["summary"]["cohorts"]} == {C_A}
    assert t_detail["summary"]["recent_bands"] == {"writing": None, "speaking": None}
    assert t_detail["summary"]["latest_note"] is None


def test_shared_class_work_failure_fails_both_alerts_and_assigned_but_thresholds_fails_only_alerts(monkeypatch):
    rec = _make_full_db(delay_sec=0.005)
    _patch_all(monkeypatch, rec)
    rec.fail_tables["class_assignments"] = RuntimeError("assignments down")

    out = asyncio.run(profile_router.get_learner_overview(f"u-{U_LAN}", "Bearer admin"))
    assert "alerts" in out["sources_failed"]
    assert "assigned" in out["sources_failed"]
    assert out["alerts"] is None
    assert out["assigned"] is None
    assert out["goal"] is not None
    assert out["continuity"] is not None
    assert out["scores"] is not None

    # Thresholds missing while class_work succeeds -> ONLY alerts fails; assigned still renders!
    rec2 = _make_full_db(delay_sec=0.005)
    _patch_all(monkeypatch, rec2, thresholds=None)
    out2 = asyncio.run(profile_router.get_learner_overview(f"u-{U_LAN}", "Bearer admin"))
    assert out2["alerts"] is None
    assert "alerts" in out2["sources_failed"]
    assert "assigned" not in out2["sources_failed"]
    assert out2["assigned"] is not None


def test_activity_caps_concurrency_ignores_missing_table_and_raises_earliest_error(monkeypatch):
    rec = _make_full_db(delay_sec=0.015)
    _patch_all(monkeypatch, rec)
    person = directory.Person(user={"id": U_LAN}, student={"id": S_LAN})

    # Optional table missing is ignored cleanly; max concurrency <= 4
    rec.fail_tables["dictation_sessions"] = _MissingTableError("42P01: relation dictation_sessions does not exist")
    profile._activity(person, NOW - timedelta(days=56), None)
    assert _max_concurrency(rec.events) <= 4

    # Two real errors -> waits for ALL jobs and raises the EARLIEST in original order
    rec.reset_events()
    rec.fail_tables = {
        "reading_test_attempts": RuntimeError("ERR_EARLY_READING"),
        "flashcard_review_log": RuntimeError("ERR_LATER_FLASHCARD"),
    }
    with pytest.raises(RuntimeError, match="ERR_EARLY_READING"):
        profile._activity(person, NOW - timedelta(days=56), None)
    tables_called = {e.table for e in rec.events}
    # Even after early failure, later independent tables finished running.
    assert "flashcard_review_log" in tables_called
    assert "quiz_sessions" in tables_called


def test_twelve_concurrent_requests_on_four_worker_pool_never_deadlock(monkeypatch):
    rec = _make_full_db(delay_sec=0.01)
    _patch_all(monkeypatch, rec)
    monkeypatch.setattr(learner_read_pool, "POOL_MAX_WORKERS", 4)
    monkeypatch.setattr(learner_read_pool, "_pool", None)
    monkeypatch.setattr(learner_read_pool, "_pool_size", None)
    person = directory.Person(
        user={"id": U_LAN, "last_seen_at": _ago(days=1), "created_at": _ago(days=30)},
        student={"id": S_LAN, "full_name": "Lan"},
    )

    def _run_one(_i: int) -> bool:
        s, failed = directory.summary(person, dict(DEFAULTS), now=NOW)
        assert s["name"] == "Lan"
        assert "assignments" in failed  # unconfirmed course item
        profile._activity(person, NOW - timedelta(days=56), None)
        return True

    with ThreadPoolExecutor(max_workers=12) as outer:
        futures = [outer.submit(_run_one, i) for i in range(12)]
        assert all(f.result(timeout=20) for f in futures)


def test_class_work_default_remains_sequential_and_four_profile_shapes(monkeypatch):
    rec = _make_full_db(delay_sec=0.01)
    _patch_all(monkeypatch, rec)

    # staff_attention.build calls class_work with default parallel=False -> max concurrency 1
    learner_attention.class_work([S_LAN], NOW)
    assert _max_concurrency(rec.events) == 1

    # 4 profile shapes: full, account-only, profile-only, empty
    for ref in (f"u-{U_LAN}", f"u-{U_MINH}", f"s-{S_OFFLINE}"):
        out = asyncio.run(profile_router.get_learner_overview(ref, "Bearer admin"))
        assert set(out) == {"alerts", "goal", "continuity", "assigned", "scores", "side", "sources_failed"}
    empty_person = directory.Person(user=None, student=None)
    assert profile.assigned(empty_person, now=NOW, work={}) == {
        "on_time": 0, "late": 0, "missing": 0, "undecided": 0, "open": [], "overdue": [],
    }

    # Long streak (> 8 weeks) runs cleanly without fixed-sample cap
    long_rec = _make_full_db(delay_sec=0.0, long_streak=True)
    _patch_all(monkeypatch, long_rec)
    long_out = asyncio.run(profile_router.get_learner_overview(f"u-{U_LAN}", "Bearer admin"))
    assert long_out["continuity"]["streak_days"] >= 60


class _RunsAtOnce(Executor):
    def submit(self, fn, *args, **kwargs):
        done: Future = Future()
        done.set_running_or_notify_cancel()
        try:
            done.set_result(fn(*args, **kwargs))
        except Exception as exc:
            done.set_exception(exc)
        return done


class _NeverStarts(Executor):
    def submit(self, fn, *args, **kwargs):
        return Future()


class _ShutDown(Executor):
    def submit(self, fn, *args, **kwargs):
        raise RuntimeError("cannot schedule new futures after shutdown")


@pytest.mark.parametrize("table, block, band", [
    ("writing_essays", "writing", "writing"),
    ("sessions", "speaking", "speaking"),
    ("learner_care_notes", "care_notes", None),
    ("student_cohort_memberships", "cohorts", None),
])
@pytest.mark.parametrize("pool", [_RunsAtOnce, _NeverStarts, _ShutDown])
def test_summary_names_the_leaf_read_that_failed(monkeypatch, pool, table, block, band):
    """Band-drop off, so only the pooled leaf read itself can report the failure.
    Each pool pins one way the read is collected; a real pool picks one by timing."""
    rec = _make_full_db(delay_sec=0.0)
    _patch_all(monkeypatch, rec)
    monkeypatch.setattr(learner_read_pool, "get_pool", pool)
    person = directory.Person(user={"id": U_LAN}, student={"id": S_LAN, "full_name": "Lan"})
    thresholds = {**DEFAULTS, "band_drop_tenths": None}
    # Clean run first: the block is not reported when nothing fails.
    _summary, clean = directory.summary(person, thresholds, now=NOW)
    assert block not in clean
    rec.fail_tables[table] = RuntimeError("down")
    summary, failed = directory.summary(person, thresholds, now=NOW)
    assert block in failed
    if band:
        assert summary["recent_bands"][band] is None
    if block == "cohorts":
        assert summary["cohorts"] is None


def test_teacher_summary_never_reads_practice_bands_or_care_notes(monkeypatch):
    rec = _make_full_db(delay_sec=0.0)
    _patch_all(monkeypatch, rec)
    person = directory.Person(user={"id": U_LAN}, student={"id": S_LAN, "full_name": "Lan"})
    with ThreadPoolExecutor(max_workers=4) as pool:   # closing it waits for every read it was given
        monkeypatch.setattr(learner_read_pool, "get_pool", lambda: pool)
        directory.summary(person, dict(DEFAULTS), now=NOW, cohort_ids=frozenset({C_A}))
    assert {"writing_essays", "learner_care_notes"}.isdisjoint({e.table for e in rec.events})


@pytest.mark.parametrize("table, column", [("quiz_sessions", "ended_at"), ("course_writing_submissions", "created_at")])
def test_parallel_lesson_work_uses_either_source(monkeypatch, table, column):
    """Work in only one of the two sources leaves the lesson undecided, as in
    the sequential read; the other one being empty does not hide it."""
    rec = _make_full_db(delay_sec=0.0)
    rows = rec._inner.rows
    rows["quiz_sessions"], rows["course_writing_submissions"] = [], []
    rows[table] = [{"id": "w", "user_id": U_LAN, "class_assignment_item_id": "i-course-unc", column: _ago(days=6)}]
    _patch_all(monkeypatch, rec)
    parallel = learner_attention.class_work([S_LAN], NOW, parallel=True)
    assert parallel == learner_attention.class_work([S_LAN], NOW)
    assert next(r for r in parallel[S_LAN] if r["assignment_id"] == "a-course-unc")["unconfirmed"] is True


def test_pool_threads_use_their_own_client_not_the_shared_one(monkeypatch):
    import database

    rec = _make_full_db(delay_sec=0.0)
    _patch_all(monkeypatch, rec)
    handed_out: list[int] = []

    def own_client():
        handed_out.append(threading.get_ident())
        return rec

    monkeypatch.setattr(database, "thread_supabase_admin", own_client)
    monkeypatch.setattr(learner_read_pool, "_ORIG_THREAD_ADMIN", own_client)
    monkeypatch.setattr(learner_read_pool, "_ORIG_ADMIN", rec)
    profile._activity(directory.Person(user={"id": U_LAN}, student={"id": S_LAN}), NOW - timedelta(days=56), None)
    assert handed_out
