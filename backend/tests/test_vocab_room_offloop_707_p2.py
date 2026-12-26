"""Mục 707 PR 2 (D-833, VOCAB-ROOM-OFFLOOP-1): remaining 10 flashcards routes off-loop.

Covers LoopGate proof for all 10 routes offloaded after mục 693 in
routers/flashcards.py:
- 6 reads: get_due_cards, get_due_count, get_stack (manual + auto:due),
  list_cards_in_stack (manual + auto:due), preview_stack, list_vocab_topics
- 4 writes: create_stack, add_card_to_stack, remove_card_from_stack, delete_stack
"""

from __future__ import annotations

import asyncio
import sys
import threading
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from tests.loop_gate import LoopGate, until

USER_ID = "user-707-p2"
STACK_ID = "stack-707-1"
VOCAB_ID = "vocab-707-1"


class _FakeRes:
    def __init__(self, data: Any, count: int | None = None):
        self.data = data
        self.count = count if count is not None else (len(data) if isinstance(data, list) else 0)


class _FakeQuery:
    def __init__(self, table_name: str, store: dict[str, list[dict]], *, on_execute=None):
        self.table_name = table_name
        self.store = store
        self._on_execute = on_execute
        self._eq: list[tuple[str, Any]] = []
        self._neq: list[tuple[str, Any]] = []
        self._in: tuple[str, list] | None = None
        self._lte: list[tuple[str, Any]] = []
        self._gt: list[tuple[str, Any]] = []
        self._is: list[tuple[str, Any]] = []
        self._limit: int | None = None
        self._insert: list[dict] | None = None
        self._delete = False
        self.not_ = self

    def select(self, _cols, count=None):
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def neq(self, col, val):
        self._neq.append((col, val))
        return self

    def in_(self, col, values):
        self._in = (col, list(values))
        return self

    def is_(self, col, val):
        self._is.append((col, val))
        return self

    def lte(self, col, val):
        self._lte.append((col, val))
        return self

    def gte(self, col, val):
        return self

    def gt(self, col, val):
        self._gt.append((col, val))
        return self

    def or_(self, _expr):
        return self

    def filter(self, _col, _op, _val):
        return self

    def order(self, _col, desc=False):
        return self

    def limit(self, n):
        self._limit = n
        return self

    def insert(self, rows):
        self._insert = list(rows) if isinstance(rows, list) else [rows]
        return self

    def delete(self):
        self._delete = True
        return self

    def execute(self):
        if self._on_execute is not None:
            self._on_execute(self)
        table = self.store.setdefault(self.table_name, [])
        if self._insert is not None:
            inserted = []
            for row in self._insert:
                r = dict(row)
                r.setdefault("id", f"{self.table_name}-{len(table) + 1}")
                r.setdefault("created_at", "2026-12-20T00:00:00+00:00")
                table.append(r)
                inserted.append(dict(r))
            return _FakeRes(inserted, count=len(inserted))

        rows = list(table)
        for col, val in self._eq:
            if "." in col:
                continue
            rows = [r for r in rows if r.get(col) == val]
        for col, val in self._neq:
            if "." in col:
                continue
            rows = [r for r in rows if r.get(col) != val]
        if self._in is not None:
            col, values = self._in
            rows = [r for r in rows if r.get(col) in values]
        if self._delete:
            deleted = list(rows)
            for row in deleted:
                table.remove(row)
            return _FakeRes([dict(r) for r in deleted], count=len(deleted))

        total = len(rows)
        if self._limit is not None:
            rows = rows[: self._limit]
        return _FakeRes([dict(r) for r in rows], count=total)


class _FakeClient:
    def __init__(self, store: dict[str, list[dict]], *, on_execute=None):
        self.store = store
        self._on_execute = on_execute

    def table(self, name: str):
        self.store.setdefault(name, [])
        return _FakeQuery(name, self.store, on_execute=self._on_execute)


def _base_store() -> dict[str, list[dict]]:
    return {
        "user_vocabulary": [
            {
                "id": VOCAB_ID,
                "user_id": USER_ID,
                "headword": "resilient",
                "audio_headword": "",
                "definition_vi": "kiên cường",
                "definition_en": "able to recover quickly",
                "ipa": "",
                "example_sentence": "",
                "context_sentence": "",
                "topic": "education",
                "category": "",
                "source_type": "manual",
                "is_archived": False,
                "is_skipped": False,
                "is_pending": False,
                "created_at": "2026-12-20T00:00:00+00:00",
            }
        ],
        "flashcard_stacks": [
            {
                "id": STACK_ID,
                "user_id": USER_ID,
                "name": "IELTS Core",
                "type": "manual",
                "filter_config": None,
                "created_at": "2026-12-20T00:00:00+00:00",
            }
        ],
        "flashcard_cards": [
            {
                "id": "card-1",
                "stack_id": STACK_ID,
                "vocabulary_id": VOCAB_ID,
                "added_at": "2026-12-20T00:00:00+00:00",
                "user_vocabulary": {
                    "id": VOCAB_ID,
                    "headword": "resilient",
                    "audio_headword": "",
                    "definition_vi": "kiên cường",
                    "definition_en": "able to recover quickly",
                    "ipa": "",
                    "example_sentence": "",
                    "context_sentence": "",
                    "topic": "education",
                    "category": "",
                    "source_type": "manual",
                    "created_at": "2026-12-20T00:00:00+00:00",
                    "is_skipped": False,
                },
            }
        ],
        "flashcard_reviews": [
            {
                "vocabulary_id": VOCAB_ID,
                "interval_days": 1,
                "ease_factor": 2.5,
                "review_count": 1,
                "lapse_count": 0,
                "last_reviewed_at": "2026-12-19T00:00:00+00:00",
                "next_review_at": "2026-12-20T00:00:00+00:00",
            }
        ],
    }


