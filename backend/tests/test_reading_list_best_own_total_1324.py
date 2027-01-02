"""Mục 1324 (D-1754) — READING-LIST-BEST-OWN-TOTAL-1 backend tests.

Verifies GET /api/reading/test pairs user_best_score with the winning attempt's
own scored question count (user_best_total), never the test's current
total_questions:
  1. Re-imported test grown (45 Qs) or shrunk (20 Qs) still returns 35/40.
  2. Equal best scores with different question counts pick the later-submitted attempt.
  3. Empty/missing grading_details returns user_best_total=None.
  4. self_check rows are excluded via scored_question_count.
  5. Extra grading_details lookup failure still returns HTTP-equivalent 200 payload
     with user_best_total=None and attempts_lookup_failed=False.
  6. Unreviewable attempt (pending confidence capture) contributes neither score nor total.
  7. Main attempts query never projects grading_details; 100 tests trigger exactly
     one extra grading_details batch query (chunk size 100).
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

from routers import reading_student


class _Query:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._cols = ""
        self._eq: list[tuple[str, object]] = []
        self._in: list[tuple[str, list]] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._count: str | None = None

    def select(self, cols="*", count=None, **_kw):
        self._cols = str(cols)
        self._count = count
        return self

    def eq(self, col: str, val: object):
        self._eq.append((col, val))
        return self

    def in_(self, col: str, vals):
        self._in.append((col, list(vals)))
        return self

    def not_(self):
        return self

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, bool(desc)))
        return self

    def range(self, start: int, end: int):
        self._range = (int(start), int(end))
        return self

    def execute(self):
        self._db.queries.append((self._table, self._cols, list(self._in), self._range))
        if self._db.fail_details_lookup and self._table == "reading_test_attempts" and "grading_details" in self._cols:
            raise RuntimeError("simulated grading_details read failure")
        rows = list(self._db.tables.get(self._table, []))
        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        for col, vals in self._in:
            allowed = set(vals)
            rows = [r for r in rows if r.get(col) in allowed]
        total = len(rows) if self._count == "exact" else None
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r, c=col: str(r.get(c) or ""), reverse=desc)
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        rows = rows[:1000]
        return SimpleNamespace(data=rows, count=total)


class _DB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_details_lookup: bool = False):
        self.tables = tables
        self.fail_details_lookup = fail_details_lookup
        self.queries: list[tuple[str, str, list[tuple[str, list]], tuple[int, int] | None]] = []

    def table(self, name: str):
        return _Query(self, name)


def _seed_test(tid: str, total_questions: int = 40) -> dict:
    return {
        "id": tid,
        "test_id": f"RT-{tid}",
        "title": f"Reading {tid}",
        "module": "academic",
        "test_type": "full",
        "status": "published",
        "is_public": True,
        "passage_count": 3,
        "total_questions": total_questions,
        "time_limit_minutes": 60,
        "created_at": "2026-12-01T00:00:00+00:00",
    }


def _details(n: int, *, self_check: int = 0) -> list[dict]:
    rows = [{"q_num": i + 1, "correct": True} for i in range(n)]
    rows.extend({"q_num": n + i + 1, "correct": False, "self_check": True} for i in range(self_check))
    return rows


def _attempt(
    aid: str,
    tid: str,
    score: int,
    submitted_at: str,
    details,
    *,
    created_at: str | None = None,
) -> dict:
    return {
        "id": aid,
        "test_id": tid,
        "user_id": "u-1",
        "status": "submitted",
        "score": score,
        "grading_details": details,
        "created_at": created_at or submitted_at,
        "submitted_at": submitted_at,
        "resume_expires_at": None,
        "sitting_id": None,
        "class_assignment_item_id": None,
    }


def _call(monkeypatch, tables: dict[str, list[dict]], *, limit: int = 100, fail_details_lookup: bool = False):
    db = _DB(tables, fail_details_lookup=fail_details_lookup)

    async def _auth(_tok):
        return {"id": "u-1", "email": "learner@example.test"}

    monkeypatch.setattr(reading_student, "_require_auth", _auth)
    monkeypatch.setattr(reading_student, "supabase_admin", db)
    monkeypatch.setattr(reading_student, "hidden_cambridge_ids", lambda *_a, **_k: set())
    monkeypatch.setattr(reading_student.test_data_visibility, "hide_for", lambda *_a, **_k: False)
    out = asyncio.run(
        reading_student.list_reading_tests(
            module=None, test_type="full", limit=limit, offset=0, authorization="Bearer tok"
        )
    )
    return out, db


def test_best_total_matches_attempt_not_current_test_total(monkeypatch):
    tables = {
        "reading_public_practice_catalog": [
            _seed_test("t-grown", total_questions=45),
            _seed_test("t-shrunk", total_questions=20),
            _seed_test("t-selfcheck", total_questions=40),
        ],
        "reading_test_attempts": [
            _attempt("a-grown", "t-grown", 35, "2026-12-01T10:00:00Z", _details(40)),
            _attempt("a-shrunk", "t-shrunk", 35, "2026-12-01T10:00:00Z", _details(40)),
            _attempt("a-sc", "t-selfcheck", 28, "2026-12-01T10:00:00Z", _details(35, self_check=5)),
        ],
    }
    out, db = _call(monkeypatch, tables)
    by_id = {it["id"]: it for it in out["items"]}
    assert by_id["t-grown"]["total_questions"] == 45
    assert by_id["t-grown"]["user_best_score"] == 35
    assert by_id["t-grown"]["user_best_total"] == 40

    assert by_id["t-shrunk"]["total_questions"] == 20
    assert by_id["t-shrunk"]["user_best_score"] == 35
    assert by_id["t-shrunk"]["user_best_total"] == 40

    assert by_id["t-selfcheck"]["user_best_score"] == 28
    assert by_id["t-selfcheck"]["user_best_total"] == 35

    att_queries = [(cols, filters) for t, cols, filters, _ in db.queries if t == "reading_test_attempts"]
    assert len(att_queries) == 2
    assert "grading_details" not in att_queries[0][0]
    assert att_queries[1][0].replace(" ", "") == "id,grading_details"


def test_equal_score_picks_later_submitted_attempt_for_best_total(monkeypatch):
    tables = {
        "reading_public_practice_catalog": [_seed_test("t-up"), _seed_test("t-down")],
        "reading_test_attempts": [
            _attempt("a-up-1", "t-up", 30, "2026-12-01T10:00:00Z", _details(35)),
            _attempt("a-up-2", "t-up", 30, "2026-12-02T10:00:00Z", _details(40)),
            _attempt("a-down-1", "t-down", 30, "2026-12-01T10:00:00Z", _details(40)),
            _attempt("a-down-2", "t-down", 30, "2026-12-02T10:00:00Z", _details(35)),
        ],
    }
    out, _ = _call(monkeypatch, tables)
    by_id = {it["id"]: it for it in out["items"]}
    assert by_id["t-up"]["user_best_score"] == 30
    assert by_id["t-up"]["user_best_total"] == 40
    assert by_id["t-down"]["user_best_score"] == 30
    assert by_id["t-down"]["user_best_total"] == 35


def test_empty_details_or_details_lookup_error_returns_null_total_without_failing(monkeypatch):
    tables = {
        "reading_public_practice_catalog": [_seed_test("t-empty"), _seed_test("t-none"), _seed_test("t-ok")],
        "reading_test_attempts": [
            _attempt("a-empty", "t-empty", 35, "2026-12-01T10:00:00Z", []),
            _attempt("a-none", "t-none", 35, "2026-12-01T10:00:00Z", None),
            _attempt("a-ok", "t-ok", 35, "2026-12-01T10:00:00Z", _details(40)),
        ],
    }
    out, _ = _call(monkeypatch, tables)
    by_id = {it["id"]: it for it in out["items"]}
    assert by_id["t-empty"]["user_best_score"] == 35
    assert by_id["t-empty"]["user_best_total"] is None
    assert by_id["t-none"]["user_best_score"] == 35
    assert by_id["t-none"]["user_best_total"] is None
    assert by_id["t-ok"]["user_best_total"] == 40

    out_err, _ = _call(monkeypatch, tables, fail_details_lookup=True)
    assert out_err["attempts_lookup_failed"] is False
    by_id_err = {it["id"]: it for it in out_err["items"]}
    assert by_id_err["t-ok"]["user_best_score"] == 35
    assert by_id_err["t-ok"]["user_best_total"] is None


def test_unreviewable_attempt_contributes_neither_score_nor_total(monkeypatch):
    tables = {
        "reading_public_practice_catalog": [_seed_test("t-mix", total_questions=45)],
        "web_explanation_objects": [{"id": "e-1", "reading_test_id": "t-mix", "is_current": True}],
        "reading_tests": [{"id": "t-mix", "web_explanation_mode": "required"}],
        "mock_post_test_captures": [{"reading_attempt_id": "a-old"}],
        "reading_test_attempts": [
            _attempt("a-old", "t-mix", 32, "2026-12-01T10:00:00Z", _details(40)),
            _attempt("a-new-blocked", "t-mix", 39, "2026-12-02T10:00:00Z", _details(50)),
        ],
    }
    out, db = _call(monkeypatch, tables)
    row = out["items"][0]
    assert row["user_submitted_attempt_count"] == 2
    assert row["user_best_score"] == 32
    assert row["user_best_total"] == 40
    assert row["user_latest_attempt_id"] == "a-old"

    detail_queries = [filters for t, cols, filters, _ in db.queries if t == "reading_test_attempts" and "grading_details" in cols]
    assert len(detail_queries) == 1
    assert detail_queries[0] == [("id", ["a-old"])]


def test_100_tests_adds_exactly_one_grading_details_read(monkeypatch):
    test_ids = [f"t-{i:03d}" for i in range(100)]
    tables = {
        "reading_public_practice_catalog": [_seed_test(tid, total_questions=45) for tid in test_ids],
        "reading_test_attempts": [
            _attempt(f"a-{i:03d}", tid, 35, "2026-12-01T10:00:00Z", _details(40))
            for i, tid in enumerate(test_ids)
        ],
    }
    out, db = _call(monkeypatch, tables, limit=100)
    assert len(out["items"]) == 100
    assert all(it["user_best_total"] == 40 for it in out["items"])
    detail_queries = [q for q in db.queries if q[0] == "reading_test_attempts" and "grading_details" in q[1]]
    assert len(detail_queries) == 1
    assert len(detail_queries[0][2][0][1]) == 100
