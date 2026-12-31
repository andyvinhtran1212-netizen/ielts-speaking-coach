"""Mục 1321 (D-1749) — LEFT-AFTER-DUE-STILL-NAGGED-1.

Learners who left a class AFTER an assignment deadline without handing in:
  - Keep `left: True` on the row in `class_work` and `assignment_history.past_due`
    (so class boards, profiles, summary cards, and `on_time_rate` keep full history).
  - Are excluded from `staff_attention.q_assignments_overdue` (filtered there, NOT
    inside `_past_due_work`).
  - Are skipped by `learner_attention._late_streak` when both `missing` and `left`.
  - Keep `AssignmentHistory.unconfirmed = True` for summary cards, while
    `unconfirmed_active` stays False so `compute()` still evaluates active streaks.
  - Rows with empty `cohort_id` (1-on-1 Writing) or submitted/late-submitted rows
    always have `left: False`.
  - Re-joined learners (`is_active=True, left_at=None`) behave as active.
  - Zero extra reads of `student_cohort_memberships`.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

from services import learner_attention as la
from services import staff_attention as sa

NOW = datetime(2026, 12, 29, 10, 0, 0, tzinfo=timezone.utc)
COHORT_OLD = "00000000-0000-4000-8000-00000000c101"
COHORT_CUR = "00000000-0000-4000-8000-00000000c102"
STU_LEFT = "00000000-0000-4000-8000-000000002101"
STU_ACTIVE = "00000000-0000-4000-8000-000000002102"
STU_REJOINED = "00000000-0000-4000-8000-000000002103"
USER_LEFT = "00000000-0000-4000-8000-000000001101"
USER_ACTIVE = "00000000-0000-4000-8000-000000001102"
USER_REJOINED = "00000000-0000-4000-8000-000000001103"

DUE_1 = (NOW - timedelta(days=5)).isoformat()
DUE_2 = (NOW - timedelta(days=4)).isoformat()
DUE_3 = (NOW - timedelta(days=3)).isoformat()
DUE_4 = (NOW - timedelta(days=2)).isoformat()
DUE_5 = (NOW - timedelta(days=1)).isoformat()
LEFT_AFTER_ALL = (NOW - timedelta(hours=6)).isoformat()


class _FakeQuery:
    def __init__(self, rows: list[dict], table: str, calls: list[str]):
        self._rows = list(rows)
        self._table = table
        self._calls = calls

    def select(self, *_a, **_kw):
        self._calls.append(self._table)
        return self

    def eq(self, col, val):
        self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._rows = [r for r in self._rows if r.get(col) in allowed]
        return self

    def is_(self, col, val):
        if val == "null":
            self._rows = [r for r in self._rows if r.get(col) is None]
        else:
            self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    @property
    def not_(self):
        parent = self

        class _Not:
            def is_(self, col, val):
                if val == "null":
                    parent._rows = [r for r in parent._rows if r.get(col) is not None]
                return parent

        return _Not()

    def lt(self, col, val):
        self._rows = [r for r in self._rows if r.get(col) is not None and str(r.get(col)) < str(val)]
        return self

    def gte(self, col, val):
        self._rows = [r for r in self._rows if r.get(col) is not None and str(r.get(col)) >= str(val)]
        return self

    def order(self, *_a, **_kw):
        return self

    def range(self, start, end):
        self._rows = self._rows[start:end + 1]
        return self

    def execute(self):
        return SimpleNamespace(data=list(self._rows))


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables
        self.calls: list[str] = []

    def table(self, name: str):
        return _FakeQuery(self.tables.get(name, []), name, self.calls)


def _ctx() -> sa._Ctx:
    return sa._Ctx(
        now=NOW,
        thresholds={"late_streak_count": 3, "inactive_days": None, "band_drop_tenths": None, "not_started_days": None},
        cohort_ids=None,
        viewer_id=None,
        hide_test=False,
    )


def _patch_dbs(db: _FakeDB):
    return (
        patch.object(la, "supabase_admin", db),
        patch.object(sa, "supabase_admin", db),
        patch("services.class_assignment_service.test_attempt_handins", lambda *_a, **_kw: {}),
    )


def test_overdue_queue_excludes_left_after_due_but_keeps_on_time_rate_and_profile_history():
    # STU_LEFT is the only unsubmitted learner on asg_left_only (left after due).
    # asg_mixed has both STU_LEFT and STU_ACTIVE unsubmitted -> still counted.
    # wa_solo has no cohort_id -> left=False, still counted.
    # wa_cohort has cohort_id=COHORT_OLD and STU_LEFT left after due -> left=True, NOT counted.
    db = _FakeDB({
        "cohorts": [
            {"id": COHORT_OLD, "is_active": True, "archived_at": None},
            {"id": COHORT_CUR, "is_active": True, "archived_at": None},
        ],
        "class_assignments": [
            {"id": "asg_left_only", "cohort_id": COHORT_OLD, "title": "Old only", "skill": "reading", "due_at": DUE_3, "status": "published"},
            {"id": "asg_mixed", "cohort_id": COHORT_OLD, "title": "Mixed", "skill": "reading", "due_at": DUE_2, "status": "published"},
        ],
        "class_assignment_items": [
            {"id": "i1", "assignment_id": "asg_left_only", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i2", "assignment_id": "asg_mixed", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i3", "assignment_id": "asg_mixed", "student_id": STU_ACTIVE, "state": "assigned", "submitted_at": None},
        ],
        "writing_assignments": [
            {"id": "wa_solo", "student_id": STU_LEFT, "cohort_id": None, "prompt_id": None, "assignment_group_id": None, "name": "1-1 Writing", "deadline": DUE_4, "submitted_at": None, "status": "pending"},
            {"id": "wa_cohort", "student_id": STU_LEFT, "cohort_id": COHORT_OLD, "prompt_id": None, "assignment_group_id": None, "name": "Class Writing", "deadline": DUE_4, "submitted_at": None, "status": "pending"},
        ],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": STU_LEFT, "cohort_id": COHORT_OLD, "is_active": False, "left_at": LEFT_AFTER_ALL},
        ],
        "students": [
            {"id": STU_LEFT, "user_id": USER_LEFT},
            {"id": STU_ACTIVE, "user_id": USER_ACTIVE},
        ],
        "sessions": [],
        "quiz_sessions": [],
        "course_writing_submissions": [],
    })
    p1, p2, p3 = _patch_dbs(db)
    with p1, p2, p3:
        ctx = _ctx()
        overdue = sa.q_assignments_overdue(ctx)
        # Only asg_mixed (STU_ACTIVE unsubmitted) and wa_solo (no cohort_id) count.
        assert overdue["count"] == 2
        # _past_due_work keeps left-after-due rows so on_time_rate & history stay unchanged.
        pdw = sa._past_due_work(ctx)
        assert len(pdw["asg_left_only"]) == 1
        assert pdw["asg_left_only"][0]["left"] is True
        assert pdw["writing:wa_cohort"][0]["left"] is True
        assert pdw["writing:wa_solo"][0]["left"] is False
        assert sa.on_time_rate(ctx) == {"value": 0.0, "lowest_cohort_id": COHORT_OLD}

        hist = la.assignment_history([STU_LEFT], NOW)
        # Profile/summary history still shows all 4 missing items for STU_LEFT.
        assert len(hist[STU_LEFT].overdue) == 4
        by_title = {r["title"]: r for r in hist[STU_LEFT].past_due}
        assert by_title["Old only"]["left"] is True
        assert by_title["Mixed"]["left"] is True
        assert by_title["Class Writing"]["left"] is True
        assert by_title["1-1 Writing"]["left"] is False


def test_late_streak_three_left_missing_has_no_streak():
    db = _FakeDB({
        "cohorts": [{"id": COHORT_OLD, "is_active": True, "archived_at": None}],
        "class_assignments": [
            {"id": "a1", "cohort_id": COHORT_OLD, "title": "Old 1", "skill": "reading", "due_at": DUE_1, "status": "published"},
            {"id": "a2", "cohort_id": COHORT_OLD, "title": "Old 2", "skill": "reading", "due_at": DUE_2, "status": "published"},
            {"id": "a3", "cohort_id": COHORT_OLD, "title": "Old 3", "skill": "reading", "due_at": DUE_3, "status": "published"},
        ],
        "class_assignment_items": [
            {"id": "i1", "assignment_id": "a1", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i2", "assignment_id": "a2", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i3", "assignment_id": "a3", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
        ],
        "writing_assignments": [],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": STU_LEFT, "cohort_id": COHORT_OLD, "is_active": False, "left_at": LEFT_AFTER_ALL},
        ],
        "sessions": [],
        "quiz_sessions": [],
        "course_writing_submissions": [],
    })
    p1, p2, p3 = _patch_dbs(db)
    with p1, p2, p3:
        res = la.compute(
            [{"key": STU_LEFT, "student_id": STU_LEFT, "user_id": USER_LEFT, "has_account": True}],
            {"late_streak_count": 3, "inactive_days": None, "band_drop_tenths": None, "not_started_days": None},
            now=NOW,
        )
        assert res.reasons[STU_LEFT] == []
        # Single batched membership read for all 3 pending items.
        assert db.calls.count("student_cohort_memberships") == 1


def test_late_streak_skips_interleaved_left_missing_and_keeps_left_late_submitted():
    # Newest to oldest:
    #   DUE_5: active missing (counts: 1)
    #   DUE_4: old left missing (skipped!)
    #   DUE_3: old left missing (skipped!)
    #   DUE_2: active missing (counts: 2)
    #   DUE_1: old late-submitted (missing=False, late=True, left=False -> counts: 3)
    db = _FakeDB({
        "cohorts": [
            {"id": COHORT_OLD, "is_active": True, "archived_at": None},
            {"id": COHORT_CUR, "is_active": True, "archived_at": None},
        ],
        "class_assignments": [
            {"id": "a5", "cohort_id": COHORT_CUR, "title": "Cur 5", "skill": "reading", "due_at": DUE_5, "status": "published"},
            {"id": "a4", "cohort_id": COHORT_OLD, "title": "Old 4", "skill": "reading", "due_at": DUE_4, "status": "published"},
            {"id": "a3", "cohort_id": COHORT_OLD, "title": "Old 3", "skill": "reading", "due_at": DUE_3, "status": "published"},
            {"id": "a2", "cohort_id": COHORT_CUR, "title": "Cur 2", "skill": "reading", "due_at": DUE_2, "status": "published"},
            {"id": "a1", "cohort_id": COHORT_OLD, "title": "Old 1 late", "skill": "reading", "due_at": DUE_1, "status": "published"},
        ],
        "class_assignment_items": [
            {"id": "i5", "assignment_id": "a5", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i4", "assignment_id": "a4", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i3", "assignment_id": "a3", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i2", "assignment_id": "a2", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i1", "assignment_id": "a1", "student_id": STU_LEFT, "state": "submitted", "submitted_at": (NOW - timedelta(days=4, hours=12)).isoformat()},
        ],
        "writing_assignments": [],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": STU_LEFT, "cohort_id": COHORT_OLD, "is_active": False, "left_at": LEFT_AFTER_ALL},
        ],
        "sessions": [],
        "quiz_sessions": [],
        "course_writing_submissions": [],
    })
    p1, p2, p3 = _patch_dbs(db)
    with p1, p2, p3:
        hist = la.assignment_history([STU_LEFT], NOW)[STU_LEFT]
        by_title = {r["title"]: r for r in hist.past_due}
        assert by_title["Old 4"]["left"] is True
        assert by_title["Old 3"]["left"] is True
        assert by_title["Old 1 late"]["left"] is False
        assert by_title["Old 1 late"]["missing"] is False
        assert by_title["Old 1 late"]["late"] is True
        assert la._late_streak(hist) == 3

        res = la.compute(
            [{"key": STU_LEFT, "student_id": STU_LEFT, "user_id": USER_LEFT, "has_account": True}],
            {"late_streak_count": 3, "inactive_days": None, "band_drop_tenths": None, "not_started_days": None},
            now=NOW,
            history={STU_LEFT: hist},
        )
        assert res.reasons[STU_LEFT] == [{"code": "late_streak", "text": "trễ 3 bài liên tiếp"}]


def test_unconfirmed_in_left_class_keeps_summary_unconfirmed_but_computes_active_streak():
    db = _FakeDB({
        "cohorts": [
            {"id": COHORT_OLD, "is_active": True, "archived_at": None},
            {"id": COHORT_CUR, "is_active": True, "archived_at": None},
        ],
        "class_assignments": [
            {"id": "a_old_lesson", "cohort_id": COHORT_OLD, "title": "Old lesson", "skill": "course", "due_at": DUE_4, "status": "published"},
            {"id": "a_cur_1", "cohort_id": COHORT_CUR, "title": "Cur 1", "skill": "reading", "due_at": DUE_3, "status": "published"},
            {"id": "a_cur_2", "cohort_id": COHORT_CUR, "title": "Cur 2", "skill": "reading", "due_at": DUE_2, "status": "published"},
            {"id": "a_cur_3", "cohort_id": COHORT_CUR, "title": "Cur 3", "skill": "reading", "due_at": DUE_1, "status": "published"},
        ],
        "class_assignment_items": [
            {"id": "i_lesson", "assignment_id": "a_old_lesson", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i_c1", "assignment_id": "a_cur_1", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i_c2", "assignment_id": "a_cur_2", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
            {"id": "i_c3", "assignment_id": "a_cur_3", "student_id": STU_LEFT, "state": "assigned", "submitted_at": None},
        ],
        "writing_assignments": [],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": STU_LEFT, "cohort_id": COHORT_OLD, "is_active": False, "left_at": LEFT_AFTER_ALL},
        ],
        "sessions": [],
        "quiz_sessions": [{"id": "q1", "class_assignment_item_id": "i_lesson", "ended_at": DUE_4}],
        "course_writing_submissions": [],
    })
    p1, p2, p3 = _patch_dbs(db)
    with p1, p2, p3:
        hist = la.assignment_history([STU_LEFT], NOW)[STU_LEFT]
        assert hist.unconfirmed is True
        assert hist.unconfirmed_active is False

        res = la.compute(
            [{"key": STU_LEFT, "student_id": STU_LEFT, "user_id": USER_LEFT, "has_account": True}],
            {"late_streak_count": 3, "inactive_days": None, "band_drop_tenths": None, "not_started_days": None},
            now=NOW,
            history={STU_LEFT: hist},
        )
        assert STU_LEFT not in res.undecided
        assert res.sources_failed == []
        assert res.reasons[STU_LEFT] == [{"code": "late_streak", "text": "trễ 3 bài liên tiếp"}]


def test_rejoined_learner_behaves_as_active():
    db = _FakeDB({
        "cohorts": [{"id": COHORT_OLD, "is_active": True, "archived_at": None}],
        "class_assignments": [
            {"id": "a1", "cohort_id": COHORT_OLD, "title": "Rejoined 1", "skill": "reading", "due_at": DUE_3, "status": "published"},
        ],
        "class_assignment_items": [
            {"id": "i1", "assignment_id": "a1", "student_id": STU_REJOINED, "state": "assigned", "submitted_at": None},
        ],
        "writing_assignments": [],
        # Mig 227 unique(student_id, cohort_id): rejoined -> is_active=True, left_at=None.
        "student_cohort_memberships": [
            {"id": "m1", "student_id": STU_REJOINED, "cohort_id": COHORT_OLD, "is_active": True, "left_at": None},
        ],
        "students": [{"id": STU_REJOINED, "user_id": USER_REJOINED}],
        "sessions": [],
        "quiz_sessions": [],
        "course_writing_submissions": [],
    })
    p1, p2, p3 = _patch_dbs(db)
    with p1, p2, p3:
        work = la.class_work([STU_REJOINED], NOW)[STU_REJOINED]
        assert len(work) == 1 and work[0]["left"] is False
        overdue = sa.q_assignments_overdue(_ctx())
        assert overdue["count"] == 1
