"""Mục 692 PR 1 (D-814): WRITING-DRAFT-OFFLOOP-1 behavioral tests."""

from __future__ import annotations

import asyncio
import gc
import threading
import time
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI

from routers import writing_student as ws

AID = "11111111-1111-1111-1111-111111111111"
SID = "22222222-2222-2222-2222-222222222222"
UID = "33333333-3333-3333-3333-333333333333"
FUTURE = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters = []

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def upsert(self, payload, **_k):
        self.op = "upsert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def eq(self, col, val):
        self.filters.append((col, "eq", val))
        return self

    def in_(self, col, vals):
        self.filters.append((col, "in", set(vals)))
        return self

    def gt(self, col, val):
        self.filters.append((col, "gt", val))
        return self

    def is_(self, col, val):
        self.filters.append((col, "is", val))
        return self

    def limit(self, _n):
        return self

    def execute(self):
        tid = threading.get_ident()
        self.db.threads.append((f"{self.table}.{self.op}", tid))
        if self.db.sleep_s > 0:
            time.sleep(self.db.sleep_s)
        if self.table == "writing_drafts" and self.op == "upsert":
            self.db.draft = {**self.payload, "word_count": 2, "updated_at": FUTURE}
            return _Res([dict(self.db.draft)])
        if self.table == "writing_drafts" and self.op == "select":
            return _Res([dict(self.db.draft)] if self.db.draft else [])
        if self.table == "writing_assignments" and self.op == "select":
            return _Res([dict(self.db.assignment)] if self.db.assignment else [])
        if self.table == "writing_assignments" and self.op == "update":
            if self.db.cas_empty:
                self.db.assignment["status"] = "submitted"
                return _Res([])
            self.db.assignment.update(self.payload)
            return _Res([dict(self.db.assignment)])
        return _Res([])


class _Rpc:
    def __init__(self, db: _FakeDB):
        self.db = db

    def execute(self):
        self.db.threads.append(("rpc.append_paste_event", threading.get_ident()))
        return _Res(3)


class _FakeDB:
    def __init__(self, *, status="pending", sleep_s=0.0, cas_empty=False):
        self.sleep_s = sleep_s
        self.cas_empty = cas_empty
        self.threads: list[tuple[str, int]] = []
        self.draft: dict | None = None
        self.assignment = {
            "id": AID,
            "student_id": SID,
            "cohort_id": "c-1",
            "status": status,
            "is_timed": False,
            "time_limit_minutes": None,
            "started_at": None,
            "auto_submitted": False,
            "submitted_at": None,
            "renderer_affinity": "next",
            "renderer_affinity_claimed_at": FUTURE,
            "renderer_affinity_expires_at": FUTURE,
            "writing_prompts": {"id": "p-1", "title": "Task 2"},
        }

    def table(self, name: str):
        return _Query(self, name)

    def rpc(self, _name: str, _params: dict):
        return _Rpc(self)


