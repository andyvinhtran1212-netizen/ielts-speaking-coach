"""Mục 973 (D-1253): SPK-RESEND-ONE-AI-1 — single-flight resend dedup + Bản 1.2 budgets.

Covers all 7 cases in 973.md + Bản 1.2 (40s/call, 75s total, max 2 STT calls,
160s request/waiter budget, 20s storage upload cap, 65s/85s remaining grade cap,
no shared exception instances, credit settle before slot release, cancel handoff).
"""
from __future__ import annotations

import asyncio
import hashlib
import io
import logging
import selectors
import time as rt
import uuid
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi import HTTPException, UploadFile
from openai import APIConnectionError, BadRequestError, InternalServerError, RateLimitError
from starlette.datastructures import Headers

from routers import grading
from services import grading_orchestrator, speaking_submission as ss, whisper
from services.grading_providers import AbstractGradingProvider, AllProvidersFailedError

SUB_A = "11111111-1111-4111-8111-111111111111"
SUB_B = "22222222-2222-4222-8222-222222222222"
AUDIO_1 = b"RIFF" + b"\x00" * 4 + b"WAVEfmt " + b"\x11" * 2048
AUDIO_2 = b"RIFF" + b"\x00" * 4 + b"WAVEfmt " + b"\x22" * 2048


def _make_upload(data: bytes = AUDIO_1, filename: str = "audio.wav") -> UploadFile:
    return UploadFile(
        io.BytesIO(data),
        filename=filename,
        headers=Headers({"content-type": "audio/wav"}),
    )


def _storage_path(user_id: str, session_id: str, question_id: str, sub_id: str, audio: bytes) -> str:
    return f"{user_id}/{session_id}/{question_id}.{sub_id}.{hashlib.sha256(audio).hexdigest()}.wav"


def _good_stt(duration: float = 30.0) -> dict[str, Any]:
    return {
        "transcript": "I enjoy reading short stories every weekend because they help me relax.",
        "duration_seconds": duration,
        "language": "en",
        "confidence": 0.92,
        "transcript_model": "whisper-1",
        "segments": [{"start": 0.0, "end": duration, "text": "ok", "avg_logprob": -0.2, "no_speech_prob": 0.01}],
    }


def _good_grade() -> dict[str, Any]:
    return {
        "overall_band": 6.5,
        "band_fc": 6.5,
        "band_lr": 6.5,
        "band_gra": 6.5,
        "band_p": 6.5,
        "grammar_issues": [],
        "vocabulary_issues": [],
        "pronunciation_issues": [],
        "corrections": [],
        "strengths": ["Clear"],
        "sample_answer": "Sample",
    }


