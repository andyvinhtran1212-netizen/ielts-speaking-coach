"""Mục 707 PR 1 (D-833, VOCAB-ROOM-OFFLOOP-1): D1 exercises off-loop + duplicate-key race.

Covers:
1. LoopGate proof for all 6 learner D1 handlers in routers/exercises.py:
   - Reads: list_d1_exercises, get_d1_exercise, get_d1_session
   - Writes: submit_d1_attempt, start_d1_session, complete_d1_session
2. Mandatory Phản biện concurrency test for submit_d1_attempt:
   Two overlapping submissions sharing the same client_attempt_id where the
   retry hits the unique violation after seeing the newly inserted row
   (so its own prior_attempts count says False) and finalizes BEFORE the
   first request. The SRS schedule must still be written exactly once.
3. Duplicate-key branch when post_processed_at is already set returns the
   existing replay row immediately without re-running SRS or finalizer.
"""

from __future__ import annotations

import asyncio
import sys
import threading
import uuid
from contextlib import nullcontext
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from tests.loop_gate import LoopGate, until

USER_ID = "user-707-p1"
VOCAB_ID = "vocab-707-1"
EXERCISE_ID = "ex-707-1"
SESSION_ID = "sess-707-1"


class _FakeRes:
    def __init__(self, data: Any):
        self.data = data


class _FakeQuery:
    def __init__(self, table_name: str, store: dict[str, list[dict]], on_execute=None):
        self.table_name = table_name
        self.store = store
        self._on_execute = on_execute
        self._eq: list[tuple[str, Any]] = []
        self._in: tuple[str, list] | None = None
        self._not_in: tuple[str, list] | None = None
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._update: dict | None = None
        self._insert: list[dict] | None = None
        self._select: str | None = None
        self.not_ = self

    def select(self, cols):
        self._select = cols
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def in_(self, col, values):
        if self._in is None and self._not_in is None and not (self._eq and self._select is not None):
            self._in = (col, list(values))
        else:
            self._not_in = (col, list(values))
        return self

    def order(self, col, desc=False):
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def update(self, payload):
        self._update = payload
        return self

    def insert(self, rows):
        self._insert = list(rows) if isinstance(rows, list) else [rows]
        return self

    def execute(self):
        if self._on_execute is not None:
            self._on_execute(self)
        rows = list(self.store.get(self.table_name, []))
        if self._insert is not None:
            inserted = []
            for row in self._insert:
                r = dict(row)
                r.setdefault("id", f"gen-{len(self.store.setdefault(self.table_name, []))}")
                self.store.setdefault(self.table_name, []).append(r)
                inserted.append(dict(r))
            return _FakeRes(inserted)

        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        if self._in:
            col, values = self._in
            rows = [r for r in rows if r.get(col) in values]
        if self._not_in:
            col, values = self._not_in
            rows = [r for r in rows if r.get(col) not in values]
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
    def __init__(self, store: dict[str, list[dict]], *, on_execute=None, rpc_fn=None):
        self.store = store
        self._on_execute = on_execute
        self._rpc_fn = rpc_fn

    def table(self, name: str):
        self.store.setdefault(name, [])
        return _FakeQuery(name, self.store, on_execute=self._on_execute)

    def rpc(self, name: str, params: dict):
        class _Rpc:
            def execute(inner):
                if self._rpc_fn is not None:
                    return self._rpc_fn(name, params)
                raise AssertionError(f"unexpected rpc {name}")

        return _Rpc()


def _base_store() -> dict[str, list[dict]]:
    return {
        "vocabulary_exercises": [
            {
                "id": EXERCISE_ID,
                "exercise_type": "D1",
                "status": "published",
                "target_vocab_id": VOCAB_ID,
                "content_payload": {
                    "sentence": "She gave a ___ speech.",
                    "answer": "compelling",
                    "distractors": ["weak", "late", "small"],
                    "word": "compelling",
                },
                "created_at": "2026-12-20T00:00:00+00:00",
            }
        ],
        "user_d1_questions": [],
        "user_vocabulary": [
            {"id": VOCAB_ID, "user_id": USER_ID, "is_archived": False, "is_pending": False}
        ],
        "flashcard_reviews": [],
        "vocabulary_exercise_attempts": [],
        "d1_sessions": [
            {
                "id": SESSION_ID,
                "user_id": USER_ID,
                "exercise_ids": [EXERCISE_ID],
                "total_count": 1,
                "status": "active",
                "exercise_snapshot": [
                    {
                        "id": EXERCISE_ID,
                        "sentence": "She gave a ___ speech.",
                        "answer": "compelling",
                        "options": ["compelling", "weak", "late", "small"],
                        "source": "admin_fallback",
                        "target_vocabulary_id": VOCAB_ID,
                    }
                ],
            }
        ],
    }


