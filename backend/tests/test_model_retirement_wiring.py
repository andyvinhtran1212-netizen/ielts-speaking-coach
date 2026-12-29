"""AUDIODEPR-0051 FR-015 — wire model_retirement.guard_model into STT and TTS paths.

Verifies (with a monkeypatched UTC clock, zero network/AI calls):
- whisper.transcribe_audio + transcribe_from_bytes warn inside 30d window and
  block + log ``[stt] config_invalid`` on/after retirement without calling OpenAI.
- tts_audio.synthesize_mp3 + _synth_openai_sync warn before 2027-01-06 and block
  on/after 2027-01-06 00:00 UTC without calling OpenAI.
- POST /tts translates ModelRetiredError into HTTP 503 (for browser speechSynthesis
  fallback) rather than 502, while preserving 502 on generic provider failures.
- grading.grade_response_endpoint catches retired STT -> 502 + _mark_session_error
  + credit release (credit_release_reason="stt_failed").
- admin/sessions._run_regrade_response catches retired STT -> clean HTTP 502
  instead of leaking raw 500.
"""
from __future__ import annotations

import asyncio
import logging
import sys
from datetime import datetime, timezone
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import HTTPException, UploadFile

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import grading as grading_router  # noqa: E402
from routers import tts as tts_router  # noqa: E402
from routers.admin import sessions as admin_sessions  # noqa: E402
from services import model_retirement as mr  # noqa: E402
from services import tts_audio, whisper  # noqa: E402


@pytest.fixture(autouse=True)
def _reset_warned():
    mr._warned.clear()
    yield
    mr._warned.clear()


def _freeze_utc(monkeypatch, year: int, month: int, day: int, hour: int = 0) -> None:
    target = datetime(year, month, day, hour, 0, tzinfo=timezone.utc)

    class _FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            if tz is None:
                return target.replace(tzinfo=None)
            return target.astimezone(tz)

    monkeypatch.setattr(mr, "datetime", _FrozenDatetime)


def _fake_whisper_client(*, raises_if_called: bool = False):
    resp = SimpleNamespace(
        text="Clean synthetic transcript.",
        duration=4.2,
        language="en",
        segments=[{"start": 0.0, "end": 4.2, "text": "Clean synthetic transcript.", "avg_logprob": -0.2}],
        words=[],
    )
    if raises_if_called:
        create = AsyncMock(side_effect=AssertionError("OpenAI STT client must not be called when retired"))
    else:
        create = AsyncMock(return_value=resp)
    return SimpleNamespace(audio=SimpleNamespace(transcriptions=SimpleNamespace(create=create)))


# ── whisper.py STT wiring ────────────────────────────────────────────────────

def test_whisper_transcribe_from_bytes_warns_before_retirement_and_calls_client(monkeypatch, caplog):
    _freeze_utc(monkeypatch, 2027, 2, 25, 23)
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    client = _fake_whisper_client()
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    caplog.set_level(logging.WARNING)

    out = asyncio.run(whisper.transcribe_from_bytes(b"fake-audio-bytes", filename="a.webm"))
    assert out["transcript"] == "Clean synthetic transcript."
    assert client.audio.transcriptions.create.await_count == 1
    assert "[model_retirement]" in caplog.text


def test_whisper_transcribe_from_bytes_blocks_retired_model_and_logs_config_invalid(monkeypatch, caplog):
    _freeze_utc(monkeypatch, 2027, 2, 26, 0)
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    client = _fake_whisper_client(raises_if_called=True)
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    caplog.set_level(logging.ERROR)

    with pytest.raises(mr.ModelRetiredError):
        asyncio.run(whisper.transcribe_from_bytes(b"fake-audio-bytes", filename="a.webm"))
    client.audio.transcriptions.create.assert_not_called()
    assert "[stt] config_invalid model=whisper-1" in caplog.text


def test_whisper_transcribe_audio_blocks_retired_snapshot_without_calling_openai(monkeypatch, tmp_path, caplog):
    audio_file = tmp_path / "sample.mp3"
    audio_file.write_bytes(b"fake-mp3")
    _freeze_utc(monkeypatch, 2027, 1, 20, 0)
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "gpt-4o-mini-transcribe-2025-03-20")
    client = _fake_whisper_client(raises_if_called=True)
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    caplog.set_level(logging.ERROR)

    with pytest.raises(mr.ModelRetiredError):
        asyncio.run(whisper.transcribe_audio(str(audio_file)))
    client.audio.transcriptions.create.assert_not_called()
    assert "[stt] config_invalid model=gpt-4o-mini-transcribe-2025-03-20" in caplog.text


