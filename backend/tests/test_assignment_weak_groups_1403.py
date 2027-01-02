"""Behavioral tests for item 1403 (D-1864): assignment weak-groups API & shared helper.

Zero source-reading assertions. All learner/class IDs and names are synthetic.
"""

from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import admin_class_assignments as aca
from services import class_membership_service as cms
from services import quiz_service as qs


class _FakeQuery:
    """In-memory PostgREST-like query with column projection, ordering, and 1000-row cap."""

    def __init__(self, rows: list[dict], cols: str = "*"):
        self._rows = list(rows)
        self._cols = cols

    def eq(self, col: str, val):
        return _FakeQuery([r for r in self._rows if r.get(col) == val], self._cols)

    def in_(self, col: str, vals):
        allowed = set(vals)
        return _FakeQuery([r for r in self._rows if r.get(col) in allowed], self._cols)

    def order(self, col: str, **_kwargs):
        return _FakeQuery(
            sorted(self._rows, key=lambda r: (r.get(col) is None, str(r.get(col) or ""))),
            self._cols,
        )

    def limit(self, n: int):
        return _FakeQuery(self._rows[:n], self._cols)

    def range(self, start: int, end: int):
        return _FakeQuery(self._rows[start:end + 1], self._cols)

    def execute(self):
        # PostgREST caps un-paged responses at 1000 rows; our fake mirrors that
        # so missing pagination fails loudly in tests.
        sliced = self._rows[:1000]
        if not self._cols or "*" in self._cols:
            data = [dict(r) for r in sliced]
        else:
            want = [c.strip() for c in self._cols.replace("\n", " ").split(",") if c.strip()]
            data = [{k: r.get(k) for k in want} for r in sliced]
        return type("Resp", (), {"data": data, "count": len(self._rows)})()


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: set[str] | None = None):
        self.tables = tables
        self.fail_tables = set(fail_tables or ())
        self.calls: list[tuple[str, str]] = []

    def table(self, name: str):
        if name in self.fail_tables:
            raise RuntimeError(f"boom on {name}")
        rows = self.tables.get(name, [])

        class _Table:
            def select(_self, cols: str = "*", **_kwargs):
                self.calls.append((name, cols))
                return _FakeQuery(rows, cols)

            def update(_self, *_a, **_k):
                raise AssertionError(f"weak-groups/attempt-report must never update {name}")

            def insert(_self, *_a, **_k):
                raise AssertionError(f"weak-groups/attempt-report must never insert {name}")

            def upsert(_self, *_a, **_k):
                raise AssertionError(f"weak-groups/attempt-report must never upsert {name}")

            def delete(_self, *_a, **_k):
                raise AssertionError(f"weak-groups/attempt-report must never delete {name}")

        return _Table()


class _FixedDateTime(datetime):
    @classmethod
    def now(cls, tz=None):
        fixed = datetime(2026, 9, 1, 12, 0, 0, tzinfo=timezone.utc)
        return fixed if tz is None else fixed.astimezone(tz)


def _base_course_assignment(
    asg_id: str = "asg-1",
    cohort_id: str = "coh-1",
    bank_id: str = "bank-1",
    content_config: dict | None = None,
) -> dict:
    return {
        "id": asg_id,
        "cohort_id": cohort_id,
        "skill": "course",
        "content_id": bank_id,
        "content_config": content_config if content_config is not None else {"pass_pct": 75},
    }


