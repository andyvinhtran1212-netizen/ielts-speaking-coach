"""Tests for mục 596 (D-705): unified flashcard-eligible vocab filter and safe topic quoting."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest
from fastapi import HTTPException

from routers import flashcards as fc
from services.pg_search import in_filter_values, quote_in_value


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _parse_in_list(expr: str) -> list[str]:
    """Parse a PostgREST ``(v1,"v2 \\"q\\"",v3)`` value list."""
    assert expr.startswith("(") and expr.endswith(")"), expr
    inner = expr[1:-1]
    out: list[str] = []
    i = 0
    n = len(inner)
    while i < n:
        if inner[i] == '"':
            i += 1
            buf: list[str] = []
            while i < n:
                ch = inner[i]
                if ch == "\\" and i + 1 < n:
                    buf.append(inner[i + 1])
                    i += 2
                    continue
                if ch == '"':
                    i += 1
                    break
                buf.append(ch)
                i += 1
            out.append("".join(buf))
            if i < n:
                assert inner[i] == ",", f"Expected comma at {i} in {expr!r}"
                i += 1
        else:
            start = i
            while i < n and inner[i] != ",":
                i += 1
            out.append(inner[start:i])
            if i < n:
                i += 1
    return out


class _NotProxy:
    def __init__(self, builder: "_FakeQuery"):
        self._b = builder

    def is_(self, col: str, val: str):
        self._b._filters.append(("not.is", col, val))
        return self._b


class _FakeQuery:
    def __init__(self, client: "_FakeClient", table: str):
        self._client = client
        self._table = table
        self._op = "select"
        self._select_cols = ""
        self._count: str | None = None
        self._filters: list[tuple] = []
        self._limit: int | None = None
        self._insert_payload = None
        self.not_ = _NotProxy(self)

    def select(self, cols: str = "*", count: str | None = None):
        self._op = "select"
        self._select_cols = cols
        self._count = count
        return self

    def insert(self, payload):
        self._op = "insert"
        self._insert_payload = payload
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val):
        self._filters.append(("neq", col, val))
        return self

    def gt(self, col: str, val):
        self._filters.append(("gt", col, val))
        return self

    def gte(self, col: str, val):
        self._filters.append(("gte", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in_", col, list(vals)))
        return self

    def is_(self, col: str, val):
        self._filters.append(("is_", col, val))
        return self

    def or_(self, expr: str):
        self._filters.append(("or_", expr))
        return self

    def filter(self, col: str, op: str, crit: str):
        self._filters.append(("filter", col, op, crit))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def _value(self, row: dict, col: str):
        if col.startswith("user_vocabulary."):
            sub = col.split(".", 1)[1]
            v = row.get("user_vocabulary")
            return v.get(sub) if isinstance(v, dict) else None
        return row.get(col)

    def _matches(self, row: dict) -> bool:
        for f in self._filters:
            kind = f[0]
            if kind == "eq":
                if self._value(row, f[1]) != f[2]:
                    return False
            elif kind == "neq":
                if self._value(row, f[1]) == f[2]:
                    return False
            elif kind == "gt":
                if not ((self._value(row, f[1]) or 0) > f[2]):
                    return False
            elif kind == "gte":
                if not (str(self._value(row, f[1]) or "") >= str(f[2])):
                    return False
            elif kind == "in_":
                if self._value(row, f[1]) not in f[2]:
                    return False
            elif kind == "is_":
                if f[2] == "null" and self._value(row, f[1]) is not None:
                    return False
            elif kind == "not.is":
                if f[2] == "null" and self._value(row, f[1]) is None:
                    return False
            elif kind == "filter":
                col, op, crit = f[1], f[2], f[3]
                if op == "in":
                    if self._value(row, col) not in _parse_in_list(crit):
                        return False
                else:
                    raise AssertionError(f"Unsupported filter op: {op}")
            elif kind == "or_":
                expr = f[1]
                if expr.startswith("topic.in.") and expr.endswith(",topic.is.null"):
                    in_expr = expr[len("topic.in.") : -len(",topic.is.null")]
                    allowed = _parse_in_list(in_expr)
                    val = self._value(row, "topic")
                    if val is not None and val not in allowed:
                        return False
                else:
                    raise AssertionError(f"Unsupported or_ expr: {expr}")
        return True

    def execute(self):
        self._client.recorded.append({
            "table": self._table,
            "op": self._op,
            "select": self._select_cols,
            "count": self._count,
            "filters": list(self._filters),
        })

        if self._op == "insert":
            payloads = self._insert_payload if isinstance(self._insert_payload, list) else [self._insert_payload]
            inserted = []
            for p in payloads:
                row = dict(p)
                row.setdefault("id", f"{self._table}-{len(self._client.rows[self._table]) + 1}")
                row.setdefault("created_at", "2026-12-23T00:00:00Z")
                self._client.rows[self._table].append(row)
                inserted.append(row)
            return SimpleNamespace(data=inserted, count=len(inserted))

        source_rows = [dict(r) for r in self._client.rows.get(self._table, [])]
        if self._table == "flashcard_cards" and "user_vocabulary!inner(" in self._select_cols:
            vocab_by_id = {v["id"]: v for v in self._client.rows.get("user_vocabulary", [])}
            joined = []
            for card in source_rows:
                vocab = vocab_by_id.get(card.get("vocabulary_id"))
                if vocab is not None:
                    joined.append({**card, "user_vocabulary": dict(vocab)})
            source_rows = joined

        matched = [r for r in source_rows if self._matches(r)]
        total = len(matched)
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=matched, count=total if self._count == "exact" else None)


class _FakeClient:
    def __init__(self, *, vocab=(), stacks=(), cards=(), reviews=()):
        self.rows = {
            "user_vocabulary": [dict(r) for r in vocab],
            "flashcard_stacks": [dict(r) for r in stacks],
            "flashcard_cards": [dict(r) for r in cards],
            "flashcard_reviews": [dict(r) for r in reviews],
        }
        self.recorded: list[dict] = []

    def table(self, name: str):
        return _FakeQuery(self, name)


def _patch(monkeypatch, client: _FakeClient) -> str:
    async def _auth(_authz):
        return {"id": "user-596"}

    monkeypatch.setattr(fc, "get_supabase_user", _auth)
    monkeypatch.setattr(fc, "_require_flashcards_enabled", lambda _uid: None)
    monkeypatch.setattr(fc, "_user_sb", lambda _tok: client)
    monkeypatch.setattr(fc, "_count_due_vocab", lambda _sb, _uid: 0)
    monkeypatch.setattr(fc, "_with_audio", lambda cards: cards)
    return "Bearer test-token"


def _six_row_vocab():
    return [
        {"id": "v-good", "headword": "mitigate", "source_type": "used_well", "topic": "Valid", "is_archived": False, "is_skipped": False, "is_pending": False},
        {"id": "v-manual", "headword": "sustain", "source_type": "manual", "topic": "Valid", "is_archived": False, "is_skipped": False, "is_pending": False},
        {"id": "v-wrong", "headword": "wrong-word", "source_type": "needs_review", "topic": "OnlyWrong", "is_archived": False, "is_skipped": False, "is_pending": False},
        {"id": "v-skip", "headword": "skip-word", "source_type": "used_well", "topic": "OnlySkipped", "is_archived": False, "is_skipped": True, "is_pending": False},
        {"id": "v-pend", "headword": "pend-word", "source_type": "used_well", "topic": "OnlyPending", "is_archived": False, "is_skipped": False, "is_pending": True},
        {"id": "v-arch", "headword": "arch-word", "source_type": "used_well", "topic": "OnlyArchived", "is_archived": True, "is_skipped": False, "is_pending": False},
    ]


def test_six_row_eligibility_across_auto_preview_create_and_existing_stack(monkeypatch):
    vocab = _six_row_vocab()
    stack = {"id": "s-old", "name": "Old Stack", "type": "manual", "filter_config": None, "created_at": "2026-12-01T00:00:00Z"}
    cards = [{"id": f"c-{i}", "stack_id": "s-old", "vocabulary_id": v["id"], "added_at": "2026-12-01T00:00:00Z"} for i, v in enumerate(vocab)]
    client = _FakeClient(vocab=vocab, stacks=[stack], cards=cards)
    authz = _patch(monkeypatch, client)

    # list_stacks: auto:all_vocab, auto:recent, and old manual stack all report 2.
    stacks_out = _run(fc.list_stacks(authorization=authz))
    by_id = {s["id"]: s["card_count"] for s in stacks_out["stacks"]}
    assert by_id["auto:all_vocab"] == 2
    assert by_id["auto:recent"] == 2
    assert by_id["s-old"] == 2

    # get_stack detail agrees.
    assert _run(fc.get_stack("auto:all_vocab", authorization=authz))["card_count"] == 2
    assert _run(fc.get_stack("auto:recent", authorization=authz))["card_count"] == 2
    assert _run(fc.get_stack("s-old", authorization=authz))["card_count"] == 2

    # Cards opened in auto:all_vocab, auto:recent, and old manual stack are all exactly {v-good, v-manual}.
    for sid in ("auto:all_vocab", "auto:recent", "s-old"):
        listed = _run(fc.list_cards_in_stack(sid, authorization=authz))
        assert {c["id"] for c in listed["cards"]} == {"v-good", "v-manual"}

    # Preview and create both yield 2.
    preview = _run(fc.preview_stack(fc.PreviewRequest(filter_config={}), authorization=authz))
    assert preview["card_count"] == 2
    assert set(preview["preview_headwords"]) == {"mitigate", "sustain"}

    created = _run(fc.create_stack(fc.CreateStackRequest(name="Clean Stack", filter_config={}), authorization=authz))
    assert created["card_count"] == 2

    # Verify old manual stack count and card listing both pushed !inner + all 4 filters to PostgREST.
    inner_queries = [q for q in client.recorded if q["table"] == "flashcard_cards" and "user_vocabulary!inner(" in q["select"]]
    assert len(inner_queries) >= 3
    for q in inner_queries:
        for expected in (
            ("eq", "user_vocabulary.is_archived", False),
            ("eq", "user_vocabulary.is_skipped", False),
            ("eq", "user_vocabulary.is_pending", False),
            ("neq", "user_vocabulary.source_type", "needs_review"),
        ):
            assert expected in q["filters"], f"Missing {expected} in {q}"


def test_filter_categories_needs_review_returns_zero_http_200(monkeypatch):
    client = _FakeClient(vocab=_six_row_vocab())
    authz = _patch(monkeypatch, client)

    preview = _run(fc.preview_stack(fc.PreviewRequest(filter_config={"categories": ["needs_review"]}), authorization=authz))
    assert preview["card_count"] == 0
    assert preview["preview_headwords"] == []


def test_list_vocab_topics_excludes_ineligible_only_topics_and_uncategorized(monkeypatch):
    vocab = _six_row_vocab() + [
        {"id": "v-null-wrong", "headword": "bad-null", "source_type": "needs_review", "topic": None, "is_archived": False, "is_skipped": False, "is_pending": False},
        {"id": "v-null-skip", "headword": "skip-null", "source_type": "manual", "topic": None, "is_archived": False, "is_skipped": True, "is_pending": False},
    ]
    client = _FakeClient(vocab=vocab)
    authz = _patch(monkeypatch, client)

    out = _run(fc.list_vocab_topics(authorization=authz))
    assert out["topics"] == ["Valid"]
    assert out["has_uncategorized"] is False


@pytest.mark.parametrize("overrides", [
    {"is_archived": True},
    {"is_skipped": True},
    {"is_pending": True},
])
def test_add_card_blocks_archived_skipped_pending_with_400(monkeypatch, overrides):
    row = {
        "id": "v-ineligible",
        "source_type": "manual",
        "is_archived": False,
        "is_skipped": False,
        "is_pending": False,
        **overrides,
    }
    client = _FakeClient(vocab=[row])
    authz = _patch(monkeypatch, client)

    with pytest.raises(HTTPException) as exc:
        _run(fc.add_card_to_stack("s-1", fc.AddCardRequest(vocabulary_id="v-ineligible"), authorization=authz))
    assert exc.value.status_code == 400
    assert exc.value.detail == "Từ này không còn trong sổ từ đang học nên chưa thêm được vào nhóm."


def test_quote_in_value_escapes_quotes_and_backslashes_without_like_escaping():
    assert quote_in_value("business") == "business"
    assert quote_in_value("50%_off") == "50%_off"
    assert quote_in_value("Work, study") == '"Work, study"'
    assert quote_in_value('a "b", c') == '"a \\"b\\", c"'
    assert quote_in_value(r"a\b, c") == r'"a\\b, c"'
    assert _parse_in_list(in_filter_values(["Work, study", 'a "b", c', r"a\b, c"])) == [
        "Work, study",
        'a "b", c',
        r"a\b, c",
    ]


@pytest.mark.parametrize("topic", ["Work, study", 'a "b", c', r"a\b, c", "50%_off"])
def test_special_topics_match_standalone_and_with_uncategorized(monkeypatch, topic):
    vocab = [
        {"id": "v-match", "headword": "alpha", "source_type": "manual", "topic": topic, "is_archived": False, "is_skipped": False, "is_pending": False},
        {"id": "v-null", "headword": "beta", "source_type": "used_well", "topic": None, "is_archived": False, "is_skipped": False, "is_pending": False},
        {"id": "v-other", "headword": "gamma", "source_type": "manual", "topic": "Other", "is_archived": False, "is_skipped": False, "is_pending": False},
    ]
    client = _FakeClient(vocab=vocab)
    authz = _patch(monkeypatch, client)

    solo = _run(fc.preview_stack(fc.PreviewRequest(filter_config={"topics": [topic]}), authorization=authz))
    assert solo["card_count"] == 1
    assert solo["preview_headwords"] == ["alpha"]

    with_null = _run(fc.preview_stack(
        fc.PreviewRequest(filter_config={"topics": [topic, fc._UNCATEGORIZED_TOPIC]}),
        authorization=authz,
    ))
    assert with_null["card_count"] == 2
    assert set(with_null["preview_headwords"]) == {"alpha", "beta"}
