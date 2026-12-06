"""K-G4-3a (G4-3 + N14) — Global AI_KILL_SWITCH, full-test pronunciation cache,
and DB-question-only POST /tts lock.
"""
from __future__ import annotations

import asyncio
import json
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest
from fastapi import HTTPException

from routers import grading as grading_router
from routers import listening as listening_router
from routers import pronunciation as pron_router
from routers import tts as tts_router
from routers import writing_student as writing_student_router
from services import (
    ai_budget,
    ai_router,
    azure_pronunciation,
    course_writing_grader,
    d1_question_generator,
    essay_service,
    gemini,
    gemini_writing_grader,
    grading_orchestrator,
    listening_gist_grader,
    listening_renderer,
    rate_limit,
    sentence_lab_grader,
    tts_audio,
    vocab_extractor,
    whisper,
    writing_self_practice,
)
from services.grading_providers.base import AbstractGradingProvider


USER_ID = "11111111-1111-4111-8111-111111111111"
OTHER_USER_ID = "22222222-2222-4222-8222-222222222222"
SESSION_ID = "33333333-3333-4333-8333-333333333333"
QUESTION_ID = "44444444-4444-4444-8444-444444444444"
TOPIC_Q_ID = "55555555-5555-4555-8555-555555555555"
ESSAY_ID = "66666666-6666-4666-8666-666666666666"
JOB_ID = "77777777-7777-4777-8777-777777777777"
ASSIGNMENT_ID = "88888888-8888-4888-8888-888888888888"
STUDENT_ID = "99999999-9999-4999-8999-999999999999"


def _run(coro):
    return asyncio.run(coro)


def _assert_paused_503(exc: HTTPException, *, expect_work_saved: bool | None = None) -> None:
    assert exc.status_code == 503
    assert isinstance(exc.detail, dict)
    assert exc.detail["error_code"] == "ai_budget_exhausted"
    assert exc.detail["reason"] == "paused"
    assert "tạm dừng" in exc.detail["message"].lower()
    if expect_work_saved is not None:
        assert exc.detail["work_saved"] is expect_work_saved


# ── (a) + (d) Global AI_KILL_SWITCH across all AI providers & N14 ─────────────

def test_kill_switch_blocks_speaking_whisper_orchestrator_and_ai_router(monkeypatch):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")

    # Rate limit gate stops before DB count or provider call
    monkeypatch.setattr(rate_limit, "count_gradings_today", lambda _u: pytest.fail("DB read unexpected"))
    with pytest.raises(HTTPException) as ei:
        rate_limit.enforce_grading_rate_limit(USER_ID, 200)
    _assert_paused_503(ei.value, expect_work_saved=False)

    # Whisper direct chokepoints
    monkeypatch.setattr(whisper, "_get_client", lambda: pytest.fail("Whisper client unexpected"))
    with pytest.raises(HTTPException) as ei:
        _run(whisper.transcribe_from_bytes(b"webm-bytes", filename="a.webm"))
    _assert_paused_503(ei.value, expect_work_saved=False)

    # GradingOrchestrator.invoke chokepoint
    class _SpyProvider(AbstractGradingProvider):
        provider_name = "spy"

        async def invoke(self, *_a, **_k):
            raise AssertionError("provider.invoke must not run under AI_KILL_SWITCH")

    orch = grading_orchestrator.GradingOrchestrator({"claude_haiku": _SpyProvider()}, feature="speaking_grading")
    with pytest.raises(HTTPException) as ei:
        _run(orch.invoke("sys", "usr"))
    _assert_paused_503(ei.value, expect_work_saved=False)

    # ai_router.call_anthropic chokepoint
    monkeypatch.setattr(ai_router, "_client", lambda *_a, **_k: pytest.fail("Anthropic client unexpected"))
    with pytest.raises(HTTPException) as ei:
        _run(ai_router.call_anthropic("speaking_grading", system="s", user="u", max_tokens=10, operation="op"))
    _assert_paused_503(ei.value, expect_work_saved=False)


