"""Mục 950 · D-1227 (SPK-FALLBACK-NINE-QUESTIONS-1) route tests.

Verifies POST /sessions/{session_id}/questions/generate returns 9 distinct
fallback questions (3 per subtopic, exact order 1..9 and question_type) for
Full Test Part 1 when AI errors, returns empty, or returns too few rows, while
practice Part 1 keeps the first 3 rows of _FALLBACK_PART1 unchanged.
"""

from __future__ import annotations

from collections import Counter
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

import main
from routers import questions as questions_module

_EXPECTED_FULL_TEST_PART1 = [
    ("Daily Life", "Do you enjoy spending time outdoors?", "personal"),
    ("Daily Life", "How often do you use public transport?", "time"),
    ("Daily Life", "What do you usually do in the evenings?", "personal"),
    ("Technology", "What do you use your phone for most often?", "personal"),
    ("Technology", "How often do you use a computer?", "time"),
    ("Technology", "Do you think technology has improved daily life?", "opinion"),
    ("Society", "Do you know your neighbours well?", "personal"),
    ("Society", "Do people in your area often help each other?", "opinion"),
    ("Society", "Have you ever done any volunteer work?", "personal"),
]


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self._op = "select"
        self._payload = None

    def select(self, *_args, **_kwargs):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def eq(self, *_args, **_kwargs):
        return self

    def ilike(self, *_args, **_kwargs):
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, *_args, **_kwargs):
        return self

    def execute(self):
        if self.table == "sessions":
            return SimpleNamespace(data=[self.db.session_row])
        if self.table == "questions":
            if self._op == "insert":
                rows = [
                    {**r, "id": f"q-{i + 1}"}
                    for i, r in enumerate(self._payload)
                ]
                self.db.inserted_rows = [dict(r) for r in rows]
                return SimpleNamespace(data=rows)
            return SimpleNamespace(data=[])
        return SimpleNamespace(data=[])


class _FakeDB:
    def __init__(self, session_row: dict):
        self.session_row = session_row
        self.inserted_rows: list[dict] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)


def _call_generate(monkeypatch, *, mode: str, topic: str, fake_gen) -> tuple[list[dict], _FakeDB]:
    db = _FakeDB({
        "id": "sess-950",
        "part": 1,
        "topic": topic,
        "mode": mode,
        "status": "in_progress",
        "class_assignment_item_id": None,
        "resume_expires_at": None,
    })
    monkeypatch.setattr(questions_module, "get_supabase_user", AsyncMock(return_value={"id": "u-1"}))
    monkeypatch.setattr(questions_module, "require_resume_active", lambda _s: None)
    monkeypatch.setattr(questions_module, "require_speaking_entitlement", lambda _u, _s: None)
    monkeypatch.setattr(questions_module, "supabase_admin", db)
    monkeypatch.setattr(questions_module, "generate_part1_questions", fake_gen)
    monkeypatch.setattr(questions_module, "_load_from_library", lambda *_a, **_k: [])
    with TestClient(main.app) as client:
        res = client.post(
            "/sessions/sess-950/questions/generate",
            headers={"Authorization": "Bearer test"},
        )
    assert res.status_code == 200
    return res.json(), db


@pytest.mark.parametrize("case_name", ["ai_error", "ai_empty", "ai_too_short"])
def test_full_test_part1_fallback_returns_nine_distinct_questions(monkeypatch, case_name):
    async def fake_gen(topic: str, **_kwargs):
        if case_name == "ai_error":
            raise RuntimeError("gemini unavailable")
        if case_name == "ai_empty":
            return []
        # Too short: only 1 question per subtopic (3/9 total) so Full Test replaces the set
        return [{"question_text": f"Short question about {topic}?", "question_type": "personal"}]

    data, db = _call_generate(
        monkeypatch,
        mode="test_full",
        topic="Daily Life|||Technology|||Society",
        fake_gen=fake_gen,
    )
    assert len(data) == 9
    assert [row["order_num"] for row in data] == list(range(1, 10))
    assert len({row["question_text"] for row in data}) == 9
    assert Counter(row["subtopic"] for row in data) == {
        "Daily Life": 3,
        "Technology": 3,
        "Society": 3,
    }
    assert [
        (row["subtopic"], row["question_text"], row["question_type"])
        for row in data
    ] == _EXPECTED_FULL_TEST_PART1
    assert all(row.get("_fallback") is True for row in data)
    assert all("_fallback" not in row for row in db.inserted_rows)


@pytest.mark.parametrize("case_name", ["ai_error", "ai_empty"])
def test_practice_part1_fallback_keeps_first_three_questions(monkeypatch, case_name):
    async def fake_gen(_topic: str, **_kwargs):
        if case_name == "ai_error":
            raise RuntimeError("gemini unavailable")
        return []

    data, db = _call_generate(
        monkeypatch,
        mode="practice",
        topic="Hobbies",
        fake_gen=fake_gen,
    )
    assert len(data) == 3
    assert [row["order_num"] for row in data] == [1, 2, 3]
    assert [
        (row["question_text"], row["question_type"])
        for row in data
    ] == [
        (q["question_text"], q["question_type"])
        for q in questions_module._FALLBACK_PART1[:3]
    ]
    assert all(row.get("_fallback") is True for row in data)
    assert all("_fallback" not in row for row in db.inserted_rows)


def test_part2_and_part3_fallbacks_stay_unchanged():
    p2 = questions_module._make_fallback_rows("s", 2, is_full_test=True)
    assert len(p2) == 1
    assert p2[0]["question_text"] == questions_module._FALLBACK_PART2["question_text"]

    p3 = questions_module._make_fallback_rows("s", 3, is_full_test=True)
    assert len(p3) == 5
    assert [r["question_text"] for r in p3] == [
        q["question_text"] for q in questions_module._FALLBACK_PART3
    ]
