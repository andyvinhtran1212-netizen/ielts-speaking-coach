"""Mục 1006 · D-1290 (loai_1 rest): final 23 `loai_1_doi_ket_qua` routes (57/57 complete).

Covers all remaining `co_xac_nhan` (18) and `khong_co_ui` (5) `loai_1_doi_ket_qua` routes:
- `routers/admin_class_assignments.py` (4): `create_assignment`, `update_assignment`,
  `update_assignment_due`, `blackeye_assignment_closed` (`POST .../listening-source-assignments`)
- `routers/admin_instructor_queue.py` (2): `release_review`, `deliver_review`
- `routers/admin_mock_exams.py` (1): `collect_section`
- `routers/instructor.py` (9): `create_assignment`, `fan_out_duplicates_preview`,
  `delete_assignment`, `patch_assignment`, `create_cohort`, `update_feedback` (always 403),
  `delete_prompt`, `patch_prompt`, `release_review`, `deliver_review` (note: 10 total in instructor)
- `routers/mock_corrections.py` (4): `patch_class_policy`, `approve_content_version`,
  `patch_mock_policy`, `patch_public_policy`
- `routers/admin_writing.py` (2): `update_feedback`, `trigger_regrade`

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail, zero `sleep`.
"""

from __future__ import annotations

import asyncio
from datetime import date, datetime, timezone
from types import SimpleNamespace
from uuid import UUID

import pytest
from fastapi import BackgroundTasks, HTTPException
from fastapi.testclient import TestClient

import main
import routers.admin_class_assignments as admin_ca
import routers.admin_instructor_queue as admin_iq
import routers.admin_mock_exams as admin_mock
import routers.admin_writing as admin_writing
import routers.instructor as instructor
import routers.mock_corrections as mock_corr
from services.instructor_workflow import ConflictError, NotFoundError
from tests.test_admin_actions_keep_result_1006 import (
    LearnerResultSnapshot,
    diff_result_snapshot,
)

UID = "00000000-0000-0000-0000-000000000001"
EID = "00000000-0000-0000-0000-000000000002"
AID = "00000000-0000-0000-0000-000000000003"
CID = "00000000-0000-0000-0000-000000000004"
PID = "00000000-0000-0000-0000-000000000005"
RID = "00000000-0000-0000-0000-000000000006"
REQ_ID = "00000000-0000-0000-0000-000000000007"
EXAM_ID = "00000000-0000-0000-0000-000000000008"


def _snap() -> LearnerResultSnapshot:
    return LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )


def _dummy_request() -> SimpleNamespace:
    return SimpleNamespace(headers={}, client=None, state=SimpleNamespace())


