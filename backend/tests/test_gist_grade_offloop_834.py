"""Tests for Mục 834 (D-1059) — GIST-GRADE-OFFLOOP-1.

Covers all 5 required behaviors (fake AI only, zero real calls):
  (a) Slow fake Claude (2s) never blocks `/health` on the event loop.
  (b) Hanging fake Claude hits client timeout / deadline within 30s and falls
      back to keyword scoring; `_get_client` sets `max_retries=0` + `timeout`;
      slow 429s abort before sleeping past the 30s total budget.
  (c) Two concurrent gist requests when only 1 daily slot remains -> exactly 1
      AI call, the other returns 429.
  (d) Two concurrent gist requests on the same exercise -> exactly 1 gets
      `is_first_attempt=True`.
  (e) Cancelling a request mid-grading still finishes saving the attempt,
      logs usage, holds the learner lock until done, and the next request
      still sees the updated daily count.
"""

from __future__ import annotations

import asyncio
import json
import threading
import time
from types import SimpleNamespace

import anthropic
import httpx
import pytest
from fastapi import HTTPException

import main
from config import settings
from routers import listening
from routers.listening import ListeningAttemptRequest
from services import ai_usage_logger, listening_gist_grader as gist


_USER = {"id": "gist-834-user", "email": "gist834@example.test"}
_EXERCISE = {
    "id": "ex-834-1",
    "exercise_type": "gist",
    "content_id": "c-834-1",
    "payload": {
        "model_answer": "Library opening hours are extended during exams.",
        "rubric_keywords": ["library", "hours"],
    },
}
_CONTENT = {"id": "c-834-1", "transcript": "t", "test_id": None}


def _body(text: str = "The library has longer hours.") -> ListeningAttemptRequest:
    return ListeningAttemptRequest(
        mode="gist",
        content_id="c-834-1",
        exercise_id="ex-834-1",
        user_transcript=text,
    )


def _setup_listening(monkeypatch):
    async def _auth(_authorization):
        return _USER

    monkeypatch.setattr(listening, "get_supabase_user", _auth)
    monkeypatch.setattr(listening, "_resolve_attempt_target", lambda _b: (_EXERCISE, _CONTENT))
    monkeypatch.setattr(listening, "_gist_attempts", {})
    monkeypatch.setattr(settings, "LISTENING_GIST_MAX_PER_MINUTE", 6)
    monkeypatch.setattr(settings, "LISTENING_GIST_DAILY_LIMIT_PER_USER", 60)
    monkeypatch.setattr(settings, "ANTHROPIC_API_KEY", "test-key-834")


def test_get_client_sets_timeout_and_disables_sdk_retries(monkeypatch):
    captured = {}

    def _fake_anthropic(**kwargs):
        captured.update(kwargs)
        return SimpleNamespace(**kwargs)

    monkeypatch.setattr(gist, "_client", None)
    monkeypatch.setattr(gist.settings, "ANTHROPIC_API_KEY", "test-key-834")
    monkeypatch.setattr(gist.anthropic, "Anthropic", _fake_anthropic)
    gist._get_client()
    assert captured["max_retries"] == 0
    assert captured["timeout"] == gist._GIST_CALL_TIMEOUT_S
    assert 0 < captured["timeout"] <= 30.0


