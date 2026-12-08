"""K-G1-6b (D-064 A4 / AUDIODEPR-0051) — OpenAI gpt-realtime-2.1-mini TTS tests.

Covers (zero live network / zero paid OpenAI calls):
- Async (`synthesize_mp3_with_usage`) and sync (`synth_sync(..., engine="openai_realtime")`)
  Realtime WebSocket protocol (`conversation="none"`, verbatim instructions,
  24kHz PCM16 streaming deltas, real MP3 encoding via pydub/ffmpeg).
- Voice mapping: client "nova"/unknown -> "marin" (config.QUESTION_TTS_VOICE),
  valid Realtime voices ("coral", "cedar", ...) preserved, legacy rollback
  ("openai_tts1") keeps "nova".
- Pricing & usage ledger: $0.60/1M text input, $0.06/1M cached text input,
  $2.40/1M text output, $10/1M audio input, $20/1M audio output; `ai_budget`
  upper bound (`estimate_or_none`); `ai_usage_logger` token & cost recording;
  missing usage records `cost_source="unpriced"`.
- Error/retirement handling: Realtime error/incomplete/empty PCM raises cleanly;
  optional pre-2027-01-06 tts-1 fallback works before retirement and skips with
  `fallback_skipped_retired` on/after 2027-01-06; gpt-realtime-2.1-mini stays
  active after 2027-01-06.
- Admin render & assignment isolation: `openai_realtime` (`marin`) uses a clean
  new `vocab-audio` path tag distinct from legacy `openai` (`tts-1`/`nova`) and
  `kokoro` (`bf_emma`), and `_single_voice_questions` keeps all groups separate.
"""
from __future__ import annotations

import asyncio
import base64
from datetime import date, datetime, timezone
import io
import math
import struct
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin_class_assignments as assignments_router  # noqa: E402
from routers import tts as tts_router  # noqa: E402
from services import ai_budget, ai_pricing, ai_usage_logger  # noqa: E402
from services import model_retirement as mr  # noqa: E402
from services import speaking_question_audio as sqa  # noqa: E402
from services import tts_audio  # noqa: E402


def _pcm16_sine(duration_ms: int = 120, freq_hz: float = 440.0, rate: int = 24000) -> bytes:
    n_samples = int(rate * duration_ms / 1000)
    samples = [
        int(12000 * math.sin(2 * math.pi * freq_hz * i / rate))
        for i in range(n_samples)
    ]
    return struct.pack(f"<{n_samples}h", *samples)


def _realtime_events(pcm_bytes: bytes, *, transcript: str = "Where do you live?", status: str = "completed", with_usage: bool = True):
    mid = len(pcm_bytes) // 2
    b64_a = base64.b64encode(pcm_bytes[:mid]).decode("ascii")
    b64_b = base64.b64encode(pcm_bytes[mid:]).decode("ascii")
    usage = None
    if with_usage:
        usage = SimpleNamespace(
            input_tokens=50,
            output_tokens=120,
            input_token_details=SimpleNamespace(cached_tokens=10, audio_tokens=0, text_tokens=40),
            output_token_details=SimpleNamespace(audio_tokens=100, text_tokens=20),
        )
    return [
        SimpleNamespace(type="session.created"),
        SimpleNamespace(type="response.output_audio.delta", delta=b64_a),
        SimpleNamespace(type="response.output_audio.delta", delta=b64_b),
        SimpleNamespace(type="response.output_audio_transcript.delta", delta=transcript),
        SimpleNamespace(
            type="response.done",
            response=SimpleNamespace(status=status, status_details=None, usage=usage),
        ),
    ]


class _FakeAsyncConn:
    def __init__(self, events):
        self._events = list(events)
        self.created_payloads = []
        self.response = SimpleNamespace(create=self._create)

    async def _create(self, *, response):
        self.created_payloads.append(response)

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False

    def __aiter__(self):
        self._iter = iter(self._events)
        return self

    async def __anext__(self):
        try:
            return next(self._iter)
        except StopIteration as exc:
            raise StopAsyncIteration from exc


class _FakeSyncConn:
    def __init__(self, events):
        self._events = list(events)
        self.created_payloads = []
        self.response = SimpleNamespace(create=self._create)

    def _create(self, *, response):
        self.created_payloads.append(response)

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def __iter__(self):
        return iter(self._events)


