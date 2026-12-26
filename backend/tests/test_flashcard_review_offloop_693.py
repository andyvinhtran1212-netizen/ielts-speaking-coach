"""FLASHCARD-REVIEW-OFFLOOP-1 (mục 693 · D-815) — PR 1: submit_review off-loop."""

from __future__ import annotations

import asyncio
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import flashcards as fc
from services import kp_evidence

USER_ID = "u-693"
VOCAB_ID = "v-693-1"
AUTH = "Bearer jwt-693"


class _FakeQuery:
    def __init__(self, sb, table: str):
        self._sb = sb
        self._table = table
        self._filters: dict[str, object] = {}

    def select(self, *args, **kwargs):
        return self

    def eq(self, col, val):
        self._filters[col] = val
        return self

    def neq(self, col, val):
        return self

    def lte(self, col, val):
        return self

    def gte(self, col, val):
        return self

    def order(self, *args, **kwargs):
        return self

    def limit(self, *args, **kwargs):
        return self

    def execute(self):
        self._sb.record_call(self._table)
        if self._table == "user_vocabulary":
            if self._filters.get("id") == VOCAB_ID:
                return SimpleNamespace(data=[{"id": VOCAB_ID, "headword": "abandon"}], count=1)
            return SimpleNamespace(data=[], count=0)
        if self._table == "flashcard_reviews":
            return SimpleNamespace(data=list(self._sb.reviews.get(VOCAB_ID, [])), count=len(self._sb.reviews.get(VOCAB_ID, [])))
        if self._table == "flashcard_review_log":
            return SimpleNamespace(data=[], count=0)
        return SimpleNamespace(data=[], count=0)


class _FakeSb:
    def __init__(self, *, sleep_s: float = 0.0):
        self.sleep_s = sleep_s
        self.thread_ids: list[int] = []
        self.reviews: dict[str, list[dict]] = {}
        self.receipts: dict[str, dict] = {}
        self.rpc_calls = 0

    def record_call(self, label: str):
        self.thread_ids.append(threading.get_ident())
        if self.sleep_s > 0:
            time.sleep(self.sleep_s)

    def table(self, name: str):
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict):
        sb = self

        class _Rpc:
            def execute(self):
                sb.record_call(name)
                sb.rpc_calls += 1
                key = params["p_client_review_id"]
                if key in sb.receipts:
                    existing = sb.receipts[key]
                    if existing["vocabulary_id"] != params["p_vocab_id"] or existing["rating"] != params["p_rating"]:
                        raise RuntimeError("client_review_id is already bound to different input")
                    return SimpleNamespace(data=[{**existing["resp"], "replayed": True}])
                prev = (sb.reviews.get(params["p_vocab_id"]) or [{}])[0]
                next_count = int(prev.get("review_count") or 0) + 1
                resp = {
                    "next_review_at": params["p_next_review_at"],
                    "interval_days": params["p_interval"],
                    "ease_factor": params["p_ease"],
                    "review_count": next_count,
                    "replayed": False,
                }
                sb.reviews[params["p_vocab_id"]] = [{
                    "vocabulary_id": params["p_vocab_id"],
                    "interval_days": params["p_interval"],
                    "ease_factor": params["p_ease"],
                    "review_count": next_count,
                    "lapse_count": int(prev.get("lapse_count") or 0) + int(params["p_lapse_delta"]),
                    "last_reviewed_at": params["p_last_reviewed_at"],
                    "next_review_at": params["p_next_review_at"],
                }]
                sb.receipts[key] = {
                    "vocabulary_id": params["p_vocab_id"],
                    "rating": params["p_rating"],
                    "resp": resp,
                }
                return SimpleNamespace(data=[resp])

        return _Rpc()