def test_slow_fake_claude_does_not_block_health_and_separates_threads(monkeypatch):
    """(a) 2s fake Claude runs off-loop so `/health` responds immediately;
    in-memory minute tracking stays on the event-loop thread."""
    _setup_listening(monkeypatch)
    loop_tid = threading.get_ident()
    observed = {"count_tid": None, "grade_tid": None, "check_tid": None, "record_tid": None}

    orig_check = listening._check_gist_minute_limit
    orig_record = listening._record_gist_attempt_if_allowed

    def _wrapped_check(uid):
        observed["check_tid"] = threading.get_ident()
        return orig_check(uid)

    def _wrapped_record(uid, daily, used):
        observed["record_tid"] = threading.get_ident()
        return orig_record(uid, daily, used)

    def _count(_uid):
        observed["count_tid"] = threading.get_ident()
        return 0

    def _fake_create(**_kw):
        observed["grade_tid"] = threading.get_ident()
        time.sleep(2.0)
        return SimpleNamespace(
            stop_reason="end_turn",
            content=[SimpleNamespace(type="text", text=json.dumps({
                "score": 90, "feedback": "Tốt", "keyword_matches": ["library"],
            }))],
        )

    monkeypatch.setattr(listening, "_check_gist_minute_limit", _wrapped_check)
    monkeypatch.setattr(listening, "_record_gist_attempt_if_allowed", _wrapped_record)
    monkeypatch.setattr(listening, "_count_gist_gradings_today", _count)
    monkeypatch.setattr(listening, "_check_first_attempt", lambda **_kw: True)
    monkeypatch.setattr(listening, "_insert_attempt", lambda **_kw: "att-1")
    monkeypatch.setattr(gist, "_get_client", lambda: SimpleNamespace(messages=SimpleNamespace(create=_fake_create)))
    monkeypatch.setattr(ai_usage_logger, "log_claude_response", lambda *a, **kw: None)

    async def _run():
        nonlocal loop_tid
        loop_tid = threading.get_ident()
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # The first request builds FastAPI's middleware stack (about 1s cold);
            # warm it so the timing below only sees the gist request.
            assert (await client.get("/health")).status_code == 200
            gist_task = asyncio.create_task(
                listening.post_listening_attempt(_body(), authorization="Bearer t")
            )
            await asyncio.sleep(0.1)
            t0 = time.monotonic()
            health = await client.get("/health")
            health_elapsed = time.monotonic() - t0
            result = await gist_task
            return health, health_elapsed, result

    health, health_elapsed, result = asyncio.run(_run())
    assert health.status_code == 200
    assert health_elapsed < 0.5, f"/health stalled for {health_elapsed:.3f}s"
    assert result["score"] == 90 and result["ai_used"] is True
    assert observed["check_tid"] == loop_tid
    assert observed["record_tid"] == loop_tid
    assert observed["count_tid"] != loop_tid
    assert observed["grade_tid"] != loop_tid


def test_hanging_claude_falls_back_to_keyword_within_30s(monkeypatch):
    """(b) Hanging fake Claude respects per-call timeout & total <= 30s deadline
    (including slow 429s) and returns keyword fallback score."""
    monkeypatch.setattr(gist.settings, "ANTHROPIC_API_KEY", "test-key-834")
    usage_errors: list[dict] = []
    monkeypatch.setattr(ai_usage_logger, "log_unpriced_usage", lambda *a, **kw: usage_errors.append(kw))
    monkeypatch.setattr(gist, "_GIST_CALL_TIMEOUT_S", 0.15)
    monkeypatch.setattr(gist, "_GIST_TOTAL_DEADLINE_S", 0.45)
    monkeypatch.setattr(gist, "_GIST_BASE_DELAY_MS", 50)

    seen_timeouts: list[float] = []

    def _hang_create(**kw):
        t = kw["timeout"]
        seen_timeouts.append(t)
        time.sleep(min(t, 0.2))
        raise TimeoutError("simulated timeout")

    monkeypatch.setattr(gist, "_get_client", lambda: SimpleNamespace(messages=SimpleNamespace(create=_hang_create)))
    t0 = time.monotonic()
    out = gist.grade_gist_response(
        user_response="library hours",
        model_answer="library opening hours",
        rubric_keywords=["library", "hours"],
    )
    elapsed = time.monotonic() - t0
    assert out["ai_used"] is False
    assert out["score"] == 60
    assert len(seen_timeouts) >= 1
    assert all(0 < t <= 0.15 for t in seen_timeouts)
    assert len(usage_errors) == len(seen_timeouts)
    assert all(e["status"] == "error" and e["error_code"] == "TimeoutError" for e in usage_errors)
    assert elapsed < 1.0

    # Sleep + call timeout exceeding remaining budget stops immediately (no sleep, no doomed retry).
    sleep_calls: list[float] = []
    monkeypatch.setattr("services.d1_question_generator.time.sleep", sleep_calls.append)
    monkeypatch.setattr(gist, "_GIST_TOTAL_DEADLINE_S", 12.0)
    monkeypatch.setattr(gist, "_GIST_CALL_TIMEOUT_S", 10.0)

    class _FakeRateLimit(Exception):
        status_code = 429

    def _rl_create(**_kw):
        raise _FakeRateLimit("429 rate_limit_error")

    usage_errors.clear()
    monkeypatch.setattr(gist, "_get_client", lambda: SimpleNamespace(messages=SimpleNamespace(create=_rl_create)))
    out_rl = gist.grade_gist_response(
        user_response="library",
        model_answer="library opening hours",
        rubric_keywords=["library", "hours"],
    )
    assert out_rl["ai_used"] is False
    assert out_rl["score"] == 30
    assert sleep_calls == []  # 5s sleep + 10s timeout = 15s > 12s remaining -> stopped immediately
    assert len(usage_errors) == 1 and usage_errors[0]["error_code"] == "_FakeRateLimit"