def _build_snapshot_tables() -> dict[str, list[dict]]:
    return {
        "class_assignments": [
            _base_course_assignment("asg-1", "coh-1", "bank-1"),
            _base_course_assignment("asg-2", "coh-1", "bank-1"),
        ],
        "class_assignment_items": [
            {
                "id": "it-1",
                "assignment_id": "asg-1",
                "student_id": "st-1",
                "passed_at": "2026-08-31T10:00:00Z",
                "score": 80,
                "mastery": {
                    "attempts": [{
                        "phase": "run", "pct": 80, "completed": True,
                        "next_action": "passed", "sessions": ["s-1"],
                    }],
                },
            },
            {"id": "it-2", "assignment_id": "asg-1", "student_id": "st-2", "passed_at": None, "score": None, "mastery": None},
            {"id": "it-3", "assignment_id": "asg-1", "student_id": "st-3", "passed_at": None, "score": None, "mastery": None},
            {"id": "it-4", "assignment_id": "asg-1", "student_id": "st-4", "passed_at": None, "score": None, "mastery": None},
            {"id": "it-5", "assignment_id": "asg-1", "student_id": "st-left", "passed_at": None, "score": None, "mastery": None},
            {"id": "it-6", "assignment_id": "asg-1", "student_id": "st-noacct", "passed_at": None, "score": None, "mastery": None},
            {"id": "it-other", "assignment_id": "asg-2", "student_id": "st-other", "passed_at": None, "score": None, "mastery": None},
        ],
        "students": [
            {"id": "st-1", "user_id": "u-1"},
            {"id": "st-2", "user_id": "u-2"},
            {"id": "st-3", "user_id": "u-3"},
            {"id": "st-4", "user_id": "u-4"},
            {"id": "st-left", "user_id": "u-left"},
            {"id": "st-noacct", "user_id": None},
            {"id": "st-other", "user_id": "u-other"},
        ],
        "quiz_sessions": [
            {"id": "s-1", "bank_id": "bank-1", "user_id": "u-1", "class_assignment_item_id": "it-1", "kind": "run", "started_at": "2026-08-31T09:00:00Z", "ended_at": "2026-08-31T09:10:00Z", "duration_sec": 600, "total_questions": 3, "total_correct": 2, "accuracy": 0.67},
            {"id": "s-2", "bank_id": "bank-1", "user_id": "u-2", "class_assignment_item_id": "it-2", "kind": "run", "started_at": "2026-08-30T08:00:00Z", "ended_at": None, "duration_sec": 0, "total_questions": 0, "total_correct": 0, "accuracy": 0},
            {"id": "s-3", "bank_id": "bank-1", "user_id": "u-3", "class_assignment_item_id": "it-3", "kind": "run", "started_at": "2026-09-01T11:00:00Z", "ended_at": None, "duration_sec": 0, "total_questions": 0, "total_correct": 0, "accuracy": 0},
            {"id": "s-3-empty", "bank_id": "bank-1", "user_id": "u-3", "class_assignment_item_id": "it-3", "kind": "run", "started_at": "2026-09-01T11:30:00Z", "ended_at": None, "duration_sec": 0, "total_questions": 0, "total_correct": 0, "accuracy": 0},
            {"id": "s-1-retake", "bank_id": "bank-1", "user_id": "u-1", "class_assignment_item_id": "it-1", "kind": "retake", "started_at": "2026-08-31T10:30:00Z", "ended_at": "2026-08-31T10:35:00Z", "duration_sec": 300, "total_questions": 2, "total_correct": 0, "accuracy": 0},
            {"id": "s-left", "bank_id": "bank-1", "user_id": "u-left", "class_assignment_item_id": "it-5", "kind": "run", "started_at": "2026-08-31T09:00:00Z", "ended_at": "2026-08-31T09:05:00Z", "duration_sec": 300, "total_questions": 1, "total_correct": 0, "accuracy": 0},
            {"id": "s-other", "bank_id": "bank-1", "user_id": "u-other", "class_assignment_item_id": "it-other", "kind": "run", "started_at": "2026-08-31T09:00:00Z", "ended_at": "2026-08-31T09:05:00Z", "duration_sec": 300, "total_questions": 1, "total_correct": 0, "accuracy": 0},
            {"id": "s-removed", "bank_id": "bank-1", "user_id": "u-removed", "class_assignment_item_id": "it-4", "kind": "run", "started_at": "2026-08-31T09:00:00Z", "ended_at": "2026-08-31T09:05:00Z", "duration_sec": 300, "total_questions": 1, "total_correct": 1, "accuracy": 1},
        ],
        "quiz_questions": [
            {"id": "row-1", "bank_id": "bank-1", "qid": "Q1", "type": "mcq", "subtype": "A1", "skill": "THI", "item_key": "present-simple", "prompt": "She ___.", "options": ["go", "goes"], "answer": 1, "explain": "e1", "why_wrong": {"0": "w0"}, "counts_toward_mastery": True, "order": 1},
            {"id": "row-2", "bank_id": "bank-1", "qid": "Q2", "type": "mcq", "subtype": "B2", "skill": "B", "item_key": "articles", "prompt": "___ apple", "options": ["a", "an"], "answer": 1, "explain": "e2", "why_wrong": {"0": "w1"}, "counts_toward_mastery": True, "order": 2},
            {"id": "row-3", "bank_id": "bank-1", "qid": "Q3", "type": "mcq", "subtype": "C1", "skill": "", "item_key": "prepositions", "prompt": "___ Monday", "options": ["in", "on"], "answer": 1, "explain": "e3", "why_wrong": {"0": "w2"}, "counts_toward_mastery": True, "order": 3},
            {"id": "row-4", "bank_id": "bank-1", "qid": "W1", "type": "writing", "subtype": "E1", "skill": "TU-LUAN", "item_key": "essay", "prompt": "Write.", "options": [], "answer": None, "counts_toward_mastery": False, "order": 4},
        ],
        "quiz_attempts": [
            {"id": "a1", "session_id": "s-1", "qid": "Q1", "item_key": "fake-key", "answer_given": " 01 ", "is_correct": False, "response_time_ms": 12000, "created_at": "2026-08-31T09:02:00Z"},
            {"id": "a2", "session_id": "s-1", "qid": "Q1", "item_key": "fake-key", "answer_given": "0", "is_correct": True, "response_time_ms": 5000, "created_at": "2026-08-31T09:04:00Z"},
            {"id": "a3", "session_id": "s-1", "qid": "Q2", "item_key": "articles", "answer_given": "0", "is_correct": True, "response_time_ms": 200000, "created_at": "2026-08-31T09:03:00Z"},
            {"id": "a4", "session_id": "s-1", "qid": "W1", "item_key": "essay", "answer_given": "hello", "is_correct": True, "response_time_ms": 15000, "created_at": "2026-08-31T09:05:00Z"},
            {"id": "a5", "session_id": "s-1", "qid": "OLD-Q", "item_key": "old", "answer_given": "0", "is_correct": False, "response_time_ms": 10000, "created_at": "2026-08-31T09:06:00Z"},
            {"id": "a6", "session_id": "s-2", "qid": "Q1", "item_key": "present-simple", "answer_given": "0", "is_correct": False, "response_time_ms": 8000, "created_at": "2026-08-30T08:02:00Z"},
            {"id": "a7", "session_id": "s-3", "qid": "Q1", "item_key": "present-simple", "answer_given": "0", "is_correct": False, "response_time_ms": 6000, "created_at": "2026-09-01T11:02:00Z"},
            {"id": "a8", "session_id": "s-left", "qid": "Q2", "item_key": "articles", "answer_given": "0", "is_correct": False, "response_time_ms": 9000, "created_at": "2026-08-31T09:02:00Z"},
            {"id": "a9", "session_id": "s-1-retake", "qid": "Q3", "item_key": "prepositions", "answer_given": "0", "is_correct": False, "response_time_ms": 3000, "created_at": "2026-08-31T10:31:00Z"},
            {"id": "a10", "session_id": "s-other", "qid": "Q3", "item_key": "prepositions", "answer_given": "0", "is_correct": False, "response_time_ms": 3000, "created_at": "2026-08-31T09:01:00Z"},
            {"id": "a11", "session_id": "s-removed", "qid": "Q3", "item_key": "prepositions", "answer_given": "1", "is_correct": True, "response_time_ms": 4000, "created_at": "2026-08-31T09:01:00Z"},
        ],
        "course_writing_submissions": [],
    }