def _patch_endpoint_deps(
    monkeypatch: pytest.MonkeyPatch,
    *,
    db_rows: dict[tuple[str, str], dict[str, Any]],
    stt_fn,
    grade_fn,
    storage_upload_fn=None,
    rate_limit_calls: list[str] | None = None,
    credit_events: list[tuple[str, str]] | None = None,
    use_credits: bool = False,
):
    async def _auth(authorization: str | None = None):
        uid = authorization.replace("Bearer ", "") if authorization else "user-1"
        return {"id": uid}

    async def _aexecute(query_fn):
        # First call loads session, second loads question.
        class _Dummy:
            def __init__(self):
                self._table = None
                self._eqs: dict[str, Any] = {}

            def table(self, name):
                self._table = name
                return self

            def select(self, *_a):
                return self

            def eq(self, k, v):
                self._eqs[k] = v
                return self

            def limit(self, _n):
                return self

        d = _Dummy()
        query_fn(d)
        if d._table == "sessions":
            return SimpleNamespace(data=[{
                "id": d._eqs["id"],
                "user_id": d._eqs["user_id"],
                "part": 1,
                "topic": "Books",
                "status": "active",
                "mode": "practice",
                "sitting_id": None,
                "class_assignment_item_id": None,
            }])
        return SimpleNamespace(data=[{"id": d._eqs["id"], "question_text": "Do you like reading?"}])

    async def _noop_async(*_a, **_k):
        return None

    async def _pron_none(*_a, **_k):
        return None

    async def _credit_plan(user_id, _feature, session=None):
        return SimpleNamespace(metered=use_credits)

    async def _reserve(user_id, plan, session_id, question_id, part, submission_id):
        if credit_events is not None:
            credit_events.append(("reserve", submission_id))
        return SimpleNamespace(user_id=user_id, request_key=submission_id)

    async def _settle(hold, outcome, reason=None):
        if hold is not None and credit_events is not None:
            credit_events.append((f"settle:{outcome}", hold.request_key))

    def _load(db, session_id, question_id):
        row = db_rows.get((session_id, question_id))
        return dict(row) if row else None

    def _save(db, row, *, baseline, token, storage_path, expected_revision, planned_response_id=None, **_kw):
        key = (row["session_id"], row["question_id"])
        existing = db_rows.get(key)
        ss.check_submission(existing, token, storage_path, expected_revision)
        rid = existing["id"] if existing else (row.get("id") or planned_response_id or str(uuid.uuid4()))
        db_rows[key] = {**row, "id": rid}
        return rid

    def _storage_upload(**kwargs):
        if storage_upload_fn is not None:
            return storage_upload_fn(**kwargs)
        return {"ok": True}

    class _FakeStorageBucket:
        def upload(self, **kwargs):
            return _storage_upload(**kwargs)

    class _FakeStorage:
        def from_(self, _bucket):
            return _FakeStorageBucket()

    def _enforce_rl(uid, _cap):
        if rate_limit_calls is not None:
            rate_limit_calls.append(uid)

    monkeypatch.setattr(grading, "get_supabase_user", _auth)
    monkeypatch.setattr(grading, "aexecute", _aexecute)
    monkeypatch.setattr(grading, "require_resume_active", lambda _s: None)
    monkeypatch.setattr(grading, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(grading, "bind_owned_attempt", lambda _s: None)
    monkeypatch.setattr(grading, "refuse_if_class_session_archived", _noop_async)
    monkeypatch.setattr(grading, "note_owned_speaking_audio", _noop_async)
    monkeypatch.setattr(grading, "enforce_grading_rate_limit", _enforce_rl)
    monkeypatch.setattr(grading, "record_grading_attempt", lambda *_a: None)
    monkeypatch.setattr(grading.credits, "acharge_plan", _credit_plan)
    monkeypatch.setattr(grading, "_reserve_speaking_credit", _reserve)
    monkeypatch.setattr(grading, "_settle_speaking_attempt", _settle)
    monkeypatch.setattr(grading, "load_response", _load)
    monkeypatch.setattr(grading, "save_response", _save)
    monkeypatch.setattr(grading, "transcribe_from_bytes", stt_fn)
    monkeypatch.setattr(grading.claude_grader, "grade_response", grade_fn)
    monkeypatch.setattr(grading, "_assess_pronunciation_safe", _pron_none)
    monkeypatch.setattr(grading, "get_judge", lambda: SimpleNamespace(judge=_pron_none))
    monkeypatch.setattr(grading, "get_grammar_check_service", lambda: SimpleNamespace(check=_pron_none))
    monkeypatch.setattr(grading.runtime_flags, "is_enabled", lambda *_a, **_k: False)
    monkeypatch.setattr(grading, "log_fallback_events", lambda **_k: None)
    monkeypatch.setattr(grading, "_increment_tokens", lambda *_a: None)
    monkeypatch.setattr(grading, "_save_grammar_recommendations", lambda recs, **_k: recs)
    monkeypatch.setattr(grading, "_record_progress_mark", lambda *_a: None)
    monkeypatch.setattr(grading, "_mark_session_error", lambda *_a: None)
    monkeypatch.setattr(grading, "note_operation_failure", lambda *_a: None)
    monkeypatch.setattr(grading, "_curated_vocab_recommendations_enabled", lambda *_a: False)
    monkeypatch.setattr(grading.ai_usage_logger, "schedule_usage_log", lambda c: c.close() if hasattr(c, "close") else None)
    monkeypatch.setattr(grading, "supabase_admin", SimpleNamespace(storage=_FakeStorage()))


@pytest.fixture(autouse=True)
def _clean_in_flight():
    ss._IN_FLIGHT.clear()
    yield
    ss._IN_FLIGHT.clear()


@pytest.mark.asyncio
async def test_case1_and_2_concurrent_resends_call_ai_once_and_charge_once(monkeypatch):
    db_rows: dict[tuple[str, str], dict[str, Any]] = {}
    stt_calls = 0
    grade_calls = 0
    rl_calls: list[str] = []
    credit_events: list[tuple[str, str]] = []

    async def _stt(*_a, **_k):
        nonlocal stt_calls
        stt_calls += 1
        await asyncio.sleep(0.05)
        return _good_stt()

    async def _grade(**_k):
        nonlocal grade_calls
        grade_calls += 1
        await asyncio.sleep(0.05)
        return _good_grade()

    _patch_endpoint_deps(
        monkeypatch,
        db_rows=db_rows,
        stt_fn=_stt,
        grade_fn=_grade,
        rate_limit_calls=rl_calls,
        credit_events=credit_events,
        use_credits=True,
    )

    # Uppercase submission_id normalizes to lowercase UUID and deduplicates cleanly.
    t1 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A.upper(), expected_revision="absent",
    ))
    await asyncio.sleep(0.01)
    t2 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    t3 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    r1, r2, r3 = await asyncio.gather(t1, t2, t3)
    assert stt_calls == 1
    assert grade_calls == 1
    assert len(db_rows) == 1
    assert len(rl_calls) == 1
    assert credit_events == [("reserve", SUB_A), ("settle:graded", SUB_A)]
    assert r1["response_id"] == r2["response_id"] == r3["response_id"]
    assert r2["_replayed"] is True and r3["_replayed"] is True
    assert ss.in_flight_count() == 0


@pytest.mark.asyncio
async def test_case3_owner_422_returns_fresh_exception_per_waiter(monkeypatch):
    async def _stt(*_a, **_k):
        await asyncio.sleep(0.05)
        return _good_stt(duration=1.0)  # too short -> 422

    async def _grade(**_k):
        pytest.fail("must not grade short audio")

    _patch_endpoint_deps(monkeypatch, db_rows={}, stt_fn=_stt, grade_fn=_grade)

    t1 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    await asyncio.sleep(0.01)
    t2 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    t3 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    results = await asyncio.gather(t1, t2, t3, return_exceptions=True)
    assert all(isinstance(r, HTTPException) and r.status_code == 422 for r in results)
    assert results[0].detail == results[1].detail == results[2].detail
    # Distinct exception objects (Bản 1.1 #3).
    assert results[0] is not results[1]
    assert results[1] is not results[2]
    assert ss.in_flight_count() == 0


@pytest.mark.asyncio
async def test_case3_owner_cancelled_promotes_exactly_one_waiter(monkeypatch):
    db_rows: dict[tuple[str, str], dict[str, Any]] = {}
    entered = asyncio.Event()
    stt_calls = 0

    async def _stt(*_a, **_k):
        nonlocal stt_calls
        stt_calls += 1
        if stt_calls == 1:
            entered.set()
            await asyncio.sleep(10.0)
        await asyncio.sleep(0.02)
        return _good_stt()

    async def _grade(**_k):
        return _good_grade()

    _patch_endpoint_deps(monkeypatch, db_rows=db_rows, stt_fn=_stt, grade_fn=_grade)

    t1 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    await entered.wait()
    t2 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    t3 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    await asyncio.sleep(0.01)
    t1.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t1
    r2, r3 = await asyncio.gather(t2, t3)
    # Only ONE waiter took over (stt_calls = 1 cancelled + 1 promoted = 2 total).
    assert stt_calls == 2
    assert r2["response_id"] == r3["response_id"]
    assert sum(1 for r in (r2, r3) if r.get("_replayed") is True) == 1
    assert ss.in_flight_count() == 0