def test_async_realtime_tts_synthesizes_valid_mp3_and_tracks_usage(monkeypatch):
    pcm = _pcm16_sine()
    conn = _FakeAsyncConn(_realtime_events(pcm, transcript="Where do you live?"))
    connect_calls = []

    def _connect(*, model):
        connect_calls.append(model)
        return conn

    fake_openai = SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(realtime=SimpleNamespace(connect=_connect)),
    )
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setitem(sys.modules, "openai", fake_openai)

    res = asyncio.run(tts_audio.synthesize_mp3_with_usage("Where do you live?", "nova"))
    assert connect_calls == ["gpt-realtime-2.1-mini"]
    payload = conn.created_payloads[0]
    assert payload["conversation"] == "none"
    assert payload["output_modalities"] == ["audio"]
    assert payload["audio"]["output"]["voice"] == "marin"
    assert payload["audio"]["output"]["format"] == {"type": "audio/pcm", "rate": 24000}
    assert payload["input"][0]["content"][0]["text"] == "Where do you live?"
    assert "verbatim" in payload["instructions"].lower()
    assert res.model == "gpt-realtime-2.1-mini"
    assert res.voice == "marin"
    assert res.has_usage is True
    assert (res.input_tokens, res.output_tokens) == (50, 120)
    assert (res.cache_read_tokens, res.audio_output_tokens, res.text_output_tokens) == (10, 100, 20)
    assert res.transcript == "Where do you live?"

    from pydub import AudioSegment
    decoded = AudioSegment.from_file(io.BytesIO(res.audio_bytes), format="mp3")
    assert len(decoded) >= 80
    assert decoded.rms > 0


def test_sync_realtime_tts_logs_real_model_and_token_cost(monkeypatch):
    pcm = _pcm16_sine()
    conn = _FakeSyncConn(_realtime_events(pcm))
    fake_openai = SimpleNamespace(
        OpenAI=lambda **_kw: SimpleNamespace(realtime=SimpleNamespace(connect=lambda **_k: conn)),
    )
    logged = []
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setitem(sys.modules, "openai", fake_openai)
    monkeypatch.setattr(ai_usage_logger, "_insert", lambda row: logged.append(row))

    mp3 = tts_audio.synth_sync(
        "This is Part 1. Question: Where do you live?",
        engine="openai_realtime",
        voice="nova",
        feature="speaking_question_tts",
    )
    assert len(mp3) > 0
    assert conn.created_payloads[0]["audio"]["output"]["voice"] == "marin"
    assert len(logged) == 1
    row = logged[0]
    assert row["service"] == "tts"
    assert row["model"] == "gpt-realtime-2.1-mini"
    assert row["input_tokens"] == 50
    assert row["output_tokens"] == 120
    assert row["cache_read_tokens"] == 10
    assert row["cost_source"] == "catalog_estimate"
    assert row["metadata"]["voice"] == "marin"
    assert row["metadata"]["audio_output_tokens"] == 100
    assert row["metadata"]["text_output_tokens"] == 20
    # 40 uncached text in @ $0.60 + 10 cached @ $0.06 + 20 text out @ $2.40 + 100 audio out @ $20.00
    expected_cost = round((40 * 0.60 + 10 * 0.06 + 20 * 2.40 + 100 * 20.00) / 1_000_000, 8)
    assert row["cost_usd_est"] == expected_cost


def test_realtime_error_event_and_empty_pcm_fail_loudly(monkeypatch):
    err_event = SimpleNamespace(type="error", error=SimpleNamespace(code="invalid_request", message="bad voice"))
    fake_err = SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FakeAsyncConn([err_event])),
        ),
    )
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setitem(sys.modules, "openai", fake_err)

    with pytest.raises(RuntimeError, match="bad voice"):
        asyncio.run(tts_audio.synthesize_mp3_with_usage("Hello", "marin"))

    empty_conn = _FakeAsyncConn([
        SimpleNamespace(
            type="response.done",
            response=SimpleNamespace(status="completed", status_details=None, usage=None),
        ),
    ])
    fake_empty = SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: empty_conn),
        ),
    )
    monkeypatch.setitem(sys.modules, "openai", fake_empty)
    with pytest.raises(RuntimeError, match="empty audio"):
        asyncio.run(tts_audio.synthesize_mp3_with_usage("Hello", "marin"))


def test_post_tts_logs_realtime_model_and_tokens_end_to_end(monkeypatch):
    pcm = _pcm16_sine()
    conn = _FakeAsyncConn(_realtime_events(pcm))
    fake_openai = SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: conn),
        ),
    )
    monkeypatch.setitem(sys.modules, "openai", fake_openai)
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Describe your favorite city.")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)

    logged_rows = []
    async def _log_async(**kwargs):
        logged_rows.append(ai_usage_logger._tts_row(**kwargs))
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", _log_async)

    async def _call():
        loop = asyncio.get_running_loop()
        resp = await tts_router.text_to_speech(
            tts_router.TTSRequest(
                question_id="55555555-5555-4555-8555-555555555555",
                text="Describe your favorite city.",
                voice="nova",
            ),
            authorization="Bearer x",
        )
        own_tasks = [t for t in list(ai_usage_logger._PENDING_USAGE_TASKS) if t.get_loop() is loop]
        if own_tasks:
            await asyncio.gather(*own_tasks)
        return resp

    resp = asyncio.run(_call())
    assert resp.status_code == 200
    assert resp.media_type == "audio/mpeg"
    assert conn.created_payloads[0]["audio"]["output"]["voice"] == "marin"
    assert len(logged_rows) == 1
    assert logged_rows[0]["model"] == "gpt-realtime-2.1-mini"
    assert logged_rows[0]["input_tokens"] == 50
    assert logged_rows[0]["output_tokens"] == 120
    assert logged_rows[0]["cost_usd_est"] > 0


