"""Mục 857 (on 849 Nhánh 1 @ 375d7dea2): flat read count for flashcard list_stacks.

Guarantees:
1. Total DB reads on the caller-scoped client ``sb`` stay constant as manual
   stacks grow from 2 to 20 (no per-stack N+1 loop).
2. Only flashcard-eligible vocab rows are counted (excludes archived, skipped,
   pending, and ``needs_review``).
3. On read failure, ``data=None``, malformed rows, or pagination truncation,
   manual stacks return ``card_count=None`` and ``count_failed=True`` (never
   silent ``0``).
"""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from routers import flashcards as fc


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._cols = ""
        self._filters: list[tuple] = []
        self._range: tuple[int, int] | None = None

    def select(self, cols: str = "*", count: str | None = None):
        self._cols = cols
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val):
        self._filters.append(("neq", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in_", col, list(vals)))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def _val(self, row: dict, col: str):
        if col.startswith("user_vocabulary."):
            v = row.get("user_vocabulary")
            return v.get(col.split(".", 1)[1]) if isinstance(v, dict) else None
        return row.get(col)

    def _matches(self, row: dict) -> bool:
        for f in self._filters:
            if f[0] == "eq" and self._val(row, f[1]) != f[2]:
                return False
            if f[0] == "neq" and self._val(row, f[1]) == f[2]:
                return False
            if f[0] == "in_" and self._val(row, f[1]) not in f[2]:
                return False
        return True

    def execute(self):
        self._db.calls.append(self._table)
        if self._table in self._db.errors:
            raise self._db.errors[self._table]
        if self._table in self._db.raw_override:
            return SimpleNamespace(data=self._db.raw_override[self._table], count=None)
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        if self._table == "flashcard_cards" and "user_vocabulary!inner(" in self._cols:
            vocab_by_id = {v["id"]: v for v in self._db.tables.get("user_vocabulary", [])}
            joined = []
            for card in rows:
                v = vocab_by_id.get(card.get("vocabulary_id"))
                if v is not None:
                    joined.append({**card, "user_vocabulary": dict(v)})
            rows = joined
        matched = [r for r in rows if self._matches(r)]
        if self._range is not None:
            start, end = self._range
            matched = matched[start:end + 1]
        return SimpleNamespace(data=matched, count=None)


class _FakeDB:
    def __init__(self, tables: dict, *, errors: dict | None = None, raw_override: dict | None = None):
        self.tables = tables
        self.errors = errors or {}
        self.raw_override = raw_override or {}
        self.calls: list[str] = []

    def table(self, name: str):
        return _FakeQuery(self, name)


def _run_list_stacks(db: _FakeDB) -> dict:
    with (
        patch.object(fc, "_require_flashcards_enabled"),
        patch.object(fc, "_user_sb", return_value=db),
        patch.object(fc, "_count_due_vocab", return_value=0),
        patch.object(fc, "_count_user_vocab", return_value=0),
        patch.object(fc, "_count_struggling_vocab", return_value=0),
    ):
        return fc._list_stacks_sync("u-1", "tok")


def test_list_stacks_read_count_flat_from_2_to_20_and_eligible_only():
    vocab = [
        {"id": "v-ok", "is_archived": False, "is_skipped": False, "is_pending": False, "source_type": "used_well"},
        {"id": "v-arch", "is_archived": True, "is_skipped": False, "is_pending": False, "source_type": "used_well"},
        {"id": "v-skip", "is_archived": False, "is_skipped": True, "is_pending": False, "source_type": "used_well"},
        {"id": "v-pend", "is_archived": False, "is_skipped": False, "is_pending": True, "source_type": "used_well"},
        {"id": "v-bad", "is_archived": False, "is_skipped": False, "is_pending": False, "source_type": "needs_review"},
    ]

    counts_by_n: dict[int, int] = {}
    for n in (2, 20):
        stacks = [{"id": f"st-{i}", "name": f"Stack {i}", "type": "manual", "created_at": "2026-12-01"} for i in range(n)]
        cards = []
        cid = 0
        for i in range(n):
            for v in vocab:
                cid += 1
                cards.append({"id": f"c-{cid:04d}", "stack_id": f"st-{i}", "vocabulary_id": v["id"]})
        db = _FakeDB({"flashcard_stacks": stacks, "flashcard_cards": cards, "user_vocabulary": vocab})
        out = _run_list_stacks(db)
        counts_by_n[n] = len(db.calls)
        manual = [s for s in out["stacks"] if s["type"] == "manual"]
        assert len(manual) == n
        for s in manual:
            # Only v-ok is eligible; archived/skipped/pending/needs_review are excluded.
            assert s["card_count"] == 1
            assert s["count_failed"] is False

    # 1 read for flashcard_stacks + 1 grouped read for flashcard_cards for both 2 and 20 stacks.
    assert counts_by_n == {2: 2, 20: 2}


def test_list_stacks_fails_closed_with_null_and_flag_on_errors_and_bad_data():
    stacks = [
        {"id": "st-1", "name": "One", "type": "manual", "created_at": "2026-12-01"},
        {"id": "st-2", "name": "Two", "type": "manual", "created_at": "2026-12-02"},
    ]
    cases = [
        _FakeDB({"flashcard_stacks": stacks}, errors={"flashcard_cards": RuntimeError("db down")}),
        _FakeDB({"flashcard_stacks": stacks}, raw_override={"flashcard_cards": None}),
        _FakeDB({"flashcard_stacks": stacks}, raw_override={"flashcard_cards": ["not-a-dict"]}),
    ]
    for db in cases:
        out = _run_list_stacks(db)
        manual = [s for s in out["stacks"] if s["type"] == "manual"]
        assert len(manual) == 2
        for s in manual:
            assert s["card_count"] is None
            assert s["count_failed"] is True


def test_list_stacks_paginates_dedupes_and_fails_closed_when_capped(monkeypatch):
    vocab = [{"id": "v-ok", "is_archived": False, "is_skipped": False, "is_pending": False, "source_type": "manual"}]
    stacks = [
        {"id": "st-a", "name": "A", "type": "manual", "created_at": "2026-12-01"},
        {"id": "st-b", "name": "B", "type": "manual", "created_at": "2026-12-02"},
    ]
    cards = [
        {"id": f"c-{i:02d}", "stack_id": "st-a" if i % 2 == 0 else "st-b", "vocabulary_id": "v-ok"}
        for i in range(5)
    ]
    monkeypatch.setattr(fc, "_STACK_COUNT_PAGE_SIZE", 2)
    monkeypatch.setattr(fc, "_STACK_COUNT_MAX_PAGES", 5)

    db = _FakeDB({"flashcard_stacks": stacks, "flashcard_cards": cards, "user_vocabulary": vocab})
    out = _run_list_stacks(db)
    by_id = {s["id"]: s for s in out["stacks"] if s["type"] == "manual"}
    assert by_id["st-a"]["card_count"] == 3
    assert by_id["st-b"]["card_count"] == 2
    assert by_id["st-a"]["count_failed"] is False
    assert by_id["st-b"]["count_failed"] is False

    # If the cap is reached while pages are still full, fail closed instead of truncating.
    monkeypatch.setattr(fc, "_STACK_COUNT_MAX_PAGES", 2)
    db_capped = _FakeDB({"flashcard_stacks": stacks, "flashcard_cards": cards, "user_vocabulary": vocab})
    out_capped = _run_list_stacks(db_capped)
    for s in (s for s in out_capped["stacks"] if s["type"] == "manual"):
        assert s["card_count"] is None
        assert s["count_failed"] is True


def test_list_stacks_empty_manual_stacks_skips_cards_query():
    db = _FakeDB({"flashcard_stacks": []})
    out = _run_list_stacks(db)
    assert [s["id"] for s in out["stacks"]] == list(fc.AUTO_STACK_IDS)
    assert db.calls == ["flashcard_stacks"]