def test_concurrent_requests_with_one_daily_slot_allow_only_one_ai_call(monkeypatch):
    """(c) Two concurrent gist requests when remaining daily quota is 1 ->
    exact 1 AI call, the other returns 429."""
    _setup_listening(monkeypatch)
    monkeypatch.setattr(settings, "LISTENING_GIST_DAILY_LIMIT_PER_USER", 1)
    usage_rows = []
    ai_calls = []

    def _count(_uid):
        return len(usage_rows)

    def _fake_create(**_kw):
        ai_calls.append(1)
        time.sleep(0.15)
        usage_rows.append({"user_id": _USER["id"], "feature": "listening_gist"})
        return SimpleNamespace(
            stop_reason="end_turn",
            content=[SimpleNamespace(type="text", text=json.dumps({
                "score": 85, "feedback": "OK", "keyword_matches": ["library"],
            }))],
        )

    monkeypatch.setattr(listening, "_count_gist_gradings_today", _count)
    monkeypatch.setattr(listening, "_check_first_attempt", lambda **_kw: True)
    monkeypatch.setattr(listening, "_insert_attempt", lambda **_kw: f"att-{len(ai_calls)}")
    monkeypatch.setattr(gist, "_get_client", lambda: SimpleNamespace(messages=SimpleNamespace(create=_fake_create)))
    monkeypatch.setattr(ai_usage_logger, "log_claude_response", lambda *a, **kw: None)

    async def _run():
        return await asyncio.gather(
            listening.post_listening_attempt(_body("first"), authorization="Bearer t"),
            listening.post_listening_attempt(_body("second"), authorization="Bearer t"),
            return_exceptions=True,
        )

    r1, r2 = asyncio.run(_run())
    ok = [r for r in (r1, r2) if isinstance(r, dict)]
    errs = [r for r in (r1, r2) if isinstance(r, HTTPException)]
    assert len(ai_calls) == 1
    assert len(ok) == 1 and ok[0]["score"] == 85
    assert len(errs) == 1 and errs[0].status_code == 429