def test_kill_switch_blocks_other_ai_services(monkeypatch):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")

    # Azure pronunciation
    monkeypatch.setattr(azure_pronunciation.settings, "AZURE_SPEECH_KEY", "k")
    monkeypatch.setattr(azure_pronunciation.settings, "AZURE_SPEECH_REGION", "eastus")
    with pytest.raises(HTTPException) as ei:
        _run(azure_pronunciation.assess_pronunciation(b"audio"))
    _assert_paused_503(ei.value)

    # TTS synth helpers
    with pytest.raises(HTTPException) as ei:
        _run(tts_audio.synthesize_mp3("Hello"))
    _assert_paused_503(ei.value)
    with pytest.raises(HTTPException) as ei:
        tts_audio._synth_openai_sync("Hello")
    _assert_paused_503(ei.value)

    # Course writing & Sentence Lab
    with pytest.raises(HTTPException) as ei:
        _run(course_writing_grader.grade([{"qid": "1", "prompt": "p", "answer": "a"}]))
    _assert_paused_503(ei.value, expect_work_saved=True)
    with pytest.raises(HTTPException) as ei:
        sentence_lab_grader.ensure_enabled()
    _assert_paused_503(ei.value, expect_work_saved=True)
    with pytest.raises(HTTPException) as ei:
        _run(sentence_lab_grader.grade([{"qid": "1", "response": "I go."}], mode="coach"))
    _assert_paused_503(ei.value, expect_work_saved=True)

    # Listening gist (router + service)
    with pytest.raises(HTTPException) as ei:
        listening_router._enforce_gist_rate_limit(USER_ID)
    _assert_paused_503(ei.value)
    with pytest.raises(HTTPException) as ei:
        listening_gist_grader.grade_gist_response(
            user_response="They talked about parks.",
            model_answer="Public parks.",
            rubric_keywords=["parks"],
        )
    _assert_paused_503(ei.value)

    # Vocab extractor, Gemini question gen, Listening ElevenLabs, D1 question gen
    with pytest.raises(HTTPException) as ei:
        _run(vocab_extractor.extract_vocab("word " * 40, "r1", USER_ID, SESSION_ID))
    _assert_paused_503(ei.value)
    with pytest.raises(HTTPException) as ei:
        _run(gemini._gemini_generate("prompt"))
    _assert_paused_503(ei.value)
    with pytest.raises(HTTPException) as ei:
        listening_renderer.render_via_elevenlabs(script_text="hi", voice_id="v", model="m")
    _assert_paused_503(ei.value)
    monkeypatch.setattr(d1_question_generator.settings, "ANTHROPIC_API_KEY", "k")
    with pytest.raises(HTTPException) as ei:
        d1_question_generator._try_haiku({"headword": "resilient"})
    _assert_paused_503(ei.value)