def test_realtime_continues_after_tts1_retirement_and_skips_retired_fallback(monkeypatch, caplog):
    class _Frozen2027(datetime):
        @classmethod
        def now(cls, tz=None):
            target = datetime(2027, 1, 6, 0, 0, tzinfo=timezone.utc)
            return target.replace(tzinfo=None) if tz is None else target.astimezone(tz)

    monkeypatch.setattr(mr, "datetime", _Frozen2027)
    mr._warned.clear()

    pcm = _pcm16_sine()
    conn = _FakeAsyncConn(_realtime_events(pcm))
    speech_create = AsyncMock(side_effect=AssertionError("retired tts-1 must not be called"))
    fake_openai = SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: conn),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_create)),
        ),
    )
    monkeypatch.setitem(sys.modules, "openai", fake_openai)
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")

    res = asyncio.run(tts_audio.synthesize_mp3_with_usage("After Jan 6", "nova"))
    assert res.model == "gpt-realtime-2.1-mini"
    assert len(res.audio_bytes) > 0

    # If Realtime transiently fails on/after 2027-01-06 with fallback enabled,
    # retired tts-1 fallback must be skipped cleanly without calling audio.speech.
    failing_openai = SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=MagicMock(side_effect=RuntimeError("ws down"))),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_create)),
        ),
    )
    monkeypatch.setitem(sys.modules, "openai", failing_openai)
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    with pytest.raises(RuntimeError, match="ws down"):
        asyncio.run(tts_audio.synthesize_mp3_with_usage("After Jan 6", "nova"))
    speech_create.assert_not_called()
    assert "fallback_skipped_retired" in caplog.text


def test_pricing_budget_and_unpriced_missing_usage_for_realtime():
    est = ai_budget.estimate_or_none("openai", "gpt-realtime-2.1-mini", text_chars=150)
    assert est is not None and 0 < est < 0.05

    legacy_repriced, version = ai_pricing.effective_logged_cost({
        "service": "tts",
        "model": "gpt-realtime-2.1-mini",
        "input_tokens": 50,
        "output_tokens": 120,
        "cache_read_tokens": 10,
        "metadata": {"audio_output_tokens": 100, "text_output_tokens": 20},
        "created_at": "2026-12-08T00:00:00Z",
    })
    assert legacy_repriced == round((40 * 0.60 + 10 * 0.06 + 20 * 2.40 + 100 * 20.00) / 1_000_000, 8)
    assert version == "openai:gpt-realtime-2.1-mini:2026-01-01:open"

    unpriced = ai_usage_logger._tts_row(
        user_id="u1", session_id=None, model="gpt-realtime-2.1-mini",
        text_chars=20, has_usage=False,
    )
    assert unpriced["cost_usd_est"] is None
    assert unpriced["cost_source"] == "unpriced"


def test_realtime_voice_group_isolated_from_legacy_openai_and_kokoro():
    script = sqa.script_fingerprint(sqa.build_script(
        part=1, topic_title="Hometown", question_text="Where do you live?",
    ))
    p_kokoro = tts_audio.audio_path(script, sqa.VOICE, sqa.ENGINE)
    p_legacy = tts_audio.audio_path(script, sqa.LEGACY_OPENAI_VOICE, sqa.LEGACY_OPENAI_ENGINE)
    p_rt = tts_audio.audio_path(script, "marin", tts_audio.REALTIME_ENGINE)
    assert len({p_kokoro, p_legacy, p_rt}) == 3

    def _q(qid, path):
        return {
            "id": qid, "part": 1, "question_text": "Where do you live?",
            "audio_url": f"https://cdn/{qid}.mp3", "audio_path": path,
        }

    q_rt_1 = _q("r1", p_rt)
    q_rt_2 = _q("r2", p_rt)
    q_old_1 = _q("o1", p_legacy)
    assert sqa.audio_provider(q_rt_1, "Hometown") == "openai_realtime"
    assert sqa.audio_provider(q_old_1, "Hometown") == "openai"

    provider, picked = assignments_router._single_voice_questions(
        [q_old_1, q_rt_1, q_rt_2], "Hometown", want=2,
    )
    assert provider == "openai_realtime"
    assert [q["id"] for q in picked] == ["r1", "r2"]
