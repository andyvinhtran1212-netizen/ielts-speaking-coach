"""AI_KILL_SWITCH chặn cả hai đường sinh nội dung theo lô, và giữ các lô đã trả tiền."""

import json
from types import SimpleNamespace

import pytest

from services import d1_content_gen, vocab_enrichment

WORDS = [f"word{i}" for i in range(20)]


def _model(module, monkeypatch, after_call=lambda: None):
    calls = []

    def generate(prompt, **_kw):
        calls.append(prompt)
        after_call()
        words = [line[2:] for line in prompt.splitlines() if line.startswith("- ")]
        return SimpleNamespace(text=json.dumps({"exercises": [{"w": w} for w in words],
                                                "items": [{"headword": w} for w in words]}))
    monkeypatch.setattr(module.genai, "GenerativeModel", lambda **_kw: SimpleNamespace(generate_content=generate))
    monkeypatch.setattr(module.ai_usage_logger, "log_gemini_response", lambda *_a, **_k: None)
    monkeypatch.setattr(d1_content_gen, "_validate_d1_payload", lambda item: item)
    monkeypatch.setattr(vocab_enrichment, "_validate_item", lambda item, _valid: item)
    return calls


CASES = [(d1_content_gen, "generate_d1_exercises", "GeminiBatchError"),
         (vocab_enrichment, "enrich_vocabulary_batch", "VocabEnrichmentError")]


@pytest.mark.parametrize("module,run,error", CASES)
def test_switch_on_makes_no_call(monkeypatch, module, run, error):
    calls = _model(module, monkeypatch)
    monkeypatch.setenv("AI_KILL_SWITCH", "on")
    with pytest.raises(getattr(module, error), match="AI_KILL_SWITCH"):
        getattr(module, run)(WORDS)
    assert calls == []


@pytest.mark.parametrize("module,run,error", CASES)
def test_switch_turned_on_midway_keeps_the_paid_chunk(monkeypatch, module, run, error):
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    calls = _model(module, monkeypatch, lambda: monkeypatch.setenv("AI_KILL_SWITCH", "on"))
    assert len(getattr(module, run)(WORDS)) == 10
    assert len(calls) == 1
