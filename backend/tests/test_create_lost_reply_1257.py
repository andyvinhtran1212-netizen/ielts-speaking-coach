"""Mục 1257 · Commit 1 (D-1643) — idempotent creation on lost reply for 4 staff routes.

Routes:
- POST /instructor/prompts   (201, read-back via instructor_db(me))
- POST /instructor/cohorts   (201, read-back via instructor_db(me))
- POST /admin/cohorts        (200)
- POST /admin/learners/{ref}/care-notes (201, keeps 503 care_notes_unavailable)

TESTPOLICY-0057 compliant: calls FastAPI routes over fake DB; zero source reads.
"""
from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import admin_care_notes, cohorts, instructor
from services import learner_care_notes
from services.learner_care_notes import Person


class _UniqueErr(Exception):
    code = "23505"


class _SqlErr(Exception):
    code = "23502"


class _TableQ:
    def __init__(self, db: "_FakeDb", name: str):
        self.db = db
        self.name = name
        self._op = "select"
        self._payload = None
        self._filters: dict[str, object] = {}

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def eq(self, key, val):
        self._filters[key] = val
        return self

    def limit(self, *_a):
        return self

    def execute(self):
        if self._op == "select":
            self.db.select_calls += 1
            self.db.selects_by_table[self.name] = self.db.selects_by_table.get(self.name, 0) + 1
            rows = [
                r for r in self.db.rows.get(self.name, [])
                if all(str(r.get(k)) == str(v) for k, v in self._filters.items())
            ]
            return SimpleNamespace(data=rows)
        self.db.insert_calls += 1
        row = dict(self._payload or {})
        row.setdefault("created_at", datetime.now(timezone.utc).isoformat())
        mode = self.db.insert_plan.pop(0) if self.db.insert_plan else "ok"
        if mode == "sql_error":
            raise _SqlErr("null value violates not-null constraint")
        if mode == "unique_own":
            existing = [r for r in self.db.rows.get(self.name, []) if r.get("id") == row.get("id")]
            if not existing:
                self.db.rows.setdefault(self.name, []).append(row)
            raise _UniqueErr("duplicate key value violates unique constraint")
        if mode == "unique_other":
            raise _UniqueErr("duplicate key on unique name")
        if mode == "lost_after_commit":
            self.db.rows.setdefault(self.name, []).append(row)
            raise httpx.ReadTimeout("timed out after commit")
        if mode == "fail_before_commit":
            raise httpx.ConnectTimeout("timed out before commit")
        if mode == "resend_unique_own":
            self.db.rows.setdefault(self.name, []).append(row)
            raise _UniqueErr("duplicate key value violates unique constraint")
        self.db.rows.setdefault(self.name, []).append(row)
        return SimpleNamespace(data=[row])


class _FakeDb:
    def __init__(self, insert_plan=()):
        self.rows: dict[str, list[dict]] = {}
        self.insert_plan = list(insert_plan)
        self.insert_calls = 0
        self.select_calls = 0
        self.selects_by_table: dict[str, int] = {}
        self.used_tables: list[str] = []

    def table(self, name: str):
        self.used_tables.append(name)
        return _TableQ(self, name)


def _setup_route(route_key: str, monkeypatch, insert_plan=()):
    db = _FakeDb(insert_plan)
    admin_id = str(uuid4())
    uid = str(uuid4())
    sid = str(uuid4())
    db.rows["users"] = [{"id": admin_id, "display_name": "Admin", "email": "a@x.test"}]

    app = FastAPI()
    if route_key == "instructor_prompts":
        app.include_router(instructor.router)
        monkeypatch.setattr(instructor, "_me", AsyncMock(return_value=admin_id))
        monkeypatch.setattr(instructor, "instructor_db", lambda _me: db)
        return TestClient(app), db, "POST", "/instructor/prompts", {
            "id": "caller-supplied-id", "title": "P1", "task_type": "task2", "prompt_text": "Write an essay about water.",
        }, "writing_prompts", 201
    if route_key == "instructor_cohorts":
        app.include_router(instructor.router)
        monkeypatch.setattr(instructor, "_me", AsyncMock(return_value=admin_id))
        monkeypatch.setattr(instructor, "instructor_db", lambda _me: db)
        return TestClient(app), db, "POST", "/instructor/cohorts", {
            "id": "caller-supplied-id", "name": "Class A",
        }, "cohorts", 201
    if route_key == "admin_cohorts":
        app.include_router(cohorts.router)
        monkeypatch.setattr(cohorts, "require_admin", AsyncMock(return_value={"id": admin_id}))
        monkeypatch.setattr(cohorts, "supabase_admin", db)
        return TestClient(app), db, "POST", "/admin/cohorts", {
            "id": "caller-supplied-id", "name": "Class Admin",
        }, "cohorts", 200
    assert route_key == "care_notes"
    app.include_router(admin_care_notes.router)
    monkeypatch.setattr(admin_care_notes, "require_admin", AsyncMock(return_value={"id": admin_id}))
    monkeypatch.setattr(admin_care_notes, "_person", AsyncMock(return_value=Person(user={"id": uid}, student={"id": sid})))
    monkeypatch.setattr(learner_care_notes, "supabase_admin", db)
    return TestClient(app), db, "POST", f"/admin/learners/{uid}/care-notes", {
        "body": "Check homework",
    }, "learner_care_notes", 201