def _make_client(db: _FakeDB, *, admin: bool = True) -> TestClient:
    app = FastAPI()
    app.include_router(aca.router)

    async def _fake_require_admin(authorization=None):
        if not admin:
            raise HTTPException(403, "Admin only")
        return {"id": "admin-1", "email": "admin@example.test"}

    app.state._db = db
    app.state._require_admin = _fake_require_admin
    return TestClient(app)


def test_shared_helper_does_not_mutate_attempt_rows():
    shared_attempt = {
        "id": "a1",
        "session_id": "s1",
        "qid": "Q1",
        "item_key": "k",
        "answer_given": "01",
        "is_correct": False,  # intentionally wrong client flag
        "response_time_ms": 5000,
        "created_at": "2026-08-31T09:00:00Z",
    }
    db = _FakeDB({
        "quiz_sessions": [{
            "id": "s1", "bank_id": "bank-1", "user_id": "u1",
            "class_assignment_item_id": "it-1", "kind": "run", "ended_at": "2026-08-31T09:10:00Z",
        }],
        "quiz_attempts": [shared_attempt],
        "quiz_questions": [{
            "id": "q1", "bank_id": "bank-1", "qid": "Q1", "type": "mcq",
            "answer": 1, "item_key": "k", "counts_toward_mastery": True,
        }],
    })
    with patch.object(qs, "supabase_admin", db):
        loaded = qs._load_course_first_attempts(bank_id="bank-1", item_ids={"it-1"})

    assert loaded["first_attempts"][0]["is_correct"] is True
    assert shared_attempt["is_correct"] is False


