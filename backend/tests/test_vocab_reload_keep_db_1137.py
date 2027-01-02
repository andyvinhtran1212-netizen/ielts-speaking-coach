"""1137 PR 2 · Commit A — keep live DB vocab index on reload failure."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import BackgroundTasks

import database
from routers import admin_vocab
from services.vocab_content import VocabContentService


class _FakeQuery:
    def __init__(self, mode: list[str], rows: list[dict]):
        self._mode = mode
        self._rows = rows

    def select(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def eq(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def update(self, patch: dict):
        self._rows = [{**self._rows[0], **patch}]
        return self

    def execute(self):
        if self._mode[0] == "error":
            raise RuntimeError("ReadTimeout")
        if self._mode[0] == "empty":
            return SimpleNamespace(data=[])
        return SimpleNamespace(data=list(self._rows))


class _FakeDB:
    def __init__(self, mode: list[str], rows: list[dict]):
        self._mode = mode
        self._rows = rows

    def table(self, _name: str):
        return _FakeQuery(self._mode, self._rows)


DB_ROW = {
    "id": "11111111-1111-4111-8111-111111111111",
    "headword": "tu moi",
    "slug": "tu-chi-co-trong-db",
    "category": "people",
    "updated_at": "2026-12-26T00:00:00Z",
}


def test_read_vocab_cards_distinguishes_ok_empty_and_error(monkeypatch):
    mode = ["ok"]
    monkeypatch.setattr(database, "supabase_admin", _FakeDB(mode, [DB_ROW]))
    svc = object.__new__(VocabContentService)
    svc._reset_state()

    status, articles = svc._read_vocab_cards_from_db()
    assert status == "ok"
    assert articles is not None and len(articles) == 1
    assert articles[0]["slug"] == "tu-chi-co-trong-db"

    mode[0] = "empty"
    assert svc._read_vocab_cards_from_db() == ("empty", None)

    mode[0] = "error"
    assert svc._read_vocab_cards_from_db() == ("error", None)


def test_reload_db_error_keeps_db_articles_source_and_last_modified(monkeypatch):
    mode = ["ok"]
    monkeypatch.setattr(database, "supabase_admin", _FakeDB(mode, [DB_ROW]))
    svc = VocabContentService()

    assert svc._source == "db"
    assert len(svc._all_articles) == 1
    assert "tu-chi-co-trong-db" in svc.articles_by_slug
    expected_stamp = datetime(2026, 12, 26, 0, 0, 0, tzinfo=timezone.utc)
    assert svc.last_modified == expected_stamp
    before_articles = svc._all_articles

    mode[0] = "error"
    with pytest.raises(RuntimeError, match="vocab_cards read failed during reload"):
        svc.reload()

    assert svc._source == "db"
    assert svc._all_articles is before_articles
    assert "tu-chi-co-trong-db" in svc.articles_by_slug
    assert svc.last_modified == expected_stamp
    assert "_raise_on_read_error" not in vars(svc)


def test_reload_db_error_is_reported_while_serving_markdown(monkeypatch):
    mode = ["error"]
    monkeypatch.setattr(database, "supabase_admin", _FakeDB(mode, [DB_ROW]))
    svc = VocabContentService()
    assert svc._source == "markdown"
    before_articles = svc._all_articles

    with pytest.raises(RuntimeError, match="vocab_cards read failed during reload"):
        svc.reload()
    assert svc._all_articles is before_articles

    mode[0] = "ok"
    svc.reload()
    assert svc._source == "db"
    assert "_raise_on_read_error" not in vars(svc)


def test_reload_empty_table_falls_back_to_markdown(monkeypatch):
    mode = ["ok"]
    monkeypatch.setattr(database, "supabase_admin", _FakeDB(mode, [DB_ROW]))
    svc = VocabContentService()
    assert svc._source == "db"

    mode[0] = "empty"
    monkeypatch.setattr(
        VocabContentService,
        "_load_from_markdown",
        lambda self: [self._row_to_article({
            "headword": "Fallback",
            "slug": "md-fallback",
            "category": "people",
        })],
    )
    svc.reload()
    assert svc._source == "markdown"
    assert "md-fallback" in svc.articles_by_slug


def test_admin_update_keeps_saved_result_with_warning_when_reload_fails(monkeypatch):
    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    def _boom_reload():
        raise RuntimeError("vocab_cards read failed during reload")

    monkeypatch.setattr(admin_vocab, "require_admin", _fake_admin)
    monkeypatch.setattr(admin_vocab, "supabase_admin", _FakeDB(["ok"], [DB_ROW]))
    monkeypatch.setattr(admin_vocab.vocab_service, "reload", _boom_reload)

    bg = BackgroundTasks()
    out = asyncio.run(
        admin_vocab.update_vocab(
            UUID(DB_ROW["id"]),
            admin_vocab.VocabUpdate(headword="tu da sua"),
            bg,
            authorization="Bearer admin",
        )
    )
    assert out["headword"] == "tu da sua"
    assert out["reload_failed"] is True
    assert out["reload_warning"]
    assert bg.tasks == []
