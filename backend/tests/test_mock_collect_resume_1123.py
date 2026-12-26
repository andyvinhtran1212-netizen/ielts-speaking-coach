"""Mục 1123 · D-1458 — Automatic resume of stalled mock-exam collection sweeps."""

from __future__ import annotations

import threading
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from services import mock_exam_service as svc


def _iso(dt: datetime) -> str:
    return dt.isoformat()


class _FakeTable:
    def __init__(self, db: "_FakeDB", name: str):
        self._db = db
        self._name = name
        self._op = "select"
        self._payload = None
        self._filters: list = []

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col, val):
        self._filters.append(("neq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, set(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def gte(self, col, val):
        self._filters.append(("gte", col, val))
        return self

    def lte(self, col, val):
        self._filters.append(("lte", col, val))
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, start, end):
        self._filters.append(("range", start, end))
        return self

    def limit(self, n):
        self._filters.append(("limit", n, None))
        return self

    @property
    def not_(self):
        return _NotProxy(self)

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "neq" and row.get(col) == val:
                return False
            if op == "in" and row.get(col) not in val:
                return False
            if op == "is":
                if val == "null" and row.get(col) is not None:
                    return False
                if val != "null" and row.get(col) != val:
                    return False
            if op == "not_is":
                if val == "null" and row.get(col) is None:
                    return False
            if op == "not_in" and row.get(col) in val:
                return False
            if op == "gte" and str(row.get(col) or "") < str(val):
                return False
            if op == "lte" and str(row.get(col) or "") > str(val):
                return False
        return True

    def execute(self):
        self._db.calls.append((self._op, self._name, list(self._filters)))
        if self._name in self._db.fail_once:
            err = self._db.fail_once.pop(self._name)
            raise err
        rows = self._db.tables.setdefault(self._name, [])
        matched = [r for r in rows if self._matches(r)]
        rng = next((f for f in self._filters if f[0] == "range"), None)
        lim = next((f for f in self._filters if f[0] == "limit"), None)
        if self._op == "select":
            out = matched[rng[1]:rng[2] + 1] if rng else matched
            if lim:
                out = out[:lim[1]]
            return SimpleNamespace(data=[dict(r) for r in out])
        if self._op == "update":
            updated = []
            for r in matched:
                r.update(self._payload)
                updated.append(dict(r))
            return SimpleNamespace(data=updated)
        raise AssertionError(f"unexpected op {self._op}")


class _NotProxy:
    def __init__(self, q: _FakeTable):
        self._q = q

    def is_(self, col, val):
        self._q._filters.append(("not_is", col, val))
        return self._q

    def in_(self, col, vals):
        self._q._filters.append(("not_in", col, set(vals)))
        return self._q


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], fail_once: dict[str, Exception] | None = None):
        self.tables = tables
        self.fail_once = dict(fail_once or {})
        self.calls: list[tuple] = []

    def table(self, name: str):
        return _FakeTable(self, name)


def _exam(
    exam_id: str,
    *,
    mode: str = "sequential",
    status: str = "published",
    active: str = "listening",
    collected: str | None = "listening",
    completed: str | None = None,
    updated_at: datetime,
) -> dict:
    return {
        "id": exam_id,
        "status": status,
        "exam_mode": mode,
        "active_section": active,
        "collected_section": collected,
        "collection_sweep_completed_section": completed,
        "updated_at": _iso(updated_at),
    }


@pytest.fixture(autouse=True)
def _clean_sweep_registry():
    with svc._active_collection_sweeps_lock:
        svc._active_collection_sweeps.clear()
    yield
    with svc._active_collection_sweeps_lock:
        svc._active_collection_sweeps.clear()


def test_collecting_for_seconds_handles_all_states():
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc)
    assert svc._collecting_for_seconds(
        _exam("e1", updated_at=now - timedelta(seconds=95)), now,
    ) == 95
    assert svc._collecting_for_seconds(
        _exam("e1", updated_at=now + timedelta(seconds=10)), now,
    ) == 0
    assert svc._collecting_for_seconds(
        _exam("e1", completed="listening", updated_at=now - timedelta(seconds=95)), now,
    ) is None
    assert svc._collecting_for_seconds(
        _exam("e1", collected=None, updated_at=now - timedelta(seconds=95)), now,
    ) is None
    assert svc._collecting_for_seconds(
        {"active_section": "listening", "collected_section": "listening", "updated_at": None}, now,
    ) is None


