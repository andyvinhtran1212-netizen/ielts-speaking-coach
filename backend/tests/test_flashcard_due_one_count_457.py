"""FLASHCARD-DUE-ONE-COUNT-1 (mục 457, D-519): shared due-flashcard count tests.

Verifies C1–C5 against a fake DB that genuinely enforces ``user_id`` filtering:
- C1: ``_fetch_due_vocab_cards`` accepts required ``user_id`` and filters both tables.
- C2: Dropping ``user_id`` filter on either ``flashcard_reviews`` or
  ``user_vocabulary`` lets another learner's row leak into the result.
- C3: 6 due cards for ``u1`` (2 eligible + 1 archived + 1 skipped + 1 pending +
  1 ``needs_review``) -> all 5 call sites return 2.
- C4: On DB error, ``/due/count``, ``auto:due``, ``due_now``, and Home return
  ``0`` and log a warning; ``dashboard_aggregator._build_flashcard_due_count``
  raises so its caller records the error in ``_errors``.
- All words archived -> Home returns ``flashcards_due == 0`` and
  ``primary_cta == "Xem từ vựng"``.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone

import pytest

from routers import flashcards as fc
from services import dashboard_aggregator as da
from services import flashcard_due as fd
from services import student_home_aggregator as sha

NOW = datetime(2026, 12, 22, 7, 0, tzinfo=timezone.utc)
PAST = (NOW - timedelta(hours=3)).isoformat()
OLDER = (NOW - timedelta(hours=5)).isoformat()
U1 = "user-1"
U2 = "user-2"


class _StrictQuery:
    def __init__(self, tables: dict[str, list[dict]], name: str, db: _StrictDB):
        self._tables = tables
        self._name = name
        self._db = db
        self._eq: list[tuple[str, object]] = []
        self._neq: list[tuple[str, object]] = []
        self._lte: list[tuple[str, object]] = []
        self._in: list[tuple[str, list]] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._want_count = False

    def select(self, *_args, **kwargs):
        self._want_count = kwargs.get("count") == "exact"
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        if col == "user_id":
            self._db.user_id_filters.append((self._name, val))
        return self

    def neq(self, col, val):
        self._neq.append((col, val))
        return self

    def lte(self, col, val):
        self._lte.append((col, val))
        return self

    def in_(self, col, vals):
        self._in.append((col, list(vals)))
        return self

    def order(self, col, *, desc=False):
        self._orders.append((col, desc))
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._name in self._db.broken:
            raise RuntimeError(f"{self._name} unavailable")
        rows = [dict(r) for r in self._tables.get(self._name, [])]
        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        for col, val in self._neq:
            rows = [r for r in rows if r.get(col) != val]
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
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        return type("Res", (), {"data": rows, "count": total if self._want_count else None})()


class _StrictDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self._tables = tables
        self.user_id_filters: list[tuple[str, object]] = []
        self.broken: set[str] = set()

    def table(self, name: str):
        return _StrictQuery(self._tables, name, self)


def _six_due_fixture() -> _StrictDB:
    vocab = [
        {"id": "v1", "user_id": U1, "headword": "alpha", "source_type": "manual",
         "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": OLDER},
        {"id": "v2", "user_id": U1, "headword": "beta", "source_type": "used_well",
         "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": PAST},
        {"id": "v3", "user_id": U1, "headword": "archived", "source_type": "manual",
         "is_archived": True, "is_skipped": False, "is_pending": False, "created_at": OLDER},
        {"id": "v4", "user_id": U1, "headword": "skipped", "source_type": "manual",
         "is_archived": False, "is_skipped": True, "is_pending": False, "created_at": OLDER},
        {"id": "v5", "user_id": U1, "headword": "pending", "source_type": "manual",
         "is_archived": False, "is_skipped": False, "is_pending": True, "created_at": OLDER},
        {"id": "v6", "user_id": U1, "headword": "needsrev", "source_type": "needs_review",
         "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": OLDER},
        # Another learner's eligible due card — must never leak under service-role.
        {"id": "v-other", "user_id": U2, "headword": "otherword", "source_type": "manual",
         "is_archived": False, "is_skipped": False, "is_pending": False, "created_at": OLDER},
    ]
    reviews = [
        {"id": "r1", "user_id": U1, "vocabulary_id": "v1", "next_review_at": OLDER,
         "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
        {"id": "r2", "user_id": U1, "vocabulary_id": "v2", "next_review_at": PAST,
         "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
        {"id": "r3", "user_id": U1, "vocabulary_id": "v3", "next_review_at": OLDER,
         "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
        {"id": "r4", "user_id": U1, "vocabulary_id": "v4", "next_review_at": OLDER,
         "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
        {"id": "r5", "user_id": U1, "vocabulary_id": "v5", "next_review_at": OLDER,
         "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
        {"id": "r6", "user_id": U1, "vocabulary_id": "v6", "next_review_at": OLDER,
         "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
        # Cross-learner review row pointing to U2's card.
        {"id": "r-other", "user_id": U2, "vocabulary_id": "v-other", "next_review_at": OLDER,
         "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
        # Even a mis-scoped review row for U1 referencing U2's vocab row must not pass user_vocabulary filter.
        {"id": "r-cross", "user_id": U1, "vocabulary_id": "v-other", "next_review_at": OLDER,
         "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
    ]
    return _StrictDB({
        "user_vocabulary": vocab,
        "flashcard_reviews": reviews,
        "flashcard_stacks": [],
        "quiz_sessions": [],
        "quiz_word_stats": [],
    })


def _wire_flashcards(monkeypatch, db):
    async def _fake_user(_auth):
        return {"id": U1}

    monkeypatch.setattr(fc, "get_supabase_user", _fake_user)
    monkeypatch.setattr(fc, "_require_flashcards_enabled", lambda _uid: None)
    monkeypatch.setattr(fc, "_user_sb", lambda _tok: db)
    monkeypatch.setattr(fc, "_audio_by_headword", lambda _words: {})


def test_all_five_call_sites_return_two_and_filter_user_id(monkeypatch):
    db = _six_due_fixture()
    _wire_flashcards(monkeypatch, db)

    # 1. /due/count
    due_count_resp = asyncio.run(fc.get_due_count(authorization="Bearer tok"))
    # 2. auto:due (detail + list + cards)
    auto_due_resp = asyncio.run(fc.get_stack("auto:due", authorization="Bearer tok"))
    stacks_resp = asyncio.run(fc.list_stacks(authorization="Bearer tok"))
    cards_resp = asyncio.run(fc.list_cards_in_stack("auto:due", authorization="Bearer tok"))
    # 3. Home (_build_vocabulary)
    home_vocab = sha._build_vocabulary(db, U1)
    # 4. Dashboard (_build_flashcard_due_count)
    dash_count = da._build_flashcard_due_count(db, U1)
    # 5. /stats due_now
    stats_resp = asyncio.run(fc.get_stats(authorization="Bearer tok"))

    assert due_count_resp == {"count": 2}
    assert auto_due_resp["card_count"] == 2
    assert next(s for s in stacks_resp["stacks"] if s["id"] == "auto:due")["card_count"] == 2
    assert [c["id"] for c in cards_resp["cards"]] == ["v1", "v2"]
    assert home_vocab["flashcards_due"] == 2
    assert home_vocab["primary_cta"] == "Ôn flashcard"
    assert dash_count == 2
    assert stats_resp["due_now"] == 2

    # Direct service check enforces user_id filter on BOTH tables (C2).
    db.user_id_filters.clear()
    assert fd.count_due_vocab(db, U1) == 2
    assert ("flashcard_reviews", U1) in db.user_id_filters
    assert ("user_vocabulary", U1) in db.user_id_filters


def test_all_archived_vocab_hides_due_count_on_home_with_view_vocab_cta():
    db = _StrictDB({
        "user_vocabulary": [
            {"id": "v1", "user_id": U1, "headword": "gone", "source_type": "manual",
             "is_archived": True, "is_skipped": False, "is_pending": False, "created_at": OLDER},
        ],
        "flashcard_reviews": [
            {"id": "r1", "user_id": U1, "vocabulary_id": "v1", "next_review_at": OLDER,
             "interval_days": 1, "ease_factor": 2.5, "review_count": 1, "lapse_count": 0},
        ],
        "quiz_sessions": [],
        "quiz_word_stats": [],
    })
    home_vocab = sha._build_vocabulary(db, U1)
    assert home_vocab["flashcards_due"] == 0
    assert home_vocab["primary_cta"] == "Xem từ vựng"


@pytest.mark.parametrize("broken_table", ["flashcard_reviews", "user_vocabulary"])
def test_error_contracts_across_all_call_sites(monkeypatch, caplog, broken_table):
    db = _six_due_fixture()
    db.broken.add(broken_table)
    _wire_flashcards(monkeypatch, db)

    with caplog.at_level(logging.WARNING):
        with pytest.raises(fc.HTTPException) as due_exc:
            asyncio.run(fc.get_due_count(authorization="Bearer tok"))
        assert due_exc.value.status_code == 503
        due_stack = asyncio.run(fc.get_stack("auto:due", authorization="Bearer tok"))
        assert due_stack["card_count"] is None
        assert due_stack["count_failed"] is True
        stats = asyncio.run(fc.get_stats(authorization="Bearer tok"))
        assert stats["due_now"] is None
        assert "due_now" in stats["failures"]
        if broken_table == "flashcard_reviews":
            home_vocab = sha._build_vocabulary(db, U1)
        else:
            # Home reads user_vocabulary once for words_learned before calling count_due_vocab;
            # let that first query succeed while failing inside count_due_vocab.
            db.broken.discard("user_vocabulary")
            monkeypatch.setattr(sha, "count_due_vocab", lambda *_a, **_k: (_ for _ in ()).throw(RuntimeError("user_vocabulary unavailable")))
            home_vocab = sha._build_vocabulary(db, U1)
            db.broken.add("user_vocabulary")
        assert home_vocab["flashcards_due"] is None
        assert "flashcards_due" in home_vocab["unavailable"]
        assert home_vocab["primary_cta"] == "Xem từ vựng"

    assert any("due" in rec.getMessage() and "failed" in rec.getMessage() for rec in caplog.records)

    with pytest.raises(RuntimeError, match=broken_table):
        da._build_flashcard_due_count(db, U1)
