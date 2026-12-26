"""Chi tiết bài Writing được giao chỉ trả trường trang cần (Mục: 935 · D-1209).

Xác nhận dạng trả về của route chi tiết khớp danh sách ở cả hai tầng.
"""

from __future__ import annotations

import copy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import writing_student
from services import activation_gate, credits, essay_service, rate_limit

STUDENT_ID = "22222222-2222-4222-8222-222222222935"
USER_ID = "11111111-1111-4111-8111-111111111935"
ASSIGNMENT_ID = "77777777-7777-4777-8777-777777777935"
PROMPT_ID = "66666666-6666-4666-8666-666666666935"
COHORT_ID = "55555555-5555-4555-8555-555555555935"
ESSAY_ID = "88888888-8888-4888-8888-888888888935"
REQUEST_ID = "99999999-9999-4999-8999-999999999935"

EXPECTED_PROMPT_KEYS = {
    "id",
    "title",
    "prompt_text",
    "task_type",
    "difficulty",
    "prompt_image_url",
}
EXPECTED_ASSIGNMENT_KEYS = {
    "id",
    "status",
    "deadline",
    "instructions",
    "created_at",
    "submitted_at",
    "delivered_at",
    "essay_id",
    "prompt_id",
    "cohort_id",
    "assignment_group_id",
    "name",
    "allow_soft_check",
    "is_timed",
    "time_limit_minutes",
    "started_at",
    "auto_submitted",
    "renderer_affinity",
    "renderer_affinity_claimed_at",
    "renderer_affinity_expires_at",
    "writing_prompts",
    "class_archived",
    "archive_finish_allowed",
}


class _Query:
    def __init__(self, db, table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def gt(self, col, val):
        self._filters.append(("gt", col, val))
        return self

    def limit(self, _n):
        return self

    def order(self, *_a, **_kw):
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col)
            if op == "eq" and rv != val:
                return False
            if op == "in" and rv not in val:
                return False
            if op == "gt" and (rv is None or str(rv) <= str(val)):
                return False
        return True

    def execute(self):
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "select":
            return SimpleNamespace(data=[copy.deepcopy(r) for r in rows if self._matches(r)])
        if self._op == "insert":
            row = copy.deepcopy(self._payload)
            if self._table == "writing_essays":
                row.setdefault("id", ESSAY_ID)
            if self._table == "writing_jobs":
                row.setdefault("id", "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaa935")
            rows.append(row)
            return SimpleNamespace(data=[copy.deepcopy(row)])
        if self._op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(copy.deepcopy(self._payload))
                    updated.append(copy.deepcopy(r))
            return SimpleNamespace(data=updated)
        if self._op == "delete":
            kept = [r for r in rows if not self._matches(r)]
            deleted = [r for r in rows if self._matches(r)]
            self._db.tables[self._table] = kept
            return SimpleNamespace(data=deleted)
        raise AssertionError(self._op)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = copy.deepcopy(tables)

    def table(self, name: str):
        return _Query(self, name)


def _seed_tables(*, status: str = "in_progress") -> dict[str, list[dict]]:
    prompt = {
        "id": PROMPT_ID,
        "title": "Sample Task 1",
        "prompt_text": "Describe the chart below.",
        "task_type": "task1_academic",
        "difficulty": "medium",
        "prompt_image_url": "charts/sample-935.png",
        "prompt_image_analysis": {"facts": ["fictional chart point A"]},
        "prompt_image_analysis_reviewed": True,
        "extra_future_prompt_field": "should-not-appear",
    }
    return {
        "writing_assignments": [{
            "id": ASSIGNMENT_ID,
            "student_id": STUDENT_ID,
            "status": status,
            "deadline": "2026-12-30T09:00:00+00:00",
            "instructions": "Write at least 150 words.",
            "created_at": "2026-12-25T08:00:00+00:00",
            "submitted_at": "2026-12-25T09:00:00+00:00" if status == "submitted" else None,
            "delivered_at": None,
            "essay_id": ESSAY_ID if status == "submitted" else None,
            "prompt_id": PROMPT_ID,
            "assigned_by": "33333333-3333-4333-8333-333333333935",
            "cohort_id": COHORT_ID,
            "assignment_group_id": None,
            "name": "Week 1 Task 1",
            "allow_soft_check": False,
            "analysis_level": 3,
            "grading_tier": "standard",
            "is_timed": True,
            "time_limit_minutes": 20,
            "started_at": "2026-12-25T08:30:00+00:00",
            "auto_submitted": False,
            "renderer_affinity": "legacy",
            "renderer_affinity_claimed_at": "2026-12-25T08:30:00+00:00",
            "renderer_affinity_expires_at": "2099-01-01T00:00:00+00:00",
            "student_submit_request_id": REQUEST_ID if status == "submitted" else None,
            "student_submit_text_sha256": "abc123" if status == "submitted" else None,
            "extra_future_assignment_field": "should-not-appear",
            "writing_prompts": prompt,
        }],
        "writing_drafts": [{
            "assignment_id": ASSIGNMENT_ID,
            "draft_text": "The chart illustrates a steady increase over time. " * 10,
            "word_count": 80,
            "updated_at": "2026-12-25T08:40:00+00:00",
            "paste_events": [],
        }],
        "cohorts": [{
            "id": COHORT_ID,
            "is_active": True,
            "archived_at": None,
        }],
        "students": [{
            "id": STUDENT_ID,
            "user_id": USER_ID,
        }],
        "writing_essays": [],
        "writing_jobs": [],
    }


