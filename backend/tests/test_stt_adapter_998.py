"""Behavioral tests for Mục 998 · D-1282 (AUDIODEPR-0051 T002 & T006).

Covers the STT capability table, whisper-1 byte-for-byte parity, gpt-transcribe
mock server contract, real ffmpeg pipe-written WebM duration probing (no
header duration), honest missing avg_logprob, unknown model rejection, and
missing reliability signal logging. No live OpenAI calls.
"""

from __future__ import annotations

import asyncio
import logging
import subprocess
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from services import whisper


def _make_pipe_webm(duration_sec: float = 2.0) -> bytes:
    """Create a real WebM written to stdout pipe (no header format=duration)."""
    proc = subprocess.run(
        [
            "ffmpeg", "-v", "error",
            "-f", "lavfi", "-i", f"sine=frequency=440:duration={duration_sec}",
            "-c:a", "libopus",
            "-f", "webm", "pipe:1",
        ],
        capture_output=True,
        check=True,
        timeout=20,
    )
    return proc.stdout


def test_whisper_1_kwargs_parity_both_word_timestamp_modes(monkeypatch):
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    seen_calls = []

    async def _fake_create(**kwargs):
        seen_calls.append(kwargs)
        return SimpleNamespace(
            text="Uh, hello there.",
            duration=3.5,
            language="en",
            segments=[{"start": 0.0, "end": 3.5, "text": "Uh, hello there.", "avg_logprob": -0.2, "no_speech_prob": 0.01}],
            words=[{"word": "Uh", "start": 0.0, "end": 0.3}],
        )

    client = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=AsyncMock(side_effect=_fake_create))))
    monkeypatch.setattr(whisper, "_get_client", lambda: client)

    # Flag OFF
    monkeypatch.setattr(whisper.settings, "SPEAKING_WORD_TIMESTAMPS_ENABLED", False)
    out_off = asyncio.run(whisper.transcribe_from_bytes(b"fake-bytes", filename="a.webm"))
    assert set(seen_calls[0].keys()) == {"model", "file", "response_format", "language", "prompt", "timeout"}
    assert seen_calls[0]["model"] == "whisper-1"
    assert seen_calls[0]["response_format"] == "verbose_json"
    assert seen_calls[0]["language"] == "en"
    assert seen_calls[0]["prompt"] == whisper._VERBATIM_PROMPT
    assert out_off["transcript_model"] == "whisper-1"
    assert out_off["duration_seconds"] == 3.5
    assert out_off["words"] == []

    # Flag ON
    monkeypatch.setattr(whisper.settings, "SPEAKING_WORD_TIMESTAMPS_ENABLED", True)
    out_on = asyncio.run(whisper.transcribe_from_bytes(b"fake-bytes", filename="a.webm"))
    assert set(seen_calls[1].keys()) == {
        "model", "file", "response_format", "language", "prompt", "timestamp_granularities", "timeout",
    }
    assert seen_calls[1]["timestamp_granularities"] == ["segment", "word"]
    assert out_on["words"] == [{"word": "Uh", "start": 0.0, "end": 0.3}]


def test_gpt_transcribe_contract_with_real_pipe_webm_duration(monkeypatch, caplog):
    webm_bytes = _make_pipe_webm(2.0)
    # Sanity check: header format=duration really is N/A / empty on pipe-written WebM.
    hdr = subprocess.run(
        ["ffprobe", "-v", "error", "-protocol_whitelist", "pipe",
         "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", "pipe:0"],
        input=webm_bytes,
        capture_output=True,
        check=True,
    ).stdout.decode().strip()
    assert hdr in ("", "N/A")

    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "SPEAKING_WORD_TIMESTAMPS_ENABLED", True)
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _strict_mock(**kwargs):
        # Simulate OpenAI docs contract rejecting verbose_json, language, timestamp_granularities, and include.
        assert kwargs["response_format"] == "json"
        assert "language" not in kwargs
        assert kwargs["languages"] == ["en"]
        assert "timestamp_granularities" not in kwargs
        assert "include" not in kwargs
        return SimpleNamespace(text="Well, I like reading books.")

    client = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=AsyncMock(side_effect=_strict_mock))))
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    caplog.set_level(logging.WARNING)

    out = asyncio.run(whisper.transcribe_from_bytes(webm_bytes, filename="sample.webm"))
    assert out["transcript"] == "Well, I like reading books."
    assert out["transcript_model"] == "gpt-transcribe"
    assert 1.5 <= out["duration_seconds"] <= 2.5
    assert out["segments"] == []
    assert out["words"] == []
    assert "[stt] reliability_signal_missing model=gpt-transcribe" in caplog.text


