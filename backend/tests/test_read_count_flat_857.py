"""Mục 857 (D-1091 · READ-COUNT-FLAT-1 · Đợt 2) tests.

Proves all 4 batched fixes keep DB read counts flat from N=2 to N=20 while
preserving exact behavior (learner client, colliding qids across banks,
audience/mine mock exams, and chunked/paged admin instructor metrics).
"""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from routers import admin_instructors
from services import mock_exam_service
from services.quiz_service import analytics as quiz_analytics


class _Q:
    def __init__(self, db: "_CountingDB", table: str) -> None:
        self.db = db
        self.table = table
        self._filters: list[tuple[str, str, object]] = []
        self._select = "*"
        self._limit = None
        self._range = None

    def select(self, cols="*", **kw):
        self._select = cols
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def order(self, *a, **kw):
        return self

    def range(self, s, e):
        self._range = (int(s), int(e))
        return self

    def limit(self, n):
        self._limit = int(n)
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col)
            if op == "eq" and rv != val:
                return False
            if op == "in" and rv not in val:
                return False
            if op == "is" and val == "null" and rv is not None:
                return False
        return True

    def execute(self):
        self.db.calls.append((self.table, self._select))
        rows = [dict(r) for r in self.db.tables.get(self.table, []) if self._matches(r)]
        if self._range is not None:
            s, e = self._range
            rows = rows[s:e + 1]
        if self._limit is not None:
            rows = rows[:self._limit]
        return SimpleNamespace(data=rows[:1000], count=len(rows))


class _CountingDB:
    def __init__(self, tables: dict[str, list[dict]]) -> None:
        self.tables = tables
        self.calls: list[tuple[str, str]] = []

    def table(self, name: str) -> _Q:
        return _Q(self, name)


def test_student_mistakes_batched_and_keeps_exact_bank_qid_pairs():
    counts = {}
    for n in (2, 20):
        attempts = [
            {
                "user_id": "u1", "bank_id": f"b{i}", "qid": "q-shared", "is_correct": False,
                "created_at": "2026-12-24T00:00:00Z", "session_id": f"s{i}",
            }
            for i in range(n)
        ]
        # Extra colliding (bank_id, qid) row NOT in attempts must be excluded
        questions = [
            {"bank_id": f"b{i}", "qid": "q-shared", "item_key": f"k{i}", "prompt": f"P{i}", "hint": None,
             "input": "mcq", "type": "mcq", "skill": "vocab", "options": ["A", "B"], "segments": None,
             "answer": 0, "accept": None, "explain": "ok", "grammar_article_slug": None}
            for i in range(n)
        ] + [
            {"bank_id": "b-other", "qid": "q-shared", "item_key": "bad", "prompt": "BAD", "hint": None,
             "input": "mcq", "type": "mcq", "skill": "vocab", "options": ["A"], "segments": None,
             "answer": 0, "accept": None, "explain": "ok", "grammar_article_slug": None}
        ]
        banks = [{"id": f"b{i}", "title": f"Bank {i}", "code": f"B{i}", "skill_area": "vocab"} for i in range(n)]
        db = _CountingDB({
            "quiz_attempts": attempts,
            "quiz_banks": banks,
            "quiz_questions": questions,
            "quiz_word_stats": [],
            "quiz_sessions": [],
        })
        with patch.object(quiz_analytics, "supabase_admin", db), \
             patch.object(quiz_analytics, "_attach_article_urls", lambda _r: None):
            res = quiz_analytics.student_mistakes("u1")
        assert len(res["items"]) == n
        assert all(item["bank_id"] != "b-other" for item in res["items"])
        counts[n] = sum(1 for t, _ in db.calls if t == "quiz_questions")
    assert counts[2] == counts[20] == 1


def test_list_open_exams_context_reads_student_cohorts_once():
    counts = {}
    for n in (2, 20):
        exams = [
            {"id": f"ex-{i}", "code": f"E{i}", "title": f"Exam {i}", "total_minutes": 180,
             "cohort_id": f"c-{i}", "review_sla_days": 3, "exam_mode": "cohort",
             "is_open": True, "active_section": "listening", "status": "published"}
            for i in range(n)
        ]
        db = _CountingDB({
            "mock_exams": exams,
            "students": [{"id": "st-1", "user_id": "u1", "cohort_id": "c-0"}],
        })
        with patch.object(mock_exam_service, "supabase_admin", db), \
             patch.object(mock_exam_service, "_retake_assignments_by_exam", lambda _u: {}), \
             patch.object(mock_exam_service, "audiences_learner_enabled", lambda: False), \
             patch.object(mock_exam_service, "live_sitting_for_user", lambda _u: None), \
             patch("services.class_membership_service.active_cohort_ids_for_student", lambda _db, _st: {"c-0", "c-1"}):
            ctx = mock_exam_service.list_open_exams_context("u1")
        assert [r["id"] for r in ctx["open_rows"]] == ["ex-0", "ex-1"]
        counts[n] = sum(1 for t, _ in db.calls if t == "students")
    assert counts[2] == counts[20] == 1


