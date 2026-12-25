"""K-G1-6b (D-064 A4 / AUDIODEPR-0051) — OpenAI gpt-realtime-2.1-mini TTS tests.

Covers (zero live network / zero paid OpenAI calls):
- Async (`synthesize_mp3_with_usage`) and sync (`synth_sync(..., engine="openai_realtime")`)
  Realtime WebSocket protocol (`conversation="none"`, verbatim instructions,
  24kHz PCM16 streaming deltas, real MP3 encoding via pydub/ffmpeg).
- Voice mapping (`FR-010`): learner requests (`nova`, `coral`, unknown) ALWAYS
  map server-side to `config.QUESTION_TTS_VOICE`; explicit internal overrides
  (`allow_override=True`) allow approved `REALTIME_VOICES`; legacy rollback
  (`openai_tts1`) keeps `"nova"`.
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

from routers import admin as admin_router  # noqa: E402
from routers import admin_class_assignments as assignments_router  # noqa: E402
from routers import tts as tts_router  # noqa: E402
from services import ai_budget, ai_pricing, ai_usage_logger, runtime_flags  # noqa: E402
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
        self._iter = iter(self._events)
        self.created_payloads = []
        self.response = SimpleNamespace(create=self._create)

    def _create(self, *, response):
        self.created_payloads.append(response)

    def __enter__(self):
        return self

    def __exit__(self, *_exc):
        return False

    def recv(self, timeout=None):  # noqa: ARG002
        return next(self._iter)


def test_async_realtime_tts_synthesizes_valid_mp3_and_tracks_usage(monkeypatch):
    pcm = _pcm16_sine()
    conn = _FakeAsyncConn(_realtime_events(pcm, transcript="Where do you live?"))
    connect_calls = []

    def _connect(*, model, **kwargs):
        connect_calls.append((model, kwargs))
        return conn

    fake_openai = SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(realtime=SimpleNamespace(connect=_connect)),
    )
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setitem(sys.modules, "openai", fake_openai)

    res = asyncio.run(tts_audio.synthesize_mp3_with_usage("Where do you live?", "nova"))
    assert len(connect_calls) == 1
    assert connect_calls[0][0] == "gpt-realtime-2.1-mini"
    assert connect_calls[0][1]["max_retries"] == 0
    assert connect_calls[0][1]["websocket_connection_options"] == {
        "open_timeout": 30.0,
        "close_timeout": 5,
    }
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
            realtime=SimpleNamespace(connect=MagicMock(side_effect=ConnectionError("ws down"))),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_create)),
        ),
    )
    monkeypatch.setitem(sys.modules, "openai", failing_openai)
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    with pytest.raises(tts_audio.RealtimeTTSError, match="ws down"):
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
    assert sqa.audio_provider(q_rt_1, "Hometown") == "openai_realtime:marin"
    assert sqa.audio_provider(q_old_1, "Hometown") == "openai"

    provider, picked = assignments_router._single_voice_questions(
        [q_old_1, q_rt_1, q_rt_2], "Hometown", want=2,
    )
    assert provider == "openai_realtime:marin"
    assert [q["id"] for q in picked] == ["r1", "r2"]


def test_premature_eof_and_missing_done_status_never_encode_or_upload(monkeypatch):
    pcm = _pcm16_sine()
    partial_events = _realtime_events(pcm)[:-1]  # drops response.done (premature EOF)
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FakeAsyncConn(partial_events)),
        ),
        OpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FakeSyncConn(partial_events)),
        ),
    ))

    with pytest.raises(tts_audio.RealtimeTTSError, match="before response.done"):
        asyncio.run(tts_audio.synthesize_mp3_with_usage("Truncated", "marin"))
    with pytest.raises(tts_audio.RealtimeTTSError, match="before response.done"):
        tts_audio._synth_realtime_sync_with_usage("Truncated", "marin")

    none_status_events = _realtime_events(pcm, status=None)  # type: ignore[arg-type]
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FakeAsyncConn(none_status_events)),
        ),
    ))
    with pytest.raises(tts_audio.RealtimeTTSError, match="missing_status"):
        asyncio.run(tts_audio.synthesize_mp3_with_usage("Missing status", "marin"))

    # End-to-end through admin render_question_audio: zero storage uploads on premature EOF
    monkeypatch.setattr(sqa.tts_audio, "audio_exists", lambda _p: False)
    upload = MagicMock()
    monkeypatch.setattr(sqa.tts_audio, "upload_mp3", upload)
    monkeypatch.setattr(ai_usage_logger, "_insert", lambda _row: None)
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        OpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FakeSyncConn(partial_events)),
        ),
    ))
    with pytest.raises(tts_audio.RealtimeTTSError, match="before response.done"):
        sqa.render_question_audio(
            {"id": "q1", "part": 1, "question_text": "Where do you live?"},
            "Home",
            engine="openai_realtime",
            voice="marin",
        )
    upload.assert_not_called()


def test_sync_realtime_passes_max_retries_zero_and_bounds_stalled_recv(monkeypatch):
    connect_kwargs_seen = []

    class _StalledRecvConn:
        def __init__(self):
            self.response = SimpleNamespace(create=lambda **_kw: None)
            self.recv_timeouts = []

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def recv(self, timeout=None):
            self.recv_timeouts.append(timeout)
            raise TimeoutError("socket silent")

    stalled = _StalledRecvConn()

    def _connect(*, model, **kwargs):
        connect_kwargs_seen.append((model, kwargs))
        return stalled

    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        OpenAI=lambda **_kw: SimpleNamespace(realtime=SimpleNamespace(connect=_connect)),
    ))
    with pytest.raises(tts_audio.RealtimeTTSError) as exc_info:
        tts_audio._synth_realtime_sync_with_usage("Hello", "marin")
    assert exc_info.value.transient is True
    assert isinstance(exc_info.value.__cause__, TimeoutError)
    assert connect_kwargs_seen[0][1]["max_retries"] == 0
    assert connect_kwargs_seen[0][1]["websocket_connection_options"] == {
        "open_timeout": 30.0,
        "close_timeout": 5,
    }
    assert len(stalled.recv_timeouts) == 1
    assert 0 < stalled.recv_timeouts[0] <= 30.0


def test_incomplete_and_encode_errors_log_usage_without_tts1_fallback_and_transient_logs_both(monkeypatch):
    pcm = _pcm16_sine()
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Describe your hometown.")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)

    logged_rows = []
    async def _log_async(**kwargs):
        logged_rows.append(ai_usage_logger._tts_row(**kwargs))
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", _log_async)

    speech_create = AsyncMock(return_value=SimpleNamespace(content=b"ID3FALLBACK"))

    async def _call_tts():
        loop = asyncio.get_running_loop()
        try:
            return await tts_router.text_to_speech(
                tts_router.TTSRequest(
                    question_id="55555555-5555-4555-8555-555555555555",
                    text="Describe your hometown.",
                    voice="nova",
                ),
                authorization="Bearer x",
            )
        finally:
            own_tasks = [t for t in list(ai_usage_logger._PENDING_USAGE_TASKS) if t.get_loop() is loop]
            if own_tasks:
                await asyncio.gather(*own_tasks)

    # 1) status="incomplete" (max_output_tokens): logs billable usage, skips tts-1 fallback, returns 502.
    incomplete = _realtime_events(pcm, status="incomplete")
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FakeAsyncConn(incomplete)),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_create)),
        ),
    ))
    with pytest.raises(tts_router.HTTPException) as exc1:
        asyncio.run(_call_tts())
    assert exc1.value.status_code == 502
    speech_create.assert_not_called()
    assert len(logged_rows) == 1
    assert logged_rows[0]["model"] == "gpt-realtime-2.1-mini"
    assert logged_rows[0]["input_tokens"] == 50
    assert logged_rows[0]["output_tokens"] == 120
    assert logged_rows[0]["metadata"]["failed"] is True

    # 2) Post-response.done local MP3 encode error: logs billable usage, NEVER falls back to tts-1.
    logged_rows.clear()
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FakeAsyncConn(_realtime_events(pcm))),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_create)),
        ),
    ))
    monkeypatch.setattr(tts_audio, "_pcm16_to_mp3", MagicMock(side_effect=OSError("ffmpeg missing")))
    with pytest.raises(tts_router.HTTPException) as exc2:
        asyncio.run(_call_tts())
    assert exc2.value.status_code == 502
    speech_create.assert_not_called()
    assert len(logged_rows) == 1
    assert logged_rows[0]["cost_usd_est"] > 0
    assert logged_rows[0]["metadata"]["error"] == "OSError"

    # 3) Transient WebSocket outage with rollback enabled: logs BOTH failed primary + tts-1 fallback.
    logged_rows.clear()
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=MagicMock(side_effect=ConnectionError("ws unreachable"))),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_create)),
        ),
    ))
    class _Frozen2026(datetime):
        @classmethod
        def now(cls, tz=None):
            target = datetime(2026, 12, 8, 0, 0, tzinfo=timezone.utc)
            return target.replace(tzinfo=None) if tz is None else target.astimezone(tz)
    monkeypatch.setattr(mr, "datetime", _Frozen2026)

    resp = asyncio.run(_call_tts())
    assert resp.status_code == 200
    assert resp.body == b"ID3FALLBACK"
    assert len(logged_rows) == 2
    assert logged_rows[0]["model"] == "gpt-realtime-2.1-mini"
    assert logged_rows[0]["cost_source"] == "unpriced"
    assert logged_rows[0]["metadata"]["failed"] is True
    assert logged_rows[1]["model"] == "tts-1"
    assert logged_rows[1]["metadata"]["voice"] == "nova"

    # 4) Sync synth_sync incomplete response also logs failed Realtime usage before raising.
    sync_logged = []
    monkeypatch.setattr(ai_usage_logger, "_insert", lambda row: sync_logged.append(row))
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        OpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FakeSyncConn(incomplete)),
        ),
    ))
    with pytest.raises(tts_audio.RealtimeTTSError, match="incomplete"):
        tts_audio.synth_sync("Sync incomplete", engine="openai_realtime", voice="marin")
    assert len(sync_logged) == 1
    assert sync_logged[0]["model"] == "gpt-realtime-2.1-mini"
    assert sync_logged[0]["input_tokens"] == 50
    assert sync_logged[0]["output_tokens"] == 120
    assert sync_logged[0]["metadata"]["failed"] is True


def test_get_or_create_audio_keys_realtime_separately_from_legacy(monkeypatch):
    seen_paths = []
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_audio, "audio_exists", lambda p: seen_paths.append(p) or True)
    monkeypatch.setattr(tts_audio, "public_url", lambda p: f"https://cdn/{p}")
    url, did = asyncio.run(tts_audio.get_or_create_audio("Holistic", "nova"))
    assert did is False
    assert seen_paths == [tts_audio.audio_path("Holistic", "marin", tts_audio.REALTIME_ENGINE)]
    assert url.endswith(seen_paths[0])


def test_question_tts_ai_flag_fail_closed_and_admin_off_guard(monkeypatch):
    pcm = _pcm16_sine()
    connect_mock = MagicMock(side_effect=lambda **_k: _FakeAsyncConn(_realtime_events(pcm)))
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(realtime=SimpleNamespace(connect=connect_mock)),
    ))
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Where do you live?")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", AsyncMock())

    def _flag_db(rows=None, error=None):
        def _table(_name):
            builder = MagicMock()
            builder.select.return_value = builder
            builder.eq.return_value = builder
            builder.limit.return_value = builder
            if error is not None:
                builder.execute.side_effect = error
            else:
                builder.execute.return_value = SimpleNamespace(data=rows or [])
            return builder
        return SimpleNamespace(table=_table)

    async def _call():
        return await tts_router.text_to_speech(
            tts_router.TTSRequest(
                question_id="55555555-5555-4555-8555-555555555555",
                text="Where do you live?",
                voice="nova",
            ),
            authorization="Bearer x",
        )

    # Missing flag row -> enabled
    runtime_flags.clear_cache()
    monkeypatch.setattr(runtime_flags, "supabase_admin", _flag_db(rows=[]))
    assert asyncio.run(_call()).status_code == 200
    assert connect_mock.call_count == 1

    # Flag disabled -> 503 tts_disabled, 0 OpenAI calls
    runtime_flags.clear_cache()
    connect_mock.reset_mock()
    monkeypatch.setattr(runtime_flags, "supabase_admin", _flag_db(rows=[{"enabled": False}]))
    with pytest.raises(tts_router.HTTPException) as exc_off:
        asyncio.run(_call())
    assert exc_off.value.status_code == 503
    assert exc_off.value.detail["error_code"] == "tts_disabled"
    connect_mock.assert_not_called()

    # Flag lookup failure -> fail closed 503 tts_disabled, 0 OpenAI calls
    runtime_flags.clear_cache()
    monkeypatch.setattr(runtime_flags, "supabase_admin", _flag_db(error=RuntimeError("db down")))
    with pytest.raises(tts_router.HTTPException) as exc_err:
        asyncio.run(_call())
    assert exc_err.value.status_code == 503
    assert exc_err.value.detail["error_code"] == "tts_disabled"
    connect_mock.assert_not_called()

    # Admin render cache miss with QUESTION_TTS_ENGINE=off -> 503 tts_disabled, 0 OpenAI calls
    synth_sync_mock = MagicMock(side_effect=AssertionError("must not call OpenAI when off"))
    monkeypatch.setattr(sqa.tts_audio, "synth_sync", synth_sync_mock)
    monkeypatch.setattr(sqa.tts_audio, "audio_exists", lambda _p: False)
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "off")
    with pytest.raises(tts_audio.TTSDisabledError):
        sqa.render_question_audio(
            {"id": "q1", "part": 1, "question_text": "Where do you live?"},
            "Home",
            engine="openai_realtime",
            voice="marin",
        )
    synth_sync_mock.assert_not_called()

    # Admin HTTP route returns 503 tts_disabled (not 502) when TTS disabled
    def _admin_db(name):
        builder = MagicMock()
        builder.select.return_value = builder
        builder.eq.return_value = builder
        builder.limit.return_value = builder
        rows = (
            [{"id": "t1", "title": "Home"}]
            if name == "topics"
            else [{"id": "q1", "topic_id": "t1", "part": 1, "question_text": "Where do you live?", "is_active": True}]
        )
        builder.execute.return_value = SimpleNamespace(data=rows)
        return builder

    monkeypatch.setattr(admin_router, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_router, "supabase_admin", SimpleNamespace(table=_admin_db))
    from routers.admin import topics as admin_topics
    monkeypatch.setattr(admin_topics, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_topics, "supabase_admin", SimpleNamespace(table=_admin_db))
    with pytest.raises(tts_router.HTTPException) as exc_admin:
        asyncio.run(admin_router.render_topic_question_audio("t1", "q1", authorization="Bearer admin"))
    assert exc_admin.value.status_code == 503
    assert exc_admin.value.detail["error_code"] == "tts_disabled"
    synth_sync_mock.assert_not_called()


def test_fr010_client_voice_mapping_and_multi_rotation_assignment_isolation(monkeypatch):
    # FR-010: learner POST /tts client voice always maps to QUESTION_TTS_VOICE
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_VOICE", "marin")
    assert tts_audio.resolve_tts_voice("nova") == "marin"
    assert tts_audio.resolve_tts_voice("coral") == "marin"
    assert tts_audio.resolve_tts_voice("unknown") == "marin"
    assert tts_audio.resolve_tts_voice("cedar", allow_override=True) == "cedar"

    script = sqa.script_fingerprint(sqa.build_script(
        part=1, topic_title="Hometown", question_text="Where do you live?",
    ))
    q_marin = {
        "id": "m1", "part": 1, "question_text": "Where do you live?",
        "audio_url": "https://cdn/m1.mp3",
        "audio_path": tts_audio.audio_path(script, "marin", tts_audio.REALTIME_ENGINE),
    }
    q_cedar = {
        "id": "c1", "part": 1, "question_text": "Where do you live?",
        "audio_url": "https://cdn/c1.mp3",
        "audio_path": tts_audio.audio_path(script, "cedar", tts_audio.REALTIME_ENGINE),
    }
    q_cedar2 = {
        "id": "c2", "part": 1, "question_text": "Where do you live?",
        "audio_url": "https://cdn/c2.mp3",
        "audio_path": tts_audio.audio_path(script, "cedar", tts_audio.REALTIME_ENGINE),
    }

    # Rotate QUESTION_TTS_VOICE marin -> cedar -> sage: both clips stay recognized & isolated
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_VOICE", "sage")
    assert tts_audio.resolve_tts_voice("nova") == "sage"
    assert sqa.audio_provider(q_marin, "Hometown") == "openai_realtime:marin"
    assert sqa.audio_provider(q_cedar, "Hometown") == "openai_realtime:cedar"
    provider, picked = assignments_router._single_voice_questions(
        [q_marin, q_cedar, q_cedar2], "Hometown", want=2,
    )
    assert provider == "openai_realtime:cedar"
    assert [q["id"] for q in picked] == ["c1", "c2"]


def test_realtime_omitted_single_output_modality_and_cached_audio_pricing():
    row = ai_usage_logger._tts_row(
        user_id="u1",
        session_id=None,
        model="gpt-realtime-2.1-mini",
        text_chars=25,
        input_tokens=50,
        output_tokens=120,
        cache_read_tokens=10,
        audio_output_tokens=100,
        text_output_tokens=None,
        has_usage=True,
    )
    assert row["metadata"]["audio_output_tokens"] == 100
    assert row["metadata"]["text_output_tokens"] == 20
    expected = round((40 * 0.60 + 10 * 0.06 + 20 * 2.40 + 100 * 20.00) / 1_000_000, 8)
    assert row["cost_usd_est"] == expected

    repriced, _ = ai_pricing.effective_logged_cost({
        "service": "tts",
        "model": "gpt-realtime-2.1-mini",
        "input_tokens": 50,
        "output_tokens": 120,
        "cache_read_tokens": 10,
        "metadata": {"audio_output_tokens": 100},
        "created_at": "2026-12-08T00:00:00Z",
    })
    assert repriced == expected

    cost_unpriced_cached_audio, version = ai_pricing.estimate_realtime_token_cost(
        "openai", "gpt-realtime-2.1-mini", cached_audio_input_tokens=10,
    )
    assert cost_unpriced_cached_audio is None
    assert version == "openai:gpt-realtime-2.1-mini:2026-01-01:open"


def test_failed_tts1_fallback_preserves_realtime_usage_and_uses_zero_retries(monkeypatch):
    pcm = _pcm16_sine()
    async_client_kwargs = []

    def _make_async_client(**kwargs):
        async_client_kwargs.append(kwargs)
        # First client is Realtime (transient ConnectionClosedError after usage? or failed status);
        # second client is fallback tts-1 with max_retries=0.
        if len(async_client_kwargs) == 1:
            class _FailedWithUsageConn(_FakeAsyncConn):
                def __init__(self):
                    events = _realtime_events(pcm, status="failed")
                    events[-1].response.status_details = SimpleNamespace(
                        reason="server_error",
                        error=SimpleNamespace(type="server_error"),
                    )
                    super().__init__(events)
            return SimpleNamespace(realtime=SimpleNamespace(connect=lambda **_k: _FailedWithUsageConn()))
        return SimpleNamespace(
            audio=SimpleNamespace(
                speech=SimpleNamespace(create=AsyncMock(side_effect=ConnectionError("tts-1 down"))),
            ),
        )

    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(AsyncOpenAI=_make_async_client))
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Where do you live?")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)

    class _Frozen2026(datetime):
        @classmethod
        def now(cls, tz=None):
            target = datetime(2026, 12, 8, 0, 0, tzinfo=timezone.utc)
            return target.replace(tzinfo=None) if tz is None else target.astimezone(tz)
    monkeypatch.setattr(mr, "datetime", _Frozen2026)

    logged_rows = []
    async def _log_async(**kwargs):
        logged_rows.append(ai_usage_logger._tts_row(**kwargs))
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", _log_async)

    async def _call():
        loop = asyncio.get_running_loop()
        try:
            return await tts_router.text_to_speech(
                tts_router.TTSRequest(
                    question_id="55555555-5555-4555-8555-555555555555",
                    text="Where do you live?",
                    voice="nova",
                ),
                authorization="Bearer x",
            )
        finally:
            own_tasks = [t for t in list(ai_usage_logger._PENDING_USAGE_TASKS) if t.get_loop() is loop]
            if own_tasks:
                await asyncio.gather(*own_tasks)

    with pytest.raises(tts_router.HTTPException) as exc:
        asyncio.run(_call())
    assert exc.value.status_code == 502
    assert async_client_kwargs[1]["max_retries"] == 0
    assert len(logged_rows) == 2
    assert logged_rows[0]["model"] == "gpt-realtime-2.1-mini"
    assert logged_rows[0]["input_tokens"] == 50
    assert logged_rows[0]["output_tokens"] == 120
    assert logged_rows[0]["cost_usd_est"] > 0
    assert logged_rows[0]["status"] == "error"
    assert logged_rows[1]["model"] == "tts-1"
    assert logged_rows[1]["status"] == "error"
    assert logged_rows[1]["cost_source"] == "unpriced"


def test_websocket_permanent_4xx_and_invalid_uri_skip_tts1_fallback(monkeypatch):
    from websockets.exceptions import InvalidStatus, InvalidURI

    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)

    class _Frozen2026(datetime):
        @classmethod
        def now(cls, tz=None):
            target = datetime(2026, 12, 8, 0, 0, tzinfo=timezone.utc)
            return target.replace(tzinfo=None) if tz is None else target.astimezone(tz)
    monkeypatch.setattr(mr, "datetime", _Frozen2026)

    for perm_exc in (
        InvalidURI("wss://bad host", "bad uri"),
        InvalidStatus(SimpleNamespace(status_code=400)),  # type: ignore[arg-type]
        InvalidStatus(SimpleNamespace(status_code=401)),  # type: ignore[arg-type]
        InvalidStatus(SimpleNamespace(status_code=403)),  # type: ignore[arg-type]
        InvalidStatus(SimpleNamespace(status_code=404)),  # type: ignore[arg-type]
    ):
        speech_create = AsyncMock(return_value=SimpleNamespace(content=b"ID3FALLBACK"))
        monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
            AsyncOpenAI=lambda **_kw: SimpleNamespace(
                realtime=SimpleNamespace(connect=MagicMock(side_effect=perm_exc)),
                audio=SimpleNamespace(speech=SimpleNamespace(create=speech_create)),
            ),
        ))
        with pytest.raises(tts_audio.RealtimeTTSError):
            asyncio.run(tts_audio.synthesize_mp3_with_usage("Hello", "nova"))
        speech_create.assert_not_called()

    # Handshake 503 IS transient -> triggers tts-1 fallback
    speech_create_503 = AsyncMock(return_value=SimpleNamespace(content=b"ID3FALLBACK"))
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=MagicMock(side_effect=InvalidStatus(SimpleNamespace(status_code=503)))),  # type: ignore[arg-type]
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_create_503)),
        ),
    ))
    res = asyncio.run(tts_audio.synthesize_mp3_with_usage("Hello", "nova"))
    assert res.model == "tts-1"
    speech_create_503.assert_awaited_once()


def test_failed_and_fallback_tts_attempts_do_not_double_charge_daily_quota(monkeypatch):
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_router.settings, "TTS_DAILY_LIMIT_PER_USER", 1)
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Where do you live?")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)

    class _Frozen2026(datetime):
        @classmethod
        def now(cls, tz=None):
            target = datetime(2026, 12, 8, 0, 0, tzinfo=timezone.utc)
            return target.replace(tzinfo=None) if tz is None else target.astimezone(tz)
    monkeypatch.setattr(mr, "datetime", _Frozen2026)

    usage_table_rows: list[dict] = []
    seen_or_filters: list[str] = []

    class _LedgerQuery:
        def __init__(self):
            self._user_id = None
            self._feature = None
            self._exclude_error = False

        def select(self, *_a, **_k):
            return self

        def eq(self, col, val):
            if col == "user_id":
                self._user_id = val
            elif col == "feature":
                self._feature = val
            return self

        def gte(self, *_a):
            return self

        def or_(self, expr):
            seen_or_filters.append(expr)
            if "status.neq.error" in expr:
                self._exclude_error = True
            return self

        def execute(self):
            matched = [
                r for r in usage_table_rows
                if r.get("user_id") == self._user_id
                and r.get("feature") == self._feature
                and (not self._exclude_error or r.get("status") != "error")
            ]
            return SimpleNamespace(data=[], count=len(matched))

    monkeypatch.setattr(
        tts_router, "supabase_admin", SimpleNamespace(table=lambda _n: _LedgerQuery()),
    )

    async def _log_async(**kwargs):
        usage_table_rows.append(ai_usage_logger._tts_row(**kwargs))
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", _log_async)

    async def _call_tts():
        loop = asyncio.get_running_loop()
        try:
            return await tts_router.text_to_speech(
                tts_router.TTSRequest(
                    question_id="55555555-5555-4555-8555-555555555555",
                    text="Where do you live?",
                    voice="nova",
                ),
                authorization="Bearer x",
            )
        finally:
            own_tasks = [t for t in list(ai_usage_logger._PENDING_USAGE_TASKS) if t.get_loop() is loop]
            if own_tasks:
                await asyncio.gather(*own_tasks)

    # (a) Primary error (with fallback off): logs status="error", does NOT block next request
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", False)
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=MagicMock(side_effect=ConnectionError("ws down"))),
        ),
    ))
    with pytest.raises(tts_router.HTTPException) as exc1:
        asyncio.run(_call_tts())
    assert exc1.value.status_code == 502
    assert len(usage_table_rows) == 1
    assert usage_table_rows[0]["status"] == "error"

    # (b) Second request allowed; succeeds via tts-1 fallback -> 2 new rows (error + success),
    # consumes exactly 1 quota unit total.
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    speech_ok = AsyncMock(return_value=SimpleNamespace(content=b"ID3FALLBACK"))
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=MagicMock(side_effect=ConnectionError("ws down"))),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_ok)),
        ),
    ))
    resp = asyncio.run(_call_tts())
    assert resp.status_code == 200
    assert len(usage_table_rows) == 3  # 2 error rows + 1 success row
    assert "status.is.null,status.neq.error" in seen_or_filters

    # (c) Third request is now blocked at daily limit=1 (429)
    with pytest.raises(tts_router.HTTPException) as exc3:
        asyncio.run(_call_tts())
    assert exc3.value.status_code == 429


def test_sync_realtime_applies_send_socket_timeout_and_fails_closed_without_recv(monkeypatch):
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")

    class _StalledSendConn:
        def __init__(self):
            self.socket = MagicMock()
            self.response = SimpleNamespace(create=self._create)

        def _create(self, **_kw):
            raise TimeoutError("send blocked")

        def recv(self, timeout=None):  # noqa: ARG002
            return None

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

    stalled_send = _StalledSendConn()
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        OpenAI=lambda **_kw: SimpleNamespace(realtime=SimpleNamespace(connect=lambda **_k: stalled_send)),
    ))
    with pytest.raises(tts_audio.RealtimeTTSError) as exc_send:
        tts_audio._synth_realtime_sync_with_usage("Hello", "marin")
    assert exc_send.value.transient is True
    assert isinstance(exc_send.value.__cause__, TimeoutError)
    stalled_send.socket.settimeout.assert_called_once()
    timeout_arg = stalled_send.socket.settimeout.call_args.args[0]
    assert 0 < timeout_arg <= 30.0

    class _NoRecvIterOnlyConn:
        def __init__(self):
            self.create_mock = MagicMock()
            self.response = SimpleNamespace(create=self.create_mock)

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            return False

        def __iter__(self):
            return iter(())

    no_recv = _NoRecvIterOnlyConn()
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        OpenAI=lambda **_kw: SimpleNamespace(realtime=SimpleNamespace(connect=lambda **_k: no_recv)),
    ))
    with pytest.raises(tts_audio.RealtimeTTSError, match="lacks bounded recv timeout") as exc_no_recv:
        tts_audio._synth_realtime_sync_with_usage("Hello", "marin")
    assert exc_no_recv.value.transient is False
    no_recv.create_mock.assert_not_called()


def test_get_or_create_audio_keys_by_actual_synthesized_voice_and_model(monkeypatch):
    pcm = _pcm16_sine()
    conn = _FakeAsyncConn(_realtime_events(pcm))
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(realtime=SimpleNamespace(connect=lambda **_k: conn)),
    ))
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_audio, "audio_exists", lambda _p: False)
    monkeypatch.setattr(tts_audio, "pad_silence_mp3", lambda b: b)
    uploaded = []
    monkeypatch.setattr(tts_audio, "upload_mp3", lambda path, data: uploaded.append((path, len(data))))
    monkeypatch.setattr(tts_audio, "public_url", lambda p: f"https://cdn/{p}")

    url, did = asyncio.run(tts_audio.get_or_create_audio("Holistic", "cedar"))
    assert did is True
    expected_path = tts_audio.audio_path("Holistic", "cedar", tts_audio.REALTIME_ENGINE)
    assert uploaded[0][0] == expected_path
    assert conn.created_payloads[0]["audio"]["output"]["voice"] == "cedar"
    assert url.endswith(expected_path)


def test_successful_tts1_primary_and_fallback_log_catalog_estimate_cost(monkeypatch):
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_VOICE", "nova")
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Where do you live?")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)

    class _Frozen2026(datetime):
        @classmethod
        def now(cls, tz=None):
            target = datetime(2026, 12, 8, 0, 0, tzinfo=timezone.utc)
            return target.replace(tzinfo=None) if tz is None else target.astimezone(tz)
    monkeypatch.setattr(mr, "datetime", _Frozen2026)

    logged_rows = []
    async def _log_async(**kwargs):
        logged_rows.append(ai_usage_logger._tts_row(**kwargs))
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", _log_async)

    speech_ok = AsyncMock(return_value=SimpleNamespace(content=b"ID3TTS1"))

    async def _call():
        loop = asyncio.get_running_loop()
        try:
            return await tts_router.text_to_speech(
                tts_router.TTSRequest(
                    question_id="55555555-5555-4555-8555-555555555555",
                    text="Where do you live?",
                    voice="nova",
                ),
                authorization="Bearer x",
            )
        finally:
            own_tasks = [t for t in list(ai_usage_logger._PENDING_USAGE_TASKS) if t.get_loop() is loop]
            if own_tasks:
                await asyncio.gather(*own_tasks)

    # 1) Legacy rollback QUESTION_TTS_ENGINE=openai_tts1 success -> catalog_estimate (> $0)
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "openai_tts1")
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_ok)),
        ),
    ))
    assert asyncio.run(_call()).status_code == 200
    assert len(logged_rows) == 1
    assert logged_rows[0]["model"] == "tts-1"
    assert logged_rows[0]["cost_source"] == "catalog_estimate"
    assert logged_rows[0]["cost_usd_est"] > 0

    # 2) Realtime transient failure -> successful tts-1 fallback -> fallback row is catalog_estimate (> $0)
    logged_rows.clear()
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=MagicMock(side_effect=ConnectionError("ws down"))),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_ok)),
        ),
    ))
    assert asyncio.run(_call()).status_code == 200
    assert len(logged_rows) == 2
    assert logged_rows[0]["model"] == "gpt-realtime-2.1-mini"
    assert logged_rows[0]["status"] == "error"
    assert logged_rows[0]["cost_source"] == "unpriced"
    assert logged_rows[1]["model"] == "tts-1"
    assert logged_rows[1]["cost_source"] == "catalog_estimate"
    assert logged_rows[1]["cost_usd_est"] > 0


def test_missing_pricing_and_capped_budget_block_both_tts_and_admin_before_connect_while_cache_stays_readable(monkeypatch):
    class _BeforeTts1Retirement(datetime):
        @classmethod
        def now(cls, tz=None):
            target = datetime(2026, 12, 8, 0, 0, tzinfo=timezone.utc)
            return target.replace(tzinfo=None) if tz is None else target.astimezone(tz)

    monkeypatch.setattr(mr, "datetime", _BeforeTts1Retirement)
    connect_async = MagicMock(side_effect=AssertionError("async realtime.connect must not run"))
    connect_sync = MagicMock(side_effect=AssertionError("sync realtime.connect must not run"))
    speech_async = AsyncMock(side_effect=AssertionError("tts-1 async must not run"))
    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=connect_async),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_async)),
        ),
        OpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=connect_sync),
        ),
    ))

    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Where do you live?")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)

    logged_async = MagicMock()
    logged_sync = MagicMock()
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", logged_async)
    monkeypatch.setattr(ai_usage_logger, "_insert", logged_sync)

    reserve_spy = MagicMock(side_effect=AssertionError("T004 reserve must remain un-restored"))
    monkeypatch.setattr(ai_budget, "reserve", reserve_spy)

    # Admin topic + question DB stub
    def _admin_db(name):
        builder = MagicMock()
        builder.select.return_value = builder
        builder.eq.return_value = builder
        builder.limit.return_value = builder
        rows = (
            [{"id": "t1", "title": "Home"}]
            if name == "topics"
            else [{"id": "q1", "topic_id": "t1", "part": 1, "question_text": "Where do you live?", "is_active": True}]
        )
        builder.execute.return_value = SimpleNamespace(data=rows)
        return builder

    from routers.admin import topics as admin_topics
    monkeypatch.setattr(admin_router, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_router, "supabase_admin", SimpleNamespace(table=_admin_db))
    monkeypatch.setattr(admin_topics, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(admin_topics, "supabase_admin", SimpleNamespace(table=_admin_db))

    # 1) Missing pricing table -> 503 ai_budget_exhausted (config_invalid), 0 connects on BOTH /tts and admin render-audio
    orig_token_rates = ai_pricing.TOKEN_RATES
    orig_unit_rates = ai_pricing.UNIT_RATES
    monkeypatch.setattr(ai_pricing, "TOKEN_RATES", ())
    monkeypatch.setattr(ai_pricing, "UNIT_RATES", ())

    with pytest.raises(tts_router.HTTPException) as exc_tts:
        asyncio.run(tts_router.text_to_speech(
            tts_router.TTSRequest(
                question_id="55555555-5555-4555-8555-555555555555",
                text="Where do you live?",
                voice="nova",
            ),
            authorization="Bearer x",
        ))
    assert exc_tts.value.status_code == 503
    assert exc_tts.value.detail["error_code"] == "ai_budget_exhausted"
    assert exc_tts.value.refusal.reason == "config_invalid"

    monkeypatch.setattr(sqa.tts_audio, "audio_exists", lambda _p: False)
    upload = MagicMock(side_effect=AssertionError("upload_mp3 must not run"))
    monkeypatch.setattr(sqa.tts_audio, "upload_mp3", upload)
    with pytest.raises(tts_router.HTTPException) as exc_admin:
        asyncio.run(admin_router.render_topic_question_audio("t1", "q1", authorization="Bearer admin"))
    assert exc_admin.value.status_code == 503
    assert exc_admin.value.detail["error_code"] == "ai_budget_exhausted"
    assert exc_admin.value.refusal.reason == "config_invalid"

    # Legacy tts-1 path + sync helpers (_synth_openai_sync, _synth_elevenlabs_sync)
    # also refuse before provider network calls when unit pricing is missing
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "openai_tts1")
    with pytest.raises(tts_router.HTTPException) as exc_tts1_unpriced:
        asyncio.run(tts_audio.synthesize_mp3_with_usage("Where do you live?", "nova"))
    assert exc_tts1_unpriced.value.status_code == 503
    assert exc_tts1_unpriced.value.refusal.reason == "config_invalid"

    with pytest.raises(tts_router.HTTPException) as exc_openai_sync_unpriced:
        tts_audio._synth_openai_sync("Where do you live?", "nova")
    assert exc_openai_sync_unpriced.value.status_code == 503
    assert exc_openai_sync_unpriced.value.refusal.reason == "config_invalid"

    el_post = MagicMock(side_effect=AssertionError("ElevenLabs HTTP post must not run"))
    monkeypatch.setattr(tts_audio.settings, "ELEVENLABS_API_KEY", "el-test")
    monkeypatch.setitem(sys.modules, "requests", SimpleNamespace(post=el_post))
    with pytest.raises(tts_router.HTTPException) as exc_el_sync_unpriced:
        tts_audio._synth_elevenlabs_sync("Where do you live?")
    assert exc_el_sync_unpriced.value.status_code == 503
    assert exc_el_sync_unpriced.value.refusal.reason == "config_invalid"
    el_post.assert_not_called()

    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")

    # 2) Cached audio remains readable cleanly with missing pricing and 0 provider calls
    monkeypatch.setattr(sqa.tts_audio, "audio_exists", lambda _p: True)
    monkeypatch.setattr(sqa.tts_audio, "public_url", lambda p: f"https://cdn/{p}")
    cached_admin = sqa.render_question_audio(
        {"id": "q1", "part": 1, "question_text": "Where do you live?"},
        "Home",
        engine=tts_audio.REALTIME_ENGINE,
        voice="marin",
    )
    assert cached_admin["synthesized"] is False
    assert cached_admin["audio_url"].startswith("https://cdn/")
    cached_url, did_synth = asyncio.run(tts_audio.get_or_create_audio("Where do you live?", "marin"))
    assert did_synth is False
    assert cached_url.startswith("https://cdn/")
    cached_sync_url, did_sync = tts_audio.get_or_create_audio_sync(
        "Where do you live?", engine=tts_audio.REALTIME_ENGINE, voice="marin",
    )
    assert did_sync is False
    assert cached_sync_url.startswith("https://cdn/")

    # 3) Restore pricing, test invalid / daily_cap / monthly_cap before connect
    monkeypatch.setattr(ai_pricing, "TOKEN_RATES", orig_token_rates)
    monkeypatch.setattr(ai_pricing, "UNIT_RATES", orig_unit_rates)
    monkeypatch.setattr(tts_audio.settings, "AI_BUDGET_MONTHLY_USD_OPENAI", "0", raising=False)
    with pytest.raises(tts_router.HTTPException) as exc_zero_cap:
        asyncio.run(tts_audio.synthesize_mp3_with_usage("Hello", "marin"))
    assert exc_zero_cap.value.status_code == 503
    assert exc_zero_cap.value.refusal.reason == "config_invalid"

    # Estimate ($0.005661 for "Hello") > daily_usd ($0.05 / 15 = $0.003333) while <= monthly_usd ($0.05) -> daily_cap
    monkeypatch.setattr(tts_audio.settings, "AI_BUDGET_MONTHLY_USD_OPENAI", "0.05", raising=False)
    with pytest.raises(tts_router.HTTPException) as exc_daily_cap:
        tts_audio.synth_sync("Hello", engine=tts_audio.REALTIME_ENGINE, voice="marin")
    assert exc_daily_cap.value.status_code == 503
    assert exc_daily_cap.value.refusal.reason == "daily_cap"

    # Estimate ($0.005661 for "Hello") > monthly_usd ($0.005) -> monthly_cap checked before daily_cap
    monkeypatch.setattr(tts_audio.settings, "AI_BUDGET_MONTHLY_USD_OPENAI", "0.005", raising=False)
    with pytest.raises(tts_router.HTTPException) as exc_monthly_cap:
        asyncio.run(tts_audio.synthesize_mp3_with_usage("Hello", "marin"))
    assert exc_monthly_cap.value.status_code == 503
    assert exc_monthly_cap.value.refusal.reason == "monthly_cap"

    connect_async.assert_not_called()
    connect_sync.assert_not_called()
    speech_async.assert_not_called()
    logged_async.assert_not_called()
    logged_sync.assert_not_called()
    reserve_spy.assert_not_called()


def test_refused_tts1_fallback_still_logs_incurred_realtime_usage_and_blocks_provider(monkeypatch):
    pcm = _pcm16_sine()
    speech_async = AsyncMock(side_effect=AssertionError("tts-1 fallback must not call provider"))

    class _FailedWithUsageConn(_FakeAsyncConn):
        def __init__(self):
            events = _realtime_events(pcm, status="failed")
            events[-1].response.status_details = SimpleNamespace(
                reason="server_error",
                error=SimpleNamespace(type="server_error"),
            )
            super().__init__(events)

    monkeypatch.setitem(sys.modules, "openai", SimpleNamespace(
        AsyncOpenAI=lambda **_kw: SimpleNamespace(
            realtime=SimpleNamespace(connect=lambda **_k: _FailedWithUsageConn()),
            audio=SimpleNamespace(speech=SimpleNamespace(create=speech_async)),
        ),
    ))
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_audio.settings, "OPENAI_API_KEY", "sk-test")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_ENGINE", "gpt-realtime-2.1-mini")
    monkeypatch.setattr(tts_router.settings, "QUESTION_TTS_VOICE", "marin")
    monkeypatch.setattr(tts_audio.settings, "QUESTION_TTS_FALLBACK_TTS1", True)
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Where do you live?")
    monkeypatch.setattr(tts_router, "synthesize_mp3", tts_audio.synthesize_mp3)

    reserve_spy = MagicMock(side_effect=AssertionError("T004 reserve must remain un-restored"))
    monkeypatch.setattr(ai_budget, "reserve", reserve_spy)

    # Realtime stays priced, while fallback tts-1 unit pricing is missing -> fallback refuses pre-connect.
    monkeypatch.setattr(ai_pricing, "UNIT_RATES", ())

    logged_rows = []
    async def _log_async(**kwargs):
        logged_rows.append(ai_usage_logger._tts_row(**kwargs))
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", _log_async)

    class _Frozen2026(datetime):
        @classmethod
        def now(cls, tz=None):
            target = datetime(2026, 12, 8, 0, 0, tzinfo=timezone.utc)
            return target.replace(tzinfo=None) if tz is None else target.astimezone(tz)
    monkeypatch.setattr(mr, "datetime", _Frozen2026)

    async def _call():
        loop = asyncio.get_running_loop()
        try:
            return await tts_router.text_to_speech(
                tts_router.TTSRequest(
                    question_id="55555555-5555-4555-8555-555555555555",
                    text="Where do you live?",
                    voice="nova",
                ),
                authorization="Bearer x",
            )
        finally:
            own_tasks = [t for t in list(ai_usage_logger._PENDING_USAGE_TASKS) if t.get_loop() is loop]
            if own_tasks:
                await asyncio.gather(*own_tasks)

    with pytest.raises(tts_router.HTTPException) as exc:
        asyncio.run(_call())
    assert exc.value.status_code == 503
    assert exc.value.detail["error_code"] == "ai_budget_exhausted"
    assert exc.value.refusal.reason == "config_invalid"
    speech_async.assert_not_called()
    reserve_spy.assert_not_called()
    assert len(logged_rows) == 1
    assert logged_rows[0]["model"] == "gpt-realtime-2.1-mini"
    assert logged_rows[0]["status"] == "error"
    assert logged_rows[0]["input_tokens"] == 50
    assert logged_rows[0]["output_tokens"] == 120
    assert logged_rows[0]["cost_usd_est"] > 0
