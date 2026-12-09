"""B9 (#43) — POST /tts endpoint had no test. Pin auth, the 503-when-unconfigured
guard, voice validation/default, the audio/mpeg success shape, and the 502 on a
provider failure. The OpenAI call (synthesize_mp3) is mocked — no network."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest
from fastapi import HTTPException

from routers import tts as tts_module


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


Q_ID = "55555555-5555-4555-8555-555555555555"


def _body(text="Hello world", voice="nova", question_id=Q_ID):
    return tts_module.TTSRequest(question_id=question_id, text=text, voice=voice)


def _patch(monkeypatch, *, key="sk-test", synth=b"MP3", raises=None):
    async def _user(_a):
        return {"id": "u1"}

    async def _synth(text, voice):
        if raises:
            raise raises
        _synth.calls.append((text, voice))
        return synth
    _synth.calls = []

    monkeypatch.setattr(tts_module, "get_supabase_user", _user)
    # F05 guards are pinned in test_tts_entitlement.py; entitle u1 here.
    monkeypatch.setattr(tts_module, "require_speaking_entitlement", lambda _u, _s: None)
    monkeypatch.setattr(tts_module, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_module, "_resolve_db_question_text", lambda _u, _q, _s: "Hello world")
    monkeypatch.setattr(tts_module.settings, "OPENAI_API_KEY", key)
    monkeypatch.setattr(tts_module, "synthesize_mp3", _synth)
    logged = {}
    async def _log(**kwargs):
        logged.update(kwargs)
    monkeypatch.setattr(tts_module.ai_usage_logger, "log_tts_async", _log)
    return _synth, logged


def test_503_when_openai_key_missing(monkeypatch):
    _patch(monkeypatch, key="")
    with pytest.raises(HTTPException) as ei:
        _run(tts_module.text_to_speech(_body(), authorization="Bearer x"))
    assert ei.value.status_code == 503


def test_success_returns_audio_mpeg_no_store(monkeypatch):
    _synth, logged = _patch(monkeypatch, synth=b"AUDIOBYTES")
    monkeypatch.setattr(tts_module, "_resolve_db_question_text", lambda _u, _q, _s: "Read this aloud")
    resp = _run(tts_module.text_to_speech(_body("Read this aloud"), authorization="Bearer x"))
    assert resp.media_type == "audio/mpeg"
    assert resp.body == b"AUDIOBYTES"
    assert resp.headers["Cache-Control"] == "no-store"
    assert logged["user_id"] == "u1"
    assert logged["text_chars"] == len("Read this aloud")


def test_invalid_voice_falls_back_to_active_realtime_voice(monkeypatch):
    _synth, _ = _patch(monkeypatch)
    _run(tts_module.text_to_speech(_body(voice="not-a-voice"), authorization="Bearer x"))
    assert _synth.calls[0][1] == "marin"


def test_legacy_openai_tts1_invalid_voice_falls_back_to_nova(monkeypatch):
    monkeypatch.setattr(tts_module.settings, "QUESTION_TTS_ENGINE", "openai_tts1")
    _synth, _ = _patch(monkeypatch)
    _run(tts_module.text_to_speech(_body(voice="not-a-voice"), authorization="Bearer x"))
    assert _synth.calls[0][1] == "nova"


def test_503_when_tts_engine_off(monkeypatch):
    monkeypatch.setattr(tts_module.settings, "QUESTION_TTS_ENGINE", "off")
    _synth, _ = _patch(monkeypatch)
    with pytest.raises(HTTPException) as ei:
        _run(tts_module.text_to_speech(_body(), authorization="Bearer x"))
    assert ei.value.status_code == 503
    assert ei.value.detail["error_code"] == "tts_disabled"
    assert _synth.calls == []


def test_502_on_provider_failure(monkeypatch):
    _patch(monkeypatch, raises=RuntimeError("openai down"))
    with pytest.raises(HTTPException) as ei:
        _run(tts_module.text_to_speech(_body(), authorization="Bearer x"))
    assert ei.value.status_code == 502