def test_student_mistakes_filters_exact_bank_qid_cross_pairs():
    attempts = [
        {"user_id": "u1", "bank_id": "b0", "qid": "q1", "is_correct": False,
         "created_at": "2026-12-24T00:00:00Z", "session_id": "s0"},
        {"user_id": "u1", "bank_id": "b1", "qid": "q2", "is_correct": False,
         "created_at": "2026-12-24T00:00:01Z", "session_id": "s1"},
    ]
    # (b0, q2) collides on BOTH bank_id=b0 and qid=q2 individually, but is NOT a wanted pair
    questions = [
        {"bank_id": "b0", "qid": "q1", "item_key": "k0", "prompt": "P0", "hint": None,
         "input": "mcq", "type": "mcq", "skill": "vocab", "options": ["A", "B"], "segments": None,
         "answer": 0, "accept": None, "explain": "ok", "grammar_article_slug": None},
        {"bank_id": "b1", "qid": "q2", "item_key": "k1", "prompt": "P1", "hint": None,
         "input": "mcq", "type": "mcq", "skill": "vocab", "options": ["A", "B"], "segments": None,
         "answer": 0, "accept": None, "explain": "ok", "grammar_article_slug": None},
        {"bank_id": "b0", "qid": "q2", "item_key": "k-bad", "prompt": "BAD-CROSS", "hint": None,
         "input": "mcq", "type": "mcq", "skill": "vocab", "options": ["A", "B"], "segments": None,
         "answer": 0, "accept": None, "explain": "ok", "grammar_article_slug": None},
    ]
    banks = [
        {"id": "b0", "title": "Bank 0", "code": "B0", "skill_area": "vocab"},
        {"id": "b1", "title": "Bank 1", "code": "B1", "skill_area": "vocab"},
    ]
    db = _CountingDB({
        "quiz_attempts": attempts,
        "quiz_banks": banks,
        "quiz_questions": questions,
        "quiz_word_stats": [],
        "quiz_sessions": [],
    })
    with patch.object(quiz_analytics, "supabase_admin", db), \
         patch.object(quiz_analytics, "_attach_article_urls", lambda _r: None):
        res = quiz_analytics.student_mistakes("u1")
    got_pairs = {
        (item["bank_id"], q["qid"])
        for item in res["items"]
        for q in item["questions"]
    }
    assert got_pairs == {("b0", "q1"), ("b1", "q2")}


def test_admin_instructors_batched_flat_reads_and_exact_metrics():
    counts = {}
    for n in (2, 20):
        users = [{"id": f"inst-{i}", "email": f"i{i}@aver.local", "display_name": f"I{i}", "role": "instructor"} for i in range(n)]
        students = [{"id": f"st-{i}", "instructor_id": f"inst-{i}"} for i in range(n)]
        prompts = [{"id": f"pr-{i}", "created_by": f"inst-{i}"} for i in range(n)]
        assigns = [{"id": f"wa-{i}", "assigned_by": f"inst-{i}", "essay_id": f"es-{i}"} for i in range(n)]
        essays = [
            {"id": f"es-{i}", "student_id": f"st-{i}",
             "status": "delivered", "regrade_count": 1 if i == 0 else 0,
             "is_self_practice": False, "self_practice_committed": True,
             "deleted_at": "2026-12-20T00:00:00Z" if i == 1 else None}
            for i in range(n)
        ] + [
            {"id": "es-sp-0", "student_id": "st-0",
             "status": "delivered", "regrade_count": 2,
             "is_self_practice": True, "self_practice_committed": True, "deleted_at": None}
        ]
        fb = [{"id": f"fb-{i}", "essay_id": f"es-{i}", "tokens_input": 10, "tokens_output": 5, "cost_usd": 0.25} for i in range(n)]
        db = _CountingDB({
            "users": users,
            "students": students,
            "writing_prompts": prompts,
            "writing_assignments": assigns,
            "writing_essays": essays,
            "writing_feedback": fb,
        })
        with patch.object(admin_instructors, "require_admin", AsyncMock(return_value={"id": "admin-1"})), \
             patch.object(admin_instructors, "supabase_admin", db):
            res = asyncio.run(admin_instructors.list_instructor_metrics(authorization="Bearer a"))
        assert len(res) == n
        assert res[0]["students"] == 1 and res[0]["prompts"] == 1
        assert res[0]["graded"] == 1 and res[0]["regraded"] == 1 and res[0]["tokens"] == 15 and res[0]["cost_usd"] == 0.25
        # Parity with instructor_owned_essay_ids: deleted_at is NOT filtered out, is_self_practice IS excluded
        assert res[1]["graded"] == 1 and res[1]["regraded"] == 0
        counts[n] = len(db.calls)
    assert counts[2] == counts[20]


