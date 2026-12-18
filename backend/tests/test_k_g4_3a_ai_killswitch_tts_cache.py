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
    advanced_vocab_rewrite_grader,
    advanced_vocab_service,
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
    draft_rows: list[dict] = [{"draft_text": "My saved draft essay.", "paste_events": []}]

    class _FakeDraftQuery:
        def __init__(self):
            self._is_select = False

        def select(self, *_a):
            self._is_select = True
            return self

        def eq(self, *_a): return self
        def limit(self, *_a): return self

        def delete(self):
            deleted_drafts.append("writing_drafts")
            raise AssertionError("Unexpected draft delete under AI_KILL_SWITCH")

        def execute(self):
            if not self._is_select:
                raise AssertionError("Unexpected write on writing_drafts under AI_KILL_SWITCH")
            return SimpleNamespace(data=list(draft_rows))

    class _FakeDB:
        def table(self, name):
            if name == "writing_drafts":
                return _FakeDraftQuery()
            raise AssertionError(f"Unexpected DB access on {name} under AI_KILL_SWITCH")

        def rpc(self, name, _params=None):
            raise AssertionError(f"Unexpected RPC {name} under AI_KILL_SWITCH")

    # 1. Assignment submit: stops before creating essay / deleting draft / charging credit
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

    # 1a. Saved draft matches submitted essay_text -> work_saved=True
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

    # 1b. Stale DB draft while request brings newer unsaved text -> work_saved=False
    draft_rows[:] = [{"draft_text": "Old saved draft v1.", "paste_events": []}]
    with pytest.raises(HTTPException) as ei:
        _run(
            writing_student_router.submit_my_assignment(
                ASSIGNMENT_ID,
                body=SimpleNamespace(request_id="req-1b", essay_text="Unsaved newer text v2."),
                background_tasks=SimpleNamespace(add_task=lambda *_a, **_k: None),
                student={"id": STUDENT_ID, "user_id": USER_ID},
            )
        )
    _assert_paused_503(ei.value, expect_work_saved=False)

    # 1c. Missing DB draft while request brings new text -> work_saved=False
    draft_rows[:] = []
    with pytest.raises(HTTPException) as ei:
        _run(
            writing_student_router.submit_my_assignment(
                ASSIGNMENT_ID,
                body=SimpleNamespace(request_id="req-1c", essay_text="Brand new unsaved essay."),
                background_tasks=SimpleNamespace(add_task=lambda *_a, **_k: None),
                student={"id": STUDENT_ID, "user_id": USER_ID},
            )
        )
    _assert_paused_503(ei.value, expect_work_saved=False)

    # 2. Self-practice submit: stops before fn_writing_self_practice_reserve
    self_practice_session = {"id": SESSION_ID, "status": "draft", "prompt_id": "p1", "draft_text": "My draft"}
    monkeypatch.setattr(writing_self_practice, "_require_enabled_and_eligible_sync", lambda _u: {"id": STUDENT_ID})
    monkeypatch.setattr(writing_self_practice, "_load_owned_session", lambda _s, _st: dict(self_practice_session))
    monkeypatch.setattr(
        writing_self_practice,
        "_validate_prompt_for_self_practice",
        lambda *_a, **_k: {"id": "p1", "task_type": "task2", "prompt_text": "Discuss..."},
    )
    monkeypatch.setattr(writing_self_practice, "detect_flags", lambda _t: [])
    monkeypatch.setattr(writing_self_practice, "supabase_admin", _FakeDB())

    # 2a. Saved draft matches request -> work_saved=True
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

    # 2b. Empty/stale self-practice draft while request carries unsaved text -> work_saved=False
    self_practice_session["draft_text"] = "Old draft v1"
    with pytest.raises(HTTPException) as ei:
        _run(
            writing_self_practice.submit_session(
                {"id": USER_ID, "email": "a@example.com"},
                SESSION_ID,
                essay_text_in="Updated unsaved self-practice text",
                request_id="req-2b",
            )
        )
    _assert_paused_503(ei.value, expect_work_saved=False)

    self_practice_session["draft_text"] = ""
    with pytest.raises(HTTPException) as ei:
        _run(
            writing_self_practice.submit_session(
                {"id": USER_ID, "email": "a@example.com"},
                SESSION_ID,
                essay_text_in="Unsaved text with no DB draft",
                request_id="req-2c",
            )
        )
    _assert_paused_503(ei.value, expect_work_saved=False)


