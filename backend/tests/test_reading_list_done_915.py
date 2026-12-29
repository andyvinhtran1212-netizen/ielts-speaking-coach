"""Mục 915 (D-1187) — READING-LIST-NO-DONE-MARK-1 backend tests.

Verifies GET /api/reading/test returns per-test history matching Listening
(and reusing Mục 913's shared sitting visibility helpers):
  - Unattempted, single submit, multiple submits, unexpired/expired in_progress.
  - Other users' attempts never mix in.
  - Sealed, void, and missing sittings excluded from all counts/scores/links;
    released sittings included.
  - >1,000 attempts paged in one query ordered by created_at then id.
  - Read errors return attempts_lookup_failed=True with no fake counts/scores.
  - Review link skips attempts awaiting post-test confidence capture and falls
    back to an older reviewable attempt (or None while keeping submitted count).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from routers import reading_student


class _FakeQuery:
    def __init__(self, db, table):
        self._db = db
        self._table = table
        self._filters = []
        self._orders = []
        self._range = None
        self._count = None

    def select(self, *_a, count=None, **_k):
        self._count = count
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, set(vals)))
        return self

    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"read failed on {self._table}")
        if self._table == "reading_test_attempts":
            self._db.attempt_orders.append(list(self._orders))
            if self._range is not None:
                self._db.attempt_ranges.append(self._range)
        rows = list(self._db.tables.get(self._table, []))
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "in":
                rows = [r for r in rows if r.get(col) in val]
        total = len(rows) if self._count == "exact" else None
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._range is not None:
            s, e = self._range
            rows = rows[s:e + 1]
        rows = rows[:1000]  # PostgREST returns at most 1,000 rows per read.
        return SimpleNamespace(data=rows, count=total)


class _FakeDB:
    def __init__(self, tables, *, fail_tables=()):
        self.tables = tables
        self.fail_tables = set(fail_tables)
        self.attempt_orders = []
        self.attempt_ranges = []

    def table(self, name):
        return _FakeQuery(self, name)


def _seed_test(test_uuid="t-1", test_code="RT-1", test_type="full", **over):
    return {
        "id": test_uuid,
        "test_id": test_code,
        "title": "Reading Sample",
        "module": "academic",
        "test_type": test_type,
        "status": "published",
        "is_public": True,
        "passage_count": 3,
        "total_questions": 40,
        "time_limit_minutes": 60,
        "created_at": "2026-12-01T00:00:00+00:00",
        **over,
    }


def _call_list(monkeypatch, tables, *, user_id="u-1", test_type="full", fail_tables=()):
    db = _FakeDB(tables, fail_tables=fail_tables)

    async def _fake_auth(_auth):
        return {"id": user_id, "email": "u1@example.test"}

    async def _fake_hidden(*_a, **_k):
        return set()

    monkeypatch.setattr(reading_student, "_require_auth", _fake_auth)
    monkeypatch.setattr(reading_student, "supabase_admin", db)
    monkeypatch.setattr(reading_student, "hidden_cambridge_ids", lambda *_a, **_k: set())
    monkeypatch.setattr(reading_student.test_data_visibility, "hide_for", lambda *_a, **_k: False)
    out = asyncio.run(
        reading_student.list_reading_tests(
            module=None, test_type=test_type, limit=30, offset=0, authorization="Bearer tok",
        )
    )
    return out, db


def test_unattempted_and_other_user_isolation(monkeypatch):
    tables = {
        "reading_public_practice_catalog": [_seed_test()],
        "reading_test_attempts": [
            {"id": "other-1", "test_id": "t-1", "user_id": "u-other", "status": "submitted", "score": 40, "created_at": "2026-12-10T00:00:00Z"},
        ],
    }
    out, _ = _call_list(monkeypatch, tables)
    assert out["attempts_lookup_failed"] is False
    item = out["items"][0]
    assert item["user_best_score"] is None
    assert item["user_attempt_count"] == 0
    assert item["user_submitted_attempt_count"] == 0
    assert item["user_has_resumable_attempt"] is False
    assert item["user_latest_attempt_id"] is None


def test_single_multiple_and_in_progress_attempts(monkeypatch):
    future = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()
    past = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    tables = {
        "reading_public_practice_catalog": [_seed_test("t-1"), _seed_test("t-2", "RT-2")],
        "reading_test_attempts": [
            {"id": "a1", "test_id": "t-1", "user_id": "u-1", "status": "submitted", "score": 28, "created_at": "2026-12-01T00:00:00Z", "submitted_at": "2026-12-01T00:30:00Z"},
            {"id": "a2", "test_id": "t-1", "user_id": "u-1", "status": "submitted", "score": 35, "created_at": "2026-12-02T00:00:00Z", "submitted_at": "2026-12-02T00:30:00Z"},
            {"id": "a3", "test_id": "t-1", "user_id": "u-1", "status": "in_progress", "score": None, "created_at": "2026-12-03T00:00:00Z", "resume_expires_at": future},
            {"id": "b1", "test_id": "t-2", "user_id": "u-1", "status": "in_progress", "score": None, "created_at": "2026-12-03T00:00:00Z", "resume_expires_at": past},
        ],
    }
    out, _ = _call_list(monkeypatch, tables)
    by_id = {it["id"]: it for it in out["items"]}
    assert by_id["t-1"]["user_best_score"] == 35
    assert by_id["t-1"]["user_attempt_count"] == 3
    assert by_id["t-1"]["user_submitted_attempt_count"] == 2
    assert by_id["t-1"]["user_has_resumable_attempt"] is True
    assert by_id["t-1"]["user_latest_attempt_id"] == "a2"
    assert by_id["t-2"]["user_attempt_count"] == 1
    assert by_id["t-2"]["user_submitted_attempt_count"] == 0
    assert by_id["t-2"]["user_has_resumable_attempt"] is False


def test_open_attempt_without_a_readable_expiry_is_not_offered_as_resumable(monkeypatch):
    """GET /attempts/in-progress refuses these rows, so the list must not say "Làm tiếp"."""
    row = {"test_id": "t-1", "user_id": "u-1", "status": "in_progress", "score": None, "created_at": "2026-12-03T00:00:00Z"}
    for expiry in (None, "", "not-a-date"):
        out, _ = _call_list(monkeypatch, {
            "reading_public_practice_catalog": [_seed_test("t-1")],
            "reading_test_attempts": [{**row, "id": "a1", "resume_expires_at": expiry}],
        })
        assert out["items"][0]["user_has_resumable_attempt"] is False
        assert out["items"][0]["user_attempt_count"] == 1


def test_sitting_visibility_rules_shared_with_listening(monkeypatch):
    tables = {
        "reading_public_practice_catalog": [_seed_test("t-only-sealed"), _seed_test("t-mix", "RT-2")],
        "mock_exam_sittings": [
            {"id": "sit-sealed", "sealed": True, "status": "done"},
            {"id": "sit-void", "sealed": False, "status": "void"},
            {"id": "sit-released", "sealed": False, "status": "released"},
        ],
        "reading_test_attempts": [
            {"id": "s-only", "test_id": "t-only-sealed", "user_id": "u-1", "status": "submitted", "score": 34, "sitting_id": "sit-sealed", "created_at": "2026-12-01T00:00:00Z", "submitted_at": "2026-12-01T00:30:00Z"},
            {"id": "m-self", "test_id": "t-mix", "user_id": "u-1", "status": "submitted", "score": 32, "created_at": "2026-12-01T00:00:00Z", "submitted_at": "2026-12-01T00:30:00Z"},
            {"id": "m-sealed", "test_id": "t-mix", "user_id": "u-1", "status": "submitted", "score": 39, "sitting_id": "sit-sealed", "created_at": "2026-12-02T00:00:00Z", "submitted_at": "2026-12-02T00:30:00Z"},
            {"id": "m-void", "test_id": "t-mix", "user_id": "u-1", "status": "submitted", "score": 40, "sitting_id": "sit-void", "created_at": "2026-12-03T00:00:00Z", "submitted_at": "2026-12-03T00:30:00Z"},
            {"id": "m-missing", "test_id": "t-mix", "user_id": "u-1", "status": "submitted", "score": 38, "sitting_id": "sit-nope", "created_at": "2026-12-04T00:00:00Z", "submitted_at": "2026-12-04T00:30:00Z"},
            {"id": "m-released", "test_id": "t-mix", "user_id": "u-1", "status": "submitted", "score": 36, "sitting_id": "sit-released", "created_at": "2026-12-05T00:00:00Z", "submitted_at": "2026-12-05T00:30:00Z"},
        ],
    }
    out, _ = _call_list(monkeypatch, tables)
    by_id = {it["id"]: it for it in out["items"]}
    assert by_id["t-only-sealed"]["user_best_score"] is None
    assert by_id["t-only-sealed"]["user_attempt_count"] == 0
    assert by_id["t-only-sealed"]["user_submitted_attempt_count"] == 0
    assert by_id["t-only-sealed"]["user_latest_attempt_id"] is None

    assert by_id["t-mix"]["user_best_score"] == 36
    assert by_id["t-mix"]["user_attempt_count"] == 2
    assert by_id["t-mix"]["user_submitted_attempt_count"] == 2
    assert by_id["t-mix"]["user_latest_attempt_id"] == "m-released"


def test_over_1000_attempts_are_paged_and_ordered_by_created_at_then_id(monkeypatch):
    attempts = [
        {
            "id": f"att-{i:04d}",
            "test_id": "t-1",
            "user_id": "u-1",
            "status": "submitted",
            "score": 30 if i < 1200 else 38,
            "created_at": "2026-12-01T00:00:00Z",
            "submitted_at": f"2026-12-01T00:{i // 60:02d}:{i % 60:02d}Z",
        }
        for i in range(1250)
    ]
    tables = {
        "reading_public_practice_catalog": [_seed_test()],
        "reading_test_attempts": attempts,
    }
    out, db = _call_list(monkeypatch, tables)
    item = out["items"][0]
    assert item["user_attempt_count"] == 1250
    assert item["user_submitted_attempt_count"] == 1250
    assert item["user_best_score"] == 38
    assert db.attempt_ranges == [(0, 999), (1000, 1999)]
    assert db.attempt_orders[0] == [("created_at", False), ("id", False)]


def test_attempts_and_sittings_read_errors_fail_closed_with_flag(monkeypatch):
    tables = {
        "reading_public_practice_catalog": [_seed_test()],
        "reading_test_attempts": [
            {"id": "a1", "test_id": "t-1", "user_id": "u-1", "status": "submitted", "score": 35, "sitting_id": "sit-1", "created_at": "2026-12-01T00:00:00Z"},
        ],
    }
    for fail in (("reading_test_attempts",), ("mock_exam_sittings",)):
        out, _ = _call_list(monkeypatch, tables, fail_tables=fail)
        assert out["attempts_lookup_failed"] is True
        item = out["items"][0]
        assert item["user_best_score"] is None
        assert item["user_attempt_count"] == 0
        assert item["user_submitted_attempt_count"] == 0
        assert item["user_latest_attempt_id"] is None


def test_review_link_skips_attempt_pending_confidence_capture(monkeypatch):
    tables = {
        "reading_public_practice_catalog": [_seed_test("t-fallback"), _seed_test("t-all-blocked", "RT-2")],
        "web_explanation_objects": [
            {"reading_test_id": "t-fallback", "is_current": True},
            {"reading_test_id": "t-all-blocked", "is_current": True},
        ],
        "reading_tests": [
            {"id": "t-fallback", "web_explanation_mode": "required"},
            {"id": "t-all-blocked", "web_explanation_mode": "required"},
        ],
        "mock_post_test_captures": [
            {"reading_attempt_id": "old-captured"},
        ],
        "reading_test_attempts": [
            {"id": "old-captured", "test_id": "t-fallback", "user_id": "u-1", "status": "submitted", "score": 30, "created_at": "2026-12-01T00:00:00Z", "submitted_at": "2026-12-01T00:30:00Z"},
            {"id": "new-uncaptured", "test_id": "t-fallback", "user_id": "u-1", "status": "submitted", "score": 37, "created_at": "2026-12-02T00:00:00Z", "submitted_at": "2026-12-02T00:30:00Z"},
            {"id": "only-uncaptured", "test_id": "t-all-blocked", "user_id": "u-1", "status": "submitted", "score": 33, "created_at": "2026-12-02T00:00:00Z", "submitted_at": "2026-12-02T00:30:00Z"},
        ],
    }
    out, _ = _call_list(monkeypatch, tables)
    by_id = {it["id"]: it for it in out["items"]}
    # Mục 922 · D-1194: attempts awaiting confidence capture are excluded from
    # user_best_score as well as user_latest_attempt_id while staying counted.
    assert by_id["t-fallback"]["user_best_score"] == 30
    assert by_id["t-fallback"]["user_submitted_attempt_count"] == 2
    assert by_id["t-fallback"]["user_latest_attempt_id"] == "old-captured"

    assert by_id["t-all-blocked"]["user_best_score"] is None
    assert by_id["t-all-blocked"]["user_submitted_attempt_count"] == 1
    assert by_id["t-all-blocked"]["user_latest_attempt_id"] is None


def test_review_link_stays_off_for_every_pending_test_past_the_row_cap(monkeypatch):
    ids = [f"t-{i:02d}" for i in range(28)]
    tables = {
        "reading_public_practice_catalog": [_seed_test(tid, f"RT-{tid}") for tid in ids],
        "web_explanation_objects": [
            {"id": f"{tid}-{q:02d}", "reading_test_id": tid, "is_current": True}
            for tid in ids for q in range(1, 41)
        ],
        "reading_tests": [{"id": tid, "web_explanation_mode": "required"} for tid in ids],
        "reading_test_attempts": [
            {"id": f"a-{tid}", "test_id": tid, "user_id": "u-1", "status": "submitted", "score": 30,
             "created_at": "2026-12-01T00:00:00Z", "submitted_at": "2026-12-01T00:30:00Z"}
            for tid in ids
        ],
    }
    out, _ = _call_list(monkeypatch, tables)
    assert len(out["items"]) == 28
    assert [it["id"] for it in out["items"] if it["user_latest_attempt_id"]] == []
