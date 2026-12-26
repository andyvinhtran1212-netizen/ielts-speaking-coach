"""Mục 692 PR 2 (D-814): submit_my_assignment & get_my_assignment_submission off-loop tests."""

from __future__ import annotations

import asyncio
import threading
import time
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import httpx
from fastapi import FastAPI

from routers import writing_student as ws
from services import credits

AID = "11111111-1111-1111-1111-111111111111"
SID = "22222222-2222-2222-2222-222222222222"
UID = "33333333-3333-3333-3333-333333333333"
EID = "44444444-4444-4444-4444-444444444444"
JID = "55555555-5555-5555-5555-555555555555"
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

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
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

    def limit(self, _n):
        return self

    def execute(self):
        self.db.threads.append((f"{self.table}.{self.op}", threading.get_ident()))
        if self.db.sleep_s > 0:
            time.sleep(self.db.sleep_s)
        if self.table == "writing_assignments" and self.op == "select":
            return _Res([dict(self.db.assignment)])
        if self.table == "writing_assignments" and self.op == "update":
            self.db.events.append(("claim_update", threading.get_ident()))
            self.db.assignment.update(self.payload)
            return _Res([dict(self.db.assignment)])
        if self.table == "writing_drafts" and self.op == "select":
            return _Res([{"draft_text": self.db.draft_text, "paste_events": []}])
        if self.table == "writing_drafts" and self.op == "delete":
            self.db.draft_deleted = True
            return _Res([])
        return _Res([])


class _FakeDB:
    def __init__(self, *, sleep_s=0.0):
        self.sleep_s = sleep_s
        self.threads: list[tuple[str, int]] = []
        self.events: list[tuple[str, int]] = []
        self.draft_text = (
            "Education plays a central role in shaping how young people prepare for modern careers. "
            "Some educators argue that practical training builds immediate workplace confidence, "
            "while others emphasize theoretical foundations that help graduates adapt when industries shift. "
            "In my view, combining classroom theory with supervised projects gives learners balanced skills. "
            "For instance, engineering students who test prototypes understand both equations and real constraints. "
            "Similarly, language learners improve faster when they pair grammar analysis with authentic writing tasks. "
            "Public schools can encourage collaboration across departments so students practice solving realistic problems. "
            "Ultimately, thoughtful curricula respect diverse talents and equip citizens for lifelong growth."
        )
        self.draft_deleted = False
        self.assignment = {
            "id": AID,
            "student_id": SID,
            "cohort_id": "c-1",
            "status": "in_progress",
            "is_timed": False,
            "time_limit_minutes": None,
            "started_at": None,
            "auto_submitted": False,
            "submitted_at": None,
            "essay_id": None,
            "analysis_level": 3,
            "grading_tier": "standard",
            "renderer_affinity": "next",
            "renderer_affinity_claimed_at": FUTURE,
            "renderer_affinity_expires_at": FUTURE,
            "writing_prompts": {
                "id": "p-1",
                "title": "Task 2",
                "prompt_text": "Discuss both views.",
                "task_type": "task2",
            },
        }

    def table(self, name: str):
        return _Query(self, name)


