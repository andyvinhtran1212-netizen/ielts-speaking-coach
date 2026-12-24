"""Mục 911 (D-1183) — CLASS-DUE-EXTEND-BACKFILL-1 backend tests.

Verifies missing-student counting after due-date change, due clearing, and
assignment reopen (without auto-backfilling):
  - Only counts when published, recipient_scope='class', cohort not archived,
    and due_at is None or strictly in the future.
  - Uses active memberships, as the backfill RPC does (unactivated learners
    included), paged past 1,000.
  - Counting errors never turn a committed write into 500.
  - Closing/archiving an assignment never calls the counter.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from routers import admin_class_assignments as aca
from services.class_assignment_service import count_missing_assignment_students

NOW = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
FUTURE = (NOW + timedelta(days=2)).isoformat()
PAST = (NOW - timedelta(days=1)).isoformat()


class _FakeTable:
    def __init__(self, db, name):
        self._db = db
        self._name = name
        self._filters = []
        self._in = []
        self._limit = None
        self._range = None
        self._patch = None

    def select(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self._filters.append((col, val))
        return self

    def in_(self, col, vals):
        self._in.append((col, set(vals)))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def update(self, patch):
        self._patch = dict(patch)
        return self

    def execute(self):
        if self._patch is None and self._name in self._db.fail_reads:
            raise RuntimeError(f"read failed on {self._name}")
        rows = self._db.tables.get(self._name, [])
        hit = [r for r in rows if all(r.get(c) == v for c, v in self._filters)
               and all(r.get(c) in vals for c, vals in self._in)]
        if self._patch is not None:
            for r in hit:
                r.update(self._patch)
            return SimpleNamespace(data=hit)
        if self._range is not None:
            s, e = self._range
            hit = hit[s:e + 1]
        if self._limit is not None:
            hit = hit[:self._limit]
        return SimpleNamespace(data=hit)


class _FakeDB:
    def __init__(self, tables, *, fail_reads=()):
        self.tables = tables
        self.fail_reads = set(fail_reads)

    def table(self, name):
        return _FakeTable(self, name)


def _members(rows):
    return [{"id": f"m-{r['id']}", "student_id": r["id"], "cohort_id": r["cohort_id"], "is_active": True} for r in rows]


def _base_tables(**over):
    tables = {
        "cohorts": [{"id": "c1", "is_active": True, "archived_at": None}],
        "students": [
            {"id": "s1", "cohort_id": "c1", "user_id": "u1"},
            {"id": "s2", "cohort_id": "c1", "user_id": None},  # unactivated still counted!
            {"id": "s3", "cohort_id": "c1", "user_id": "u3"},
            {"id": "s-other", "cohort_id": "c2", "user_id": "u4"},
        ],
        "class_assignment_items": [
            {"id": "i1", "assignment_id": "a1", "student_id": "s1"},
        ],
        "class_assignments": [
            {
                "id": "a1",
                "cohort_id": "c1",
                "title": "HW 1",
                "status": "published",
                "recipient_scope": "class",
                "due_at": FUTURE,
            },
        ],
    }
    tables.update(over)
    tables.setdefault("student_cohort_memberships", _members(tables["students"]))
    return tables


def test_counts_the_roster_the_backfill_adds_from():
    """A learner whose first class is another one is still in this class; one who left is not."""
    tables = _base_tables()
    tables["student_cohort_memberships"] = [
        *_members(tables["students"]),
        {"id": "m-second", "student_id": "s-other", "cohort_id": "c1", "is_active": True},
        {"id": "m-third", "student_id": "s-other-2", "cohort_id": "c1", "is_active": True},
    ]
    for row in tables["student_cohort_memberships"]:
        if row["student_id"] == "s3":
            row["is_active"] = False
    assert count_missing_assignment_students(
        _FakeDB(tables), assignment_id="a1", cohort_id="c1",
        status="published", recipient_scope="class", due_at=FUTURE, now=NOW,
    ) == 3  # s2, s-other, s-other-2; not s3


def test_counts_missing_whole_class_including_unactivated_for_future_or_no_due():
    db = _FakeDB(_base_tables())
    assert count_missing_assignment_students(
        db, assignment_id="a1", cohort_id="c1",
        status="published", recipient_scope="class", due_at=FUTURE, now=NOW,
    ) == 2
    assert count_missing_assignment_students(
        db, assignment_id="a1", cohort_id="c1",
        status="published", recipient_scope="class", due_at=None, now=NOW,
    ) == 2


def test_returns_zero_when_no_missing_or_ineligible():
    # All cohort students already assigned (N = 0).
    all_items = [
        {"id": "i1", "assignment_id": "a1", "student_id": "s1"},
        {"id": "i2", "assignment_id": "a1", "student_id": "s2"},
        {"id": "i3", "assignment_id": "a1", "student_id": "s3"},
    ]
    assert count_missing_assignment_students(
        _FakeDB(_base_tables(class_assignment_items=all_items)),
        assignment_id="a1", cohort_id="c1",
        status="published", recipient_scope="class", due_at=FUTURE, now=NOW,
    ) == 0

    # Past deadline.
    assert count_missing_assignment_students(
        _FakeDB(_base_tables()),
        assignment_id="a1", cohort_id="c1",
        status="published", recipient_scope="class", due_at=PAST, now=NOW,
    ) == 0

    # Subset scope.
    assert count_missing_assignment_students(
        _FakeDB(_base_tables()),
        assignment_id="a1", cohort_id="c1",
        status="published", recipient_scope="subset", due_at=FUTURE, now=NOW,
    ) == 0

    # Archived cohort.
    assert count_missing_assignment_students(
        _FakeDB(_base_tables(cohorts=[{
            "id": "c1", "is_active": False, "archived_at": PAST,
        }])),
        assignment_id="a1", cohort_id="c1",
        status="published", recipient_scope="class", due_at=FUTURE, now=NOW,
    ) == 0

    # Archived assignment.
    assert count_missing_assignment_students(
        _FakeDB(_base_tables()),
        assignment_id="a1", cohort_id="c1",
        status="archived", recipient_scope="class", due_at=FUTURE, now=NOW,
    ) == 0


def test_pages_past_1000_students_and_items():
    students = [{"id": f"s{i}", "cohort_id": "c1", "user_id": None} for i in range(1250)]
    items = [{"id": f"i{i}", "assignment_id": "a1", "student_id": f"s{i}"} for i in range(1200)]
    db = _FakeDB(_base_tables(students=students, class_assignment_items=items))
    assert count_missing_assignment_students(
        db, assignment_id="a1", cohort_id="c1",
        status="published", recipient_scope="class", due_at=FUTURE, now=NOW,
    ) == 50


def test_due_update_count_error_never_returns_500(monkeypatch):
    monkeypatch.setattr(aca, "_require_cohort", lambda _cid: None)
    monkeypatch.setattr(aca, "log_class_action", lambda *_a, **_k: True)
    monkeypatch.setattr(aca, "change_assignment_due_at", lambda *_a, **_k: {
        "assignment_id": "a1",
        "due_at": FUTURE,
        "previous_due_at": PAST,
        "flips": {"to_ontime": 0, "to_late": 0},
        "assignment_title": "HW 1",
        "status": "published",
        "recipient_scope": "class",
        "changed_at": NOW.isoformat(),
        "submitted_count": 0,
    })

    def _boom(*_a, **_k):
        raise RuntimeError("db unavailable")

    monkeypatch.setattr(aca, "count_missing_assignment_students", _boom)
    body = aca.DuePatch(due_date="2026-12-27", due_time="19:00", expected_due_at=PAST)
    out = aca._update_assignment_due_sync("c1", "a1", body, {"user_id": "u-admin"})
    assert out["due_at"] == FUTURE
    assert out["missing_students"] is None
    assert out["missing_students_error"] is True
    assert out["audit_logged"] is True


def test_update_assignment_counts_only_on_reopen_not_close(monkeypatch):
    calls = []
    db = _FakeDB(_base_tables())
    monkeypatch.setattr(aca, "supabase_admin", db)

    def _fake_count(_db, **kw):
        calls.append(kw)
        return 3

    monkeypatch.setattr(aca, "count_missing_assignment_students", _fake_count)

    # Closing/archiving must NOT call counter.
    closed = aca._update_assignment_sync("c1", "a1", aca.AssignmentPatch(status="archived"))
    assert closed["status"] == "archived"
    assert calls == []
    assert "missing_students" not in closed

    # Reopening MUST call counter and attach missing_students.
    reopened = aca._update_assignment_sync("c1", "a1", aca.AssignmentPatch(status="published"))
    assert reopened["status"] == "published"
    assert len(calls) == 1
    assert reopened["missing_students"] == 3
    assert reopened["missing_students_error"] is False
