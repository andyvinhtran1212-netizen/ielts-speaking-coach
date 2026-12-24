"""Mục 912 (D-1184, WRITING-GIVE-AFTER-LEAVING-CLASS-1): left-class rules on Writing routes."""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import writing_student as writing
from services import class_archive_service as archive_svc
from services import core_admission as admission

STUDENT = {
    "id": "11111111-0000-0000-0000-000000000001",
    "user_id": "22222222-0000-0000-0000-000000000002",
}
COHORT_LEFT = "c0000000-0000-0000-0000-000000000001"
COHORT_ACTIVE = "c0000000-0000-0000-0000-000000000002"
COHORT_ARCHIVED = "c0000000-0000-0000-0000-000000000003"
COHORT_NO_ROW = "c0000000-0000-0000-0000-000000000004"
ARCHIVED_AT = "2026-11-02T12:00:00+00:00"
STARTED_AT = "2026-11-02T11:55:00+00:00"
LEASE = "2999-01-01T00:00:00+00:00"
LEFT_404 = "Bạn không còn thuộc lớp đã giao bài này"


class _Q:
    def __init__(self, db: "_DB", table: str):
        self.db = db
        self.table = table
        self.filters: list[tuple[str, set[str]]] = []
        self.mode = "select"
        self.payload = None

    def select(self, *_a, **_k):
        return self

    def limit(self, *_a):
        return self

    def order(self, *_a, **_k):
        return self

    def gt(self, *_a):
        return self

    def is_(self, *_a):
        return self

    def eq(self, col: str, val):
        self.filters.append((col, {str(val)}))
        return self

    def in_(self, col: str, vals):
        self.filters.append((col, {str(v) for v in vals}))
        return self

    def update(self, payload):
        self.mode = "update"
        self.payload = payload
        return self

    def upsert(self, payload, **_k):
        self.mode = "upsert"
        self.payload = payload
        return self

    def delete(self):
        self.mode = "delete"
        return self

    def execute(self):
        self.db.calls.append((self.table, self.mode, self.payload))
        if self.table in self.db.fail:
            raise self.db.fail[self.table]
        rows = [
            r for r in self.db.tables.get(self.table, [])
            if all(str(r.get(col)) in vals for col, vals in self.filters)
        ]
        if self.mode == "upsert":
            aid = str(self.payload.get("assignment_id") or "")
            existing = self.db.tables.setdefault(self.table, [])
            for idx, r in enumerate(existing):
                if str(r.get("assignment_id")) == aid:
                    existing[idx] = {**r, **self.payload}
                    return SimpleNamespace(data=[dict(existing[idx])])
            existing.append(dict(self.payload))
            return SimpleNamespace(data=[dict(self.payload)])
        if self.mode == "update":
            for r in rows:
                r.update(self.payload)
            return SimpleNamespace(data=[dict(r) for r in rows])
        if self.mode == "delete":
            self.db.tables[self.table] = [
                r for r in self.db.tables.get(self.table, [])
                if not all(str(r.get(col)) in vals for col, vals in self.filters)
            ]
            return SimpleNamespace(data=[dict(r) for r in rows])
        return SimpleNamespace(data=[dict(r) for r in rows])


class _DB:
    def __init__(self, tables: dict[str, list[dict]], fail: dict[str, Exception] | None = None):
        self.tables = tables
        self.fail = fail or {}
        self.calls: list[tuple[str, str, object]] = []
        self.rpcs: list[tuple[str, dict]] = []

    def table(self, name: str):
        return _Q(self, name)

    def rpc(self, name: str, params: dict):
        self.rpcs.append((name, params))

        class _Rpc:
            def execute(_self):
                if name == "fn_claim_writing_assignment_renderer_affinity":
                    return SimpleNamespace(data=[{
                        "renderer_affinity": "legacy",
                        "renderer_affinity_claimed_at": STARTED_AT,
                        "renderer_affinity_expires_at": LEASE,
                    }])
                if name == "append_paste_event":
                    return SimpleNamespace(data=None)
                return SimpleNamespace(data=[])

        return _Rpc()