def _patch_common(monkeypatch, exr, store, *, on_execute=None, rpc_fn=None):
    async def _fake_user(_auth):
        return {"id": USER_ID, "email": "learner@example.com"}

    client = _FakeClient(store, on_execute=on_execute, rpc_fn=rpc_fn)
    monkeypatch.setattr(exr, "get_supabase_user", _fake_user)
    monkeypatch.setattr(exr, "_require_d1_enabled", lambda _uid: None)
    monkeypatch.setattr(exr, "_user_sb", lambda _tok: client)
    monkeypatch.setattr(exr, "_service_sb", lambda: client)
    monkeypatch.setattr(exr, "block_new_work", lambda: None)
    monkeypatch.setattr(exr, "_safe_event", lambda *_a, **_kw: None)
    monkeypatch.setattr(exr.rate_limit, "enforce_exercise_rate_limit", lambda **_kw: None)
    monkeypatch.setattr(exr.rate_limit, "enforce_exercise_session_capacity", lambda **_kw: None)
    return client


async def _assert_runs_off_loop(gate: LoopGate, coro):
    loop_thread = threading.get_ident()
    task = asyncio.create_task(coro)
    parked = await until(lambda: gate.inside >= 1, stop=task)
    assert parked, "handler did not reach parked DB call"
    # This coroutine resumed while the DB call is parked -> event loop stayed free.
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
        "list_d1_exercises",
        "get_d1_exercise",
        "get_d1_session",
        "start_d1_session",
        "submit_d1_attempt",
        "complete_d1_session",
    ],
)
def test_d1_learner_handlers_keep_event_loop_free(monkeypatch, handler_name):
    from routers import exercises as exr

    gate = LoopGate()
    parked_once = threading.Event()

    def _on_execute(_query):
        if not parked_once.is_set():
            parked_once.set()
            gate.park()

    store = _base_store()
    if handler_name == "complete_d1_session":
        store["vocabulary_exercise_attempts"].append(
            {
                "id": "att-1",
                "user_id": USER_ID,
                "exercise_id": EXERCISE_ID,
                "session_id": SESSION_ID,
                "user_answer": "compelling",
                "is_correct": True,
                "attempted_at": "2026-12-20T00:01:00+00:00",
            }
        )

    def _rpc_fn(name, params):
        assert name == "fn_finalize_d1_attempt_for_user"
        row = store["vocabulary_exercise_attempts"][0]
        row["feedback"] = dict(params["p_feedback"])
        row["post_processed_at"] = "2026-12-20T00:02:00+00:00"
        return _FakeRes({"attempt": dict(row), "finalized": True})

    _patch_common(monkeypatch, exr, store, on_execute=_on_execute, rpc_fn=_rpc_fn)

    async def _run():
        if handler_name == "list_d1_exercises":
            return await _assert_runs_off_loop(
                gate, exr.list_d1_exercises(limit=5, authorization="Bearer tok"),
            )
        if handler_name == "get_d1_exercise":
            return await _assert_runs_off_loop(
                gate, exr.get_d1_exercise(EXERCISE_ID, authorization="Bearer tok"),
            )
        if handler_name == "get_d1_session":
            return await _assert_runs_off_loop(
                gate, exr.get_d1_session(SESSION_ID, authorization="Bearer tok"),
            )
        if handler_name == "start_d1_session":
            return await _assert_runs_off_loop(
                gate,
                exr.start_d1_session(exr.StartSessionRequest(size=1), authorization="Bearer tok"),
            )
        if handler_name == "submit_d1_attempt":
            return await _assert_runs_off_loop(
                gate,
                exr.submit_d1_attempt(
                    EXERCISE_ID,
                    exr.D1AttemptRequest(user_answer="compelling"),
                    authorization="Bearer tok",
                ),
            )
        return await _assert_runs_off_loop(
            gate, exr.complete_d1_session(SESSION_ID, authorization="Bearer tok"),
        )

    result = asyncio.run(_run())
    assert result is not None


