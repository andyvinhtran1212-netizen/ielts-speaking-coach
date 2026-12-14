"""Tests for D-204 (`VOCAB-BANK-PAGING-1`) — paginated user_vocabulary and SRS lookup."""

from __future__ import annotations

import asyncio
import logging
from types import SimpleNamespace

from routers import vocabulary_bank as vb
from tests.loop_gate import LoopGate, WAIT, until


_POSTGREST_MAX_ROWS = 1000


def _run(coro):
    return asyncio.run(coro)


class _PagedBuilder:
    """In-memory PostgREST query stub that caps unpaged/page responses at
    `_POSTGREST_MAX_ROWS` (1000), evaluates `.eq`/`.neq`/`.order`/`.range`,
    and records query calls for assertions."""

    def __init__(self, parent, table_name: str):
        self._parent = parent
        self._table = table_name
        self._filters: list[tuple[str, str, object]] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._upsert: tuple[dict, str | None] | None = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val):
        self._filters.append(("neq", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, tuple(vals)))
        return self

    def order(self, col: str, *, desc: bool = False):
        self._orders.append((col, desc))
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, count: int):
        self._limit = count
        return self

    def upsert(self, row: dict, on_conflict: str | None = None):
        self._upsert = (row, on_conflict)
        return self

    def execute(self):
        self._parent.calls.append(
            {
                "table": self._table,
                "filters": list(self._filters),
                "orders": list(self._orders),
                "range": self._range,
                "limit": self._limit,
                "upsert": self._upsert,
            }
        )
        if self._parent.on_execute is not None:
            self._parent.on_execute(self._table)

        if self._upsert is not None:
            row, _ = self._upsert
            return SimpleNamespace(data=[dict(row)], count=None)

        rows = [dict(r) for r in self._parent.tables.get(self._table, [])]
        for op, col, val in self._filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "neq":
                rows = [r for r in rows if r.get(col) != val]
            elif op == "in":
                rows = [r for r in rows if r.get(col) in val]

        # Apply multi-column deterministic sort in reverse key order.
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r: (r.get(col) is None, r.get(col) or ""), reverse=desc)

        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        rows = rows[:_POSTGREST_MAX_ROWS]
        return SimpleNamespace(data=rows, count=None)


class _PagedClient:
    def __init__(self, tables: dict[str, list[dict]], *, on_execute=None):
        self.tables = tables
        self.on_execute = on_execute
        self.calls: list[dict] = []

    def table(self, name: str):
        return _PagedBuilder(self, name)


def _patch_env(monkeypatch, client: _PagedClient, *, user_id: str = "user-paging"):
    seen_tokens: list[str] = []

    async def _fake_auth(authorization):
        assert authorization == "Bearer fake-user-jwt"
        return {"id": user_id}

    monkeypatch.setattr(vb, "_require_auth", _fake_auth)
    monkeypatch.setattr(vb, "_vocab_bank_enabled", lambda uid: uid == user_id)
    monkeypatch.setattr(vb, "_user_sb", lambda token: seen_tokens.append(token) or client)
    monkeypatch.setattr(vb, "_fire_event", lambda *_a, **_k: None)
    return seen_tokens


def _make_vocab_rows(count: int, *, user_id: str = "user-paging") -> list[dict]:
    rows = []
    # Include a created_at tie on items 0000 and 0001 to verify secondary id desc tie-break.
    for i in range(count):
        ts = "2026-12-01T00:00:00+00:00" if i < 2 else f"2026-{(i // 300) + 1:02d}-{(i % 28) + 1:02d}T{i % 24:02d}:00:00+00:00"
        rows.append(
            {
                "id": f"v-{i:05d}",
                "user_id": user_id,
                "headword": f"word-{i:05d}",
                "source_type": "manual" if i % 2 == 0 else "used_well",
                "is_archived": False,
                "is_skipped": False,
                "is_pending": False,
                "created_at": ts,
            }
        )
    # Shuffle input order so test proves SQL ordering drives pagination order.
    return list(reversed(rows))