def test_concurrent_requests_same_exercise_mark_only_one_first_attempt(monkeypatch):
    """(d) Two concurrent requests on the same exercise -> exact 1 is_first_attempt=True."""
    _setup_listening(monkeypatch)
    saved: list[dict] = []
    both_checking = threading.Barrier(2)

    def _check_first(**_kw):
        # Without the per-user lock both requests meet here before either saves.
        # With the lock the first one waits alone until the barrier times out.
        seen_empty = len(saved) == 0
        try:
            both_checking.wait(timeout=1.0)
        except threading.BrokenBarrierError:
            pass
        return seen_empty

    def _insert(**kw):
        saved.append(kw)
        return f"att-{len(saved)}"

    def _fake_create(**_kw):
        return SimpleNamespace(
            stop_reason="end_turn",
            content=[SimpleNamespace(type="text", text=json.dumps({
                "score": 80, "feedback": "OK", "keyword_matches": [],
            }))],
        )

    monkeypatch.setattr(listening, "_count_gist_gradings_today", lambda _u: 0)
    monkeypatch.setattr(listening, "_check_first_attempt", _check_first)
    monkeypatch.setattr(listening, "_insert_attempt", _insert)
    monkeypatch.setattr(gist, "_get_client", lambda: SimpleNamespace(messages=SimpleNamespace(create=_fake_create)))
    monkeypatch.setattr(ai_usage_logger, "log_claude_response", lambda *a, **kw: None)

    async def _run():
        return await asyncio.gather(
            listening.post_listening_attempt(_body("one"), authorization="Bearer t"),
            listening.post_listening_attempt(_body("two"), authorization="Bearer t"),
        )

    r1, r2 = asyncio.run(_run())
    assert sorted([r1["is_first_attempt"], r2["is_first_attempt"]]) == [False, True]
    assert len(saved) == 2


def test_cancelled_request_still_saves_and_holds_lock_for_next_limit_check(monkeypatch):
    """(e) Cancelling the caller mid-grading keeps the worker task alive to save
    the attempt & log usage, and holds the learner lock until done so a follow-up
    request sees the updated daily limit (429 when limit=1)."""
    _setup_listening(monkeypatch)
    monkeypatch.setattr(settings, "LISTENING_GIST_DAILY_LIMIT_PER_USER", 1)
    started = threading.Event()
    release = threading.Event()
    events: list[tuple[str, int]] = []
    usage_rows: list[dict] = []
    saved: list[dict] = []

    def _fake_create(**_kw):
        started.set()
        release.wait(timeout=5.0)
        usage_rows.append({"user_id": _USER["id"], "feature": "listening_gist"})
        return SimpleNamespace(
            stop_reason="end_turn",
            content=[SimpleNamespace(type="text", text=json.dumps({
                "score": 77, "feedback": "Saved after cancel", "keyword_matches": [],
            }))],
        )

    monkeypatch.setattr(listening, "_count_gist_gradings_today", lambda _u: (events.append(("count", len(usage_rows))), len(usage_rows))[1])
    monkeypatch.setattr(listening, "_check_first_attempt", lambda **_kw: len(saved) == 0)
    monkeypatch.setattr(listening, "_insert_attempt", lambda **kw: (saved.append(kw), events.append(("save", len(saved))), "att-saved")[2])
    monkeypatch.setattr(gist, "_get_client", lambda: SimpleNamespace(messages=SimpleNamespace(create=_fake_create)))
    monkeypatch.setattr(ai_usage_logger, "log_claude_response", lambda *a, **kw: None)

    async def _run():
        t1 = asyncio.create_task(listening.post_listening_attempt(_body("first"), authorization="Bearer t"))
        # Wait until grading is genuinely in flight on the worker thread.
        for _ in range(100):
            if started.is_set():
                break
            await asyncio.sleep(0.01)
        assert started.is_set()

        # Cancel caller 1 mid-flight.
        t1.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t1

        # Start request 2 while request 1 still holds the lock in the worker thread.
        t2 = asyncio.create_task(listening.post_listening_attempt(_body("second"), authorization="Bearer t"))
        await asyncio.sleep(0.05)
        assert not t2.done(), "request 2 bypassed lock held by cancelled request 1"

        # Let request 1 finish; lock releases AFTER save + usage log.
        release.set()
        with pytest.raises(HTTPException) as exc:
            await t2
        return exc.value

    err = asyncio.run(_run())
    assert err.status_code == 429
    assert len(saved) == 1
    assert len(usage_rows) == 1
    assert len(listening._gist_attempts[_USER["id"]]) == 1
    # Request 2 only checked daily limit AFTER request 1 finished saving.
    assert events == [("count", 0), ("save", 1), ("count", 1)]
