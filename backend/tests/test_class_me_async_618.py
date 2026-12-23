"""Tests for mục 618 (D-733): off-loop /me and /my-assignments + student-only reconcile."""

from __future__ import annotations

import asyncio
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import class_student as cs


def _auth(monkeypatch, uid="u-a"):
    monkeypatch.setattr(cs, "get_supabase_user", AsyncMock(return_value={"id": uid, "email": "a@test.local"}))


class _EmptyTable:
    def select(self, *_a, **_k): return self
    def eq(self, *_a, **_k): return self
    def in_(self, *_a, **_k): return self
    def is_(self, *_a, **_k): return self
    def order(self, *_a, **_k): return self
    def range(self, *_a, **_k): return self
    def limit(self, *_a, **_k): return self

    @property
    def not_(self): return self

    def execute(self):
        return SimpleNamespace(data=[])


class _EmptyDB:
    def table(self, _name):
        return _EmptyTable()


@pytest.mark.asyncio
@pytest.mark.parametrize("route_name", ["my_assignments", "my_class"])
async def test_slow_student_cohort_and_visible_reads_do_not_block_event_loop(monkeypatch, route_name):
    """Sleeping 0.12s in each of student, cohort, and _visible_assignments (~0.36s total)
    must keep the asyncio event loop ticking freely."""
    _auth(monkeypatch)
    monkeypatch.setattr(cs, "supabase_admin", _EmptyDB())

    def slow_student(*_a, **_k):
        time.sleep(0.12)
        return {"id": "s-a", "cohort_id": "c-1", "full_name": "An", "student_code": "A1"}

    def slow_cohorts(*_a, **_k):
        time.sleep(0.12)
        return ["c-1"]

    def slow_visible(*_a, **_k):
        time.sleep(0.12)
        return ([], False)

    monkeypatch.setattr(cs, "_student_for_user", slow_student)
    monkeypatch.setattr(cs, "active_cohort_ids_for_student", slow_cohorts)
    monkeypatch.setattr(cs, "_visible_assignments", slow_visible)
    monkeypatch.setattr(cs, "_class_meta_for", lambda _ids: ({}, True))
    monkeypatch.setattr(cs, "_paged_items_of", lambda *_a, **_k: [])

    ticks = 0
    max_gap = 0.0
    done = False

    async def ticker():
        nonlocal ticks, max_gap
        last = time.perf_counter()
        while not done:
            await asyncio.sleep(0.01)
            now = time.perf_counter()
            max_gap = max(max_gap, now - last)
            last = now
            ticks += 1

    tick_task = asyncio.create_task(ticker())
    try:
        call = cs.my_assignments(authorization="Bearer t") if route_name == "my_assignments" else cs.my_class(summary=False, authorization="Bearer t")
        out = await call
    finally:
        done = True
        await tick_task

    assert out["has_class"] is True
    assert ticks >= 10, f"expected event loop to keep ticking, got {ticks} ticks"
    assert max_gap < 0.10, f"event loop blocked for {max_gap:.3f}s"


class _LedgerTable:
    def __init__(self, db: "_LedgerDB", name: str):
        self._db = db
        self._name = name
        self._filters: list[tuple] = []

    def select(self, *_a, **_k): return self
    def order(self, *_a, **_k): return self
    def range(self, *_a, **_k): return self
    def limit(self, *_a, **_k): return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in_", col, set(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is_", col, val))
        return self

    @property
    def not_(self):
        return self

    def execute(self):
        rows = [dict(r) for r in self._db.tables.get(self._name, [])]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "in_":
                rows = [r for r in rows if r.get(col) in val]
            elif kind == "is_" and val == "null":
                rows = [r for r in rows if r.get(col) is None]
        return SimpleNamespace(data=rows)


class _LedgerDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables

    def table(self, name: str):
        return _LedgerTable(self, name)