def test_list_vocab_pages_2300_rows_in_deterministic_order(monkeypatch):
    vocab_rows = _make_vocab_rows(2300)
    client = _PagedClient({"user_vocabulary": vocab_rows, "flashcard_reviews": []})
    seen_tokens = _patch_env(monkeypatch, client)

    result = _run(vb.list_vocab(status=None, source_type=None, authorization="Bearer fake-user-jwt"))

    assert seen_tokens == ["fake-user-jwt"]
    assert len(result) == 2300
    assert len({r["id"] for r in result}) == 2300

    vocab_calls = [c for c in client.calls if c["table"] == "user_vocabulary"]
    assert [c["range"] for c in vocab_calls] == [(0, 999), (1000, 1999), (2000, 2999)]
    for call in vocab_calls:
        assert call["orders"] == [("created_at", True), ("id", True)]
        assert ("neq", "source_type", "needs_review") in call["filters"]
        assert ("eq", "is_archived", False) in call["filters"]
        assert ("eq", "is_skipped", False) in call["filters"]
        assert ("eq", "is_pending", False) in call["filters"]

    # First two rows share created_at and tie-break by id desc (v-00001 before v-00000).
    assert result[0]["id"] == "v-00001"
    assert result[1]["id"] == "v-00000"


def test_list_vocab_derives_mastery_when_srs_rows_exceed_1000(monkeypatch):
    vocab_rows = _make_vocab_rows(1250)
    # Place 1,250 SRS rows across 2 pages; page-2 item v-00100 gets mastered threshold.
    srs_rows = []
    for i in range(1250):
        vid = f"v-{i:05d}"
        is_mastered_target = vid == "v-00100"
        srs_rows.append(
            {
                "id": f"srs-{i:05d}",
                "user_id": "user-paging",
                "vocabulary_id": vid,
                "interval_days": 30 if is_mastered_target else 1,
                "lapse_count": 0 if is_mastered_target else 1,
                "review_count": 5 if is_mastered_target else 1,
                "ease_factor": 2.5,
                "next_review_at": None,
                "last_reviewed_at": None,
            }
        )
    # Reverse so deterministic order ("vocabulary_id", "id") actually matters across pages.
    srs_rows.reverse()

    client = _PagedClient({"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows})
    _patch_env(monkeypatch, client)

    result = _run(vb.list_vocab(status=None, source_type=None, authorization="Bearer fake-user-jwt"))
    by_id = {r["id"]: r for r in result}
    assert len(result) == 1250
    assert by_id["v-00100"]["mastery_status"] == "mastered"
    assert by_id["v-01200"]["mastery_status"] == "learning"

    srs_calls = [c for c in client.calls if c["table"] == "flashcard_reviews"]
    assert [c["range"] for c in srs_calls] == [(0, 999), (1000, 1999)]
    for call in srs_calls:
        assert call["orders"] == [("vocabulary_id", False), ("id", False)]


def test_list_vocab_filters_status_and_source_type_across_pages(monkeypatch):
    vocab_rows = _make_vocab_rows(2200)
    # Pick one manual item from page 1 and one manual item from page 2 to be mastered.
    srs_rows = [
        {
            "id": "srs-a",
            "user_id": "user-paging",
            "vocabulary_id": "v-02198",  # even -> manual, newest
            "interval_days": 25,
            "lapse_count": 0,
            "review_count": 3,
            "ease_factor": 2.5,
            "next_review_at": None,
            "last_reviewed_at": None,
        },
        {
            "id": "srs-b",
            "user_id": "user-paging",
            "vocabulary_id": "v-00002",  # even -> manual, oldest (second page after filtering manual)
            "interval_days": 25,
            "lapse_count": 0,
            "review_count": 4,
            "ease_factor": 2.5,
            "next_review_at": None,
            "last_reviewed_at": None,
        },
        {
            "id": "srs-c",
            "user_id": "user-paging",
            "vocabulary_id": "v-00003",  # odd -> used_well, excluded by source_type='manual'
            "interval_days": 25,
            "lapse_count": 0,
            "review_count": 4,
            "ease_factor": 2.5,
            "next_review_at": None,
            "last_reviewed_at": None,
        },
    ]
    client = _PagedClient({"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows})
    _patch_env(monkeypatch, client)

    filtered = _run(vb.list_vocab(status="mastered", source_type="manual", authorization="Bearer fake-user-jwt"))
    assert {r["id"] for r in filtered} == {"v-02198", "v-00002"}

    vocab_calls = [c for c in client.calls if c["table"] == "user_vocabulary"]
    assert [c["range"] for c in vocab_calls] == [(0, 999), (1000, 1999)]
    for call in vocab_calls:
        assert ("eq", "source_type", "manual") in call["filters"]
        assert ("neq", "source_type", "needs_review") not in call["filters"]


def test_list_vocab_warns_when_20_page_cap_reached(monkeypatch, caplog):
    cap_plus = (vb._VOCAB_MAX_PAGES * vb._VOCAB_PAGE_SIZE) + 100
    vocab_rows = [
        {
            "id": f"v-{i:05d}",
            "user_id": "user-paging",
            "headword": f"w-{i}",
            "source_type": "manual",
            "is_archived": False,
            "is_skipped": False,
            "is_pending": False,
            "created_at": "2026-12-01T00:00:00+00:00",
        }
        for i in range(cap_plus)
    ]
    srs_rows = [
        {
            "id": f"srs-{i:05d}",
            "user_id": "user-paging",
            "vocabulary_id": f"v-{i:05d}",
            "interval_days": 1,
            "lapse_count": 0,
            "review_count": 1,
            "ease_factor": 2.5,
            "next_review_at": None,
            "last_reviewed_at": None,
        }
        for i in range(cap_plus)
    ]
    client = _PagedClient({"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows})
    _patch_env(monkeypatch, client)

    caplog.set_level(logging.WARNING, logger="routers.vocabulary_bank")
    result = _run(vb.list_vocab(status=None, source_type=None, authorization="Bearer fake-user-jwt"))

    assert len(result) == vb._VOCAB_MAX_PAGES * vb._VOCAB_PAGE_SIZE
    vocab_calls = [c for c in client.calls if c["table"] == "user_vocabulary"]
    srs_calls = [c for c in client.calls if c["table"] == "flashcard_reviews"]
    assert len(vocab_calls) == vb._VOCAB_MAX_PAGES
    assert len(srs_calls) == vb._VOCAB_MAX_PAGES
    warnings = [r.message for r in caplog.records if r.levelno == logging.WARNING]
    assert any("list_vocab hit 20-page cap" in msg for msg in warnings)
    assert any("_fetch_srs_lookup hit 20-page cap" in msg for msg in warnings)


def test_list_vocab_offloads_paged_reads_to_threadpool(monkeypatch):
    gate = LoopGate()

    def on_execute(table: str):
        if table == "user_vocabulary":
            gate.park()

    client = _PagedClient(
        {
            "user_vocabulary": _make_vocab_rows(2),
            "flashcard_reviews": [],
        },
        on_execute=on_execute,
    )
    _patch_env(monkeypatch, client)

    async def scenario():
        req = asyncio.create_task(
            vb.list_vocab(status=None, source_type=None, authorization="Bearer fake-user-jwt")
        )
        try:
            entered = await until(lambda: gate.inside >= 1, stop=req)
            responsive_while_parked = entered and not req.done() and not gate.released
        finally:
            gate.release()
        rows = await asyncio.wait_for(req, WAIT)
        return rows, responsive_while_parked

    rows, responsive_while_parked = _run(scenario())
    assert not gate.timed_out
    assert responsive_while_parked
    assert len(rows) == 2


def _make_srs_rows(count: int, *, mastered_ids: set[str] | None = None) -> list[dict]:
    mastered = mastered_ids or set()
    return [
        {
            "id": f"srs-{i:05d}",
            "user_id": "user-paging",
            "vocabulary_id": f"v-{i:05d}",
            "interval_days": 30 if f"v-{i:05d}" in mastered else 1,
            "lapse_count": 0 if f"v-{i:05d}" in mastered else 1,
            "review_count": 5 if f"v-{i:05d}" in mastered else 1,
            "ease_factor": 2.5,
            "next_review_at": None,
            "last_reviewed_at": None,
        }
        for i in range(count)
    ]


def _run_with_loop_gate(coro_factory, gate: LoopGate):
    async def scenario():
        req = asyncio.create_task(coro_factory())
        try:
            entered = await until(lambda: gate.inside >= 1, stop=req)
            responsive_while_parked = entered and not req.done() and not gate.released
        finally:
            gate.release()
        result = await asyncio.wait_for(req, WAIT)
        return result, responsive_while_parked

    result, responsive_while_parked = _run(scenario())
    assert not gate.timed_out
    assert responsive_while_parked
    return result


def test_get_vocab_detail_scopes_srs_to_single_vocab_and_offloads_to_threadpool(monkeypatch):
    gate = LoopGate()
    vocab_rows = _make_vocab_rows(5)
    srs_rows = _make_srs_rows(1500, mastered_ids={"v-00003"})

    def on_execute(table: str):
        if table == "flashcard_reviews":
            gate.park()

    client = _PagedClient(
        {"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows},
        on_execute=on_execute,
    )
    _patch_env(monkeypatch, client)

    detail = _run_with_loop_gate(
        lambda: vb.get_vocab_detail(vocab_id="v-00003", authorization="Bearer fake-user-jwt"),
        gate,
    )
    assert detail["id"] == "v-00003"
    assert detail["mastery_status"] == "mastered"

    srs_calls = [c for c in client.calls if c["table"] == "flashcard_reviews"]
    assert len(srs_calls) == 1
    assert ("eq", "vocabulary_id", "v-00003") in srs_calls[0]["filters"]
    assert srs_calls[0]["limit"] == 1
    assert srs_calls[0]["range"] is None


def test_update_vocab_status_scopes_srs_to_single_vocab_and_offloads_to_threadpool(monkeypatch):
    gate = LoopGate()
    vocab_rows = _make_vocab_rows(3)
    srs_rows = _make_srs_rows(1500)
    srs_rows[2]["review_count"] = 7
    srs_rows[2]["ease_factor"] = 2.8

    def on_execute(table: str):
        if table == "flashcard_reviews":
            gate.park()

    client = _PagedClient(
        {"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows},
        on_execute=on_execute,
    )
    _patch_env(monkeypatch, client)

    resp = _run_with_loop_gate(
        lambda: vb.update_vocab_status(
            vocab_id="v-00002",
            body=vb.VocabUpdateStatusRequest(mastered=True),
            authorization="Bearer fake-user-jwt",
        ),
        gate,
    )
    assert resp == {"ok": True, "mastery_status": "mastered"}

    srs_reads = [c for c in client.calls if c["table"] == "flashcard_reviews" and c["upsert"] is None]
    assert len(srs_reads) == 1
    assert ("eq", "vocabulary_id", "v-00002") in srs_reads[0]["filters"]
    assert srs_reads[0]["limit"] == 1

    srs_writes = [c for c in client.calls if c["table"] == "flashcard_reviews" and c["upsert"] is not None]
    assert len(srs_writes) == 1
    upsert_row, _ = srs_writes[0]["upsert"]
    assert upsert_row["review_count"] == 7
    assert upsert_row["ease_factor"] == 2.8


def test_get_vocab_stats_pages_and_offloads_to_threadpool(monkeypatch):
    gate = LoopGate()
    vocab_rows = _make_vocab_rows(1250)
    srs_rows = _make_srs_rows(1250, mastered_ids={"v-01150"})

    def on_execute(table: str):
        if table == "flashcard_reviews":
            gate.park()

    client = _PagedClient(
        {"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows},
        on_execute=on_execute,
    )
    _patch_env(monkeypatch, client)

    stats = _run_with_loop_gate(
        lambda: vb.get_vocab_stats(authorization="Bearer fake-user-jwt"),
        gate,
    )
    assert stats == {"total": 1250, "learning": 1249, "mastered": 1}

    vocab_calls = [c for c in client.calls if c["table"] == "user_vocabulary"]
    srs_calls = [c for c in client.calls if c["table"] == "flashcard_reviews"]
    assert [c["range"] for c in vocab_calls] == [(0, 999), (1000, 1999)]
    assert [c["range"] for c in srs_calls] == [(0, 999), (1000, 1999)]


def test_list_needs_review_and_get_recent_vocab_scope_srs_and_offload(monkeypatch):
    srs_rows = _make_srs_rows(1500, mastered_ids={"v-00001"})
    vocab_rows = [
        {
            "id": "v-00000",
            "user_id": "user-paging",
            "headword": "alpha",
            "source_type": "needs_review",
            "session_id": "sess-1",
            "is_archived": False,
            "is_skipped": False,
            "is_pending": False,
            "created_at": "2026-12-01T00:00:00+00:00",
        },
        {
            "id": "v-00001",
            "user_id": "user-paging",
            "headword": "beta",
            "source_type": "needs_review",
            "session_id": "sess-1",
            "is_archived": False,
            "is_skipped": False,
            "is_pending": False,
            "created_at": "2026-12-01T00:01:00+00:00",
        },
    ]

    gate_nr = LoopGate()
    client_nr = _PagedClient(
        {"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows},
        on_execute=lambda t: gate_nr.park() if t == "flashcard_reviews" else None,
    )
    _patch_env(monkeypatch, client_nr)
    nr_rows = _run_with_loop_gate(
        lambda: vb.list_needs_review(authorization="Bearer fake-user-jwt"),
        gate_nr,
    )
    assert {r["id"]: r["mastery_status"] for r in nr_rows} == {
        "v-00000": "learning",
        "v-00001": "mastered",
    }
    nr_srs = [c for c in client_nr.calls if c["table"] == "flashcard_reviews"]
    assert len(nr_srs) == 1
    assert ("in", "vocabulary_id", ("v-00001", "v-00000")) in nr_srs[0]["filters"]

    gate_rec = LoopGate()
    client_rec = _PagedClient(
        {"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows},
        on_execute=lambda t: gate_rec.park() if t == "flashcard_reviews" else None,
    )
    _patch_env(monkeypatch, client_rec)
    rec_rows = _run_with_loop_gate(
        lambda: vb.get_recent_vocab(session_id="sess-1", authorization="Bearer fake-user-jwt"),
        gate_rec,
    )
    assert {r["id"]: r["mastery_status"] for r in rec_rows} == {
        "v-00000": "learning",
        "v-00001": "mastered",
    }
    rec_srs = [c for c in client_rec.calls if c["table"] == "flashcard_reviews"]
    assert len(rec_srs) == 1
    assert ("in", "vocabulary_id", ("v-00000", "v-00001")) in rec_srs[0]["filters"]


def test_list_needs_review_chunks_srs_in_queries_at_100_ids(monkeypatch):
    vocab_rows = [
        {
            "id": f"v-{i:05d}",
            "user_id": "user-paging",
            "headword": f"nr-{i:05d}",
            "source_type": "needs_review",
            "is_archived": False,
            "is_skipped": False,
            "is_pending": False,
            "created_at": f"2026-12-01T{i // 60:02d}:{i % 60:02d}:00+00:00",
        }
        for i in range(250)
    ]
    srs_rows = _make_srs_rows(400, mastered_ids={"v-00245"})
    client = _PagedClient({"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows})
    _patch_env(monkeypatch, client)

    rows = _run(vb.list_needs_review(authorization="Bearer fake-user-jwt"))
    by_id = {r["id"]: r for r in rows}
    assert len(rows) == 250
    assert by_id["v-00245"]["mastery_status"] == "mastered"
    assert by_id["v-00010"]["mastery_status"] == "learning"

    srs_calls = [c for c in client.calls if c["table"] == "flashcard_reviews"]
    assert len(srs_calls) == 3
    chunk_sizes = [
        len(next(val for op, col, val in call["filters"] if op == "in" and col == "vocabulary_id"))
        for call in srs_calls
    ]
    assert chunk_sizes == [100, 100, 50]


def test_get_vocab_stats_scopes_srs_with_in_when_100_or_fewer_words(monkeypatch):
    vocab_rows = _make_vocab_rows(50)
    srs_rows = _make_srs_rows(1500, mastered_ids={"v-00005", "v-00042"})
    client = _PagedClient({"user_vocabulary": vocab_rows, "flashcard_reviews": srs_rows})
    _patch_env(monkeypatch, client)

    stats = _run(vb.get_vocab_stats(authorization="Bearer fake-user-jwt"))
    assert stats == {"total": 50, "learning": 48, "mastered": 2}

    srs_calls = [c for c in client.calls if c["table"] == "flashcard_reviews"]
    assert len(srs_calls) == 1
    in_ids = next(val for op, col, val in srs_calls[0]["filters"] if op == "in" and col == "vocabulary_id")
    assert len(in_ids) == 50
    assert srs_calls[0]["range"] is None
