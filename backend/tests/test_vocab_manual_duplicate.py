"""Tests for duplicate-headword handling in POST /api/vocabulary/bank/ (K-P9 / D-053)."""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from fastapi.responses import JSONResponse

from routers import vocabulary_bank as vb


_USER_ID = "00000000-0000-0000-0000-000000000011"


class _FakeTable:
    def __init__(self, rows: list[dict], *, fail_update: bool = False):
        self._rows = rows
        self._fail_update = fail_update
        self._op = "select"
        self._filters: list[tuple[str, object]] = []
        self._patch: dict = {}
        self._insert_row: dict = {}

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, row: dict):
        self._op = "insert"
        self._insert_row = dict(row)
        return self

    def update(self, patch: dict):
        self._op = "update"
        self._patch = dict(patch)
        return self

    def eq(self, col: str, val: object):
        self._filters.append((col, val))
        return self

    def execute(self):
        if self._op == "insert":
            target = (self._insert_row.get("headword") or "").strip().lower()
            uid = self._insert_row.get("user_id")
            for r in self._rows:
                if (
                    r.get("user_id") == uid
                    and not r.get("is_archived", False)
                    and (r.get("headword") or "").strip().lower() == target
                ):
                    raise Exception(
                        'duplicate key value violates unique constraint "idx_user_vocab_unique"'
                    )
            saved = {"id": f"v-{len(self._rows) + 1}", **self._insert_row}
            self._rows.append(saved)
            return SimpleNamespace(data=[saved])

        if self._op == "select":
            matched = [
                dict(r)
                for r in self._rows
                if all(r.get(col) == val for col, val in self._filters)
            ]
            return SimpleNamespace(data=matched)

        if self._op == "update":
            if self._fail_update:
                raise Exception('relation "user_vocabulary" update error')
            updated = []
            for r in self._rows:
                if all(r.get(col) == val for col, val in self._filters):
                    r.update(self._patch)
                    updated.append(dict(r))
            return SimpleNamespace(data=updated)

        raise AssertionError(f"Unexpected op: {self._op}")


class _FakeSb:
    def __init__(self, rows: list[dict], *, fail_update: bool = False):
        self._rows = rows
        self._fail_update = fail_update

    def table(self, name: str):
        assert name == "user_vocabulary"
        return _FakeTable(self._rows, fail_update=self._fail_update)


def _setup(monkeypatch, rows: list[dict], *, fail_update: bool = False):
    async def _auth(_authorization):
        return {"id": _USER_ID}

    sb = _FakeSb(rows, fail_update=fail_update)
    monkeypatch.setattr(vb, "_require_auth", _auth)
    monkeypatch.setattr(vb, "_vocab_bank_enabled", lambda _uid: True)
    monkeypatch.setattr(vb, "_token_from_header", lambda _a: "tok")
    monkeypatch.setattr(vb, "_user_sb", lambda _t: sb)
    monkeypatch.setattr("services.lemmatizer.lemmatize", lambda w: (w.lower(), "NOUN"))
    monkeypatch.setattr("services.lemmatizer.lemma_version", lambda: "spacy-test-1")
    return rows


@pytest.mark.asyncio
async def test_duplicate_manual_add_updates_context_sentence_instead_of_409(monkeypatch):
    rows = _setup(
        monkeypatch,
        [
            {
                "id": "v-existing",
                "user_id": _USER_ID,
                "headword": "mitigate",
                "context_sentence": "Old speaking sentence.",
                "definition_vi": "làm giảm nhẹ",
                "category": "topic",
                "source_type": "manual",
                "lemma": "mitigate",
                "is_archived": False,
                "is_pending": False,
                "is_skipped": False,
            }
        ],
    )

    resp = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(
            headword="Mitigate",
            context_sentence="  Trees can mitigate urban heat islands.  ",
            definition_vi="giảm bớt",
            category="topic",
        ),
        authorization="Bearer t",
    )

    assert isinstance(resp, JSONResponse)
    assert resp.status_code == 200
    payload = json.loads(resp.body.decode("utf-8"))
    assert payload["id"] == "v-existing"
    assert payload["already_saved"] is True
    assert payload["context_sentence"] == "Trees can mitigate urban heat islands."
    # Preserves existing definition_vi when already non-empty.
    assert payload["definition_vi"] == "làm giảm nhẹ"
    assert rows[0]["context_sentence"] == "Trees can mitigate urban heat islands."