def test_gpt4o_models_keep_json_language_prompt_contract():
    for model in ("gpt-4o-transcribe", "gpt-4o-mini-transcribe"):
        kw = whisper._build_transcription_kwargs(model, ("a.webm", b"x"), want_words=True)
        assert kw["response_format"] == "json"
        assert kw["language"] == "en"
        assert "languages" not in kw
        assert "timestamp_granularities" not in kw
        assert "include" not in kw
        assert kw["prompt"] == whisper._VERBATIM_PROMPT


def test_unknown_model_rejected_before_calling_client_and_logs_config_invalid(monkeypatch, caplog):
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "future-unknown-stt")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    create = AsyncMock(side_effect=AssertionError("must not call OpenAI"))
    monkeypatch.setattr(whisper, "_get_client", lambda: SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=create))))
    caplog.set_level(logging.ERROR)

    with pytest.raises(whisper.UnknownSTTModelError):
        asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    create.assert_not_called()
    assert "[stt] config_invalid model=future-unknown-stt" in caplog.text


def test_missing_avg_logprob_stays_none_and_logs_signal_missing(caplog):
    caplog.set_level(logging.WARNING)
    segs = whisper._extract_segments([
        {"start": 0.0, "end": 2.0, "text": "hello"},
        {"start": 2.0, "end": 4.0, "text": "zero", "avg_logprob": 0.0, "no_speech_prob": 0.0},
    ])
    assert segs[0]["avg_logprob"] is None
    assert segs[0]["no_speech_prob"] is None
    assert segs[1]["avg_logprob"] == 0.0
    assert segs[1]["no_speech_prob"] == 0.0

    whisper._log_missing_reliability_signal("gpt-transcribe", [{"start": 0.0, "end": 2.0, "text": "hi", "avg_logprob": None}])
    assert "[stt] reliability_signal_missing model=gpt-transcribe" in caplog.text


def test_duration_unknown_logged_on_garbage_bytes(caplog):
    caplog.set_level(logging.WARNING)
    dur = whisper._probe_duration_seconds(audio_bytes=b"not-real-audio", model="gpt-transcribe")
    assert dur == 0.0
    assert "[stt] duration_unknown model=gpt-transcribe" in caplog.text


# ── T006: STT_FALLBACK_MODEL, HTTP retry/budget cap, usage ledger, admin 502 ──


def _make_mock_openai_client(handler):
    import httpx
    from openai import AsyncOpenAI

    http_client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return AsyncOpenAI(api_key="sk-test", http_client=http_client, timeout=40.0, max_retries=0)


def test_http_503_falls_back_once_with_max_retries_zero(monkeypatch):
    import json
    import httpx

    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    seen_models: list[str] = []

    def _handler(request: httpx.Request) -> httpx.Response:
        body = request.content.decode("latin1")
        model = "gpt-transcribe" if "gpt-transcribe" in body else "whisper-1"
        seen_models.append(model)
        if model == "gpt-transcribe":
            return httpx.Response(503, json={"error": {"message": "overloaded"}})
        return httpx.Response(
            200,
            json={
                "text": "Fallback transcript.",
                "duration": 4.2,
                "language": "en",
                "segments": [{"start": 0.0, "end": 4.2, "text": "Fallback transcript.", "avg_logprob": -0.15, "no_speech_prob": 0.01}],
            },
        )

    client = _make_mock_openai_client(_handler)
    monkeypatch.setattr(whisper, "_get_client", lambda: client)

    out = asyncio.run(whisper.transcribe_from_bytes(b"fake-audio", filename="a.webm"))
    # Exactly 1 HTTP hit to primary (max_retries=0) + 1 HTTP hit to fallback.
    assert seen_models == ["gpt-transcribe", "whisper-1"]
    assert out["transcript"] == "Fallback transcript."
    assert out["transcript_model"] == "whisper-1"
    assert out["duration_seconds"] == 4.2
    assert len(out["attempts"]) == 2
    assert out["attempts"][0]["model"] == "gpt-transcribe"
    assert out["attempts"][0]["status"] == "error"
    assert out["attempts"][0]["audio_seconds"] == 0.0
    assert out["attempts"][0]["error_code"] == "http_503"
    assert out["attempts"][1]["model"] == "whisper-1"
    assert out["attempts"][1]["status"] == "success"
    assert out["attempts"][1]["audio_seconds"] == 4.2


