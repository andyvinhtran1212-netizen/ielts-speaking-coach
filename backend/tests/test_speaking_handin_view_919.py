"""Mục 919 · D-1191 — SPEAKING-HANDIN-LEARNER-VIEW-1 tests.

Covers all requirements from 919.md "Xong khi":
- Case 15 (completed on-time Speaking session with unrecorded ledger row):
  * Learner read_only & non-read_only `_visible_assignments` project "đã nộp" with 0 ledger writes.
  * `/api/student/assigned`, `/api/student/today`, `/api/student/skill-hub` agree & perform 0 writes (FR-103).
  * `speaking_performance` calls `reconcile_ledger_from_sessions` via `asyncio.to_thread` and reports `stale`.
- Earliest completed session wins when multiple completed sessions exist.
- Past-deadline completed session is ignored (still overdue).
- Unfinished (`in_progress`) session is ignored.
- Another learner's session is never mixed in.
- Blank score (`overall_band=None`) still projects as submitted.
- No-deadline task with missing/unreadable `completed_at`: `speaking_session_handins`
  returns `when: None`; learner read side skips it (never calls `now()`).
- Sessions read error sets `stale=True`, keeps list non-empty, and still projects
  Reading/Listening/course items.
- No pending Speaking items issues 0 queries to `sessions`.
- `speaking_performance` returns `stale` on both early exits and on reconcile error.
"""
from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from routers import admin_class_assignments as aca
from routers import class_student as cs
from services import class_assignment_service as cas
from services import student_assigned, student_skill_hub, student_today

NOW = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
DUE_PAST = (NOW - timedelta(days=1)).isoformat()
DUE_FUTURE = (NOW + timedelta(days=1)).isoformat()
BEFORE_DUE = (NOW - timedelta(days=1, hours=2)).isoformat()
EARLIER_BEFORE_DUE = (NOW - timedelta(days=1, hours=5)).isoformat()
AFTER_DUE = (NOW - timedelta(hours=12)).isoformat()


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: set[str] | None = None):
        self.tables = deepcopy(tables)
        self.fail_tables = set(fail_tables or ())
        self.reads: list[str] = []
        self.writes: list[tuple[str, str]] = []

    def table(self, name: str):
        return _Query(self, name)