def _patch_common(monkeypatch, fc, store, *, on_execute=None):
    async def _fake_user(_auth):
        return {"id": USER_ID, "email": "learner@example.com"}

    client = _FakeClient(store, on_execute=on_execute)
    monkeypatch.setattr(fc, "get_supabase_user", _fake_user)
    monkeypatch.setattr(fc, "_require_flashcards_enabled", lambda _uid: None)
    monkeypatch.setattr(fc, "_user_sb", lambda _tok: client)
    monkeypatch.setattr(fc, "_with_audio", lambda cards: cards)
    return client


async def _assert_off_loop(gate: LoopGate, coro):
    loop_thread = threading.get_ident()
    task = asyncio.create_task(coro)
    assert await until(lambda: gate.inside >= 1, stop=task), "handler never parked DB call"
    assert not task.done()
    assert not gate.timed_out
    assert all(tid != loop_thread for tid in gate.threads), gate.threads
    gate.release()
    result = await task
    assert not gate.timed_out
    return result


@pytest.mark.parametrize(
    "case",
    [
        "get_due_cards",
        "get_due_count",
        "get_stack_manual",
        "get_stack_auto_due",
        "list_cards_manual",
        "list_cards_auto_due",
        "preview_stack",
        "list_vocab_topics",
        "create_stack",
        "add_card_to_stack",
        "remove_card_from_stack",
        "delete_stack",
    ],
)
def test_remaining_10_flashcards_routes_keep_event_loop_free(monkeypatch, case):
    from routers import flashcards as fc

    gate = LoopGate()
    parked = threading.Event()

    def _on_execute(_query):
        if not parked.is_set():
            parked.set()
            gate.park()

    store = _base_store()
    _patch_common(monkeypatch, fc, store, on_execute=_on_execute)
    if case in ("get_due_count", "get_stack_auto_due"):
        def _fake_count(_sb, _uid):
            if not parked.is_set():
                parked.set()
                gate.park()
            return 1

        monkeypatch.setattr(fc, "_count_due_vocab", _fake_count)
    if case == "list_cards_auto_due":
        def _fake_due(_sb, _uid):
            if not parked.is_set():
                parked.set()
                gate.park()
            return list(store["user_vocabulary"])

        monkeypatch.setattr(fc, "_fetch_due_vocab_cards", _fake_due)

    async def _run():
        if case == "get_due_cards":
            return await _assert_off_loop(gate, fc.get_due_cards(limit=10, authorization="Bearer tok"))
        if case == "get_due_count":
            return await _assert_off_loop(gate, fc.get_due_count(authorization="Bearer tok"))
        if case == "get_stack_manual":
            return await _assert_off_loop(gate, fc.get_stack(STACK_ID, authorization="Bearer tok"))
        if case == "get_stack_auto_due":
            return await _assert_off_loop(gate, fc.get_stack("auto:due", authorization="Bearer tok"))
        if case == "list_cards_manual":
            return await _assert_off_loop(gate, fc.list_cards_in_stack(STACK_ID, authorization="Bearer tok"))
        if case == "list_cards_auto_due":
            return await _assert_off_loop(gate, fc.list_cards_in_stack("auto:due", authorization="Bearer tok"))
        if case == "preview_stack":
            return await _assert_off_loop(
                gate, fc.preview_stack(fc.PreviewRequest(filter_config={}), authorization="Bearer tok"),
            )
        if case == "list_vocab_topics":
            return await _assert_off_loop(gate, fc.list_vocab_topics(authorization="Bearer tok"))
        if case == "create_stack":
            return await _assert_off_loop(
                gate,
                fc.create_stack(
                    fc.CreateStackRequest(name="My Stack", filter_config={}), authorization="Bearer tok",
                ),
            )
        if case == "add_card_to_stack":
            return await _assert_off_loop(
                gate,
                fc.add_card_to_stack(
                    STACK_ID, fc.AddCardRequest(vocabulary_id=VOCAB_ID), authorization="Bearer tok",
                ),
            )
        if case == "remove_card_from_stack":
            return await _assert_off_loop(
                gate, fc.remove_card_from_stack(STACK_ID, VOCAB_ID, authorization="Bearer tok"),
            )
        return await _assert_off_loop(gate, fc.delete_stack(STACK_ID, authorization="Bearer tok"))

    result = asyncio.run(_run())
    if case not in ("remove_card_from_stack", "delete_stack"):
        assert result is not None
    else:
        assert result is None