def _give(
    cohort_id: str | None = COHORT_LEFT,
    *,
    status: str = "pending",
    is_timed: bool = False,
    started_at: str | None = None,
    submitted_at: str | None = None,
    aid: str | None = None,
) -> dict:
    return {
        "id": aid or str(uuid4()),
        "student_id": STUDENT["id"],
        "cohort_id": cohort_id,
        "status": status,
        "is_timed": is_timed,
        "time_limit_minutes": 40 if is_timed else None,
        "started_at": started_at,
        "submitted_at": submitted_at,
        "delivered_at": None,
        "essay_id": None,
        "prompt_id": "p-1",
        "assigned_by": "adm-1",
        "assignment_group_id": None,
        "name": "Give 912",
        "allow_soft_check": False,
        "analysis_level": 3,
        "grading_tier": "standard",
        "deadline": None,
        "instructions": "",
        "created_at": STARTED_AT,
        "auto_submitted": False,
        "renderer_affinity": "legacy",
        "renderer_affinity_claimed_at": STARTED_AT,
        "renderer_affinity_expires_at": LEASE,
        "student_submit_request_id": None,
        "student_submit_text_sha256": None,
        "writing_prompts": {
            "id": "p-1", "title": "Prompt", "prompt_text": "Write",
            "task_type": "task2", "difficulty": "medium", "prompt_image_url": None,
        },
    }


def _client(monkeypatch, assignments: list[dict], *, drafts=(), memberships=None, cohorts=None, fail=None):
    if memberships is None:
        memberships = [
            {"student_id": STUDENT["id"], "cohort_id": COHORT_LEFT, "is_active": False},
            {"student_id": STUDENT["id"], "cohort_id": COHORT_ACTIVE, "is_active": True},
        ]
    if cohorts is None:
        cohorts = [
            {"id": COHORT_LEFT, "is_active": True, "archived_at": None},
            {"id": COHORT_ACTIVE, "is_active": True, "archived_at": None},
            {"id": COHORT_ARCHIVED, "is_active": False, "archived_at": ARCHIVED_AT},
            {"id": COHORT_NO_ROW, "is_active": True, "archived_at": None},
        ]
    db = _DB(
        {
            "writing_assignments": assignments,
            "writing_drafts": list(drafts),
            "student_cohort_memberships": list(memberships),
            "cohorts": list(cohorts),
        },
        fail=fail,
    )
    monkeypatch.setattr(writing, "supabase_admin", db)
    monkeypatch.setattr(writing, "attach_signed_image_urls", lambda *_a: None)
    monkeypatch.setattr(writing, "has_writing_permission", lambda *_a: True)
    monkeypatch.setattr(writing, "get_user_access_code_permissions", lambda *_a: ["writing"])
    monkeypatch.setattr(writing, "student_has_writing_assignment", lambda *_a: True)
    monkeypatch.setattr(writing.activation_gate, "ensure_account_active", lambda *_a: None)
    monkeypatch.setattr("services.maintenance_guard.block_new_work", lambda: None)
    monkeypatch.setattr(writing, "_write_draft_revision", lambda payload, _base: {**payload, "updated_at": STARTED_AT})
    monkeypatch.setattr(writing, "detect_flags", lambda _t: [])
    monkeypatch.setattr(writing.essay_service, "create_essay_row_only", lambda **_k: {"essay_id": "e-912", "eta_seconds": 1})
    monkeypatch.setattr(writing.essay_service, "schedule_grading_job", lambda **_k: {"job_id": "j-912", "eta_seconds": 1})
    monkeypatch.setattr(writing.essay_service, "_bg_grade_essay", lambda *_a: None)
    monkeypatch.setattr(admission, "require_admission_access", lambda *_a, **_k: None)
    monkeypatch.setattr(admission, "enter_writing_baseline", AsyncMock())
    monkeypatch.setattr(admission, "prepare_writing_admission", AsyncMock())
    monkeypatch.setattr(admission, "execute_writing_admission", AsyncMock())
    app = FastAPI()
    app.include_router(writing.router)
    app.dependency_overrides[writing.require_writing_permission] = lambda: dict(STUDENT)
    app.dependency_overrides[writing.get_current_student] = lambda: dict(STUDENT)
    return db, TestClient(app)


def _writes(db: _DB) -> list[tuple]:
    return [c for c in db.calls if c[1] in ("update", "upsert", "delete")] + list(db.rpcs)