def test_kill_switch_preserves_writing_assignment_draft_and_self_practice_quota(monkeypatch):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")

    deleted_drafts: list[str] = []
    created_essays: list[dict] = []

    class _FakeDB:
        def table(self, name):
            if name == "writing_drafts":
                deleted_drafts.append(name)
            raise AssertionError(f"Unexpected DB write on {name} under AI_KILL_SWITCH")

        def rpc(self, name, _params=None):
            raise AssertionError(f"Unexpected RPC {name} under AI_KILL_SWITCH")

    # 1. Assignment submit: stops before creating essay / deleting draft / charging credit
    async def _noop_async(*_a, **_k):
        return None

    monkeypatch.setattr(writing_student_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(writing_student_router, "has_writing_permission", lambda _p: True)
    monkeypatch.setattr(writing_student_router, "get_user_access_code_permissions", lambda _u: ["writing"])
    monkeypatch.setattr(
        writing_student_router,
        "_resolve_active_assignment",
        lambda _sid, _aid: {"id": ASSIGNMENT_ID, "status": "draft", "essay_id": None, "writing_prompts": {}},
    )
    monkeypatch.setattr(writing_student_router, "_replay_committed_submission", lambda *_a, **_k: None)
    monkeypatch.setattr(writing_student_router, "supabase_admin", _FakeDB())
    monkeypatch.setattr(essay_service, "create_essay_row_only", lambda **kw: created_essays.append(kw))

    body = SimpleNamespace(request_id="req-1", essay_text="My saved draft essay.")
    with pytest.raises(HTTPException) as ei:
        _run(
            writing_student_router.submit_my_assignment(
                ASSIGNMENT_ID,
                body=body,
                background_tasks=SimpleNamespace(add_task=lambda *_a, **_k: None),
                student={"id": STUDENT_ID, "user_id": USER_ID},
            )
        )
    _assert_paused_503(ei.value, expect_work_saved=True)
    assert deleted_drafts == []
    assert created_essays == []

    # 2. Self-practice submit: stops before fn_writing_self_practice_reserve
    monkeypatch.setattr(writing_self_practice, "_require_enabled_and_eligible_sync", lambda _u: {"id": STUDENT_ID})
    monkeypatch.setattr(
        writing_self_practice,
        "_load_owned_session",
        lambda _s, _st: {"id": SESSION_ID, "status": "draft", "prompt_id": "p1", "draft_text": "My draft"},
    )
    monkeypatch.setattr(
        writing_self_practice,
        "_validate_prompt_for_self_practice",
        lambda *_a, **_k: {"id": "p1", "task_type": "task2", "prompt_text": "Discuss..."},
    )
    monkeypatch.setattr(writing_self_practice, "detect_flags", lambda _t: [])
    monkeypatch.setattr(writing_self_practice, "supabase_admin", _FakeDB())

    with pytest.raises(HTTPException) as ei:
        _run(
            writing_self_practice.submit_session(
                {"id": USER_ID, "email": "a@example.com"},
                SESSION_ID,
                essay_text_in="My draft",
                request_id="req-2",
            )
        )
    _assert_paused_503(ei.value, expect_work_saved=True)


def test_bg_grade_essay_pauses_cleanly_without_retry_or_losing_essay(monkeypatch):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    monkeypatch.setattr(gemini_writing_grader, "get_prompt_loader", lambda: object())

    # Direct GeminiWritingGrader guard
    grader = gemini_writing_grader.GeminiWritingGrader(api_key="test-key")
    cfg = SimpleNamespace(grading_tier=essay_service.GradingTier.STANDARD)
    with pytest.raises(HTTPException) as ei:
        _run(grader.grade_essay(cfg))
    _assert_paused_503(ei.value, expect_work_saved=True)

    # _bg_grade_essay handles PaidAIQuotaRefused in 1 pass, restores prior status on regrade
    marked: list[dict] = []
    recorded_failures: list[str] = []

    class _StubQ:
        def __init__(self, data):
            self._data = data

        def select(self, *_a): return self
        def update(self, *_a): return self
        def eq(self, *_a): return self
        def is_(self, *_a): return self
        def limit(self, *_a): return self
        def execute(self): return SimpleNamespace(data=self._data)

    class _StubDB:
        def table(self, name):
            if name == "writing_jobs":
                return _StubQ([{"status": "queued", "attempt_count": 0, "max_attempts": 3, "started_at": None, "job_payload": {}}])
            if name == "writing_essays":
                return _StubQ([{
                    "task_type": "task2", "prompt_text": "P", "prompt_image_url": None,
                    "prompt_image_analysis": None, "essay_text": "Essay stays intact",
                    "analysis_level": 3, "form_of_address": "em",
                    "selected_model": "gemini-2.5-flash", "grading_tier": "standard",
                    "instructor_ai_tier": "standard", "student_id": STUDENT_ID,
                    "is_self_practice": False,
                }])
            return _StubQ([])

    monkeypatch.setattr(essay_service, "supabase_admin", _StubDB())
    monkeypatch.setattr(essay_service, "get_recurring_patterns", lambda _s: None)
    monkeypatch.setattr(essay_service, "get_band_trajectory", lambda _s: None)
    monkeypatch.setattr(essay_service, "get_sentence_structure_history", lambda _s: None)
    monkeypatch.setattr(essay_service, "resolve_prompt_facts_for_grading", lambda *_a: None)
    monkeypatch.setattr(essay_service, "get_grader", lambda: grader)
    monkeypatch.setattr(essay_service, "_owns_job", lambda *_a: True)
    monkeypatch.setattr(essay_service, "_record_attempt_failure", lambda _j, **kw: recorded_failures.append(kw["kind"]))
    monkeypatch.setattr(essay_service, "_mark_failed", lambda eid, jid, exc, **kw: marked.append({"essay_id": eid, **kw}) or True)
    monkeypatch.setattr(essay_service, "_handle_grade_failure", lambda *_a, **_k: pytest.fail("should not schedule retries on kill-switch"))
    monkeypatch.setattr(essay_service, "observe_writing_background", AsyncMock())

    _run(essay_service._bg_grade_essay(ESSAY_ID, JOB_ID, restore_status_on_fail="graded"))
    assert recorded_failures == ["AIKillSwitchPaused"]
    assert len(marked) == 1
    assert marked[0]["kind"] == "AIKillSwitchPaused"
    assert marked[0]["restore_status"] == "graded"


def test_n14_no_hard_budget_guard_called_during_normal_flow(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    monkeypatch.setattr(ai_budget, "guard", lambda *_a, **_k: pytest.fail("N14: hard ai_budget.guard must NOT run"))
    monkeypatch.setattr(ai_budget, "reserve", lambda *_a, **_k: pytest.fail("N14: ai_budget.reserve must NOT run"))

    monkeypatch.setattr(rate_limit, "count_gradings_today", lambda _u: 0)
    rate_limit.enforce_grading_rate_limit(USER_ID, 200)

    class _OkProvider(AbstractGradingProvider):
        provider_name = "claude_haiku"

        async def invoke(self, *_a, **_k):
            return '{"ok": true}'

    orch = grading_orchestrator.GradingOrchestrator({"claude_haiku": _OkProvider()}, feature="speaking_grading")
    text, _events = _run(orch.invoke("sys", "usr"))
    assert text == '{"ok": true}'


# ── (b) Full-test pronunciation cache ────────────────────────────────────────

class _MemPronQuery:
    def __init__(self, table, state):
        self._table = table
        self._state = state
        self._op = "select"
        self._filters = []
        self._in_filters = []
        self._payload = None

    def select(self, *_a):
        self._op = "select"
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def eq(self, col, val):
        self._filters.append((col, val))
        return self

    def in_(self, col, vals):
        self._in_filters.append((col, set(vals)))
        return self

    def limit(self, _n):
        return self

    def execute(self):
        rows = self._state[self._table]
        matched = [
            r for r in rows
            if all(r.get(c) == v for c, v in self._filters)
            and all(r.get(c) in vs for c, vs in self._in_filters)
        ]
        if self._op == "update":
            self._state["writes"].append((self._table, dict(self._payload)))
            for r in matched:
                r.update(self._payload)
            return SimpleNamespace(data=matched)
        return SimpleNamespace(data=[dict(r) for r in matched])


class _MemPronDB:
    def __init__(self, state):
        self.state = state

    def table(self, name):
        return _MemPronQuery(name, self.state)


def test_full_pronunciation_repeat_returns_cached_result_without_calling_azure(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    fb = json.dumps({"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})
    state = {
        "writes": [],
        "sessions": [{"id": SESSION_ID, "user_id": USER_ID, "mode": "test_full", "status": "completed", "class_assignment_item_id": None, "overall_band": 6.0}],
        "questions": [
            {"id": "q1", "part": 1},
            {"id": "q2", "part": 2},
            {"id": "q3", "part": 3},
        ],
        "responses": [
            {"id": "r1", "session_id": SESSION_ID, "question_id": "q1", "audio_storage_path": "p/1.webm", "audio_url": None, "duration_seconds": 15.0, "feedback": fb, "overall_band": 6.0, "transcript_reliability": "high"},
            {"id": "r2", "session_id": SESSION_ID, "question_id": "q2", "audio_storage_path": "p/2.webm", "audio_url": None, "duration_seconds": 60.0, "feedback": fb, "overall_band": 6.0, "transcript_reliability": "high"},
            {"id": "r3", "session_id": SESSION_ID, "question_id": "q3", "audio_storage_path": "p/3.webm", "audio_url": None, "duration_seconds": 20.0, "feedback": fb, "overall_band": 6.0, "transcript_reliability": "high"},
        ],
    }
    db = _MemPronDB(state)
    azure_calls: list[str] = []
    download_calls: list[str] = []

    async def _user(_a):
        return {"id": USER_ID}

    async def _download(_sp, _url, rid):
        download_calls.append(rid)
        return b"audio", "audio/webm"

    async def _assess(**kwargs):
        azure_calls.append(kwargs["usage_resource_id"])
        return {
            "pronunciation_score": 82.0,
            "fluency_score": 80.0,
            "accuracy_score": 84.0,
            "completeness_score": 81.0,
            "prosody_score": 79.0,
            "short_summary": ["Good"],
            "words": [{"word": "hello", "accuracy_score": 90, "error_type": "None", "feedback": None, "phonemes": []}],
            "raw_payload": {"NBest": [{"PronScore": 82.0, "FluencyScore": 80.0, "AccuracyScore": 84.0, "CompletenessScore": 81.0, "ProsodyScore": 79.0, "Words": [{"Word": "hello", "AccuracyScore": 90, "ErrorType": "None"}]}]},
        }

    monkeypatch.setattr(pron_router, "supabase_admin", db)
    monkeypatch.setattr(pron_router, "get_supabase_user", _user)
    monkeypatch.setattr(pron_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(pron_router, "_download_audio_bytes", _download)
    monkeypatch.setattr(pron_router, "_prepare_assessment_audio", lambda b, ct, s: (b, ct, s.duration_seconds))
    monkeypatch.setattr(pron_router.azure_pronunciation, "assess_pronunciation", _assess)
    monkeypatch.setattr(pron_router, "update_session_bands", lambda _sid: None)

    first = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert len(azure_calls) == 3
    assert len(download_calls) == 3
    assert first["samples_assessed"] == 3
    assert first["overall_pron_score"] == 82.0

    # Flip AI_KILL_SWITCH on and call again: pure cache HIT returns stored result with 0 Azure calls & 0 writes!
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    writes_before = len(state["writes"])
    second = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert len(azure_calls) == 3
    assert len(download_calls) == 3
    assert len(state["writes"]) == writes_before
    assert second["samples_assessed"] == 3
    assert second["overall_pron_score"] == 82.0
    assert second["final_band_p"] == first["final_band_p"]
    assert second["samples"]["part1"]["response_id"] == "r1"
    assert second["samples"]["part1"]["words"][0]["word"] == "hello"


def test_full_pronunciation_uncached_blocked_by_kill_switch(monkeypatch):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    state = {
        "writes": [],
        "sessions": [{"id": SESSION_ID, "user_id": USER_ID, "mode": "test_full", "status": "completed", "class_assignment_item_id": None}],
        "questions": [{"id": "q1", "part": 1}],
        "responses": [{"id": "r1", "session_id": SESSION_ID, "question_id": "q1", "audio_storage_path": "p/1.webm", "audio_url": None, "duration_seconds": 15.0}],
    }
    monkeypatch.setattr(pron_router, "supabase_admin", _MemPronDB(state))
    monkeypatch.setattr(pron_router, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(pron_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(pron_router, "_download_audio_bytes", AsyncMock(side_effect=AssertionError("must not download")))

    with pytest.raises(HTTPException) as ei:
        _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    _assert_paused_503(ei.value, expect_work_saved=False)


# ── (c) POST /tts DB-question lock ────────────────────────────────────────────

class _TTSDB:
    def __init__(self, *, questions=None, sessions=None, topic_questions=None):
        self._tables = {
            "questions": questions or [],
            "sessions": sessions or [],
            "topic_questions": topic_questions or [],
        }

    def table(self, name):
        rows = list(self._tables.get(name, []))

        class _Q:
            def __init__(self, data):
                self._data = data

            def select(self, *_a, **_k): return self

            def eq(self, col, val):
                self._data = [r for r in self._data if str(r.get(col)) == str(val)]
                return self

            def limit(self, _n): return self

            def execute(self):
                return SimpleNamespace(data=self._data, count=len(self._data))

        return _Q(rows)


def test_tts_rejects_arbitrary_text_unknown_foreign_and_mismatch(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    synth_calls: list[tuple[str, str]] = []

    async def _synth(text, voice):
        synth_calls.append((text, voice))
        return b"MP3"

    db = _TTSDB(
        questions=[
            {"id": QUESTION_ID, "session_id": SESSION_ID, "question_text": "What do you do in your free time?"},
            {"id": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "session_id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "question_text": "Private other user Q"},
        ],
        sessions=[
            {"id": SESSION_ID, "user_id": USER_ID, "mode": "practice", "status": "active", "class_assignment_item_id": None},
            {"id": "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", "user_id": OTHER_USER_ID, "mode": "practice", "status": "active", "class_assignment_item_id": None},
        ],
        topic_questions=[
            {"id": TOPIC_Q_ID, "question_text": "Describe a book you enjoyed.", "is_active": True},
        ],
    )
    monkeypatch.setattr(tts_router, "supabase_admin", db)
    monkeypatch.setattr(tts_router, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(tts_router, "_count_tts_today", lambda _u: 0)
    monkeypatch.setattr(tts_router, "synthesize_mp3", _synth)
    monkeypatch.setattr(tts_router.ai_usage_logger, "log_tts_async", AsyncMock())
    monkeypatch.setattr(tts_router.settings, "OPENAI_API_KEY", "sk-test")

    # 1. Arbitrary text without question_id -> 422
    with pytest.raises(HTTPException) as ei:
        _run(tts_router.text_to_speech(tts_router.TTSRequest(text="Please read my essay"), authorization="Bearer x"))
    assert ei.value.status_code == 422
    assert ei.value.detail["error_code"] == "tts_question_required"

    # 2. Unknown question_id -> 404
    with pytest.raises(HTTPException) as ei:
        _run(tts_router.text_to_speech(tts_router.TTSRequest(question_id="12121212-1212-4121-8121-121212121212"), authorization="Bearer x"))
    assert ei.value.status_code == 404

    # 3. Other user's session question -> 404 (IDOR blocked)
    with pytest.raises(HTTPException) as ei:
        _run(tts_router.text_to_speech(tts_router.TTSRequest(question_id="aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), authorization="Bearer x"))
    assert ei.value.status_code == 404

    # 4. Valid question_id with mismatched client text -> 422
    with pytest.raises(HTTPException) as ei:
        _run(tts_router.text_to_speech(tts_router.TTSRequest(question_id=QUESTION_ID, text="Injected text"), authorization="Bearer x"))
    assert ei.value.status_code == 422
    assert ei.value.detail["error_code"] == "tts_text_mismatch"
    assert synth_calls == []

    # 5. Valid question_id without client text synthesizes DB question_text
    resp = _run(tts_router.text_to_speech(tts_router.TTSRequest(question_id=QUESTION_ID), authorization="Bearer x"))
    assert resp.status_code == 200
    assert synth_calls == [("What do you do in your free time?", "nova")]

    # 6. Active topic_questions row also works sessionless
    resp2 = _run(tts_router.text_to_speech(tts_router.TTSRequest(question_id=TOPIC_Q_ID), authorization="Bearer x"))
    assert resp2.status_code == 200
    assert synth_calls[-1] == ("Describe a book you enjoyed.", "nova")