def test_attempt_report_keeps_left_students_and_matches_pre_refactor_contract():
    db = _FakeDB(_build_snapshot_tables())
    with patch.object(qs, "supabase_admin", db), \
         patch("services.quiz_service.analytics.datetime", _FixedDateTime), \
         patch.object(cms, "left_memberships_for_cohort", return_value={"st-left": "2026-08-31T11:00:00Z"}):
        report = qs.course_attempt_report(bank_id="bank-1", assignment_id="asg-1")
        weak = qs.course_assignment_weak_groups(
            cohort_id="coh-1",
            assignment_id="asg-1",
            bank_id="bank-1",
            assignment=_base_course_assignment(),
            by="skill",
        )

    assert report["stale"] is False
    assert report["stages_total"] == 1
    assert report["writing_total"] == 1
    assert [a["axis"] for a in report["axes"]] == ["present-simple", "articles"]
    assert [(a["wrong"], a["attempted"], a["sample_low"]) for a in report["axes"]] == [
        (2, 3, False),
        (2, 2, True),
    ]
    by_sid = {(s["student_id"], s["user_id"]): s for s in report["students"]}
    assert by_sid[("st-left", "u-left")]["questions"] == 1  # attempt-report still counts left student
    assert by_sid[("st-1", "u-1")]["state"] == "done"
    assert by_sid[("st-1", "u-1")]["correct"] == 1
    assert by_sid[("st-1", "u-1")]["questions"] == 2
    assert by_sid[("st-1", "u-1")]["idle_sec"] == 20
    assert by_sid[("st-2", "u-2")]["state"] == "stalled"
    assert by_sid[("st-3", "u-3")]["state"] == "doing"
    assert by_sid[("st-4", "u-4")]["state"] == "untouched"
    assert by_sid[("st-noacct", None)]["state"] == "untouched"
    assert by_sid[(None, "u-removed")]["correct"] == 1

    # weak-groups excludes st-left, drops OLD-Q, excludes W1 writing, groups B & "" -> Chưa gắn nhóm
    assert weak["stale"] is False
    assert weak["applicable"] is True
    assert weak["excluded_left_count"] == 1
    assert weak["dropped"] == 1
    assert weak["excluded_essay_questions"] == 1
    gmap = {g["key"]: g for g in weak["groups"]}
    assert set(gmap) == {"THI", "Chưa gắn nhóm"}
    assert gmap["THI"]["attempts"] == 3
    assert gmap["THI"]["wrong"] == 2
    assert gmap["THI"]["student_count"] == 3
    assert gmap["THI"]["sample_low"] is False
    assert gmap["Chưa gắn nhóm"]["ungrouped"] is True
    assert gmap["Chưa gắn nhóm"]["question_count"] == 2
    # u-left's wrong answer on Q2 is excluded; only u-1's wrong answer on Q2 remains
    assert gmap["Chưa gắn nhóm"]["wrong"] == 1
    assert gmap["Chưa gắn nhóm"]["attempts"] == 2


def test_returns_all_17_groups_including_zero_error_and_zero_attempt_groups():
    questions = [
        {
            "id": f"row-{i}", "bank_id": "bank-1", "qid": f"Q{i:02d}",
            "type": "mcq", "subtype": f"S{i:02d}", "skill": f"GROUP-{i:02d}",
            "prompt": f"Prompt {i}", "options": ["opt0", "opt1", "opt2"],
            "answer": 1, "explain": f"Explain {i}",
            "why_wrong": {"0": f"Trap0-{i}", "2": f"Trap2-{i}"},
            "counts_toward_mastery": True, "order": i,
        }
        for i in range(1, 18)
    ]
    tables = {
        "class_assignment_items": [
            {"id": f"it-{u}", "assignment_id": "asg-1", "student_id": f"st-{u}"}
            for u in range(1, 4)
        ],
        "students": [{"id": f"st-{u}", "user_id": f"u-{u}"} for u in range(1, 4)],
        "quiz_sessions": [
            {"id": f"s-{u}", "bank_id": "bank-1", "user_id": f"u-{u}",
             "class_assignment_item_id": f"it-{u}", "kind": "run", "ended_at": "2026-08-31T09:10:00Z"}
            for u in range(1, 4)
        ],
        "quiz_questions": questions,
        "quiz_attempts": [
            # Only GROUP-01 has errors; GROUP-02 has 0 errors; GROUP-03..17 have 0 attempts
            {"id": "a1", "session_id": "s-1", "qid": "Q01", "answer_given": "0", "is_correct": True, "created_at": "2026-08-31T09:01:00Z"},
            {"id": "a2", "session_id": "s-2", "qid": "Q01", "answer_given": "0", "is_correct": True, "created_at": "2026-08-31T09:01:00Z"},
            {"id": "a3", "session_id": "s-3", "qid": "Q01", "answer_given": "1", "is_correct": False, "created_at": "2026-08-31T09:01:00Z"},
            {"id": "a4", "session_id": "s-1", "qid": "Q02", "answer_given": "1", "is_correct": False, "created_at": "2026-08-31T09:02:00Z"},
        ],
    }
    with patch.object(qs, "supabase_admin", _FakeDB(tables)), \
         patch.object(cms, "left_memberships_for_cohort", return_value={}):
        out = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(), by="skill",
        )

    assert len(out["groups"]) == 17
    assert out["groups"][0]["key"] == "GROUP-01"
    assert out["groups"][0]["sample_low"] is False
    assert out["groups"][0]["wrong"] == 2
    g2 = next(g for g in out["groups"] if g["key"] == "GROUP-02")
    assert (g2["attempts"], g2["wrong"], g2["wrong_rate"], g2["top_questions"]) == (1, 0, 0.0, [])
    g17 = next(g for g in out["groups"] if g["key"] == "GROUP-17")
    assert (g17["attempts"], g17["wrong"], g17["wrong_rate"], g17["sample_low"]) == (0, 0, None, True)