def _wire_app(monkeypatch, db: _FakeDB, *, sleep_deps_s=0.0):
    app = FastAPI()
    app.include_router(ws.router)
    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws, "get_supabase_user", AsyncMock(return_value={"id": UID, "user_metadata": {}}))

    def _fetch_student(_db, user_id, _name):
        db.threads.append(("fetch_linked_student", threading.get_ident()))
        if sleep_deps_s:
            time.sleep(sleep_deps_s)
        return {"id": SID, "user_id": user_id, "full_name": "Lan"}

    def _ensure_active(_uid):
        db.threads.append(("ensure_account_active", threading.get_ident()))
        if sleep_deps_s:
            time.sleep(sleep_deps_s)

    def _perms(_uid):
        db.threads.append(("get_user_access_code_permissions", threading.get_ident()))
        return ["writing"]

    monkeypatch.setattr(ws, "fetch_linked_student", _fetch_student)
    monkeypatch.setattr(ws.activation_gate, "ensure_account_active", _ensure_active)
    monkeypatch.setattr(ws, "get_user_access_code_permissions", _perms)
    monkeypatch.setattr(ws, "student_has_writing_assignment", lambda _sid: True)
    monkeypatch.setattr(ws, "_require_class_accepts_work", lambda _a: None)
    monkeypatch.setattr(ws, "_class_archive_state", lambda _a: {"class_archived": False})
    monkeypatch.setattr(ws, "attach_signed_image_urls", lambda _p: None)
    monkeypatch.setattr(ws, "_refresh_writing_renderer_lease", lambda *_a: db.threads.append(("refresh_lease", threading.get_ident())))
    monkeypatch.setattr(ws, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(ws, "ablock_new_work", AsyncMock(return_value=None))
    return app


def test_real_patch_draft_request_keeps_event_loop_responsive_across_deps_and_save(monkeypatch):
    db = _FakeDB(status="pending", sleep_s=0.3)
    app = _wire_app(monkeypatch, db, sleep_deps_s=0.3)

    async def _run():
        loop_tid = threading.get_ident()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            gc.collect()
            gc.disable()
            try:
                t0 = time.monotonic()
                draft_task = asyncio.create_task(
                    client.patch(
                        f"/api/writing/my-assignments/{AID}/draft",
                        json={"draft_text": "hello world"},
                        headers={"Authorization": "Bearer tok"},
                    )
                )
                await asyncio.sleep(0.02)
                # Another coroutine MUST complete long before the 300ms sleeps finish.
                await asyncio.sleep(0.01)
                sibling_elapsed = time.monotonic() - t0
                res = await draft_task
                return loop_tid, sibling_elapsed, res
            finally:
                gc.enable()

    loop_tid, sibling_elapsed, res = asyncio.run(_run())
    assert res.status_code == 200, res.text
    assert sibling_elapsed < 0.25
    assert db.assignment["status"] == "in_progress"
    assert db.threads
    assert all(tid != loop_tid for _op, tid in db.threads), db.threads


def test_draft_on_submitted_assignment_returns_409(monkeypatch):
    db = _FakeDB(status="submitted")
    app = _wire_app(monkeypatch, db)

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.patch(
                f"/api/writing/my-assignments/{AID}/draft",
                json={"draft_text": "too late"},
                headers={"Authorization": "Bearer tok"},
            )

    res = asyncio.run(_run())
    assert res.status_code == 409


def test_draft_pending_cas_lost_to_submit_returns_409(monkeypatch):
    db = _FakeDB(status="pending", cas_empty=True)
    app = _wire_app(monkeypatch, db)

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.patch(
                f"/api/writing/my-assignments/{AID}/draft",
                json={"draft_text": "racing submit"},
                headers={"Authorization": "Bearer tok"},
            )

    res = asyncio.run(_run())
    assert res.status_code == 409


def test_get_assignment_timer_start_and_paste_log_run_off_event_loop(monkeypatch):
    db = _FakeDB(status="pending")
    app = _wire_app(monkeypatch, db)

    async def _run():
        loop_tid = threading.get_ident()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            hdr = {"Authorization": "Bearer tok"}
            r_get = await client.get(f"/api/writing/my-assignments/{AID}", headers=hdr)
            r_timer = await client.get(f"/api/writing/my-assignments/{AID}/timer", headers=hdr)
            r_start = await client.post(f"/api/writing/my-assignments/{AID}/start", headers=hdr)
            r_paste = await client.post(
                f"/api/writing/my-assignments/{AID}/paste-log",
                json={"char_count": 80, "blocked": False},
                headers=hdr,
            )
            return loop_tid, r_get, r_timer, r_start, r_paste

    loop_tid, r_get, r_timer, r_start, r_paste = asyncio.run(_run())
    assert r_get.status_code == 200, r_get.text
    assert r_timer.status_code == 200, r_timer.text
    assert r_start.status_code == 200, r_start.text
    assert r_paste.status_code == 200, r_paste.text
    assert r_paste.json()["total_events"] == 3
    assert all(tid != loop_tid for _op, tid in db.threads), db.threads
