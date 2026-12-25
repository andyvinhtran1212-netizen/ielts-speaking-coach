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
    assert set(seen_calls[0].keys()) == {"model", "file", "response_format", "language", "prompt"}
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
        "model", "file", "response_format", "language", "prompt", "timestamp_granularities",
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