def test_collect_after_flush_grace_skips_duplicate_and_releases_on_error(monkeypatch):
    entered = threading.Event()
    release = threading.Event()
    runs: list[str] = []

    def _fake_wait(_e, _s):
        return None

    def _fake_collect(exam_id, _admin_id, section, **_k):
        runs.append(f"{exam_id}:{section}")
        entered.set()
        release.wait(timeout=5)
        raise RuntimeError("boom")

    monkeypatch.setattr(svc, "wait_for_collection_flush", _fake_wait)
    monkeypatch.setattr(svc, "collect_section", _fake_collect)

    errors: list[Exception] = []

    def _first():
        try:
            svc.collect_section_after_flush_grace("e1", "a1", "listening")
        except Exception as exc:
            errors.append(exc)

    t = threading.Thread(target=_first)
    t.start()
    assert entered.wait(timeout=5)

    dup = svc.collect_section_after_flush_grace("e1", "a2", "listening")
    assert dup["skipped"] is True and dup["collected"] == 0
    # Active sweep also prevents resume_stalled_collections from starting a second run.
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc)
    db = _FakeDB({"mock_exams": [_exam("e1", updated_at=now - timedelta(minutes=2))]})
    monkeypatch.setattr(svc, "_now", lambda: now)
    monkeypatch.setattr(svc, "supabase_admin", db)
    assert svc.resume_stalled_collections() == {"resumed": 0, "collected": 0, "errors": 0}

    release.set()
    t.join(timeout=5)
    assert len(errors) == 1 and str(errors[0]) == "boom"
    assert runs == ["e1:listening"]
    assert ("e1", "listening") not in svc._active_collection_sweeps


def test_resume_filters_scope_skips_wait_and_isolates_failures(monkeypatch):
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc)
    exams = [
        _exam("ok-1", updated_at=now - timedelta(minutes=3)),
        _exam("fail-1", updated_at=now - timedelta(minutes=4)),
        _exam("ok-2", updated_at=now - timedelta(minutes=5)),
        _exam("retake-1", mode="retake", updated_at=now - timedelta(minutes=3)),
        _exam("done-1", completed="listening", updated_at=now - timedelta(minutes=3)),
        _exam("moved-1", active="reading", collected="listening", updated_at=now - timedelta(minutes=3)),
        _exam("too-old", updated_at=now - timedelta(hours=25)),
        _exam("too-new", updated_at=now - timedelta(seconds=30)),
    ]
    db = _FakeDB({"mock_exams": exams})
    swept: list[str] = []
    waited: list[str] = []
    marked: list[str] = []

    def _fake_sweep(exam_id, section, *, log_level="error"):
        assert log_level == "warning"
        swept.append(f"{exam_id}:{section}")
        if exam_id == "fail-1":
            raise svc.MockExamError("transient read error")
        return 1

    monkeypatch.setattr(svc, "_now", lambda: now)
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "_run_collection_sweep", _fake_sweep)
    monkeypatch.setattr(svc, "wait_for_collection_flush", lambda e, s: waited.append(e))
    monkeypatch.setattr(svc, "mark_section_collected", lambda e, s: marked.append(e))

    res = svc.resume_stalled_collections()
    assert res == {"resumed": 2, "collected": 2, "errors": 1}
    assert swept == ["ok-1:listening", "fail-1:listening", "ok-2:listening"]
    assert waited == []
    assert marked == []