@pytest.mark.asyncio
async def test_case3_waiter_disconnect_does_not_cancel_owner(monkeypatch):
    db_rows: dict[tuple[str, str], dict[str, Any]] = {}
    entered = asyncio.Event()

    async def _stt(*_a, **_k):
        entered.set()
        await asyncio.sleep(0.06)
        return _good_stt()

    async def _grade(**_k):
        return _good_grade()

    _patch_endpoint_deps(monkeypatch, db_rows=db_rows, stt_fn=_stt, grade_fn=_grade)

    t1 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    await entered.wait()
    t2 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    await asyncio.sleep(0.01)
    t2.cancel()
    with pytest.raises(asyncio.CancelledError):
        await t2
    r1 = await t1
    assert r1["response_id"]
    assert len(db_rows) == 1
    assert ss.in_flight_count() == 0


@pytest.mark.asyncio
async def test_case3_owner_success_without_receipt_returns_409_never_grades(monkeypatch):
    grade_calls = 0

    async def _stt(*_a, **_k):
        await asyncio.sleep(0.05)
        return _good_stt()

    async def _grade(**_k):
        nonlocal grade_calls
        grade_calls += 1
        return _good_grade()

    _patch_endpoint_deps(monkeypatch, db_rows={}, stt_fn=_stt, grade_fn=_grade)
    # Simulate response disappearing right after owner finishes (e.g. overwritten).
    monkeypatch.setattr(grading, "load_response", lambda *_a: None)

    t1 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    await asyncio.sleep(0.01)
    t2 = asyncio.create_task(grading.grade_response_endpoint(
        "s1", question_id="q1", audio_file=_make_upload(),
        authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
    ))
    r1 = await t1
    assert r1["response_id"]
    with pytest.raises(HTTPException) as exc:
        await t2
    assert exc.value.status_code == 409
    assert grade_calls == 1


@pytest.mark.asyncio
async def test_waiter_timeout_returns_503_and_same_key_diff_audio_returns_409(monkeypatch):
    sp = _storage_path("u1", "s1", "q1", SUB_A, AUDIO_1)
    sp_diff = _storage_path("u1", "s1", "q1", SUB_A, AUDIO_2)
    slot, outcome, _ = await ss.acquire_submission_slot(("u1", "s1", "q1", SUB_A), sp, AUDIO_1)
    assert slot is not None and outcome is None
    try:
        with pytest.raises(HTTPException) as changed:
            await ss.acquire_submission_slot(("u1", "s1", "q1", SUB_A), sp_diff, AUDIO_2)
        assert changed.value.status_code == 409
        assert changed.value.detail["code"] == "submission_audio_changed"

        with pytest.raises(HTTPException) as timeout_err:
            await ss.acquire_submission_slot(
                ("u1", "s1", "q1", SUB_A), sp, AUDIO_1, waiter_timeout_seconds=0.02,
            )
        assert timeout_err.value.status_code == 503
        assert timeout_err.value.detail["code"] == "submission_in_progress"
    finally:
        ss.complete_slot(slot, ss.InFlightOutcome(kind="succeeded"))


@pytest.mark.asyncio
async def test_credit_settled_before_slot_released(monkeypatch):
    events: list[str] = []

    async def _stt(*_a, **_k):
        raise RuntimeError("boom")

    async def _grade(**_k):
        pytest.fail("must not grade")

    _patch_endpoint_deps(monkeypatch, db_rows={}, stt_fn=_stt, grade_fn=_grade, use_credits=True)
    orig_complete = grading.complete_slot
    orig_settle = grading._settle_speaking_attempt

    async def _tracked_settle(hold, outcome, reason=None):
        if hold is not None:
            events.append(f"settle:{outcome}")
        return await orig_settle(hold, outcome, reason)

    def _tracked_complete(slot, outcome):
        events.append("release_slot")
        return orig_complete(slot, outcome)

    monkeypatch.setattr(grading, "_settle_speaking_attempt", _tracked_settle)
    monkeypatch.setattr(grading, "complete_slot", _tracked_complete)

    with pytest.raises(HTTPException) as exc:
        await grading.grade_response_endpoint(
            "s1", question_id="q1", audio_file=_make_upload(),
            authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
        )
    assert exc.value.status_code == 502
    assert events == ["settle:failed", "release_slot"]


@pytest.mark.asyncio
async def test_case4_distinct_user_question_or_submission_do_not_block_each_other(monkeypatch):
    active = 0
    max_active = 0
    barrier = asyncio.Event()

    async def _stt(*_a, **_k):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        if active >= 3:
            barrier.set()
        await asyncio.wait_for(barrier.wait(), timeout=1.0)
        return _good_stt()

    async def _grade(**_k):
        return _good_grade()

    _patch_endpoint_deps(monkeypatch, db_rows={}, stt_fn=_stt, grade_fn=_grade)
    await asyncio.gather(
        grading.grade_response_endpoint(
            "s1", question_id="q1", audio_file=_make_upload(),
            authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
        ),
        grading.grade_response_endpoint(
            "s1", question_id="q2", audio_file=_make_upload(),
            authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
        ),
        grading.grade_response_endpoint(
            "s2", question_id="q1", audio_file=_make_upload(),
            authorization="Bearer u2", submission_id=SUB_B, expected_revision="absent",
        ),
    )
    assert max_active == 3


