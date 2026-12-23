"""Tests for mục 641 (D-769): class Listening/Reading question-summary service and route."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from routers import admin_class_assignments as aca
from services.class_question_summary import BLANK_ANSWER_LABEL, summarize_questions


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


# ── Pure summarize_questions tests ───────────────────────────────────────────


def test_summarize_zero_and_single_submission():
    assert summarize_questions([]) == {"submitted": 0, "partial": False, "questions": []}

    one = summarize_questions([
        [
            {"q_num": 1, "correct": True, "user_answer": "cat", "expected": "cat"},
            {"q_num": 2, "correct": False, "user_answer": "dogs", "expected": "dog"},
        ]
    ], question_types={2: "form_completion"})
    assert one["submitted"] == 1
    assert one["partial"] is False
    assert one["questions"] == [{
        "q_num": 2,
        "question_type": "form_completion",
        "wrong": 1,
        "answered": 1,
        "wrong_rate": 1.0,
        "expected": "dog",
        "common_wrong": [],  # appears only once (< 2)
    }]


def test_summarize_common_wrong_blank_self_check_truncation_and_partial():
    long_wrong = "a" * 60
    out = summarize_questions([
        [
            {"q_num": 14, "correct": False, "user_answer": "  Fiveteen ", "expected": "fifteen"},
            {"q_num": 15, "correct": False, "user_answer": "", "expected": "north"},
            {"q_num": 16, "correct": None, "self_check": True, "user_answer": "x", "expected": "y"},
            {"q_num": 17, "correct": False, "user_answer": "solo-typo", "expected": "right"},
            {"q_num": 18, "correct": False, "user_answer": long_wrong, "expected": "short"},
            {"idx": 0, "expected_idx": 1, "correct": False},  # drill row lacking q_num
        ],
        [
            {"q_num": 14, "correct": False, "user_answer": "fiveteen", "expected": "fifteen"},
            {"q_num": 15, "correct": False, "user_answer": "   ", "expected": "north"},
            {"q_num": 18, "correct": False, "user_answer": long_wrong, "expected": "short"},
        ],
        [
            {"q_num": 14, "correct": True, "user_answer": "fifteen", "expected": "fifteen"},
            {"q_num": 15, "correct": True, "user_answer": "north", "expected": "north"},
            {"q_num": 18, "correct": True, "user_answer": "short", "expected": "short"},
        ],
    ], question_types={14: "notes_completion", 15: "mcq_single"})

    assert out["submitted"] == 3
    assert out["partial"] is True  # drill row without q_num
    by_q = {q["q_num"]: q for q in out["questions"]}
    assert 16 not in by_q  # self_check omitted
    assert by_q[14]["wrong"] == 2 and by_q[14]["answered"] == 3
    assert by_q[14]["common_wrong"] == ["fiveteen"]
    assert by_q[15]["common_wrong"] == [BLANK_ANSWER_LABEL]
    assert by_q[17]["common_wrong"] == []  # single occurrence hidden
    assert by_q[18]["common_wrong"] == ["a" * 40]  # truncated to 40 chars


def test_summarize_mixed_reading_listening_and_top_10_stable_order():
    attempts = [
        [
            # Reading shape (extra skill_tag / passage_order)
            {"q_num": i, "correct": i != 12, "user_answer": "bad", "expected": "good",
             "skill_tag": "inference", "passage_order": 1}
            for i in range(1, 13)
        ],
        [
            # Listening shape (extra trap_mechanisms)
            {"q_num": i, "correct": False, "user_answer": "bad", "expected": "good",
             "trap_mechanisms": ["distractor"]}
            for i in range(1, 13)
        ],
    ]
    out = summarize_questions(attempts)
    assert len(out["questions"]) == 10
    # Q12 is 2/2 wrong (1.0), then Q1..Q9 are 1/2 wrong (0.5) sorted ascending by q_num.
    assert [q["q_num"] for q in out["questions"]] == [12, 1, 2, 3, 4, 5, 6, 7, 8, 9]


# ── Route tests ──────────────────────────────────────────────────────────────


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
        self._limit: int | None = None
        self.not_ = _NotProxy(self)

    def select(self, *_a, **_k): return self
    def order(self, *_a, **_k): return self

    def limit(self, n: int):
        self._limit = n
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in_", col, set(vals)))
        return self

    def or_(self, *_a, **_k):
        return self

    def execute(self):
        self._db.thread_ids.append(threading.get_ident())
        self._db.tables_read.append(self._table)
        if self._table in self._db.fail:
            raise RuntimeError(f"boom {self._table}")
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "in_":
                rows = [r for r in rows if r.get(col) in val]
            elif kind == "not.is" and val == "null":
                rows = [r for r in rows if r.get(col) is not None]
        rows.sort(key=lambda r: str(r.get("id") or ""))
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        elif self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows)


class _DB:
    def __init__(self, **tables):
        self.tables = tables
        self.fail: set[str] = set()
        self.thread_ids: list[int] = []
        self.tables_read: list[str] = []

    def table(self, name: str):
        return _Query(self, name)


def _allow_admin(monkeypatch):
    async def _ok(_authz):
        return {"id": "admin-1"}

    monkeypatch.setattr(aca, "require_admin", _ok)


def test_route_rejects_non_admin_and_mismatched_cohort(monkeypatch):
    async def _deny(_authz):
        raise HTTPException(403, "Forbidden")

    monkeypatch.setattr(aca, "require_admin", _deny)
    with pytest.raises(HTTPException) as exc:
        _run(aca.assignment_question_summary("c-1", "a-1", authorization="Bearer x"))
    assert exc.value.status_code == 403

    _allow_admin(monkeypatch)
    db = _DB(
        cohorts=[{"id": "c-1"}],
        class_assignments=[{"id": "a-other", "cohort_id": "c-2", "skill": "listening"}],
    )
    monkeypatch.setattr(aca, "supabase_admin", db)
    with pytest.raises(HTTPException) as exc2:
        _run(aca.assignment_question_summary("c-1", "a-other", authorization="Bearer x"))
    assert exc2.value.status_code == 404


def test_route_returns_unsupported_for_speaking(monkeypatch):
    _allow_admin(monkeypatch)
    db = _DB(
        cohorts=[{"id": "c-1"}],
        class_assignments=[{"id": "a-spk", "cohort_id": "c-1", "skill": "speaking"}],
    )
    monkeypatch.setattr(aca, "supabase_admin", db)
    out = _run(aca.assignment_question_summary("c-1", "a-spk", authorization="Bearer x"))
    assert out == {"supported": False, "submitted": 0, "partial": False, "questions": []}


def test_route_uses_artifact_id_excludes_left_and_returned_and_runs_in_threadpool(monkeypatch):
    _allow_admin(monkeypatch)
    db = _DB(
        cohorts=[{"id": "c-1"}],
        class_assignments=[{"id": "a-lis", "cohort_id": "c-1", "skill": "listening"}],
        class_assignment_items=[
            # Student 1: ledger points to att-1 (NOT newer att-1-retake)
            {"id": "i1", "assignment_id": "a-lis", "student_id": "s1",
             "artifact_kind": "listening_attempt", "artifact_id": "att-1",
             "submitted_at": "2026-12-20T00:00:00Z", "state": "submitted"},
            # Student 2: departed learner -> excluded
            {"id": "i2", "assignment_id": "a-lis", "student_id": "s2-left",
             "artifact_kind": "listening_attempt", "artifact_id": "att-2-left",
             "submitted_at": "2026-12-20T00:00:00Z", "state": "submitted"},
            # Student 3: returned item (score_cleared) -> excluded
            {"id": "i3", "assignment_id": "a-lis", "student_id": "s3-returned",
             "artifact_kind": "listening_attempt", "artifact_id": None,
             "submitted_at": None, "state": "opened"},
            # Student 4: active item with drill row missing q_num -> partial=True
            {"id": "i4", "assignment_id": "a-lis", "student_id": "s4",
             "artifact_kind": "listening_attempt", "artifact_id": "att-4",
             "submitted_at": "2026-12-20T00:00:00Z", "state": "submitted"},
        ],
        student_cohort_memberships=[
            {"id": "m2", "student_id": "s2-left", "cohort_id": "c-1",
             "is_active": False, "left_at": "2026-12-21T00:00:00Z"},
        ],
        listening_test_attempts=[
            {"id": "att-1", "test_id": "t-1", "grading_details": [
                {"q_num": 14, "correct": False, "user_answer": "fiveteen", "expected": "fifteen"},
            ]},
            {"id": "att-1-retake", "test_id": "t-1", "grading_details": [
                {"q_num": 14, "correct": True, "user_answer": "fifteen", "expected": "fifteen"},
            ]},
            {"id": "att-2-left", "test_id": "t-1", "grading_details": [
                {"q_num": 1, "correct": False, "user_answer": "left-only", "expected": "ok"},
            ]},
            {"id": "att-4", "test_id": "t-1", "grading_details": [
                {"q_num": 14, "correct": False, "user_answer": "fiveteen", "expected": "fifteen"},
                {"idx": 0, "expected_idx": 2, "correct": False},
            ]},
        ],
        listening_content=[{"id": "sec-1", "test_id": "t-1"}],
        listening_exercises=[{"id": "ex-1", "content_id": "sec-1", "payload": {
            "template_kind": "form_completion",
            "questions": [{"q_num": 14}],
        }}],
    )
    monkeypatch.setattr(aca, "supabase_admin", db)

    loop_thread_id = None

    async def _invoke():
        nonlocal loop_thread_id
        loop_thread_id = threading.get_ident()
        return await aca.assignment_question_summary("c-1", "a-lis", authorization="Bearer x")

    out = _run(_invoke())

    assert out["supported"] is True
    assert out["submitted"] == 2
    assert out["partial"] is True
    assert out["questions"] == [{
        "q_num": 14,
        "question_type": "form_completion",
        "wrong": 2,
        "answered": 2,
        "wrong_rate": 1.0,
        "expected": "fifteen",
        "common_wrong": ["fiveteen"],
    }]
    # Proof that DB reads executed on a worker thread (via run_in_threadpool), not the event loop.
    assert db.thread_ids and all(tid != loop_thread_id for tid in db.thread_ids)


def test_route_reading_question_type_failure_leaves_type_blank(monkeypatch):
    _allow_admin(monkeypatch)
    db = _DB(
        cohorts=[{"id": "c-1"}],
        class_assignments=[{"id": "a-rd", "cohort_id": "c-1", "skill": "reading"}],
        class_assignment_items=[
            {"id": "i1", "assignment_id": "a-rd", "student_id": "s1",
             "artifact_kind": "reading_attempt", "artifact_id": "att-r1",
             "submitted_at": "2026-12-20T00:00:00Z", "state": "submitted"},
        ],
        student_cohort_memberships=[],
        reading_test_attempts=[
            {"id": "att-r1", "test_id": "rt-1", "grading_details": [
                {"q_num": 5, "correct": False, "user_answer": "FALSE", "expected": "TRUE"},
            ]},
        ],
    )
    db.fail.add("reading_passages")
    monkeypatch.setattr(aca, "supabase_admin", db)

    out = _run(aca.assignment_question_summary("c-1", "a-rd", authorization="Bearer x"))
    assert out["supported"] is True
    assert out["submitted"] == 1
    assert out["partial"] is False
    assert out["questions"][0]["q_num"] == 5
    assert out["questions"][0]["question_type"] is None
