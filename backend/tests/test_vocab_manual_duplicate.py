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
    def __init__(
        self,
        rows: list[dict],
        *,
        fail_update: bool = False,
        default_limit: int | None = None,
        support_ilike: bool = True,
    ):
        self._rows = rows
        self._fail_update = fail_update
        self._default_limit = default_limit
        self._support_ilike = support_ilike
        self._op = "select"
        self._filters: list[tuple[str, str, object]] = []
        self._order_col: str | None = None
        self._range: tuple[int, int] | None = None
        self._patch: dict = {}
        self._insert_row: dict = {}

    def __getattr__(self, name: str):
        if name == "ilike" and not self._support_ilike:
            raise AttributeError(name)
        raise AttributeError(name)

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
        self._filters.append(("eq", col, val))
        return self

    def ilike(self, col: str, pattern: str):
        self._filters.append(("ilike", col, pattern))
        return self

    def order(self, col: str, **_k):
        self._order_col = col
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self._filters:
            if kind == "eq" and row.get(col) != val:
                return False
            if kind == "ilike":
                # Simulate PostgreSQL ILIKE with backslash escaping.
                import re
                escaped = str(val)
                regex_parts: list[str] = ["^"]
                i = 0
                while i < len(escaped):
                    ch = escaped[i]
                    if ch == "\\" and i + 1 < len(escaped):
                        regex_parts.append(re.escape(escaped[i + 1]))
                        i += 2
                        continue
                    if ch in {"%", "*"}:
                        regex_parts.append(".*")
                    elif ch == "_":
                        regex_parts.append(".")
                    else:
                        regex_parts.append(re.escape(ch))
                    i += 1
                regex_parts.append("$")
                if not re.match("".join(regex_parts), str(row.get(col) or ""), re.IGNORECASE):
                    return False
        return True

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
            matched = [dict(r) for r in self._rows if self._matches(r)]
            if self._order_col:
                matched.sort(key=lambda r: str(r.get(self._order_col) or ""))
            if self._range is not None:
                start, end = self._range
                matched = matched[start : end + 1]
            elif self._default_limit is not None:
                matched = matched[: self._default_limit]
            return SimpleNamespace(data=matched)

        if self._op == "update":
            if self._fail_update:
                raise Exception('relation "user_vocabulary" update error')
            self._sb.update_calls.append(dict(self._patch))
            updated = []
            for r in self._rows:
                if self._matches(r):
                    r.update(self._patch)
                    updated.append(dict(r))
            return SimpleNamespace(data=updated)

        raise AssertionError(f"Unexpected op: {self._op}")


class _FakeSb:
    def __init__(
        self,
        rows: list[dict],
        *,
        fail_update: bool = False,
        default_limit: int | None = None,
        support_ilike: bool = True,
    ):
        self._rows = rows
        self._fail_update = fail_update
        self._default_limit = default_limit
        self._support_ilike = support_ilike
        self.update_calls: list[dict] = []

    def table(self, name: str):
        assert name == "user_vocabulary"
        table = _FakeTable(
            self._rows,
            fail_update=self._fail_update,
            default_limit=self._default_limit,
            support_ilike=self._support_ilike,
        )
        table._sb = self
        return table


def _setup(
    monkeypatch,
    rows: list[dict],
    *,
    fail_update: bool = False,
    default_limit: int | None = None,
    support_ilike: bool = True,
):
    async def _auth(_authorization):
        return {"id": _USER_ID}

    sb = _FakeSb(
        rows,
        fail_update=fail_update,
        default_limit=default_limit,
        support_ilike=support_ilike,
    )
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


