"""H29/H35: anthropic 1.x (built on httpx2) with the SDK's own default clients.

anthropic 0.39.0 handed ``proxies=`` to httpx, which 0.28 removed, so the
Claude clients could not even be built. These tests build them the way
production does (no injected client), then run one mocked Speaking turn and one
mocked Writing turn through them. The wire is faked below httpx's transport
class, so nothing leaves the process and no AI provider is called.
"""
from __future__ import annotations

import json
from types import SimpleNamespace

import anthropic
import httpx2 as httpx  # anthropic>=1 is built on httpx2
import pytest

from services import ai_router, ai_usage_logger
from services import grading_orchestrator
from services.grading_providers.claude import ClaudeHaikuProvider, ClaudeSonnetProvider

_REPLY = '{"band": 6.5}'


def _message_json(text: str, model: str) -> dict:
    return {
        "id": "msg_1", "type": "message", "role": "assistant", "model": model,
        "content": [{"type": "text", "text": text}],
        "stop_reason": "end_turn", "stop_sequence": None,
        "usage": {"input_tokens": 12, "output_tokens": 5,
                  "cache_read_input_tokens": 0, "cache_creation_input_tokens": 0},
    }


@pytest.fixture
def wire(monkeypatch):
    """Replace the network hop of every httpx.AsyncClient; record what is sent."""
    sent: list[httpx.Request] = []

    async def handle(self, request):
        sent.append(request)
        body = json.loads(request.content)
        return httpx.Response(200, json=_message_json(_REPLY, body["model"]), request=request)

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", handle)
    return sent


@pytest.fixture
def usage_rows(monkeypatch):
    rows: list[dict] = []

    def _capture(coro):
        rows.append(dict(coro.cr_frame.f_locals.get("kwargs") or {}))
        coro.close()

    monkeypatch.setattr(ai_usage_logger, "schedule_usage_log", _capture)

    async def _log_claude(**kw):
        rows.append(kw)

    monkeypatch.setattr(ai_usage_logger, "log_claude_async", _log_claude)
    return rows


def test_claude_clients_build_with_installed_httpx():
    """The exact failure of anthropic 0.39.0 on httpx 0.28: TypeError on `proxies`."""
    assert anthropic.__version__ == "1.17.0"
    anthropic.AsyncAnthropic(api_key="k", timeout=30, max_retries=0)
    assert isinstance(ClaudeHaikuProvider(api_key="k")._client, anthropic.AsyncAnthropic)
    assert isinstance(ClaudeSonnetProvider(api_key="k")._client, anthropic.AsyncAnthropic)
    ai_router._clients.clear()
    try:
        assert isinstance(ai_router._client("k", 30.0), anthropic.AsyncAnthropic)
    finally:
        ai_router._clients.clear()


@pytest.mark.asyncio
async def test_speaking_orchestrator_grades_through_default_clients(wire, usage_rows):
    settings = SimpleNamespace(
        ANTHROPIC_API_KEY="test-key", GEMINI_API_KEY="", SPEAKING_GRADING_MODEL="",
        AI_PROVIDER_ORDER="anthropic,openai,gemini", AI_PROVIDER_ORDER_SPEAKING_GRADING="",
    )
    orchestrator = grading_orchestrator.build_default(settings)
    assert "claude_haiku" in orchestrator.providers
    assert "claude_sonnet" in orchestrator.providers
    text, events = await orchestrator.invoke("RUBRIC", "TRANSCRIPT", user_id="u1", session_id="s1")
    assert text == _REPLY
    assert [(e.provider, e.outcome) for e in events] == [("claude_haiku", "success")]
    assert len(wire) == 1
    body = json.loads(wire[0].content)
    assert body["system"][0]["text"] == "RUBRIC"
    assert body["messages"] == [{"role": "user", "content": "TRANSCRIPT"}]
    assert wire[0].headers["x-api-key"] == "test-key"
    # `temperature` travels in extra_body for older models; that is only valid
    # on API version 2023-06-01. anthropic 2.x sends 2026-10-21 (400 on any
    # sampling field), so a bump to 2.x must fail here until that is reworked.
    assert wire[0].headers["anthropic-version"] == "2023-06-01"


@pytest.mark.asyncio
async def test_speaking_primary_slot_uses_current_model_through_default_client(wire, usage_rows):
    settings = SimpleNamespace(
        ANTHROPIC_API_KEY="test-key", GEMINI_API_KEY="", SPEAKING_GRADING_MODEL="",
        AI_PROVIDER_ORDER="anthropic,openai,gemini", AI_PROVIDER_ORDER_SPEAKING_GRADING="",
        ANTHROPIC_MODEL_GRADING="", ANTHROPIC_MODEL_SPEAKING_GRADING="",
    )
    orchestrator = grading_orchestrator.build_default(settings)
    slot = orchestrator.providers.get(grading_orchestrator.ANTHROPIC_PRIMARY_SLOT)
    assert slot is not None
    text = await slot.invoke("RUBRIC", "TRANSCRIPT", user_id="u1", session_id="s1")
    assert text == _REPLY
    body = json.loads(wire[0].content)
    assert body["model"] == slot.model
    assert "temperature" not in body


@pytest.mark.asyncio
async def test_writing_attempt_goes_through_the_default_cached_client(wire, usage_rows):
    ai_router._clients.clear()
    s = SimpleNamespace(ANTHROPIC_API_KEY="test-key", ANTHROPIC_MODEL_GRADING="",
                        ANTHROPIC_MODEL_WRITING_GRADING="", ANTHROPIC_TIMEOUT_SECONDS=30.0)
    try:
        result, parsed = await ai_router.call_anthropic(
            "writing_grading", system="RUBRIC", user="ESSAY", max_tokens=64,
            operation="pass1", validate=json.loads, settings_obj=s,
        )
    finally:
        ai_router._clients.clear()
    assert parsed == {"band": 6.5}
    assert len(wire) == 1
    body = json.loads(wire[0].content)
    assert body["messages"] == [{"role": "user", "content": "ESSAY"}]
    assert body["system"][0]["text"] == "RUBRIC"
    assert result.usage["input_tokens"] == 12
