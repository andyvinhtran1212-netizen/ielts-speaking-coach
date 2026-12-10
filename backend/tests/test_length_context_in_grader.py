"""
backend/tests/test_length_context_in_grader.py — Sprint 14.7

L8 — the length warning context must be threaded through claude_grader
into the prompt sent to the LLM. The grader prompt is the surface that
actually shapes the model's feedback; the UI banner is the user-facing
surface. Both fire from the same `(fires, context)` pair.

These tests probe `_build_user_message` directly because the full
grade_response coroutine touches the LLM + Supabase + telemetry, none
of which we want in unit tests.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from services import claude_grader                                   # noqa: E402
from services.length_warning import get_length_warning_context       # noqa: E402


def test_user_message_omits_length_context_when_arg_absent():
    """Backward compat — pre-Sprint-14.7 callers don't pass
    length_context. The prompt must look identical to before so old
    test fixtures + production telemetry rate-of-change aren't
    disturbed."""
    msg = claude_grader._build_user_message(
        question="Q",
        transcript="A",
        part=1,
        band_target=6.5,
    )
    assert "AUDIO LENGTH CONTEXT" not in msg


def test_user_message_includes_length_context_when_arg_present():
    """L8 — when get_length_warning_context returns a context string,
    it must appear in the user message under a labelled block so the
    grader sees it as separate signal from SPEAKING METRICS."""
    fires, ctx = get_length_warning_context(1, 18.0)
    assert fires is True   # sanity — picks the warning branch
    msg = claude_grader._build_user_message(
        question="Q",
        transcript="A",
        part=1,
        band_target=6.5,
        length_context=ctx,
    )
    assert "AUDIO LENGTH CONTEXT" in msg
    assert "18.0s" in msg
    assert "Part 1" in msg


def test_user_message_includes_adequate_context_when_above_soft():
    """Even at adequate length we still surface the context so the
    grader's prompt template stays deterministic (no branch missing
    in production telemetry)."""
    fires, ctx = get_length_warning_context(2, 200.0)
    assert fires is False
    msg = claude_grader._build_user_message(
        question="Q",
        transcript="A",
        part=2,
        band_target=6.5,
        length_context=ctx,
    )
    assert "AUDIO LENGTH CONTEXT" in msg
    assert "Adequate length" in msg


def test_grade_response_signature_accepts_length_context_kwarg():
    """Pin the public API surface — grading.py passes length_context
    as a kwarg. If the grader signature drops this param, the endpoint
    breaks silently (kwarg passes through **kwargs in TypeError-free
    paths)."""
    import inspect
    sig = inspect.signature(claude_grader.grade_response)
    assert "length_context" in sig.parameters
    # Default must be None so callers that don't pass it keep working.
    assert sig.parameters["length_context"].default is None


def test_part2_115s_omits_short_constraint_while_85s_warns():
    fires_115, ctx_115 = get_length_warning_context(2, 115.0)
    fires_85, ctx_85 = get_length_warning_context(2, 85.0)
    assert fires_115 is False
    assert fires_85 is True

    msg_115 = claude_grader._build_user_message(
        question="Describe a memorable trip",
        transcript="Last summer I went to Da Lat with my friends.",
        part=2,
        duration_seconds=115.0,
        word_count=220,
        length_context=ctx_115,
    )
    msg_85 = claude_grader._build_user_message(
        question="Describe a memorable trip",
        transcript="Last summer I went to Da Lat with my friends.",
        part=2,
        duration_seconds=85.0,
        word_count=160,
        length_context=ctx_85,
    )
    assert "Adequate length" in msg_115
    assert "constrain" not in msg_115.lower()
    assert "Limited content may constrain achievable band" in msg_85


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,retry_first_attempt", [
    ("test", False),
    ("practice", False),
    ("test", True),
])
async def test_identical_prompt_across_target_bands_and_persists_model_prompt_version(
    monkeypatch,
    mode,
    retry_first_attempt,
):
    import json
    from services.grading_orchestrator import GradingOrchestrator
    from services.grading_providers.base import AbstractGradingProvider

    seen_prompts: list[str] = []
    if mode == "practice":
        valid_payload = json.dumps({
            "grammar_issues": [],
            "vocabulary_issues": [],
            "pronunciation_issues": [],
            "corrections": [],
            "strengths": ["Clear ideas"],
            "sample_answer": "I visited Da Lat last summer with close friends.",
            "overall_band": 6.5,
        })
    else:
        valid_payload = json.dumps({
            "band_fc": 6.5,
            "band_lr": 6.5,
            "band_gra": 6.0,
            "overall_band": 6.5,
            "fc_feedback": "Clear flow with minor pauses.",
            "lr_feedback": "Appropriate topic vocabulary.",
            "gra_feedback": "Uses complex sentences with occasional slips.",
            "strengths": ["Clear ideas"],
            "improvements": ["Expand examples"],
            "improved_response": "I visited Da Lat last summer with close friends.",
        })

    attempt_state = {"count": 0}

    class _FakeProvider(AbstractGradingProvider):
        provider_name = "claude_haiku"
        model = "claude-haiku-4-5-20251001"

        async def invoke(self, system_prompt: str, user_message: str, **kwargs) -> str:
            seen_prompts.append(f"{system_prompt}\n---\n{user_message}")
            attempt_state["count"] += 1
            if retry_first_attempt and attempt_state["count"] % 2 == 1:
                return '{"band_fc": 6.5'
            return valid_payload

    monkeypatch.setattr(
        claude_grader,
        "_get_orchestrator",
        lambda: GradingOrchestrator({"claude_haiku": _FakeProvider()}),
    )
    monkeypatch.setattr(claude_grader, "_get_client", lambda: None)

    fires, ctx = get_length_warning_context(2, 115.0)
    assert fires is False

    res_low = await claude_grader.grade_response(
        question="Describe a trip you enjoyed.",
        transcript="I visited Da Lat last summer with close friends.",
        part=2,
        band_target=6.0,
        mode=mode,
        duration_seconds=115.0,
        word_count=200,
        length_context=ctx,
    )
    res_high = await claude_grader.grade_response(
        question="Describe a trip you enjoyed.",
        transcript="I visited Da Lat last summer with close friends.",
        part=2,
        band_target=8.0,
        mode=mode,
        duration_seconds=115.0,
        word_count=200,
        length_context=ctx,
    )

    if retry_first_attempt:
        assert len(seen_prompts) == 4
        assert seen_prompts[0] == seen_prompts[2]
        assert seen_prompts[1] == seen_prompts[3]
    else:
        assert len(seen_prompts) == 2
        assert seen_prompts[0] == seen_prompts[1]
    assert all("target band" not in prompt.lower() for prompt in seen_prompts)
    assert res_low["model_used"] == "claude-haiku-4-5-20251001"
    assert res_low["prompt_version"] == claude_grader.GRADING_PROMPT_VERSION
    assert res_high["model_used"] == "claude-haiku-4-5-20251001"
    assert res_high["prompt_version"] == claude_grader.GRADING_PROMPT_VERSION


@pytest.mark.asyncio
async def test_endpoint_fallback_persists_winning_model_and_skips_target_band(monkeypatch):
    """Real endpoint test (0 paid AI calls): primary provider fails -> fallback
    provider wins; verify the winning model_used + prompt_version land in BOTH
    responses.feedback DB row and HTTP response, 115s Part 2 omits warning, and
    users.target_band is never queried."""
    import json
    from io import BytesIO
    from types import SimpleNamespace
    from unittest.mock import AsyncMock, MagicMock
    from uuid import uuid4

    from fastapi import UploadFile
    from routers import grading as grading_router
    from services import grading_orchestrator
    from services.grading_orchestrator import GradingOrchestrator
    from services.grading_providers.base import AbstractGradingProvider
    from services.grading_providers.errors import RetryableError
    from test_admin_speaking_sessions import _DB

    session_id = str(uuid4())
    user_id = str(uuid4())
    question_id = str(uuid4())
    session = {
        "id": session_id,
        "user_id": user_id,
        "part": 2,
        "mode": "test_part",
        "status": "in_progress",
        "full_test_attempt_id": None,
        "renderer_affinity": "next",
        "resume_expires_at": "2099-01-01T00:00:00Z",
    }
    question = {
        "id": question_id,
        "session_id": session_id,
        "question_text": "Describe a trip you enjoyed.",
    }
    user_row = {"id": user_id, "target_band": 8.5}

    base_db = _DB(sessions=[session], questions=[question], users=[user_row], responses=[])
    queried_tables: list[str] = []

    class _TrackingTable:
        def __init__(self, inner_query, base, table_name):
            self._inner = inner_query
            self._base = base
            self._table = table_name
            self._insert_payload = None

        def insert(self, payload):
            self._insert_payload = dict(payload)
            return self

        def execute(self):
            if self._insert_payload is not None and self._table == "responses":
                saved_row = {"id": str(uuid4()), **self._insert_payload}
                self._base.responses.append(saved_row)
                return SimpleNamespace(data=[dict(saved_row)])
            return self._inner.execute()

        def __getattr__(self, attr):
            val = getattr(self._inner, attr)
            if callable(val):
                def _wrapped(*args, **kwargs):
                    out = val(*args, **kwargs)
                    return self if out is self._inner else out
                return _wrapped
            return val

    class _TrackingDB:
        def __init__(self, inner):
            self._inner = inner
            self.storage = MagicMock()

        def table(self, name: str):
            queried_tables.append(name)
            return _TrackingTable(self._inner.table(name), self._inner, name)

    db = _TrackingDB(base_db)

    async def fake_aexecute(builder):
        return builder(db).execute()

    monkeypatch.setattr(grading_router, "supabase_admin", db)
    monkeypatch.setattr(grading_router, "aexecute", fake_aexecute)
    monkeypatch.setattr(grading_router, "get_supabase_user", AsyncMock(return_value={"id": user_id}))
    monkeypatch.setattr(grading_router, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(grading_router, "require_resume_active", lambda *_a: None)
    monkeypatch.setattr(grading_router, "bind_owned_attempt", lambda *_a: None)
    monkeypatch.setattr(grading_router, "enforce_grading_rate_limit", lambda *_a: None)
    monkeypatch.setattr(grading_router, "record_grading_attempt", lambda *_a: None)
    monkeypatch.setattr(grading_router, "log_fallback_events", lambda **_k: None)
    monkeypatch.setattr(grading_router.ai_usage_logger, "log_whisper_async", AsyncMock())
    monkeypatch.setattr(grading_router, "_record_progress_mark", lambda *_a: None)
    monkeypatch.setattr(grading_router.runtime_flags, "is_enabled", lambda *_a, **_k: False)
    monkeypatch.setattr(
        grading_router,
        "transcribe_from_bytes",
        AsyncMock(return_value={
            "transcript": "I visited Da Lat last summer with close friends and enjoyed cool weather.",
            "duration_seconds": 115.0,
            "confidence": 0.94,
            "segments": [],
        }),
    )
    monkeypatch.setattr(
        grading_router,
        "get_judge",
        lambda: SimpleNamespace(judge=AsyncMock(return_value=None)),
    )
    monkeypatch.setattr(
        grading_router,
        "get_grammar_check_service",
        lambda: SimpleNamespace(check=AsyncMock(return_value=None)),
    )
    monkeypatch.setattr(grading_router.azure_pronunciation, "assess_pronunciation", AsyncMock(return_value=None))

    provider_calls: list[str] = []
    captured_prompts: list[str] = []
    valid_payload = json.dumps({
        "band_fc": 6.5,
        "band_lr": 6.5,
        "band_gra": 6.0,
        "overall_band": 6.5,
        "fc_feedback": "Clear flow with minor pauses.",
        "lr_feedback": "Appropriate topic vocabulary.",
        "gra_feedback": "Uses complex sentences with occasional slips.",
        "strengths": ["Clear ideas"],
        "improvements": ["Expand examples"],
        "improved_response": "I visited Da Lat last summer with close friends.",
    })

    class _FailingPrimary(AbstractGradingProvider):
        provider_name = "claude_haiku"
        model = "claude-haiku-4-5-20251001"

        async def invoke(self, system_prompt: str, user_message: str, **kwargs) -> str:
            provider_calls.append(self.provider_name)
            raise RetryableError(provider=self.provider_name, status=503)

    class _WinningFallback(AbstractGradingProvider):
        provider_name = "grading_primary"
        model_name = "gemini-3.8-flash"

        async def invoke(self, system_prompt: str, user_message: str, **kwargs) -> str:
            provider_calls.append(self.provider_name)
            captured_prompts.append(user_message)
            return valid_payload

    async def _no_sleep(_seconds):
        return None

    monkeypatch.setattr(grading_orchestrator.asyncio, "sleep", _no_sleep)
    monkeypatch.setattr(
        claude_grader,
        "grading_provider_order",
        lambda _settings: ("claude_haiku", "grading_primary"),
    )
    monkeypatch.setattr(
        claude_grader,
        "_get_orchestrator",
        lambda: GradingOrchestrator({
            "claude_haiku": _FailingPrimary(),
            "grading_primary": _WinningFallback(),
        }),
    )
    monkeypatch.setattr(claude_grader, "_get_client", lambda: None)

    payload = await grading_router.grade_response_endpoint(
        session_id,
        question_id,
        UploadFile(BytesIO(b"fake audio"), filename="a.wav"),
    )

    assert "users" not in queried_tables
    assert provider_calls == ["claude_haiku", "claude_haiku", "grading_primary"]
    assert captured_prompts and "target band" not in captured_prompts[0].lower()

    assert len(base_db.responses) == 1
    persisted_feedback = json.loads(base_db.responses[0]["feedback"])
    for surface in (persisted_feedback, payload):
        assert surface["model_used"] == "gemini-3.8-flash"
        assert surface["prompt_version"] == claude_grader.GRADING_PROMPT_VERSION
        assert surface["length_warning"] is False
        assert surface["length_soft_threshold"] == 90.0
