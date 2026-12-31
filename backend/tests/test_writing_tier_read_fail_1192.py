"""Mục 1192 · D-1553 (WRITING-TIER-READ-FAIL-1) behavioral tests.

Verifies that every DB read inside `_assignment_grading_tier` and
`_admin_gave_via_instructor_workflow` retries up to 3 attempts (0.3s, 1.0s)
off the event loop and fails closed with HTTP 503 before creating an essay row,
holding a credit, or enqueueing a grading job.
"""

from __future__ import annotations

import asyncio
import threading
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from starlette.exceptions import HTTPException as StarletteHTTPException

from main import http_exception_handler
from routers import writing_student as ws
from services import credits

AID = "11111111-1111-1111-1111-111111111111"
SID = "22222222-2222-2222-2222-222222222222"
UID = "33333333-3333-3333-3333-333333333333"
EID = "44444444-4444-4444-4444-444444444444"
JID = "55555555-5555-5555-5555-555555555555"
ADMIN_ID = "66666666-6666-6666-6666-666666666666"
COHORT_ID = "77777777-7777-7777-7777-777777777777"
GROUP_ID = "88888888-8888-8888-8888-888888888888"
REQ_ID = "99999999-9999-9999-9999-999999999999"
FUTURE = (datetime.now(timezone.utc) + timedelta(hours=1)).isoformat()

ESSAY_TEXT = (
    "Education plays a central role in shaping how young people prepare for modern careers. "
    "Some educators argue that practical training builds immediate workplace confidence, "
    "while others emphasize theoretical foundations that help graduates adapt when industries shift. "
    "In my view, combining classroom theory with supervised projects gives learners balanced skills. "
    "For instance, engineering students who test prototypes understand both equations and real constraints. "
    "Similarly, language learners improve faster when they pair grammar analysis with authentic writing tasks. "
    "Public schools can encourage collaboration across departments so students practice solving realistic problems. "
    "Ultimately, thoughtful curricula respect diverse talents and equip citizens for lifelong growth."
)


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None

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

    def eq(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def gt(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def execute(self):
        if self.op == "select":
            key = self.table
            self.db.read_counts[key] = self.db.read_counts.get(key, 0) + 1
            self.db.read_threads.append((key, threading.get_ident()))
            if self.db.fail_remaining.get(key, 0) > 0:
                self.db.fail_remaining[key] -= 1
                raise RuntimeError(f"transient {key} outage")
            return _Res(list(self.db.rows.get(key, [])))
        if self.table == "writing_assignments" and self.op == "update":
            self.db.assignment_updates += 1
            self.db.rows["writing_assignments"][0].update(self.payload)
            return _Res([dict(self.db.rows["writing_assignments"][0])])
        if self.table == "writing_drafts" and self.op == "delete":
            self.db.draft_deleted = True
            return _Res([])
        return _Res([])


class _FakeDB:
    def __init__(self, rows: dict[str, list[dict]], fail_remaining: dict[str, int] | None = None):
        self.rows = rows
        self.fail_remaining = dict(fail_remaining or {})
        self.read_counts: dict[str, int] = {}
        self.read_threads: list[tuple[str, int]] = []
        self.assignment_updates = 0
        self.draft_deleted = False

    def table(self, name: str):
        return _Query(self, name)


def _admin_assignment():
    return {
        "id": AID,
        "assigned_by": ADMIN_ID,
        "student_id": SID,
        "cohort_id": COHORT_ID,
        "assignment_group_id": GROUP_ID,
    }


@pytest.mark.parametrize(
    "table_name, rows, expected_tier",
    [
        (
            "users",
            {"users": [{"id": ADMIN_ID, "role": "instructor"}]},
            "instructor",
        ),
        (
            "students",
            {
                "users": [{"id": ADMIN_ID, "role": "admin"}],
                "students": [{"id": SID, "instructor_id": ADMIN_ID}],
                "cohorts": [],
                "writing_assignment_requests": [],
            },
            "instructor",
        ),
        (
            "cohorts",
            {
                "users": [{"id": ADMIN_ID, "role": "admin"}],
                "students": [],
                "cohorts": [{"id": COHORT_ID, "created_by": ADMIN_ID}],
                "writing_assignment_requests": [],
            },
            "instructor",
        ),
        (
            "writing_assignment_requests",
            {
                "users": [{"id": ADMIN_ID, "role": "admin"}],
                "students": [{"id": SID, "instructor_id": ADMIN_ID}],
                "cohorts": [],
                "writing_assignment_requests": [{"id": "req-row-1"}],
            },
            "standard",
        ),
    ],
)
def test_each_tier_read_recovers_after_one_failure(monkeypatch, table_name, rows, expected_tier):
    sleeps: list[float] = []
    db = _FakeDB(rows, fail_remaining={table_name: 1})
    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws.time, "sleep", sleeps.append)

    got = ws._assignment_grading_tier(_admin_assignment())
    assert got == expected_tier
    assert db.read_counts[table_name] == 2
    assert sleeps == [0.3]


@pytest.mark.parametrize(
    "table_name, rows",
    [
        ("users", {"users": [{"id": ADMIN_ID, "role": "instructor"}]}),
        (
            "students",
            {
                "users": [{"id": ADMIN_ID, "role": "admin"}],
                "students": [{"id": SID, "instructor_id": ADMIN_ID}],
                "cohorts": [],
                "writing_assignment_requests": [],
            },
        ),
        (
            "cohorts",
            {
                "users": [{"id": ADMIN_ID, "role": "admin"}],
                "students": [],
                "cohorts": [{"id": COHORT_ID, "created_by": ADMIN_ID}],
                "writing_assignment_requests": [],
            },
        ),
        (
            "writing_assignment_requests",
            {
                "users": [{"id": ADMIN_ID, "role": "admin"}],
                "students": [{"id": SID, "instructor_id": ADMIN_ID}],
                "cohorts": [],
                "writing_assignment_requests": [],
            },
        ),
    ],
)
def test_each_tier_read_returns_503_after_three_failures(monkeypatch, table_name, rows):
    sleeps: list[float] = []
    db = _FakeDB(rows, fail_remaining={table_name: 3})
    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws.time, "sleep", sleeps.append)

    with pytest.raises(HTTPException) as exc:
        ws._assignment_grading_tier(_admin_assignment())
    assert exc.value.status_code == 503
    assert exc.value.detail["message"] == "Chưa nộp được bài. Bài viết vẫn còn, bạn bấm nộp lại."
    assert db.read_counts[table_name] == 3
    assert sleeps == [0.3, 1.0]