def test_http_400_does_not_fallback(monkeypatch):
    import httpx
    from openai import BadRequestError

    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    hits = {"n": 0}

    def _handler(request: httpx.Request) -> httpx.Response:
        hits["n"] += 1
        return httpx.Response(400, json={"error": {"message": "bad request"}})

    client = _make_mock_openai_client(_handler)
    monkeypatch.setattr(whisper, "_get_client", lambda: client)

    with pytest.raises(BadRequestError) as exc:
        asyncio.run(whisper.transcribe_from_bytes(b"fake-audio", filename="a.webm"))
    assert hits["n"] == 1
    assert len(exc.value.stt_attempts) == 1
    assert exc.value.stt_attempts[0]["error_code"] == "http_400"


def test_retired_fallback_model_is_never_called(monkeypatch):
    from datetime import datetime, timezone
    import httpx
    from openai import InternalServerError
    from services import model_retirement as mr

    class _AfterWhisperRetire(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2027, 2, 26, 1, 0, tzinfo=timezone.utc)

    monkeypatch.setattr(mr, "datetime", _AfterWhisperRetire)
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    hits = {"n": 0}

    def _handler(request: httpx.Request) -> httpx.Response:
        hits["n"] += 1
        assert b"whisper-1" not in request.content
        return httpx.Response(503, json={"error": {"message": "down"}})

    client = _make_mock_openai_client(_handler)
    monkeypatch.setattr(whisper, "_get_client", lambda: client)

    with pytest.raises(InternalServerError) as exc:
        asyncio.run(whisper.transcribe_from_bytes(b"fake-audio", filename="a.webm"))
    assert hits["n"] == 2
    assert [a["model"] for a in exc.value.stt_attempts] == ["gpt-transcribe", "gpt-transcribe"]


def test_empty_fallback_keeps_single_client_call_without_with_options(monkeypatch):
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    with_options_called = {"n": 0}

    async def _create(**_kw):
        return SimpleNamespace(text="ok", duration=2.0, language="en", segments=[])

    class _SpyClient:
        def __init__(self):
            self.audio = SimpleNamespace(transcriptions=SimpleNamespace(create=AsyncMock(side_effect=_create)))

        def with_options(self, **_kw):
            with_options_called["n"] += 1
            return self

    monkeypatch.setattr(whisper, "_get_client", lambda: _SpyClient())
    out = asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    assert out["transcript_model"] == "whisper-1"
    assert with_options_called["n"] == 0


def test_record_stt_usage_attempts_logs_failed_primary_zero_cost_no_double_bill():
    from services import ai_usage_logger

    logged: list[dict] = []

    def _fake_schedule(coro):
        asyncio.run(coro)

    orig_insert = ai_usage_logger._insert_async
    orig_sched = ai_usage_logger.schedule_usage_log

    async def _capture_insert(row):
        logged.append(row)

    ai_usage_logger._insert_async = _capture_insert
    ai_usage_logger.schedule_usage_log = _fake_schedule
    try:
        whisper.record_stt_usage_attempts(
            ai_usage_logger,
            attempts=[
                {"model": "gpt-transcribe", "status": "error", "error_code": "http_503", "latency_ms": 1200, "audio_seconds": 0.0},
                {"model": "whisper-1", "status": "success", "error_code": None, "latency_ms": 800, "audio_seconds": 10.0},
            ],
            user_id="u1",
            session_id="s1",
            operation="transcribe_response",
            resource_type="question",
            resource_id="q1",
        )
    finally:
        ai_usage_logger._insert_async = orig_insert
        ai_usage_logger.schedule_usage_log = orig_sched

    assert len(logged) == 2
    primary, fb = logged
    assert primary["model"] == "gpt-transcribe"
    assert primary["audio_seconds"] == 0.0
    assert primary["cost_usd_est"] == 0.0
    assert primary["status"] == "error"
    assert primary["error_code"] == "http_503"
    assert fb["model"] == "whisper-1"
    assert fb["audio_seconds"] == 10.0
    assert fb["cost_usd_est"] > 0.0


