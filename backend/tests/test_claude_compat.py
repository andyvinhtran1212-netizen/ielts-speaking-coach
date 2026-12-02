from types import SimpleNamespace

import pytest

from services.claude_compat import json_request_kwargs, response_text


def test_haiku55_omits_rejected_sampling_and_leaves_room_for_new_tokenizer():
    request = json_request_kwargs("claude-haiku-5-5", max_tokens=512, temperature=0.3)
    assert request == {
        "model": "claude-haiku-5-5", "max_tokens": 666,
        "extra_body": {"thinking": {"type": "disabled"}},
    }


def test_haiku45_rollback_preserves_request_budget_and_sampling():
    request = json_request_kwargs("claude-haiku-4-5-20251001", max_tokens=400, temperature=0.3)
    # anthropic>=1 removed `temperature` from messages.create(); the older model
    # still honours it when it travels in the request body.
    assert request == {
        "model": "claude-haiku-4-5-20251001", "max_tokens": 400,
        "extra_body": {"temperature": 0.3},
    }


@pytest.mark.parametrize("model", [
    "claude-haiku-4-5-20251001", "claude-haiku-5-5", "claude-sonnet-5-5",
])
def test_json_request_binds_to_the_installed_sdk_signature(model):
    """The permissive mocks elsewhere accept any kwarg; the real signature does not."""
    import inspect

    import anthropic

    real_create = anthropic.AsyncAnthropic(api_key="k").messages.create
    request = json_request_kwargs(model, max_tokens=400, temperature=0.3)
    inspect.signature(real_create).bind(
        messages=[{"role": "user", "content": "x"}], system="s", **request,
    )


def test_text_is_selected_by_type_after_thinking():
    response = SimpleNamespace(stop_reason="end_turn", content=[
        SimpleNamespace(type="thinking", thinking="private reasoning"),
        SimpleNamespace(type="text", text='{"ok":'),
        SimpleNamespace(type="text", text='true}'),
    ])
    assert response_text(response) == '{"ok":true}'


@pytest.mark.parametrize("reason", ["refusal", "max_tokens", "model_context_window_exceeded"])
def test_noncompletion_never_enters_json_parser(reason):
    with pytest.raises(ValueError):
        response_text(SimpleNamespace(stop_reason=reason, content=[SimpleNamespace(type="text", text='{"ok":true}')]))


def test_empty_or_nontext_content_has_no_answer():
    assert response_text(SimpleNamespace(content=[])) == ""
    assert response_text(SimpleNamespace(content=[SimpleNamespace(type="thinking", thinking="")])) == ""


@pytest.mark.parametrize("reason", ["refusal", "model_context_window_exceeded"])
def test_pinned_sdk_deserializes_new_stop_reasons_before_guard(reason):
    import anthropic
    import httpx2 as httpx  # anthropic>=1 is built on httpx2 and rejects httpx objects

    response = {
        "id": "msg_test", "type": "message", "role": "assistant",
        "model": "claude-haiku-5-5",
        "content": [{"type": "text", "text": "Cannot complete."}],
        "stop_reason": reason, "stop_sequence": None,
        "usage": {"input_tokens": 20, "output_tokens": 5},
    }
    # Exercise the real HTTP deserializer with the same default client options
    # as the application, rather than constructing a permissive test namespace.
    with anthropic.Anthropic(api_key="test", http_client=httpx.Client(
        transport=httpx.MockTransport(lambda request: httpx.Response(200, json=response)),
    )) as client:
        msg = client.messages.create(
            model="claude-haiku-5-5", max_tokens=20,
            messages=[{"role": "user", "content": "test"}],
        )
    assert msg.stop_reason == reason
    assert msg.usage.input_tokens == 20
    assert msg.usage.output_tokens == 5
    with pytest.raises(ValueError):
        response_text(msg)


def test_older_model_wire_body_carries_temperature_only_on_the_2023_api_version():
    """The real SDK serialises extra_body into the JSON the API sees."""
    import json

    import anthropic
    import httpx2

    seen = {}

    def handler(request):
        seen["version"] = request.headers["anthropic-version"]
        seen["body"] = json.loads(request.content)
        return httpx2.Response(200, json={
            "id": "m", "type": "message", "role": "assistant", "model": "claude-haiku-4-5-20251001",
            "content": [{"type": "text", "text": "{}"}], "stop_reason": "end_turn",
            "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1},
        })

    request = json_request_kwargs("claude-haiku-4-5-20251001", max_tokens=50, temperature=0.3)
    with anthropic.Anthropic(api_key="k", http_client=httpx2.Client(
        transport=httpx2.MockTransport(handler),
    )) as client:
        client.messages.create(messages=[{"role": "user", "content": "x"}], **request)
    assert seen["body"]["temperature"] == 0.3
    # anthropic 2.x moves to 2026-10-21, which rejects any temperature with a 400.
    assert seen["version"] == "2023-06-01"
