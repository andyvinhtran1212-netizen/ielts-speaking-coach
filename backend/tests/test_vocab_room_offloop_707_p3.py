"""Mục 707 PR 3 (D-833, VOCAB-ROOM-OFFLOOP-1): vocabulary_bank.py off-loop + striped lock.

Covers:
1. LoopGate proof for all 19 learner routes in routers/vocabulary_bank.py:
   - 8 reads: list_vocab, list_needs_review, list_pending, get_vocab_stats,
     get_recent_vocab, get_recent_vocab_updates, export_user_vocabulary, get_vocab_detail
   - 11 writes: confirm_pending, drop_pending, bulk_confirm_pending, restore_vocab,
     add_vocab_manual, update_vocab_status, archive_vocab, accept_suggestion,
     mark_vocab_fixed, skip_vocab, report_false_positive
2. add_vocab_manual runs services.lemmatizer.lemmatize off the event loop.
3. Mandatory Phản biện concurrency tests for the fixed-size per-user striped lock:
   - Two overlapping accept_suggestion calls for the same word create EXACTLY 1
     default stack and insert EXACTLY 1 card, and BOTH return flashcard_added=True.
   - Overlapping accept_suggestion + mark_vocab_fixed for the same user create
     EXACTLY 1 default stack and BOTH return flashcard_added=True.
   - Lock pool is fixed-size (64 locks) and never grows with user count.
"""

from __future__ import annotations

import asyncio
import sys
import threading
import types
from pathlib import Path
from typing import Any

import pytest
from fastapi import BackgroundTasks

sys.path.insert(0, str(Path(__file__).parent.parent))

from tests.loop_gate import LoopGate, until

USER_ID = "user-707-p3"
VOCAB_ID = "vocab-707-1"
VOCAB_ID_2 = "vocab-707-2"


class _FakeRes:
    def __init__(self, data: Any):
        self.data = data


class _FakeQuery:
    def __init__(self, table_name: str, store: dict[str, list[dict]], *, on_execute=None):
        self.table_name = table_name
        self.store = store
        self._on_execute = on_execute
        self._eq: list[tuple[str, Any]] = []
        self._in: tuple[str, list] | None = None
        self._neq: list[tuple[str, Any]] = []
        self._lt: list[tuple[str, Any]] = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._insert: list[dict] | None = None
        self._update: dict | None = None
        self._upsert: list[dict] | None = None

    def select(self, _cols):
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def neq(self, col, val):
        self._neq.append((col, val))
        return self

    def lt(self, col, val):
        self._lt.append((col, val))
        return self

    def in_(self, col, values):
        self._in = (col, list(values))
        return self

    def ilike(self, col, val):
        return self

    def order(self, _col, desc=False):
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def insert(self, rows):
        self._insert = list(rows) if isinstance(rows, list) else [rows]
        return self

    def update(self, payload):
        self._update = dict(payload)
        return self

    def upsert(self, rows, **_kw):
        self._upsert = list(rows) if isinstance(rows, list) else [rows]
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
                table.append(r)
                inserted.append(dict(r))
            return _FakeRes(inserted)
        if self._upsert is not None:
            upserted = []
            for row in self._upsert:
                r = dict(row)
                table.append(r)
                upserted.append(dict(r))
            return _FakeRes(upserted)

        rows = list(table)
        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        for col, val in self._neq:
            rows = [r for r in rows if r.get(col) != val]
        for col, val in self._lt:
            rows = [r for r in rows if r.get(col) is not None and r.get(col) < val]
        if self._in is not None:
            col, values = self._in
            rows = [r for r in rows if r.get(col) in values]
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        if self._update is not None:
            for r in rows:
                r.update(self._update)
        return _FakeRes([dict(r) for r in rows])


class _FakeClient:
    def __init__(self, store: dict[str, list[dict]], *, on_execute=None):
        self.store = store
        self._on_execute = on_execute

    def table(self, name: str):
        self.store.setdefault(name, [])
        return _FakeQuery(name, self.store, on_execute=self._on_execute)


def _base_store(source_type: str = "manual", *, is_pending: bool = False, is_archived: bool = False) -> dict[str, list[dict]]:
    return {
        "user_vocabulary": [
            {
                "id": VOCAB_ID,
                "user_id": USER_ID,
                "headword": "resilient",
                "source_type": source_type,
                "session_id": "sess-1",
                "created_at": "2026-12-20T00:00:00+00:00",
                "pending_created_at": "2026-12-20T00:00:00+00:00" if is_pending else None,
                "is_pending": is_pending,
                "is_archived": is_archived,
                "is_skipped": False,
            }
        ],
        "flashcard_reviews": [],
        "flashcard_stacks": [],
        "flashcard_cards": [],
        "user_d1_questions": [],
    }