def test_three_grouping_cases_and_by_subtype():
    tables = {
        "class_assignment_items": [{"id": "it-1", "assignment_id": "asg-1", "student_id": "st-1"}],
        "students": [{"id": "st-1", "user_id": "u-1"}],
        "quiz_sessions": [{"id": "s-1", "bank_id": "bank-1", "user_id": "u-1", "class_assignment_item_id": "it-1", "kind": "run"}],
        "quiz_questions": [
            {"id": "q1", "bank_id": "bank-1", "qid": "Q1", "type": "mcq", "subtype": "A1", "skill": "THÌ-HIỆN-TẠI", "options": ["a", "b"], "answer": 1, "counts_toward_mastery": True, "order": 1},
            {"id": "q2", "bank_id": "bank-1", "qid": "Q2", "type": "mcq", "subtype": "A2", "skill": "A", "options": ["a", "b"], "answer": 1, "counts_toward_mastery": True, "order": 2},
            {"id": "q3", "bank_id": "bank-1", "qid": "Q3", "type": "mcq", "subtype": "B1", "skill": "  ", "options": ["a", "b"], "answer": 1, "counts_toward_mastery": True, "order": 3},
            {"id": "q4", "bank_id": "bank-1", "qid": "Q4", "type": "mcq", "subtype": "B2", "skill": "A", "options": ["a", "b"], "answer": 1, "counts_toward_mastery": True, "order": 4},
            {"id": "q5", "bank_id": "bank-1", "qid": "Q5", "type": "mcq", "subtype": "", "skill": "C", "options": ["a", "b"], "answer": 1, "counts_toward_mastery": True, "order": 5},
        ],
        "quiz_attempts": [],
    }
    db = _FakeDB(tables)
    with patch.object(qs, "supabase_admin", db), \
         patch.object(cms, "left_memberships_for_cohort", return_value={}):
        by_skill = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(), by="skill",
        )
        by_subtype = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(), by="subtype",
        )

    skill_counts = {g["key"]: (g["question_count"], g["ungrouped"]) for g in by_skill["groups"]}
    assert skill_counts == {
        "THÌ-HIỆN-TẠI": (1, False),
        "Chưa gắn nhóm": (2, True),  # Q2 (skill="A", subtype="A2") and Q3 (blank skill)
        "A": (1, False),             # Q4 (skill="A", subtype="B2" — not prefix!)
        "C": (1, False),             # Q5 (empty subtype)
    }
    subtype_counts = {g["key"]: (g["question_count"], g["ungrouped"]) for g in by_subtype["groups"]}
    assert subtype_counts == {
        "A1": (1, False), "A2": (1, False), "B1": (1, False), "B2": (1, False),
        "Chưa gắn nhóm": (1, True),
    }


