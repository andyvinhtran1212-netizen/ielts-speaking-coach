"""Unit tests for D-029 (c) & (d): Speaking topic_id resolution and bulk dedup."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import admin, questions, sessions


_USER_ID = "00000000-0000-4000-8000-000000000001"
_SESS_ID = "00000000-0000-4000-8000-000000000010"
_TOPIC_1 = "00000000-0000-4000-8000-000000000101"
_TOPIC_2 = "00000000-0000-4000-8000-000000000102"
_TOPIC_INACTIVE = "00000000-0000-4000-8000-000000000103"


class _FakeQuery:
    def __init__(self, db, table: str):
        self.db = db
        self.table = table
        self.action = "select"
        self.payload = None
        self.equals: list[tuple[str, object]] = []
        self.limit_n: int | None = None

    def select(self, *_args, **_kwargs):
        self.action = "select"
        return self

    def insert(self, payload, *_args, **_kwargs):
        self.action = "insert"
        self.payload = payload
        return self

    def eq(self, column: str, value, *_args, **_kwargs):
        self.equals.append((column, value))
        return self

    def ilike(self, *_args, **_kwargs):
        raise AssertionError("ilike title lookup is forbidden for Speaking library topics")

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, n: int, *_args, **_kwargs):
        self.limit_n = n
        return self

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self.action == "select":
            matches = [
                dict(row) for row in rows
                if all(row.get(k) == v for k, v in self.equals)
            ]
            if self.limit_n is not None:
                matches = matches[:self.limit_n]
            return SimpleNamespace(data=matches, count=len(matches))
        if self.action == "insert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            inserted = [
                {"id": row.get("id") or str(uuid4()), **row}
                for row in items
            ]
            rows.extend(inserted)
            self.db.inserts.append((self.table, inserted))
            return SimpleNamespace(data=inserted, count=len(inserted))
        raise AssertionError(f"Unexpected action: {self.action}")


class _FakeDB:
    def __init__(self, **tables):
        self.tables = {k: list(v) for k, v in tables.items()}
        self.inserts: list[tuple[str, list[dict]]] = []
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name: str):
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict):
        self.rpc_calls.append((name, params))

        class _RpcOp:
            def execute(_self):
                sid = params.get("p_session_id") or _SESS_ID
                row = {
                    "id": sid,
                    "user_id": params["p_user_id"],
                    "mode": params["p_mode"],
                    "part": params["p_part"],
                    "topic": params["p_topic"],
                    "status": "in_progress",
                    "started_at": "2026-12-04T00:00:00+00:00",
                    "resume_expires_at": "2999-01-01T00:00:00+00:00",
                    "renderer_affinity": params.get("p_renderer_affinity"),
                }
                self.tables.setdefault("sessions", []).append(row)
                return SimpleNamespace(data=[row])

        return _RpcOp()


def _duplicate_cities_db():
    return _FakeDB(
        topics=[
            {"id": _TOPIC_1, "title": "Cities", "part": 3, "is_active": True},
            {"id": _TOPIC_2, "title": "Cities", "part": 3, "is_active": True},
            {"id": _TOPIC_INACTIVE, "title": "Cities", "part": 3, "is_active": False},
        ],
        topic_questions=[
            *[
                {"id": f"q1-{i}", "topic_id": _TOPIC_1, "part": 3, "order_num": i,
                 "question_text": f"Topic 1 Cities Q{i}?", "question_type": "opinion", "is_active": True}
                for i in (1, 2, 3)
            ],
            *[
                {"id": f"q2-{i}", "topic_id": _TOPIC_2, "part": 3, "order_num": i,
                 "question_text": f"Topic 2 Cities Q{i}?", "question_type": "analysis", "is_active": True}
                for i in (1, 2, 3)
            ],
        ],
        sessions=[
            {"id": _SESS_ID, "user_id": _USER_ID, "part": 3, "topic": "Cities",
             "mode": "practice", "status": "in_progress", "class_assignment_item_id": None,
             "resume_expires_at": "2999-01-01T00:00:00+00:00"},
        ],
        questions=[],
    )


def test_load_from_library_requires_topic_id_and_never_falls_back_to_title(monkeypatch):
    db = _duplicate_cities_db()
    monkeypatch.setattr(questions, "supabase_admin", db)

    assert questions._load_from_library("Cities", 3, _SESS_ID, False, "practice") == []
    assert questions._load_from_library("Cities", 3, _SESS_ID, False, "practice", topic_id=None) == []
    assert questions._load_from_library("Cities", 3, _SESS_ID, False, "practice", topic_id=_TOPIC_INACTIVE) == []

    rows = questions._load_from_library(
        "Cities", 3, _SESS_ID, False, "practice", topic_id=_TOPIC_2,
    )
    assert [r["question_text"] for r in rows] == [
        "Topic 2 Cities Q1?",
        "Topic 2 Cities Q2?",
        "Topic 2 Cities Q3?",
    ]


def test_generate_questions_uses_topic_id_or_gemini_never_title_lookup(monkeypatch):
    db = _duplicate_cities_db()
    monkeypatch.setattr(questions, "supabase_admin", db)
    monkeypatch.setattr(questions, "get_supabase_user", AsyncMock(return_value={"id": _USER_ID}))
    monkeypatch.setattr(questions, "require_speaking_entitlement", lambda *_a: None)
    monkeypatch.setattr(questions, "require_resume_active", lambda *_a: None)
    gemini_mock = AsyncMock(return_value=[
        {"question_text": "Gemini Cities Q1?", "question_type": "opinion"},
        {"question_text": "Gemini Cities Q2?", "question_type": "opinion"},
        {"question_text": "Gemini Cities Q3?", "question_type": "opinion"},
    ])
    monkeypatch.setattr(questions, "generate_part3_questions", gemini_mock)

    app = FastAPI()
    app.include_router(questions.router)
    client = TestClient(app)

    # Without topic_id: must NOT match library by title; goes to Gemini cleanly.
    r_no_id = client.post(f"/sessions/{_SESS_ID}/questions/generate")
    assert r_no_id.status_code == 200
    assert [q["question_text"] for q in r_no_id.json()] == [
        "Gemini Cities Q1?", "Gemini Cities Q2?", "Gemini Cities Q3?",
    ]
    assert gemini_mock.await_count == 1

    # Fresh session with explicit topic_id: loads exact second "Cities" topic from library.
    db.tables["questions"] = []
    r_with_id = client.post(
        f"/sessions/{_SESS_ID}/questions/generate",
        json={"topic_id": _TOPIC_2},
    )
    assert r_with_id.status_code == 200
    assert [q["question_text"] for q in r_with_id.json()] == [
        "Topic 2 Cities Q1?", "Topic 2 Cities Q2?", "Topic 2 Cities Q3?",
    ]
    assert gemini_mock.await_count == 1


def test_create_session_with_topic_id_seeds_exact_library_questions_and_rejects_bad_id(monkeypatch):
    db = _duplicate_cities_db()
    db.tables["sessions"] = []
    monkeypatch.setattr(sessions, "supabase_admin", db)
    monkeypatch.setattr(questions, "supabase_admin", db)
    monkeypatch.setattr(sessions, "get_supabase_user", AsyncMock(return_value={"id": _USER_ID}))
    monkeypatch.setattr(sessions, "_require_active", lambda *_a: None)
    monkeypatch.setattr(sessions, "_require_permission", lambda *_a: None)
    monkeypatch.setattr(sessions.staff_guard, "holds_admin_privilege", lambda *_a, **_k: False)
    monkeypatch.setattr(sessions, "get_user_session_quota", lambda *_a: {"unlimited": True, "used": 0, "limit": None})
    monkeypatch.setattr(sessions, "ablock_new_work_unless_resuming", AsyncMock(return_value=None))
    monkeypatch.setattr(sessions, "admit_start", lambda **_k: None)
    monkeypatch.setattr(sessions, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(sessions.settings, "CORE_ATTEMPT_EVIDENCE_ENABLED", False)

    app = FastAPI()
    app.include_router(sessions.router)
    client = TestClient(app)

    bad = client.post("/sessions", json={
        "mode": "practice", "part": 3, "topic": "Cities", "topic_id": _TOPIC_INACTIVE,
    })
    assert bad.status_code == 400
    assert db.rpc_calls == []

    sid = str(uuid4())
    ok = client.post("/sessions", json={
        "mode": "practice",
        "part": 3,
        "topic": "Cities",
        "topic_id": _TOPIC_2,
        "client_session_id": sid,
    })
    assert ok.status_code == 200
    assert ok.json()["session_id"] == sid
    seeded = [q for q in db.tables["questions"] if q["session_id"] == sid]
    assert [q["question_text"] for q in seeded] == [
        "Topic 2 Cities Q1?", "Topic 2 Cities Q2?", "Topic 2 Cities Q3?",
    ]


def test_bulk_add_topics_rejects_in_batch_and_existing_duplicates(monkeypatch):
    db = _FakeDB(
        topics=[
            {"id": _TOPIC_1, "title": "Cities", "part": 3, "is_active": True},
            {"id": "00000000-0000-4000-8000-000000000104", "title": "Music", "part": 1, "is_active": False},
        ],
        topic_questions=[],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", AsyncMock(return_value={"id": "admin-1"}))

    app = FastAPI()
    app.include_router(admin.router)
    client = TestClient(app)

    # In-batch case/whitespace duplicate: atomic 409, zero inserts.
    r_batch = client.post("/admin/topics/bulk", json={
        "part": 1,
        "lines": "Travel\n  travel  \nFood",
    })
    assert r_batch.status_code == 409
    assert "travel" in r_batch.json()["detail"]
    assert db.inserts == []

    # Existing DB duplicate for the same part (case-insensitive, even if inactive): 409, zero inserts.
    r_existing = client.post("/admin/topics/bulk", json={
        "part": 1,
        "lines": "Food\nmusic",
    })
    assert r_existing.status_code == 409
    assert "music" in r_existing.json()["detail"]
    assert db.inserts == []

    # Same title in a DIFFERENT part succeeds cleanly (Cities exists in Part 3, not Part 1).
    r_ok = client.post("/admin/topics/bulk", json={
        "part": 1,
        "lines": "Cities\nFood",
    })
    assert r_ok.status_code == 201
    assert r_ok.json()["created_count"] == 2
    assert [t["title"] for t in r_ok.json()["topics"]] == ["Cities", "Food"]