def test_start_d1_session_runs_maintenance_guard_off_loop(monkeypatch):
    from fastapi import HTTPException
    from routers import exercises as exr

    gate = LoopGate()
    loop_thread = threading.get_ident()
    order: list[str] = []

    async def _fake_user(_auth):
        return {"id": USER_ID}

    def _blocking_guard():
        order.append("guard")
        gate.park()
        raise HTTPException(status_code=503, detail={"code": "maintenance"})

    monkeypatch.setattr(exr, "get_supabase_user", _fake_user)
    monkeypatch.setattr(exr, "_require_d1_enabled", lambda _uid: order.append("flag"))
    monkeypatch.setattr(exr, "block_new_work", _blocking_guard)
    monkeypatch.setattr(
        exr, "_user_sb", lambda _tok: (_ for _ in ()).throw(AssertionError("should stop at guard")),
    )

    async def _run():
        task = asyncio.create_task(
            exr.start_d1_session(exr.StartSessionRequest(size=1), authorization="Bearer tok")
        )
        assert await until(lambda: gate.inside == 1, stop=task)
        assert all(tid != loop_thread for tid in gate.threads)
        gate.release()
        with pytest.raises(HTTPException) as exc:
            await task
        assert exc.value.status_code == 503

    asyncio.run(_run())
    assert order == ["flag", "guard"]


def test_submit_d1_attempt_overlapping_same_key_retry_wins_finalize_keeps_srs(monkeypatch):
    """Phản biện mandatory case:

    Request 1 and Request 2 share client_attempt_id.
    - Both miss the initial idempotency lookup.
    - Request 1 sees 0 prior attempts -> inserts attempt A (srs_first_attempt=True)
      and pauses before finalizing.
    - Request 2 sees row A in its prior_attempts query -> local is_first_attempt=False,
      hits UNIQUE violation on insert, loads row A (post_processed_at=None,
      feedback.srs_first_attempt=True), and finalizes BEFORE Request 1.
    - Request 1 resumes and calls finalize RPC, which returns finalized=False.
    Result: SRS schedule is written EXACTLY ONCE, analytics fires EXACTLY ONCE.
    """
    from routers import exercises as exr

    key = uuid.UUID("11111111-2222-3333-4444-555555555555")
    store = _base_store()
    lock = threading.Lock()
    state = {"initial_lookups": 0, "finalize_calls": 0, "srs_writes": 0}
    both_missed_lookup = threading.Event()
    req1_inserted = threading.Event()
    req2_finalized = threading.Event()
    events: list[str] = []

    def _on_execute(query: _FakeQuery):
        if query.table_name != "vocabulary_exercise_attempts":
            return
        eq_cols = dict(query._eq)
        # 1. Both requests start by checking client_attempt_id before either inserts.
        if query._insert is None and "client_attempt_id" in eq_cols:
            with lock:
                state["initial_lookups"] += 1
                count = state["initial_lookups"]
            if count <= 2:
                if count == 2:
                    both_missed_lookup.set()
                else:
                    assert both_missed_lookup.wait(timeout=5.0)
            return

        # 2. Request 2 waits until Request 1 has inserted row A so Request 2's
        #    prior_attempts SELECT sees row A and computes is_first_attempt=False.
        if query._insert is None and "exercise_id" in eq_cols:
            if threading.current_thread().name.endswith("req2"):
                assert req1_inserted.wait(timeout=5.0)
            return

        # 3. Enforce UNIQUE (user_id, client_attempt_id) on insert.
        if query._insert is not None:
            with lock:
                cid = query._insert[0].get("client_attempt_id")
                if any(r.get("client_attempt_id") == cid for r in store["vocabulary_exercise_attempts"]):
                    raise Exception("duplicate key value violates unique constraint")

    # Track insert completion so Request 2 proceeds right after row A lands.
    orig_execute = _FakeQuery.execute

    def _wrapped_execute(self):
        result = orig_execute(self)
        if self.table_name == "vocabulary_exercise_attempts" and self._insert is not None:
            req1_inserted.set()
        return result

    monkeypatch.setattr(_FakeQuery, "execute", _wrapped_execute)

    def _rpc_fn(name, params):
        assert name == "fn_finalize_d1_attempt_for_user"
        with lock:
            state["finalize_calls"] += 1
            row = store["vocabulary_exercise_attempts"][0]
            if row.get("post_processed_at"):
                return _FakeRes({"attempt": dict(row), "finalized": False})
            if params.get("p_vocab_id"):
                state["srs_writes"] += 1
                store["flashcard_reviews"].append(
                    {
                        "user_id": USER_ID,
                        "vocabulary_id": params["p_vocab_id"],
                        "review_count": 1,
                        "interval_days": params["p_interval"],
                        "ease_factor": params["p_ease"],
                    }
                )
            row["feedback"] = dict(params["p_feedback"])
            row["post_processed_at"] = "2026-12-23T08:00:00+00:00"
            return _FakeRes({"attempt": dict(row), "finalized": True})

    _patch_common(monkeypatch, exr, store, on_execute=_on_execute, rpc_fn=_rpc_fn)
    monkeypatch.setattr(exr, "_safe_event", lambda event_name, *_a: events.append(event_name))
    # The per-user lock (Mục 768) only covers one process. Two processes, such as
    # the old and new release during a deploy, can still overlap, so this case
    # runs without the lock to keep the database-level guard covered.
    monkeypatch.setattr(exr, "_d1_attempt_lock", lambda _uid: nullcontext())

    # Wrap _finalize_d1_attempt so Request 1 pauses until Request 2 seals first.
    orig_finalize = exr._finalize_d1_attempt

    def _ordered_finalize(uid, att_id, fb, srs_state):
        if threading.current_thread().name.endswith("req1"):
            assert req2_finalized.wait(timeout=5.0), "req2 did not finalize first"
            return orig_finalize(uid, att_id, fb, srs_state)
        result = orig_finalize(uid, att_id, fb, srs_state)
        req2_finalized.set()
        return result

    monkeypatch.setattr(exr, "_finalize_d1_attempt", _ordered_finalize)

    body = exr.D1AttemptRequest(user_answer="compelling", client_attempt_id=key)
    results: dict[str, dict] = {}
    errors: list[BaseException] = []

    def _run_req(name: str):
        try:
            results[name] = exr._submit_d1_attempt_sync(USER_ID, "Bearer tok", EXERCISE_ID, body)
        except BaseException as exc:  # pragma: no cover - surfaced by assert below
            errors.append(exc)

    t1 = threading.Thread(target=_run_req, args=("req1",), name="d1-req1")
    t2 = threading.Thread(target=_run_req, args=("req2",), name="d1-req2")
    t1.start()
    t2.start()
    t1.join(timeout=10.0)
    t2.join(timeout=10.0)

    assert not errors, errors
    assert len(store["vocabulary_exercise_attempts"]) == 1
    assert state["srs_writes"] == 1
    assert len(store["flashcard_reviews"]) == 1
    assert state["finalize_calls"] == 2
    assert events == ["exercise_completed"]
    assert results["req2"]["replayed"] is True
    assert results["req2"]["srs_updated"] is True
    assert results["req2"]["srs_rating"] == "good"
    assert results["req1"]["replayed"] is False
    assert results["req1"]["srs_updated"] is True
    assert results["req1"]["attempt_id"] == results["req2"]["attempt_id"]