@pytest.fixture
def env(monkeypatch):
    sb = _FakeSb()
    state = {"sb": sb, "kp_calls": [], "limit_error": None, "thread_ids": []}
    monkeypatch.setattr(fc, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(fc, "_require_flashcards_enabled", lambda uid: state["thread_ids"].append(threading.get_ident()))
    monkeypatch.setattr(fc, "_user_sb", lambda token: state["sb"])
    monkeypatch.setattr(
        fc, "_load_review_receipt",
        lambda client, uid, key: client.receipts.get(key),
    )

    def fake_limit(*, user_id, daily_limit):
        state["thread_ids"].append(threading.get_ident())
        if state["limit_error"] is not None:
            raise state["limit_error"]

    def fake_kp(user_id, headword, rating, context=None):
        state["thread_ids"].append(threading.get_ident())
        state["kp_calls"].append((user_id, headword, rating, context))

    monkeypatch.setattr(fc, "enforce_flashcard_rate_limit", fake_limit)
    monkeypatch.setattr(kp_evidence, "record_srs_review", fake_kp)
    return state


def test_submit_review_sleeps_300ms_without_blocking_event_loop(env):
    env["sb"].sleep_s = 0.3
    body = fc.ReviewRequest(rating="good", client_review_id="00000000-0000-4000-8000-000000000001")

    async def run():
        loop_thread = threading.get_ident()
        ticks = 0
        done = asyncio.Event()

        async def ticker():
            nonlocal ticks
            while not done.is_set():
                ticks += 1
                await asyncio.sleep(0.02)

        t = asyncio.create_task(ticker())
        res = await fc.submit_review(VOCAB_ID, body, authorization=AUTH)
        done.set()
        await t
        return loop_thread, ticks, res

    loop_thread, ticks, res = asyncio.run(run())
    assert res["status"] == "success"
    assert res["replayed"] is False
    assert ticks >= 5, f"event loop stalled during 300ms DB sleep (ticks={ticks})"
    assert env["sb"].thread_ids and all(tid != loop_thread for tid in env["sb"].thread_ids)
    assert env["thread_ids"] and all(tid != loop_thread for tid in env["thread_ids"])


def test_submit_review_replay_skips_kp_evidence_and_conflict_is_409(env):
    key = "00000000-0000-4000-8000-000000000002"
    first = asyncio.run(fc.submit_review(VOCAB_ID, fc.ReviewRequest(rating="good", client_review_id=key), authorization=AUTH))
    assert first["replayed"] is False
    assert first["review_count"] == 1
    assert len(env["kp_calls"]) == 1

    # Replay with same key + input returns replayed=True and MUST NOT emit KP evidence again.
    second = asyncio.run(fc.submit_review(VOCAB_ID, fc.ReviewRequest(rating="good", client_review_id=key), authorization=AUTH))
    assert second["replayed"] is True
    assert second["review_count"] == 1
    assert len(env["kp_calls"]) == 1

    # Reused key with different rating raises 409.
    with pytest.raises(HTTPException) as exc:
        asyncio.run(fc.submit_review(VOCAB_ID, fc.ReviewRequest(rating="again", client_review_id=key), authorization=AUTH))
    assert exc.value.status_code == 409


def test_submit_review_daily_limit_still_returns_429(env):
    env["limit_error"] = HTTPException(429, "Daily flashcard review limit reached.")
    with pytest.raises(HTTPException) as exc:
        asyncio.run(fc.submit_review(VOCAB_ID, fc.ReviewRequest(rating="easy"), authorization=AUTH))
    assert exc.value.status_code == 429
    assert env["sb"].rpc_calls == 0


def test_submit_review_reduces_due_count(env, monkeypatch):
    from datetime import datetime, timezone

    now_iso = datetime.now(timezone.utc).isoformat()

    def fake_due_count(sb, uid):
        row = (sb.reviews.get(VOCAB_ID) or [None])[0]
        if row is None or str(row.get("next_review_at")) <= now_iso:
            return 1
        return 0

    monkeypatch.setattr(fc, "_count_due_vocab", fake_due_count)
    assert fake_due_count(env["sb"], USER_ID) == 1
    res = asyncio.run(fc.submit_review(VOCAB_ID, fc.ReviewRequest(rating="good"), authorization=AUTH))
    assert res["status"] == "success"
    assert res["interval_days"] >= 1
    assert fake_due_count(env["sb"], USER_ID) == 0


def test_list_stacks_and_get_stats_run_off_event_loop(env, monkeypatch):
    def fake_due_count(sb, uid):
        sb.record_call("due")
        return 2

    monkeypatch.setattr(fc, "_count_due_vocab", fake_due_count)
    monkeypatch.setattr(fc, "_count_user_vocab", lambda sb: (sb.record_call("all"), 5)[1])
    monkeypatch.setattr(fc, "_count_struggling_vocab", lambda sb: (sb.record_call("struggling"), 1)[1])
    env["sb"].sleep_s = 0.08

    async def run():
        loop_thread = threading.get_ident()
        stacks = await fc.list_stacks(authorization=AUTH)
        stats = await fc.get_stats(authorization=AUTH)
        return loop_thread, stacks, stats

    loop_thread, stacks, stats = asyncio.run(run())
    assert [s["card_count"] for s in stacks["stacks"][:4]] == [2, 5, 5, 1]
    assert stats["due_now"] == 2
    assert env["sb"].thread_ids and all(tid != loop_thread for tid in env["sb"].thread_ids)
    assert env["thread_ids"] and all(tid != loop_thread for tid in env["thread_ids"])