def _patch_common(monkeypatch, vb, store, *, on_execute=None):
    async def _fake_auth(_auth):
        return {"id": USER_ID, "email": "learner@example.com"}

    client = _FakeClient(store, on_execute=on_execute)
    monkeypatch.setattr(vb, "_require_auth", _fake_auth)
    monkeypatch.setattr(vb, "_vocab_bank_enabled", lambda _uid: True)
    monkeypatch.setattr(vb, "_user_sb", lambda _tok: client)
    monkeypatch.setattr(vb, "_fire_event", lambda *_a, **_kw: None)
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
    "handler_name",
    [
        "list_vocab",
        "list_needs_review",
        "list_pending",
        "get_vocab_stats",
        "get_recent_vocab",
        "get_recent_vocab_updates",
        "export_user_vocabulary",
        "get_vocab_detail",
        "confirm_pending",
        "drop_pending",
        "bulk_confirm_pending",
        "restore_vocab",
        "add_vocab_manual",
        "update_vocab_status",
        "archive_vocab",
        "accept_suggestion",
        "mark_vocab_fixed",
        "skip_vocab",
        "report_false_positive",
    ],
)
def test_all_19_vocabulary_bank_routes_keep_event_loop_free(monkeypatch, handler_name):
    from routers import vocabulary_bank as vb

    gate = LoopGate()
    parked = threading.Event()

    def _on_execute(_query):
        if not parked.is_set():
            parked.set()
            gate.park()

    is_pending = handler_name in ("list_pending", "confirm_pending", "drop_pending", "bulk_confirm_pending")
    is_archived = handler_name == "restore_vocab"
    source_type = (
        "upgrade_suggested" if handler_name == "accept_suggestion"
        else "needs_review" if handler_name in ("mark_vocab_fixed", "list_needs_review")
        else "manual"
    )
    store = _base_store(source_type, is_pending=is_pending, is_archived=is_archived)
    _patch_common(monkeypatch, vb, store, on_execute=_on_execute)

    fake_lem = types.ModuleType("services.lemmatizer")
    fake_lem.lemmatize = lambda w: (w.lower(), "ADJ")
    fake_lem.lemma_version = lambda: "test-1"
    monkeypatch.setitem(sys.modules, "services.lemmatizer", fake_lem)

    bg = BackgroundTasks()

    async def _call():
        if handler_name == "list_vocab":
            return vb.list_vocab(authorization="Bearer tok")
        if handler_name == "list_needs_review":
            return vb.list_needs_review(authorization="Bearer tok")
        if handler_name == "list_pending":
            return vb.list_pending(authorization="Bearer tok")
        if handler_name == "get_vocab_stats":
            return vb.get_vocab_stats(authorization="Bearer tok")
        if handler_name == "get_recent_vocab":
            return vb.get_recent_vocab(session_id="sess-1", authorization="Bearer tok")
        if handler_name == "get_recent_vocab_updates":
            return vb.get_recent_vocab_updates(limit=10, authorization="Bearer tok")
        if handler_name == "export_user_vocabulary":
            return vb.export_user_vocabulary(format="json", authorization="Bearer tok")
        if handler_name == "get_vocab_detail":
            return vb.get_vocab_detail(VOCAB_ID, authorization="Bearer tok")
        if handler_name == "confirm_pending":
            return vb.confirm_pending(VOCAB_ID, bg, authorization="Bearer tok")
        if handler_name == "drop_pending":
            return vb.drop_pending(VOCAB_ID, authorization="Bearer tok")
        if handler_name == "bulk_confirm_pending":
            return vb.bulk_confirm_pending(
                vb.VocabPendingBulkConfirmRequest(ids=[VOCAB_ID]), bg, authorization="Bearer tok",
            )
        if handler_name == "restore_vocab":
            return vb.restore_vocab(VOCAB_ID, authorization="Bearer tok")
        if handler_name == "add_vocab_manual":
            return vb.add_vocab_manual(
                vb.VocabManualAddRequest(headword="tenacious"), authorization="Bearer tok",
            )
        if handler_name == "update_vocab_status":
            return vb.update_vocab_status(
                VOCAB_ID, vb.VocabUpdateStatusRequest(mastered=True), authorization="Bearer tok",
            )
        if handler_name == "archive_vocab":
            return vb.archive_vocab(VOCAB_ID, authorization="Bearer tok")
        if handler_name == "accept_suggestion":
            return vb.accept_suggestion(VOCAB_ID, add_to_default_stack=True, authorization="Bearer tok")
        if handler_name == "mark_vocab_fixed":
            return vb.mark_vocab_fixed(VOCAB_ID, add_to_default_stack=True, authorization="Bearer tok")
        if handler_name == "skip_vocab":
            return vb.skip_vocab(VOCAB_ID, authorization="Bearer tok")
        return vb.report_false_positive(
            VOCAB_ID, vb.VocabFPReportRequest(reason="wrong"), authorization="Bearer tok",
        )

    async def _run():
        coro = await _call()
        return await _assert_off_loop(gate, coro)

    result = asyncio.run(_run())
    assert result is not None


