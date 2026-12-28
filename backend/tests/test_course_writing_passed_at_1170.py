"""Mục 1170 · D-1528 (COURSE-WRITING-PASSED-AT-1) behavioral tests.

Covers cases 1..7, 7b, 7c plus read-only projection (``course_item_handins``)
with pure in-memory fake DB; zero network, zero real AI, zero source regex.
"""

from __future__ import annotations

import copy
from unittest.mock import patch

import pytest

from services.quiz_service import _common as qcom
from services.quiz_service import sentence_lab as qsl
from services.quiz_service import sessions as qss

ASG = "asg-1170"
ITEM = "item-1170"
BANK = "bank-1170"
STU = "stu-1170"
USER = "user-1170"
GRADED_AT = "2026-12-27T01:00:00+00:00"
UPDATED_AT = "2026-12-27T00:50:00+00:00"


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: "_DB", table: str):
        self.db = db
        self.table = table
        self.filters = []
        self.op = "select"
        self.payload = None
        self.cap = None
        self.window = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self.filters.append(lambda r: r.get(col) in allowed)
        return self

    def is_(self, col, val):
        if str(val).lower() == "null":
            self.filters.append(lambda r: r.get(col) is None)
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n):
        self.cap = n
        return self

    def range(self, start, end):
        self.window = (start, end)
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def execute(self):
        if self.op == "select":
            self.db.reads.append(self.table)
            if self.table in self.db.fail_reads:
                raise RuntimeError(f"read failed: {self.table}")
            hit = [r for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
            if self.window is not None:
                s, e = self.window
                hit = hit[s:e + 1]
            if self.cap is not None:
                hit = hit[:self.cap]
            return _Res(copy.deepcopy(hit))

        self.db.writes.append((self.table, self.op))
        if self.db.on_before_update:
            self.db.on_before_update(self.table, self.payload)
        rows = self.db.tables.setdefault(self.table, [])
        hit = [r for r in rows if all(f(r) for f in self.filters)]
        if self.table == "class_assignment_items" and self.db.fail_stamp and "submitted_at" in self.payload:
            raise RuntimeError("stamp failed")
        for r in hit:
            r.update(copy.deepcopy(self.payload))
        self.db.updates.append((self.table, [r.get("id") for r in hit], copy.deepcopy(self.payload)))
        return _Res(copy.deepcopy(hit))


class _DB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_reads: set[str] | None = None):
        self.tables = tables
        self.fail_reads = fail_reads or set()
        self.reads: list[str] = []
        self.writes: list[tuple[str, str]] = []
        self.updates: list[tuple[str, list[str], dict]] = []
        self.fail_stamp = False
        self.on_before_update = None

    def table(self, name: str) -> _Query:
        return _Query(self, name)


def _snap_cfg(counts: dict[str, int], *, pass_pct: int = 70, mode: str = "mastery") -> dict:
    w = round(100 / len(counts), 2)
    return {
        "weight_policy": qcom.COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
        "completion_mode": mode,
        "pass_pct": pass_pct,
        "section_counts": counts,
        "section_weights": {k: w for k in counts},
    }


def _base_tables(
    *,
    content_config: dict | None,
    clean: int,
    total: int = 10,
    questions: list[dict] | None = None,
    items: list[dict] | None = None,
    writing_items: list[dict] | None = None,
) -> dict[str, list[dict]]:
    if questions is None:
        questions = [{"bank_id": BANK, "qid": "w1", "type": "writing"}]
    if items is None:
        items = [{
            "id": ITEM, "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "mastery": {}, "updated_at": UPDATED_AT,
        }]
    if writing_items is None:
        writing_items = [{"qid": "w1", "ok": True}]
    return {
        "class_assignments": [{
            "id": ASG, "content_id": BANK, "skill": "course",
            "content_config": content_config if content_config is not None else {},
        }],
        "class_assignment_items": items,
        "quiz_questions": questions,
        "quiz_banks": [{"id": BANK, "meta": {}}],
        "course_pronunciation_sets": [],
        "course_writing_submissions": [{
            "id": "w-sub-1", "class_assignment_item_id": ITEM,
            "total": total, "clean": clean, "duration_sec": 120,
            "graded_at": GRADED_AT, "attempt_no": 1, "items": writing_items,
        }],
        "quiz_sessions": [],
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
    }