def test_left_class_unopened_hidden_and_all_routes_404_with_zero_writes(monkeypatch):
    give = _give(COHORT_LEFT)
    db, client = _client(monkeypatch, [give])
    aid = give["id"]

    # Hidden from list.
    listed = client.get("/api/writing/my-assignments")
    assert listed.status_code == 200
    assert listed.json()["assignments"] == []

    # Detail + every write/admission route -> 404 with zero writes / zero paste RPC.
    db.calls.clear()
    db.rpcs.clear()
    assert (client.get(f"/api/writing/my-assignments/{aid}").status_code) == 404
    assert (client.post(f"/api/writing/my-assignments/{aid}/renderer-affinity", json={"renderer_affinity": "legacy"}).status_code) == 404
    assert (client.post(f"/api/writing/my-assignments/{aid}/start").status_code) == 404
    assert (client.patch(f"/api/writing/my-assignments/{aid}/draft", json={"draft_text": "hello"}).status_code) == 404
    assert (client.post(f"/api/writing/my-assignments/{aid}/submit", json={"essay_text": "hello"}).status_code) == 404
    r_paste = client.post(f"/api/writing/my-assignments/{aid}/paste-log", json={"char_count": 5, "snippet": "hello"})
    assert r_paste.status_code == 404 and r_paste.json()["detail"] == LEFT_404
    assert (client.post(f"/api/writing/my-assignments/{aid}/baseline-entry", json={"protocol": "baseline-v1", "launch_nonce": str(uuid4()), "allow_start": True}).status_code) == 404
    assert (client.post(f"/api/writing/my-assignments/{aid}/admissions", json={"protocol": "admission-v1", "launch_nonce": str(uuid4())}).status_code) == 404
    assert (client.post(f"/api/writing/my-assignments/{aid}/admissions/{uuid4()}/execute", json={"protocol": "admission-v1", "generation": 1}).status_code) == 404
    assert _writes(db) == []
    assert db.tables["writing_drafts"] == []


def test_left_class_submitted_visible_readable_and_replay_wins(monkeypatch):
    give = _give(COHORT_LEFT, status="submitted", submitted_at=STARTED_AT)
    db, client = _client(monkeypatch, [give])
    monkeypatch.setattr(writing, "_replay_committed_submission", lambda *_a, **_k: {"status": "submitted", "replayed": True})

    listed = client.get("/api/writing/my-assignments")
    assert [a["id"] for a in listed.json()["assignments"]] == [give["id"]]
    assert client.get(f"/api/writing/my-assignments/{give['id']}").status_code == 200
    replayed = client.post(f"/api/writing/my-assignments/{give['id']}/submit", json={"essay_text": "x"})
    assert replayed.status_code == 200 and replayed.json()["replayed"] is True


def test_left_class_draft_save_empty_then_rewrite_and_submit_succeeds(monkeypatch):
    give = _give(COHORT_LEFT, status="in_progress")
    draft = {"assignment_id": give["id"], "student_id": STUDENT["id"], "draft_text": "old words", "word_count": 2, "updated_at": STARTED_AT}
    db, client = _client(monkeypatch, [give], drafts=[draft])
    aid = give["id"]

    # Save empty draft (word_count=0) -> allowed.
    db.tables["writing_drafts"][0]["draft_text"] = ""
    db.tables["writing_drafts"][0]["word_count"] = 0
    assert client.patch(f"/api/writing/my-assignments/{aid}/draft", json={"draft_text": ""}).status_code == 200
    # Empty draft row still exists -> save words again & submit both succeed!
    assert client.patch(f"/api/writing/my-assignments/{aid}/draft", json={"draft_text": "new words"}).status_code == 200
    db.tables["writing_drafts"][0]["draft_text"] = "new words"
    db.tables["writing_drafts"][0]["word_count"] = 2
    sub = client.post(f"/api/writing/my-assignments/{aid}/submit", json={"essay_text": "new words"})
    assert sub.status_code == 200, sub.text


def test_left_class_untimed_started_without_draft_hidden_but_can_save(monkeypatch):
    give = _give(COHORT_LEFT, status="in_progress", is_timed=False, started_at=STARTED_AT)
    _db, client = _client(monkeypatch, [give])
    assert client.get("/api/writing/my-assignments").json()["assignments"] == []
    assert client.patch(f"/api/writing/my-assignments/{give['id']}/draft", json={"draft_text": "typing"}).status_code == 200