def test_case6_ban_1_2_stt_hang_and_retry_with_scaled_clock(monkeypatch, caplog):
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    scale = 50.0
    t0 = rt.monotonic()
    vnow = lambda: t0 + (rt.monotonic() - t0) * scale

    class _Sel(selectors.DefaultSelector):
        def select(self, timeout=None):
            return super().select(timeout / scale if timeout and timeout > 0 else timeout)

    class _Loop(asyncio.SelectorEventLoop):
        def __init__(self):
            super().__init__(_Sel())

        def time(self):
            return vnow()

    class _Clock:
        monotonic = staticmethod(vnow)

        def __getattr__(self, name):
            return getattr(rt, name)

    orig_time = whisper.time
    whisper.time = _Clock()
    caplog.set_level(logging.INFO, logger="services.whisper")
    try:
        # (a) STT hangs completely -> <= 2 calls, total < 80s virtual.
        timeouts_seen: list[float] = []

        class _HangTranscriptions:
            async def create(self, **kwargs):
                to = kwargs.get("timeout")
                timeouts_seen.append(float(to))
                await asyncio.sleep(999.0)

        hang_client = SimpleNamespace(audio=SimpleNamespace(transcriptions=_HangTranscriptions()))
        start = vnow()
        monkeypatch.setattr(whisper, "_get_client", lambda: hang_client)
        with pytest.raises(TimeoutError):
            asyncio.Runner(loop_factory=_Loop).run(whisper.transcribe_from_bytes(AUDIO_1, "audio.wav"))
        elapsed_hang = vnow() - start
        assert len(timeouts_seen) == 2
        assert timeouts_seen[0] == pytest.approx(40.0)
        assert 30.0 <= timeouts_seen[1] <= 36.0
        assert elapsed_hang < 80.0

        # (b) STT hangs once (40s), second call succeeds in 5s -> 2 calls, total < 50s.
        seq = iter([True, False])

        class _FlakyTranscriptions:
            async def create(self, **kwargs):
                if next(seq):
                    await asyncio.sleep(999.0)
                await asyncio.sleep(5.0)
                return SimpleNamespace(text="hello world", duration=20.0, language="en", segments=[])

        flaky_client = SimpleNamespace(audio=SimpleNamespace(transcriptions=_FlakyTranscriptions()))
        start2 = vnow()
        monkeypatch.setattr(whisper, "_get_client", lambda: flaky_client)
        out = asyncio.Runner(loop_factory=_Loop).run(whisper.transcribe_from_bytes(AUDIO_1, "audio.wav"))
        elapsed_flaky = vnow() - start2
        assert out["transcript"] == "hello world"
        assert 43.0 <= elapsed_flaky < 60.0
        assert any("attempts=2" in rec.getMessage() for rec in caplog.records)
        assert all("hello world" not in rec.getMessage() for rec in caplog.records)
    finally:
        whisper.time = orig_time


@pytest.mark.asyncio
async def test_both_stt_models_failing_answers_502_and_logs_each_call(monkeypatch):
    """The ledger write must run on the event loop: in a worker thread it raised,
    so the learner got a 500 and the calls were never logged."""
    from services import ai_usage_logger

    logged: list[dict[str, Any]] = []
    marked: list[tuple] = []
    settled: list[tuple[str, str | None]] = []

    async def _log(**kwargs):
        logged.append(kwargs)

    async def _stt(*_a, **_k):
        err = TimeoutError("both models timed out")
        err.stt_attempts = [
            {"model": "gpt-transcribe", "status": "error", "error_code": "timeout",
             "latency_ms": 40000, "audio_seconds": 0.0},
            {"model": "whisper-1", "status": "error", "error_code": "timeout",
             "latency_ms": 35000, "audio_seconds": 0.0},
        ]
        raise err

    async def _grade(**_k):
        pytest.fail("must not grade")

    schedule = ai_usage_logger.schedule_usage_log
    _patch_endpoint_deps(monkeypatch, db_rows={}, stt_fn=_stt, grade_fn=_grade, use_credits=True)
    monkeypatch.setattr(grading.ai_usage_logger, "schedule_usage_log", schedule)
    monkeypatch.setattr(grading.ai_usage_logger, "log_whisper_async", _log)
    monkeypatch.setattr(grading, "_mark_session_error", lambda *a: marked.append(a))

    async def _settle(_hold, outcome, reason=None):
        settled.append((outcome, reason))

    monkeypatch.setattr(grading, "_settle_speaking_attempt", _settle)

    with pytest.raises(HTTPException) as exc:
        await grading.grade_response_endpoint(
            "s1", question_id="q1", audio_file=_make_upload(),
            authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
        )
    await asyncio.sleep(0)
    assert exc.value.status_code == 502
    assert [(row["model"], row["status"], row["audio_seconds"]) for row in logged] == [
        ("gpt-transcribe", "error", 0.0), ("whisper-1", "error", 0.0),
    ]
    assert [a[:3] for a in marked] == [("s1", "stt_failed", "whisper")]
    assert settled == [("failed", "stt_failed")]


@pytest.mark.asyncio
async def test_stt_client_disables_sdk_retries_and_skips_retry_on_400(monkeypatch):
    monkeypatch.setattr(whisper.settings, "OPENAI_API_KEY", "sk-test-973")
    orig_client = whisper._client
    whisper._client = None
    try:
        client = whisper._get_client()
        assert client.max_retries == 0
        assert client.timeout == ss.STT_ATTEMPT_TIMEOUT_SECONDS
    finally:
        whisper._client = orig_client

    req = httpx.Request("POST", "https://api.openai.com/v1/audio/transcriptions")
    resp_400 = httpx.Response(400, request=req)
    resp_429 = httpx.Response(429, request=req)
    resp_503 = httpx.Response(503, request=req)
    assert whisper._is_retryable_stt_error(APIConnectionError(request=req)) is True
    assert whisper._is_retryable_stt_error(RateLimitError("rl", response=resp_429, body=None)) is True
    assert whisper._is_retryable_stt_error(InternalServerError("ie", response=resp_503, body=None)) is True
    assert whisper._is_retryable_stt_error(TimeoutError("t")) is True
    assert whisper._is_retryable_stt_error(BadRequestError("bad", response=resp_400, body=None)) is False