def test_wrong_option_parsing_matches_grade_attempt_and_ignores_unparseable():
    tables = {
        "class_assignment_items": [
            {"id": f"it-{u}", "assignment_id": "asg-1", "student_id": f"st-{u}"}
            for u in range(1, 6)
        ],
        "students": [{"id": f"st-{u}", "user_id": f"u-{u}"} for u in range(1, 6)],
        "quiz_sessions": [
            {"id": f"s-{u}", "bank_id": "bank-1", "user_id": f"u-{u}",
             "class_assignment_item_id": f"it-{u}", "kind": "run"}
            for u in range(1, 6)
        ],
        "quiz_questions": [{
            "id": "q1", "bank_id": "bank-1", "qid": "Q1", "type": "mcq",
            "subtype": "A1", "skill": "MẠO-TỪ", "prompt": "Chọn đáp án đúng",
            "options": ["opt-0", "opt-1", "opt-2"], "answer": 0,
            "explain": "Giải thích chung",
            "why_wrong": {"1": "Lý do sai B", "2": "Lý do sai C"},
            "counts_toward_mastery": True, "order": 1,
        }],
        "quiz_attempts": [
            # "01" and " 1 " both parse to option 1 (2 students)
            {"id": "a1", "session_id": "s-1", "qid": "Q1", "answer_given": "01", "is_correct": True, "created_at": "2026-08-31T09:00:00Z"},
            {"id": "a2", "session_id": "s-2", "qid": "Q1", "answer_given": " 1 ", "is_correct": False, "created_at": "2026-08-31T09:00:00Z"},
            # Unparseable & out-of-range: counted as wrong attempts, NOT as an option
            {"id": "a3", "session_id": "s-3", "qid": "Q1", "answer_given": "bad", "is_correct": True, "created_at": "2026-08-31T09:00:00Z"},
            {"id": "a4", "session_id": "s-4", "qid": "Q1", "answer_given": "99", "is_correct": False, "created_at": "2026-08-31T09:00:00Z"},
            # Right answer " 00 "
            {"id": "a5", "session_id": "s-5", "qid": "Q1", "answer_given": " 00 ", "is_correct": False, "created_at": "2026-08-31T09:00:00Z"},
        ],
    }
    with patch.object(qs, "supabase_admin", _FakeDB(tables)), \
         patch.object(cms, "left_memberships_for_cohort", return_value={}):
        out = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(), by="skill",
        )

    g = out["groups"][0]
    assert (g["attempts"], g["wrong"], g["student_count"]) == (5, 4, 5)
    tq = g["top_questions"][0]
    assert tq["answer_text"] == "opt-0"
    assert tq["explain"] == "Giải thích chung"
    assert tq["top_wrong"]["text"] == "opt-1"
    assert tq["top_wrong"]["count"] == 2
    assert tq["top_wrong"]["why_wrong"] == "Lý do sai B"


def test_top_questions_capped_at_3_and_respects_option_shuffle():
    q_rows = [
        {
            "id": f"q{i}", "bank_id": "bank-1", "qid": f"B01-0{i}", "type": "mcq",
            "subtype": "A1", "skill": "THÌ", "prompt": f"Sentence {i}",
            "options": ["zero", "one", "two", "three"], "answer": 0,
            "explain": f"Exp {i}", "why_wrong": {"1": "trap-one", "2": "trap-two", "3": "trap-three"},
            "counts_toward_mastery": True, "order": i,
        }
        for i in range(1, 6)
    ]
    tables = {
        "class_assignment_items": [
            {"id": f"it-{u}", "assignment_id": "asg-1", "student_id": f"st-{u}"}
            for u in range(1, 5)
        ],
        "students": [{"id": f"st-{u}", "user_id": f"u-{u}"} for u in range(1, 5)],
        "quiz_sessions": [
            {"id": f"s-{u}", "bank_id": "bank-1", "user_id": f"u-{u}",
             "class_assignment_item_id": f"it-{u}", "kind": "run"}
            for u in range(1, 5)
        ],
        "quiz_questions": q_rows,
        "quiz_attempts": [
            # B01-05 missed by 4 students (authored wrong option 2 -> "two")
            *[
                {"id": f"a5-{u}", "session_id": f"s-{u}", "qid": "B01-05", "answer_given": "2", "is_correct": False, "created_at": "2026-08-31T09:00:00Z"}
                for u in range(1, 5)
            ],
            # B01-04 missed by 3, B01-03 by 2, B01-02 by 1, B01-01 by 1
            *[
                {"id": f"a4-{u}", "session_id": f"s-{u}", "qid": "B01-04", "answer_given": "1", "is_correct": False, "created_at": "2026-08-31T09:00:00Z"}
                for u in range(1, 4)
            ],
            *[
                {"id": f"a3-{u}", "session_id": f"s-{u}", "qid": "B01-03", "answer_given": "1", "is_correct": False, "created_at": "2026-08-31T09:00:00Z"}
                for u in range(1, 3)
            ],
            {"id": "a2-1", "session_id": "s-1", "qid": "B01-02", "answer_given": "1", "is_correct": False, "created_at": "2026-08-31T09:00:00Z"},
            {"id": "a1-1", "session_id": "s-1", "qid": "B01-01", "answer_given": "1", "is_correct": False, "created_at": "2026-08-31T09:00:00Z"},
        ],
    }
    with patch.object(qs, "supabase_admin", _FakeDB(tables)), \
         patch.object(cms, "left_memberships_for_cohort", return_value={}):
        out = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(), by="skill",
        )

    tqs = out["groups"][0]["top_questions"]
    assert [q["qid"] for q in tqs] == ["B01-05", "B01-04", "B01-03"]
    q5 = tqs[0]
    assert q5["answer_text"] == "zero"
    assert q5["top_wrong"]["text"] == "two"
    assert q5["top_wrong"]["why_wrong"] == "trap-two"
    assert q5["top_wrong"]["option"] == "ABCD"[q5["top_wrong"]["option_index"]]
    shown_order = qs.course_option_order(q_rows[4])
    if shown_order is not None:
        assert q5["top_wrong"]["option_index"] == shown_order.index(2)
        assert q5["answer"] == shown_order.index(0)