def test_left_class_timed_started_and_untimed_with_words_visible(monkeypatch):
    g_timed = _give(COHORT_LEFT, status="in_progress", is_timed=True, started_at=STARTED_AT)
    g_words = _give(COHORT_LEFT, status="in_progress", is_timed=False, started_at=None)
    g_empty = _give(COHORT_LEFT, status="in_progress", is_timed=False, started_at=None)
    drafts = [
        {"assignment_id": g_words["id"], "student_id": STUDENT["id"], "draft_text": "one two", "word_count": 2, "updated_at": STARTED_AT},
        {"assignment_id": g_empty["id"], "student_id": STUDENT["id"], "draft_text": "", "word_count": 0, "updated_at": STARTED_AT},
    ]
    _db, client = _client(monkeypatch, [g_timed, g_words, g_empty], drafts=drafts)
    ids = {a["id"] for a in client.get("/api/writing/my-assignments").json()["assignments"]}
    assert ids == {g_timed["id"], g_words["id"]}


def test_personal_active_no_row_and_rejoin_behave_normally(monkeypatch):
    g_personal = _give(None)
    g_active = _give(COHORT_ACTIVE)
    g_norow = _give(COHORT_NO_ROW)
    g_left = _give(COHORT_LEFT)
    db, client = _client(monkeypatch, [g_personal, g_active, g_norow, g_left])
    ids = {a["id"] for a in client.get("/api/writing/my-assignments").json()["assignments"]}
    assert ids == {g_personal["id"], g_active["id"], g_norow["id"]}

    # Re-joining makes the previously hidden assignment reappear.
    db.tables["student_cohort_memberships"][0]["is_active"] = True
    ids_after = {a["id"] for a in client.get("/api/writing/my-assignments").json()["assignments"]}
    assert ids_after == {g_personal["id"], g_active["id"], g_norow["id"], g_left["id"]}


def test_left_wins_over_archived_and_archived_blocks_paste_log_409(monkeypatch):
    g_both = _give(COHORT_ARCHIVED)
    memberships = [
        {"student_id": STUDENT["id"], "cohort_id": COHORT_ARCHIVED, "is_active": False},
    ]
    db, client = _client(monkeypatch, [g_both], memberships=memberships)
    r = client.post(f"/api/writing/my-assignments/{g_both['id']}/paste-log", json={"char_count": 3, "snippet": "abc"})
    assert r.status_code == 404 and r.json()["detail"] == LEFT_404
    assert db.rpcs == []

    # Active in archived class -> 409 cohort_archived, zero paste RPC calls.
    db.tables["student_cohort_memberships"][0]["is_active"] = True
    r2 = client.post(f"/api/writing/my-assignments/{g_both['id']}/paste-log", json={"char_count": 3, "snippet": "abc"})
    assert r2.status_code == 409 and r2.json()["detail"]["code"] == archive_svc.COHORT_ARCHIVED_CODE
    assert db.rpcs == []


def test_twenty_assignments_make_exactly_one_membership_read(monkeypatch):
    gives = [_give(COHORT_LEFT if i % 2 == 0 else COHORT_ACTIVE) for i in range(20)]
    db, client = _client(monkeypatch, gives)
    r = client.get("/api/writing/my-assignments")
    assert r.status_code == 200
    assert len(r.json()["assignments"]) == 10
    membership_reads = [c for c in db.calls if c[0] == "student_cohort_memberships"]
    assert len(membership_reads) == 1


def test_membership_read_error_fails_500_on_list_and_writes(monkeypatch):
    give = _give(COHORT_LEFT)
    db, client = _client(monkeypatch, [give], fail={"student_cohort_memberships": RuntimeError("boom")})
    aid = give["id"]
    assert client.get("/api/writing/my-assignments").status_code == 500
    assert client.post(f"/api/writing/my-assignments/{aid}/start").status_code == 500
    assert client.patch(f"/api/writing/my-assignments/{aid}/draft", json={"draft_text": "x"}).status_code == 500
    assert client.post(f"/api/writing/my-assignments/{aid}/paste-log", json={"char_count": 1, "snippet": "x"}).status_code == 500
    assert client.post(f"/api/writing/my-assignments/{aid}/submit", json={"essay_text": "x"}).status_code == 500
    assert _writes(db) == []


def test_draft_read_error_fails_only_for_learner_with_left_class_open_give(monkeypatch):
    g_left = _give(COHORT_LEFT)
    _db1, c_left = _client(monkeypatch, [g_left], fail={"writing_drafts": RuntimeError("drafts down")})
    assert c_left.get("/api/writing/my-assignments").status_code == 500

    g_active = _give(COHORT_ACTIVE)
    _db2, c_active = _client(monkeypatch, [g_active], fail={"writing_drafts": RuntimeError("drafts down")})
    assert c_active.get("/api/writing/my-assignments").status_code == 200
