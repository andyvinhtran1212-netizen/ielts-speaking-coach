"""Tests for mục 835 Phần 2B (D-1060):
POST /api/listening/attempts for dictation, true_false, and mcq runs off the
event loop under a per-(user_id, mode, target_id, segment_idx) in-process lock:
  1. Concurrent submissions serialize check+write so only the first attempt
     receives is_first_attempt=True (fails without the lock).
  2. Cancelling the first request coroutine does not release the lock before
     the worker thread finishes writing.
  3. Slow DB reads/writes inside dictation/true_false/mcq do not block /health.
"""

from __future__ import annotations

import asyncio
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import httpx
import pytest

import main as app_main
from routers import listening as lis_router


def _setup_fake_listening_route(monkeypatch, *, mode_impl):
    async def _fake_auth(_auth=None):
        return {"id": "u-835"}

    def _fake_resolve(body):
        return (
            {"id": body.exercise_id or "ex-1", "content_id": body.content_id or "c-1", "exercise_type": body.mode},
            {"id": body.content_id or "c-1", "test_id": None},
        )

    monkeypatch.setattr(lis_router, "_require_auth", _fake_auth)
    monkeypatch.setattr(lis_router, "_resolve_attempt_target", _fake_resolve)
    monkeypatch.setattr(lis_router, "_grade_and_save_dictation", mode_impl)
    monkeypatch.setattr(lis_router, "_grade_and_save_true_false", mode_impl)
    monkeypatch.setattr(lis_router, "_grade_and_save_mcq", mode_impl)


@pytest.mark.parametrize("mode", ["dictation", "true_false", "mcq"])
def test_concurrent_first_attempt_is_serialized_by_lock(monkeypatch, mode):
    stored_lock = threading.Lock()
    stored: list[dict] = []

    def _check_and_write(*, user_id, body, exercise_row, content_row=None):
        # Deliberate race window between check and write (red without lock).
        with stored_lock:
            is_first = len(stored) == 0
        time.sleep(0.08)
        rec = {"user_id": user_id, "mode": body.mode, "is_first_attempt": is_first, "text": body.user_transcript}
        with stored_lock:
            stored.append(rec)
        return rec

    _setup_fake_listening_route(monkeypatch, mode_impl=_check_and_write)

    async def _run():
        body = lis_router.ListeningAttemptRequest(
            mode=mode,
            exercise_id="ex-835",
            segment_idx=0,
            user_transcript="hello world",
        )
        r1, r2 = await asyncio.gather(
            lis_router.post_listening_attempt(body, authorization="Bearer fake"),
            lis_router.post_listening_attempt(body, authorization="Bearer fake"),
        )
        return r1, r2

    r1, r2 = asyncio.run(_run())
    flags = sorted([r1["is_first_attempt"], r2["is_first_attempt"]])
    assert flags == [False, True], f"expected exactly one first attempt for {mode}, got {flags}"


def test_cancellation_does_not_release_lock_before_write_finishes(monkeypatch):
    stored_lock = threading.Lock()
    stored: list[bool] = []
    started = threading.Event()

    def _slow_check_and_write(*, user_id, body, exercise_row, content_row=None):
        with stored_lock:
            is_first = len(stored) == 0
        started.set()
        time.sleep(0.15)
        with stored_lock:
            stored.append(is_first)
        return {"is_first_attempt": is_first}

    _setup_fake_listening_route(monkeypatch, mode_impl=_slow_check_and_write)

    async def _run():
        body = lis_router.ListeningAttemptRequest(
            mode="dictation",
            exercise_id="ex-cancel-835",
            segment_idx=1,
            transcript="hello",
        )
        t1 = asyncio.create_task(lis_router.post_listening_attempt(body, authorization="Bearer fake"))
        # Wait until t1's worker thread has passed the check step.
        while not started.is_set():
            await asyncio.sleep(0.005)
        t1.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t1
        # Immediately fire t2 — must wait until t1's write finishes and see is_first_attempt=False.
        r2 = await lis_router.post_listening_attempt(body, authorization="Bearer fake")
        return r2

    r2 = asyncio.run(_run())
    assert r2["is_first_attempt"] is False


def test_slow_listening_submit_does_not_block_health(monkeypatch):
    def _slow_submit(*, user_id, body, exercise_row, content_row=None):
        time.sleep(0.35)
        return {"is_first_attempt": True, "score": 100}

    _setup_fake_listening_route(monkeypatch, mode_impl=_slow_submit)

    async def _run():
        transport = httpx.ASGITransport(app=app_main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            warm = await client.get("/health")
            assert warm.status_code == 200
            t0 = time.monotonic()
            submit_task = asyncio.create_task(
                client.post(
                    "/api/listening/attempts",
                    json={"mode": "dictation", "exercise_id": "ex-slow-835", "segment_idx": 0, "transcript": "hi"},
                    headers={"Authorization": "Bearer fake"},
                )
            )
            await asyncio.sleep(0.01)
            health = await client.get("/health")
            health_ms = (time.monotonic() - t0) * 1000.0
            submit_res = await submit_task
            assert health.status_code == 200
            assert submit_res.status_code == 200
            return health_ms

    health_ms = asyncio.run(_run())
    assert health_ms < 100.0, f"/health blocked by listening submit: {health_ms:.1f} ms"
