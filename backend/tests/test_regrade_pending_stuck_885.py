"""Mục 885 (D-1123 · REGRADE-PENDING-STUCK-1) verification tests.

Covers Bản 1.2 + Bản 1.1 + all 4 Phản biện conditions:
  - Ca A: deliver with explicit regrade_request_id promotes pending → accepted
    before fn_deliver_writing_essay (regrade_request_closed=True); without id
    leaves pending untouched (regrade_request_closed=False).
  - Wrong-essay regrade_request_id → 409, no delivery.
  - Same-essay non-pending request → delivers normally, no request change,
    regrade_request_closed=False.
  - Read error on essay_regrade_requests → pending_regrade_request=None,
    pending_regrade_request_error=True, grade detail still succeeds.
  - Phản biện #1: another tab delivers first (RPC ok=False) → reverted to pending;
    network/DB exception on RPC → stays accepted.
  - Phản biện #2: sealed mock essay → request untouched (stays pending).
  - Phản biện #3: ai_instant regrade delivered after request created →
    POST /mark-fulfilled transitions pending → fulfilled with admin_id/timestamps.
  - Phản biện #4: essay not delivered after request created → POST /mark-fulfilled 409.
  - essay_not_delivered with essay_status='reviewed' → exact 409 Vietnamese copy.
  - Instructor deliver path: promote before Step 1, revert on Step 1 conflict,
    sealed mock untouched, wrong-essay 409.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest
from fastapi import HTTPException

import routers.admin_writing as admin_writing
import routers.admin_writing_regrade as admin_writing_regrade
import services.essay_regrade_requests as regrade_helper
import services.essay_service as essay_service
import services.instructor_workflow as instructor_workflow


ESSAY_ID = "11111111-1111-4111-8111-111111111101"
OTHER_ESSAY_ID = "22222222-2222-4222-8222-222222222202"
REQ_ID = "33333333-3333-4333-8333-333333333303"
ADMIN_ID = "44444444-4444-4444-8444-444444444404"
STUDENT_ID = "55555555-5555-4555-8555-555555555505"
REVIEW_ID = "66666666-6666-4666-8666-666666666606"
SITTING_ID = "77777777-7777-4777-8777-777777777707"


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str) -> None:
        self._db = db
        self._table = table
        self._op = "select"
        self._payload: dict | None = None
        self._filters: list[tuple[str, str, object]] = []

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col: str, val: object):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col: str, val: object):
        self._filters.append(("is", col, val))
        return self

    def limit(self, *_a):
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self._filters:
            rv = row.get(col)
            if kind == "eq":
                if str(rv) != str(val):
                    return False
            elif kind == "in":
                if rv not in val:
                    return False
            elif kind == "is":
                if val == "null" and rv is not None:
                    return False
        return True

    def execute(self):
        self._db.ops.append((self._table, self._op, self._payload))
        if self._table in self._db.raise_tables or (self._op == "update" and self._table in self._db.raise_update_tables):
            raise RuntimeError(f"boom:{self._table}")
        rows = self._db.tables.setdefault(self._table, [])
        matched = [r for r in rows if self._matches(r)]
        if self._op == "select":
            return SimpleNamespace(data=[dict(r) for r in matched])
        # update
        if self._db.before_update:
            self._db.before_update(self._table, rows)
            matched = [r for r in rows if self._matches(r)]
        if self._table in self._db.empty_update_tables:
            return SimpleNamespace(data=[])
        updated = []
        for r in matched:
            r.update(self._payload or {})
            updated.append(dict(r))
        return SimpleNamespace(data=updated)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], rpc_handler=None) -> None:
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.ops: list[tuple[str, str, dict | None]] = []
        self.raise_tables: set[str] = set()
        self.raise_update_tables: set[str] = set()
        self.empty_update_tables: set[str] = set()
        self.before_update = None
        self.rpc_handler = rpc_handler
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict):
        def _exec():
            self.rpc_calls.append((name, dict(params)))
            if self.rpc_handler is None:
                return SimpleNamespace(data=[])
            res = self.rpc_handler(name, params, self)
            return SimpleNamespace(data=res)

        return SimpleNamespace(execute=_exec)


def _base_tables(*, essay_status="reviewed", req_status="pending", req_essay=ESSAY_ID, sitting_id=None, delivered_at=None, req_created="2026-12-20T08:00:00+00:00"):
    return {
        "writing_essays": [{
            "id": ESSAY_ID,
            "student_id": STUDENT_ID,
            "status": essay_status,
            "sitting_id": sitting_id,
            "task_type": "task2",
            "prompt_text": "Prompt text",
            "delivered_at": delivered_at,
            "deleted_at": None,
        }],
        "essay_regrade_requests": [{
            "id": REQ_ID,
            "essay_id": req_essay,
            "student_id": STUDENT_ID,
            "reason": "Điểm thấp hơn mình nghĩ",
            "status": req_status,
            "admin_id": None,
            "actioned_at": None,
            "fulfilled_at": None,
            "created_at": req_created,
            "updated_at": req_created,
        }],
        "students": [{
            "id": STUDENT_ID,
            "full_name": "Hoc Vien A",
            "student_code": "HV01",
            "cohort_id": None,
        }],
        "writing_feedback_current": [{
            "essay_id": ESSAY_ID,
            "overall_band_score": 6.5,
            "prompt_version": "v1",
            "version": 1,
        }],
        "writing_feedback": [{
            "essay_id": ESSAY_ID,
            "prompt_version": "v1",
            "version": 1,
        }],
        "instructor_reviews": [{
            "id": REVIEW_ID,
            "essay_id": ESSAY_ID,
            "status": "claimed",
            "claimed_by": ADMIN_ID,
            "claimed_at": "2026-12-20T09:00:00+00:00",
            "delivered_at": None,
            "instructor_note": None,
            "created_at": "2026-12-20T08:30:00+00:00",
            "updated_at": "2026-12-20T09:00:00+00:00",
        }],
    }


def _deliver_rpc_ok(_name: str, _params: dict, db: _FakeDB):
    # Mirror migration 205 trigger: accepted → fulfilled on delivery
    for r in db.tables["essay_regrade_requests"]:
        if r["essay_id"] == ESSAY_ID and r["status"] == "accepted":
            r["status"] = "fulfilled"
            r["fulfilled_at"] = "2026-12-21T10:00:00+00:00"
    db.tables["writing_essays"][0]["status"] = "delivered"
    db.tables["writing_essays"][0]["delivered_at"] = "2026-12-21T10:00:00+00:00"
    return [{"ok": True, "status": "delivered"}]


def test_ca_a_deliver_with_id_promotes_and_fulfils():
    db = _FakeDB(_base_tables(), rpc_handler=_deliver_rpc_ok)
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
        patch.object(admin_writing.writing_assignment_status_sync, "mark_assignment_delivered"),
        patch.object(admin_writing.writing_score_pairs, "record_delivery"),
    ):
        out = admin_writing._deliver_essay(
            ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=REQ_ID,
        )
    assert out["ok"] is True
    assert out["regrade_request_closed"] is True
    req = db.tables["essay_regrade_requests"][0]
    assert req["status"] == "fulfilled"
    assert req["admin_id"] == ADMIN_ID
    assert req["actioned_at"] is not None
    assert req["fulfilled_at"] is not None


def test_ca_a_deliver_without_id_leaves_pending():
    db = _FakeDB(_base_tables(), rpc_handler=_deliver_rpc_ok)
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
        patch.object(admin_writing.writing_assignment_status_sync, "mark_assignment_delivered"),
        patch.object(admin_writing.writing_score_pairs, "record_delivery"),
    ):
        out = admin_writing._deliver_essay(
            ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=None,
        )
    assert out["ok"] is True
    assert out["regrade_request_closed"] is False
    assert db.tables["essay_regrade_requests"][0]["status"] == "pending"


def test_wrong_essay_regrade_request_id_returns_409_no_deliver():
    db = _FakeDB(_base_tables(req_essay=OTHER_ESSAY_ID), rpc_handler=_deliver_rpc_ok)
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
    ):
        with pytest.raises(HTTPException) as exc:
            admin_writing._deliver_essay(
                ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=REQ_ID,
            )
    assert exc.value.status_code == 409
    assert db.rpc_calls == []
    assert db.tables["writing_essays"][0]["status"] == "reviewed"
    assert db.tables["essay_regrade_requests"][0]["status"] == "pending"


def test_same_essay_non_pending_still_delivers_with_closed_false():
    db = _FakeDB(_base_tables(req_status="rejected"), rpc_handler=_deliver_rpc_ok)
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
        patch.object(admin_writing.writing_assignment_status_sync, "mark_assignment_delivered"),
        patch.object(admin_writing.writing_score_pairs, "record_delivery"),
    ):
        out = admin_writing._deliver_essay(
            ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=REQ_ID,
        )
    assert out["ok"] is True
    assert out["regrade_request_closed"] is False
    assert db.tables["essay_regrade_requests"][0]["status"] == "rejected"


def test_phan_bien_1_other_tab_delivers_first_reverts_to_pending():
    def _rpc_conflict(_name, _params, _db):
        return [{"ok": False, "reason": "not_reviewed", "status": "delivered"}]

    db = _FakeDB(_base_tables(), rpc_handler=_rpc_conflict)
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
    ):
        out = admin_writing._deliver_essay(
            ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=REQ_ID,
        )
    assert out["ok"] is False
    assert out["regrade_request_closed"] is False
    req = db.tables["essay_regrade_requests"][0]
    assert req["status"] == "pending"
    assert req["admin_id"] is None
    assert req["actioned_at"] is None


def test_phan_bien_1b_network_exception_leaves_accepted():
    def _rpc_timeout(_name, _params, _db):
        raise RuntimeError("network timeout")

    db = _FakeDB(_base_tables(), rpc_handler=_rpc_timeout)
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
    ):
        with pytest.raises(HTTPException) as exc:
            admin_writing._deliver_essay(
                ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=REQ_ID,
            )
    assert exc.value.status_code == 500
    assert db.tables["essay_regrade_requests"][0]["status"] == "accepted"


def test_phan_bien_2_sealed_mock_essay_leaves_request_pending():
    db = _FakeDB(_base_tables(sitting_id=SITTING_ID), rpc_handler=_deliver_rpc_ok)
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
        patch("services.mock_exam_service.is_sitting_sealed_fail_closed", return_value=True),
    ):
        out = admin_writing._deliver_essay(
            ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=REQ_ID,
        )
    assert out["ok"] is False
    assert out["reason"] == "mock_sealed"
    assert out["regrade_request_closed"] is False
    assert db.rpc_calls == []
    assert db.tables["essay_regrade_requests"][0]["status"] == "pending"


def test_phan_bien_3_manual_fulfill_succeeds_after_redelivery():
    db = _FakeDB(_base_tables(
        essay_status="delivered",
        req_status="pending",
        req_created="2026-12-20T08:00:00+00:00",
        delivered_at="2026-12-21T09:00:00+00:00",
    ))
    with (
        patch.object(admin_writing_regrade, "supabase_admin", db),
        patch("services.writing_self_practice.run_committed_essay_query",
              side_effect=lambda fn: fn("")),
    ):
        out = admin_writing_regrade._mark_fulfilled_sync(UUID(REQ_ID), {"id": ADMIN_ID})
    assert out["status"] == "fulfilled"
    assert out["admin_id"] == ADMIN_ID
    assert out["fulfilled_at"] is not None
    assert out["essay_delivered_at"] == "2026-12-21T09:00:00+00:00"


def test_phan_bien_4_manual_fulfill_rejected_when_ai_regrade_failed():
    # Essay reverted/remained delivered with delivered_at BEFORE request.created_at
    db = _FakeDB(_base_tables(
        essay_status="delivered",
        req_status="pending",
        req_created="2026-12-21T09:00:00+00:00",
        delivered_at="2026-12-20T08:00:00+00:00",
    ))
    with patch.object(admin_writing_regrade, "supabase_admin", db):
        with pytest.raises(HTTPException) as exc:
            admin_writing_regrade._mark_fulfilled_sync(UUID(REQ_ID), {"id": ADMIN_ID})
    assert exc.value.status_code == 409
    assert db.tables["essay_regrade_requests"][0]["status"] == "pending"


def test_essay_not_delivered_when_reviewed_returns_custom_409_message():
    def _rpc_reviewed(_name, _params, _db):
        return [{"ok": False, "reason": "essay_not_delivered", "essay_status": "reviewed"}]

    db = _FakeDB(_base_tables(), rpc_handler=_rpc_reviewed)
    body = admin_writing_regrade.RegradeAction(action="accept")
    with patch.object(admin_writing_regrade, "supabase_admin", db):
        with pytest.raises(HTTPException) as exc:
            admin_writing_regrade._action_regrade_request_sync(UUID(REQ_ID), body, {"id": ADMIN_ID})
    assert exc.value.status_code == 409
    assert exc.value.detail == "Bài đang được sửa. Trả bài là yêu cầu này tự đóng."


def test_fetch_pending_regrade_request_read_error_sets_flag():
    db = _FakeDB(_base_tables())
    db.raise_tables.add("essay_regrade_requests")
    with patch.object(regrade_helper, "supabase_admin", db):
        row, err = regrade_helper.fetch_pending_regrade_request(ESSAY_ID)
    assert row is None
    assert err is True


def test_get_essay_with_feedback_surfaces_pending_read_error():
    db = _FakeDB(_base_tables())
    db.raise_tables.add("essay_regrade_requests")
    with (
        patch.object(essay_service, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
        patch.object(essay_service, "attach_signed_image_urls"),
        patch.object(essay_service, "get_grade_rating", return_value=None),
        patch.object(essay_service, "is_mock_blind_grading_active", return_value=False),
        patch.object(essay_service, "_compute_review_timing", return_value=(None, None)),
    ):
        essay = essay_service.get_essay_with_feedback(ESSAY_ID)
    assert essay["pending_regrade_request"] is None
    assert essay["pending_regrade_request_error"] is True


def test_instructor_deliver_promotes_and_reverts_on_step1_conflict():
    # Happy path: reviewed essay → promotes before Step 1, returns closed=True
    db = _FakeDB(_base_tables(essay_status="reviewed"))
    with (
        patch.object(instructor_workflow, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
        patch.object(instructor_workflow.writing_assignment_status_sync, "mark_assignment_delivered"),
        patch.object(instructor_workflow.writing_score_pairs, "record_delivery"),
        patch.object(instructor_workflow, "note_writing_mutation"),
    ):
        delivered = instructor_workflow.deliver(
            UUID(REVIEW_ID), UUID(ADMIN_ID), "ok", regrade_request_id=UUID(REQ_ID),
        )
    assert delivered.regrade_request_closed is True
    assert db.tables["essay_regrade_requests"][0]["status"] == "accepted"

    # Conflict path: Step 1 returns empty → reverts accepted back to pending
    db2 = _FakeDB(_base_tables(essay_status="reviewed"))
    db2.empty_update_tables.add("instructor_reviews")
    with (
        patch.object(instructor_workflow, "supabase_admin", db2),
        patch.object(regrade_helper, "supabase_admin", db2),
    ):
        with pytest.raises(instructor_workflow.ConflictError):
            instructor_workflow.deliver(
                UUID(REVIEW_ID), UUID(ADMIN_ID), "ok", regrade_request_id=UUID(REQ_ID),
            )
    assert db2.tables["essay_regrade_requests"][0]["status"] == "pending"


def test_instructor_deliver_sealed_mock_does_not_touch_regrade_request():
    db = _FakeDB(_base_tables(essay_status="reviewed", sitting_id=SITTING_ID))
    with (
        patch.object(instructor_workflow, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
        patch("services.mock_exam_service.is_sitting_sealed_fail_closed", return_value=True),
    ):
        with pytest.raises(instructor_workflow.ConflictError) as exc:
            instructor_workflow.deliver(
                UUID(REVIEW_ID), UUID(ADMIN_ID), "ok", regrade_request_id=UUID(REQ_ID),
            )
    assert exc.value.code == "mock_sealed"
    assert db.tables["essay_regrade_requests"][0]["status"] == "pending"


@pytest.mark.parametrize("essay_status", ["delivered", "grading", "graded"])
def test_essay_not_reviewed_never_touches_the_request(essay_status):
    db = _FakeDB(
        _base_tables(essay_status=essay_status),
        rpc_handler=lambda *_a: [{"ok": False, "reason": "not_reviewed", "status": essay_status}],
    )
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
    ):
        out = admin_writing._deliver_essay(
            ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=REQ_ID,
        )
    assert out["ok"] is False
    assert not [op for op in db.ops if op[0] == "essay_regrade_requests" and op[1] == "update"]


def test_promote_write_error_stops_the_delivery():
    db = _FakeDB(_base_tables(), rpc_handler=_deliver_rpc_ok)
    db.raise_update_tables.add("essay_regrade_requests")
    with (
        patch.object(admin_writing, "supabase_admin", db),
        patch.object(regrade_helper, "supabase_admin", db),
    ):
        with pytest.raises(HTTPException) as exc:
            admin_writing._deliver_essay(
                ESSAY_ID, "google_docs_paste", False, actor_id=ADMIN_ID, regrade_request_id=REQ_ID,
            )
    assert exc.value.status_code == 500
    assert db.rpc_calls == []


def test_mark_fulfilled_loses_to_a_decision_made_in_another_tab():
    db = _FakeDB(_base_tables(essay_status="delivered", delivered_at="2026-12-21T10:00:00+00:00"))

    def reject_first(table, rows):
        if table == "essay_regrade_requests":
            rows[0]["status"] = "rejected"

    db.before_update = reject_first
    with patch.object(admin_writing_regrade, "supabase_admin", db):
        with pytest.raises(HTTPException) as exc:
            admin_writing_regrade._mark_fulfilled_sync(UUID(REQ_ID), {"id": ADMIN_ID})
    assert exc.value.status_code == 409
    assert db.tables["essay_regrade_requests"][0]["status"] == "rejected"


def test_admin_deliver_route_passes_the_request_id_on(monkeypatch):
    from fastapi.testclient import TestClient
    from main import app

    async def admin(*_a, **_kw):
        return {"id": ADMIN_ID, "role": "admin"}

    seen = {}

    def deliver(essay_id, *_a, regrade_request_id=None, **_kw):
        seen["id"] = regrade_request_id
        return {"essay_id": essay_id, "ok": True, "status": "delivered", "reason": None, "regrade_request_closed": True}

    async def observed(*_a, **_kw):
        return None

    monkeypatch.setattr(admin_writing, "require_admin", admin)
    monkeypatch.setattr(admin_writing, "_deliver_essay", deliver)
    monkeypatch.setattr(admin_writing, "observe_writing_batch", observed)
    res = TestClient(app).post(
        f"/admin/writing/essays/{ESSAY_ID}/mark-delivered",
        json={"method": "google_docs_paste", "regrade_request_id": REQ_ID},
    )
    assert res.status_code == 200, res.text
    assert seen["id"] == REQ_ID
    assert res.json()["regrade_request_closed"] is True


def test_instructor_queue_deliver_route_passes_the_request_id_on(monkeypatch):
    from fastapi.testclient import TestClient
    from main import app
    import routers.admin_instructor_queue as queue

    async def admin(*_a, **_kw):
        return {"id": ADMIN_ID, "role": "admin"}

    seen = {}

    def deliver(*_a, regrade_request_id=None, **_kw):
        seen["id"] = str(regrade_request_id)
        raise instructor_workflow.ConflictError("stop here")

    monkeypatch.setattr(queue, "require_admin", admin)
    monkeypatch.setattr(queue.instructor_workflow, "deliver", deliver)
    res = TestClient(app).post(
        f"/admin/instructor/reviews/{REVIEW_ID}/deliver",
        json={"instructor_note": None, "regrade_request_id": REQ_ID},
    )
    assert res.status_code == 409, res.text
    assert seen["id"] == REQ_ID