def test_case_1_writing_only_passing_writes_passed_at_and_second_sweep_is_noop():
    db = _DB(_base_tables(content_config=_snap_cfg({"writing": 10}), clean=9))
    assert qss.reconcile_course_items(db, [ASG]) == 1
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] == GRADED_AT
    assert row["passed_at"] == GRADED_AT
    assert row["score"] == 90.0
    assert row["artifact_kind"] == "course_writing" and row["artifact_id"] == "w-sub-1"
    attempt = row["mastery"]["attempts"][-1]
    assert attempt["completed"] is True and attempt["next_action"] == "passed"
    assert attempt["sections"]["writing"]["completed"] is True
    # Snapshot present -> live bank shape tables must not be read.
    assert "quiz_questions" not in db.reads and "quiz_banks" not in db.reads

    # Second sweep: zero writes.
    writes_before = len(db.writes)
    assert qss.reconcile_course_items(db, [ASG]) == 0
    assert len(db.writes) == writes_before


def test_case_2_writing_only_failing_records_verdict_without_submitting_and_allows_retry():
    db = _DB(_base_tables(content_config=_snap_cfg({"writing": 10}), clean=4))
    assert qss.reconcile_course_items(db, [ASG]) == 0
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] is None
    assert row["passed_at"] is None
    assert row["score"] == 40.0
    attempt = row["mastery"]["attempts"][-1]
    assert attempt["completed"] is True and attempt["next_action"] == "retry_full"
    assert attempt["sections"]["writing"]["completed"] is True

    # Read-only projection must NOT report failing item as submitted.
    ro_db = _DB(_base_tables(content_config=_snap_cfg({"writing": 10}), clean=4))
    handins, stale = qss.course_item_handins(
        ro_db, [ASG], copy.deepcopy(ro_db.tables["class_assignment_items"]), student_id=STU,
    )
    assert handins == {} and stale is False and ro_db.writes == []

    # Second sweep: zero writes.
    writes_before = len(db.writes)
    assert qss.reconcile_course_items(db, [ASG]) == 0
    assert len(db.writes) == writes_before

    # Learner can open a full retry via the real begin_course_full_retry.
    item_for_retry = {**row, "completion_mode": "mastery", "pass_pct": 70, "due_at": None, "status": "published"}
    with patch.object(qsl, "supabase_admin", db), \
         patch.object(qsl, "_assignment_item_for", return_value=item_for_retry):
        out = qsl.begin_course_full_retry(user_id=USER, bank_id=BANK, assignment_item_id=ITEM)
    assert out["attempt_no"] == 2


def test_case_3_single_attempt_failing_submits_without_passed_at():
    db = _DB(_base_tables(
        content_config=_snap_cfg({"writing": 10}, mode="single_attempt"),
        clean=4,
    ))
    assert qss.reconcile_course_items(db, [ASG]) == 1
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] == GRADED_AT
    assert row["passed_at"] is None
    assert row["score"] == 40.0


def test_case_4_verdict_written_then_stamp_fails_next_sweep_finishes_with_same_time():
    db = _DB(_base_tables(content_config=_snap_cfg({"writing": 10}), clean=9))
    db.fail_stamp = True
    with pytest.raises(qss.ReconcileIncomplete):
        qss.reconcile_course_items(db, [ASG])
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] is None
    assert row["passed_at"] == GRADED_AT

    db.fail_stamp = False
    assert qss.reconcile_course_items(db, [ASG]) == 1
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] == GRADED_AT
    assert row["passed_at"] == GRADED_AT