class _Query:
    def __init__(self, db: _FakeDB, name: str):
        self.db = db
        self.name = name
        self.op = "select"
        self.payload = None
        self.filters = []
        self._limit = None
        self._range = None
        self._order: list[tuple[str, bool]] = []

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = deepcopy(payload)
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = deepcopy(payload)
        return self

    def upsert(self, payload, **_k):
        self.op = "upsert"
        self.payload = deepcopy(payload)
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col, val):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self.filters.append(("in", col, set(vals)))
        return self

    def is_(self, col, val):
        self.filters.append(("is", col, val))
        return self

    def order(self, col, *, desc: bool = False):
        self._order.append((col, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, a, b):
        self._range = (a, b)
        return self

    @property
    def not_(self):
        return _NotProxy(self)

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self.filters:
            rv = row.get(col)
            if kind == "eq" and rv != val:
                return False
            if kind == "in" and rv not in val:
                return False
            if kind == "is":
                if val in (None, "null") and rv is not None:
                    return False
                if val not in (None, "null") and rv != val:
                    return False
            if kind == "not_is":
                if val in (None, "null") and rv is None:
                    return False
            if kind == "not_in" and rv in val:
                return False
        return True

    def execute(self):
        if self.name in self.db.fail_tables:
            raise RuntimeError(f"boom on {self.name}")
        if self.op == "select":
            self.db.reads.append(self.name)
            rows = [deepcopy(r) for r in self.db.tables.get(self.name, []) if self._matches(r)]
            for col, desc in reversed(self._order):
                rows.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
            if self._range is not None:
                a, b = self._range
                rows = rows[a:b + 1]
            if self._limit is not None:
                rows = rows[:self._limit]
            return SimpleNamespace(data=rows, count=len(rows))
        self.db.writes.append((self.name, self.op))
        rows = self.db.tables.setdefault(self.name, [])
        if self.op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(deepcopy(self.payload))
                    updated.append(deepcopy(r))
            return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class _NotProxy:
    def __init__(self, q: _Query):
        self.q = q

    def is_(self, col, val):
        self.q.filters.append(("not_is", col, val))
        return self.q

    def in_(self, col, vals):
        self.q.filters.append(("not_in", col, set(vals)))
        return self.q


def _base_tables(*, sessions=None, items=None, assignments=None):
    return {
        "cohorts": [{"id": "coh-1", "name": "C1", "is_active": True, "archived_at": None}],
        "students": [{"id": "st-1", "user_id": "u-1", "cohort_id": "coh-1", "full_name": "HV 1", "student_code": "S1"}],
        "class_assignments": assignments if assignments is not None else [
            {
                "id": "asg-spk", "cohort_id": "coh-1", "skill": "speaking",
                "kind": "daily", "status": "published", "title": "Spk 1",
                "due_at": DUE_PAST, "publish_at": None, "content_id": "t-1", "content_config": {},
            },
        ],
        "class_assignment_items": items if items is not None else [
            {
                "id": "item-1", "assignment_id": "asg-spk", "student_id": "st-1",
                "state": "assigned", "submitted_at": None, "score": None,
                "artifact_kind": None, "artifact_id": None,
            },
        ],
        "sessions": sessions if sessions is not None else [
            {
                "id": "sess-1", "user_id": "u-1", "class_assignment_item_id": "item-1",
                "status": "completed", "overall_band": 6.5, "completed_at": BEFORE_DUE,
            },
        ],
        "writing_assignments": [],
        "reading_test_attempts": [],
        "listening_test_attempts": [],
        "student_response_flags": [],
    }


def _call_visible(db: _FakeDB, *, read_only: bool):
    student = {"id": "st-1", "user_id": "u-1", "cohort_id": "coh-1"}
    with patch.object(cs, "supabase_admin", db), \
         patch.object(cas, "cohort_archived_by", return_value=False), \
         patch.object(cs, "_visible_writing_gives", return_value=([], False)), \
         patch.object(cs, "test_attempt_handins", return_value={}), \
         patch.object(cs, "course_item_handins", return_value=({}, False)), \
         patch.object(cs, "reconcile_test_attempts", return_value=0), \
         patch.object(cs, "reconcile_course_items", return_value=0):
        return cs._visible_assignments(student, NOW, ["coh-1"], read_only=read_only)


# ── Unit tests for speaking_session_handins ──────────────────────────────────


def test_speaking_session_handins_earliest_completed_wins():
    db = _FakeDB(_base_tables(sessions=[
        {"id": "sess-aaa", "class_assignment_item_id": "item-1", "status": "completed", "overall_band": 5.5, "completed_at": BEFORE_DUE},
        {"id": "sess-zzz", "class_assignment_item_id": "item-1", "status": "completed", "overall_band": 7.0, "completed_at": EARLIER_BEFORE_DUE},
    ]))
    asg = db.tables["class_assignments"]
    items = db.tables["class_assignment_items"]
    got = cas.speaking_session_handins(db, asg, items)
    assert got["item-1"]["session_id"] == "sess-zzz"
    assert got["item-1"]["score"] == 7.0
    assert not db.writes


def test_speaking_session_handins_skips_after_due_unfinished_and_other_item():
    db = _FakeDB(_base_tables(sessions=[
        {"id": "sess-late", "class_assignment_item_id": "item-1", "status": "completed", "overall_band": 6.5, "completed_at": AFTER_DUE},
        {"id": "sess-ip", "class_assignment_item_id": "item-1", "status": "in_progress", "overall_band": 7.0, "completed_at": EARLIER_BEFORE_DUE},
        {"id": "sess-other", "class_assignment_item_id": "item-other", "status": "completed", "overall_band": 8.0, "completed_at": EARLIER_BEFORE_DUE},
    ]))
    got = cas.speaking_session_handins(db, db.tables["class_assignments"], db.tables["class_assignment_items"])
    assert got == {}


def test_speaking_session_handins_missing_completed_at_no_due_returns_when_none():
    db = _FakeDB(_base_tables(
        assignments=[{
            "id": "asg-nodue", "cohort_id": "coh-1", "skill": "speaking",
            "status": "published", "due_at": None, "content_id": "t-1",
        }],
        items=[{"id": "item-1", "assignment_id": "asg-nodue", "student_id": "st-1", "state": "assigned", "submitted_at": None}],
        sessions=[{"id": "sess-1", "class_assignment_item_id": "item-1", "status": "completed", "overall_band": 6.0, "completed_at": None}],
    ))
    got = cas.speaking_session_handins(db, db.tables["class_assignments"], db.tables["class_assignment_items"])
    assert got["item-1"]["when"] is None
    # Learner read path MUST skip when `when is None` even with no due date.
    out, stale = _call_visible(db, read_only=True)
    assert out[0]["submitted_at"] is None
    assert stale is False
    assert not db.writes


# ── Case 15 across both branches + zero ledger writes (FR-103) ───────────────


@pytest.mark.parametrize("read_only", [True, False])
def test_case_15_speaking_projected_without_writing_ledger(read_only):
    db = _FakeDB(_base_tables())
    out, stale = _call_visible(db, read_only=read_only)
    assert stale is False
    assert len(out) == 1
    row = out[0]
    assert row["submitted_at"] == BEFORE_DUE
    assert row["is_late"] is False
    assert row["is_missing"] is False
    assert row["state"] == "graded"
    assert row["score"] == 6.5
    # FR-103: NEVER write to class_assignment_items on the learner side.
    assert db.writes == []


def test_blank_score_still_projects_as_submitted():
    db = _FakeDB(_base_tables(sessions=[
        {"id": "sess-noscore", "class_assignment_item_id": "item-1", "status": "completed", "overall_band": None, "completed_at": BEFORE_DUE},
    ]))
    out, stale = _call_visible(db, read_only=True)
    assert stale is False
    assert out[0]["submitted_at"] == BEFORE_DUE
    assert out[0]["state"] == "submitted"
    assert out[0]["score"] is None
    assert out[0]["is_missing"] is False


def test_zero_sessions_queries_when_no_pending_speaking_items():
    db = _FakeDB(_base_tables(
        items=[{
            "id": "item-1", "assignment_id": "asg-spk", "student_id": "st-1",
            "state": "graded", "submitted_at": BEFORE_DUE, "score": 6.5,
            "artifact_kind": "session", "artifact_id": "sess-1",
        }],
    ))
    out, stale = _call_visible(db, read_only=True)
    assert stale is False
    assert len(out) == 1
    assert "sessions" not in db.reads


def test_sessions_read_error_marks_stale_and_preserves_other_skills():
    db = _FakeDB(
        _base_tables(
            assignments=[
                {"id": "asg-spk", "cohort_id": "coh-1", "skill": "speaking", "status": "published", "due_at": DUE_PAST, "title": "Spk"},
                {"id": "asg-rdg", "cohort_id": "coh-1", "skill": "reading", "status": "published", "due_at": DUE_PAST, "title": "Rdg"},
            ],
            items=[
                {"id": "item-spk", "assignment_id": "asg-spk", "student_id": "st-1", "state": "assigned", "submitted_at": None},
                {"id": "item-rdg", "assignment_id": "asg-rdg", "student_id": "st-1", "state": "assigned", "submitted_at": None},
            ],
        ),
        fail_tables={"sessions"},
    )
    reading_hit = {
        "item-rdg": {
            "artifact_kind": "reading_attempt",
            "when": BEFORE_DUE,
            "attempt": {"id": "att-r1", "band_estimate": 7.0},
        },
    }
    student = {"id": "st-1", "user_id": "u-1", "cohort_id": "coh-1"}
    with patch.object(cs, "supabase_admin", db), \
         patch.object(cas, "cohort_archived_by", return_value=False), \
         patch.object(cs, "_visible_writing_gives", return_value=([], False)), \
         patch.object(cs, "test_attempt_handins", return_value=reading_hit), \
         patch.object(cs, "course_item_handins", return_value=({}, False)):
        out, stale = cs._visible_assignments(student, NOW, ["coh-1"], read_only=True)
    assert stale is True
    assert len(out) == 2
    by_asg = {r["assignment"]["id"]: r for r in out}
    assert by_asg["asg-rdg"]["submitted_at"] == BEFORE_DUE
    assert by_asg["asg-spk"]["submitted_at"] is None


def test_student_assigned_today_skill_hub_agree_for_case_15():
    db = _FakeDB(_base_tables())
    out, stale = _call_visible(db, read_only=True)
    assert stale is False
    # /student/assigned -> group "returned" (non-writing graded = "đã nộp")
    assert student_assigned.group_for(out[0], accepting=False) == "returned"
    # /student/today -> 0 open items owed
    today_res = student_today.build_assigned(out, NOW)
    assert today_res["assigned_total_open"] == 0
    # /student/skill-hub -> 0 assigned speaking suggestions
    assert student_skill_hub._assigned_suggestions(out, "speaking", now=NOW) == []
    assert db.writes == []


# ── Admin speaking_performance reconciles via asyncio.to_thread + stale ──────


def test_speaking_performance_reconciles_and_reports_stale():
    db = _FakeDB(_base_tables())
    async def _adm(_authz): return {"id": "admin-1"}

    with patch.object(aca, "require_admin", _adm), \
         patch.object(aca, "_require_cohort", return_value=None), \
         patch.object(aca, "supabase_admin", db), \
         patch.object(cas, "cohort_archived_by", return_value=False):
        res = _run(aca.speaking_performance("coh-1", authorization="Bearer x"))
    assert res["stale"] is False
    assert res["items"][0]["submitted"] == 1
    assert res["items"][0]["missing"] == 0


def test_speaking_performance_early_exits_and_reconcile_error_include_stale():
    async def _adm(_authz): return {"id": "admin-1"}

    # Early exit 1: no assignments
    db_empty = _FakeDB(_base_tables(assignments=[], items=[]))
    with patch.object(aca, "require_admin", _adm), \
         patch.object(aca, "_require_cohort", return_value=None), \
         patch.object(aca, "supabase_admin", db_empty):
        res = _run(aca.speaking_performance("coh-1", authorization="Bearer x"))
    assert res == {"items": [], "assignment_count": 0, "stale": False}

    # Early exit 2: assignments exist, no items
    db_no_items = _FakeDB(_base_tables(items=[]))
    with patch.object(aca, "require_admin", _adm), \
         patch.object(aca, "_require_cohort", return_value=None), \
         patch.object(aca, "supabase_admin", db_no_items):
        res = _run(aca.speaking_performance("coh-1", authorization="Bearer x"))
    assert res == {"items": [], "assignment_count": 1, "stale": False}

    # Reconcile error -> stale=True, still responds 200 with raw rows
    db_err = _FakeDB(_base_tables())
    with patch.object(aca, "require_admin", _adm), \
         patch.object(aca, "_require_cohort", return_value=None), \
         patch.object(aca, "supabase_admin", db_err), \
         patch.object(aca, "reconcile_ledger_from_sessions", side_effect=RuntimeError("db blip")):
        res = _run(aca.speaking_performance("coh-1", authorization="Bearer x"))
    assert res["stale"] is True
    assert res["items"][0]["missing"] == 1
