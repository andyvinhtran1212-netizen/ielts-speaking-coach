"""H103 — a missing spaCy model must be visible, not silent.

Railway builds with Railpack, which never ran the `spacy download` step in
nixpacks.toml, so ``en_core_web_sm`` was missing there and every lemma/pos
came out NULL with nothing in the logs. The model now comes from the pinned
wheel in requirements.txt; these tests pin the failure behaviour for the day
it goes missing again: one WARNING from the lemmatizer, a WARNING from the
manual-add route, and the route still saves the word (no 5xx).
"""
from __future__ import annotations

import asyncio
import logging

import pytest

from services import lemmatizer


@pytest.fixture
def no_model(monkeypatch):
    import spacy

    calls = {"n": 0}

    def _load(name, **_kw):
        calls["n"] += 1
        raise OSError(f"[E050] Can't find model '{name}'.")

    monkeypatch.setattr(spacy, "load", _load)
    monkeypatch.setattr(lemmatizer, "_nlp", None)
    monkeypatch.setattr(lemmatizer, "_load_failure_logged", False)
    return calls


def test_missing_model_logs_one_warning_and_still_raises(no_model, caplog):
    caplog.set_level(logging.WARNING, logger="services.lemmatizer")
    for _ in range(2):
        with pytest.raises(OSError):
            lemmatizer._get_nlp()
    warnings = [r for r in caplog.records if r.levelno == logging.WARNING]
    assert len(warnings) == 1
    msg = warnings[0].getMessage()
    assert "en_core_web_sm" in msg and "OSError" in msg
    assert no_model["n"] == 2  # still retried on the second call


def test_loaded_model_logs_no_warning(monkeypatch, caplog):
    pytest.importorskip("spacy")
    monkeypatch.setattr(lemmatizer, "_nlp", None)
    monkeypatch.setattr(lemmatizer, "_load_failure_logged", False)
    caplog.set_level(logging.INFO, logger="services.lemmatizer")
    try:
        lemmatizer._get_nlp()
    except Exception:
        pytest.skip("en_core_web_sm not installed")
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING]
    assert any("[lemmatizer] loaded en_core_web_sm" in r.getMessage() for r in caplog.records)
    monkeypatch.setattr(lemmatizer, "_nlp", None)


def test_manual_add_warns_and_saves_without_lemma_when_model_missing(monkeypatch, caplog):
    from routers import vocabulary_bank as vb

    async def _auth(_authorization):
        return {"id": "00000000-0000-0000-0000-0000000000a1"}

    inserted = {}

    class _Table:
        def insert(self, row):
            inserted.update(row)
            return self

        def execute(self):
            class _R:
                data = [dict(inserted, id="v1")]
            return _R()

    class _Sb:
        def table(self, name):
            assert name == "user_vocabulary"
            return _Table()

    def _boom(_headword):
        raise OSError("[E050] Can't find model 'en_core_web_sm'.")

    monkeypatch.setattr(vb, "_require_auth", _auth)
    monkeypatch.setattr(vb, "_vocab_bank_enabled", lambda _uid: True)
    monkeypatch.setattr(vb, "_token_from_header", lambda _a: "tok")
    monkeypatch.setattr(vb, "_user_sb", lambda _t: _Sb())
    monkeypatch.setattr(lemmatizer, "lemmatize", _boom)

    caplog.set_level(logging.WARNING, logger="routers.vocabulary_bank")
    body = vb.VocabManualAddRequest(headword="running")
    out = asyncio.run(vb.add_vocab_manual(body, authorization="Bearer x"))

    assert out["lemma"] is None and out["pos"] is None and out["lemma_version"] is None
    assert out["headword"] == "running"
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert any("lemmatize failed" in m and "OSError" in m for m in warnings)