@pytest.mark.asyncio
@pytest.mark.parametrize("support_ilike", [True, False])
async def test_duplicate_found_beyond_1000_rows_with_mixed_case_and_wildcards(monkeypatch, support_ilike):
    rows = [
        {
            "id": f"v-{i:04d}",
            "user_id": _USER_ID,
            "headword": f"word-{i:04d}",
            "context_sentence": f"Context {i}",
            "is_archived": False,
        }
        for i in range(1200)
    ]
    rows.append(
        {
            "id": "v-1201-target",
            "user_id": _USER_ID,
            "headword": "Alleviate_Risk",
            "context_sentence": "Old sentence before page cap.",
            "definition_vi": "giảm nhẹ rủi ro",
            "category": "topic",
            "lemma": "alleviate_risk",
            "is_archived": False,
            "is_pending": False,
            "is_skipped": False,
        }
    )
    # Distractor matching `_` wildcard if unescaped!
    rows.insert(
        0,
        {
            "id": "v-0000-wildcard-trap",
            "user_id": _USER_ID,
            "headword": "alleviateXrisk",
            "context_sentence": "Trap sentence.",
            "is_archived": False,
        },
    )
    _setup(monkeypatch, rows, default_limit=1000, support_ilike=support_ilike)

    resp = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(
            headword="ALLEVIATE_risk",
            context_sentence="New policy measures alleviate_risk across sectors.",
        ),
        authorization="Bearer t",
    )

    assert isinstance(resp, JSONResponse)
    assert resp.status_code == 200
    payload = json.loads(resp.body.decode("utf-8"))
    assert payload["id"] == "v-1201-target"
    assert payload["already_saved"] is True
    assert payload["context_sentence"] == "New policy measures alleviate_risk across sectors."
    assert rows[-1]["context_sentence"] == "New policy measures alleviate_risk across sectors."
    assert rows[0]["context_sentence"] == "Trap sentence."


@pytest.mark.asyncio
async def test_asterisk_headword_bypasses_postgrest_ilike_wildcard(monkeypatch):
    rows = [
        {
            "id": "v-0000-asterisk-trap",
            "user_id": _USER_ID,
            "headword": "fooXbar",
            "context_sentence": "Trap sentence.",
            "is_archived": False,
        },
        *[
            {
                "id": f"v-{i:04d}",
                "user_id": _USER_ID,
                "headword": f"word-{i:04d}",
                "context_sentence": f"Context {i}",
                "is_archived": False,
            }
            for i in range(1, 1050)
        ],
        {
            "id": "v-target",
            "user_id": _USER_ID,
            "headword": "Foo*Bar",
            "context_sentence": "Old asterisk context.",
            "is_archived": False,
            "is_pending": False,
            "is_skipped": False,
        },
    ]
    _setup(monkeypatch, rows, default_limit=1000, support_ilike=True)

    resp = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(
            headword="foo*bar",
            context_sentence="Updated context for literal foo*bar.",
        ),
        authorization="Bearer t",
    )

    assert isinstance(resp, JSONResponse)
    assert resp.status_code == 200
    payload = json.loads(resp.body.decode("utf-8"))
    assert payload["id"] == "v-target"
    assert payload["already_saved"] is True
    assert payload["context_sentence"] == "Updated context for literal foo*bar."
    assert rows[0]["context_sentence"] == "Trap sentence."


# ── mục 601 (D-711): promote needs_review row on explicit manual save ────────


