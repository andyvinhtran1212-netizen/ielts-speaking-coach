"""RED-before-GREEN tests for mục 836 đợt 2 (D-1061):
- Fake DB enforces PostgREST's 1,000-row SELECT cap and rejects in_()/not.in_() > 200 IDs.
- _fetch_reviews_by_vocab handles 450, 1,001, and 2,500 reviewed cards without swallowing errors.
- auto:needs_review count matches opened cards for 450 lapsed words (no 500, order preserved).
- Failing review chunk raises (route returns 500) instead of presenting cards as never reviewed.
- start_d1_session blocks archived/pending vocab even when vocab_ids > 200.
- list_d1_exercises and start_d1_session paginate vocabulary_exercise_attempts past 1,000 rows
  and raise HTTP 500 on attempts read failure instead of treating learner as 0 attempts.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest
from fastapi import HTTPException

from routers import exercises as ex
from routers import flashcards as fc

_POSTGREST_MAX_ROWS = 1000
_MAX_IN_IDS = 200


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _NotProxy:
    def __init__(self, q: "_StrictFakeQuery"):
        self._q = q

    def in_(self, col: str, vals):
        vals_list = list(vals)
        if len(vals_list) > _MAX_IN_IDS:
            raise RuntimeError(f"PostgREST 400: URI too long (not.in. {len(vals_list)} ids > {_MAX_IN_IDS})")
        self._q._filters.append(("not_in", col, set(vals_list)))
        return self._q

    def is_(self, col: str, val):
        self._q._filters.append(("not_is", col, val))
        return self._q


class _StrictFakeQuery:
    def __init__(self, client: "_StrictFakeClient", table: str):
        self._client = client
        self._table = table
        self._filters: list[tuple] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._insert_payload = None
        self.not_ = _NotProxy(self)

    def select(self, cols: str = "*", count: str | None = None):
        return self

    def insert(self, payload):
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

    def in_(self, col: str, vals):
        vals_list = list(vals)
        if len(vals_list) > _MAX_IN_IDS:
            raise RuntimeError(f"PostgREST 400: URI too long (in. {len(vals_list)} ids > {_MAX_IN_IDS})")
        self._filters.append(("in_", col, set(vals_list)))
        return self

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, desc))
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        self._client.calls.append(self._table)
        call_no = self._client.table_call_counts.get(self._table, 0) + 1
        self._client.table_call_counts[self._table] = call_no
        if self._client.fail_on.get(self._table) == call_no:
            raise RuntimeError(f"Injected DB error on {self._table} call #{call_no}")

        if self._insert_payload is not None:
            row = dict(self._insert_payload)
            row.setdefault("id", f"ins-{call_no}")
            self._client.tables.setdefault(self._table, []).append(row)
            return SimpleNamespace(data=[row], count=1)

        rows = list(self._client.tables.get(self._table, []))
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "neq":
                rows = [r for r in rows if r.get(col) != val]
            elif kind == "gt":
                rows = [r for r in rows if (r.get(col) or 0) > val]
            elif kind == "in_":
                rows = [r for r in rows if r.get(col) in val]
            elif kind == "not_in":
                rows = [r for r in rows if r.get(col) not in val]
            elif kind == "not_is":
                if val == "null":
                    rows = [r for r in rows if r.get(col) is not None]

        for col, desc in reversed(self._orders):
            rows.sort(
                key=lambda r, c=col: (r.get(c) is None, r.get(c) if r.get(c) is not None else ""),
                reverse=desc,
            )

        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]

        # Enforce PostgREST 1,000-row cap on every response.
        rows = rows[:_POSTGREST_MAX_ROWS]
        return SimpleNamespace(data=rows, count=len(rows))


class _StrictFakeClient:
    def __init__(self, tables: dict[str, list[dict]], *, fail_on: dict[str, int] | None = None):
        self.tables = tables
        self.fail_on = fail_on or {}
        self.calls: list[str] = []
        self.table_call_counts: dict[str, int] = {}

    def table(self, name: str) -> _StrictFakeQuery:
        return _StrictFakeQuery(self, name)


def _vocab_row(vid: str, *, archived: bool = False, pending: bool = False) -> dict:
    return {
        "id": vid,
        "headword": f"word-{vid}",
        "audio_headword": None,
        "definition_vi": f"nghĩa {vid}",
        "definition_en": f"def {vid}",
        "ipa": "",
        "example_sentence": "",
        "context_sentence": "",
        "topic": None,
        "category": None,
        "source_type": "manual",
        "created_at": "2026-12-01T00:00:00+00:00",
        "is_archived": archived,
        "is_skipped": False,
        "is_pending": pending,
    }


def _review_row(idx: int, vid: str, *, lapse_count: int = 1, ease_factor: float = 2.5) -> dict:
    return {
        "id": f"rev-{idx:05d}",
        "vocabulary_id": vid,
        "interval_days": 5,
        "ease_factor": ease_factor,
        "review_count": 3,
        "lapse_count": lapse_count,
        "last_reviewed_at": "2026-12-20T00:00:00+00:00",
        "next_review_at": "2026-12-25T00:00:00+00:00",
    }


@pytest.mark.parametrize("n", [450, 1001, 2500])
def test_fetch_reviews_by_vocab_handles_large_lists(n: int):
    vocab_ids = [f"v-{i:05d}" for i in range(n)]
    reviews = [_review_row(i, vid) for i, vid in enumerate(vocab_ids)]
    sb = _StrictFakeClient({"flashcard_reviews": reviews})

    review_map = fc._fetch_reviews_by_vocab(sb, vocab_ids)
    assert len(review_map) == n
    assert review_map[vocab_ids[0]]["vocabulary_id"] == vocab_ids[0]
    assert review_map[vocab_ids[-1]]["vocabulary_id"] == vocab_ids[-1]


def test_struggling_stack_count_matches_cards_for_450_lapsed_words(monkeypatch):
    n = 450
    vocab_rows = [_vocab_row(f"v-{i:05d}") for i in range(n)]
    reviews = [
        _review_row(
            i,
            f"v-{i:05d}",
            lapse_count=(i % 7) + 1,
            ease_factor=round(1.3 + (i % 5) * 0.2, 2),
        )
        for i in range(n)
    ]
    sb = _StrictFakeClient({"user_vocabulary": vocab_rows, "flashcard_reviews": reviews})

    async def _fake_user(_auth):
        return {"id": "user-836"}

    monkeypatch.setattr(fc, "get_supabase_user", _fake_user)
    monkeypatch.setattr(fc, "_require_flashcards_enabled", lambda _uid: None)
    monkeypatch.setattr(fc, "_user_sb", lambda _tok: sb)

    count = fc._count_struggling_vocab(sb)
    assert count == n

    res = _run(fc.list_cards_in_stack("auto:needs_review", authorization="Bearer tok"))
    cards = res["cards"]
    assert len(cards) == count == n

    # Highest lapse_count first, then lowest ease_factor.
    sort_keys = [(-c["review"]["lapse_count"], c["review"]["ease_factor"]) for c in cards]
    assert sort_keys == sorted(sort_keys)


def test_fetch_reviews_chunk_failure_raises_instead_of_returning_empty(monkeypatch):
    vocab_ids = [f"v-{i:05d}" for i in range(450)]
    vocab_rows = [_vocab_row(vid) for vid in vocab_ids]
    reviews = [_review_row(i, vid, lapse_count=2) for i, vid in enumerate(vocab_ids)]
    # In _fetch_reviews_by_vocab, call #2 fails -> must raise!
    sb_unit = _StrictFakeClient(
        {"flashcard_reviews": reviews},
        fail_on={"flashcard_reviews": 2},
    )
    with pytest.raises(RuntimeError, match="Injected DB error"):
        fc._fetch_reviews_by_vocab(sb_unit, vocab_ids)

    # In list_cards_in_stack("auto:needs_review"): call #1 reads lapsed reviews,
    # call #2 reads reviews bulk-fetch chunk 1, call #3 fails -> must return 500!
    sb_route = _StrictFakeClient(
        {"user_vocabulary": vocab_rows, "flashcard_reviews": reviews},
        fail_on={"flashcard_reviews": 3},
    )

    async def _fake_user(_auth):
        return {"id": "user-836"}

    monkeypatch.setattr(fc, "get_supabase_user", _fake_user)
    monkeypatch.setattr(fc, "_require_flashcards_enabled", lambda _uid: None)
    monkeypatch.setattr(fc, "_user_sb", lambda _tok: sb_route)

    with pytest.raises(HTTPException) as exc_info:
        _run(fc.list_cards_in_stack("auto:needs_review", authorization="Bearer tok"))
    assert exc_info.value.status_code == 500


def test_start_d1_session_excludes_archived_vocab_when_over_200_ids(monkeypatch):
    total = 250
    vocab_rows = [_vocab_row(f"v-{i:05d}", archived=(i >= 2)) for i in range(total)]
    pers_questions = [
        {
            "id": f"pq-{i:05d}",
            "vocabulary_id": f"v-{i:05d}",
            "context_sentence": f"Sentence {i}",
            "blank_position_start": 0,
            "blank_position_end": 4,
            "target_answer": "word",
            "options": ["word", "a", "b", "c"],
            "hint": "",
            "is_active": True,
        }
        for i in range(total)
    ]
    sb = _StrictFakeClient(
        {
            "vocabulary_exercise_attempts": [],
            "user_d1_questions": pers_questions,
            "user_vocabulary": vocab_rows,
            "vocabulary_exercises": [],
        }
    )

    async def _fake_user(_auth):
        return {"id": "user-836"}

    async def _noop():
        return None

    monkeypatch.setattr(ex, "get_supabase_user", _fake_user)
    monkeypatch.setattr(ex, "_require_d1_enabled", lambda _uid: None)
    monkeypatch.setattr(ex, "ablock_new_work", _noop)
    monkeypatch.setattr(ex, "_user_sb", lambda _tok: sb)
    monkeypatch.setattr(ex, "_service_sb", lambda: sb)
    monkeypatch.setattr(ex.rate_limit, "enforce_exercise_session_capacity", lambda **_kw: None)
    monkeypatch.setattr(ex, "_safe_event", lambda *_a, **_kw: None)

    res = _run(ex.start_d1_session(ex.StartSessionRequest(size=10), authorization="Bearer tok"))
    returned_ids = {item["id"] for item in res["exercises"]}
    assert returned_ids == {"pq-00000", "pq-00001"}


def test_d1_attempts_over_1000_do_not_reappear_and_db_error_returns_500(monkeypatch):
    attempts = [
        {"id": f"att-{i:05d}", "exercise_id": f"ex-{i:05d}", "exercise_type": "D1"}
        for i in range(1001)
    ]
    # Include the 1,001st attempted exercise + 1 brand-new unattempted exercise.
    vocab_exercises = [
        {
            "id": "ex-01000",
            "exercise_type": "D1",
            "status": "published",
            "content_payload": {"sentence": "Old attempted", "options": ["a", "b", "c", "d"], "correct_index": 0},
            "created_at": "2026-12-20T00:00:00+00:00",
        },
        {
            "id": "ex-new-1",
            "exercise_type": "D1",
            "status": "published",
            "content_payload": {"sentence": "Brand new", "options": ["a", "b", "c", "d"], "correct_index": 0},
            "created_at": "2026-12-21T00:00:00+00:00",
        },
    ]

    async def _fake_user(_auth):
        return {"id": "user-836"}

    async def _noop():
        return None

    monkeypatch.setattr(ex, "get_supabase_user", _fake_user)
    monkeypatch.setattr(ex, "_require_d1_enabled", lambda _uid: None)
    monkeypatch.setattr(ex, "ablock_new_work", _noop)
    monkeypatch.setattr(ex.rate_limit, "enforce_exercise_session_capacity", lambda **_kw: None)
    monkeypatch.setattr(ex, "_safe_event", lambda *_a, **_kw: None)

    sb_list = _StrictFakeClient(
        {
            "vocabulary_exercise_attempts": attempts,
            "vocabulary_exercises": vocab_exercises,
        }
    )
    monkeypatch.setattr(ex, "_user_sb", lambda _tok: sb_list)
    listed = _run(ex.list_d1_exercises(limit=5, authorization="Bearer tok"))
    assert [r["id"] for r in listed] == ["ex-new-1"]

    sb_start = _StrictFakeClient(
        {
            "vocabulary_exercise_attempts": attempts,
            "user_d1_questions": [],
            "vocabulary_exercises": vocab_exercises,
        }
    )
    monkeypatch.setattr(ex, "_user_sb", lambda _tok: sb_start)
    monkeypatch.setattr(ex, "_service_sb", lambda: sb_start)
    started = _run(ex.start_d1_session(ex.StartSessionRequest(size=5), authorization="Bearer tok"))
    # Admin fallback prefers unattempted first; ex-01000 must NOT be offered as unattempted.
    assert started["exercises"][0]["id"] == "ex-new-1"

    # When attempts lookup fails, neither route may pretend learner has 0 attempts.
    sb_fail_list = _StrictFakeClient(
        {
            "vocabulary_exercise_attempts": attempts,
            "vocabulary_exercises": vocab_exercises,
        },
        fail_on={"vocabulary_exercise_attempts": 1},
    )
    monkeypatch.setattr(ex, "_user_sb", lambda _tok: sb_fail_list)
    with pytest.raises(HTTPException) as exc_list:
        _run(ex.list_d1_exercises(limit=5, authorization="Bearer tok"))
    assert exc_list.value.status_code == 500

    sb_fail_start = _StrictFakeClient(
        {
            "vocabulary_exercise_attempts": attempts,
            "user_d1_questions": [],
            "vocabulary_exercises": vocab_exercises,
        },
        fail_on={"vocabulary_exercise_attempts": 1},
    )
    monkeypatch.setattr(ex, "_user_sb", lambda _tok: sb_fail_start)
    with pytest.raises(HTTPException) as exc_start:
        _run(ex.start_d1_session(ex.StartSessionRequest(size=5), authorization="Bearer tok"))
    assert exc_start.value.status_code == 500