@pytest.mark.asyncio
async def test_grading_budget_cap_allows_45s_claude_inside_65s_and_85s():
    class _SlowOkProvider(AbstractGradingProvider):
        name = "claude_haiku"
        retry_attempts = 0

        def __init__(self, delay_s: float):
            self.delay_s = delay_s

        async def invoke(self, *_a, **_k):
            await asyncio.sleep(self.delay_s)
            return "ok"

    class _AlwaysSlowProvider(AbstractGradingProvider):
        name = "claude_haiku"
        retry_attempts = 0

        async def invoke(self, *_a, **_k):
            await asyncio.sleep(10.0)
            return "never"

    # Scaled down: 65s remaining budget >= 45s Claude delay succeeds cleanly.
    orch_ok = grading_orchestrator.GradingOrchestrator({"claude_haiku": _SlowOkProvider(0.045)})
    raw, _events = await orch_ok.invoke(
        "sys", "user",
        order=("claude_haiku",),
        max_total_timeout_seconds=0.065,
    )
    assert raw == "ok"

    # When total budget is capped tight, orchestrator cuts off before provider finishes.
    orch_cut = grading_orchestrator.GradingOrchestrator({"claude_haiku": _AlwaysSlowProvider()})
    with pytest.raises(AllProvidersFailedError):
        await orch_cut.invoke(
            "sys", "user",
            order=("claude_haiku",),
            max_total_timeout_seconds=0.03,
        )


def test_constants_match_ban_1_2():
    assert ss.REQUEST_BUDGET_SECONDS == 160.0
    assert ss.WAITER_TIMEOUT_SECONDS == 160.0
    assert ss.STORAGE_UPLOAD_TIMEOUT_SECONDS == 20.0
    assert ss.STT_ATTEMPT_TIMEOUT_SECONDS == 40.0
    assert ss.STT_TOTAL_TIMEOUT_SECONDS == 75.0
    assert ss.STT_MAX_ATTEMPTS == 2
    assert ss.GRADING_FALLBACK_RESERVE_SECONDS == 30.0


def _make_scaled_clock(scale: float = 100.0):
    t0 = rt.monotonic()
    vnow = lambda: t0 + (rt.monotonic() - t0) * scale

    class _Sel(selectors.DefaultSelector):
        def select(self, timeout=None):
            return super().select(timeout / scale if timeout and timeout > 0 else timeout)

    class _Loop(asyncio.SelectorEventLoop):
        def __init__(self):
            super().__init__(_Sel())

        def time(self):
            return vnow()

    class _Clock:
        monotonic = staticmethod(vnow)

        def __getattr__(self, name):
            return getattr(rt, name)

    return vnow, _Loop, _Clock()


def test_ban_1_3_b_65s_remaining_claude_hangs_fallback_25s_succeeds():
    """Bản 1.3 (b): with 65s left, primary Claude hangs, fallback takes 25s -> learner still gets a score.
    Without the reserve rule (min(45, remaining - 30)), primary consumes 45s leaving only 20s and this fails."""
    vnow, loop_cls, clock = _make_scaled_clock(scale=100.0)
    orig_time = grading_orchestrator.time
    grading_orchestrator.time = clock
    try:
        class _HangPrimary(AbstractGradingProvider):
            name = "anthropic_primary"
            retry_attempts = 0

            async def invoke(self, *_a, **_k):
                await asyncio.sleep(999.0)
                return "never"

        class _SlowFallback(AbstractGradingProvider):
            name = "claude_haiku"
            retry_attempts = 0

            async def invoke(self, *_a, **_k):
                await asyncio.sleep(25.0)
                return "fallback-ok"

        orch = grading_orchestrator.GradingOrchestrator({
            "anthropic_primary": _HangPrimary(),
            "claude_haiku": _SlowFallback(),
        })
        start = vnow()
        raw, events = asyncio.Runner(loop_factory=loop_cls).run(
            orch.invoke(
                "sys",
                "user",
                order=("anthropic_primary", "claude_haiku"),
                max_total_timeout_seconds=65.0,
            )
        )
        elapsed = vnow() - start
        assert raw == "fallback-ok"
        assert events[0].provider == "anthropic_primary"
        assert events[0].error_status == "timeout"
        assert 58.0 <= elapsed <= 66.0
    finally:
        grading_orchestrator.time = orig_time


def test_ban_1_3_a_bad_json_at_40s_then_hang_finishes_before_165s():
    """Bản 1.3 (a): first grading call returns bad JSON at 40s, second call hangs ->
    both calls share the single absolute deadline and complete before 165s."""
    from services import claude_grader

    vnow, loop_cls, clock = _make_scaled_clock(scale=100.0)
    orig_orch_time = grading_orchestrator.time
    orig_cg_time = getattr(claude_grader, "time", None)
    grading_orchestrator.time = clock
    if orig_cg_time is not None:
        claude_grader.time = clock
    try:
        call_count = 0

        class _BadJsonThenHang(AbstractGradingProvider):
            name = "anthropic_primary"
            retry_attempts = 0

            async def invoke(self, *_a, **_k):
                nonlocal call_count
                call_count += 1
                if call_count == 1:
                    await asyncio.sleep(40.0)
                    return "{not-valid-json"
                await asyncio.sleep(999.0)
                return "never"

        orch = grading_orchestrator.GradingOrchestrator({
            "anthropic_primary": _BadJsonThenHang(),
        })

        async def _run():
            abs_deadline = vnow() + 160.0
            first_raw, _ = await orch.invoke(
                "sys", "user",
                order=("anthropic_primary",),
                max_total_timeout_seconds=max(0.0, abs_deadline - vnow()),
            )
            assert first_raw == "{not-valid-json"
            with pytest.raises(AllProvidersFailedError):
                await orch.invoke(
                    "sys", "user",
                    order=("anthropic_primary",),
                    max_total_timeout_seconds=max(0.0, abs_deadline - vnow()),
                )

        start = vnow()
        asyncio.Runner(loop_factory=loop_cls).run(_run())
        elapsed = vnow() - start
        assert call_count == 2
        assert 80.0 <= elapsed < 165.0
    finally:
        grading_orchestrator.time = orig_orch_time
        if orig_cg_time is not None:
            claude_grader.time = orig_cg_time