def test_submit_d1_attempt_duplicate_key_already_sealed_returns_replay(monkeypatch):
    """If the winning row already has post_processed_at when the losing insert
    hits UNIQUE violation, return the replay immediately without calling SRS or RPC.
    """
    from routers import exercises as exr

    key = uuid.UUID("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
    store = _base_store()
    sealed_row = {
        "id": "att-sealed",
        "user_id": USER_ID,
        "exercise_id": EXERCISE_ID,
        "exercise_source": "admin",
        "session_id": None,
        "client_attempt_id": str(key),
        "user_answer": "compelling",
        "is_correct": True,
        "score": 1.0,
        "feedback": {
            "correct_answer": "compelling",
            "target_vocabulary_id": VOCAB_ID,
            "srs_first_attempt": True,
            "srs_updated": True,
            "srs_rating": "good",
        },
        "post_processed_at": "2026-12-23T08:00:00+00:00",
    }
    lookups = {"n": 0}

    def _on_execute(query: _FakeQuery):
        if query.table_name != "vocabulary_exercise_attempts":
            return
        if query._insert is not None:
            # First request sealed the row between our initial lookup and insert.
            store["vocabulary_exercise_attempts"].append(dict(sealed_row))
            raise Exception("duplicate key value violates unique constraint")
        if "client_attempt_id" in dict(query._eq):
            lookups["n"] += 1

    _patch_common(monkeypatch, exr, store, on_execute=_on_execute)
    monkeypatch.setattr(
        exr, "_prepare_d1_srs_state",
        lambda *_a: (_ for _ in ()).throw(AssertionError("must not prepare SRS")),
    )
    monkeypatch.setattr(
        exr, "_finalize_d1_attempt",
        lambda *_a: (_ for _ in ()).throw(AssertionError("must not finalize again")),
    )
    monkeypatch.setattr(
        exr, "_safe_event",
        lambda *_a: (_ for _ in ()).throw(AssertionError("must not emit analytics")),
    )

    out = asyncio.run(
        exr.submit_d1_attempt(
            EXERCISE_ID,
            exr.D1AttemptRequest(user_answer="compelling", client_attempt_id=key),
            authorization="Bearer tok",
        )
    )
    assert lookups["n"] == 2
    assert out["attempt_id"] == "att-sealed"
    assert out["replayed"] is True
    assert out["srs_updated"] is True
    assert out["srs_rating"] == "good"
