"""Tests for Mục 1219 (D-1585) — Commit 2: POST /admin/topics/{topic_id}/questions."""

from __future__ import annotations

import asyncio
import copy
from types import SimpleNamespace
from typing import Any

import httpx
import pytest
from fastapi import HTTPException
from postgrest.exceptions import APIError

from routers import admin
from routers.admin._common import CreateTopicQuestionRequest


def _api_err(code: Any, message: str = "err", details: str = "") -> APIError:
    return APIError({"code": code, "message": message, "details": details, "hint": None})


async def _ok_admin(_authz):
    return {"id": "admin-1", "email": "admin@test.local"}


class _Q:
    def __init__(self, db: "_TopicDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload: Any = None
        self.filters: list[tuple[str, Any]] = []

    def select(self, *_a: Any, **_kw: Any):
        self.op = "select"
        return self

    def insert(self, payload: Any):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload: Any):
        self.op = "update"
        self.payload = payload
        return self

    def eq(self, col: str, val: Any):
        self.filters.append((col, val))
        return self

    def limit(self, *_a: Any, **_kw: Any):
        return self

    def _matches(self, row: dict[str, Any]) -> bool:
        return all(str(row.get(k)) == str(v) for k, v in self.filters)

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "select":
            is_id_read = any(k == "id" for k, _ in self.filters)
            if is_id_read:
                self.db.id_readbacks += 1
                if self.db.readback_script:
                    action = self.db.readback_script.pop(0)
                    if callable(action):
                        return action(self)
                    raise action
            else:
                self.db.count_reads += 1
            matched = [copy.deepcopy(r) for r in rows if self._matches(r)]
            return SimpleNamespace(data=matched, count=len(matched))

        if self.op == "insert":
            self.db.inserts.append(copy.deepcopy(self.payload))
            if self.db.insert_script:
                action = self.db.insert_script.pop(0)
                if callable(action):
                    return action(self, self.payload)
                raise action
            rows.append(copy.deepcopy(self.payload))
            return SimpleNamespace(data=[copy.deepcopy(self.payload)], count=1)

        if self.op == "update":
            return SimpleNamespace(data=[], count=0)
        raise AssertionError(self.op)


class _TopicDB:
    def __init__(self):
        self.tables: dict[str, list[dict[str, Any]]] = {
            "topics": [{"id": "t-1", "title": "Home", "part": 1}],
            "topic_questions": [{"id": "q-existing", "topic_id": "t-1", "part": 1, "is_active": True, "order_num": 1}],
        }
        self.insert_script: list[Any] = []
        self.readback_script: list[Any] = []
        self.inserts: list[dict[str, Any]] = []
        self.count_reads = 0
        self.id_readbacks = 0

    def table(self, name: str) -> _Q:
        return _Q(self, name)


def _body() -> CreateTopicQuestionRequest:
    return CreateTopicQuestionRequest(part=1, order_num=0, question_text="Where do you live?", question_type="core")


def test_topic_question_saved_then_lost_reply_recovers_without_duplicate(monkeypatch):
    db = _TopicDB()
    touched: list[str] = []

    def _save_and_drop(_q, payload):
        db.tables["topic_questions"].append(copy.deepcopy(payload))
        raise httpx.ReadTimeout("lost reply")

    db.insert_script = [_save_and_drop]
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _ok_admin)
    monkeypatch.setattr(admin, "_touch_topic", lambda tid: touched.append(tid))

    out = asyncio.run(admin.create_topic_question("t-1", _body(), authorization="Bearer t"))
    assert len(db.inserts) == 1
    assert db.count_reads == 1
    assert db.id_readbacks == 1
    assert out["id"] == db.inserts[0]["id"]
    assert out["order_num"] == 2
    assert len(db.tables["topic_questions"]) == 2
    assert touched == ["t-1"]


def test_topic_question_unsaved_then_lost_reply_resends_same_id_and_order_num(monkeypatch):
    db = _TopicDB()
    db.insert_script = [httpx.ConnectError("dropped before save")]
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _ok_admin)
    monkeypatch.setattr(admin, "_touch_topic", lambda _tid: None)

    out = asyncio.run(admin.create_topic_question("t-1", _body(), authorization="Bearer t"))
    assert len(db.inserts) == 2
    assert db.count_reads == 1  # NEVER recounts on resend!
    assert db.inserts[0]["id"] == db.inserts[1]["id"]
    assert db.inserts[0]["order_num"] == db.inserts[1]["order_num"] == 2
    assert out["id"] == db.inserts[0]["id"]


def test_topic_question_late_commit_hits_23505_reads_back(monkeypatch):
    db = _TopicDB()

    def _late_commit(_q, payload):
        db.tables["topic_questions"].append(copy.deepcopy(payload))
        raise _api_err("23505", "duplicate key", f'Key (id)=({payload["id"]}) already exists.')

    db.insert_script = [httpx.ReadTimeout("lost"), _late_commit]
    db.readback_script = [lambda _q: SimpleNamespace(data=[], count=0)]
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _ok_admin)
    monkeypatch.setattr(admin, "_touch_topic", lambda _tid: None)

    out = asyncio.run(admin.create_topic_question("t-1", _body(), authorization="Bearer t"))
    assert len(db.inserts) == 2
    assert db.count_reads == 1
    assert out["id"] == db.inserts[0]["id"]
    assert len(db.tables["topic_questions"]) == 2


def test_topic_question_definite_sql_error_no_readback_no_retry(monkeypatch):
    db = _TopicDB()
    db.insert_script = [_api_err("57014", "statement timeout")]
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _ok_admin)
    monkeypatch.setattr(admin, "_touch_topic", lambda _tid: None)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin.create_topic_question("t-1", _body(), authorization="Bearer t"))
    assert exc.value.status_code == 500
    assert len(db.inserts) == 1
    assert db.id_readbacks == 0