def _setup_with_sb(monkeypatch, rows: list[dict]) -> tuple[list[dict], _FakeSb]:
    async def _auth(_authorization):
        return {"id": _USER_ID}

    sb = _FakeSb(rows)
    monkeypatch.setattr(vb, "_require_auth", _auth)
    monkeypatch.setattr(vb, "_vocab_bank_enabled", lambda _uid: True)
    monkeypatch.setattr(vb, "_token_from_header", lambda _a: "tok")
    monkeypatch.setattr(vb, "_user_sb", lambda _t: sb)
    monkeypatch.setattr("services.lemmatizer.lemmatize", lambda w: (w.lower(), "NOUN"))
    monkeypatch.setattr("services.lemmatizer.lemma_version", lambda: "spacy-test-1")
    return rows, sb


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "state_overrides",
    [
        {"is_pending": False, "is_skipped": False},
        {"is_pending": True, "pending_created_at": "2026-12-01T00:00:00Z", "is_skipped": False},
        {"is_pending": False, "is_skipped": True},
    ],
    ids=["active", "pending", "skipped"],
)
@pytest.mark.parametrize("new_context", ["New clean sentence.", "   "], ids=["with_sentence", "no_sentence"])
async def test_manual_add_promotes_needs_review_and_clears_stale_fields(
    monkeypatch, state_overrides, new_context
):
    rows, sb = _setup_with_sb(
        monkeypatch,
        [
            {
                "id": "v-wrong",
                "user_id": _USER_ID,
                "headword": "Affect",
                "source_type": "needs_review",
                "reason": "Wrong verb/noun choice.",
                "suggestion": "effect",
                "evidence_substring": "big affect",
                "context_sentence": "This had a big affect on me.",
                "example_sentence": "Standard dictionary example.",
                "definition_vi": "ảnh hưởng",
                "topic": "Education",
                "ipa": "/əˈfekt/",
                "lemma": "affect",
                "is_archived": False,
                "is_pending": False,
                "is_skipped": False,
                **state_overrides,
            }
        ],
    )

    resp = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(headword="affect", context_sentence=new_context),
        authorization="Bearer t",
    )

    assert isinstance(resp, JSONResponse)
    assert resp.status_code == 200
    payload = json.loads(resp.body.decode("utf-8"))
    assert payload["already_saved"] is True
    assert payload["source_type"] == "manual"
    assert payload["reason"] is None
    assert payload["suggestion"] is None
    assert payload["evidence_substring"] is None
    assert payload["is_pending"] is False
    assert payload["is_skipped"] is False
    expected_context = new_context.strip() or None
    assert payload["context_sentence"] == expected_context
    assert payload["example_sentence"] == "Standard dictionary example."
    assert payload["definition_vi"] == "ảnh hưởng"
    assert payload["topic"] == "Education"
    assert payload["ipa"] == "/əˈfekt/"
    assert len(sb.update_calls) == 1

    # Second save with the same input performs zero DB writes.
    resp2 = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(headword="AFFECT", context_sentence=new_context),
        authorization="Bearer t",
    )
    assert resp2.status_code == 200
    assert json.loads(resp2.body.decode("utf-8"))["already_saved"] is True
    assert len(sb.update_calls) == 1


@pytest.mark.asyncio
async def test_manual_add_needs_review_same_sentence_keeps_it_and_promotes(monkeypatch):
    _, sb = _setup_with_sb(
        monkeypatch,
        [
            {
                "id": "v-same",
                "user_id": _USER_ID,
                "headword": "Mitigate",
                "source_type": "needs_review",
                "reason": "Old AI reason.",
                "suggestion": "reduce",
                "evidence_substring": "mitigate",
                "context_sentence": "Same sentence.",
                "example_sentence": "Keep example.",
                "lemma": "mitigate",
                "is_archived": False,
                "is_pending": False,
                "is_skipped": False,
            }
        ],
    )

    resp = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(headword="mitigate", context_sentence="Same sentence."),
        authorization="Bearer t",
    )
    payload = json.loads(resp.body.decode("utf-8"))
    assert resp.status_code == 200
    assert payload["source_type"] == "manual"
    assert payload["context_sentence"] == "Same sentence."
    assert payload["reason"] is None
    assert payload["suggestion"] is None
    assert payload["evidence_substring"] is None
    assert payload["example_sentence"] == "Keep example."
    assert len(sb.update_calls) == 1


@pytest.mark.asyncio
async def test_manual_add_used_well_preserves_source_reason_and_context(monkeypatch):
    rows, sb = _setup_with_sb(
        monkeypatch,
        [
            {
                "id": "v-good",
                "user_id": _USER_ID,
                "headword": "resilient",
                "source_type": "used_well",
                "reason": "Great natural collocation.",
                "suggestion": None,
                "evidence_substring": "resilient economy",
                "context_sentence": "Our resilient economy recovered.",
                "example_sentence": "Example stays.",
                "lemma": "resilient",
                "is_archived": False,
                "is_pending": False,
                "is_skipped": False,
            }
        ],
    )

    resp = await vb.add_vocab_manual(
        vb.VocabManualAddRequest(headword="Resilient", context_sentence=""),
        authorization="Bearer t",
    )
    payload = json.loads(resp.body.decode("utf-8"))
    assert resp.status_code == 200
    assert payload["already_saved"] is True
    assert payload["source_type"] == "used_well"
    assert payload["reason"] == "Great natural collocation."
    assert payload["context_sentence"] == "Our resilient economy recovered."
    assert rows[0]["evidence_substring"] == "resilient economy"
    assert len(sb.update_calls) == 0