@pytest.mark.asyncio
async def test_duplicate_manual_add_without_new_context_keeps_existing_context(monkeypatch):
    rows = _setup(
        monkeypatch,
        [
            {
                "id": "v-1",
                "user_id": _USER_ID,
                "headword": "resilient",
                "context_sentence": "Coastal ecosystems are resilient.",
                "definition_vi": None,
                "category": None,
                "lemma": None,
                "is_archived": False,
                "is_pending": False,
                "is_skipped": False,
            }
        ],
    )

    resp = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(
            headword="resilient",
            context_sentence="   ",
            definition_vi="bền bỉ, kiên cường",
            category="topic",
        ),
        authorization="Bearer t",
    )

    assert isinstance(resp, JSONResponse)
    assert resp.status_code == 200
    payload = json.loads(resp.body.decode("utf-8"))
    assert payload["already_saved"] is True
    assert payload["context_sentence"] == "Coastal ecosystems are resilient."
    assert payload["definition_vi"] == "bền bỉ, kiên cường"
    assert payload["category"] == "topic"
    assert payload["lemma"] == "resilient"
    assert rows[0]["context_sentence"] == "Coastal ecosystems are resilient."


@pytest.mark.asyncio
async def test_duplicate_manual_add_unhides_pending_and_skipped_row(monkeypatch):
    rows = _setup(
        monkeypatch,
        [
            {
                "id": "v-hidden",
                "user_id": _USER_ID,
                "headword": "welfare",
                "context_sentence": "Old pending quote.",
                "definition_vi": "phúc lợi",
                "category": "topic",
                "lemma": "welfare",
                "is_archived": False,
                "is_pending": True,
                "pending_created_at": "2026-12-01T00:00:00Z",
                "is_skipped": True,
            }
        ],
    )

    resp = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(
            headword="welfare",
            context_sentence="Contrary to human welfare.",
        ),
        authorization="Bearer t",
    )

    assert isinstance(resp, JSONResponse)
    assert resp.status_code == 200
    payload = json.loads(resp.body.decode("utf-8"))
    assert payload["is_pending"] is False
    assert payload["pending_created_at"] is None
    assert payload["is_skipped"] is False
    assert payload["context_sentence"] == "Contrary to human welfare."
    assert rows[0]["is_pending"] is False
    assert rows[0]["is_skipped"] is False


@pytest.mark.asyncio
async def test_archived_row_does_not_block_new_insert(monkeypatch):
    rows = _setup(
        monkeypatch,
        [
            {
                "id": "v-old-archived",
                "user_id": _USER_ID,
                "headword": "stressor",
                "context_sentence": "Old archived.",
                "is_archived": True,
            }
        ],
    )

    out = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(
            headword="stressor",
            context_sentence="Bleaching is the cumulative result of stress.",
            definition_vi="tác nhân gây stress",
            category="topic",
        ),
        authorization="Bearer t",
    )

    assert isinstance(out, dict)
    assert out["id"] == "v-2"
    assert out["context_sentence"] == "Bleaching is the cumulative result of stress."
    assert len(rows) == 2


@pytest.mark.asyncio
async def test_overlong_headword_returns_422_and_db_failure_masks_detail(monkeypatch):
    _setup(
        monkeypatch,
        [
            {
                "id": "v-1",
                "user_id": _USER_ID,
                "headword": "elevated",
                "context_sentence": "Old.",
                "is_archived": False,
            }
        ],
        fail_update=True,
    )

    with pytest.raises(HTTPException) as too_long:
        await vb.add_vocab_manual(
            vb.VocabManualAddRequest(headword="a" * 101),
            authorization="Bearer t",
        )
    assert too_long.value.status_code == 422

    with pytest.raises(HTTPException) as db_err:
        await vb.add_vocab_manual(
            vb.VocabManualAddRequest(
                headword="elevated",
                context_sentence="Elevated sea temperature.",
            ),
            authorization="Bearer t",
        )
    assert db_err.value.status_code == 500
    assert "user_vocabulary" not in str(db_err.value.detail)