def test_add_vocab_manual_runs_lemmatize_off_loop(monkeypatch):
    from routers import vocabulary_bank as vb

    gate = LoopGate()
    store = _base_store()
    _patch_common(monkeypatch, vb, store)

    fake_lem = types.ModuleType("services.lemmatizer")

    def _slow_lemmatize(word: str):
        gate.park()
        return (word.lower(), "ADJ")

    fake_lem.lemmatize = _slow_lemmatize
    fake_lem.lemma_version = lambda: "test-1"
    monkeypatch.setitem(sys.modules, "services.lemmatizer", fake_lem)

    out = asyncio.run(
        _assert_off_loop(
            gate,
            vb.add_vocab_manual(
                vb.VocabManualAddRequest(headword="pragmatic"), authorization="Bearer tok",
            ),
        )
    )
    assert out["lemma"] == "pragmatic"


def test_concurrent_accept_same_word_single_stack_single_card_both_true(monkeypatch):
    """Phản biện mandatory case:

    Two overlapping accept_suggestion calls on the same word must serialize
    across BOTH _ensure_default_accept_stack AND _add_card_if_absent:
    - exactly 1 default stack created
    - exactly 1 card inserted (UNIQUE(stack_id, vocabulary_id) enforced)
    - BOTH responses report flashcard_added=True with the same stack_id.
    """
    from routers import vocabulary_bank as vb

    store = _base_store("upgrade_suggested")
    db_lock = threading.Lock()
    stats = {"stack_inserts": 0, "card_inserts": 0, "card_dup_errors": 0}
    in_flight_critical = 0
    max_concurrent_critical = 0

    def _on_execute(query: _FakeQuery):
        nonlocal in_flight_critical, max_concurrent_critical
        if query.table_name in ("flashcard_stacks", "flashcard_cards"):
            with db_lock:
                in_flight_critical += 1
                max_concurrent_critical = max(max_concurrent_critical, in_flight_critical)
            try:
                # Yield slightly to expose any missing lock overlap.
                threading.Event().wait(0.01)
                if query._insert is not None:
                    with db_lock:
                        if query.table_name == "flashcard_stacks":
                            stats["stack_inserts"] += 1
                        else:
                            row = query._insert[0]
                            dup = any(
                                c.get("stack_id") == row.get("stack_id")
                                and c.get("vocabulary_id") == row.get("vocabulary_id")
                                for c in store["flashcard_cards"]
                            )
                            if dup:
                                stats["card_dup_errors"] += 1
                                raise Exception("duplicate key value violates unique constraint")
                            stats["card_inserts"] += 1
            finally:
                with db_lock:
                    in_flight_critical -= 1

    _patch_common(monkeypatch, vb, store, on_execute=_on_execute)
    barrier = threading.Barrier(2)
    results: list[dict] = []
    errors: list[BaseException] = []

    def _worker():
        try:
            barrier.wait(timeout=5.0)
            out = vb._accept_suggestion_sync(USER_ID, "Bearer tok", VOCAB_ID, True)
            with db_lock:
                results.append(out)
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    t1 = threading.Thread(target=_worker)
    t2 = threading.Thread(target=_worker)
    t1.start()
    t2.start()
    t1.join(timeout=10.0)
    t2.join(timeout=10.0)

    assert not errors, errors
    assert len(results) == 2
    assert max_concurrent_critical == 1, "stack/card critical section overlapped!"
    assert stats["stack_inserts"] == 1
    assert stats["card_inserts"] == 1
    assert stats["card_dup_errors"] == 0
    assert len(store["flashcard_stacks"]) == 1
    assert len(store["flashcard_cards"]) == 1
    assert all(r["flashcard_added"] is True for r in results)
    assert results[0]["stack_id"] == results[1]["stack_id"] == store["flashcard_stacks"][0]["id"]