# ── tts_audio.py async + sync wiring ─────────────────────────────────────────

def test_tts_audio_synthesize_mp3_warns_day_before_and_blocks_on_retirement(monkeypatch, caplog):
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "openai_tts1")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    create = AsyncMock(return_value=SimpleNamespace(content=b"MP3DATA"))
    fake_openai = SimpleNamespace(AsyncOpenAI=lambda **_kw: SimpleNamespace(
        audio=SimpleNamespace(speech=SimpleNamespace(create=create))
    ))
    monkeypatch.setitem(sys.modules, "openai", fake_openai)
    caplog.set_level(logging.WARNING)

    _freeze_utc(monkeypatch, 2027, 1, 5, 23)
    assert asyncio.run(tts_audio.synthesize_mp3("Hello", "nova")) == b"MP3DATA"
    assert create.await_count == 1
    assert "[model_retirement]" in caplog.text

    _freeze_utc(monkeypatch, 2027, 1, 6, 0)
    with pytest.raises(mr.ModelRetiredError):
        asyncio.run(tts_audio.synthesize_mp3("Hello", "nova"))
    assert create.await_count == 1  # never called again once retired


def test_tts_audio_sync_blocks_on_retirement_without_calling_openai(monkeypatch):
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    create = MagicMock(side_effect=AssertionError("OpenAI sync speech.create must not run after retirement"))
    fake_openai = SimpleNamespace(OpenAI=lambda **_kw: SimpleNamespace(
        audio=SimpleNamespace(speech=SimpleNamespace(create=create))
    ))
    monkeypatch.setitem(sys.modules, "openai", fake_openai)

    _freeze_utc(monkeypatch, 2027, 1, 6, 0)
    with pytest.raises(mr.ModelRetiredError):
        tts_audio._synth_openai_sync("Word", "nova")
    create.assert_not_called()


# ── POST /tts router (503 vs 502) ────────────────────────────────────────────

def test_tts_route_returns_503_when_model_retired(monkeypatch):
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "openai_tts1")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "openai_tts1")

    async def _user(_a):
        return {"id": "u1"}

    monkeypatch.setattr(tts_router, "get_supabase_user", _user)
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda _u, _s: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda _u, _q, _s: "Read aloud")
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)

    create = AsyncMock(side_effect=AssertionError("OpenAI TTS must not be called"))
    monkeypatch.setitem(
        sys.modules,
        "openai",
        SimpleNamespace(AsyncOpenAI=lambda **_kw: SimpleNamespace(
            audio=SimpleNamespace(speech=SimpleNamespace(create=create))
        )),
    )
    _freeze_utc(monkeypatch, 2027, 1, 6, 0)

    with pytest.raises(HTTPException) as ei:
        asyncio.run(tts_router.text_to_speech(
            tts_router.TTSRequest(
                question_id="55555555-5555-4555-8555-555555555555",
                text="Read aloud",
                voice="nova",
            ),
            authorization="Bearer x",
        ))
    assert ei.value.status_code == 503
    create.assert_not_called()


# ── routers/grading.py retired STT -> 502 + session error + credit release ──