def test_ban_1_3_reserve_only_first_provider_95s_claude_hang_gemini_35s_ok():
    """Letter 1900: 95s budget, 3 providers, Claude hangs (cut at 45s), Gemini takes 35s.

    Before `973-chi-ai-dau.diff` (ebc22a74b), the 30s reserve also applied to Gemini
    because a 3rd provider follows it: Gemini got min(45, 50-30)=20s and timed out twice.
    With the patch (reserve applies ONLY to order[0]), Gemini gets the full 45s attempt
    limit and succeeds around 80s."""
    vnow, loop_cls, clock = _make_scaled_clock(scale=100.0)
    orig_time = grading_orchestrator.time
    grading_orchestrator.time = clock
    try:
        gemini_calls = 0

        class _HangClaude(AbstractGradingProvider):
            name = "anthropic_primary"
            retry_attempts = 0

            async def invoke(self, *_a, **_k):
                await asyncio.sleep(999.0)
                return "never"

        class _Gemini35s(AbstractGradingProvider):
            name = "gemini_secondary"
            retry_attempts = 1

            async def invoke(self, *_a, **_k):
                nonlocal gemini_calls
                gemini_calls += 1
                await asyncio.sleep(35.0)
                return "gemini-ok"

        class _ThirdProvider(AbstractGradingProvider):
            name = "claude_haiku"
            retry_attempts = 0

            async def invoke(self, *_a, **_k):
                return "third-should-not-run"

        orch = grading_orchestrator.GradingOrchestrator({
            "anthropic_primary": _HangClaude(),
            "gemini_secondary": _Gemini35s(),
            "claude_haiku": _ThirdProvider(),
        })
        start = vnow()
        raw, events = asyncio.Runner(loop_factory=loop_cls).run(
            orch.invoke(
                "sys",
                "user",
                order=("anthropic_primary", "gemini_secondary", "claude_haiku"),
                max_total_timeout_seconds=95.0,
            )
        )
        elapsed = vnow() - start
        assert raw == "gemini-ok"
        assert gemini_calls == 1
        assert events[0].provider == "anthropic_primary"
        assert events[0].error_status == "timeout"
        assert 78.0 <= elapsed <= 86.0
    finally:
        grading_orchestrator.time = orig_time


@pytest.mark.parametrize("mode", ["practice", "test"])
def test_ban_1_4_regen_grounded_answer_respects_shared_deadline(monkeypatch, mode):
    """Bản 1.4: `_regen_grounded_answer` respects the shared absolute deadline in both modes:
    (a) remaining=8s & hung -> returns within budget, score intact, status=removed_low_relevance
    (b) remaining=3s (<5s) -> skips AI call (0 calls), score intact, status=removed_low_relevance
    (c) remaining=60s -> caps timeout at 20.0s, grounded sample kept
    (d) deadline=None -> unchanged 20.0s timeout, grounded sample kept.
    """
    from services import claude_grader

    is_practice = mode == "practice"
    sample_key = "sample_answer" if is_practice else "improved_response"
    status_key = "sample_answer_status" if is_practice else "improved_response_status"
    question = "Do you enjoy playing sports?"
    transcript = "I love playing football with my friends every weekend in the park."
    off_topic = "Quantum entanglement describes distant black holes in astrophysics."
    grounded = "I really enjoy playing football with my friends every weekend in the local park."

    def _base_result():
        if is_practice:
            return {
                "overall_band": 6.5,
                "grammar_issues": [],
                "corrections": [],
                "vocabulary_issues": [],
                "strengths": ["Good energy"],
                "sample_answer": off_topic,
            }
        return {
            "overall_band": 6.5,
            "band_fc": 6.5,
            "band_lr": 6.5,
            "band_gra": 6.5,
            "fc_feedback": "Clear",
            "lr_feedback": "Good",
            "gra_feedback": "Solid",
            "strengths": ["Good energy"],
            "improvements": ["More detail"],
            "improved_response": off_topic,
        }

    def _make_client(create_fn):
        return SimpleNamespace(messages=SimpleNamespace(create=create_fn))

    # Avoid scheduling background usage logging in unit test
    monkeypatch.setattr(claude_grader.ai_usage_logger, "schedule_usage_log", lambda _c: None)
    monkeypatch.setattr(
        claude_grader.ai_usage_logger, "log_claude_response_async", lambda *_a, **_k: None,
    )

    # (a) Remaining 8s, regen hangs -> times out within budget via scaled clock, score intact.
    vnow, loop_cls, clock = _make_scaled_clock(scale=100.0)
    monkeypatch.setattr(claude_grader, "time", clock)
    calls_a = 0

    async def _hang_create(**_k):
        nonlocal calls_a
        calls_a += 1
        await asyncio.sleep(999.0)

    res_a = _base_result()
    t_start = vnow()
    asyncio.Runner(loop_factory=loop_cls).run(
        claude_grader._finalize_grading_result(
            res_a,
            is_practice=is_practice,
            transcript=transcript,
            question=question,
            client=_make_client(_hang_create),
            user_id="u1",
            session_id="s1",
            orchestrator=None,
            events_seen=[],
            fixture_mode=True,
            deadline=vnow() + 8.0,
        )
    )
    elapsed_a = vnow() - t_start
    assert calls_a == 1
    assert 7.0 <= elapsed_a < 12.0, f"(a) expected ~8s timeout, got {elapsed_a:.2f}s"
    assert res_a["overall_band"] == 6.5
    assert sample_key not in res_a
    assert res_a[status_key] == "removed_low_relevance"

    # (b) Remaining 3s (< 5.0s min) -> AI is NOT called at all, score intact, status set.
    calls_b = 0

    async def _never_call(**_k):
        nonlocal calls_b
        calls_b += 1
        return SimpleNamespace(content=[SimpleNamespace(text=grounded)])

    res_b = _base_result()
    asyncio.run(
        claude_grader._finalize_grading_result(
            res_b,
            is_practice=is_practice,
            transcript=transcript,
            question=question,
            client=_make_client(_never_call),
            user_id="u1",
            session_id="s1",
            orchestrator=None,
            events_seen=[],
            fixture_mode=True,
            deadline=vnow() + 3.0,
        )
    )
    assert calls_b == 0
    assert res_b["overall_band"] == 6.5
    assert sample_key not in res_b
    assert res_b[status_key] == "removed_low_relevance"

    # (c) Remaining 60s -> wait_for timeout capped at 20.0s, grounded answer kept.
    seen_timeouts: list[float] = []
    orig_wait_for = asyncio.wait_for

    async def _spy_wait_for(coro, timeout=None):
        seen_timeouts.append(float(timeout))
        return await orig_wait_for(coro, timeout=timeout)

    monkeypatch.setattr(claude_grader.asyncio, "wait_for", _spy_wait_for)

    async def _ok_create(**_k):
        return SimpleNamespace(content=[SimpleNamespace(text=grounded)])

    res_c = _base_result()
    asyncio.run(
        claude_grader._finalize_grading_result(
            res_c,
            is_practice=is_practice,
            transcript=transcript,
            question=question,
            client=_make_client(_ok_create),
            user_id="u1",
            session_id="s1",
            orchestrator=None,
            events_seen=[],
            fixture_mode=True,
            deadline=vnow() + 60.0,
        )
    )
    assert seen_timeouts == [pytest.approx(20.0)]
    assert res_c[sample_key] == grounded
    assert status_key not in res_c

    # (d) No deadline (None) -> keeps existing 20.0s timeout and grounded answer.
    seen_timeouts.clear()
    res_d = _base_result()
    asyncio.run(
        claude_grader._finalize_grading_result(
            res_d,
            is_practice=is_practice,
            transcript=transcript,
            question=question,
            client=_make_client(_ok_create),
            user_id="u1",
            session_id="s1",
            orchestrator=None,
            events_seen=[],
            fixture_mode=True,
            deadline=None,
        )
    )
    assert seen_timeouts == [pytest.approx(20.0)]
    assert res_d[sample_key] == grounded
    assert status_key not in res_d