def test_cross_batch_sorting_and_over_1000_rows_are_all_counted():
    # 120 sessions (> _REPORT_IDS = 100) and 1,200 attempts (> _REPORT_PAGE = 1000).
    # For u-1, a LATER wrong attempt is in batch 1 (s-001) and an EARLIER right
    # attempt is in batch 2 (s-105). Sorting across batches must pick the right one.
    items = [
        {"id": f"it-{i:03d}", "assignment_id": "asg-1", "student_id": f"st-{i:03d}"}
        for i in range(1, 121)
    ]
    students = [{"id": f"st-{i:03d}", "user_id": f"u-{i:03d}"} for i in range(1, 121)]
    students[104]["user_id"] = "u-001"  # session s-105 also belongs to u-001
    sessions = [
        {
            "id": f"s-{i:03d}", "bank_id": "bank-1",
            "user_id": "u-001" if i == 105 else f"u-{i:03d}",
            "class_assignment_item_id": f"it-{i:03d}", "kind": "run",
        }
        for i in range(1, 121)
    ]
    questions = [
        {
            "id": f"q-{k:02d}", "bank_id": "bank-1", "qid": f"Q{k:02d}",
            "type": "mcq", "subtype": "A1", "skill": "BULK",
            "options": ["a", "b"], "answer": 1, "counts_toward_mastery": True, "order": k,
        }
        for k in range(1, 11)
    ]
    attempts: list[dict] = []
    idx = 0
    for i in range(1, 121):
        for k in range(1, 11):
            idx += 1
            if i == 1 and k == 1:
                given, at = "0", "2026-08-31T10:00:00Z"  # later wrong (batch 1)
            elif i == 105 and k == 1:
                given, at = "1", "2026-08-31T08:00:00Z"  # earlier right (batch 2)
            else:
                given, at = "1", "2026-08-31T09:00:00Z"
            attempts.append({
                "id": f"att-{idx:04d}",
                "session_id": f"s-{i:03d}",
                "qid": f"Q{k:02d}",
                "answer_given": given,
                "is_correct": False,
                "created_at": at,
            })
    assert len(attempts) == 1200

    with patch.object(qs, "supabase_admin", _FakeDB({
        "class_assignment_items": items,
        "students": students,
        "quiz_sessions": sessions,
        "quiz_questions": questions,
        "quiz_attempts": attempts,
    })), patch.object(cms, "left_memberships_for_cohort", return_value={}):
        out = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(), by="skill",
        )

    g = out["groups"][0]
    # 1200 attempts minus 10 duplicate (u-001, Q01..Q10) from s-105 = 1190 unique first attempts.
    assert g["attempts"] == 1190
    # s-105 Q01 ("1" at 08:00) beats s-001 Q01 ("0" at 10:00) -> 0 wrong!
    assert g["wrong"] == 0


def test_applicable_false_for_advanced_vocab_non_course_and_no_objective_questions():
    with patch.object(qs, "supabase_admin", _FakeDB({})), \
         patch.object(cms, "left_memberships_for_cohort", return_value={}):
        adv = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(content_config={"runtime": {"kind": "advanced_vocab"}}),
        )
        non_course = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment={"id": "asg-1", "cohort_id": "coh-1", "skill": "speaking", "content_id": "t1"},
        )
        no_mcq = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(),
        )

    assert (adv["applicable"], adv["reason"], adv["stale"]) == (False, "advanced_vocab", False)
    assert (non_course["applicable"], non_course["reason"], non_course["stale"]) == (False, "not_course", False)
    assert (no_mcq["applicable"], no_mcq["reason"], no_mcq["stale"]) == (False, "no_objective_questions", False)


@pytest.mark.parametrize("fail_table", [
    "class_assignment_items",
    "quiz_sessions",
    "quiz_attempts",
    "quiz_questions",
])
def test_read_failure_returns_stale_true_without_zero_counts(fail_table):
    db = _FakeDB(_build_snapshot_tables(), fail_tables={fail_table})
    with patch.object(qs, "supabase_admin", db), \
         patch.object(cms, "left_memberships_for_cohort", return_value={}):
        out = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(),
        )

    assert out["stale"] is True
    assert out["groups"] == []
    assert out["dropped"] is None
    if fail_table == "quiz_questions":
        assert out["applicable"] is True  # never misread failed read as no_objective_questions


