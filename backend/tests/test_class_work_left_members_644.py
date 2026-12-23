"""Behavioral tests for mục 644 (D-775): CLASS-TALLY-LEFT-MEMBERS-1 part B."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from services import (
    admin_learner_profile as profile,
    class_membership_service as cms,
    learner_attention as la,
    staff_attention as sa,
)

NOW = datetime(2026, 12, 23, 5, 0, tzinfo=timezone.utc)
PAST_2D = (NOW - timedelta(days=2)).isoformat()
PAST_1D = (NOW - timedelta(days=1)).isoformat()
PAST_3H = (NOW - timedelta(hours=3)).isoformat()
FUTURE_2D = (NOW + timedelta(days=2)).isoformat()
LEFT_AT = (NOW - timedelta(days=1, hours=2)).isoformat()


class _NotProxy:
    def __init__(self, q: "_Query"):
        self._q = q

    def is_(self, col: str, val: str):
        self._q._filters.append(("not.is", col, val))
        return self._q


class _Query:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple] = []
        self._range: tuple[int, int] | None = None
        self.not_ = _NotProxy(self)

    def select(self, *_a, **_k): return self
    def order(self, *_a, **_k): return self
    def limit(self, *_a, **_k): return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def lt(self, col, val):
        self._filters.append(("lt", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in_", col, set(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is_", col, val))
        return self

    def execute(self):
        self._db.calls.append(self._table)
        if self._table in self._db.fail:
            raise RuntimeError(f"boom on {self._table}")
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "lt":
                rows = [r for r in rows if r.get(col) is not None and str(r.get(col)) < str(val)]
            elif kind == "in_":
                rows = [r for r in rows if r.get(col) in val]
            elif kind == "is_" and val == "null":
                rows = [r for r in rows if r.get(col) is None]
            elif kind == "not.is" and val == "null":
                rows = [r for r in rows if r.get(col) is not None]
        rows.sort(key=lambda r: str(r.get("id") or ""))
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        return SimpleNamespace(data=rows)


class _DB:
    def __init__(self, **tables):
        self.tables = tables
        self.calls: list[str] = []
        self.fail: set[str] = set()

    def table(self, name: str):
        return _Query(self, name)


def _install(monkeypatch, db: _DB, *, speaking_evidence=None, lesson_work=None):
    monkeypatch.setattr(la, "supabase_admin", db)
    monkeypatch.setattr(sa, "supabase_admin", db)
    monkeypatch.setattr(la, "_evidence_at", lambda ids, sources=None: (
        dict(lesson_work or {}) if sources is not None else dict(speaking_evidence or {})
    ))
    monkeypatch.setattr("services.class_assignment_service.test_attempt_handins", lambda *_a, **_k: {})


def _cohort(cid: str, *, active: bool = True, archived_at: str | None = None):
    return {"id": cid, "is_active": active, "archived_at": archived_at}


def _assignment(aid: str, cid: str, *, due_at: str | None = PAST_2D, skill: str = "speaking", title: str | None = None):
    return {
        "id": aid, "cohort_id": cid, "title": title or aid,
        "skill": skill, "due_at": due_at, "status": "published", "content_config": {},
    }


def _item(iid: str, aid: str, sid: str, *, state: str = "assigned", submitted_at: str | None = None):
    return {"id": iid, "assignment_id": aid, "student_id": sid, "state": state, "submitted_at": submitted_at}


def test_left_memberships_for_students_filters_chunks_and_propagates_errors():
    many_ids = [f"s-{i:03d}" for i in range(125)]
    db = _DB(student_cohort_memberships=[
        {"id": "m1", "student_id": "s-001", "cohort_id": "c-a", "is_active": False, "left_at": LEFT_AT},
        {"id": "m2", "student_id": "s-002", "cohort_id": "c-a", "is_active": True, "left_at": None},
        {"id": "m3", "student_id": "s-003", "cohort_id": "c-a", "is_active": False, "left_at": None},
        {"id": "m4", "student_id": "s-124", "cohort_id": "c-b", "is_active": False, "left_at": LEFT_AT},
    ])
    assert cms.left_memberships_for_students(db, many_ids) == {("s-001", "c-a"), ("s-124", "c-b")}
    assert db.calls.count("student_cohort_memberships") == 2  # 100 + 25 chunking

    db.fail.add("student_cohort_memberships")
    with pytest.raises(RuntimeError):
        cms.left_memberships_for_students(db, ["s-001"])


def test_class_work_drops_unsubmitted_left_items_and_keeps_submitted_evidence_writing_and_rejoined(monkeypatch):
    db = _DB(
        cohorts=[_cohort("c-left"), _cohort("c-active"), _cohort("c-rejoin"), _cohort("c-nomemb")],
        class_assignments=[
            _assignment("a-past", "c-left", due_at=PAST_2D),
            _assignment("a-future", "c-left", due_at=FUTURE_2D),
            _assignment("a-nodue", "c-left", due_at=None),
            _assignment("a-sub", "c-left", due_at=PAST_2D),
            _assignment("a-ev", "c-left", due_at=PAST_1D, skill="speaking"),
            _assignment("a-unc", "c-left", due_at=PAST_2D, skill="course"),
            _assignment("a-b", "c-active", due_at=PAST_1D),
            _assignment("a-rejoin", "c-rejoin", due_at=PAST_1D),
            _assignment("a-nomemb", "c-nomemb", due_at=PAST_1D),
        ],
        class_assignment_items=[
            _item("i-past", "a-past", "s1"),
            _item("i-future", "a-future", "s1"),
            _item("i-nodue", "a-nodue", "s1"),
            _item("i-sub", "a-sub", "s1", state="submitted", submitted_at=PAST_2D),
            _item("i-ev", "a-ev", "s1"),  # empty ledger, on-time Speaking evidence exists
            _item("i-unc", "a-unc", "s1"),  # course lesson work -> unconfirmed
            _item("i-b", "a-b", "s1"),
            _item("i-rejoin", "a-rejoin", "s1"),
            _item("i-nomemb", "a-nomemb", "s1"),
        ],
        writing_assignments=[
            {"id": "w1", "student_id": "s1", "cohort_id": "c-left", "name": "Task 2", "deadline": PAST_1D, "status": "assigned", "submitted_at": None},
        ],
        student_cohort_memberships=[
            {"id": "m-left", "student_id": "s1", "cohort_id": "c-left", "is_active": False, "left_at": LEFT_AT},
            {"id": "m-active", "student_id": "s1", "cohort_id": "c-active", "is_active": True, "left_at": None},
            {"id": "m-rejoin", "student_id": "s1", "cohort_id": "c-rejoin", "is_active": True, "left_at": None},
        ],
    )
    _install(
        monkeypatch,
        db,
        speaking_evidence={"i-ev": NOW - timedelta(days=1, hours=1)},
        lesson_work={"i-unc": NOW - timedelta(days=2, hours=1)},
    )

    rows = la.class_work(["s1"], NOW)["s1"]
    ids = {r["item_id"] for r in rows}
    assert ids == {"i-sub", "i-ev", "i-b", "i-rejoin", "i-nomemb", "wa:w1"}
    ev_row = next(r for r in rows if r["item_id"] == "i-ev")
    assert ev_row["handed_in"] is True
    assert not any(r["unconfirmed"] for r in rows)

    # Teacher scope stays unchanged.
    scoped = la.class_work(["s1"], NOW, cohort_ids=frozenset({"c-left"}))["s1"]
    assert {r["item_id"] for r in scoped} == {"i-sub", "i-ev", "wa:w1"}


def test_zero_membership_reads_when_no_unsubmitted_class_items(monkeypatch):
    db = _DB(
        cohorts=[_cohort("c-left")],
        class_assignments=[_assignment("a-sub", "c-left"), _assignment("a-ev", "c-left", due_at=PAST_1D)],
        class_assignment_items=[
            _item("i-sub", "a-sub", "s1", state="submitted", submitted_at=PAST_2D),
            _item("i-ev", "a-ev", "s1"),
        ],
        writing_assignments=[
            {"id": "w1", "student_id": "s1", "cohort_id": "c-left", "name": "Essay", "deadline": PAST_1D, "status": "assigned", "submitted_at": None},
        ],
        student_cohort_memberships=[
            {"id": "m-left", "student_id": "s1", "cohort_id": "c-left", "is_active": False, "left_at": LEFT_AT},
        ],
    )
    _install(monkeypatch, db, speaking_evidence={"i-ev": NOW - timedelta(days=1, hours=1)})

    rows = la.class_work(["s1"], NOW)["s1"]
    assert {r["item_id"] for r in rows} == {"i-sub", "i-ev", "wa:w1"}
    assert "student_cohort_memberships" not in db.calls


def test_left_class_does_not_trigger_late_streak_overdue_queue_or_profile_rows(monkeypatch):
    db = _DB(
        cohorts=[_cohort("c-left")],
        class_assignments=[
            _assignment("a1", "c-left", due_at=PAST_2D, title="Old 1"),
            _assignment("a2", "c-left", due_at=PAST_1D, title="Old 2"),
            _assignment("a-open", "c-left", due_at=FUTURE_2D, title="Old Open"),
            _assignment("a-unc", "c-left", due_at=PAST_1D, skill="course", title="Old Course"),
        ],
        class_assignment_items=[
            _item("i1", "a1", "s1"),
            _item("i2", "a2", "s1"),
            _item("i-open", "a-open", "s1"),
            _item("i-unc", "a-unc", "s1"),
        ],
        student_cohort_memberships=[
            {"id": "m1", "student_id": "s1", "cohort_id": "c-left", "is_active": False, "left_at": LEFT_AT},
        ],
    )
    _install(monkeypatch, db, lesson_work={"i-unc": NOW - timedelta(days=1, hours=1)})

    history = la.assignment_history(["s1"], NOW)
    assert history["s1"].unconfirmed is False
    assert history["s1"].past_due == []

    person = {
        "key": "s-s1", "student_id": "s1", "user_id": "u1",
        "last_active_at": NOW, "account_created_at": NOW, "has_account": True,
    }
    result = la.compute([person], {"late_streak": 2}, now=NOW, history=history)
    assert result.reasons["s-s1"] == []

    ctx = sa._Ctx(now=NOW, thresholds={}, cohort_ids=None, viewer_id=None, hide_test=False)
    assert sa.q_assignments_overdue(ctx)["count"] == 0

    prof = profile.assigned(SimpleNamespace(student_id="s1"), now=NOW)
    assert prof["missing"] == 0
    assert prof["overdue"] == []
    assert prof["open"] == []
    assert prof["undecided"] == 0


def test_on_time_rate_7d_excludes_left_unsubmitted_and_keeps_left_submitted(monkeypatch):
    db = _DB(
        cohorts=[_cohort("c-left"), _cohort("c-active")],
        class_assignments=[
            _assignment("a-left-miss", "c-left", due_at=PAST_2D),
            _assignment("a-left-sub", "c-left", due_at=PAST_2D),
            _assignment("a-active-late", "c-active", due_at=PAST_1D),
        ],
        class_assignment_items=[
            _item("i-miss", "a-left-miss", "s-left"),
            _item("i-sub", "a-left-sub", "s-left", state="submitted", submitted_at=PAST_2D),
            _item("i-late", "a-active-late", "s-stay", state="submitted", submitted_at=PAST_3H),
        ],
        student_cohort_memberships=[
            {"id": "m-left", "student_id": "s-left", "cohort_id": "c-left", "is_active": False, "left_at": LEFT_AT},
            {"id": "m-stay", "student_id": "s-stay", "cohort_id": "c-active", "is_active": True, "left_at": None},
        ],
    )
    _install(monkeypatch, db)

    ctx = sa._Ctx(now=NOW, thresholds={}, cohort_ids=None, viewer_id=None, hide_test=False)
    rate = sa.on_time_rate(ctx)
    # Denominator is 2 (i-sub on time + i-late late); i-miss from departed learner is excluded.
    assert rate == {"value": 0.5, "lowest_cohort_id": "c-active"}


def test_membership_read_error_propagates_and_marks_assignments_unread(monkeypatch):
    db = _DB(
        cohorts=[_cohort("c-left")],
        class_assignments=[_assignment("a1", "c-left", due_at=PAST_2D)],
        class_assignment_items=[_item("i1", "a1", "s1")],
    )
    db.fail.add("student_cohort_memberships")
    _install(monkeypatch, db)

    with pytest.raises(RuntimeError):
        la.class_work(["s1"], NOW)

    # Through staff_attention.attention_learners, the failure surfaces as assignments unread.
    fake_person = SimpleNamespace(
        ref="s-s1", student_id="s1", name="An",
        attention_input=lambda: {
            "key": "s-s1", "student_id": "s1", "user_id": "u1",
            "last_active_at": NOW, "account_created_at": NOW, "has_account": True,
        },
    )
    monkeypatch.setattr(sa, "_people", lambda _ctx: [fake_person])
    ctx = sa._Ctx(now=NOW, thresholds={"late_streak": 2}, cohort_ids=None, viewer_id=None, hide_test=False)
    assert sa.attention_learners(ctx) is None
    assert "attention_learners.assignments" in ctx.failed