@pytest.mark.asyncio
@pytest.mark.parametrize("route_name", ["my_assignments", "my_class"])
async def test_only_opening_student_ledger_is_reconciled(monkeypatch, route_name):
    """Two classmates A and B both have unsubmitted ledger items; opening /me or
    /my-assignments as A must pass student_id='s-a' to both reconcilers and write
    only A's ledger row."""
    _auth(monkeypatch, uid="u-a")
    now = datetime.now(timezone.utc)
    future = (now + timedelta(days=2)).isoformat()
    assignment_test = {
        "id": "a-test",
        "cohort_id": "c-1",
        "skill": "reading",
        "status": "published",
        "publish_at": None,
        "due_at": future,
    }
    assignment_course = {
        "id": "a-course",
        "cohort_id": "c-1",
        "skill": "course",
        "status": "published",
        "publish_at": None,
        "due_at": future,
    }
    db = _LedgerDB({
        "cohorts": [{"id": "c-1", "name": "IELTS A", "description": None, "course_id": None}],
        "courses": [],
        "class_lessons": [],
        "class_assignments": [assignment_test, assignment_course],
        "class_assignment_items": [
            {"id": "i-a-test", "assignment_id": "a-test", "student_id": "s-a", "state": "assigned", "submitted_at": None},
            {"id": "i-b-test", "assignment_id": "a-test", "student_id": "s-b", "state": "assigned", "submitted_at": None},
            {"id": "i-a-course", "assignment_id": "a-course", "student_id": "s-a", "state": "assigned", "submitted_at": None},
            {"id": "i-b-course", "assignment_id": "a-course", "student_id": "s-b", "state": "assigned", "submitted_at": None},
        ],
    })
    reconciled_writes: list[tuple[str, str]] = []
    reconcile_scopes: list[tuple[str, str | None]] = []

    def fake_reconcile_tests(_sb, _assignments, student_id=None):
        reconcile_scopes.append(("test-attempts", student_id))
        for item in db.tables["class_assignment_items"]:
            if item["assignment_id"] == "a-test" and (student_id is None or item["student_id"] == student_id):
                item["submitted_at"] = now.isoformat()
                reconciled_writes.append(("test-attempts", item["student_id"]))

    def fake_reconcile_course(_sb, _assignment_ids, student_id=None):
        reconcile_scopes.append(("course", student_id))
        for item in db.tables["class_assignment_items"]:
            if item["assignment_id"] == "a-course" and (student_id is None or item["student_id"] == student_id):
                item["submitted_at"] = now.isoformat()
                reconciled_writes.append(("course", item["student_id"]))

    monkeypatch.setattr(cs, "supabase_admin", db)
    monkeypatch.setattr(cs, "_student_for_user", lambda *_a: {"id": "s-a", "cohort_id": "c-1", "full_name": "An", "student_code": "A1"})
    monkeypatch.setattr(cs, "active_cohort_ids_for_student", lambda *_a, **_k: ["c-1"])
    monkeypatch.setattr(cs, "_visible_writing_gives", lambda *_a, **_k: ([], False))
    monkeypatch.setattr(cs, "_class_meta_for", lambda _ids: ({}, True))
    monkeypatch.setattr(cs, "reconcile_test_attempts", fake_reconcile_tests)
    monkeypatch.setattr(cs, "reconcile_course_items", fake_reconcile_course)

    if route_name == "my_assignments":
        out = await cs.my_assignments(authorization="Bearer t")
    else:
        out = await cs.my_class(summary=False, authorization="Bearer t")

    assert out["has_class"] is True
    assert reconcile_scopes == [("test-attempts", "s-a"), ("course", "s-a")]
    assert sorted(reconciled_writes) == [("course", "s-a"), ("test-attempts", "s-a")]
    b_rows = [r for r in db.tables["class_assignment_items"] if r["student_id"] == "s-b"]
    assert all(r["submitted_at"] is None for r in b_rows)


@pytest.mark.asyncio
async def test_preserves_503_student_error_and_500_my_assignments_error(monkeypatch):
    _auth(monkeypatch)
    monkeypatch.setattr(cs, "supabase_admin", _EmptyDB())

    def fail_student(*_a, **_k):
        raise HTTPException(503, "Database unavailable")

    monkeypatch.setattr(cs, "_student_for_user", fail_student)
    with pytest.raises(HTTPException) as exc1:
        await cs.my_assignments(authorization="Bearer t")
    assert exc1.value.status_code == 503
    with pytest.raises(HTTPException) as exc2:
        await cs.my_class(authorization="Bearer t")
    assert exc2.value.status_code == 503

    monkeypatch.setattr(cs, "_student_for_user", lambda *_a: {"id": "s-a", "cohort_id": "c-1"})
    monkeypatch.setattr(cs, "active_cohort_ids_for_student", lambda *_a, **_k: ["c-1"])

    def fail_visible(*_a, **_k):
        raise RuntimeError("boom")

    monkeypatch.setattr(cs, "_visible_assignments", fail_visible)
    with pytest.raises(HTTPException) as exc3:
        await cs.my_assignments(authorization="Bearer t")
    assert exc3.value.status_code == 500
    assert exc3.value.detail == "Lỗi khi tải bài tập. Vui lòng thử lại."


@pytest.mark.asyncio
async def test_my_class_fallback_on_archived_filter_failure(monkeypatch):
    _auth(monkeypatch)
    monkeypatch.setattr(cs, "supabase_admin", _EmptyDB())
    monkeypatch.setattr(cs, "_student_for_user", lambda *_a: {"id": "s-a", "cohort_id": "c-1"})
    monkeypatch.setattr(cs, "_class_meta_for", lambda _ids: ({}, True))
    monkeypatch.setattr(cs, "_visible_assignments", lambda *_a, **_k: ([], False))

    calls: list[bool] = []

    def flaky_cohorts(_sb, _student, include_archived=False):
        calls.append(include_archived)
        if not include_archived:
            raise RuntimeError("archive filter down")
        return ["c-1"]

    monkeypatch.setattr(cs, "active_cohort_ids_for_student", flaky_cohorts)
    out = await cs.my_class(summary=True, authorization="Bearer t")
    assert calls == [False, True]
    assert out["has_class"] is True
    assert "class" in out["degraded"]
    assert "lessons" not in out