def test_left_membership_read_failure_returns_stale_true_and_null_excluded_count():
    db = _FakeDB(_build_snapshot_tables())
    with patch.object(qs, "supabase_admin", db), \
         patch.object(cms, "left_memberships_for_cohort", side_effect=RuntimeError("left boom")):
        out = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(),
        )

    assert out["stale"] is True
    assert out["excluded_left_count"] is None
    assert out["groups"] == []


def test_route_auth_404_wrong_cohort_422_bad_by_and_200_success():
    db = _FakeDB(_build_snapshot_tables())
    app = FastAPI()
    app.include_router(aca.router)
    client = TestClient(app)

    with patch.object(aca, "require_admin", new=AsyncMock(side_effect=HTTPException(403, "Admin only"))), \
         patch.object(aca, "supabase_admin", db):
        resp_unauth = client.get("/admin/cohorts/coh-1/assignments/asg-1/weak-groups")
    assert resp_unauth.status_code == 403

    with patch.object(aca, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})), \
         patch.object(aca, "supabase_admin", db), \
         patch.object(qs, "supabase_admin", db), \
         patch.object(cms, "left_memberships_for_cohort", return_value={"st-left": "2026-08-31T11:00:00Z"}):
        resp_wrong_cohort = client.get("/admin/cohorts/coh-other/assignments/asg-1/weak-groups")
        resp_bad_by = client.get("/admin/cohorts/coh-1/assignments/asg-1/weak-groups?by=item_key")
        resp_ok = client.get("/admin/cohorts/coh-1/assignments/asg-1/weak-groups?by=skill")

    assert resp_wrong_cohort.status_code == 404
    assert resp_bad_by.status_code == 422
    assert resp_ok.status_code == 200
    body = resp_ok.json()
    assert body["applicable"] is True
    assert body["stale"] is False
    assert body["excluded_left_count"] == 1
    assert body["dropped"] == 1
    assert {g["key"] for g in body["groups"]} == {"THI", "Chưa gắn nhóm"}


def test_sample_low_boundary_is_three_learners_and_low_samples_sort_last():
    """Hai em sai hết thì nhóm vẫn là mẫu ít, đứng sau nhóm đủ ba em."""
    db = _FakeDB({
        "class_assignment_items": [
            {"id": f"it-{i}", "assignment_id": "asg-1", "student_id": f"st-{i}"} for i in range(3)
        ],
        "students": [{"id": f"st-{i}", "user_id": f"u-{i}"} for i in range(3)],
        "quiz_sessions": [
            {"id": f"s-{i}", "bank_id": "bank-1", "user_id": f"u-{i}", "kind": "run",
             "class_assignment_item_id": f"it-{i}", "ended_at": "2026-08-31T09:10:00Z"}
            for i in range(3)
        ],
        "quiz_questions": [
            {"id": "r1", "bank_id": "bank-1", "qid": "Q1", "type": "mcq", "skill": "DU BA EM",
             "subtype": "X1", "prompt": "p1", "options": ["a", "b"], "answer": 1, "order": 1},
            {"id": "r2", "bank_id": "bank-1", "qid": "Q2", "type": "mcq", "skill": "HAI EM",
             "subtype": "Y1", "prompt": "p2", "options": ["a", "b"], "answer": 1, "order": 2},
        ],
        "quiz_attempts": [
            {"id": f"a1-{i}", "session_id": f"s-{i}", "qid": "Q1", "answer_given": "0" if i == 0 else "1",
             "is_correct": True, "created_at": f"2026-08-31T09:0{i}:00Z"} for i in range(3)
        ] + [
            {"id": f"a2-{i}", "session_id": f"s-{i}", "qid": "Q2", "answer_given": "0",
             "is_correct": True, "created_at": f"2026-08-31T09:0{i}:30Z"} for i in range(2)
        ],
    })
    with patch.object(qs, "supabase_admin", db), \
         patch.object(cms, "left_memberships_for_cohort", return_value={}):
        out = qs.course_assignment_weak_groups(
            cohort_id="coh-1", assignment_id="asg-1", bank_id="bank-1",
            assignment=_base_course_assignment(), by="skill",
        )
    assert [(g["key"], g["student_count"], g["wrong"], g["sample_low"]) for g in out["groups"]] == [
        ("DU BA EM", 3, 1, False),
        ("HAI EM", 2, 2, True),
    ]