def test_concurrent_accept_and_mark_fixed_share_single_default_stack(monkeypatch):
    from routers import vocabulary_bank as vb

    store = _base_store("upgrade_suggested")
    store["user_vocabulary"].append(
        {
            "id": VOCAB_ID_2,
            "user_id": USER_ID,
            "headword": "coherent",
            "source_type": "needs_review",
            "session_id": "sess-1",
            "created_at": "2026-12-20T00:00:00+00:00",
            "pending_created_at": None,
            "is_pending": False,
            "is_archived": False,
            "is_skipped": False,
        }
    )
    db_lock = threading.Lock()
    stats = {"stack_inserts": 0}

    def _on_execute(query: _FakeQuery):
        if query.table_name == "flashcard_stacks" and query._insert is not None:
            threading.Event().wait(0.01)
            with db_lock:
                stats["stack_inserts"] += 1

    _patch_common(monkeypatch, vb, store, on_execute=_on_execute)
    barrier = threading.Barrier(2)
    results: list[dict] = []
    errors: list[BaseException] = []

    def _accept():
        try:
            barrier.wait(timeout=5.0)
            out = vb._accept_suggestion_sync(USER_ID, "Bearer tok", VOCAB_ID, True)
            with db_lock:
                results.append(out)
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    def _fix():
        try:
            barrier.wait(timeout=5.0)
            out = vb._mark_vocab_fixed_sync(USER_ID, "Bearer tok", VOCAB_ID_2, True)
            with db_lock:
                results.append(out)
        except BaseException as exc:  # pragma: no cover
            errors.append(exc)

    t1 = threading.Thread(target=_accept)
    t2 = threading.Thread(target=_fix)
    t1.start()
    t2.start()
    t1.join(timeout=10.0)
    t2.join(timeout=10.0)

    assert not errors, errors
    assert stats["stack_inserts"] == 1
    assert len(store["flashcard_stacks"]) == 1
    assert len(store["flashcard_cards"]) == 2
    assert all(r["flashcard_added"] is True for r in results)
    assert results[0]["stack_id"] == results[1]["stack_id"]


def test_accept_stack_lock_pool_is_fixed_size():
    from routers import vocabulary_bank as vb

    pool_ids = {id(lock) for lock in vb._ACCEPT_STACK_LOCKS}
    assert len(pool_ids) == 64
    for i in range(5000):
        assert id(vb._accept_stack_lock_for(f"user-{i}")) in pool_ids
    assert vb._accept_stack_lock_for("same-user") is vb._accept_stack_lock_for("same-user")


def test_concurrent_confirm_pending_and_report_serialize_with_cas(monkeypatch):
    from fastapi import HTTPException
    from routers import vocabulary_bank as vb

    # 1. confirm_pending race: exactly 1 succeeds, 1 returns 404, 1 event fired.
    store = _base_store(is_pending=True)
    events: list[str] = []
    read_barrier = threading.Barrier(2, timeout=0.25)

    def _on_select(q):
        if q.table_name == "user_vocabulary" and q._update is None:
            try:
                read_barrier.wait()
            except threading.BrokenBarrierError:
                pass

    _patch_common(monkeypatch, vb, store, on_execute=_on_select)
    monkeypatch.setattr(vb, "_fire_event", lambda name, *_a, **_kw: events.append(name))

    outcomes: list[int] = []
    out_lock = threading.Lock()

    def _confirm():
        try:
            vb._confirm_pending_sync(USER_ID, "Bearer tok", VOCAB_ID)
            code = 200
        except HTTPException as exc:
            code = exc.status_code
        with out_lock:
            outcomes.append(code)

    t1 = threading.Thread(target=_confirm)
    t2 = threading.Thread(target=_confirm)
    t1.start(); t2.start()
    t1.join(timeout=10.0); t2.join(timeout=10.0)

    assert sorted(outcomes) == [200, 404]
    assert events == ["vocab_pending_confirmed"]
    assert vb._vocab_user_locks == {}

    # 2. report_false_positive race: idempotent 200, event fired exactly once.
    store2 = _base_store(is_pending=False, is_archived=False)
    events2: list[str] = []
    cascades: list[bool] = []
    read_barrier2 = threading.Barrier(2, timeout=0.25)

    def _on_select2(q):
        if q.table_name == "user_vocabulary" and q._update is None:
            try:
                read_barrier2.wait()
            except threading.BrokenBarrierError:
                pass

    _patch_common(monkeypatch, vb, store2, on_execute=_on_select2)
    monkeypatch.setattr(vb, "_fire_event", lambda name, *_a, **_kw: events2.append(name))
    monkeypatch.setattr(vb, "_cascade_d1_questions_is_active", lambda _sb, _vid, *, is_active: cascades.append(is_active))

    results2: list[dict] = []

    def _report():
        out = vb._report_false_positive_sync(USER_ID, "Bearer tok", VOCAB_ID, vb.VocabFPReportRequest(reason="wrong"))
        with out_lock:
            results2.append(out)

    t3 = threading.Thread(target=_report)
    t4 = threading.Thread(target=_report)
    t3.start(); t4.start()
    t3.join(timeout=10.0); t4.join(timeout=10.0)

    assert results2 == [{"ok": True}, {"ok": True}]
    assert events2 == ["vocab_fp_reported"]
    assert cascades == [False]
    assert vb._vocab_user_locks == {}
