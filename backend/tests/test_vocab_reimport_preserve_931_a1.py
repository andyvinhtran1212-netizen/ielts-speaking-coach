"""Mục 931 A1 · D-1205: vocab re-import preserves omitted fields and tracks will_clear."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest

from routers import admin_vocab
from services import vocab_import


class _FakeQuery:
    def __init__(self, db: "_FakeDB"):
        self.db = db
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, object]] = []
        self._in: tuple[str, set[object]] | None = None
        self._limit: int | None = None

    def select(self, cols, *_a, **_kw):
        self._op = "select"
        self.db.select_calls.append(cols)
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col, val):
        self._filters.append((col, val))
        return self

    def in_(self, col, vals):
        self._in = (col, set(vals))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._op == "select":
            if self.db.select_error is not None:
                raise self.db.select_error
            rows = [
                dict(r) for r in self.db.rows
                if all(r.get(c) == v for c, v in self._filters)
                and (self._in is None or r.get(self._in[0]) in self._in[1])
            ]
            if self._limit is not None:
                rows = rows[:self._limit]
            return SimpleNamespace(data=rows)
        if self._op == "insert":
            self.db.inserts.append(dict(self._payload))
            self.db.rows.append(dict(self._payload))
            return SimpleNamespace(data=[dict(self._payload)])
        if self._op == "update":
            self.db.updates.append(dict(self._payload))
            matched = []
            for r in self.db.rows:
                if all(r.get(c) == v for c, v in self._filters):
                    r.update(self._payload)
                    matched.append(dict(r))
            return SimpleNamespace(data=matched)
        raise AssertionError(self._op)


class _FakeDB:
    def __init__(self, rows=None, select_error=None):
        self.rows = [dict(r) for r in (rows or [])]
        self.select_error = select_error
        self.select_calls: list[str] = []
        self.inserts: list[dict] = []
        self.updates: list[dict] = []

    def table(self, name: str):
        assert name == "vocab_cards"
        return _FakeQuery(self)


def _existing_card(vid: str = ""):
    return {
        "id": vid or str(uuid4()),
        "slug": "innovation",
        "category": "technology",
        "headword": "Innovation",
        "gloss_vi": "sự đổi mới",
        "body_html": "<p>sự đổi mới</p>",
        "example": "Old example sentence.",
        "memory_hook": "Old hook",
        "synonyms": ["novelty"],
        "source": "L01 Group A",
        "audio_headword": "https://cdn.test/head.mp3",
        "audio_example": "https://cdn.test/ex.mp3",
        "audio_status": "final",
    }


def test_reimport_omitted_fields_preserved_and_empty_fields_cleared():
    db = _FakeDB([_existing_card()])
    md = (
        "---\n"
        "headword: Innovation\n"
        "category: technology\n"
        "example: \"\"\n"
        "synonyms: []\n"
        "memory_hook:\n"
        "---\n"
    )
    with patch.object(vocab_import, "supabase_admin", db):
        preview = vocab_import.import_vocab_file(md, dry_run=True)
        assert db.updates == [] and db.inserts == []
        assert len(db.select_calls) == 1
        assert preview["blocks"][0]["db_action"] == "updated"
        assert preview["blocks"][0]["will_clear"] == ["example", "memory_hook", "synonyms"]

        res = vocab_import.import_vocab_file(md, dry_run=False)
        assert res["summary"]["updated"] == 1
        upd = db.updates[0]
        assert upd["example"] == ""
        assert upd["synonyms"] == []
        assert upd["memory_hook"] == ""
        assert upd["audio_example"] is None
        assert upd["audio_status"] == "pending"
        assert "audio_headword" not in upd
        assert "gloss_vi" not in upd
        assert "body_html" not in upd


def test_reimport_new_card_writes_full_payload_and_empty_will_clear():
    db = _FakeDB([])
    md = "---\nheadword: Resilience\ncategory: psychology\n---\nKhả năng phục hồi.\n"
    with patch.object(vocab_import, "supabase_admin", db):
        preview = vocab_import.import_vocab_file(md, dry_run=True)
        assert preview["blocks"][0]["db_action"] == "created"
        assert preview["blocks"][0]["will_clear"] == []

        res = vocab_import.import_vocab_file(md, dry_run=False)
        assert res["summary"]["created"] == 1
        ins = db.inserts[0]
        assert ins["slug"] == "resilience"
        assert "synonyms" in ins and ins["synonyms"] == []


def test_reimport_body_without_first_paragraph_clears_gloss_vi_and_flags_will_clear():
    db = _FakeDB([_existing_card()])
    md = "---\nheadword: Innovation\ncategory: technology\n---\n## Heading only\n"
    with patch.object(vocab_import, "supabase_admin", db):
        preview = vocab_import.import_vocab_file(md, dry_run=True)
        assert "gloss_vi" in preview["blocks"][0]["will_clear"]
        vocab_import.import_vocab_file(md, dry_run=False)
        assert db.updates[0]["gloss_vi"] == ""
        assert "<h2>Heading only</h2>" in db.updates[0]["body_html"]


def test_reimport_preview_surfaces_read_error():
    db = _FakeDB([], select_error=RuntimeError("db down"))
    md = "---\nheadword: Innovation\ncategory: technology\n---\n"
    with patch.object(vocab_import, "supabase_admin", db):
        with pytest.raises(RuntimeError, match="db down"):
            vocab_import.import_vocab_file(md, dry_run=True)


def test_reimport_and_patch_reset_audio_only_when_text_changes():
    vid = uuid4()
    db = _FakeDB([_existing_card(str(vid))])
    with (
        patch.object(admin_vocab, "supabase_admin", db),
        patch.object(admin_vocab, "require_admin", AsyncMock(return_value={"id": "admin"})),
        patch.object(admin_vocab, "_reload_and_invalidate", AsyncMock()),
    ):
        # Same example -> keep audio_example
        asyncio.run(admin_vocab.update_vocab(
            vid, admin_vocab.VocabUpdate(example="Old example sentence."),
            SimpleNamespace(), authorization="Bearer tok",
        ))
        assert "audio_example" not in db.updates[-1]
        assert db.rows[0]["audio_status"] == "final"

        # Changed example + headword -> reset both
        asyncio.run(admin_vocab.update_vocab(
            vid, admin_vocab.VocabUpdate(example="New example.", headword="Innovations"),
            SimpleNamespace(), authorization="Bearer tok",
        ))
        assert db.updates[-1]["audio_example"] is None
        assert db.updates[-1]["audio_headword"] is None
        assert db.rows[0]["audio_status"] == "pending"


def test_reimport_same_text_keeps_finished_audio():
    db = _FakeDB([_existing_card()])
    md = "---\nheadword: Innovation\ncategory: technology\nexample: Old example sentence.\n---\n"
    with patch.object(vocab_import, "supabase_admin", db):
        vocab_import.import_vocab_file(md, dry_run=False)
    row = db.rows[0]
    assert (row["audio_status"], row["audio_example"], row["audio_headword"]) == (
        "final", "https://cdn.test/ex.mp3", "https://cdn.test/head.mp3")


@pytest.mark.parametrize("stored, cleared", [("L01 Group A", False), ("AWL sublist 1", True)])
def test_preview_of_empty_source_matches_what_the_commit_writes(stored, cleared):
    db = _FakeDB([{**_existing_card(), "source": stored}])
    md = "---\nheadword: Innovation\ncategory: technology\nsource: \"\"\n---\n"
    with patch.object(vocab_import, "supabase_admin", db):
        preview = vocab_import.import_vocab_file(md, dry_run=True)
        vocab_import.import_vocab_file(md, dry_run=False)
    assert ("source" in preview["blocks"][0]["will_clear"]) is cleared
    assert db.rows[0]["source"] == ("" if cleared else stored)