def test_submit_my_assignment_keeps_loop_responsive_and_preserves_saga_order(monkeypatch):
    db = _FakeDB(sleep_s=0.0)
    app = FastAPI()
    app.include_router(ws.router)

    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws, "get_supabase_user", AsyncMock(return_value={"id": UID, "user_metadata": {}}))
    monkeypatch.setattr(ws, "fetch_linked_student", lambda *_a: {"id": SID, "user_id": UID, "full_name": "Lan"})
    monkeypatch.setattr(ws.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(ws, "get_user_access_code_permissions", lambda _u: ["writing"])
    monkeypatch.setattr(ws, "student_has_writing_assignment", lambda _s: True)
    monkeypatch.setattr(ws, "_require_class_accepts_work", lambda _a: None)
    monkeypatch.setattr(ws, "_assignment_grading_tier", lambda _a: "standard")
    monkeypatch.setattr(ws, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(
        credits, "acharge_plan",
        AsyncMock(return_value=credits.ChargePlan(metered=False, reason="flag_off")),
    )

    entered_create = threading.Event()
    sibling_finished = threading.Event()

    def _create_essay(**_k):
        db.events.append(("create_essay", threading.get_ident()))
        entered_create.set()
        assert sibling_finished.wait(timeout=2.0), "event loop was blocked by create_essay"
        return {"essay_id": EID, "eta_seconds": 30}

    def _schedule_job(**_k):
        db.events.append(("schedule_job", threading.get_ident()))
        return {"job_id": JID, "eta_seconds": 30}

    async def _fake_bg(essay_id, job_id):
        db.events.append(("bg_task", threading.get_ident()))

    monkeypatch.setattr(ws.essay_service, "create_essay_row_only", _create_essay)
    monkeypatch.setattr(ws.essay_service, "schedule_grading_job", _schedule_job)
    monkeypatch.setattr(ws.essay_service, "default_grading_model", lambda _lvl: "fake-model")
    monkeypatch.setattr(ws.essay_service, "_bg_grade_essay", _fake_bg)

    async def _run():
        loop_tid = threading.get_ident()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            submit_task = asyncio.create_task(
                client.post(
                    f"/api/writing/my-assignments/{AID}/submit",
                    json={"essay_text": db.draft_text},
                    headers={"Authorization": "Bearer tok"},
                )
            )
            deadline = time.monotonic() + 2.0
            while not entered_create.is_set():
                if submit_task.done():
                    break
                assert time.monotonic() < deadline, "create_essay_row_only was never entered"
                await asyncio.sleep(0.005)
            await asyncio.sleep(0.01)
            sibling_finished.set()
            res = await submit_task
            return loop_tid, res

    loop_tid, res = asyncio.run(_run())
    assert res.status_code == 200, res.text
    assert res.json()["essay_id"] == EID
    assert res.json()["job_id"] == JID
    assert db.draft_deleted is True
    assert all(tid != loop_tid for _op, tid in db.threads), db.threads

    order = [name for name, _tid in db.events]
    assert order[:3] == ["create_essay", "claim_update", "schedule_job"]
    assert all(tid != loop_tid for name, tid in db.events if name != "bg_task")


def _setup_lost_race_app(monkeypatch, db, *, replay_value):
    app = FastAPI()
    app.include_router(ws.router)
    rolled_back: list[str] = []
    scheduled: list[str] = []

    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws, "get_supabase_user", AsyncMock(return_value={"id": UID, "user_metadata": {}}))
    monkeypatch.setattr(ws, "fetch_linked_student", lambda *_a: {"id": SID, "user_id": UID, "full_name": "Lan"})
    monkeypatch.setattr(ws.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(ws, "get_user_access_code_permissions", lambda _u: ["writing"])
    monkeypatch.setattr(ws, "student_has_writing_assignment", lambda _s: True)
    monkeypatch.setattr(ws, "_require_class_accepts_work", lambda _a: None)
    monkeypatch.setattr(ws, "_assignment_grading_tier", lambda _a: "standard")
    monkeypatch.setattr(ws, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(
        credits, "acharge_plan",
        AsyncMock(return_value=credits.ChargePlan(metered=False, reason="flag_off")),
    )
    monkeypatch.setattr(ws.essay_service, "create_essay_row_only", lambda **_k: {"essay_id": EID, "eta_seconds": 30})
    monkeypatch.setattr(ws.essay_service, "schedule_grading_job", lambda **k: scheduled.append(k["essay_id"]) or {"job_id": JID})
    monkeypatch.setattr(ws, "_rollback_orphan_essay", lambda eid: rolled_back.append(eid))
    monkeypatch.setattr(
        ws,
        "_replay_committed_submission",
        lambda row, *_a, **_k: replay_value if row.get("status") == "submitted" else None,
    )
    return app, rolled_back, scheduled


class _LostRaceDB(_FakeDB):
    def __init__(self):
        super().__init__(sleep_s=0.0)
        self.select_calls = 0

    def table(self, name: str):
        q = _Query(self, name)
        orig_execute = q.execute

        def _exec():
            if q.table == "writing_assignments" and q.op == "update":
                self.threads.append((f"{q.table}.update", threading.get_ident()))
                return _Res([])
            if q.table == "writing_assignments" and q.op == "select":
                self.select_calls += 1
                if self.select_calls >= 2:
                    self.threads.append((f"{q.table}.select", threading.get_ident()))
                    return _Res([{**self.assignment, "status": "submitted", "essay_id": EID}])
            return orig_execute()

        q.execute = _exec
        return q


def test_submit_my_assignment_lost_race_returns_idempotent_replay(monkeypatch):
    db = _LostRaceDB()
    replay = {"essay_id": EID, "job_id": JID, "eta_seconds": 30, "status": "submitted"}
    app, rolled_back, scheduled = _setup_lost_race_app(monkeypatch, db, replay_value=replay)

    async def _run():
        loop_tid = threading.get_ident()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            res = await client.post(
                f"/api/writing/my-assignments/{AID}/submit",
                json={"essay_text": db.draft_text, "request_id": "66666666-6666-6666-6666-666666666666"},
                headers={"Authorization": "Bearer tok"},
            )
            return loop_tid, res

    loop_tid, res = asyncio.run(_run())
    assert res.status_code == 200, res.text
    assert res.json()["essay_id"] == EID
    assert rolled_back == [EID]
    assert scheduled == []
    assert all(tid != loop_tid for _op, tid in db.threads), db.threads


def test_submit_my_assignment_lost_race_raises_409_when_not_replayable(monkeypatch):
    db = _LostRaceDB()
    app, rolled_back, scheduled = _setup_lost_race_app(monkeypatch, db, replay_value=None)

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.post(
                f"/api/writing/my-assignments/{AID}/submit",
                json={"essay_text": db.draft_text, "request_id": "77777777-7777-7777-7777-777777777777"},
                headers={"Authorization": "Bearer tok"},
            )

    res = asyncio.run(_run())
    assert res.status_code == 409, res.text
    assert rolled_back == [EID]
    assert scheduled == []


def test_submit_my_assignment_cancel_during_credit_reserve_rolls_back_orphan(monkeypatch):
    db = _FakeDB(sleep_s=0.0)
    app = FastAPI()
    app.include_router(ws.router)
    rolled_back: list[str] = []
    scheduled: list[str] = []

    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws, "get_supabase_user", AsyncMock(return_value={"id": UID, "user_metadata": {}}))
    monkeypatch.setattr(ws, "fetch_linked_student", lambda *_a: {"id": SID, "user_id": UID, "full_name": "Lan"})
    monkeypatch.setattr(ws.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(ws, "get_user_access_code_permissions", lambda _u: ["writing"])
    monkeypatch.setattr(ws, "student_has_writing_assignment", lambda _s: True)
    monkeypatch.setattr(ws, "_require_class_accepts_work", lambda _a: None)
    monkeypatch.setattr(ws, "_assignment_grading_tier", lambda _a: "standard")
    monkeypatch.setattr(ws, "bind_owned_attempt", lambda *_a, **_k: None)
    from types import SimpleNamespace
    monkeypatch.setattr(
        credits, "acharge_plan",
        AsyncMock(return_value=SimpleNamespace(metered=True, course_ids=["c-1"], kinds=["writing"], credit_source="course")),
    )
    monkeypatch.setattr(ws.essay_service, "create_essay_row_only", lambda **_k: {"essay_id": EID, "eta_seconds": 30})
    monkeypatch.setattr(ws.essay_service, "schedule_grading_job", lambda **k: scheduled.append(k["essay_id"]) or {"job_id": JID})
    monkeypatch.setattr(ws, "_rollback_orphan_essay", lambda eid: rolled_back.append(eid))

    async def _cancel_reserve(*_a, **_k):
        raise asyncio.CancelledError()

    monkeypatch.setattr(ws.essay_service, "reserve_writing_credit", _cancel_reserve)

    async def _run():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            return await client.post(
                f"/api/writing/my-assignments/{AID}/submit",
                json={"essay_text": db.draft_text},
                headers={"Authorization": "Bearer tok"},
            )

    try:
        asyncio.run(_run())
    except asyncio.CancelledError:
        pass
    assert rolled_back == [EID]
    assert scheduled == []