def test_kill_switch_blocks_advanced_vocab_rewrite_before_claiming_attempt_and_blocks_grading(monkeypatch):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")

    # Direct grader paths block both Claude-first and Gemini-only calls.
    items = [{"item_id": "rw-01", "prompt": "Rewrite", "answer": "My answer."}]
    with pytest.raises(HTTPException) as ei:
        _run(advanced_vocab_rewrite_grader.grade_rewrites(items, user_id=USER_ID))
    _assert_paused_503(ei.value, expect_work_saved=True)
    with pytest.raises(HTTPException) as ei:
        _run(advanced_vocab_rewrite_grader._grade_gemini(items, "[]", user_id=USER_ID))
    _assert_paused_503(ei.value, expect_work_saved=True)

    prompts = [{"item_id": f"rw-{i:02d}", "prompt": f"P{i}"} for i in range(1, 21)]
    answers = {f"rw-{i:02d}": f"Answer {i}." for i in range(1, 21)}
    rows: list[dict] = []

    class _Query:
        def __init__(self, data):
            self._data = data

        def update(self, patch):
            if rows:
                rows[0].update(patch)
            self._data = [dict(rows[0])] if rows else []
            return self

        def eq(self, *_a): return self

        def execute(self):
            return SimpleNamespace(data=self._data)

    class _Admin:
        def rpc(self, name, params):
            assert name == "claim_advanced_vocab_rewrite_submission"
            if rows:
                return _Query({"should_grade": False, "submission": rows[0]})
            sub = {
                "id": "sub-1",
                "bank_id": params["p_bank_id"],
                "user_id": params["p_user_id"],
                "class_assignment_item_id": params["p_item_id"],
                "answers": params["p_answers"],
                "status": "processing",
                "content_snapshot": params["p_content_snapshot"],
                "prompt_version": params["p_prompt_version"],
            }
            rows.append(sub)
            return _Query({"should_grade": True, "submission": sub})

        def table(self, _name):
            return _Query(rows)

    monkeypatch.setattr(
        advanced_vocab_service,
        "_assigned_lesson",
        lambda **_kw: ({}, {}, {"lesson_id": "ADV-T01", "provenance": {"content_checksum": "sum"}}),
    )
    monkeypatch.setattr(advanced_vocab_service, "_require_section", lambda *_a, **_kw: None)
    monkeypatch.setattr(
        advanced_vocab_service,
        "controlled_rewrite_parts",
        lambda _lesson: {"prompts": prompts, "solutions": [{"text": "Key"}]},
    )
    monkeypatch.setattr(advanced_vocab_service, "_rewrite_submission", lambda _iid: rows[0] if rows else None)
    monkeypatch.setattr(advanced_vocab_service, "_upsert_stage", lambda **_kw: {})
    monkeypatch.setattr(advanced_vocab_service, "_progress", lambda _iid: {"completed_stages": ["controlled_rewrite"]})
    monkeypatch.setattr(advanced_vocab_service, "_admin", lambda: _Admin())

    # While AI_KILL_SWITCH=on, must refuse with 503 BEFORE claiming a processing slot!
    with pytest.raises(HTTPException) as ei:
        _run(
            advanced_vocab_service.complete_controlled_rewrite(
                user_id=USER_ID, bank_id="bank-1", item_id="item-1", answers=answers,
            )
        )
    _assert_paused_503(ei.value, expect_work_saved=False)
    assert rows == []

    # Once switch turns OFF, student can resubmit and complete normally!
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    async def _fake_grade(grade_items, *, user_id=None):
        return (
            {
                "results": [
                    {"item_id": r["item_id"], "corrected": r["answer"], "grammar_notes": [], "style_note": "OK", "target_usage_note": "OK", "ok": True}
                    for r in grade_items
                ],
                "overall": {"strengths": ["OK"], "focus": []},
            },
            "gemini-test",
            None,
        )
    monkeypatch.setattr(advanced_vocab_rewrite_grader, "grade_rewrites", _fake_grade)

    res = _run(
        advanced_vocab_service.complete_controlled_rewrite(
            user_id=USER_ID, bank_id="bank-1", item_id="item-1", answers=answers,
        )
    )
    assert res["submission"]["status"] == "completed"


