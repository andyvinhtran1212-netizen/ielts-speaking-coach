"""Mục 944 · D-1218 (SPK-QUESTION-CACHE-REPEAT-1) — cache bypass, dedup & fallback guards."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from routers.admin import _common as admin_common
from services import gemini


def _q(text: str, qtype: str = "personal") -> dict:
    return {"question_text": text, "question_type": qtype}


def test_part1_fresh_bypasses_cache_and_dedups_first_attempt():
    cache_store: dict[tuple[int, str], list[dict]] = {
        (1, "hometown"): [_q(f"Old {i}?") for i in range(7)],
    }
    calls: list[str] = []

    async def fake_ai(prompt: str, **_kwargs):
        calls.append(prompt)
        if len(calls) == 1:
            # First attempt includes a case/whitespace duplicate
            return [
                _q("New 1?"),
                _q("  new   1? "),
                _q("New 2?"),
            ]
        return [_q("New 2?"), _q("New 3?")]

    with (
        patch.object(gemini, "_cache_get", side_effect=lambda part, topic: cache_store.get((part, topic.lower()))),
        patch.object(gemini, "_cache_set", side_effect=lambda part, topic, questions: cache_store.__setitem__((part, topic.lower()), questions)),
        patch.object(gemini, "_call_gemini", side_effect=fake_ai),
    ):
        # fresh=False uses cache
        res_cached = asyncio.run(gemini.generate_part1_questions("Hometown", count=3, fresh=False))
        assert [q["question_text"] for q in res_cached] == ["Old 0?", "Old 1?", "Old 2?"]
        assert len(calls) == 0

        # fresh=True bypasses cache, dedups first attempt AND retry, writes new set
        res_fresh = asyncio.run(gemini.generate_part1_questions("Hometown", count=3, fresh=True))
        assert [q["question_text"] for q in res_fresh] == ["New 1?", "New 2?", "New 3?"]
        assert len(calls) == 2
        assert [q["question_text"] for q in cache_store[(1, "hometown")]] == ["New 1?", "New 2?", "New 3?"]


def test_part1_cache_too_small_refetches():
    cache_store: dict[tuple[int, str], list[dict]] = {
        (1, "music"): [_q("Old 1?"), _q("Old 2?"), _q("Old 3?")],
    }
    calls = 0

    async def fake_ai(_prompt: str, **_kwargs):
        nonlocal calls
        calls += 1
        return [_q(f"Music {i}?") for i in range(6)]

    with (
        patch.object(gemini, "_cache_get", side_effect=lambda part, topic: cache_store.get((part, topic.lower()))),
        patch.object(gemini, "_cache_set", side_effect=lambda part, topic, questions: cache_store.__setitem__((part, topic.lower()), questions)),
        patch.object(gemini, "_call_gemini", side_effect=fake_ai),
    ):
        res = asyncio.run(gemini.generate_part1_questions("Music", count=6, fresh=False))
    assert calls == 1
    assert len(res) == 6
    assert len({q["question_text"] for q in res}) == 6


def test_part1_fallback_not_cached_and_not_duplicated_across_topics():
    cache_writes: list = []

    async def empty_ai(_prompt: str, **_kwargs):
        return []

    with (
        patch.object(gemini, "_cache_get", return_value=None),
        patch.object(gemini, "_cache_set", side_effect=lambda part, topic, qs: cache_writes.append((part, topic, qs))),
        patch.object(gemini, "_call_gemini", side_effect=empty_ai),
    ):
        a = asyncio.run(gemini.generate_part1_questions("Food", count=2))
        used = {q["question_text"] for q in a}
        b = asyncio.run(gemini.generate_part1_questions("Work", count=2, exclude_texts=used))

    assert len(a) == 2 and len(b) == 2
    assert {q["question_text"] for q in a}.isdisjoint({q["question_text"] for q in b})
    assert cache_writes == []


def test_part1_reject_fallback_raises_insufficient_questions():
    async def short_ai(_prompt: str, **_kwargs):
        return [_q("Only one?")]

    with (
        patch.object(gemini, "_cache_get", return_value=None),
        patch.object(gemini, "_cache_set") as cache_set,
        patch.object(gemini, "_call_gemini", side_effect=short_ai),
    ):
        with pytest.raises(gemini.InsufficientQuestionsError):
            asyncio.run(gemini.generate_part1_questions("Food", count=3, fresh=True, reject_fallback=True))
    cache_set.assert_not_called()


def test_part2_fresh_bypasses_cache():
    cache = {(2, "trip"): {"question_text": "Old cue", "cue_card_bullets": ["a", "b", "c"]}}
    calls = 0

    async def fake_ai(_prompt: str, **_kwargs):
        nonlocal calls
        calls += 1
        return {"question_text": "New cue", "cue_card_bullets": ["x", "y", "z"]}

    with (
        patch.object(gemini, "_cache_get", side_effect=lambda part, topic: cache.get((part, topic.lower()))),
        patch.object(gemini, "_cache_set", side_effect=lambda part, topic, questions: cache.__setitem__((part, topic.lower()), questions)),
        patch.object(gemini, "_call_gemini", side_effect=fake_ai),
    ):
        res = asyncio.run(gemini.generate_part2_cuecard("Trip", fresh=True))
    assert calls == 1
    assert res["question_text"] == "New cue"
    assert cache[(2, "trip")]["question_text"] == "New cue"


def test_part3_dedups_first_attempt_and_skips_cache_on_fallback():
    cache_writes: list = []

    async def dup_ai(_prompt: str, **_kwargs):
        return [
            _q("Why does society change?", "opinion"),
            _q("  why  does society change? ", "opinion"),
        ]

    with (
        patch.object(gemini, "_cache_get", return_value=None),
        patch.object(gemini, "_cache_set", side_effect=lambda part, topic, qs: cache_writes.append((part, topic, qs))),
        patch.object(gemini, "_call_gemini", side_effect=dup_ai),
    ):
        res = asyncio.run(gemini.generate_part3_questions("Society", count=3))
    assert len(res) == 3
    assert len({" ".join(q["question_text"].split()).lower() for q in res}) == 3
    assert cache_writes == []


def test_admin_replace_existing_keeps_old_questions_when_ai_short():
    existing_row = {"id": "old-1", "topic_id": "t-1", "part": 1, "order_num": 1, "question_text": "Keep me?", "is_active": True}

    class _Query:
        def __init__(self, table: str):
            self.table = table
            self.op = "select"

        def select(self, *_args, **_kwargs):
            self.op = "select"
            return self

        def eq(self, *_args, **_kwargs):
            return self

        def limit(self, *_args, **_kwargs):
            return self

        def delete(self):
            raise AssertionError("Must NOT delete old questions when AI returns insufficient questions")

        def insert(self, *_args, **_kwargs):
            raise AssertionError("Must NOT insert fallback questions when replace_existing=True")

        def execute(self):
            if self.table == "topics":
                return SimpleNamespace(data=[{"id": "t-1", "title": "Hometown", "part": 1}])
            return SimpleNamespace(data=[existing_row], count=1)

    class _DB:
        def table(self, name: str):
            return _Query(name)

    with (
        patch.object(admin_common, "supabase_admin", _DB()),
        patch.object(
            admin_common,
            "generate_part1_questions",
            new=AsyncMock(side_effect=gemini.InsufficientQuestionsError("short")),
        ) as gen_p1,
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(admin_common._generate_questions_for_topic("t-1", "admin-1", replace_existing=True))
    assert exc.value.status_code == 502
    gen_p1.assert_awaited_once_with(
        "Hometown",
        count=7,
        user_id="admin-1",
        fresh=True,
        reject_fallback=True,
    )


def test_full_test_part1_groups_duplicate_and_single_topics_without_repeats():
    from routers import questions as q_router

    seen_calls: list[tuple[str, int, set[str]]] = []

    async def fake_gen(topic: str, count: int = 3, user_id: str | None = None, *, exclude_texts=None, **_kwargs):
        seen_calls.append((topic, count, set(exclude_texts or ())))
        return [_q(f"{topic} Q{i}?") for i in range(count)]

    class _InsertQuery:
        def __init__(self):
            self.inserted = []

        def insert(self, rows: list[dict]):
            self.inserted = rows
            return self

        def select(self, *_args, **_kwargs):
            return self

        def eq(self, *_args, **_kwargs):
            return self

        def order(self, *_args, **_kwargs):
            return self

        def limit(self, *_args, **_kwargs):
            return self

        def execute(self):
            return SimpleNamespace(data=self.inserted)

    def _run(topic: str):
        seen_calls.clear()
        q_obj = _InsertQuery()

        class _Chain:
            def __init__(self, data):
                self._data = data

            def select(self, *_a, **_k):
                return self

            def eq(self, *_a, **_k):
                return self

            def order(self, *_a, **_k):
                return self

            def limit(self, *_a, **_k):
                return self

            def execute(self):
                return SimpleNamespace(data=self._data)

        class _DB:
            def table(self, name: str):
                if name == "sessions":
                    return _Chain([{
                        "id": "sess-944",
                        "user_id": "u-1",
                        "part": 1,
                        "topic": topic,
                        "mode": "test_full",
                        "status": "active",
                        "class_assignment_item_id": None,
                        "resume_expires_at": None,
                    }])
                if name == "questions":
                    return q_obj
                return _Chain([])

        with (
            patch.object(q_router, "get_supabase_user", new=AsyncMock(return_value={"id": "u-1"})),
            patch.object(q_router, "supabase_admin", _DB()),
            patch.object(q_router, "require_resume_active", return_value=None),
            patch.object(q_router, "require_speaking_entitlement", return_value=None),
            patch.object(q_router, "_load_pinned_class_questions", return_value=None),
            patch.object(q_router, "generate_part1_questions", side_effect=fake_gen),
        ):
            res = asyncio.run(q_router.generate_questions("sess-944", authorization="Bearer fake"))
        return res, list(seen_calls)

    res_dup, calls_dup = _run("Food|||food|||Work")
    assert [(t, c) for t, c, _ in calls_dup] == [("Food", 6), ("Work", 3)]
    assert len(res_dup) == 9
    assert len({r["question_text"] for r in res_dup}) == 9
    assert [r["subtopic"] for r in res_dup] == ["Food"] * 3 + ["food"] * 3 + ["Work"] * 3
    assert len(calls_dup[1][2]) == 6  # Work received Food's 6 questions in exclude_texts

    res_one, calls_one = _run("Food")
    assert [(t, c) for t, c, _ in calls_one] == [("Food", 9)]
    assert len(res_one) == 9
    assert len({r["question_text"] for r in res_one}) == 9