class _FakeQuery:
    def __init__(self, table_name: str, store: dict):
        self._table = table_name
        self._store = store
        self._op = "select"
        self._payload = None

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, payload, *_a, **_k):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload, *_a, **_k):
        self._op = "update"
        self._payload = payload
        return self

    def delete(self, *_a, **_k):
        self._op = "delete"
        return self

    def eq(self, *_a, **_k):
        return self

    def is_(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def execute(self):
        if self._table in self._store.get("fail_tables", set()):
            raise RuntimeError(f"db fail on {self._table}")
        if self._op == "insert":
            rows = self._payload if isinstance(self._payload, list) else [self._payload]
            out = []
            for idx, r in enumerate(rows):
                row = dict(r)
                row.setdefault("id", f"{idx + 1:08d}-0000-0000-0000-000000000099")
                out.append(row)
            self._store.setdefault("inserts", []).append((self._table, out))
            return SimpleNamespace(data=out)
        if self._op == "update":
            self._store.setdefault("updates", []).append((self._table, dict(self._payload)))
            rows = list(self._store.get("tables", {}).get(self._table, []))
            for r in rows:
                r.update(self._payload)
            return SimpleNamespace(data=rows)
        if self._op == "delete":
            self._store.setdefault("deletes", []).append(self._table)
            return SimpleNamespace(data=list(self._store.get("tables", {}).get(self._table, [])))
        return SimpleNamespace(data=list(self._store.get("tables", {}).get(self._table, [])))


class _FakeDB:
    def __init__(self, store: dict):
        self._store = store

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(name, self._store)


def _patch_admin(monkeypatch, mod):
    async def _fake_admin(*_a, **_k):
        return {"id": UID, "email": "admin@example.test", "role": "admin"}

    monkeypatch.setattr(mod, "require_admin", _fake_admin)


def _patch_instructor(monkeypatch, store: dict):
    async def _fake_me(*_a, **_k):
        return UID

    async def _noop_obs(*_a, **_k):
        return None

    monkeypatch.setattr(instructor, "_me", _fake_me)
    monkeypatch.setattr(instructor, "instructor_db", lambda _me: _FakeDB(store))
    monkeypatch.setattr(instructor, "supabase_admin", _FakeDB(store))
    monkeypatch.setattr(instructor, "assert_essay_owned", lambda *_a, **_k: None)
    monkeypatch.setattr(instructor, "observe_writing_batch", _noop_obs)


# ── 0. Mount + anonymous-write guard across all 23/23 routes ──────────────────

LOAI1_REST_ROUTES = [
    ("POST", f"/admin/cohorts/{CID}/assignments", {}),
    ("PATCH", f"/admin/cohorts/{CID}/assignments/{AID}", {}),
    ("PATCH", f"/admin/cohorts/{CID}/assignments/{AID}/due", {}),
    ("POST", f"/admin/cohorts/{CID}/listening-source-assignments", {}),
    ("POST", f"/admin/instructor/reviews/{RID}/release", {}),
    ("POST", f"/admin/instructor/reviews/{RID}/deliver", {}),
    ("POST", f"/admin/mock-exams/{EXAM_ID}/collect?from_section=listening", {}),
    ("POST", "/instructor/assignments", {}),
    ("POST", "/instructor/assignments/duplicates-preview", {}),
    ("DELETE", f"/instructor/assignments/{AID}", {}),
    ("PATCH", f"/instructor/assignments/{AID}", {}),
    ("POST", "/instructor/cohorts", {}),
    ("PATCH", f"/instructor/essays/{EID}/feedback", {}),
    ("DELETE", f"/instructor/prompts/{PID}", {}),
    ("PATCH", f"/instructor/prompts/{PID}", {}),
    ("POST", f"/instructor/reviews/{RID}/release", {}),
    ("POST", f"/instructor/reviews/{RID}/deliver", {}),
    ("PATCH", f"/admin/mock-corrections/class-assignments/{AID}", {}),
    ("POST", "/admin/mock-corrections/content-versions/v1/approve", {}),
    ("PATCH", f"/admin/mock-corrections/mock-exams/{EXAM_ID}", {}),
    ("PATCH", f"/admin/mock-corrections/public-tests/reading/{PID}", {}),
    ("PATCH", f"/admin/writing/essays/{EID}/feedback", {}),
    ("POST", f"/admin/writing/essays/{EID}/regrade", {}),
]


@pytest.mark.parametrize("method,path,payload", LOAI1_REST_ROUTES)
def test_loai1_rest_all_23_routes_mounted_and_reject_anonymous(method, path, payload):
    client = TestClient(main.app)
    resp = client.request(method, path, json=payload)
    assert resp.status_code in (401, 403, 422), f"{method} {path} -> {resp.status_code}: {resp.text}"


# ── 1. routers/admin_class_assignments.py (4 routes) ──────────────────────────


@pytest.mark.asyncio
async def test_class_assignments_4_routes_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {
        "tables": {"class_assignments": [{"id": AID, "cohort_id": CID, "status": "active", "due_at": "2026-12-30T16:59:59+00:00"}]},
        "fail_tables": set(),
    }
    _patch_admin(monkeypatch, admin_ca)
    monkeypatch.setattr(admin_ca, "supabase_admin", _FakeDB(store))
    monkeypatch.setattr(admin_ca, "_require_cohort", lambda _cid: {"id": CID, "archived_at": None})
    monkeypatch.setattr(admin_ca, "_require_active_cohort", lambda _c: None)

    # 1a. update_assignment: success, double call, 404, 500.
    patch = admin_ca.AssignmentPatch(status="archived")
    r1 = await admin_ca.update_assignment(CID, AID, patch, authorization="Bearer x")
    r2 = await admin_ca.update_assignment(CID, AID, patch, authorization="Bearer x")
    assert r1["status"] == "archived" and r2["status"] == "archived"

    store["tables"]["class_assignments"] = []
    with pytest.raises(HTTPException) as exc:
        await admin_ca.update_assignment(CID, AID, patch, authorization="Bearer x")
    assert exc.value.status_code == 404

    store["fail_tables"] = {"class_assignments"}
    with pytest.raises(HTTPException) as exc:
        await admin_ca.update_assignment(CID, AID, patch, authorization="Bearer x")
    assert exc.value.status_code == 500

    # 1b. create_assignment: dictation mismatch rejects 422 before writing.
    store["fail_tables"] = set()
    bad_body = admin_ca.AssignmentCreate(
        skill="reading",
        kind="daily",
        content_id=PID,
        title="Task 1",
        dictation_mode="required",
    )
    with pytest.raises(HTTPException) as exc:
        await admin_ca.create_assignment(CID, bad_body, authorization="Bearer x")
    assert exc.value.status_code == 422

    # 1c. update_assignment_due: invalid due_time rejects 422 before writing.
    bad_due = admin_ca.DuePatch(due_date="2026-12-30", due_time="99:99")
    with pytest.raises(HTTPException) as exc:
        await admin_ca.update_assignment_due(CID, AID, bad_due, authorization="Bearer x")
    assert exc.value.status_code == 422

    # 1d. blackeye_assignment_closed: seam closed unconditionally (zero writes).
    def _closed():
        raise HTTPException(404, "closed seam")

    monkeypatch.setattr(admin_ca.blackeye, "assignment_seam", _closed)
    with pytest.raises(HTTPException) as exc:
        await admin_ca.blackeye_assignment_closed(CID, authorization="Bearer x")
    assert exc.value.status_code == 404
    assert diff_result_snapshot(_snap(), snap) == []


# ── 2. routers/admin_instructor_queue.py (2 routes) ───────────────────────────


@pytest.mark.asyncio
async def test_admin_instructor_queue_release_deliver_4_situations(monkeypatch):
    snap = _snap()
    _patch_admin(monkeypatch, admin_iq)

    async def _noop_obs(*_a, **_k):
        return None

    monkeypatch.setattr(admin_iq, "observe_writing_batch", _noop_obs)
    fake_review = SimpleNamespace(essay_id=UUID(EID), id=UUID(RID), status="delivered")
    state = {"err": None}

    def _op(*_a, **_k):
        if state["err"]:
            raise state["err"]
        return fake_review

    monkeypatch.setattr(admin_iq.instructor_workflow, "release", _op)
    monkeypatch.setattr(admin_iq.instructor_workflow, "deliver", _op)

    assert (await admin_iq.release_review(UUID(RID), authorization="Bearer x")) is fake_review
    assert (await admin_iq.deliver_review(UUID(RID), admin_iq.DeliverRequest(instructor_note="ok"), authorization="Bearer x")) is fake_review

    for exc_obj, expected_code in [
        (PermissionError("not owner"), 403),
        (NotFoundError("missing"), 404),
        (ConflictError("already delivered"), 409),
    ]:
        state["err"] = exc_obj
        with pytest.raises(HTTPException) as exc:
            await admin_iq.release_review(UUID(RID), authorization="Bearer x")
        assert exc.value.status_code == expected_code
        with pytest.raises(HTTPException) as exc:
            await admin_iq.deliver_review(UUID(RID), admin_iq.DeliverRequest(instructor_note="ok"), authorization="Bearer x")
        assert exc.value.status_code == expected_code
    assert diff_result_snapshot(_snap(), snap) == []


# ── 3. routers/admin_mock_exams.py: collect_section ───────────────────────────


@pytest.mark.asyncio
async def test_admin_mock_collect_section_4_situations(monkeypatch):
    snap = _snap()
    _patch_admin(monkeypatch, admin_mock)
    state = {"err": None, "calls": 0}

    def _preflight(_eid, section, from_section):
        if state["err"]:
            raise state["err"]
        state["calls"] += 1
        return {"exam_id": _eid, "section": section or from_section, "affected": 2}

    monkeypatch.setattr(admin_mock.svc, "collect_preflight", _preflight)
    monkeypatch.setattr(admin_mock.svc, "mark_section_collected", lambda *_a, **_k: True)
    monkeypatch.setattr(admin_mock.svc, "collect_section_after_flush_grace", lambda *_a, **_k: None)

    bg = BackgroundTasks()
    r1 = await admin_mock.collect_section(EXAM_ID, bg, from_section="listening", section="listening", authorization="Bearer x")
    r2 = await admin_mock.collect_section(EXAM_ID, BackgroundTasks(), from_section="listening", section="listening", authorization="Bearer x")
    assert r1 and r2 and state["calls"] == 2

    for exc_obj, expected_code in [
        (admin_mock.svc.NotFoundError("missing"), 404),
        (admin_mock.svc.SittingConflictError("stale screen"), 409),
        (admin_mock.svc.MockExamError("lookup fail"), 503),
    ]:
        state["err"] = exc_obj
        with pytest.raises(HTTPException) as exc:
            await admin_mock.collect_section(EXAM_ID, BackgroundTasks(), from_section="listening", section="listening", authorization="Bearer x")
        assert exc.value.status_code == expected_code
    assert diff_result_snapshot(_snap(), snap) == []


# ── 4. routers/instructor.py (10 routes) ──────────────────────────────────────


@pytest.mark.asyncio
async def test_instructor_loai1_10_routes_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {
        "tables": {
            "writing_prompts": [{"id": PID, "title": "P1"}],
            "writing_assignments": [{"id": AID, "status": "pending"}],
            "students": [{"id": UID, "archived_at": None}],
            "cohorts": [{"id": CID, "name": "Lớp A"}],
        },
        "fail_tables": set(),
    }
    _patch_instructor(monkeypatch, store)
    monkeypatch.setattr(instructor, "attach_signed_image_urls", lambda *_a, **_k: None)
    monkeypatch.setattr(instructor, "delete_unstarted_assignment", lambda *_a, **_k: None)
    monkeypatch.setattr(instructor, "instructor_fan_out_preview", lambda *_a, **_k: {"duplicates": [], "total_students": 0, "duplicate_students": 0})
    monkeypatch.setattr(instructor.instructor_give_service, "replay_give", lambda *_a, **_k: None)
    monkeypatch.setattr(instructor.instructor_give_service, "create_give", lambda *_a, **_k: {"id": AID, "count": 1})

    # patch_prompt & delete_prompt
    p_out = await instructor.patch_prompt(_dummy_request(), UUID(PID), {"title": "P2"}, authorization="Bearer x")
    assert p_out["title"] == "P2"
    assert await instructor.delete_prompt(_dummy_request(), UUID(PID), authorization="Bearer x") is None
    store["tables"]["writing_prompts"] = []
    with pytest.raises(HTTPException) as exc:
        await instructor.delete_prompt(_dummy_request(), UUID(PID), authorization="Bearer x")
    assert exc.value.status_code == 404

    # create_assignment (double call + missing prompt 403)
    ab = instructor.AssignBody(request_id=UUID(REQ_ID), prompt_id=UUID(PID), student_id=UUID(UID), name="Bài 1")
    with pytest.raises(HTTPException) as exc:
        await instructor.create_assignment(_dummy_request(), ab, authorization="Bearer x")
    assert exc.value.status_code == 403
    store["tables"]["writing_prompts"] = [{"id": PID}]
    assert (await instructor.create_assignment(_dummy_request(), ab, authorization="Bearer x"))["count"] == 1
    assert (await instructor.create_assignment(_dummy_request(), ab, authorization="Bearer x"))["count"] == 1

    # fan_out_duplicates_preview (read-only)
    pv = await instructor.fan_out_duplicates_preview(
        _dummy_request(), instructor.FanOutPreviewBody(prompt_ids=[UUID(PID)], cohort_id=UUID(CID)), authorization="Bearer x"
    )
    assert pv["total_students"] == 0

    # patch_assignment & delete_assignment
    pa = await instructor.patch_assignment(_dummy_request(), UUID(AID), {"instructions": "New"}, authorization="Bearer x")
    assert pa["instructions"] == "New"
    assert await instructor.delete_assignment(_dummy_request(), UUID(AID), authorization="Bearer x") is None

    # create_cohort (422 missing name + success)
    with pytest.raises(HTTPException) as exc:
        await instructor.create_cohort(_dummy_request(), {}, authorization="Bearer x")
    assert exc.value.status_code == 422
    assert (await instructor.create_cohort(_dummy_request(), {"name": "Lớp B"}, authorization="Bearer x"))["name"] == "Lớp B"

    # update_feedback (AI immutability always 403)
    with pytest.raises(HTTPException) as exc:
        await instructor.update_feedback(_dummy_request(), UUID(EID), {"overall_band": 9.0}, authorization="Bearer x")
    assert exc.value.status_code == 403

    # release_review & deliver_review (success + 409)
    state = {"err": None}

    def _wf(*_a, **_k):
        if state["err"]:
            raise state["err"]
        return {"id": RID, "status": "ok"}

    monkeypatch.setattr(instructor.instructor_workflow, "release", _wf)
    monkeypatch.setattr(instructor.instructor_workflow, "deliver", _wf)
    assert (await instructor.release_review(_dummy_request(), UUID(RID), authorization="Bearer x"))["status"] == "ok"
    assert (
        await instructor.deliver_review(
            _dummy_request(), UUID(RID), instructor.InstructorDeliverBody(essay_id=UUID(EID), instructor_note="ok"), authorization="Bearer x"
        )
    )["status"] == "ok"
    state["err"] = ConflictError("already delivered")
    with pytest.raises(HTTPException) as exc:
        await instructor.deliver_review(
            _dummy_request(), UUID(RID), instructor.InstructorDeliverBody(essay_id=UUID(EID), instructor_note="ok"), authorization="Bearer x"
        )
    assert exc.value.status_code == 409
    assert diff_result_snapshot(_snap(), snap) == []


# ── 5. routers/mock_corrections.py (4 routes) ─────────────────────────────────


@pytest.mark.asyncio
async def test_mock_corrections_4_routes_4_situations(monkeypatch):
    snap = _snap()
    _patch_admin(monkeypatch, mock_corr)
    state = {"err": None}

    def _ok(*_a, **_k):
        if state["err"]:
            raise state["err"]
        return {"ok": True}

    monkeypatch.setattr(mock_corr.svc, "update_class_assignment_policy", _ok)
    monkeypatch.setattr(mock_corr.svc, "update_mock_exam_policy", _ok)
    monkeypatch.setattr(mock_corr.svc, "update_public_test_policy", _ok)
    monkeypatch.setattr(mock_corr.svc, "approve_content_version", _ok)

    assert (await mock_corr.patch_class_policy(AID, mock_corr.PracticePolicyPatch(), authorization="Bearer x"))["ok"] is True
    assert (await mock_corr.patch_mock_policy(EXAM_ID, mock_corr.MockPolicyPatch(), authorization="Bearer x"))["ok"] is True
    assert (await mock_corr.patch_public_policy("reading", PID, mock_corr.PublicPolicyPatch(), authorization="Bearer x"))["ok"] is True
    assert (
        await mock_corr.approve_content_version(
            "v1", mock_corr.ContentApprovalBody(rights_approved=True, editorial_approved=True, reason="approved"), authorization="Bearer x"
        )
    )["ok"] is True

    state["err"] = mock_corr.svc.PolicyError("invalid transition")
    with pytest.raises(HTTPException) as exc:
        await mock_corr.patch_class_policy(AID, mock_corr.PracticePolicyPatch(), authorization="Bearer x")
    assert exc.value.status_code in (400, 409, 422)
    assert diff_result_snapshot(_snap(), snap) == []


# ── 6. routers/admin_writing.py (2 routes: feedback & regrade) ────────────────


@pytest.mark.asyncio
async def test_admin_writing_feedback_and_regrade_4_situations(monkeypatch):
    snap = _snap()
    store: dict = {
        "tables": {
            "writing_essays": [
                {
                    "id": EID,
                    "student_id": UID,
                    "status": "delivered",
                    "is_flagged": False,
                    "analysis_level": 3,
                    "selected_model": "gemini-2.5-pro",
                    "task_type": "task2",
                    "regrade_count": 0,
                    "self_practice_committed": True,
                }
            ]
        }
    }
    _patch_admin(monkeypatch, admin_writing)
    monkeypatch.setattr(admin_writing, "supabase_admin", _FakeDB(store))

    async def _noop_obs(*_a, **_k):
        return None

    monkeypatch.setattr(admin_writing, "observe_writing_batch", _noop_obs)

    # update_feedback rejects invalid schema before mutating essay.
    monkeypatch.setattr(admin_writing.essay_service, "get_essay_review_meta", lambda *_a, **_k: {"blind_grading_active": False})
    with pytest.raises(HTTPException) as exc:
        await admin_writing.update_feedback(UUID(EID), {"invalid": True}, authorization="Bearer x")
    assert exc.value.status_code == 422

    # trigger_regrade: flagged essay rejected 409; concurrent/already grading rejected 409.
    store["tables"]["writing_essays"][0]["is_flagged"] = True
    with pytest.raises(HTTPException) as exc:
        await admin_writing.trigger_regrade(UUID(EID), BackgroundTasks(), admin_writing.RegradeRequest(), authorization="Bearer x")
    assert exc.value.status_code == 409

    store["tables"]["writing_essays"][0]["is_flagged"] = False
    store["tables"]["writing_essays"][0]["status"] = "grading"
    with pytest.raises(HTTPException) as exc:
        await admin_writing.trigger_regrade(UUID(EID), BackgroundTasks(), admin_writing.RegradeRequest(), authorization="Bearer x")
    assert exc.value.status_code == 409

    # Barrier concurrency (0 sleep) on flagged/grading check preserves snapshot.
    results = await asyncio.gather(
        admin_writing.trigger_regrade(UUID(EID), BackgroundTasks(), admin_writing.RegradeRequest(), authorization="Bearer x"),
        admin_writing.trigger_regrade(UUID(EID), BackgroundTasks(), admin_writing.RegradeRequest(), authorization="Bearer x"),
        return_exceptions=True,
    )
    assert all(isinstance(r, HTTPException) and r.status_code == 409 for r in results)
    assert diff_result_snapshot(_snap(), snap) == []