def _client_for(monkeypatch, db: _FakeDB):
    monkeypatch.setattr(writing_student, "supabase_admin", db)
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(writing_student, "attach_signed_image_urls", lambda rows: [
        r.__setitem__("prompt_image_url", f"https://signed.test/{r['prompt_image_url']}")
        for r in rows if isinstance(r, dict) and r.get("prompt_image_url")
    ])
    monkeypatch.setattr(writing_student, "has_writing_permission", lambda _p: True)
    monkeypatch.setattr(writing_student, "get_user_access_code_permissions", lambda _u: {"writing": True})
    monkeypatch.setattr(writing_student, "student_has_writing_assignment", lambda _s: True)
    monkeypatch.setattr(activation_gate, "ensure_account_active", lambda _u: None)
    monkeypatch.setattr(credits, "acharge_plan", AsyncMock(return_value=SimpleNamespace(metered=False)))
    monkeypatch.setattr(essay_service, "_bg_grade_essay", AsyncMock())
    monkeypatch.setattr(rate_limit, "enforce_ai_kill_switch", lambda *_a, **_kw: None)

    app = FastAPI()
    app.include_router(writing_student.router)
    student = {"id": STUDENT_ID, "user_id": USER_ID, "full_name": "Sample Learner", "student_code": "HV935"}
    app.dependency_overrides[writing_student.get_current_student] = lambda: student
    app.dependency_overrides[writing_student.require_writing_permission] = lambda: student
    return TestClient(app)


@pytest.mark.parametrize("status", ["in_progress", "submitted"])
def test_assignment_detail_response_matches_list_field_set(monkeypatch, status):
    db = _FakeDB(_seed_tables(status=status))
    client = _client_for(monkeypatch, db)

    resp = client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}")
    assert resp.status_code == 200, resp.text
    body = resp.json()

    assignment = body["assignment"]
    prompt = assignment["writing_prompts"]
    assert set(assignment.keys()) == EXPECTED_ASSIGNMENT_KEYS
    assert set(prompt.keys()) == EXPECTED_PROMPT_KEYS
    assert prompt["prompt_image_url"] == "https://signed.test/charts/sample-935.png"
    assert body["timer"]["is_timed"] is True
    assert assignment["class_archived"] is False

    # Original stored row stays intact with all fields for submit path.
    stored_prompt = db.tables["writing_assignments"][0]["writing_prompts"]
    assert stored_prompt["prompt_image_url"] == "charts/sample-935.png"
    assert stored_prompt["prompt_image_analysis"] == {"facts": ["fictional chart point A"]}
    assert stored_prompt["prompt_image_analysis_reviewed"] is True


def test_assignment_detail_shape_keeps_submit_working(monkeypatch):
    db = _FakeDB(_seed_tables(status="in_progress"))
    client = _client_for(monkeypatch, db)

    detail = client.get(f"/api/writing/my-assignments/{ASSIGNMENT_ID}")
    assert detail.status_code == 200
    assert set(detail.json()["assignment"]["writing_prompts"].keys()) == EXPECTED_PROMPT_KEYS

    essay_text = (
        "The chart compares renewable energy production across three fictional towns from 2015 to 2025. "
        "In the first year, solar output in Northport stood at twenty units while wind power remained much lower. "
        "Over the following decade, steady municipal investment raised both solar and wind capacity dramatically. "
        "By contrast, Riverdale relied mainly on hydroelectric stations, producing a stable supply every season. "
        "Meanwhile, Hillview expanded its rooftop panel programme after 2020 and overtook Riverdale by the final year. "
        "Overall, every town diversified away from older fuel sources, with Northport showing the sharpest total rise. "
        "In 2022, regional planners also introduced shared battery storage sites so surplus daytime energy could serve "
        "evening demand without interruptions. As a result, winter reliability improved noticeably in all three communities, "
        "and residents reported steadier utility bills throughout the final three years of the recorded period."
    )
    submit = client.post(
        f"/api/writing/my-assignments/{ASSIGNMENT_ID}/submit",
        json={"essay_text": essay_text, "request_id": REQUEST_ID},
    )
    assert submit.status_code == 200, submit.text
    essay = db.tables["writing_essays"][0]
    assert essay["prompt_image_analysis"] == {"facts": ["fictional chart point A"]}
    assert essay["prompt_image_url"] == "charts/sample-935.png"
