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
async def test_identical_prompt_across_target_bands_and_persists_model_prompt_version(monkeypatch):
    import json
    from services.grading_orchestrator import GradingOrchestrator
    from services.grading_providers.base import AbstractGradingProvider

    seen_prompts: list[str] = []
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

    class _FakeProvider(AbstractGradingProvider):
        provider_name = "claude_haiku"
        model = "claude-haiku-4-5-20251001"

        async def invoke(self, system_prompt: str, user_message: str, **kwargs) -> str:
            seen_prompts.append(f"{system_prompt}\n---\n{user_message}")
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
        mode="test",
        duration_seconds=115.0,
        word_count=200,
        length_context=ctx,
    )
    res_high = await claude_grader.grade_response(
        question="Describe a trip you enjoyed.",
        transcript="I visited Da Lat last summer with close friends.",
        part=2,
        band_target=8.0,
        mode="test",
        duration_seconds=115.0,
        word_count=200,
        length_context=ctx,
    )

    assert len(seen_prompts) == 2
    assert seen_prompts[0] == seen_prompts[1]
    assert "target band" not in seen_prompts[0].lower()
    assert res_low["model_used"] == "claude-haiku-4-5-20251001"
    assert res_low["prompt_version"] == claude_grader.GRADING_PROMPT_VERSION
    assert res_high["model_used"] == "claude-haiku-4-5-20251001"
    assert res_high["prompt_version"] == claude_grader.GRADING_PROMPT_VERSION


def test_grading_router_persists_model_used_and_prompt_version_and_skips_target_band():
    import json
    from routers import grading as grading_router

    grading_dict = {
        "band_fc": 6.5,
        "band_lr": 6.5,
        "band_gra": 6.0,
        "overall_band": 6.5,
        "fc_feedback": "Good flow",
        "lr_feedback": "Natural collocations",
        "gra_feedback": "Mostly accurate",
        "strengths": ["Clear structure"],
        "improvements": ["Use more idioms"],
        "improved_response": "Improved text",
        "model_used": "gemini-3.8-flash",
        "prompt_version": claude_grader.GRADING_PROMPT_VERSION,
    }
    signals = {
        "off_topic_verdict": None,
        "length_warning": False,
        "audio_duration_seconds": 115.0,
        "length_soft_threshold": 90.0,
        "model_used": grading_dict["model_used"],
        "prompt_version": grading_dict["prompt_version"],
    }
    blob = json.loads(grading_router._serialize_feedback(grading_dict, signals))
    assert blob["model_used"] == "gemini-3.8-flash"
    assert blob["prompt_version"] == claude_grader.GRADING_PROMPT_VERSION

    payload = grading_router._build_response_payload(
        False,
        response_id="resp-1",
        partial=False,
        transcript="hello world",
        duration_sec=115.0,
        confidence=0.95,
        assessment_confidence="high",
        score_confidence="high",
        grading={**grading_dict, "band_p": 6.5, "p_feedback": "Clear"},
        signals=signals,
    )
    assert payload["model_used"] == "gemini-3.8-flash"
    assert payload["prompt_version"] == claude_grader.GRADING_PROMPT_VERSION
    assert payload["length_warning"] is False
    assert payload["length_soft_threshold"] == 90.0
