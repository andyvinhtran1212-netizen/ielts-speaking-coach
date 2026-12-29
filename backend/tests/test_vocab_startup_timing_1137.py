"""Tests for Mục 1137 PR 2 Commit B — VocabContentService startup timing in main.py."""

from __future__ import annotations

import logging
import time

import pytest

import main
from services.vocab_content import VocabContentService


@pytest.mark.asyncio
async def test_startup_event_logs_vocab_init_timing_regardless_of_env(monkeypatch, caplog) -> None:
    for var in ("VOCAB_PRELOAD", "PRELOAD_VOCAB", "DISABLE_VOCAB_PRELOAD", "ENVIRONMENT"):
        monkeypatch.setenv(var, "unexpected-value")

    class _SlowFakeVocab(VocabContentService):
        def _load_all(self) -> None:
            time.sleep(0.02)
            self._all_articles = [{"slug": "w1"}, {"slug": "w2"}]
            self._source = "db"

    svc = _SlowFakeVocab()
    assert svc.startup_load_ms >= 15.0

    # Admin reload() must not overwrite the original startup measurement.
    orig_ms = svc.startup_load_ms
    monkeypatch.setattr(svc, "_load_all", lambda: None)
    svc.reload()
    assert svc.startup_load_ms == orig_ms

    monkeypatch.setattr("services.vocab_content.vocab_service", svc)
    monkeypatch.setattr("services.provider_fixtures.assert_fixture_mode_safe", lambda: None)
    monkeypatch.setattr("database.init_supabase_http_client", lambda: None)

    with caplog.at_level(logging.INFO, logger="main"):
        await main.startup_event()

    messages = [rec.getMessage() for rec in caplog.records]
    timing_lines = [m for m in messages if "[startup] VocabContentService init took" in m]
    assert len(timing_lines) == 1
    assert f"{orig_ms:.1f}ms" in timing_lines[0]
    assert "source=db" in timing_lines[0]
    assert "articles=2" in timing_lines[0]
