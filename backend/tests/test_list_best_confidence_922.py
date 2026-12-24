"""Mục 922 (D-1194) — LIST-BEST-WAITS-CONFIDENCE-1 tests for Listening & Reading.

Covers every requirement & Phản biện condition across BOTH skills:
  1. Single attempt pending confidence capture -> submitted=1, best=None, link=None,
     and Listening omits score-companion fields (max_score, score_mode). Once
     captured -> score & link appear.
  2. Older 24 (open) + newer 30 (pending capture) -> best=24, submitted=2, link=older.
  3. Three attempts: oldest 28 (open), middle 22 (open), newest 35 (pending capture)
     -> evaluates ALL submitted attempts: best=28, link=middle.
  4. No web explanation objects OR policy disabled -> score & link shown immediately.
  5. All 3 policy sources: released mock sitting (capture_required True/False),
     class assignment with own policy, class assignment with NO own policy falling
     back to base test policy, and self-practice.
  6. Captures lookup error: policy-required tests blocked; policy-disabled and
     no-explanation tests STILL show score & link (policy checked BEFORE captures).
  7. web_explanation_objects lookup error: policy-required tests blocked;
     policy-disabled tests still show score & link.
  8. 100 tests x 40 explanation rows (4,000 rows) under a strict 1,000-row cap
     PostgREST simulator (matching _PagedTable in test_learner_read_paging.py):
     ZERO tests leak score or review link.
  9. Query count does NOT scale with number of attempts, and mock_exam_sittings
     is read at most once (reused from 913's load_sitting_visibility_by_id).
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from routers import reading_student
from routers.listening import student_fulltest as listening_router

SKILLS = ("listening", "reading")


class _CappedQuery:
    """PostgREST query simulator enforcing a strict 1,000-row response cap."""

    POSTGREST_CAP = 1000

    def __init__(self, db: "_CappedDB", table: str):
        self._db = db
        self._table = table
        self._eq: list[tuple[str, object]] = []
        self._in: list[tuple[str, set]] = []
        self._is_null: list[str] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._count: str | None = None

    def select(self, *_cols, count=None, **_kw):
        self._count = count
        return self

    def eq(self, col: str, val: object):
        self._eq.append((col, val))
        return self

    def in_(self, col: str, vals):
        self._in.append((col, set(vals)))
        return self

    def not_(self):
        return self

    def is_(self, col: str, val: str):
        if str(val).lower() == "null":
            self._is_null.append(col)
        return self

    def or_(self, *_a, **_k):
        return self

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, bool(desc)))
        return self

    def range(self, start: int, end: int):
        self._range = (int(start), int(end))
        return self

    def execute(self):
        self._db.queries.append((self._table, list(self._orders), self._range))
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"simulated read failure on {self._table}")
        rows = list(self._db.tables.get(self._table, []))
        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        for col, vals in self._in:
            rows = [r for r in rows if r.get(col) in vals]
        for col in self._is_null:
            rows = [r for r in rows if r.get(col) is None]
        total = len(rows) if self._count == "exact" else None
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r, c=col: str(r.get(c) or ""), reverse=desc)
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        rows = rows[: self.POSTGREST_CAP]
        return SimpleNamespace(data=rows, count=total)


class _CappedDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables=()):
        self.tables = tables
        self.fail_tables = set(fail_tables)
        self.queries: list[tuple[str, list[tuple[str, bool]], tuple[int, int] | None]] = []

    def table(self, name: str):
        return _CappedQuery(self, name)

    def count_table(self, name: str) -> int:
        return sum(1 for t, _, _ in self.queries if t == name)


def _cat_row(skill: str, tid: str, **over) -> dict:
    if skill == "listening":
        return {
            "id": tid,
            "test_id": f"LT-{tid}",
            "title": f"Listening {tid}",
            "status": "published",
            "is_public": True,
            "scoring_policy": "diagnostic",
            "test_type": "full",
            "full_audio_storage_path": f"audio/{tid}.mp3",
            "created_at": "2026-12-01T00:00:00+00:00",
            **over,
        }
    return {
        "id": tid,
        "test_id": f"RT-{tid}",
        "title": f"Reading {tid}",
        "module": "academic",
        "test_type": "full",
        "status": "published",
        "is_public": True,
        "passage_count": 3,
        "total_questions": 40,
        "time_limit_minutes": 60,
        "created_at": "2026-12-01T00:00:00+00:00",
        **over,
    }


def _keys(skill: str) -> tuple[str, str, str, str, str]:
    if skill == "listening":
        return (
            "listening_public_practice_catalog",
            "listening_test_attempts",
            "listening_tests",
            "listening_test_id",
            "listening_attempt_id",
        )
    return (
        "reading_public_practice_catalog",
        "reading_test_attempts",
        "reading_tests",
        "reading_test_id",
        "reading_attempt_id",
    )


def _attempt(
    aid: str,
    tid: str,
    score: int,
    submitted_at: str,
    *,
    user_id: str = "u-1",
    status: str = "submitted",
    sitting_id: str | None = None,
    class_assignment_item_id: str | None = None,
) -> dict:
    return {
        "id": aid,
        "test_id": tid,
        "user_id": user_id,
        "status": status,
        "score": score,
        "grading_details": [{"q": 1, "correct": True}],
        "created_at": submitted_at,
        "submitted_at": submitted_at,
        "resume_expires_at": None,
        "sitting_id": sitting_id,
        "class_assignment_item_id": class_assignment_item_id,
    }


def _call(monkeypatch, skill: str, tables: dict[str, list[dict]], *, fail_tables=(), limit: int = 100):
    db = _CappedDB(tables, fail_tables=fail_tables)

    async def _auth(_tok):
        return {"id": "u-1", "email": "syn@example.test"}

    if skill == "listening":
        monkeypatch.setattr(listening_router, "_require_auth", _auth)
        monkeypatch.setattr(listening_router, "supabase_admin", db)
        monkeypatch.setattr(listening_router, "_hidden_listening_ids", lambda _u: (set(), set()))
        monkeypatch.setattr(listening_router.cambridge_access_gate, "hidden_cambridge_ids", lambda *_a, **_k: set())
        monkeypatch.setattr(listening_router.test_data_visibility, "hide_for", lambda *_a, **_k: False)
        out = asyncio.run(
            listening_router.list_published_listening_tests(
                test_type="full", limit=limit, offset=0, authorization="Bearer tok"
            )
        )
    else:
        monkeypatch.setattr(reading_student, "_require_auth", _auth)
        monkeypatch.setattr(reading_student, "supabase_admin", db)
        monkeypatch.setattr(reading_student, "hidden_cambridge_ids", lambda *_a, **_k: set())
        monkeypatch.setattr(reading_student.test_data_visibility, "hide_for", lambda *_a, **_k: False)
        out = asyncio.run(
            reading_student.list_reading_tests(
                module=None, test_type="full", limit=limit, offset=0, authorization="Bearer tok"
            )
        )
    return {it["id"]: it for it in out["items"]}, db


@pytest.mark.parametrize("skill", SKILLS)
def test_single_pending_capture_hides_score_and_companions_then_shows_after_capture(monkeypatch, skill):
    cat_t, att_t, test_t, exp_col, cap_col = _keys(skill)
    tables = {
        cat_t: [_cat_row(skill, "t-1")],
        "web_explanation_objects": [{"id": "e-1", exp_col: "t-1", "is_current": True}],
        test_t: [{"id": "t-1", "web_explanation_mode": "required"}],
        "mock_post_test_captures": [],
        att_t: [_attempt("a-1", "t-1", 31, "2026-12-01T10:00:00Z")],
    }
    by_id, _ = _call(monkeypatch, skill, tables)
    row = by_id["t-1"]
    assert row["user_submitted_attempt_count"] == 1
    assert row["user_best_score"] is None
    assert row["user_latest_attempt_id"] is None
    if skill == "listening":
        assert row.get("max_score") is None
        assert row.get("score_mode") is None

    # After completing confidence capture, score and review link appear.
    tables["mock_post_test_captures"] = [{cap_col: "a-1"}]
    by_id2, _ = _call(monkeypatch, skill, tables)
    row2 = by_id2["t-1"]
    assert row2["user_submitted_attempt_count"] == 1
    assert row2["user_best_score"] == 31
    assert row2["user_latest_attempt_id"] == "a-1"


@pytest.mark.parametrize("skill", SKILLS)
def test_best_score_uses_all_reviewable_attempts_not_only_first_passing(monkeypatch, skill):
    cat_t, att_t, test_t, exp_col, cap_col = _keys(skill)
    tables = {
        cat_t: [_cat_row(skill, "t-2"), _cat_row(skill, "t-3")],
        "web_explanation_objects": [
            {"id": "e-2", exp_col: "t-2", "is_current": True},
            {"id": "e-3", exp_col: "t-3", "is_current": True},
        ],
        test_t: [
            {"id": "t-2", "web_explanation_mode": "required"},
            {"id": "t-3", "web_explanation_mode": "required"},
        ],
        "mock_post_test_captures": [
            {cap_col: "a-2-old"},
            {cap_col: "a-3-old"},
            {cap_col: "a-3-mid"},
        ],
        att_t: [
            # t-2: old 24 (open), new 30 (pending capture) -> best=24, count=2, link=old
            _attempt("a-2-old", "t-2", 24, "2026-12-01T10:00:00Z"),
            _attempt("a-2-new", "t-2", 30, "2026-12-02T10:00:00Z"),
            # t-3: oldest 28 (open), middle 22 (open), newest 35 (pending) -> best=28, link=mid
            _attempt("a-3-old", "t-3", 28, "2026-12-01T10:00:00Z"),
            _attempt("a-3-mid", "t-3", 22, "2026-12-02T10:00:00Z"),
            _attempt("a-3-new", "t-3", 35, "2026-12-03T10:00:00Z"),
        ],
    }
    by_id, _ = _call(monkeypatch, skill, tables)
    assert by_id["t-2"]["user_best_score"] == 24
    assert by_id["t-2"]["user_submitted_attempt_count"] == 2
    assert by_id["t-2"]["user_latest_attempt_id"] == "a-2-old"

    assert by_id["t-3"]["user_best_score"] == 28
    assert by_id["t-3"]["user_submitted_attempt_count"] == 3
    assert by_id["t-3"]["user_latest_attempt_id"] == "a-3-mid"


@pytest.mark.parametrize("skill", SKILLS)
def test_three_policy_sources_and_class_fallback_plus_policy_before_captures(monkeypatch, skill):
    cat_t, att_t, test_t, exp_col, cap_col = _keys(skill)
    tables = {
        cat_t: [
            _cat_row(skill, "t-mock-req"),
            _cat_row(skill, "t-mock-off"),
            _cat_row(skill, "t-class-own"),
            _cat_row(skill, "t-class-fallback"),
            _cat_row(skill, "t-self-off"),
            _cat_row(skill, "t-no-exp"),
            _cat_row(skill, "t-mock-sealed"),
        ],
        "web_explanation_objects": [
            {"id": f"e-{i}", exp_col: tid, "is_current": True}
            for i, tid in enumerate([
                "t-mock-req", "t-mock-off", "t-class-own",
                "t-class-fallback", "t-self-off", "t-mock-sealed",
            ])
        ],
        test_t: [
            {"id": "t-mock-req", "web_explanation_mode": "disabled"},
            {"id": "t-mock-off", "web_explanation_mode": "required"},
            {"id": "t-class-own", "web_explanation_mode": "disabled"},
            {"id": "t-class-fallback", "web_explanation_mode": "required"},
            {"id": "t-self-off", "web_explanation_mode": "disabled"},
            {"id": "t-mock-sealed", "web_explanation_mode": "disabled"},
        ],
        "mock_exam_sittings": [
            {"id": "sit-req", "mock_exam_id": "ex-req", "sealed": False, "status": "completed"},
            {"id": "sit-off", "mock_exam_id": "ex-off", "sealed": False, "status": "completed"},
            {"id": "sit-sealed", "mock_exam_id": "ex-off", "sealed": True, "status": "completed"},
        ],
        "mock_exams": [
            {"id": "ex-req", "web_explanation_mode": "required", "post_test_capture_required": True},
            {"id": "ex-off", "web_explanation_mode": "required", "post_test_capture_required": False},
        ],
        "class_assignment_items": [
            {"id": "ci-own", "assignment_id": "asg-own"},
            {"id": "ci-fb", "assignment_id": "asg-fb"},
        ],
        "class_assignments": [
            {"id": "asg-own", "content_config": {"correction_policy": {"web_explanation_mode": "required", "post_test_capture_required": True}}},
            {"id": "asg-fb", "content_config": {}},
        ],
        "mock_post_test_captures": [],
        att_t: [
            _attempt("a-mr", "t-mock-req", 30, "2026-12-01T10:00:00Z", sitting_id="sit-req"),
            _attempt("a-mo", "t-mock-off", 31, "2026-12-01T10:00:00Z", sitting_id="sit-off"),
            _attempt("a-co", "t-class-own", 32, "2026-12-01T10:00:00Z", class_assignment_item_id="ci-own"),
            _attempt("a-cf", "t-class-fallback", 33, "2026-12-01T10:00:00Z", class_assignment_item_id="ci-fb"),
            _attempt("a-so", "t-self-off", 34, "2026-12-01T10:00:00Z"),
            _attempt("a-ne", "t-no-exp", 35, "2026-12-01T10:00:00Z"),
            _attempt("a-ms", "t-mock-sealed", 36, "2026-12-01T10:00:00Z", sitting_id="sit-sealed"),
        ],
    }

    # Even when mock_post_test_captures FAILS:
    # - tests requiring capture are hidden;
    # - disabled / non-requiring / no-explanation tests STILL show score & link;
    # - sealed mock sitting stays excluded from counts too;
    # - mock_exam_sittings is queried only ONCE.
    by_id, db = _call(monkeypatch, skill, tables, fail_tables={"mock_post_test_captures"})
    assert by_id["t-mock-req"]["user_best_score"] is None
    assert by_id["t-mock-req"]["user_submitted_attempt_count"] == 1
    assert by_id["t-mock-off"]["user_best_score"] == 31
    assert by_id["t-mock-off"]["user_latest_attempt_id"] == "a-mo"
    assert by_id["t-class-own"]["user_best_score"] is None
    assert by_id["t-class-fallback"]["user_best_score"] is None
    assert by_id["t-self-off"]["user_best_score"] == 34
    assert by_id["t-no-exp"]["user_best_score"] == 35
    assert by_id["t-mock-sealed"]["user_submitted_attempt_count"] == 0
    assert by_id["t-mock-sealed"]["user_best_score"] is None
    assert db.count_table("mock_exam_sittings") == 1


@pytest.mark.parametrize("skill", SKILLS)
def test_explanation_objects_read_failure_fails_closed_via_policy(monkeypatch, skill):
    cat_t, att_t, test_t, _exp_col, _cap_col = _keys(skill)
    tables = {
        cat_t: [_cat_row(skill, "t-req"), _cat_row(skill, "t-off")],
        test_t: [
            {"id": "t-req", "web_explanation_mode": "required"},
            {"id": "t-off", "web_explanation_mode": "disabled"},
        ],
        "mock_post_test_captures": [],
        att_t: [
            _attempt("a-req", "t-req", 30, "2026-12-01T10:00:00Z"),
            _attempt("a-off", "t-off", 29, "2026-12-01T10:00:00Z"),
        ],
    }
    by_id, _ = _call(monkeypatch, skill, tables, fail_tables={"web_explanation_objects"})
    assert by_id["t-req"]["user_best_score"] is None
    assert by_id["t-req"]["user_latest_attempt_id"] is None
    assert by_id["t-off"]["user_best_score"] == 29
    assert by_id["t-off"]["user_latest_attempt_id"] == "a-off"


@pytest.mark.parametrize("skill", SKILLS)
def test_100_tests_x_40_explanation_rows_paged_with_1000_cap(monkeypatch, skill):
    cat_t, att_t, test_t, exp_col, _cap_col = _keys(skill)
    test_ids = [f"t-{i:03d}" for i in range(100)]
    exp_rows = [
        {"id": f"e-{i:03d}-{q:02d}", exp_col: tid, "is_current": True}
        for i, tid in enumerate(test_ids)
        for q in range(40)
    ]
    tables = {
        cat_t: [_cat_row(skill, tid) for tid in test_ids],
        "web_explanation_objects": exp_rows,
        test_t: [{"id": tid, "web_explanation_mode": "required"} for tid in test_ids],
        "mock_post_test_captures": [],
        att_t: [_attempt(f"a-{i:03d}", tid, 32, "2026-12-01T10:00:00Z") for i, tid in enumerate(test_ids)],
    }
    by_id, db = _call(monkeypatch, skill, tables, limit=100)
    assert len(by_id) == 100
    leaked = [tid for tid, row in by_id.items() if row["user_best_score"] is not None or row["user_latest_attempt_id"] is not None]
    assert leaked == [], f"leaked tests beyond 1,000-row cap: {leaked[:5]}"

    exp_queries = [(orders, rng) for t, orders, rng in db.queries if t == "web_explanation_objects"]
    assert len(exp_queries) == 5  # 4,000 rows -> pages 0..999, 1000..1999, 2000..2999, 3000..3999, 4000..4999
    assert all(orders == [("id", False)] for orders, _ in exp_queries)


@pytest.mark.parametrize("skill", SKILLS)
def test_query_count_does_not_grow_with_attempt_count(monkeypatch, skill):
    cat_t, att_t, test_t, exp_col, _cap_col = _keys(skill)

    def _run(n_attempts: int) -> int:
        tables = {
            cat_t: [_cat_row(skill, "t-1")],
            "web_explanation_objects": [{"id": "e-1", exp_col: "t-1", "is_current": True}],
            test_t: [{"id": "t-1", "web_explanation_mode": "required"}],
            "mock_post_test_captures": [],
            att_t: [
                _attempt(f"a-{i}", "t-1", 20 + i, f"2026-12-0{i + 1}T10:00:00Z")
                for i in range(n_attempts)
            ],
        }
        _, db = _call(monkeypatch, skill, tables)
        return len(db.queries)

    assert _run(2) == _run(9)