def test_case_5_multisection_complete_and_failing_writes_verdict_without_submitting():
    tables = _base_tables(
        content_config=_snap_cfg({"reading": 5, "writing": 10}),
        clean=3,
    )
    tables["course_section_submissions"] = [{
        "id": "rs-1", "class_assignment_item_id": ITEM, "section": "reading",
        "total": 5, "correct": 2, "score": 40.0, "duration_sec": 60,
        "submitted_at": "2026-12-27T00:55:00+00:00", "attempt_no": 1,
    }]
    db = _DB(tables)
    assert qss.reconcile_course_items(db, [ASG]) == 0
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] is None and row["passed_at"] is None
    assert row["mastery"]["attempts"][-1]["completed"] is True
    assert row["mastery"]["attempts"][-1]["next_action"] == "retry_full"

    # Read-only must NOT report submitted for failing multisection attempt.
    ro_db = _DB(copy.deepcopy(tables))
    handins, stale = qss.course_item_handins(
        ro_db, [ASG], copy.deepcopy(ro_db.tables["class_assignment_items"]), student_id=STU,
    )
    assert handins == {} and stale is False and ro_db.writes == []


def test_case_6_ungraded_writing_item_is_untouched():
    db = _DB(_base_tables(
        content_config=_snap_cfg({"writing": 10}),
        clean=9,
        writing_items=[{"qid": "w1", "ok": None}],
    ))
    assert qss.reconcile_course_items(db, [ASG]) == 0
    assert db.writes == []


def test_case_7_bank_reloaded_without_writing_differs_by_snapshot():
    # Without snapshot and live bank has only quiz -> legacy path still submits.
    db_legacy = _DB(_base_tables(
        content_config={},
        clean=4,
        questions=[{"bank_id": BANK, "qid": "q1", "type": "mcq"}],
    ))
    assert qss.reconcile_course_items(db_legacy, [ASG]) == 1
    assert db_legacy.tables["class_assignment_items"][0]["submitted_at"] == GRADED_AT

    # With snapshot ["writing"] and live bank reloaded to quiz-only -> uses snapshot, 4/10 NOT submitted.
    db_snap = _DB(_base_tables(
        content_config=_snap_cfg({"writing": 10}),
        clean=4,
        questions=[{"bank_id": BANK, "qid": "q1", "type": "mcq"}],
    ))
    assert qss.reconcile_course_items(db_snap, [ASG]) == 0
    assert db_snap.tables["class_assignment_items"][0]["submitted_at"] is None
    assert db_snap.tables["class_assignment_items"][0]["mastery"]["attempts"][-1]["next_action"] == "retry_full"
    assert "quiz_questions" not in db_snap.reads


def test_case_7b_no_snapshot_shape_read_failure_skips_and_reports_hurt():
    db = _DB(_base_tables(content_config={}, clean=4), fail_reads={"quiz_questions"})
    with pytest.raises(qss.ReconcileIncomplete):
        qss.reconcile_course_items(db, [ASG])
    assert db.writes == []
    assert db.tables["class_assignment_items"][0]["submitted_at"] is None

    # Next sweep succeeds and records failing verdict without submitting.
    db.fail_reads.clear()
    assert qss.reconcile_course_items(db, [ASG]) == 0
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] is None
    assert row["mastery"]["attempts"][-1]["next_action"] == "retry_full"


def test_case_7c_updated_at_changed_during_sweep_writes_zero_rows():
    db = _DB(_base_tables(content_config=_snap_cfg({"writing": 10}), clean=9))

    def _concurrent_retry(table, _payload):
        if table == "class_assignment_items":
            db.tables["class_assignment_items"][0]["updated_at"] = "2026-12-27T01:05:00+00:00"
            db.on_before_update = None

    db.on_before_update = _concurrent_retry
    assert qss.reconcile_course_items(db, [ASG]) == 0
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] is None
    assert row["passed_at"] is None
    assert db.updates == [("class_assignment_items", [], db.updates[0][2])]


def test_read_only_course_item_handins_returns_passing_writing_only_without_writes():
    db = _DB(_base_tables(content_config=_snap_cfg({"writing": 10}), clean=9))
    handins, stale = qss.course_item_handins(
        db, [ASG], copy.deepcopy(db.tables["class_assignment_items"]), student_id=STU,
    )
    assert stale is False and db.writes == []
    assert ITEM in handins
    assert handins[ITEM]["submitted_at"] == GRADED_AT
    assert handins[ITEM]["score"] == 90.0