@pytest.mark.asyncio
async def test_cancel_during_success_settle_calls_settle_once_and_waits_before_releasing_slot(monkeypatch):
    """Codex Medium 1: cancelling mid-settle on the success path must NOT call
    _settle_speaking_attempt twice and must wait for settlement to finish before
    releasing the in-flight slot."""
    events: list[str] = []
    settle_entered = asyncio.Event()
    allow_settle_finish = asyncio.Event()

    async def _stt(*_a, **_k):
        return {
            "transcript": "I live in Hanoi and enjoy reading books.",
            "duration_seconds": 15.0,
            "confidence": 0.9,
            "transcript_model": "whisper-1",
            "segments": [],
        }

    async def _grade(**_k):
        return {
            "overall_band": 6.5,
            "fluency": 6.5,
            "lexical": 6.5,
            "grammar": 6.5,
            "pronunciation": 6.5,
            "feedback": "Good.",
        }

    _patch_endpoint_deps(monkeypatch, db_rows={}, stt_fn=_stt, grade_fn=_grade, use_credits=True)
    orig_complete = grading.complete_slot

    async def _slow_settle(hold, outcome, reason=None):
        events.append(f"settle_start:{outcome}")
        settle_entered.set()
        await allow_settle_finish.wait()
        events.append(f"settle_done:{outcome}")

    def _tracked_complete(slot, outcome):
        events.append("release_slot")
        return orig_complete(slot, outcome)

    monkeypatch.setattr(grading, "_settle_speaking_attempt", _slow_settle)
    monkeypatch.setattr(grading, "complete_slot", _tracked_complete)

    task = asyncio.create_task(
        grading.grade_response_endpoint(
            "s1", question_id="q1", audio_file=_make_upload(),
            authorization="Bearer u1", submission_id=SUB_A, expected_revision="absent",
        )
    )
    await asyncio.wait_for(settle_entered.wait(), timeout=2.0)
    task.cancel()
    await asyncio.sleep(0.05)
    # While settlement is still running, slot must NOT be released and no 2nd settle launched.
    assert events == ["settle_start:graded"]
    allow_settle_finish.set()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=2.0)
    assert events == ["settle_start:graded", "settle_done:graded", "release_slot"]


@pytest.mark.asyncio
async def test_whisper_probe_duration_respects_remaining_stt_budget(monkeypatch):
    """Codex Medium 2: ffprobe fallback duration check must respect remaining STT
    budget and fall back to 0.0 on timeout rather than blocking past the deadline."""
    import time
    from services import whisper

    monkeypatch.setattr(whisper, "_fallback_stt_model", lambda: "gpt-4o-mini-transcribe")
    cap = whisper._guard_stt_model("whisper-1")

    async def _create(**_k):
        return SimpleNamespace(text="hello", duration=0.0, segments=[], words=[])

    client = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=_create)))

    def _slow_probe(_model):
        time.sleep(1.0)
        return 42.0

    t0 = time.monotonic()
    _model, _cap, _resp, _use_words, dur, attempts = await whisper._run_stt_with_fallback(
        client,
        "whisper-1",
        cap,
        lambda: io.BytesIO(b"audio"),
        want_words=False,
        probe_duration_fn=_slow_probe,
        attempt_timeout_seconds=0.5,
        total_timeout_seconds=0.25,
        max_attempts=1,
    )
    elapsed = time.monotonic() - t0
    assert dur == 0.0
    assert attempts[-1]["status"] == "success"
    assert attempts[-1]["audio_seconds"] == 0.0
    assert elapsed < 0.8


