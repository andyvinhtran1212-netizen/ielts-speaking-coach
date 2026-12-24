"""Mục 920 (D-1192) — ADMIN-MISSING-LEFT-NOACC-1.

Admin must not report "thiếu bài" (missing/overdue) for learners who:
  - left the cohort before or at the assignment deadline (left_before_due), OR
  - have not activated an account yet (students.user_id IS NULL).

Submitted work keeps its on-time/late status. Leaving AFTER due remains missing.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from routers import admin_class_assignments as aca
from services import admin_learner_profile as alp
from services import cohort_progress_aggregator as cpa
from services import learner_attention as la
from services import staff_attention as sa
from services.admin_learner_directory import Person

NOW = datetime(2026, 12, 25, 10, 0, 0, tzinfo=timezone.utc)
DUE_PAST = (NOW - timedelta(days=2)).isoformat()
DUE_PAST_DT = NOW - timedelta(days=2)
LEFT_BEFORE = (NOW - timedelta(days=3)).isoformat()
LEFT_AT_DUE = DUE_PAST
LEFT_AFTER = (NOW - timedelta(days=1)).isoformat()
SUB_ON_TIME = (NOW - timedelta(days=3)).isoformat()

COHORT_A = "00000000-0000-4000-8000-00000000c001"
COHORT_B = "00000000-0000-4000-8000-00000000c002"
ASG_1 = "00000000-0000-4000-8000-00000000a001"
ASG_2 = "00000000-0000-4000-8000-00000000a002"
STU_LEFT_BEFORE = "00000000-0000-4000-8000-000000002001"
STU_LEFT_AFTER = "00000000-0000-4000-8000-000000002002"
STU_NO_ACC = "00000000-0000-4000-8000-000000002003"
STU_ACTIVE = "00000000-0000-4000-8000-000000002004"
USER_1 = "00000000-0000-4000-8000-000000001001"
USER_2 = "00000000-0000-4000-8000-000000001002"
USER_4 = "00000000-0000-4000-8000-000000001004"


class _FakeQuery:
    def __init__(self, rows: list[dict], *, fail_table: set[str], table: str, calls: list[str]):
        self._rows = list(rows)
        self._fail = table in fail_table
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

    def gte(self, *_a, **_kw):
        return self

    def lt(self, *_a, **_kw):
        return self

    def lte(self, *_a, **_kw):
        return self

    def order(self, *_a, **_kw):
        return self

    def range(self, start, end):
        self._rows = self._rows[start:end + 1]
        return self

    def limit(self, n):
        self._rows = self._rows[:n]
        return self

    def execute(self):
        if self._fail:
            raise RuntimeError(f"boom on {self._table}")
        return SimpleNamespace(data=list(self._rows), count=len(self._rows))


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], fail_tables: set[str] | None = None):
        self.tables = tables
        self.fail_tables = fail_tables or set()
        self.calls: list[str] = []

    def table(self, name: str):
        return _FakeQuery(
            self.tables.get(name, []),
            fail_table=self.fail_tables,
            table=name,
            calls=self.calls,
        )


def _speaking_tables(*, all_submitted: bool = False) -> dict[str, list[dict]]:
    return {
        "class_assignments": [
            {
                "id": ASG_1,
                "cohort_id": COHORT_A,
                "title": "Daily 1",
                "skill": "speaking",
                "kind": "daily",
                "status": "published",
                "due_at": DUE_PAST,
                "created_at": LEFT_BEFORE,
            },
        ],
        "class_assignment_items": [
            {"id": "i1", "assignment_id": ASG_1, "student_id": STU_LEFT_BEFORE,
             "submitted_at": SUB_ON_TIME if all_submitted else None, "score": 6.5 if all_submitted else None,
             "artifact_kind": "session" if all_submitted else None, "artifact_id": "s1" if all_submitted else None},
            {"id": "i2", "assignment_id": ASG_1, "student_id": STU_LEFT_AFTER,
             "submitted_at": SUB_ON_TIME if all_submitted else None, "score": None,
             "artifact_kind": None, "artifact_id": None},
            {"id": "i3", "assignment_id": ASG_1, "student_id": STU_NO_ACC,
             "submitted_at": SUB_ON_TIME if all_submitted else None, "score": None,
             "artifact_kind": None, "artifact_id": None},
            {"id": "i4", "assignment_id": ASG_1, "student_id": STU_ACTIVE,
             "submitted_at": SUB_ON_TIME, "score": 7.0,
             "artifact_kind": "session", "artifact_id": "s4"},
        ],
        "students": [
            {"id": STU_LEFT_BEFORE, "full_name": "A", "student_code": "H1", "user_id": USER_1},
            {"id": STU_LEFT_AFTER, "full_name": "B", "student_code": "H2", "user_id": USER_2},
            {"id": STU_NO_ACC, "full_name": "C", "student_code": "H3", "user_id": None},
            {"id": STU_ACTIVE, "full_name": "D", "student_code": "H4", "user_id": USER_4},
        ],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": STU_LEFT_BEFORE, "cohort_id": COHORT_A, "is_active": False, "left_at": LEFT_BEFORE},
            {"id": "m2", "student_id": STU_LEFT_AFTER, "cohort_id": COHORT_A, "is_active": False, "left_at": LEFT_AFTER},
            # Rejoined learner has is_active=True, left_at=None -> never excluded.
            {"id": "m4", "student_id": STU_ACTIVE, "cohort_id": COHORT_A, "is_active": True, "left_at": None},
        ],
    }


def test_speaking_daily_marks_left_and_no_account_as_none_with_reason():
    db = _FakeDB(_speaking_tables())
    with (
        patch.object(aca, "supabase_admin", db),
        patch.object(aca, "require_admin", AsyncMock(return_value={"id": "adm"})),
        patch.object(aca, "_require_cohort", return_value=None),
        patch.object(aca, "reconcile_ledger_from_sessions", return_value=0),
    ):
        res = asyncio.run(aca.speaking_daily_board(COHORT_A, days=21, authorization="Bearer x"))

    by_id = {r["student_id"]: r for r in res["students"]}
    assert res["stale"] is False
    # Left before due (ca 09): none + reason="left", not missing.
    assert by_id[STU_LEFT_BEFORE]["cells"][0]["state"] == "none"
    assert by_id[STU_LEFT_BEFORE]["cells"][0]["reason"] == "left"
    assert by_id[STU_LEFT_BEFORE]["missing"] == 0
    assert by_id[STU_LEFT_BEFORE]["streak"] == 0
    # Left after due (ca 10): still missing.
    assert by_id[STU_LEFT_AFTER]["cells"][0]["state"] == "missing"
    assert "reason" not in by_id[STU_LEFT_AFTER]["cells"][0]
    assert by_id[STU_LEFT_AFTER]["missing"] == 1
    # No account (ca 12): none + reason="no-account", not missing.
    assert by_id[STU_NO_ACC]["cells"][0]["state"] == "none"
    assert by_id[STU_NO_ACC]["cells"][0]["reason"] == "no-account"
    assert by_id[STU_NO_ACC]["missing"] == 0
    # Submitted stays done.
    assert by_id[STU_ACTIVE]["cells"][0]["state"] == "done"


def test_speaking_daily_membership_error_sets_stale_and_skips_when_all_submitted():
    err_db = _FakeDB(_speaking_tables(), fail_tables={"student_cohort_memberships"})
    with (
        patch.object(aca, "supabase_admin", err_db),
        patch.object(aca, "require_admin", AsyncMock(return_value={"id": "adm"})),
        patch.object(aca, "_require_cohort", return_value=None),
        patch.object(aca, "reconcile_ledger_from_sessions", return_value=0),
    ):
        res = asyncio.run(aca.speaking_daily_board(COHORT_A, days=21, authorization="Bearer x"))
    by_id = {r["student_id"]: r for r in res["students"]}
    assert res["stale"] is True
    assert by_id[STU_LEFT_BEFORE]["cells"][0]["state"] == "missing"

    sub_db = _FakeDB(_speaking_tables(all_submitted=True))
    with (
        patch.object(aca, "supabase_admin", sub_db),
        patch.object(aca, "require_admin", AsyncMock(return_value={"id": "adm"})),
        patch.object(aca, "_require_cohort", return_value=None),
        patch.object(aca, "reconcile_ledger_from_sessions", return_value=0),
    ):
        asyncio.run(aca.speaking_daily_board(COHORT_A, days=21, authorization="Bearer x"))
    assert "student_cohort_memberships" not in sub_db.calls


def test_speaking_performance_marks_left_and_no_account_pending_and_handles_error():
    db = _FakeDB(_speaking_tables())
    with (
        patch.object(aca, "supabase_admin", db),
        patch.object(aca, "require_admin", AsyncMock(return_value={"id": "adm"})),
        patch.object(aca, "_require_cohort", return_value=None),
        patch.object(aca, "reconcile_ledger_from_sessions", return_value=0),
        patch.object(aca, "_response_flags_for", return_value={}),
    ):
        res = asyncio.run(aca.speaking_performance(COHORT_A, authorization="Bearer x"))
    by_id = {r["student_id"]: r for r in res["items"]}
    assert res["stale"] is False
    # assigned kept as-is for everyone
    assert by_id[STU_LEFT_BEFORE]["assigned"] == 1
    assert by_id[STU_LEFT_BEFORE]["missing"] == 0
    assert by_id[STU_LEFT_BEFORE]["student_flags"] == []
    assert by_id[STU_NO_ACC]["assigned"] == 1
    assert by_id[STU_NO_ACC]["missing"] == 0
    assert by_id[STU_NO_ACC]["student_flags"] == []
    assert by_id[STU_LEFT_AFTER]["missing"] == 1
    assert by_id[STU_ACTIVE]["submitted"] == 1

    err_db = _FakeDB(_speaking_tables(), fail_tables={"student_cohort_memberships"})
    with (
        patch.object(aca, "supabase_admin", err_db),
        patch.object(aca, "require_admin", AsyncMock(return_value={"id": "adm"})),
        patch.object(aca, "_require_cohort", return_value=None),
        patch.object(aca, "reconcile_ledger_from_sessions", return_value=0),
        patch.object(aca, "_response_flags_for", return_value={}),
    ):
        res_err = asyncio.run(aca.speaking_performance(COHORT_A, authorization="Bearer x"))
    assert res_err["stale"] is True
    by_err = {r["student_id"]: r for r in res_err["items"]}
    assert by_err[STU_LEFT_BEFORE]["missing"] == 1


def test_cohort_progress_no_account_does_not_add_missing():
    db = _FakeDB({
        "class_assignments": [
            {"id": ASG_1, "cohort_id": COHORT_A, "due_at": DUE_PAST, "status": "published", "skill": "speaking", "content_config": {}},
        ],
        "class_assignment_items": [
            {"id": "i1", "assignment_id": ASG_1, "student_id": STU_NO_ACC, "submitted_at": None},
            {"id": "i2", "assignment_id": ASG_1, "student_id": STU_ACTIVE, "submitted_at": None},
        ],
    })
    with (
        patch.object(cpa, "reconcile_ledger_from_sessions", return_value=0),
        patch.object(cpa, "reconcile_test_attempts", return_value=0),
        patch("services.quiz_service.reconcile_course_items", return_value=0),
        patch("services.listening_blackeye.exclude_tests", lambda _db, q: q),
        patch("services.listening_blackeye.generic_assignments", lambda _db, rows: rows),
    ):
        hw = cpa._homework_punctuality(
            db, COHORT_A, [STU_NO_ACC, STU_ACTIVE], now=NOW.isoformat(),
            unactivated_ids={STU_NO_ACC},
        )
    assert hw[STU_NO_ACC]["assigned"] == 1
    assert hw[STU_NO_ACC]["missing"] == 0
    assert hw[STU_ACTIVE]["missing"] == 1
    assert "student_cohort_memberships" not in db.calls


def test_class_work_filters_left_before_due_after_evidence_and_preserves_other_cohort():
    db = _FakeDB({
        "class_assignment_items": [
            # Left cohort A before due, unsubmitted -> DROP
            {"id": "i_left_drop", "assignment_id": ASG_1, "student_id": STU_LEFT_BEFORE, "submitted_at": None, "state": "assigned"},
            # Left cohort A before due, BUT on-time evidence exists -> KEEP
            {"id": "i_left_ev", "assignment_id": ASG_1, "student_id": STU_LEFT_BEFORE, "submitted_at": None, "state": "assigned"},
            # Left cohort A, active in cohort B, unsubmitted -> KEEP
            {"id": "i_cohort_b", "assignment_id": ASG_2, "student_id": STU_LEFT_BEFORE, "submitted_at": None, "state": "assigned"},
            # Left cohort A AFTER due -> KEEP
            {"id": "i_after", "assignment_id": ASG_1, "student_id": STU_LEFT_AFTER, "submitted_at": None, "state": "assigned"},
        ],
        "class_assignments": [
            {"id": ASG_1, "cohort_id": COHORT_A, "title": "A1", "skill": "speaking", "due_at": DUE_PAST, "status": "published", "content_config": {}},
            {"id": ASG_2, "cohort_id": COHORT_B, "title": "B1", "skill": "speaking", "due_at": DUE_PAST, "status": "published", "content_config": {}},
        ],
        "writing_assignments": [
            # Writing with cohort_id for learner who left before due -> DROP
            {"id": "wa1", "cohort_id": COHORT_A, "student_id": STU_LEFT_BEFORE, "deadline": DUE_PAST, "submitted_at": None, "status": "assigned", "name": "W1"},
        ],
        "cohorts": [
            {"id": COHORT_A, "is_active": True, "archived_at": None},
            {"id": COHORT_B, "is_active": True, "archived_at": None},
        ],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": STU_LEFT_BEFORE, "cohort_id": COHORT_A, "is_active": False, "left_at": LEFT_AT_DUE},
            {"id": "m2", "student_id": STU_LEFT_AFTER, "cohort_id": COHORT_A, "is_active": False, "left_at": LEFT_AFTER},
            {"id": "m3", "student_id": STU_LEFT_BEFORE, "cohort_id": COHORT_B, "is_active": True, "left_at": None},
        ],
    })
    with (
        patch.object(la, "supabase_admin", db),
        patch.object(la, "_evidence_at", return_value={"i_left_ev": datetime.fromisoformat(SUB_ON_TIME)}),
        patch("services.class_assignment_service.test_attempt_handins", return_value={}),
    ):
        work = la.class_work([STU_LEFT_BEFORE, STU_LEFT_AFTER], NOW)

    kept_a = {r["item_id"] for r in work[STU_LEFT_BEFORE]}
    assert "i_left_drop" not in kept_a
    assert "wa:wa1" not in kept_a
    assert "i_left_ev" in kept_a
    assert "i_cohort_b" in kept_a
    assert {r["item_id"] for r in work[STU_LEFT_AFTER]} == {"i_after"}


def test_class_work_propagates_membership_read_error():
    db = _FakeDB({
        "class_assignment_items": [
            {"id": "i1", "assignment_id": ASG_1, "student_id": STU_LEFT_BEFORE, "submitted_at": None, "state": "assigned"},
        ],
        "class_assignments": [
            {"id": ASG_1, "cohort_id": COHORT_A, "title": "A1", "skill": "speaking", "due_at": DUE_PAST, "status": "published", "content_config": {}},
        ],
        "writing_assignments": [],
        "cohorts": [{"id": COHORT_A, "is_active": True, "archived_at": None}],
    }, fail_tables={"student_cohort_memberships"})
    with (
        patch.object(la, "supabase_admin", db),
        patch.object(la, "_evidence_at", return_value={}),
        patch("services.class_assignment_service.test_attempt_handins", return_value={}),
    ):
        with pytest.raises(RuntimeError, match="student_cohort_memberships"):
            la.class_work([STU_LEFT_BEFORE], NOW)


def test_profile_assigned_and_staff_attention_skip_no_account_missing():
    person_no_acc = Person(user=None, student={"id": STU_NO_ACC, "full_name": "C"})
    row = {
        "item_id": "i1", "assignment_id": ASG_1, "cohort_id": COHORT_A, "title": "A1",
        "due_at": DUE_PAST_DT, "submitted_at": None, "unconfirmed": False, "handed_in": False,
    }
    with patch.object(la, "class_work", return_value={STU_NO_ACC: [row]}):
        res = alp.assigned(person_no_acc, now=NOW)
    assert res["missing"] == 0
    assert res["overdue"] == []

    # staff_attention._past_due_work excludes unactivated learner's unsubmitted row
    ctx = sa._Ctx(now=NOW, thresholds={}, cohort_ids=None, viewer_id="adm", hide_test=False)
    db = _FakeDB({
        "class_assignment_items": [
            {"id": "i1", "assignment_id": ASG_1, "student_id": STU_NO_ACC},
            {"id": "i2", "assignment_id": ASG_1, "student_id": STU_ACTIVE},
        ],
        "students": [
            {"id": STU_NO_ACC, "user_id": None},
            {"id": STU_ACTIVE, "user_id": USER_4},
        ],
    })
    with (
        patch.object(sa, "supabase_admin", db),
        patch.object(sa, "_past_due_assignments", return_value=[{"id": ASG_1}]),
        patch.object(sa, "_past_due_writing_assignments", return_value=[]),
        patch.object(la, "class_work", return_value={
            STU_NO_ACC: [row],
            STU_ACTIVE: [{**row, "item_id": "i2"}],
        }),
    ):
        work = sa._past_due_work(ctx)
        overdue = sa.q_assignments_overdue(ctx)
    assert len(work[ASG_1]) == 1
    assert work[ASG_1][0]["item_id"] == "i2"
    assert overdue["count"] == 1
