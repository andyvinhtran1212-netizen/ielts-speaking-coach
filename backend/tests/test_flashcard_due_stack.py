"""Route-level tests for D-218 (`auto:due` auto-stack and shared `/due/count`)."""
from __future__ import annotations

import asyncio
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import flashcards as fc


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _Query:
    def __init__(self, tables: dict[str, list[dict]], name: str, db: _FakeDB):
        self._tables = tables
        self._name = name
        self._db = db
        self._eq: list[tuple[str, object]] = []
        self._neq: list[tuple[str, object]] = []
        self._gt: list[tuple[str, object]] = []
        self._lte: list[tuple[str, object]] = []
        self._in: list[tuple[str, list]] = []
        self._orders: list[tuple[str, bool]] = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._want_count = False

    def select(self, *_args, **kwargs):
        self._want_count = kwargs.get("count") == "exact"
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def neq(self, col, val):
        self._neq.append((col, val))
        return self

    def gt(self, col, val):
        self._gt.append((col, val))
        return self

    def lte(self, col, val):
        self._lte.append((col, val))
        return self

    def in_(self, col, vals):
        vals_list = list(vals)
        self._in.append((col, vals_list))
        self._db.in_calls.append((self._name, col, vals_list))
        return self

    def order(self, col, *, desc=False):
        self._orders.append((col, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        rows = [dict(r) for r in self._tables.get(self._name, [])]
        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        for col, val in self._neq:
            rows = [r for r in rows if r.get(col) != val]
        for col, val in self._gt:
            rows = [r for r in rows if (r.get(col) or 0) > val]
        for col, val in self._lte:
            rows = [r for r in rows if str(r.get(col) or "") <= str(val)]
        for col, vals in self._in:
            allowed = set(vals)
            rows = [r for r in rows if r.get(col) in allowed]
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        total = len(rows)
        if self._range is not None:
            start, end = self._range
            self._db.ranges.append((self._name, start, end))
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        # Simulate PostgREST max-rows=1000 cap so unpaged >1000 reads fail.
        rows = rows[:1000]
        res = type("Result", (), {"data": rows, "count": total if self._want_count else None})()
        return res


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self._tables = tables
        self.ranges: list[tuple[str, int, int]] = []
        self.in_calls: list[tuple[str, str, list]] = []

    def table(self, name: str):
        return _Query(self._tables, name, self)


def _setup(monkeypatch, *, enabled: bool = True):
    now = datetime.now(timezone.utc)
    t_oldest = (now - timedelta(hours=3)).isoformat()
    t_newer = (now - timedelta(minutes=10)).isoformat()
    t_future = (now + timedelta(days=2)).isoformat()

    tables = {
        "user_vocabulary": [
            {"id": "v-due-2", "user_id": "learner-1", "headword": "mitigate", "source_type": "manual",
             "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": t_oldest},
            {"id": "v-due-1", "user_id": "learner-1", "headword": "alleviate", "source_type": "used_well",
             "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": t_newer},
            {"id": "v-future", "user_id": "learner-1", "headword": "futureword", "source_type": "manual",
             "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": t_newer},
            {"id": "v-archived", "user_id": "learner-1", "headword": "archived", "source_type": "manual",
             "is_archived": True, "is_skipped": False, "is_pending": False, "created_at": t_oldest},
            {"id": "v-skipped", "user_id": "learner-1", "headword": "skipped", "source_type": "manual",
             "is_archived": False, "is_skipped": True, "is_pending": False, "created_at": t_oldest},
            {"id": "v-pending", "user_id": "learner-1", "headword": "pending", "source_type": "manual",
             "is_archived": False, "is_skipped": False, "is_pending": True, "created_at": t_oldest},
            {"id": "v-needs-rev", "user_id": "learner-1", "headword": "grammarerr", "source_type": "needs_review",
             "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": t_oldest},
            {"id": "v-lapse-only", "user_id": "learner-1", "headword": "struggled", "source_type": "manual",
             "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": t_oldest},
        ],
        "flashcard_reviews": [
            {"id": "r1", "user_id": "learner-1", "vocabulary_id": "v-due-2", "next_review_at": t_newer,
             "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
            {"id": "r2", "user_id": "learner-1", "vocabulary_id": "v-due-1", "next_review_at": t_oldest,
             "interval_days": 0, "ease_factor": 2.3, "review_count": 2, "lapse_count": 0},
            {"id": "r3", "user_id": "learner-1", "vocabulary_id": "v-future", "next_review_at": t_future,
             "interval_days": 4, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
            {"id": "r4", "user_id": "learner-1", "vocabulary_id": "v-archived", "next_review_at": t_oldest,
             "interval_days": 0, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
            {"id": "r5", "user_id": "learner-1", "vocabulary_id": "v-skipped", "next_review_at": t_oldest,
             "interval_days": 0, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
            {"id": "r6", "user_id": "learner-1", "vocabulary_id": "v-pending", "next_review_at": t_oldest,
             "interval_days": 0, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
            {"id": "r7", "user_id": "learner-1", "vocabulary_id": "v-needs-rev", "next_review_at": t_oldest,
             "interval_days": 0, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
            {"id": "r8", "user_id": "learner-1", "vocabulary_id": "v-lapse-only", "next_review_at": t_future,
             "interval_days": 3, "ease_factor": 2.1, "review_count": 3, "lapse_count": 2},
        ],
        "flashcard_stacks": [],
        "flashcard_cards": [],
    }
    db = _FakeDB(tables)

    async def _fake_auth(_authz):
        return {"id": "learner-1"}

    def _gate(_uid):
        if not enabled:
            raise HTTPException(403, "Flashcards disabled")

    monkeypatch.setattr(fc, "get_supabase_user", _fake_auth)
    monkeypatch.setattr(fc, "_require_flashcards_enabled", _gate)
    monkeypatch.setattr(fc, "_user_sb", lambda _token: db)
    monkeypatch.setattr(fc, "_audio_by_headword", lambda _words: {})
    return db


def test_auto_due_first_in_stacks_matches_detail_due_count_and_ordered_cards(monkeypatch):
    _setup(monkeypatch, enabled=True)

    stacks_out = _run(fc.list_stacks(authorization="Bearer jwt"))
    auto_ids = [s["id"] for s in stacks_out["stacks"]]
    assert auto_ids == ["auto:due", "auto:all_vocab", "auto:recent", "auto:needs_review"]
    assert stacks_out["stacks"][0]["name"] == "Đến hạn hôm nay"
    assert stacks_out["stacks"][0]["card_count"] == 2
    assert stacks_out["stacks"][1]["card_count"] == 4  # excludes archived/skipped/pending/needs_review
    assert stacks_out["stacks"][3]["card_count"] == 1  # lapse_count > 0 only

    detail_due = _run(fc.get_stack("auto:due", authorization="Bearer jwt"))
    due_count = _run(fc.get_due_count(authorization="Bearer jwt"))
    assert detail_due == {
        "id": "auto:due", "name": "Đến hạn hôm nay", "type": "auto", "card_count": 2,
        "count_failed": False,
    }
    assert due_count == {"count": 2}

    cards_out = _run(fc.list_cards_in_stack("auto:due", authorization="Bearer jwt"))
    assert cards_out["stack_id"] == "auto:due"
    # Ordered earliest next_review_at first; excludes non-due, archived, skipped, pending, needs_review.
    assert [c["id"] for c in cards_out["cards"]] == ["v-due-1", "v-due-2"]


def test_unknown_auto_stack_returns_404_and_flag_off_blocks_all(monkeypatch):
    _setup(monkeypatch, enabled=True)
    for call in (
        fc.get_stack("auto:foo", authorization="Bearer jwt"),
        fc.list_cards_in_stack("auto:foo", authorization="Bearer jwt"),
    ):
        with pytest.raises(HTTPException) as exc:
            _run(call)
        assert exc.value.status_code == 404

    _setup(monkeypatch, enabled=False)
    for call in (
        fc.list_stacks(authorization="Bearer jwt"),
        fc.get_stack("auto:due", authorization="Bearer jwt"),
        fc.list_cards_in_stack("auto:due", authorization="Bearer jwt"),
        fc.get_due_count(authorization="Bearer jwt"),
    ):
        with pytest.raises(HTTPException) as exc:
            _run(call)
        assert exc.value.status_code == 403


def test_auto_due_count_matches_cards_over_100_ineligible_rows(monkeypatch):
    db = _setup(monkeypatch, enabled=True)
    # Replace with 150 due review rows where earliest 105 are ineligible
    # (archived / skipped / needs_review) and remaining 45 are eligible.
    base_ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    vocab_rows = []
    review_rows = []
    expected_ids = []
    for idx in range(150):
        vid = f"v-{idx:03d}"
        ts = (base_ts + timedelta(minutes=idx)).isoformat()
        is_archived = idx < 40
        is_skipped = 40 <= idx < 75
        source_type = "needs_review" if 75 <= idx < 105 else "manual"
        vocab_rows.append({
            "id": vid,
            "user_id": "learner-1",
            "headword": f"word{idx}",
            "source_type": source_type,
            "is_archived": is_archived,
            "is_skipped": is_skipped,
            "is_pending": False,
            "created_at": ts,
        })
        review_rows.append({
            "id": f"r-{idx:03d}",
            "user_id": "learner-1",
            "vocabulary_id": vid,
            "next_review_at": ts,
            "interval_days": 1,
            "ease_factor": 2.5,
            "review_count": 1,
            "lapse_count": 0,
        })
        if idx >= 105:
            expected_ids.append(vid)

    db._tables["user_vocabulary"] = vocab_rows
    db._tables["flashcard_reviews"] = review_rows

    due_count = _run(fc.get_due_count(authorization="Bearer jwt"))
    detail_due = _run(fc.get_stack("auto:due", authorization="Bearer jwt"))
    cards_out = _run(fc.list_cards_in_stack("auto:due", authorization="Bearer jwt"))

    assert due_count["count"] == 45
    assert detail_due["card_count"] == 45
    assert [c["id"] for c in cards_out["cards"]] == expected_ids


def test_auto_due_paginates_past_1000_ineligible_reviews_and_chunks_vocab_ids(monkeypatch):
    db = _setup(monkeypatch, enabled=True)
    # 1,000 earliest due review rows are ineligible (archived / skipped / needs_review),
    # followed by 1 eligible due card at index 1000 -> crosses PostgREST 1000-row cap.
    base_ts = datetime(2026, 1, 1, tzinfo=timezone.utc)
    vocab_rows = []
    review_rows = []
    for idx in range(1001):
        vid = f"v-{idx:04d}"
        ts = (base_ts + timedelta(minutes=idx)).isoformat()
        vocab_rows.append({
            "id": vid,
            "user_id": "learner-1",
            "headword": f"word{idx}",
            "source_type": "needs_review" if idx < 1000 and idx % 3 == 2 else "manual",
            "is_archived": idx < 1000 and idx % 3 == 0,
            "is_skipped": idx < 1000 and idx % 3 == 1,
            "is_pending": False,
            "created_at": ts,
        })
        review_rows.append({
            "id": f"r-{idx:04d}",
            "user_id": "learner-1",
            "vocabulary_id": vid,
            "next_review_at": ts,
            "interval_days": 1,
            "ease_factor": 2.5,
            "review_count": 1,
            "lapse_count": 0,
        })

    db._tables["user_vocabulary"] = vocab_rows
    db._tables["flashcard_reviews"] = review_rows

    due_count = _run(fc.get_due_count(authorization="Bearer jwt"))
    cards_out = _run(fc.list_cards_in_stack("auto:due", authorization="Bearer jwt"))

    assert due_count == {"count": 1}
    assert [c["id"] for c in cards_out["cards"]] == ["v-1000"]
    assert ("flashcard_reviews", 0, 999) in db.ranges
    assert ("flashcard_reviews", 1000, 1999) in db.ranges
    vocab_in_sizes = [len(vals) for (t, col, vals) in db.in_calls if t == "user_vocabulary" and col == "id"]
    assert vocab_in_sizes and max(vocab_in_sizes) <= 200