def test_grading_releases_credit_and_returns_502_when_stt_model_retired(monkeypatch):
    session_id = "00000000-0000-0000-0000-000000000101"
    question_id = "00000000-0000-0000-0000-000000000102"
    user_id = "00000000-0000-0000-0000-000000000103"

    _freeze_utc(monkeypatch, 2027, 2, 26, 0)
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    client = _fake_whisper_client(raises_if_called=True)
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    monkeypatch.setattr(grading_router, "transcribe_from_bytes", whisper.transcribe_from_bytes)

    class _Builder:
        def __init__(self, rows):
            self._rows = rows

        def select(self, *_a, **_k):
            return self

        def eq(self, *_a, **_k):
            return self

        def limit(self, *_a, **_k):
            return self

        def execute(self):
            return SimpleNamespace(data=self._rows, count=len(self._rows))

    session = {
        "id": session_id,
        "user_id": user_id,
        "part": 1,
        "mode": "practice",
        "status": "in_progress",
        "resume_expires_at": "2099-01-01T00:00:00Z",
    }
    question = {"id": question_id, "session_id": session_id, "question_text": "Describe your city."}
    db = MagicMock()
    db.table.side_effect = lambda name: _Builder([session] if name == "sessions" else [question] if name == "questions" else [])
    monkeypatch.setattr(grading_router, "supabase_admin", db)
    monkeypatch.setattr(grading_router, "get_supabase_user", AsyncMock(return_value={"id": user_id}))

    async def _aexec(fn):
        return fn(db).execute()

    monkeypatch.setattr(grading_router, "aexecute", _aexec)
    monkeypatch.setattr(grading_router, "refuse_if_class_session_archived", AsyncMock(return_value=None))
    monkeypatch.setattr(grading_router, "require_speaking_entitlement", lambda *_a, **_k: None)
    monkeypatch.setattr(
        grading_router.credits,
        "acharge_plan",
        AsyncMock(return_value=SimpleNamespace(metered=True, mode="practice")),
    )
    monkeypatch.setattr(grading_router, "load_response", lambda *_a, **_k: None)
    monkeypatch.setattr(grading_router, "submission_revision", lambda *_a: "rev-0")
    monkeypatch.setattr(grading_router, "note_owned_speaking_audio", AsyncMock(return_value=None))
    monkeypatch.setattr(grading_router, "enforce_grading_rate_limit", lambda *_a: None)
    monkeypatch.setattr(grading_router, "record_grading_attempt", lambda *_a: None)
    monkeypatch.setattr(grading_router, "_reserve_speaking_credit", AsyncMock(return_value="hold-1"))
    released = []
    monkeypatch.setattr(
        grading_router,
        "_settle_speaking_attempt",
        AsyncMock(side_effect=lambda hold, outcome, reason: released.append((hold, outcome, reason))),
    )
    errors = []
    monkeypatch.setattr(grading_router, "_mark_session_error", lambda sid, step, provider, msg: errors.append((sid, step, provider, msg)))
    grade_mock = AsyncMock(side_effect=AssertionError("grader must not run when STT retired"))
    monkeypatch.setattr(grading_router.claude_grader, "grade_response", grade_mock)

    with pytest.raises(HTTPException) as ei:
        asyncio.run(grading_router.grade_response_endpoint(
            session_id, question_id, UploadFile(BytesIO(b"fake audio bytes"), filename="a.wav"),
        ))
    assert ei.value.status_code == 502
    client.audio.transcriptions.create.assert_not_called()
    grade_mock.assert_not_called()
    assert errors and errors[0][0] == session_id and errors[0][1] == "stt_failed" and errors[0][2] == "whisper"
    assert released == [("hold-1", "failed", "stt_failed")]


# ── routers/admin/sessions.py retired STT -> clean 502 (not 500 leak) ───────

def test_admin_regrade_returns_502_when_stt_model_retired(monkeypatch):
    _freeze_utc(monkeypatch, 2027, 2, 26, 0)
    monkeypatch.setattr(whisper.settings, "WHISPER_STT_MODEL", "whisper-1")
    monkeypatch.setattr("services.provider_fixtures.fixture_mode_enabled", lambda: False)
    client = _fake_whisper_client(raises_if_called=True)
    monkeypatch.setattr(whisper, "_get_client", lambda: client)
    monkeypatch.setattr(admin_sessions, "transcribe_from_bytes", whisper.transcribe_from_bytes)
    monkeypatch.setattr(admin_sessions, "recording_path", lambda _r: "u1/s1/r1.webm")

    prior_query = SimpleNamespace(
        select=lambda *_a, **_kw: prior_query,
        eq=lambda *_a, **_kw: prior_query,
        limit=lambda *_a, **_kw: prior_query,
        execute=lambda: SimpleNamespace(data=[{
            "feedback": None,
            "recorded_at": None,
            "persisted_at": None,
            "pronunciation_score": None,
            "pronunciation_fluency": None,
        }]),
    )
    storage_bucket = SimpleNamespace(download=MagicMock(return_value=b"fake audio"))
    monkeypatch.setattr(
        admin_sessions,
        "supabase_admin",
        SimpleNamespace(
            storage=SimpleNamespace(from_=lambda _b: storage_bucket),
            table=lambda _name: prior_query,
        ),
    )
    grader_mock = AsyncMock(side_effect=AssertionError("Claude grader must not run"))
    monkeypatch.setattr(admin_sessions, "_claude_grade", grader_mock)

    resp = {"id": "resp-1", "session_id": "sess-1", "question_id": "q-1", "transcript": ""}
    session = {"id": "sess-1", "part": 1, "mode": "practice", "user_id": "u-1"}

    with pytest.raises(HTTPException) as ei:
        asyncio.run(admin_sessions._run_regrade_response(resp, session, "Do you like reading?", "admin@x"))
    assert ei.value.status_code == 502
    client.audio.transcriptions.create.assert_not_called()
    grader_mock.assert_not_called()