@pytest.mark.parametrize("section,link_col,table,stale_status", [
    ("listening", "listening_attempt_id", "listening_test_attempts", "in_progress"),
    ("reading", "reading_attempt_id", "reading_test_attempts", "abandoned"),
])
def test_sweep_regrades_stamped_ungraded_attempts_before_completing(
    monkeypatch, section, link_col, table, stale_status,
):
    stamp_col = svc._SUBMITTED_COL[section]
    exam = _exam(
        "e1", active=section, collected=section,
        updated_at=datetime(2026, 12, 26, 11, 50, 0, tzinfo=timezone.utc),
    )
    db = _FakeDB({
        "mock_exams": [exam],
        "mock_exam_sittings": [
            {"id": "s1", "mock_exam_id": "e1", "status": "lrw_in_progress", stamp_col: "t1", link_col: "a1"},
            {"id": "s2", "mock_exam_id": "e1", "status": "lrw_in_progress", stamp_col: "t2", link_col: "a2"},
            {"id": "s3", "mock_exam_id": "e1", "status": "lrw_in_progress", stamp_col: "t3", link_col: "a3"},
        ],
        table: [
            {"id": "a1", "status": "submitted"},
            {"id": "a2", "status": stale_status},
            {"id": "a3", "status": "submitted"},
        ],
    })
    graded: list[str] = []

    def _grade(aid: str):
        graded.append(aid)
        if db.tables.get("_fail_grade"):
            raise RuntimeError("grade db blip")
        for r in db.tables[table]:
            if r["id"] == aid:
                r["status"] = "submitted"

    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "_force_collect_section", lambda *_a, **_k: 0)
    monkeypatch.setattr(svc, "pending_in_section", lambda *_a, **_k: 0)
    monkeypatch.setattr(svc, "_grade_and_finalize_listening", _grade)
    monkeypatch.setattr(svc, "_grade_and_finalize_reading", _grade)

    # First pass fails grading a2 -> must NOT stamp collection_sweep_completed_section.
    db.tables["_fail_grade"] = [True]
    svc._run_collection_sweep("e1", section, log_level="warning")
    assert graded == ["a2"]
    assert exam["collection_sweep_completed_section"] is None

    # Next tick succeeds -> re-grades a2 and marks sweep completed.
    db.tables.pop("_fail_grade")
    svc._run_collection_sweep("e1", section, log_level="warning")
    assert graded == ["a2", "a2"]
    assert exam["collection_sweep_completed_section"] == section


def test_recollect_during_finishing_sweep_is_recovered_next_tick(monkeypatch):
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc)
    exam = _exam("e1", completed="listening", updated_at=now - timedelta(minutes=2))
    db = _FakeDB({"mock_exams": [exam]})
    monkeypatch.setattr(svc, "_now", lambda: now)
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "collect_preflight", lambda *_a, **_k: {"section": "listening", "pending": 0})
    monkeypatch.setattr(svc, "_force_collect_section", lambda *_a, **_k: 0)
    monkeypatch.setattr(svc, "pending_in_section", lambda *_a, **_k: 0)
    monkeypatch.setattr(svc, "_grade_collected_ungraded_attempts", lambda *_a, **_k: 0)

    # Simulate first sweep still holding lock when admin clicks "Thu lại".
    assert svc._claim_collection_sweep("e1", "listening")
    try:
        out = svc.collect_section("e1", "admin-1", "listening")
        assert out["skipped"] is True
        # Suppose mark_section_collected cleared completion token right before skip:
        exam["collection_sweep_completed_section"] = None
    finally:
        svc._release_collection_sweep("e1", "listening")

    res = svc.resume_stalled_collections()
    assert res == {"resumed": 1, "collected": 0, "errors": 0}
    assert exam["collection_sweep_completed_section"] == "listening"


def test_db_blip_then_resume_finishes_sweep_and_reaper_runs_with_no_retakes(monkeypatch):
    now = datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc)
    exam = _exam("e1", updated_at=now - timedelta(minutes=2))
    db = _FakeDB({"mock_exams": [exam]})
    monkeypatch.setattr(svc, "_now", lambda: now)
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "reconcile_stalled_sittings", lambda *_a, **_k: {"repaired": 0})
    monkeypatch.setattr(svc, "retire_abandoned_sittings", lambda *_a, **_k: None)
    monkeypatch.setattr(svc, "pending_in_section", lambda *_a, **_k: 0)
    monkeypatch.setattr(svc, "_grade_collected_ungraded_attempts", lambda *_a, **_k: 0)

    called = {"n": 0}

    def _flaky_force(_e, _s, *, strict=False):
        assert strict is True
        called["n"] += 1
        if called["n"] == 1:
            raise svc.MockExamError("blip")
        return 0

    monkeypatch.setattr(svc, "_force_collect_section", _flaky_force)

    # First call fails in strict lookup -> exam remains incomplete.
    assert svc.resume_stalled_collections() == {"resumed": 0, "collected": 0, "errors": 1}
    assert exam["collection_sweep_completed_section"] is None

    # Second tick succeeds and finishes inside reap_expired_retake_sittings even with 0 retake exams.
    called_resume = []
    real_resume = svc.resume_stalled_collections

    def _track_resume():
        out = real_resume()
        called_resume.append(out)
        return out

    monkeypatch.setattr(svc, "resume_stalled_collections", _track_resume)
    # Remove sequential exam from retake query match via mode filter (already handled by FakeDB).
    svc.reap_expired_retake_sittings()
    assert called_resume == [{"resumed": 1, "collected": 0, "errors": 0}]
    assert exam["collection_sweep_completed_section"] == "listening"
