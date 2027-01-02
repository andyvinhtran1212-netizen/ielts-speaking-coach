"""Mục 1010 · D-1294 (STT-PRIMARY-TIMEOUT-1) fake-clock tests (0 real AI calls)."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from types import SimpleNamespace

import httpx
import pytest
from openai import InternalServerError

from services import ai_usage_logger, model_retirement as mr, whisper


class _FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def monotonic(self) -> float:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += seconds


class _BudgetSpyClient:
    """Records exact timeout & max_retries passed to with_options and kwargs sent."""

    def __init__(self, handler):
        self._handler = handler
        self.options_calls: list[dict] = []
        self.create_calls: list[dict] = []
        self.wait_for_timeouts: list[float] = []
        self.audio = SimpleNamespace(transcriptions=SimpleNamespace(create=self._create))

    def with_options(self, **kwargs):
        self.options_calls.append(dict(kwargs))
        return self

    async def _create(self, **kwargs):
        self.create_calls.append(dict(kwargs))
        return await self._handler(kwargs)


def _patch_wait_for(monkeypatch, clock: _FakeClock, spy: _BudgetSpyClient):
    async def _fake_wait_for(coro, timeout):
        spy.wait_for_timeouts.append(timeout)
        return await coro

    monkeypatch.setattr(whisper.asyncio, "wait_for", _fake_wait_for)
    monkeypatch.setattr(whisper.time, "monotonic", clock.monotonic)


def _ok_resp(text: str = "ok", duration: float = 5.0):
    return SimpleNamespace(text=text, duration=duration, language="en", segments=[])


def _503_err() -> InternalServerError:
    req = httpx.Request("POST", "https://api.openai.com/v1/audio/transcriptions")
    resp = httpx.Response(503, request=req, json={"error": {"message": "down"}})
    return InternalServerError("down", response=resp, body=None)


def test_primary_hang_times_out_at_60s_and_fallback_gets_remaining_60s_with_zero_cost_primary(monkeypatch):
    clock = _FakeClock()
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _handler(kwargs):
        if kwargs["model"] == "gpt-transcribe":
            clock.advance(40.0)
            raise TimeoutError("primary hit 40s budget")
        clock.advance(4.0)
        return _ok_resp("fallback ok", duration=10.0)

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    out = asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    assert [c["model"] for c in spy.create_calls] == ["gpt-transcribe", "whisper-1"]
    assert spy.wait_for_timeouts == [40.0, 35.0]
    assert spy.options_calls == []
    assert out["transcript_model"] == "whisper-1"

    logged: list[dict] = []
    orig_insert = ai_usage_logger._insert_async
    orig_sched = ai_usage_logger.schedule_usage_log

    async def _cap(row):
        logged.append(row)

    ai_usage_logger._insert_async = _cap
    ai_usage_logger.schedule_usage_log = lambda coro: asyncio.run(coro)
    try:
        whisper.record_stt_usage_attempts(
            ai_usage_logger,
            attempts=out["attempts"],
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
    assert logged[0]["model"] == "gpt-transcribe"
    assert logged[0]["status"] == "error"
    assert logged[0]["error_code"] == "timeout"
    assert logged[0]["audio_seconds"] == 0.0
    assert logged[0]["cost_usd_est"] == 0.0
    assert logged[1]["model"] == "whisper-1"
    assert logged[1].get("status", "success") == "success"
    assert logged[1]["audio_seconds"] == 10.0
    assert logged[1]["cost_usd_est"] > 0.0


def test_primary_returning_at_59s_does_not_call_fallback(monkeypatch):
    clock = _FakeClock()
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _handler(_kwargs):
        clock.advance(59.0)
        return _ok_resp("fast enough", duration=6.0)

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    out = asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    assert [c["model"] for c in spy.create_calls] == ["gpt-transcribe"]
    assert spy.wait_for_timeouts == [40.0]
    assert out["transcript"] == "fast enough"


def test_empty_fallback_uses_973_budget_without_with_options(monkeypatch):
    clock = _FakeClock()
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _handler(_kwargs):
        clock.advance(30.0)
        return _ok_resp("whisper ok", duration=6.0)

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    out = asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    assert out["transcript_model"] == "whisper-1"
    assert spy.options_calls == []
    assert spy.wait_for_timeouts == [40.0]
    assert set(spy.create_calls[0].keys()) == {"model", "file", "response_format", "language", "prompt", "timeout"}
    assert whisper.STT_TOTAL_TIMEOUT_SECONDS == 75.0
    assert whisper.STT_ATTEMPT_TIMEOUT_SECONDS == 40.0


def test_unknown_fallback_keeps_120s_and_logs_config_error_once(monkeypatch, caplog):
    clock = _FakeClock()
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "not-a-real-stt")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _handler(_kwargs):
        clock.advance(1.0)
        return _ok_resp("primary ok", duration=5.0)

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    caplog.set_level(logging.ERROR)
    for _ in range(2):
        out = asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
        assert out["transcript_model"] == "gpt-transcribe"
    assert spy.wait_for_timeouts == [40.0, 40.0]
    assert caplog.text.count("[stt] fallback_config_invalid") == 1


def test_retired_fallback_keeps_120s_and_logs_config_error_once(monkeypatch, caplog):
    class _AfterRetire(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2027, 2, 26, 1, 0, tzinfo=timezone.utc)

    clock = _FakeClock()
    monkeypatch.setattr(mr, "datetime", _AfterRetire)
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _handler(kwargs):
        assert kwargs["model"] == "gpt-transcribe"
        raise _503_err()

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    caplog.set_level(logging.ERROR)
    for _ in range(2):
        with pytest.raises(InternalServerError):
            asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    assert spy.wait_for_timeouts == [40.0, 40.0, 40.0, 40.0]
    assert [c["model"] for c in spy.create_calls] == ["gpt-transcribe"] * 4
    assert caplog.text.count("[stt] fallback_config_invalid") == 1


def test_same_as_primary_fallback_keeps_120s_and_logs_once(monkeypatch, caplog):
    clock = _FakeClock()
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "gpt-transcribe")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _handler(_kwargs):
        raise _503_err()

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    caplog.set_level(logging.ERROR)
    with pytest.raises(InternalServerError):
        asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    assert spy.wait_for_timeouts == [40.0, 40.0]
    assert [c["model"] for c in spy.create_calls] == ["gpt-transcribe", "gpt-transcribe"]
    assert caplog.text.count("[stt] fallback_config_invalid") == 1


def test_primary_5xx_at_second_5_gives_fallback_remaining_115s(monkeypatch):
    clock = _FakeClock()
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _handler(kwargs):
        if kwargs["model"] == "gpt-transcribe":
            clock.advance(5.0)
            raise _503_err()
        clock.advance(20.0)
        return _ok_resp("recovered", duration=8.0)

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    out = asyncio.run(whisper.transcribe_from_bytes(b"fake", filename="a.webm"))
    assert out["transcript"] == "recovered"
    assert spy.wait_for_timeouts == [40.0, 40.0]
    assert spy.options_calls == []


def test_429_with_fallback_always_retries_primary_model(monkeypatch):
    from openai import RateLimitError

    clock = _FakeClock()
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    req = httpx.Request("POST", "https://api.openai.com/v1/audio/transcriptions")
    err_429 = RateLimitError("rate limited", response=httpx.Response(429, request=req), body=None)
    calls = {"n": 0}

    async def _handler(kwargs):
        calls["n"] += 1
        assert kwargs["model"] == "gpt-transcribe"
        if calls["n"] == 1:
            clock.advance(2.0)
            raise err_429
        return _ok_resp("retry ok", duration=6.0)

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    out = asyncio.run(whisper.transcribe_from_bytes(b"fake-bytes", filename="a.webm"))
    assert [c["model"] for c in spy.create_calls] == ["gpt-transcribe", "gpt-transcribe"]
    assert len(out["attempts"]) == 2
    assert out["attempts"][0]["status"] == "error"
    assert out["attempts"][0]["error_code"] == "http_429"
    assert out["attempts"][1]["status"] == "success"


def test_50s_remaining_request_budget_gives_40s_then_10s(monkeypatch):
    clock = _FakeClock()
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    async def _handler(kwargs):
        if kwargs["model"] == "gpt-transcribe":
            clock.advance(40.0)
            raise TimeoutError("timed out")
        return _ok_resp("fallback ok", duration=5.0)

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    with whisper.stt_budget(total_timeout_seconds=50.0):
        out = asyncio.run(whisper.transcribe_from_bytes(b"fake-bytes", filename="a.webm"))
    assert out["transcript_model"] == "whisper-1"
    assert spy.wait_for_timeouts == [40.0, 10.0]


def test_both_attempts_send_full_audio_bytes(monkeypatch):
    clock = _FakeClock()
    monkeypatch.setattr(whisper, "_invalid_fallback_logged", set())
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-transcribe")
    monkeypatch.setattr(whisper.settings, "STT_FALLBACK_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)

    payload = b"0123456789abcdef" * 100
    seen_payloads: list[bytes] = []

    async def _handler(kwargs):
        _name, buf = kwargs["file"]
        seen_payloads.append(buf.read())
        if len(seen_payloads) == 1:
            raise _503_err()
        return _ok_resp("ok", duration=4.0)

    spy = _BudgetSpyClient(_handler)
    _patch_wait_for(monkeypatch, clock, spy)
    monkeypatch.setattr(whisper, "_get_client", lambda: spy)

    asyncio.run(whisper.transcribe_from_bytes(payload, filename="a.webm"))
    assert seen_payloads == [payload, payload]