def test_care_notes_rejects_caller_supplied_id(monkeypatch):
    client, db, _m, path, _b, _t, _s = _setup_route("care_notes", monkeypatch)
    resp = client.post(path, json={"id": "caller-supplied-id", "body": "Check homework"})
    assert resp.status_code == 422
    assert db.insert_calls == 0


@pytest.mark.parametrize("route_key", ["instructor_prompts", "instructor_cohorts", "admin_cohorts", "care_notes"])
def test_happy_path_adds_no_extra_query_and_ignores_caller_id(route_key, monkeypatch):
    client, db, _m, path, body, table, expected_status = _setup_route(route_key, monkeypatch)
    resp = client.post(path, json=body)
    assert resp.status_code == expected_status, resp.text
    assert db.insert_calls == 1
    assert db.selects_by_table.get(table, 0) == 0
    assert len(db.rows[table]) == 1
    assert db.rows[table][0]["id"] != "caller-supplied-id"
    assert len(db.rows[table][0]["id"]) == 36


@pytest.mark.parametrize("route_key", ["instructor_prompts", "instructor_cohorts", "admin_cohorts", "care_notes"])
def test_lost_reply_after_commit_reads_back_without_duplicate(route_key, monkeypatch):
    client, db, _m, path, body, table, expected_status = _setup_route(
        route_key, monkeypatch, insert_plan=["lost_after_commit"],
    )
    resp = client.post(path, json=body)
    assert resp.status_code == expected_status, resp.text
    assert db.insert_calls == 1
    assert db.selects_by_table.get(table, 0) == 1
    assert len(db.rows[table]) == 1


@pytest.mark.parametrize("route_key", ["instructor_prompts", "instructor_cohorts", "admin_cohorts", "care_notes"])
def test_timeout_before_commit_resends_once_with_same_id(route_key, monkeypatch):
    client, db, _m, path, body, table, expected_status = _setup_route(
        route_key, monkeypatch, insert_plan=["fail_before_commit", "ok"],
    )
    resp = client.post(path, json=body)
    assert resp.status_code == expected_status, resp.text
    assert db.insert_calls == 2
    assert db.selects_by_table.get(table, 0) == 1
    assert len(db.rows[table]) == 1


@pytest.mark.parametrize("route_key", ["instructor_prompts", "instructor_cohorts", "admin_cohorts", "care_notes"])
def test_unique_violation_with_own_id_returns_row(route_key, monkeypatch):
    client, db, _m, path, body, table, expected_status = _setup_route(
        route_key, monkeypatch, insert_plan=["fail_before_commit", "resend_unique_own"],
    )
    resp = client.post(path, json=body)
    assert resp.status_code == expected_status, resp.text
    assert db.insert_calls == 2
    assert len(db.rows[table]) == 1


def test_explicit_sql_error_preserves_care_notes_503_and_admin_cohorts_500(monkeypatch):
    c_note, db_note, _m, p_note, b_note, _t, _s = _setup_route(
        "care_notes", monkeypatch, insert_plan=["sql_error"],
    )
    r_note = c_note.post(p_note, json=b_note)
    assert r_note.status_code == 503
    assert r_note.json()["detail"]["code"] == "care_notes_unavailable"
    assert db_note.insert_calls == 1

    c_adm, db_adm, _m, p_adm, b_adm, _t, _s = _setup_route(
        "admin_cohorts", monkeypatch, insert_plan=["sql_error"],
    )
    r_adm = c_adm.post(p_adm, json=b_adm)
    assert r_adm.status_code == 500
    assert db_adm.insert_calls == 1