def test_missing_assigner_user_row_and_null_assigned_by_stay_standard(monkeypatch):
    sleeps: list[float] = []
    db = _FakeDB({"users": []})
    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws.time, "sleep", sleeps.append)

    assert ws._assignment_grading_tier({"assigned_by": ADMIN_ID}) == "standard"
    assert db.read_counts["users"] == 1
    assert sleeps == []

    # Admin writing tools without assigned_by stay standard with 0 DB reads.
    assert ws._assignment_grading_tier({"assigned_by": None}) == "standard"
    assert db.read_counts["users"] == 1


def test_submit_503_writes_nothing_keeps_draft_and_retry_creates_one_essay(monkeypatch):
    assignment = {
        "id": AID,
        "student_id": SID,
        "cohort_id": COHORT_ID,
        "assigned_by": ADMIN_ID,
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
    db = _FakeDB(
        {
            "writing_assignments": [assignment],
            "writing_drafts": [{"draft_text": ESSAY_TEXT, "paste_events": []}],
            "users": [{"id": ADMIN_ID, "role": "instructor"}],
        },
        fail_remaining={"users": 3},
    )
    sleeps: list[float] = []
    created_essays: list[dict] = []
    scheduled_jobs: list[dict] = []
    charge_plan_mock = AsyncMock(return_value=credits.ChargePlan(metered=False, reason="flag_off"))

    app = FastAPI()
    app.include_router(ws.router)
    # The app's own handler: it hides a plain string detail on any 5xx.
    app.add_exception_handler(StarletteHTTPException, http_exception_handler)

    monkeypatch.setattr(ws, "supabase_admin", db)
    monkeypatch.setattr(ws.time, "sleep", sleeps.append)
    monkeypatch.setattr(ws, "get_supabase_user", AsyncMock(return_value={"id": UID, "user_metadata": {}}))
    monkeypatch.setattr(ws, "fetch_linked_student", lambda *_a: {"id": SID, "user_id": UID, "full_name": "Lan"})
    monkeypatch.setattr(ws.activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(ws, "get_user_access_code_permissions", lambda _u: ["writing"])
    monkeypatch.setattr(ws, "student_has_writing_assignment", lambda _s: True)
    monkeypatch.setattr(ws, "_require_class_accepts_work", lambda _a: None)
    monkeypatch.setattr(ws, "bind_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(credits, "acharge_plan", charge_plan_mock)
    monkeypatch.setattr(
        ws.essay_service,
        "create_essay_row_only",
        lambda **kw: (created_essays.append(kw["data"]) or {"essay_id": EID, "eta_seconds": 30}),
    )
    monkeypatch.setattr(
        ws.essay_service,
        "schedule_grading_job",
        lambda **kw: (scheduled_jobs.append(kw) or {"job_id": JID, "eta_seconds": 30}),
    )
    monkeypatch.setattr(ws.essay_service, "default_grading_model", lambda _lvl: "fake-model")
    monkeypatch.setattr(ws.essay_service, "_bg_grade_essay", AsyncMock(return_value=None))

    async def _run():
        loop_tid = threading.get_ident()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            first = await client.post(
                f"/api/writing/my-assignments/{AID}/submit",
                json={"essay_text": ESSAY_TEXT, "request_id": REQ_ID},
                headers={"Authorization": "Bearer tok"},
            )
            assert first.status_code == 503
            detail = first.json()["detail"]
            assert detail["error_code"] == "grading_tier_unavailable"
            assert detail["message"] == "Chưa nộp được bài. Bài viết vẫn còn, bạn bấm nộp lại."
            assert created_essays == []
            assert scheduled_jobs == []
            assert charge_plan_mock.await_count == 0
            assert db.assignment_updates == 0
            assert db.draft_deleted is False
            assert db.read_counts["users"] == 3
            assert sleeps == [0.3, 1.0]
            assert all(tid != loop_tid for tbl, tid in db.read_threads if tbl == "users")

            second = await client.post(
                f"/api/writing/my-assignments/{AID}/submit",
                json={"essay_text": ESSAY_TEXT, "request_id": REQ_ID},
                headers={"Authorization": "Bearer tok"},
            )
            assert second.status_code == 200
            assert len(created_essays) == 1
            assert created_essays[0]["grading_tier"] == "instructor"
            assert len(scheduled_jobs) == 1
            assert db.assignment_updates == 1
            assert db.draft_deleted is True

    asyncio.run(_run())