def test_admin_instructors_reads_past_1000_rows_and_off_the_event_loop():
    """One teacher with 1,001 essays: PostgREST answers at most 1,000 rows a page."""
    n = 1001
    loop_threads: list[bool] = []

    class _ThreadDB(_CountingDB):
        def table(self, name: str) -> _Q:
            loop_threads.append(threading.current_thread() is threading.main_thread())
            return super().table(name)

    db = _ThreadDB({
        "users": [{"id": "inst-0", "email": None, "display_name": "I0", "role": "instructor"}],
        "students": [{"id": f"st-{i}", "instructor_id": "inst-0"} for i in range(n)],
        "writing_prompts": [{"id": f"pr-{i}", "created_by": "inst-0"} for i in range(n)],
        "writing_assignments": [
            {"id": f"wa-{i}", "assigned_by": "inst-0", "essay_id": f"es-{i}"} for i in range(n)
        ],
        "writing_essays": [
            {"id": f"es-{i}", "student_id": f"st-{i}", "status": "delivered", "regrade_count": 1,
             "is_self_practice": False, "self_practice_committed": True}
            for i in range(n)
        ],
        # Eleven grade versions each: 1,100 feedback rows for one chunk of 100 essays.
        "writing_feedback": [
            {"id": f"fb-{i}-{v}", "essay_id": f"es-{i}", "tokens_input": 1, "tokens_output": 0, "cost_usd": 0}
            for i in range(n) for v in range(11)
        ],
    })
    with patch.object(admin_instructors, "require_admin", AsyncMock(return_value={"id": "admin-1"})), \
         patch.object(admin_instructors, "supabase_admin", db):
        [row] = asyncio.run(admin_instructors.list_instructor_metrics(authorization="Bearer a"))
    assert (row["students"], row["prompts"], row["graded"], row["regrade_events"]) == (n, n, n, n)
    assert row["tokens"] == n * 11
    assert not any(loop_threads), "a database read ran on the event loop"


def test_student_mistakes_reads_past_1000_question_rows():
    """20 banks x 100 shared qids: one chunk can match 2,000 rows."""
    banks = [f"b{i}" for i in range(20)]
    qids = [f"q{j}" for j in range(100)]
    pairs = [(b, qids[j]) for i, b in enumerate(banks) for j in range(i * 5, i * 5 + 5)]
    db = _CountingDB({
        "quiz_attempts": [
            {"user_id": "u1", "bank_id": b, "qid": q, "is_correct": False,
             "created_at": "2026-12-24T00:00:00Z", "session_id": "s"}
            for b, q in pairs
        ],
        "quiz_banks": [{"id": b, "title": b, "code": b, "skill_area": "vocab"} for b in banks],
        "quiz_questions": [
            {"bank_id": b, "qid": q, "item_key": f"{b}-{q}", "prompt": "P", "hint": None, "input": "mcq",
             "type": "mcq", "skill": "vocab", "options": ["A", "B"], "segments": None, "answer": 0,
             "accept": None, "explain": "", "grammar_article_slug": None}
            for b in banks for q in qids
        ],
        "quiz_word_stats": [],
        "quiz_sessions": [],
    })
    with patch.object(quiz_analytics, "supabase_admin", db), \
         patch.object(quiz_analytics, "_attach_article_urls", lambda _r: None):
        res = quiz_analytics.student_mistakes("u1")
    assert res["total_missed_words"] == len(pairs)
