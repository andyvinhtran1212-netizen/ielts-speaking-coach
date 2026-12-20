"""D-315 / CLASS-TALLY-LEFT-MEMBERS-1 (part A, item 288) behavioral tests.

Covers:
- left_memberships_for_cohort & left_before_due
- assignment_tally (regular, undated, rejoined, missing row, left-after-due,
  archived student with/without account, membership lookup failure)
- _advanced_vocab_assignment_tally (same 4-student scenario + degraded)
- progress_for_assignments (with deadline, without deadline, degraded)
- list_assignments contract includes progress.left (and degraded on failure)
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest

import routers.admin_class_assignments as adm
from services.class_assignment_service import progress_for_assignments
from services.class_membership_service import left_before_due, left_memberships_for_cohort


class _Q:
    def __init__(self, rows, fail=False):
        self._rows = [dict(r) for r in rows]
        self._fail = fail
        self._neg = False

    @property
    def not_(self):
        self._neg = True
        return self

    def _apply(self, pred):
        neg, self._neg = self._neg, False
        self._rows = [r for r in self._rows if ((not pred(r)) if neg else pred(r))]
        return self

    def select(self, *_a, **_k):
        return self

    def eq(self, field, value):
        return self._apply(lambda r: r.get(field) == value)

    def is_(self, field, value):
        if value == "null":
            return self._apply(lambda r: r.get(field) is None)
        return self._apply(lambda r: r.get(field) == value)

    def in_(self, field, values):
        vals = set(values)
        return self._apply(lambda r: r.get(field) in vals)

    def order(self, field, desc=False):
        self._rows.sort(key=lambda r: str(r.get(field, "")), reverse=desc)
        return self

    def range(self, start, end):
        self._rows = self._rows[start:end + 1]
        return self

    def limit(self, n):
        self._rows = self._rows[:n]
        return self

    def execute(self):
        if self._fail:
            raise RuntimeError("db unavailable")
        return type("R", (), {"data": self._rows})()


class _DB:
    def __init__(self, tables, fail_tables=()):
        self.tables = tables
        self.fail = set(fail_tables)

    def table(self, name):
        return _Q(self.tables.get(name, []), fail=name in self.fail)


COHORT = "co-left-1"
ASG_ID = "asg-left-1"
DUE = "2026-12-10T12:00:00+00:00"          # 19:00 +07
LEFT_BEFORE = "2026-12-05T18:00:00+00:00"  # 01:00 06/12 +07
LEFT_AFTER = "2026-12-12T10:00:00+00:00"
SUBMITTED_AT = "2026-12-09T10:00:00+00:00"
AFTER_DUE_NOW = datetime(2026, 12, 15, 0, 0, tzinfo=timezone.utc)


def _student(sid, name, user_id):
    return {"id": sid, "full_name": name, "student_code": sid.upper(), "user_id": user_id}


def _item(iid, sid, *, submitted_at=None, asg_id=ASG_ID):
    return {
        "id": iid,
        "assignment_id": asg_id,
        "student_id": sid,
        "submitted_at": submitted_at,
        "score": 7.0 if submitted_at else None,
        "state": "submitted" if submitted_at else "assigned",
        "artifact_kind": "session" if submitted_at else None,
        "artifact_id": f"art-{iid}" if submitted_at else None,
        "passed_at": None,
        "mastery": None,
    }


def _four_learner_tables(*, due_at=DUE, fail_tables=()):
    return _DB(
        {
            "class_assignments": [
                {
                    "id": ASG_ID,
                    "cohort_id": COHORT,
                    "title": "Speaking Part 2",
                    "skill": "speaking",
                    "due_at": due_at,
                    "status": "published",
                    "content_config": {},
                    "created_at": "2026-12-01T00:00:00+00:00",
                }
            ],
            "students": [
                _student("s-sub-active", "An Submitted", "u-1"),
                _student("s-miss-active", "Binh Missing", "u-2"),
                _student("s-left-before", "Chi LeftBefore", "u-3"),
                _student("s-sub-left", "Dung SubLeft", "u-4"),
            ],
            "student_cohort_memberships": [
                {"id": "m1", "student_id": "s-sub-active", "cohort_id": COHORT, "is_active": True, "left_at": None},
                {"id": "m2", "student_id": "s-miss-active", "cohort_id": COHORT, "is_active": True, "left_at": None},
                {"id": "m3", "student_id": "s-left-before", "cohort_id": COHORT, "is_active": False, "left_at": LEFT_BEFORE},
                {"id": "m4", "student_id": "s-sub-left", "cohort_id": COHORT, "is_active": False, "left_at": LEFT_BEFORE},
            ],
            "class_assignment_items": [
                _item("i1", "s-sub-active", submitted_at=SUBMITTED_AT),
                _item("i2", "s-miss-active"),
                _item("i3", "s-left-before"),
                _item("i4", "s-sub-left", submitted_at=SUBMITTED_AT),
            ],
        },
        fail_tables=fail_tables,
    )


def _patch_tally(monkeypatch, db):
    monkeypatch.setattr(adm, "supabase_admin", db)
    monkeypatch.setattr(adm, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    monkeypatch.setattr(adm, "_require_cohort", lambda _cid: {"id": _cid})
    monkeypatch.setattr(adm, "reconcile_ledger_from_sessions", lambda *_a, **_k: None)
    monkeypatch.setattr(adm, "reconcile_test_attempts", lambda *_a, **_k: None)
    monkeypatch.setattr(adm, "reconcile_course_items", lambda *_a, **_k: None)
    monkeypatch.setattr(adm, "_listening_item_score_fields", lambda _items: {})
    monkeypatch.setattr(adm, "_response_flags_for", lambda _items: {})
    monkeypatch.setattr(adm, "_course_writing_count", lambda _cid: (0, True))


def test_left_before_due_boundaries():
    due = datetime(2026, 12, 10, 12, 0, tzinfo=timezone.utc)
    assert left_before_due(LEFT_BEFORE, due) is True
    assert left_before_due(DUE, due) is True  # at exact deadline -> left
    assert left_before_due(LEFT_AFTER, due) is False
    assert left_before_due(LEFT_BEFORE, None) is True
    assert left_before_due(None, due) is False
    assert left_before_due("not-a-date", due) is False


def test_left_memberships_for_cohort_skips_active_and_missing_rows():
    db = _DB({
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "s1", "cohort_id": COHORT, "is_active": True, "left_at": None},
            {"id": "m2", "student_id": "s2", "cohort_id": COHORT, "is_active": False, "left_at": LEFT_BEFORE},
            {"id": "m3", "student_id": "s3", "cohort_id": COHORT, "is_active": False, "left_at": None},
            {"id": "m4", "student_id": "s4", "cohort_id": "other-cohort", "is_active": False, "left_at": LEFT_BEFORE},
        ]
    })
    assert left_memberships_for_cohort(db, COHORT, ["s1", "s2", "s3", "s4", "s-missing"]) == {
        "s2": LEFT_BEFORE
    }


def test_assignment_tally_four_learners_excludes_left_from_total_and_sorts_last(monkeypatch):
    db = _four_learner_tables()
    _patch_tally(monkeypatch, db)

    res = asyncio.run(adm.assignment_tally(COHORT, ASG_ID, authorization="Bearer t"))
    assert res["counts"]["missing"] == 1
    assert res["counts"]["left"] == 1
    assert res["counts"]["submitted"] == 2
    assert res["counts"]["total"] == 3
    assert "degraded" not in res

    by_id = {r["student_id"]: r for r in res["students"]}
    assert by_id["s-sub-active"]["status"] == "submitted"
    assert by_id["s-miss-active"]["status"] == "missing"
    assert by_id["s-left-before"]["status"] == "left"
    assert by_id["s-left-before"]["left_at"] == LEFT_BEFORE
    # Submitted before leaving stays submitted with no left_at chip.
    assert by_id["s-sub-left"]["status"] == "submitted"
    assert by_id["s-sub-left"]["left_at"] is None
    # Left row always sorted last.
    assert res["students"][-1]["student_id"] == "s-left-before"


def test_assignment_tally_left_after_due_rejoined_and_no_membership_row(monkeypatch):
    db = _DB({
        "class_assignments": [
            {
                "id": ASG_ID, "cohort_id": COHORT, "title": "HW", "skill": "speaking",
                "due_at": DUE, "status": "published", "content_config": {},
            }
        ],
        "students": [
            _student("s-after", "After Due", "u-1"),
            _student("s-rejoined", "Rejoined", "u-2"),
            _student("s-legacy", "No Membership Row", "u-3"),
            _student("s-archived-noacct", "Archived No Account", None),
        ],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": "s-after", "cohort_id": COHORT, "is_active": False, "left_at": LEFT_AFTER},
            # Rejoined (mig 227 upsert sets is_active=true, left_at=NULL).
            {"id": "m2", "student_id": "s-rejoined", "cohort_id": COHORT, "is_active": True, "left_at": None},
            # Archived student (mig 326 sets is_active=false, left_at=now()).
            {"id": "m3", "student_id": "s-archived-noacct", "cohort_id": COHORT, "is_active": False, "left_at": LEFT_BEFORE},
        ],
        "class_assignment_items": [
            _item("i1", "s-after"),
            _item("i2", "s-rejoined"),
            _item("i3", "s-legacy"),
            _item("i4", "s-archived-noacct"),
        ],
    })
    _patch_tally(monkeypatch, db)

    res = asyncio.run(adm.assignment_tally(COHORT, ASG_ID, authorization="Bearer t"))
    by_id = {r["student_id"]: r for r in res["students"]}
    assert by_id["s-after"]["status"] == "missing"
    assert by_id["s-rejoined"]["status"] == "missing"
    assert by_id["s-legacy"]["status"] == "missing"
    assert by_id["s-archived-noacct"]["status"] == "left"
    assert res["counts"]["missing"] == 3
    assert res["counts"]["left"] == 1
    assert res["counts"]["no_account"] == 0
    assert res["counts"]["total"] == 3


def test_assignment_tally_undated_assignment_marks_unsubmitted_left(monkeypatch):
    db = _four_learner_tables(due_at=None)
    _patch_tally(monkeypatch, db)

    res = asyncio.run(adm.assignment_tally(COHORT, ASG_ID, authorization="Bearer t"))
    by_id = {r["student_id"]: r for r in res["students"]}
    assert by_id["s-left-before"]["status"] == "left"
    assert by_id["s-miss-active"]["status"] == "pending"
    assert res["counts"]["left"] == 1
    assert res["counts"]["missing"] == 0
    assert res["counts"]["submitted"] == 2
    assert res["counts"]["total"] == 3


def test_assignment_tally_membership_read_error_degrades_without_guessing(monkeypatch):
    db = _four_learner_tables(fail_tables=("student_cohort_memberships",))
    _patch_tally(monkeypatch, db)

    res = asyncio.run(adm.assignment_tally(COHORT, ASG_ID, authorization="Bearer t"))
    assert res["degraded"] == ["membership"]
    assert res["counts"]["left"] == 0
    assert res["counts"]["missing"] == 2
    assert res["counts"]["submitted"] == 2
    assert res["counts"]["total"] == 4


def test_advanced_vocab_assignment_tally_handles_left_and_degraded(monkeypatch):
    report = {
        "students": [
            {"item": _item("i1", "s-sub-active", submitted_at=SUBMITTED_AT),
             "student": _student("s-sub-active", "An", "u-1"),
             "stages": [], "sections": [], "practice_attempts": [], "listening_attempts": []},
            {"item": _item("i2", "s-miss-active"),
             "student": _student("s-miss-active", "Binh", "u-2"),
             "stages": [], "sections": [], "practice_attempts": [], "listening_attempts": []},
            {"item": _item("i3", "s-left-before"),
             "student": _student("s-left-before", "Chi", "u-3"),
             "stages": [], "sections": [], "practice_attempts": [], "listening_attempts": []},
            {"item": _item("i4", "s-sub-left", submitted_at=SUBMITTED_AT),
             "student": _student("s-sub-left", "Dung", "u-4"),
             "stages": [], "sections": [], "practice_attempts": [], "listening_attempts": []},
        ]
    }
    db = _four_learner_tables()
    monkeypatch.setattr(adm, "supabase_admin", db)
    asg = {"id": ASG_ID, "cohort_id": COHORT, "title": "Adv Vocab", "skill": "course", "due_at": DUE}

    res = adm._advanced_vocab_assignment_tally(asg, report=report)
    assert res["counts"]["missing"] == 1
    assert res["counts"]["left"] == 1
    assert res["counts"]["submitted"] == 2
    assert res["counts"]["total"] == 3
    assert res["counts"]["untouched"] == 1
    assert res["students"][-1]["student_id"] == "s-left-before"
    assert res["students"][-1]["course_state"] == "left"
    assert res["students"][-1]["next_action"] is None
    assert res["students"][-1]["left_at"] == LEFT_BEFORE

    # Membership read failure -> degraded, counts unchanged.
    db_fail = _four_learner_tables(fail_tables=("student_cohort_memberships",))
    monkeypatch.setattr(adm, "supabase_admin", db_fail)
    res_deg = adm._advanced_vocab_assignment_tally(asg, report=report)
    assert res_deg["degraded"] == ["membership"]
    assert res_deg["counts"]["left"] == 0
    assert res_deg["counts"]["missing"] == 2
    assert res_deg["counts"]["total"] == 4


def test_progress_for_assignments_with_and_without_deadline_and_degraded():
    db_due = _four_learner_tables(due_at=DUE)
    asg_due = db_due.tables["class_assignments"]
    p_due = progress_for_assignments(db_due, asg_due, now=AFTER_DUE_NOW)[ASG_ID]
    assert p_due == {
        "assigned": 3, "submitted": 2, "late": 0, "missing": 1, "no_account": 0, "left": 1
    }

    db_nodue = _four_learner_tables(due_at=None)
    asg_nodue = db_nodue.tables["class_assignments"]
    p_nodue = progress_for_assignments(db_nodue, asg_nodue, now=AFTER_DUE_NOW)[ASG_ID]
    assert p_nodue == {
        "assigned": 3, "submitted": 2, "late": 0, "missing": 0, "no_account": 0, "left": 1
    }

    db_fail = _four_learner_tables(due_at=DUE, fail_tables=("student_cohort_memberships",))
    degraded: list[str] = []
    p_fail = progress_for_assignments(db_fail, db_fail.tables["class_assignments"], now=AFTER_DUE_NOW, degraded=degraded)[ASG_ID]
    assert degraded == ["membership"]
    assert p_fail == {
        "assigned": 4, "submitted": 2, "late": 0, "missing": 2, "no_account": 0, "left": 0
    }


def test_list_assignments_contract_includes_left_and_degraded(monkeypatch):
    db = _four_learner_tables(due_at=DUE)
    _patch_tally(monkeypatch, db)
    monkeypatch.setattr(adm, "reconcile_course_items", lambda *_a, **_k: None)
    monkeypatch.setattr(adm.blackeye, "exclude_assignments", lambda _db, q, **_k: q)

    res = asyncio.run(adm.list_assignments(COHORT, authorization="Bearer t"))
    assert res["assignments"][0]["progress"]["left"] == 1
    assert res["assignments"][0]["progress"]["missing"] == 1
    assert res["assignments"][0]["progress"]["submitted"] == 2
    assert res["assignments"][0]["progress"]["assigned"] == 3
    assert "degraded" not in res

    db_fail = _four_learner_tables(due_at=DUE, fail_tables=("student_cohort_memberships",))
    monkeypatch.setattr(adm, "supabase_admin", db_fail)
    res_fail = asyncio.run(adm.list_assignments(COHORT, authorization="Bearer t"))
    assert res_fail["degraded"] == ["membership"]
    assert res_fail["assignments"][0]["progress"]["left"] == 0
    assert res_fail["assignments"][0]["progress"]["missing"] == 2