def test_admin_regrade_returns_vietnamese_502_on_unknown_and_stt_failure(monkeypatch):
    from datetime import date
    from fastapi import HTTPException
    from routers.admin import sessions as admin_sessions
    from services.model_retirement import ModelRetiredError, RetirementStatus

    fake_db = SimpleNamespace(
        storage=SimpleNamespace(from_=lambda _b: SimpleNamespace(download=lambda _p: b"audio")),
    )
    monkeypatch.setattr(admin_sessions, "supabase_admin", fake_db)
    monkeypatch.setattr(admin_sessions, "recording_path", lambda _r: "u1/s1/q1.webm")
    monkeypatch.setattr(admin_sessions, "_load_regrade_prior_row_sync", lambda _rid: {})

    retired_err = ModelRetiredError(
        RetirementStatus(
            model="whisper-1", state="retired", retires_on=date(2027, 2, 26),
            days_left=0, replacement="gpt-transcribe", reason="retired",
        )
    )
    both_failed = RuntimeError("both failed")
    both_failed.stt_attempts = [
        {"model": "gpt-transcribe", "status": "error", "error_code": "http_503", "latency_ms": 100, "audio_seconds": 0.0},
        {"model": "whisper-1", "status": "error", "error_code": "http_503", "latency_ms": 100, "audio_seconds": 0.0},
    ]
    logged_calls = []
    monkeypatch.setattr(whisper, "record_stt_usage_attempts", lambda *_a, **kw: logged_calls.append(kw["attempts"]))

    resp = {"id": "resp-1", "session_id": "sess-1", "question_id": "q-1", "transcript": "", "audio_storage_path": "u1/s1/q1.webm"}
    session = {"part": 2, "mode": "practice", "user_id": "u1"}

    for err in (retired_err, whisper.UnknownSTTModelError("bad model"), both_failed):
        monkeypatch.setattr(admin_sessions, "transcribe_from_bytes", AsyncMock(side_effect=err))
        with pytest.raises(HTTPException) as exc:
            asyncio.run(admin_sessions._run_regrade_response(resp, session, "Describe a book", "admin@example.com"))
        assert exc.value.status_code == 502
        assert "nhận dạng giọng nói" in exc.value.detail
    assert len(logged_calls) == 1
    assert len(logged_calls[0]) == 2


def test_whisper_1_failure_without_fallback_keeps_sdk_retries_and_leaves_no_attempts(monkeypatch):
    import httpx
    from openai import InternalServerError

    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    hits = {"n": 0}

    def _handler(request: httpx.Request) -> httpx.Response:
        hits["n"] += 1
        return httpx.Response(503, json={"error": {"message": "down"}}, headers={"retry-after-ms": "1"})

    client = _make_mock_openai_client(_handler)
    client = client.with_options(max_retries=0)
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    with pytest.raises(InternalServerError) as exc:
        asyncio.run(whisper.transcribe_from_bytes(b"fake-audio", filename="a.webm"))
    assert hits["n"] == 2
    assert not hasattr(exc.value, "stt_attempts")


def test_exhausted_budget_records_only_the_call_that_was_made(monkeypatch):
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr(whisper, "STT_TOTAL_TIMEOUT_SECONDS", 0.05)
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    called: list[str] = []

    async def _hang(**kwargs):
        called.append(kwargs["model"])
        await asyncio.sleep(5)

    client = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=_hang)))
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    with pytest.raises(TimeoutError) as exc:
        asyncio.run(whisper.transcribe_from_bytes(b"fake-audio", filename="a.webm"))
    assert called == ["gpt-transcribe"]
    assert [a["model"] for a in exc.value.stt_attempts] == ["gpt-transcribe"]


def test_admin_regrade_keeps_the_kill_switch_answer(monkeypatch):
    from routers.admin import sessions as admin_sessions
    from services.rate_limit import PaidAIQuotaRefused

    monkeypatch.setenv("AI_KILL_SWITCH", "1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    monkeypatch.setattr(admin_sessions, "supabase_admin", SimpleNamespace(
        storage=SimpleNamespace(from_=lambda _b: SimpleNamespace(download=lambda _p: b"audio"))))
    monkeypatch.setattr(admin_sessions, "recording_path", lambda _r: "u1/s1/q1.webm")
    monkeypatch.setattr(admin_sessions, "_load_regrade_prior_row_sync", lambda _rid: {})
    with pytest.raises(PaidAIQuotaRefused) as exc:
        asyncio.run(admin_sessions._run_regrade_response(
            {"id": "resp-1", "session_id": "sess-1", "question_id": "q-1", "transcript": ""},
            {"part": 2, "mode": "practice", "user_id": "u1"}, "Describe a book", "admin@example.com"))
    assert exc.value.status_code == 503


def test_word_timestamp_flag_warns_once_for_models_without_it(monkeypatch, caplog):
    monkeypatch.setattr(whisper, "_word_timestamps_warned", False)
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "SPEAKING_WORD_TIMESTAMPS_ENABLED", True)
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    monkeypatch.setattr(whisper, "_probe_duration_seconds", lambda **_k: 3.0)
    client = SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(
        create=AsyncMock(return_value=SimpleNamespace(text="hi")))))
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    caplog.set_level(logging.WARNING)
    for _ in range(2):
        asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    assert caplog.text.count("[stt] word_timestamps_ignored") == 1