def test_kill_switch_blocks_speaking_grade_endpoint_with_work_saved_false(monkeypatch):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")

    async def _fake_aexecute(fn):
        class _DB:
            def table(self, name):
                if name == "sessions":
                    return SimpleNamespace(
                        select=lambda *_a: SimpleNamespace(
                            eq=lambda *_a: SimpleNamespace(
                                eq=lambda *_a: SimpleNamespace(
                                    limit=lambda *_a: SimpleNamespace(
                                        execute=lambda: SimpleNamespace(
                                            data=[{"id": SESSION_ID, "user_id": USER_ID, "mode": "test_full", "part": 1, "status": "active", "sitting_id": None, "started_at": None, "resume_expires_at": None, "full_test_attempt_id": "att-1", "renderer_affinity": "next", "class_assignment_item_id": None}]
                                        )
                                    )
                                )
                            )
                        )
                    )
                if name == "questions":
                    return SimpleNamespace(
                        select=lambda *_a: SimpleNamespace(
                            eq=lambda *_a: SimpleNamespace(
                                eq=lambda *_a: SimpleNamespace(
                                    limit=lambda *_a: SimpleNamespace(
                                        execute=lambda: SimpleNamespace(
                                            data=[{"id": QUESTION_ID, "session_id": SESSION_ID, "part": 1, "question_text": "Tell me about your hometown."}]
                                        )
                                    )
                                )
                            )
                        )
                    )
                raise AssertionError(f"Unexpected DB access on {name}")
        return fn(_DB()).execute()

    monkeypatch.setattr(grading_router, "aexecute", _fake_aexecute)
    monkeypatch.setattr(grading_router, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(grading_router, "require_resume_active", lambda *_a: None)
    monkeypatch.setattr(grading_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(grading_router.credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
    monkeypatch.setattr(grading_router, "bind_owned_attempt", lambda *_a: None)
    monkeypatch.setattr(grading_router, "refuse_if_class_session_archived", AsyncMock())
    monkeypatch.setattr(grading_router, "_reserve_speaking_credit", AsyncMock(side_effect=AssertionError("credit reserve must not run")))
    monkeypatch.setattr(grading_router, "transcribe_from_bytes", AsyncMock(side_effect=AssertionError("Whisper must not run")))

    upload = SimpleNamespace(
        filename="answer.webm",
        content_type="audio/webm",
        read=AsyncMock(return_value=b"fake-audio-bytes"),
    )
    with pytest.raises(HTTPException) as ei:
        _run(grading_router.grade_response_endpoint(SESSION_ID, QUESTION_ID, audio_file=upload, authorization="Bearer t"))
    _assert_paused_503(ei.value, expect_work_saved=False)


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
    monkeypatch.setattr(essay_service, "get_band_trajectory", lambda _s, **_kw: None)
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

    band_updates: list[str] = []

    def _sync_bands(sid):
        band_updates.append(sid)
        s_rows = [r for r in state["responses"] if r.get("session_id") == sid]
        expected = pron_router._expected_session_bands(s_rows)
        for sess in state["sessions"]:
            if sess["id"] == sid:
                sess["band_p"] = expected["band_p"]
                sess["overall_band"] = expected["overall_band"]

    monkeypatch.setattr(pron_router, "supabase_admin", db)
    monkeypatch.setattr(pron_router, "get_supabase_user", _user)
    monkeypatch.setattr(pron_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(pron_router, "_download_audio_bytes", _download)
    monkeypatch.setattr(pron_router, "extract_audio_segment", lambda *_a: b"trimmed-wav")
    monkeypatch.setattr(pron_router.azure_pronunciation, "assess_pronunciation", _assess)
    monkeypatch.setattr(pron_router, "update_session_bands", _sync_bands)

    first = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert len(azure_calls) == 3
    assert len(download_calls) == 3
    assert first["samples_assessed"] == 3
    assert first["overall_pron_score"] == 82.0
    assert band_updates == [SESSION_ID]

    # Flip AI_KILL_SWITCH on and call again: pure cache HIT returns stored result with 0 Azure calls & 0 writes!
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    writes_before = len(state["writes"])
    second = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert len(azure_calls) == 3
    assert len(download_calls) == 3
    assert len(state["writes"]) == writes_before
    assert band_updates == [SESSION_ID]
    assert second["samples_assessed"] == 3
    assert second["overall_pron_score"] == 82.0
    assert second["final_band_p"] == first["final_band_p"]
    assert second["samples"]["part1"]["response_id"] == "r1"
    assert second["samples"]["part1"]["words"][0]["word"] == "hello"


def test_full_pronunciation_cache_excludes_mismatched_inline_rows_and_recovers_session_bands(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    fb = json.dumps({"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})
    state = {
        "writes": [],
        "sessions": [{"id": SESSION_ID, "user_id": USER_ID, "mode": "test_full", "status": "completed", "class_assignment_item_id": None, "overall_band": 6.0, "band_p": 6.0}],
        "questions": [{"id": "q1", "part": 1}, {"id": "q2", "part": 2}, {"id": "q3", "part": 3}],
        "responses": [
            # Part 1: inline completed on full recording matches Full Test Part 1 (no segment cut).
            {
                "id": "r1", "session_id": SESSION_ID, "question_id": "q1",
                "audio_storage_path": "p/1.webm", "audio_url": None, "duration_seconds": 18.0,
                "feedback": fb, "overall_band": 6.0, "transcript_reliability": "high",
                "pronunciation_status": "completed", "pronunciation_score": 78.0,
                "pronunciation_fluency": 78.0, "pronunciation_accuracy": 78.0, "pronunciation_completeness": 78.0,
                "pronunciation_sample_scope": "full", "pronunciation_sample_start_s": None, "pronunciation_sample_end_s": None,
                "pronunciation_payload": json.dumps({"NBest": [{"PronScore": 78.0, "FluencyScore": 78.0, "AccuracyScore": 78.0, "CompletenessScore": 78.0, "Words": []}]}),
            },
            # Part 2: inline completed on 41–71s (NOT Full Test 10–45s!) -> MUST NOT reuse or mislabel as 10–45s.
            {
                "id": "r2", "session_id": SESSION_ID, "question_id": "q2",
                "audio_storage_path": "p/2.webm", "audio_url": None, "duration_seconds": 90.0,
                "feedback": fb, "overall_band": 6.0, "transcript_reliability": "high",
                "pronunciation_status": "completed", "pronunciation_score": 55.0,
                "pronunciation_fluency": 55.0, "pronunciation_accuracy": 55.0, "pronunciation_completeness": 55.0,
                "pronunciation_sample_scope": "segment", "pronunciation_sample_start_s": 41.0, "pronunciation_sample_end_s": 71.0,
                "pronunciation_payload": json.dumps({"NBest": [{"PronScore": 55.0, "FluencyScore": 55.0, "AccuracyScore": 55.0, "CompletenessScore": 55.0, "Words": []}]}),
            },
            # Part 3: inline completed without scope / sample_meta -> MUST NOT reuse with guessed boundaries.
            {
                "id": "r3", "session_id": SESSION_ID, "question_id": "q3",
                "audio_storage_path": "p/3.webm", "audio_url": None, "duration_seconds": 22.0,
                "feedback": fb, "overall_band": 6.0, "transcript_reliability": "high",
                "pronunciation_status": "completed", "pronunciation_score": 70.0,
                "pronunciation_fluency": 70.0, "pronunciation_accuracy": 70.0, "pronunciation_completeness": 70.0,
                "pronunciation_sample_scope": None, "pronunciation_sample_start_s": None, "pronunciation_sample_end_s": None,
                "pronunciation_payload": json.dumps({"NBest": [{"PronScore": 70.0, "FluencyScore": 70.0, "AccuracyScore": 70.0, "CompletenessScore": 70.0, "Words": []}]}),
            },
        ],
    }

    azure_calls: list[str] = []

    async def _assess(**kwargs):
        azure_calls.append(kwargs["usage_resource_id"])
        return {
            "pronunciation_score": 86.0, "fluency_score": 85.0, "accuracy_score": 87.0,
            "completeness_score": 86.0, "prosody_score": 84.0, "short_summary": [], "words": [],
            "raw_payload": {"NBest": [{"PronScore": 86.0, "FluencyScore": 85.0, "AccuracyScore": 87.0, "CompletenessScore": 86.0, "Words": []}]},
        }

    band_attempts = {"count": 0}

    def _flaky_update_bands(sid):
        band_attempts["count"] += 1
        if band_attempts["count"] == 1:
            raise RuntimeError("transient session band write failure")
        s_rows = [r for r in state["responses"] if r.get("session_id") == sid]
        expected = pron_router._expected_session_bands(s_rows)
        for sess in state["sessions"]:
            if sess["id"] == sid:
                sess["band_p"] = expected["band_p"]
                sess["overall_band"] = expected["overall_band"]

    monkeypatch.setattr(pron_router, "supabase_admin", _MemPronDB(state))
    monkeypatch.setattr(pron_router, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(pron_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(pron_router, "_download_audio_bytes", AsyncMock(return_value=(b"audio", "audio/webm")))
    monkeypatch.setattr(pron_router, "extract_audio_segment", lambda *_a: b"trimmed-wav")
    monkeypatch.setattr(pron_router.azure_pronunciation, "assess_pronunciation", _assess)
    monkeypatch.setattr(pron_router, "update_session_bands", _flaky_update_bands)

    # Under AI_KILL_SWITCH=on, incompatible inline r2 (41-71s) and unverified r3 must NOT masquerade as Full Test caches -> 503.
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    with pytest.raises(HTTPException) as ei:
        _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    _assert_paused_503(ei.value, expect_work_saved=False)
    assert azure_calls == []
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)

    # First call: r1 matches inline 'full' (cached with real None start/end); r2 (41-71s != 10-45s) & r3 (unknown) run Azure.
    # update_session_bands fails non-fatally on attempt 1, leaving sessions.band_p=6.0 stale.
    first = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert azure_calls == ["r2", "r3"]
    assert first["samples"]["part1"]["audio_start_s"] is None
    assert first["samples"]["part1"]["audio_end_s"] is None
    assert first["samples"]["part2"]["audio_start_s"] == 10.0
    assert first["samples"]["part2"]["audio_end_s"] == 45.0
    r2_meta = json.loads(state["responses"][1]["pronunciation_payload"])["sample_meta"]
    assert r2_meta["assessed_scope"] == "segment"
    assert state["sessions"][0]["band_p"] == 6.0  # still stale after transient failure

    # Second call (now all 3 parts cached, even under AI_KILL_SWITCH=on):
    # detects stale session aggregate & retries update_session_bands -> self-heals!
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    second = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert azure_calls == ["r2", "r3"]
    assert band_attempts["count"] == 2
    assert state["sessions"][0]["band_p"] == 6.5
    assert state["sessions"][0]["band_p"] == first["final_band_p"]
    assert second["samples"]["part2"]["audio_start_s"] == 10.0
    assert second["samples"]["part2"]["audio_end_s"] == 45.0
    assert second["overall_band"] == state["sessions"][0]["overall_band"]

    # Third call: now fully synced -> 0 Azure calls & 0 update_session_bands calls!
    third = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert band_attempts["count"] == 2
    assert third["samples"]["part2"]["audio_start_s"] == 10.0
    assert third["samples"]["part2"]["audio_end_s"] == 45.0


def test_full_pronunciation_fallback_full_audio_never_reports_slice_bounds(monkeypatch):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    fb = json.dumps({"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})
    state = {
        "writes": [],
        "sessions": [{"id": SESSION_ID, "user_id": USER_ID, "mode": "test_full", "status": "completed", "class_assignment_item_id": None, "overall_band": 6.0, "band_p": 6.0}],
        "questions": [{"id": "q2", "part": 2}],
        "responses": [
            {"id": "r2", "session_id": SESSION_ID, "question_id": "q2", "audio_storage_path": "p/2.webm", "audio_url": None, "duration_seconds": 90.0, "feedback": fb, "overall_band": 6.0, "transcript_reliability": "high"},
        ],
    }
    azure_calls: list[dict] = []

    async def _assess(**kwargs):
        azure_calls.append({"rid": kwargs["usage_resource_id"], "seconds": kwargs["audio_seconds"]})
        return {
            "pronunciation_score": 80.0, "fluency_score": 80.0, "accuracy_score": 80.0,
            "completeness_score": 80.0, "prosody_score": 80.0, "short_summary": [], "words": [],
            "raw_payload": {"NBest": [{"PronScore": 80.0, "FluencyScore": 80.0, "AccuracyScore": 80.0, "CompletenessScore": 80.0, "Words": []}]},
        }

    def _sync_bands(sid):
        expected = pron_router._expected_session_bands([r for r in state["responses"] if r.get("session_id") == sid])
        state["sessions"][0]["band_p"] = expected["band_p"]
        state["sessions"][0]["overall_band"] = expected["overall_band"]

    monkeypatch.setattr(pron_router, "supabase_admin", _MemPronDB(state))
    monkeypatch.setattr(pron_router, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(pron_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(pron_router, "_download_audio_bytes", AsyncMock(return_value=(b"orig-webm", "audio/webm")))
    # Simulate ffmpeg extraction failure: extract_audio_segment falls back to original bytes unchanged.
    monkeypatch.setattr(pron_router, "extract_audio_segment", lambda audio, *_a: audio)
    monkeypatch.setattr(pron_router.azure_pronunciation, "assess_pronunciation", _assess)
    monkeypatch.setattr(pron_router, "update_session_bands", _sync_bands)

    first = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert len(azure_calls) == 1
    assert azure_calls[0]["seconds"] == 90.0
    assert first["samples"]["part2"]["audio_start_s"] is None
    assert first["samples"]["part2"]["audio_end_s"] is None
    assert "10s" not in first["samples"]["part2"]["selection_reason"]
    meta = json.loads(state["responses"][0]["pronunciation_payload"])["sample_meta"]
    assert meta["assessed_scope"] == "full"
    assert meta["audio_start_s"] is None
    assert meta["audio_end_s"] is None

    # Repeat call under AI_KILL_SWITCH=on must reuse cache with 0 Azure calls and still omit slice bounds.
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    second = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert len(azure_calls) == 1
    assert second["samples"]["part2"]["audio_start_s"] is None
    assert second["samples"]["part2"]["audio_end_s"] is None
    assert "10s" not in second["samples"]["part2"]["selection_reason"]


@pytest.mark.parametrize(
    "inline_cols",
    [
        {"pronunciation_sample_scope": None, "pronunciation_sample_start_s": None, "pronunciation_sample_end_s": None},
        {"pronunciation_sample_scope": "segment", "pronunciation_sample_start_s": 41.0, "pronunciation_sample_end_s": 71.0},
    ],
)
def test_full_pronunciation_legacy_cache_without_assessed_scope_omits_unverified_bounds(monkeypatch, inline_cols):
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    fb = json.dumps({"band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})
    state = {
        "writes": [],
        "sessions": [{"id": SESSION_ID, "user_id": USER_ID, "mode": "test_full", "status": "completed", "class_assignment_item_id": None, "overall_band": 6.0, "band_p": 6.5}],
        "questions": [{"id": "q2", "part": 2}],
        "responses": [
            {
                "id": "r2", "session_id": SESSION_ID, "question_id": "q2",
                "audio_storage_path": "p/2.webm", "audio_url": None, "duration_seconds": 90.0,
                "feedback": fb, "overall_band": 6.0, "final_band_p": 6.5, "transcript_reliability": "high",
                "pronunciation_status": "completed", "pronunciation_score": 80.0,
                "pronunciation_fluency": 80.0, "pronunciation_accuracy": 80.0, "pronunciation_completeness": 80.0,
                **inline_cols,
                "pronunciation_payload": json.dumps({
                    "NBest": [{"PronScore": 80.0, "FluencyScore": 80.0, "AccuracyScore": 80.0, "CompletenessScore": 80.0, "Words": []}],
                    "sample_meta": {"full_test_sample": True, "part": 2, "selection_reason": "Segment 10s–45s", "audio_start_s": 10.0, "audio_end_s": 45.0},
                }),
            },
        ],
    }

    monkeypatch.setattr(pron_router, "supabase_admin", _MemPronDB(state))
    monkeypatch.setattr(pron_router, "get_supabase_user", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(pron_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(pron_router.azure_pronunciation, "assess_pronunciation", AsyncMock(side_effect=AssertionError("0 Azure calls expected")))
    monkeypatch.setattr(pron_router, "update_session_bands", lambda *_a: None)

    cached = _run(pron_router.assess_full_test_pronunciation(SESSION_ID, authorization="Bearer t"))
    assert cached["samples"]["part2"]["audio_start_s"] is None
    assert cached["samples"]["part2"]["audio_end_s"] is None
    assert cached["samples"]["part2"]["selection_reason"] == "Cached full-test pronunciation"


def test_load_full_test_responses_falls_back_when_mig_502_columns_missing(monkeypatch):
    selected_queries: list[str] = []

    class _FallbackDB:
        def table(self, name):
            assert name == "responses"

            class _Q:
                def select(self, cols):
                    self._cols = cols
                    return self

                def in_(self, _col, _vals):
                    return self

                def execute(self):
                    selected_queries.append(self._cols)
                    if "pronunciation_sample_scope" in self._cols:
                        raise RuntimeError("column responses.pronunciation_sample_scope does not exist")
                    return SimpleNamespace(data=[{"id": "r1"}])

            return _Q()

    monkeypatch.setattr(pron_router, "supabase_admin", _FallbackDB())
    rows = pron_router._load_full_test_responses([SESSION_ID])
    assert rows == [{"id": "r1"}]
    assert len(selected_queries) == 2
    assert "pronunciation_sample_scope" in selected_queries[0]
    assert "pronunciation_sample_scope" not in selected_queries[1]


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
    assert synth_calls == [("What do you do in your free time?", "marin")]

    # 6. Active topic_questions row also works sessionless
    resp2 = _run(tts_router.text_to_speech(tts_router.TTSRequest(question_id=TOPIC_Q_ID), authorization="Bearer x"))
    assert resp2.status_code == 200
    assert synth_calls[-1] == ("Describe a book you enjoyed.", "marin")