@pytest.mark.asyncio
async def test_whisper_probe_duration_skips_probe_when_budget_already_exhausted(monkeypatch):
    """Codex Medium 2: when the STT call already exhausted total_budget_seconds,
    skip probe_duration_fn completely and return audio_seconds=0.0."""
    import time
    from services import whisper

    monkeypatch.setattr(whisper, "_fallback_stt_model", lambda: "gpt-4o-mini-transcribe")
    cap = whisper._guard_stt_model("whisper-1")
    now = [100.0]
    monkeypatch.setattr(whisper.time, "monotonic", lambda: now[0])
    probe_calls = 0

    async def _create(**_k):
        # Simulate the transcription returning right after total_budget_seconds elapsed.
        now[0] += 1.0
        return SimpleNamespace(text="hello", duration=0.0, segments=[], words=[])

    client = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=_create)))

    def _probe(_model):
        nonlocal probe_calls
        probe_calls += 1
        return 12.0

    _model, _cap, _resp, _use_words, dur, attempts = await whisper._run_stt_with_fallback(
        client,
        "whisper-1",
        cap,
        lambda: io.BytesIO(b"audio"),
        want_words=False,
        probe_duration_fn=_probe,
        attempt_timeout_seconds=0.5,
        total_timeout_seconds=0.5,
        max_attempts=1,
    )
    assert probe_calls == 0
    assert dur == 0.0
    assert attempts[-1]["audio_seconds"] == 0.0


@pytest.mark.asyncio
async def test_probe_duration_seconds_bounds_ffprobe_timeout_and_skips_when_expired(monkeypatch):
    """Codex Medium 2 follow-up: subprocess.run inside _probe_duration_seconds
    must receive timeout=min(20.0, remaining) and skip ffprobe completely once
    deadline_mono has elapsed — and _run_stt_with_fallback forwards deadline_mono."""
    import time
    from services import whisper

    now = [200.0]
    monkeypatch.setattr(whisper.time, "monotonic", lambda: now[0])
    seen_timeouts: list[float] = []

    def _fake_run(cmd, *, input=None, capture_output=True, timeout=None):
        seen_timeouts.append(float(timeout))
        # Consume the remaining budget so the 2nd (pts_time) probe is skipped.
        now[0] += 0.5
        return SimpleNamespace(returncode=0, stdout=b"N/A\n", stderr=b"")

    monkeypatch.setattr(whisper.subprocess, "run", _fake_run)

    # (a) Already expired -> 0 subprocess calls, returns 0.0.
    assert whisper._probe_duration_seconds(audio_bytes=b"x", model="whisper-1", deadline_mono=199.5) == 0.0
    assert seen_timeouts == []

    # (b) 0.35s remaining -> timeout bounded to 0.35s; 1st probe consumes budget so 2nd probe skipped.
    assert whisper._probe_duration_seconds(audio_bytes=b"x", model="whisper-1", deadline_mono=200.35) == 0.0
    assert seen_timeouts == [pytest.approx(0.35)]

    # (c) _run_stt_with_fallback forwards deadline_mono=total_deadline_mono to lambda probe_duration_fn.
    monkeypatch.setattr(whisper, "_fallback_stt_model", lambda: "gpt-4o-mini-transcribe")
    cap = whisper._guard_stt_model("whisper-1")
    forwarded: list[float | None] = []

    async def _create(**_k):
        return SimpleNamespace(text="hello", duration=0.0, segments=[], words=[])

    client = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=_create)))

    def _lambda_probe(_m, deadline_mono=None):
        forwarded.append(deadline_mono)
        return 0.0

    await whisper._run_stt_with_fallback(
        client,
        "whisper-1",
        cap,
        lambda: io.BytesIO(b"audio"),
        want_words=False,
        probe_duration_fn=_lambda_probe,
        attempt_timeout_seconds=0.5,
        total_timeout_seconds=1.25,
        max_attempts=1,
    )
    assert forwarded == [pytest.approx(now[0] + 1.25)]


@pytest.mark.asyncio
async def test_grading_orchestrator_preserves_30s_fallback_reserve_across_primary_retries(monkeypatch):
    """Codex P2: when primary retries exhaust (remaining - 30s) under a 65s cap,
    the orchestrator must stop retrying primary and hand the full reserve to
    fallback instead of giving the remaining budget back to primary."""
    from services import grading_orchestrator as go

    now = [100.0]
    monkeypatch.setattr(go.time, "monotonic", lambda: now[0])
    primary_attempts = 0
    fallback_remaining_at_start: list[float] = []

    class _HangingPrimary:
        name = "primary"
        retry_attempts = 3

        async def invoke(self, *_a, **_k):
            nonlocal primary_attempts
            primary_attempts += 1
            # Attempt 1 spends 20s (+ 1s backoff = 21s), attempt 2 spends 14s down to the 30s reserve.
            now[0] += 20.0 if primary_attempts == 1 else 14.0
            raise TimeoutError("primary hung")

    class _Fallback:
        name = "fallback"
        retry_attempts = 0

        async def invoke(self, *_a, **_k):
            fallback_remaining_at_start.append(165.0 - now[0])
            now[0] += 25.0
            return "fallback-ok"

    async def _fast_sleep(delay):
        now[0] += delay

    monkeypatch.setattr(go.random, "random", lambda: 0.5)
    orch = go.GradingOrchestrator({"primary": _HangingPrimary(), "fallback": _Fallback()})
    raw_text, _events = await orch.invoke(
        "sys",
        "usr",
        user_id="u1",
        session_id="s1",
        order=("primary", "fallback"),
        attempt_timeout_seconds=40.0,
        total_timeout_seconds=65.0,
        max_total_timeout_seconds=65.0,
        sleep=_fast_sleep,
    )
    assert raw_text == "fallback-ok"
    assert primary_attempts == 2
    assert fallback_remaining_at_start == [pytest.approx(30.0)]

