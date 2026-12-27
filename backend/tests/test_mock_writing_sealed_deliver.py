"""D-246 / MOCK-WRITING-SEALED-DELIVER-1: block sealed mock Writing delivery and redact learner reads.

Covers all 4 contract surfaces without source-reading assertions (TESTPOLICY-0057):
  (a) routers/admin_writing.py `_deliver_essay` (single `mark-delivered` -> 409 `mock_sealed`;
      `bulk-mark-delivered` -> skip with reason `mock_sealed`; 200 after unseal)
  (b) services/instructor_workflow.py `deliver` BEFORE Step 1 (`instructor_reviews` update),
      covering BOTH `routers/admin_instructor_queue.py` (409 `mock_sealed`, never 500)
      and `routers/instructor.py` (409 `mock_sealed`); 200 after unseal
  (c) services/essay_service.py `_promote_writing_essays` (Step 0 `review_mode` is None)
      and `_settle_writing_credit_after_grade` (`ai_instant` skipped + logged when sealed,
      leaving `status == "graded"`, zero RPC calls)
  (d) routers/writing_student.py `list_my_essays` (1 batched `sealed_sitting_ids` query via
      `asyncio.to_thread`, `overall_band_score=None`, `has_new_feedback=False`, fail-closed on
      missing sitting / DB error, regular essays unchanged), plus `get_my_essay` & `export.docx`
      (HTTP 409 when sealed / missing sitting / DB error, zero feedback reads or first-view writes).
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import UUID, uuid4

import pytest
from fastapi.testclient import TestClient

from main import app
from routers import admin_instructor_queue, admin_writing, instructor, writing_student
from services import credits, essay_service, instructor_workflow, mock_exam_service, retention_policy


_ADMIN_ID = "00000000-0000-0000-0000-00000000ad01"
_ADMIN_USER = {"id": _ADMIN_ID, "email": "admin@aver.test", "role": "admin"}
_INSTRUCTOR_ID = "00000000-0000-0000-0000-000000001a01"
_OTHER_INSTRUCTOR_ID = "00000000-0000-0000-0000-000000001a02"
_USER_ID = "00000000-0000-0000-0000-00000000bb01"
_STUDENT_ID = "00000000-0000-0000-0000-00000000cc01"
_OTHER_STUDENT_ID = "00000000-0000-0000-0000-00000000cc02"
_AUTH_HEADERS = {"Authorization": "Bearer test-token"}


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table_name: str):
        self.db = db
        self.table_name = table_name
        self.op = "select"
        self.select_cols: str | None = None
        self.payload: dict | list | None = None
        self.filters: list[tuple[str, str, object]] = []
        self.order_col: str | None = None
        self.order_desc: bool = False
        self.limit_n: int | None = None

    def select(self, cols: str = "*", **_kwargs):
        self.op = "select"
        self.select_cols = cols
        return self

    def insert(self, payload: dict | list):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload: dict):
        self.op = "update"
        self.payload = dict(payload)
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col: str, val: object):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in", col, list(vals)))
        return self

    def is_(self, col: str, val: object):
        self.filters.append(("is", col, val))
        return self

    def order(self, col: str, desc: bool = False):
        self.order_col = col
        self.order_desc = desc
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self.filters:
            cur = row.get(col)
            if op == "eq":
                if cur != val:
                    return False
            elif op == "in":
                if cur not in val:
                    return False
            elif op == "is":
                target = None if val == "null" else val
                if cur is not target:
                    return False
        return True

    def execute(self):
        self.db.calls.append({
            "table": self.table_name,
            "op": self.op,
            "select": self.select_cols,
            "filters": list(self.filters),
            "payload": self.payload,
        })
        err = self.db.table_errors.get((self.table_name, self.op)) or self.db.table_errors.get((self.table_name, "*"))
        if err is not None:
            raise err
        if (
            self.db.missing_self_practice_committed
            and self.table_name == "writing_essays"
            and self.op == "select"
            and "self_practice_committed" in (self.select_cols or "")
        ):
            raise RuntimeError("column writing_essays.self_practice_committed does not exist")

        base_table = "writing_feedback" if self.table_name == "writing_feedback_current" else self.table_name
        rows = self.db.tables.setdefault(base_table, [])

        if self.op == "select":
            matched = [dict(r) for r in rows if self._matches(r)]
            if self.order_col:
                matched.sort(
                    key=lambda r: str(r.get(self.order_col) or ""),
                    reverse=self.order_desc,
                )
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            raw_cols = (self.select_cols or "*").strip()
            if raw_cols and raw_cols != "*":
                cols = [c.strip() for c in raw_cols.split(",") if c.strip()]
                matched = [{c: r.get(c) for c in cols if c in r} for r in matched]
            return SimpleNamespace(data=matched, count=len(matched))

        if self.op == "insert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            inserted = []
            for item in items:
                row = {
                    "id": str(uuid4()),
                    "created_at": datetime.now(timezone.utc).isoformat(),
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                    **dict(item or {}),
                }
                rows.append(row)
                inserted.append(dict(row))
            return SimpleNamespace(data=inserted, count=len(inserted))

        if self.op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self.payload or {})
                    r["updated_at"] = datetime.now(timezone.utc).isoformat()
                    updated.append(dict(r))
            return SimpleNamespace(data=updated, count=len(updated))

        if self.op == "delete":
            kept = [r for r in rows if not self._matches(r)]
            deleted = [dict(r) for r in rows if self._matches(r)]
            self.db.tables[base_table] = kept
            return SimpleNamespace(data=deleted, count=len(deleted))

        raise AssertionError(f"Unsupported op {self.op}")


class _FakeRpcCall:
    def __init__(self, db: "_FakeDB", name: str, params: dict):
        self.db = db
        self.name = name
        self.params = params

    def execute(self):
        self.db.rpc_calls.append((self.name, dict(self.params)))
        err = self.db.rpc_errors.get(self.name)
        if err is not None:
            raise err

        if self.name == "fn_deliver_writing_essay":
            eid = str(self.params["p_essay_id"])
            essays = [
                r for r in self.db.tables.get("writing_essays", [])
                if r.get("id") == eid and r.get("deleted_at") is None
            ]
            if not essays:
                return SimpleNamespace(data=[{"ok": False, "reason": "not_found", "status": None}])
            essay = essays[0]
            if essay.get("status") != "reviewed":
                return SimpleNamespace(data=[{
                    "ok": False,
                    "reason": "not_reviewed",
                    "status": essay.get("status"),
                }])
            essay["status"] = "delivered"
            essay["delivered_at"] = datetime.now(timezone.utc).isoformat()
            essay["delivery_method"] = self.params["p_method"]
            essay["hide_subbands"] = bool(self.params.get("p_hide_subbands", False))
            return SimpleNamespace(data=[{"ok": True, "reason": None, "status": "delivered"}])

        if self.name == "fn_deliver_writing_essay_instant":
            eid = str(self.params["p_essay_id"])
            essays = [
                r for r in self.db.tables.get("writing_essays", [])
                if r.get("id") == eid and r.get("deleted_at") is None
            ]
            if not essays:
                return SimpleNamespace(data={"status": "not_found"})
            essay = essays[0]
            if essay.get("review_mode") != "ai_instant":
                return SimpleNamespace(data={"status": "not_instant"})
            if essay.get("status") != "graded":
                return SimpleNamespace(data={"status": "not_graded", "essay_status": essay.get("status")})
            essay["status"] = "delivered"
            essay["delivered_at"] = datetime.now(timezone.utc).isoformat()
            essay["delivery_method"] = "web_view"
            return SimpleNamespace(data={"status": "delivered"})

        if self.name == "fn_credit_commit_for_resource":
            return SimpleNamespace(data={"status": "committed"})

        raise AssertionError(f"Unexpected RPC {self.name}")


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]] | None = None):
        self.tables: dict[str, list[dict]] = {
            k: [dict(r) for r in v] for k, v in (tables or {}).items()
        }
        self.table_errors: dict[tuple[str, str], Exception] = {}
        self.rpc_errors: dict[str, Exception] = {}
        self.missing_self_practice_committed = False
        self.calls: list[dict] = []
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict | None = None) -> _FakeRpcCall:
        return _FakeRpcCall(self, name, params or {})


def _patch_all_dbs(monkeypatch, db: _FakeDB) -> None:
    for mod in (admin_writing, instructor_workflow, essay_service, credits, mock_exam_service, writing_student):
        monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr("services.writing_assignment_status_sync.supabase_admin", db)
    monkeypatch.setattr("services.writing_self_practice.supabase_admin", db)


def _seed_sitting(db: _FakeDB, sitting_id: str, state: str) -> None:
    if state == "sealed_true":
        db.tables.setdefault("mock_exam_sittings", []).append({"id": sitting_id, "sealed": True})
    elif state == "sealed_null":
        db.tables.setdefault("mock_exam_sittings", []).append({"id": sitting_id, "sealed": None})
    elif state == "unsealed":
        db.tables.setdefault("mock_exam_sittings", []).append({"id": sitting_id, "sealed": False})
    elif state == "missing_sitting":
        db.tables.setdefault("mock_exam_sittings", [])
    elif state == "db_error":
        db.tables.setdefault("mock_exam_sittings", []).append({"id": sitting_id, "sealed": False})
        db.table_errors[("mock_exam_sittings", "select")] = RuntimeError("mock_exam_sittings down")
    else:
        raise ValueError(f"Unknown sitting state {state}")


# ── (a) admin_writing._deliver_essay (single + bulk) ──────────────────


@pytest.mark.parametrize("sitting_state", ["sealed_true", "missing_sitting", "sealed_null", "db_error"])
@pytest.mark.parametrize("self_practice_committed", [True, False])
def test_admin_single_deliver_blocks_sealed_mock_essay_with_409_mock_sealed(
    monkeypatch, sitting_state, self_practice_committed,
):
    essay_id = str(uuid4())
    sitting_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [{
            "id": essay_id,
            "student_id": _STUDENT_ID,
            "status": "reviewed",
            "sitting_id": sitting_id,
            "self_practice_committed": self_practice_committed,
            "delivered_at": None,
            "deleted_at": None,
        }],
        "writing_assignments": [{
            "id": str(uuid4()),
            "essay_id": essay_id,
            "status": "graded",
            "delivered_at": None,
        }],
    })
    _seed_sitting(db, sitting_id, sitting_state)
    _patch_all_dbs(monkeypatch, db)
    observed: list[list[str]] = []
    monkeypatch.setattr(admin_writing, "require_admin", AsyncMock(return_value=_ADMIN_USER))
    monkeypatch.setattr(admin_writing, "observe_writing_batch", AsyncMock(side_effect=lambda ids: observed.append(list(ids))))

    resp = TestClient(app).post(
        f"/admin/writing/essays/{essay_id}/mark-delivered",
        json={"method": "web_view", "hide_subbands": False},
        headers=_AUTH_HEADERS,
    )

    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["code"] == "mock_sealed"
    assert detail["error_code"] == "mock_sealed"
    assert "Công bố kết quả" in detail["message"]
    assert db.rpc_calls == []
    assert db.tables["writing_essays"][0]["status"] == "reviewed"
    assert db.tables["writing_essays"][0]["delivered_at"] is None
    assert db.tables["writing_assignments"][0]["status"] == "graded"
    assert observed == []


def test_admin_single_deliver_succeeds_after_unseal_and_for_regular_essay(monkeypatch):
    mock_essay_id = str(uuid4())
    regular_essay_id = str(uuid4())
    sitting_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [
            {
                "id": mock_essay_id,
                "student_id": _STUDENT_ID,
                "status": "reviewed",
                "sitting_id": sitting_id,
                "delivered_at": None,
                "deleted_at": None,
            },
            {
                "id": regular_essay_id,
                "student_id": _STUDENT_ID,
                "status": "reviewed",
                "sitting_id": None,
                "delivered_at": None,
                "deleted_at": None,
            },
        ],
        "mock_exam_sittings": [{"id": sitting_id, "sealed": True}],
    })
    _patch_all_dbs(monkeypatch, db)
    monkeypatch.setattr(admin_writing, "require_admin", AsyncMock(return_value=_ADMIN_USER))
    monkeypatch.setattr(admin_writing, "observe_writing_batch", AsyncMock())

    client = TestClient(app)
    blocked = client.post(
        f"/admin/writing/essays/{mock_essay_id}/mark-delivered",
        json={"method": "web_view"},
        headers=_AUTH_HEADERS,
    )
    assert blocked.status_code == 409
    assert db.tables["writing_essays"][0]["status"] == "reviewed"

    # Simulate release_results unsealing the sitting.
    db.tables["mock_exam_sittings"][0]["sealed"] = False
    ok_mock = client.post(
        f"/admin/writing/essays/{mock_essay_id}/mark-delivered",
        json={"method": "web_view"},
        headers=_AUTH_HEADERS,
    )
    assert ok_mock.status_code == 200
    assert ok_mock.json()["status"] == "delivered"
    assert db.tables["writing_essays"][0]["status"] == "delivered"

    calls_before_regular = len([c for c in db.calls if c["table"] == "mock_exam_sittings"])
    ok_regular = client.post(
        f"/admin/writing/essays/{regular_essay_id}/mark-delivered",
        json={"method": "web_view"},
        headers=_AUTH_HEADERS,
    )
    assert ok_regular.status_code == 200
    assert db.tables["writing_essays"][1]["status"] == "delivered"
    assert len([c for c in db.calls if c["table"] == "mock_exam_sittings"]) == calls_before_regular


def test_admin_bulk_deliver_skips_sealed_with_mock_sealed_reason_and_delivers_eligible(monkeypatch):
    e_regular = str(uuid4())
    e_sealed = str(uuid4())
    e_missing_sit = str(uuid4())
    e_unsealed = str(uuid4())
    e_graded = str(uuid4())
    e_missing_essay = str(uuid4())
    sit_sealed = str(uuid4())
    sit_missing = str(uuid4())
    sit_open = str(uuid4())

    db = _FakeDB({
        "writing_essays": [
            {"id": e_regular, "status": "reviewed", "sitting_id": None, "delivered_at": None, "deleted_at": None},
            {"id": e_sealed, "status": "reviewed", "sitting_id": sit_sealed, "self_practice_committed": False, "delivered_at": None, "deleted_at": None},
            {"id": e_missing_sit, "status": "reviewed", "sitting_id": sit_missing, "delivered_at": None, "deleted_at": None},
            {"id": e_unsealed, "status": "reviewed", "sitting_id": sit_open, "delivered_at": None, "deleted_at": None},
            {"id": e_graded, "status": "graded", "sitting_id": None, "delivered_at": None, "deleted_at": None},
        ],
        "mock_exam_sittings": [
            {"id": sit_sealed, "sealed": True},
            {"id": sit_open, "sealed": False},
        ],
    })
    _patch_all_dbs(monkeypatch, db)
    observed: list[list[str]] = []
    monkeypatch.setattr(admin_writing, "require_admin", AsyncMock(return_value=_ADMIN_USER))
    monkeypatch.setattr(admin_writing, "observe_writing_batch", AsyncMock(side_effect=lambda ids: observed.append(list(ids))))

    resp = TestClient(app).post(
        "/admin/writing/essays/bulk-mark-delivered",
        json={"essay_ids": [e_regular, e_sealed, e_missing_sit, e_unsealed, e_graded, e_missing_essay, e_sealed]},
        headers=_AUTH_HEADERS,
    )

    assert resp.status_code == 200
    body = resp.json()
    assert body["delivered"] == [e_regular, e_unsealed]
    assert body["delivered_count"] == 2
    assert body["skipped_count"] == 4
    assert body["skipped"] == [
        {"id": e_sealed, "status": "reviewed", "reason": "mock_sealed"},
        {"id": e_missing_sit, "status": "reviewed", "reason": "mock_sealed"},
        {"id": e_graded, "status": "graded", "reason": "not_reviewed"},
        {"id": e_missing_essay, "status": None, "reason": "not_found"},
    ]
    by_id = {r["id"]: r for r in db.tables["writing_essays"]}
    assert by_id[e_sealed]["status"] == "reviewed"
    assert by_id[e_sealed]["delivered_at"] is None
    assert by_id[e_missing_sit]["status"] == "reviewed"
    assert by_id[e_regular]["status"] == "delivered"
    assert by_id[e_unsealed]["status"] == "delivered"
    assert observed == [[e_regular, e_unsealed]]


# ── (b) instructor_workflow.deliver + BOTH routers ────────────────────


@pytest.mark.parametrize("sitting_state", ["sealed_true", "missing_sitting", "db_error"])
def test_admin_instructor_queue_deliver_returns_409_not_500_and_preserves_review_and_essay(
    monkeypatch, sitting_state,
):
    essay_id = str(uuid4())
    review_id = str(uuid4())
    sitting_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [{
            "id": essay_id,
            "student_id": _STUDENT_ID,
            "status": "graded",
            "sitting_id": sitting_id,
            "instructor_note": None,
            "delivered_at": None,
        }],
        "instructor_reviews": [{
            "id": review_id,
            "essay_id": essay_id,
            "status": "claimed",
            "claimed_by": _ADMIN_ID,
            "claimed_at": "2026-12-15T10:00:00+00:00",
            "delivered_at": None,
            "instructor_note": None,
            "created_at": "2026-12-15T09:00:00+00:00",
            "updated_at": "2026-12-15T10:00:00+00:00",
        }],
        "writing_feedback": [{
            "essay_id": essay_id,
            "version": 1,
            "prompt_version": "v2.1-instructor-pending",
        }],
    })
    _seed_sitting(db, sitting_id, sitting_state)
    _patch_all_dbs(monkeypatch, db)
    observed: list[list[str]] = []
    monkeypatch.setattr(admin_instructor_queue, "require_admin", AsyncMock(return_value=_ADMIN_USER))
    monkeypatch.setattr(
        admin_instructor_queue,
        "observe_writing_batch",
        AsyncMock(side_effect=lambda ids: observed.append(list(ids))),
    )

    client = TestClient(app, raise_server_exceptions=False)
    resp = client.post(
        f"/admin/instructor/reviews/{review_id}/deliver",
        json={"instructor_note": "Nhận xét thi thử"},
        headers=_AUTH_HEADERS,
    )

    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["code"] == "mock_sealed"
    assert detail["error_code"] == "mock_sealed"
    # Pre-Step-1 guarantee: NEITHER instructor_reviews NOR writing_essays NOR writing_feedback mutated.
    assert db.tables["instructor_reviews"][0]["status"] == "claimed"
    assert db.tables["instructor_reviews"][0]["delivered_at"] is None
    assert db.tables["instructor_reviews"][0]["instructor_note"] is None
    assert db.tables["writing_essays"][0]["status"] == "graded"
    assert db.tables["writing_essays"][0]["delivered_at"] is None
    assert db.tables["writing_essays"][0]["instructor_note"] is None
    assert db.tables["writing_feedback"][0]["prompt_version"] == "v2.1-instructor-pending"
    assert observed == []

    # Clear DB error / unseal sitting -> delivery succeeds (200).
    db.table_errors.clear()
    db.tables["mock_exam_sittings"] = [{"id": sitting_id, "sealed": False}]
    ok_resp = client.post(
        f"/admin/instructor/reviews/{review_id}/deliver",
        json={"instructor_note": "Nhận xét thi thử"},
        headers=_AUTH_HEADERS,
    )
    assert ok_resp.status_code == 200
    assert db.tables["instructor_reviews"][0]["status"] == "delivered"
    assert db.tables["writing_essays"][0]["status"] == "delivered"
    assert db.tables["writing_essays"][0]["instructor_note"] == "Nhận xét thi thử"
    assert db.tables["writing_feedback"][0]["prompt_version"] == "v2.1-instructor"
    assert observed == [[essay_id]]


@pytest.mark.parametrize("sitting_state", ["sealed_true", "missing_sitting", "db_error"])
def test_instructor_router_deliver_returns_409_mock_sealed_and_succeeds_after_unseal(
    monkeypatch, sitting_state,
):
    essay_id = str(uuid4())
    review_id = str(uuid4())
    sitting_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [{
            "id": essay_id,
            "student_id": _STUDENT_ID,
            "status": "reviewed",
            "sitting_id": sitting_id,
            "instructor_note": None,
            "delivered_at": None,
        }],
        "instructor_reviews": [{
            "id": review_id,
            "essay_id": essay_id,
            "status": "edited",
            "claimed_by": _INSTRUCTOR_ID,
            "claimed_at": "2026-12-15T10:00:00+00:00",
            "delivered_at": None,
            "instructor_note": None,
            "created_at": "2026-12-15T09:00:00+00:00",
            "updated_at": "2026-12-15T10:00:00+00:00",
        }],
        "writing_feedback": [{
            "essay_id": essay_id,
            "version": 1,
            "prompt_version": "v2.1-instructor-pending",
        }],
    })
    _seed_sitting(db, sitting_id, sitting_state)
    _patch_all_dbs(monkeypatch, db)
    monkeypatch.setattr(instructor, "_me", AsyncMock(return_value=UUID(_INSTRUCTOR_ID)))
    monkeypatch.setattr(instructor, "assert_essay_owned", lambda _me, _eid: {"id": str(_eid)})
    monkeypatch.setattr(instructor, "observe_writing_batch", AsyncMock())

    client = TestClient(app, raise_server_exceptions=False)
    resp = client.post(
        f"/instructor/reviews/{review_id}/deliver",
        json={"essay_id": essay_id, "instructor_note": "Ghi chú GV"},
        headers=_AUTH_HEADERS,
    )

    assert resp.status_code == 409
    detail = resp.json()["detail"]
    assert detail["code"] == "mock_sealed"
    assert detail["error_code"] == "mock_sealed"
    assert db.tables["instructor_reviews"][0]["status"] == "edited"
    assert db.tables["instructor_reviews"][0]["delivered_at"] is None
    assert db.tables["writing_essays"][0]["status"] == "reviewed"
    assert db.tables["writing_essays"][0]["delivered_at"] is None

    # Unseal -> 200
    db.table_errors.clear()
    db.tables["mock_exam_sittings"] = [{"id": sitting_id, "sealed": False}]
    ok_resp = client.post(
        f"/instructor/reviews/{review_id}/deliver",
        json={"essay_id": essay_id, "instructor_note": "Ghi chú GV"},
        headers=_AUTH_HEADERS,
    )
    assert ok_resp.status_code == 200
    assert db.tables["instructor_reviews"][0]["status"] == "delivered"
    assert db.tables["writing_essays"][0]["status"] == "delivered"


def test_instructor_deliver_enforces_not_found_claimant_and_essay_match_before_seal_lookup(monkeypatch):
    essay_id = uuid4()
    other_essay_id = uuid4()
    review_id = uuid4()
    sitting_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [{
            "id": str(essay_id),
            "status": "reviewed",
            "sitting_id": sitting_id,
        }],
        "instructor_reviews": [{
            "id": str(review_id),
            "essay_id": str(essay_id),
            "status": "claimed",
            "claimed_by": _INSTRUCTOR_ID,
            "created_at": "2026-12-15T09:00:00+00:00",
            "updated_at": "2026-12-15T10:00:00+00:00",
        }],
        "mock_exam_sittings": [{"id": sitting_id, "sealed": True}],
    })
    _patch_all_dbs(monkeypatch, db)

    with pytest.raises(instructor_workflow.NotFoundError):
        instructor_workflow.deliver(uuid4(), UUID(_INSTRUCTOR_ID))

    with pytest.raises(PermissionError):
        instructor_workflow.deliver(review_id, UUID(_OTHER_INSTRUCTOR_ID))

    with pytest.raises(instructor_workflow.ConflictError, match="không khớp") as mismatch_exc:
        instructor_workflow.deliver(
            review_id,
            UUID(_INSTRUCTOR_ID),
            expected_essay_id=other_essay_id,
        )
    assert mismatch_exc.value.code is None
    assert not any(c["table"] == "mock_exam_sittings" for c in db.calls)


# ── (c) essay_service._promote_writing_essays & ai_instant guard ──────


def test_step0_promote_writing_essays_leaves_review_mode_null(monkeypatch):
    sitting_id = str(uuid4())
    exam_id = str(uuid4())
    prompt_id = str(uuid4())
    db = _FakeDB({
        "mock_exam_sittings": [{
            "id": sitting_id,
            "mock_exam_id": exam_id,
            "user_id": _USER_ID,
            "sealed": True,
            "essay_task1_id": None,
            "essay_task2_id": None,
            "writing_submission": {"task2": {"text": "Mock exam Task 2 essay body."}},
        }],
        "students": [{"id": _STUDENT_ID, "user_id": _USER_ID}],
        "writing_prompts": [{
            "id": prompt_id,
            "task_type": "task2",
            "prompt_text": "Some people think...",
            "title": "Mock T2",
            "prompt_image_url": None,
            "prompt_image_analysis": None,
            "prompt_image_analysis_reviewed": False,
        }],
        "writing_essays": [],
    })
    _patch_all_dbs(monkeypatch, db)
    monkeypatch.setattr(
        mock_exam_service,
        "get_published_exam_by_id",
        lambda _eid: {"id": exam_id, "writing_task1_prompt_id": None, "writing_task2_prompt_id": prompt_id},
    )

    mock_exam_service._promote_writing_essays(sitting_id)

    assert len(db.tables["writing_essays"]) == 1
    promoted = db.tables["writing_essays"][0]
    assert promoted["sitting_id"] == sitting_id
    assert promoted.get("review_mode") is None
    assert promoted["status"] == "pending"


@pytest.mark.parametrize("sitting_state", ["sealed_true", "missing_sitting", "db_error"])
@pytest.mark.parametrize("metering_on", [True, False])
def test_settle_writing_credit_after_grade_skips_rpc_when_mock_sitting_sealed(
    monkeypatch, caplog, sitting_state, metering_on,
):
    essay_id = str(uuid4())
    sitting_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [{
            "id": essay_id,
            "student_id": _STUDENT_ID,
            "status": "graded",
            "review_mode": "ai_instant",
            "sitting_id": sitting_id,
            "is_self_practice": True,
            "deleted_at": None,
        }],
    })
    _seed_sitting(db, sitting_id, sitting_state)
    _patch_all_dbs(monkeypatch, db)
    monkeypatch.setattr(credits, "_metering_on_or_unknown", lambda: metering_on)
    sync_delivered = MagicMock()
    monkeypatch.setattr(
        essay_service.writing_assignment_status_sync,
        "mark_assignment_delivered",
        sync_delivered,
    )

    with caplog.at_level(logging.INFO):
        essay_service._settle_writing_credit_after_grade(essay_id)

    assert not any(name == "fn_deliver_writing_essay_instant" for name, _ in db.rpc_calls)
    assert db.tables["writing_essays"][0]["status"] == "graded"
    assert sync_delivered.call_count == 0
    assert "mock_sealed" in caplog.text


def test_settle_writing_credit_after_grade_delivers_unsealed_or_regular_ai_instant(monkeypatch):
    e_unsealed = str(uuid4())
    e_regular = str(uuid4())
    sit_open = str(uuid4())
    db = _FakeDB({
        "writing_essays": [
            {
                "id": e_unsealed,
                "status": "graded",
                "review_mode": "ai_instant",
                "sitting_id": sit_open,
                "deleted_at": None,
            },
            {
                "id": e_regular,
                "status": "graded",
                "review_mode": "ai_instant",
                "sitting_id": None,
                "deleted_at": None,
            },
        ],
        "mock_exam_sittings": [{"id": sit_open, "sealed": False}],
    })
    _patch_all_dbs(monkeypatch, db)
    monkeypatch.setattr(credits, "_metering_on_or_unknown", lambda: True)

    essay_service._settle_writing_credit_after_grade(e_unsealed)
    essay_service._settle_writing_credit_after_grade(e_regular)

    by_id = {r["id"]: r for r in db.tables["writing_essays"]}
    assert by_id[e_unsealed]["status"] == "delivered"
    assert by_id[e_regular]["status"] == "delivered"


# ── (d) writing_student.py (list_my_essays, get_my_essay, export.docx) ─


def _student_fixture() -> dict:
    return {
        "id": _STUDENT_ID,
        "user_id": _USER_ID,
        "email": "learner@aver.test",
        "student_code": "STU001",
        "full_name": "Học Viên",
        "account_full_name": "Học Viên",
        "target_band": 7.0,
    }


def _patch_student_env(monkeypatch, db: _FakeDB) -> None:
    _patch_all_dbs(monkeypatch, db)
    monkeypatch.setattr(retention_policy, "content_window", lambda _uid: None)
    monkeypatch.setattr(retention_policy, "window_closed", lambda _w: False)
    monkeypatch.setattr(writing_student, "attach_signed_image_urls", lambda _rows: None)


def test_list_my_essays_redacts_sealed_and_missing_sittings_in_one_batch_query(monkeypatch):
    db = _FakeDB({
        "writing_essays": [
            {
                "id": "e-reg",
                "student_id": _STUDENT_ID,
                "task_type": "task2",
                "prompt_text": "Regular essay",
                "status": "delivered",
                "created_at": "2026-12-15T10:05:00+00:00",
                "delivered_at": "2026-12-15T11:05:00+00:00",
                "student_first_viewed_at": None,
                "sitting_id": None,
                "hide_subbands": False,
                "deleted_at": None,
            },
            {
                "id": "e-open",
                "student_id": _STUDENT_ID,
                "task_type": "task2",
                "prompt_text": "Released mock essay",
                "status": "delivered",
                "created_at": "2026-12-15T10:04:00+00:00",
                "delivered_at": "2026-12-15T11:04:00+00:00",
                "student_first_viewed_at": None,
                "sitting_id": "sit-open",
                "hide_subbands": False,
                "deleted_at": None,
            },
            {
                "id": "e-sealed-1",
                "student_id": _STUDENT_ID,
                "task_type": "task1_academic",
                "prompt_text": "Sealed mock T1",
                "status": "delivered",
                "created_at": "2026-12-15T10:03:00+00:00",
                "delivered_at": "2026-12-15T11:03:00+00:00",
                "student_first_viewed_at": None,
                "sitting_id": "sit-sealed",
                "deleted_at": None,
            },
            {
                "id": "e-sealed-2",
                "student_id": _STUDENT_ID,
                "task_type": "task2",
                "prompt_text": "Sealed mock T2",
                "status": "delivered",
                "created_at": "2026-12-15T10:02:00+00:00",
                "delivered_at": "2026-12-15T11:02:00+00:00",
                "student_first_viewed_at": None,
                "sitting_id": "sit-sealed",
                "deleted_at": None,
            },
            {
                "id": "e-missing-sit",
                "student_id": _STUDENT_ID,
                "task_type": "task2",
                "prompt_text": "Orphan sitting mock essay",
                "status": "delivered",
                "created_at": "2026-12-15T10:01:00+00:00",
                "delivered_at": "2026-12-15T11:01:00+00:00",
                "student_first_viewed_at": None,
                "sitting_id": "sit-missing",
                "deleted_at": None,
            },
        ],
        "mock_exam_sittings": [
            {"id": "sit-open", "sealed": False},
            {"id": "sit-sealed", "sealed": True},
        ],
        "writing_feedback": [
            {"essay_id": "e-reg", "overall_band_score": 7.5},
            {"essay_id": "e-open", "overall_band_score": 7.0},
            {"essay_id": "e-sealed-1", "overall_band_score": 8.0},
            {"essay_id": "e-sealed-2", "overall_band_score": 6.5},
            {"essay_id": "e-missing-sit", "overall_band_score": 6.0},
        ],
    })
    _patch_student_env(monkeypatch, db)

    out = asyncio.run(writing_student.list_my_essays(student=_student_fixture()))
    by_id = {e["id"]: e for e in out["essays"]}

    assert by_id["e-reg"]["overall_band_score"] == 7.5
    assert by_id["e-reg"]["has_new_feedback"] is True
    assert by_id["e-open"]["overall_band_score"] == 7.0
    assert by_id["e-open"]["has_new_feedback"] is True

    for redacted_id in ("e-sealed-1", "e-sealed-2", "e-missing-sit"):
        assert by_id[redacted_id]["overall_band_score"] is None
        assert by_id[redacted_id]["has_new_feedback"] is False
        assert by_id[redacted_id]["status"] == "delivered"

    assert {i: e["result_sealed"] for i, e in by_id.items()} == {
        "e-reg": False, "e-open": False, "e-sealed-1": True, "e-sealed-2": True, "e-missing-sit": True,
    }
    assert {i: e["mock_sitting_id"] for i, e in by_id.items()} == {
        "e-reg": None, "e-open": "sit-open", "e-sealed-1": None, "e-sealed-2": None, "e-missing-sit": None,
    }

    # Exactly ONE mock_exam_sittings query for the entire list.
    sitting_calls = [c for c in db.calls if c["table"] == "mock_exam_sittings"]
    assert len(sitting_calls) == 1
    assert sitting_calls[0]["filters"] == [("in", "id", ["sit-missing", "sit-open", "sit-sealed"])]

    # Sealed essays are excluded from the writing_feedback_current band batch query.
    fb_calls = [c for c in db.calls if c["table"] == "writing_feedback_current"]
    assert len(fb_calls) == 1
    assert fb_calls[0]["filters"] == [("in", "essay_id", ["e-reg", "e-open"])]


@pytest.mark.parametrize("failure_mode", ["table_error", "helper_boom"])
@pytest.mark.parametrize("legacy_missing_sp_col", [False, True])
def test_list_my_essays_fails_closed_on_db_error_while_preserving_regular_essays(
    monkeypatch, failure_mode, legacy_missing_sp_col,
):
    db = _FakeDB({
        "writing_essays": [
            {
                "id": "e-reg",
                "student_id": _STUDENT_ID,
                "task_type": "task2",
                "prompt_text": "Regular",
                "status": "delivered",
                "created_at": "2026-12-15T10:05:00+00:00",
                "delivered_at": "2026-12-15T11:05:00+00:00",
                "student_first_viewed_at": None,
                "sitting_id": None,
                "hide_subbands": False,
                "deleted_at": None,
            },
            {
                "id": "e-mock",
                "student_id": _STUDENT_ID,
                "task_type": "task2",
                "prompt_text": "Mock even with unsealed row in DB",
                "status": "delivered",
                "created_at": "2026-12-15T10:04:00+00:00",
                "delivered_at": "2026-12-15T11:04:00+00:00",
                "student_first_viewed_at": None,
                "sitting_id": "sit-open",
                "hide_subbands": False,
                "deleted_at": None,
            },
        ],
        "mock_exam_sittings": [{"id": "sit-open", "sealed": False}],
        "writing_feedback": [
            {"essay_id": "e-reg", "overall_band_score": 7.5},
            {"essay_id": "e-mock", "overall_band_score": 8.0},
        ],
    })
    db.missing_self_practice_committed = legacy_missing_sp_col
    _patch_student_env(monkeypatch, db)
    if failure_mode == "table_error":
        db.table_errors[("mock_exam_sittings", "select")] = RuntimeError("sittings db outage")
    else:
        def _boom(_ids):
            raise RuntimeError("sealed_sitting_ids helper outage")

        monkeypatch.setattr(mock_exam_service, "sealed_sitting_ids", _boom)

    out = asyncio.run(writing_student.list_my_essays(student=_student_fixture()))
    by_id = {e["id"]: e for e in out["essays"]}

    assert by_id["e-reg"]["overall_band_score"] == 7.5
    assert by_id["e-reg"]["has_new_feedback"] is True
    assert by_id["e-mock"]["overall_band_score"] is None
    assert by_id["e-mock"]["has_new_feedback"] is False
    assert (by_id["e-reg"]["result_sealed"], by_id["e-mock"]["result_sealed"]) == (False, True)
    assert (by_id["e-reg"]["mock_sitting_id"], by_id["e-mock"]["mock_sitting_id"]) == (None, None)


@pytest.mark.parametrize("sitting_id, expected", [("sit-open", "sit-open"), (None, None)])
def test_essay_left_unmarked_after_release_names_its_sitting_and_not_the_skip(monkeypatch, sitting_id, expected):
    essay_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [{
            "id": essay_id, "student_id": _STUDENT_ID, "task_type": "task2", "prompt_text": "Fake prompt",
            "essay_text": "Too short.", "status": "pending", "created_at": "2026-12-15T10:00:00+00:00",
            "delivered_at": None, "student_first_viewed_at": None, "hide_subbands": False,
            "sitting_id": sitting_id, "deleted_at": None,
            "grading_skipped_at": "2026-12-16T10:00:00+00:00", "grading_skipped_by": _ADMIN_ID,
            "grading_skipped_reason": "too short",
        }],
        "mock_exam_sittings": [{"id": "sit-open", "sealed": False, "needs_retest": True}],
    })
    _patch_student_env(monkeypatch, db)
    app.dependency_overrides[writing_student.get_current_student] = _student_fixture
    try:
        client = TestClient(app)
        listed = client.get("/api/writing/my-essays").json()["essays"][0]
        detail = client.get(f"/api/writing/my-essays/{essay_id}").json()["essay"]
    finally:
        app.dependency_overrides.pop(writing_student.get_current_student, None)
    for essay in (listed, detail):
        assert essay["mock_sitting_id"] == expected
        assert not {"sitting_id", "needs_retest", "grading_skipped_at", "grading_skipped_by", "grading_skipped_reason"} & set(essay)


@pytest.mark.parametrize("legacy_missing_sp_col", [False, True])
@pytest.mark.parametrize(
    ("sittings", "outage", "expected"),
    [
        ([{"id": "sit-1", "sealed": False}], False, True),
        ([{"id": "sit-1", "sealed": True}], False, False),
        ([], False, False),
        ([{"id": "sit-1", "sealed": False}], True, False),
    ],
    ids=["released", "sealed", "missing_sitting", "seal_read_failed"],
)
def test_list_my_essays_tells_a_skipped_essay_only_after_release(
    monkeypatch, sittings, outage, expected, legacy_missing_sp_col,
):
    """PROGRESS-WRITING-PENDING-STATUS-1: one boolean, never when, who or why."""
    essay = {
        "student_id": _STUDENT_ID, "task_type": "task2", "prompt_text": "Mock", "status": "pending",
        "created_at": "2026-12-15T10:05:00+00:00", "sitting_id": "sit-1", "deleted_at": None,
    }
    db = _FakeDB({
        "writing_essays": [
            {**essay, "id": "e-skip", "grading_skipped_at": "2026-12-16T09:30:00+00:00",
             "grading_skipped_by": _ADMIN_ID, "grading_skipped_reason": "too short"},
            {**essay, "id": "e-wait", "grading_skipped_at": None},
        ],
        "mock_exam_sittings": sittings,
    })
    db.missing_self_practice_committed = legacy_missing_sp_col
    if outage:
        db.table_errors[("mock_exam_sittings", "select")] = RuntimeError("sittings db outage")
    _patch_student_env(monkeypatch, db)

    out = asyncio.run(writing_student.list_my_essays(student=_student_fixture()))
    by_id = {e["id"]: e for e in out["essays"]}

    assert by_id["e-skip"]["grading_skipped"] is expected
    assert by_id["e-wait"]["grading_skipped"] is False
    sent = str(out)
    for secret in ("grading_skipped_", "2026-12-16", _ADMIN_ID, "too short"):
        assert secret not in sent
    # The fake returns whole rows: the read that answered must ask for the column.
    selects = [c["select"] for c in db.calls if c["table"] == "writing_essays" and "prompt_text" in c["select"]]
    assert "grading_skipped_at" in selects[-1]
    assert "grading_skipped_by" not in selects[-1]


@pytest.mark.parametrize("seal_mode", ["sealed_true", "missing_sitting", "db_error", "helper_boom"])
@pytest.mark.parametrize("legacy_missing_sp_col", [False, True])
def test_get_my_essay_returns_409_when_sealed_and_200_after_unseal(
    monkeypatch, seal_mode, legacy_missing_sp_col,
):
    essay_id = str(uuid4())
    sitting_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [{
            "id": essay_id,
            "student_id": _STUDENT_ID,
            "task_type": "task2",
            "prompt_text": "Mock prompt",
            "prompt_image_url": None,
            "essay_text": "Mock essay text",
            "status": "delivered",
            "created_at": "2026-12-15T10:00:00+00:00",
            "delivered_at": "2026-12-15T11:00:00+00:00",
            "hide_subbands": False,
            "is_flagged": False,
            "flag_reasons": [],
            "flagged_at": None,
            "error_message": None,
            "instructor_note": "Secret note",
            "student_first_viewed_at": None,
            "sitting_id": sitting_id,
            "deleted_at": None,
        }],
        "writing_feedback": [{
            "essay_id": essay_id,
            "feedback_json": {"overallBandScore": 8.0},
            "overall_band_score": 8.0,
            "band_main_criterion": 8.0,
            "band_coherence_cohesion": 8.0,
            "band_lexical_resource": 8.0,
            "band_grammatical_range": 8.0,
            "created_at": "2026-12-15T11:00:00+00:00",
            "version": 1,
            "source": "ai_pro",
            "parent_version": None,
            "provenance": None,
        }],
    })
    db.missing_self_practice_committed = legacy_missing_sp_col
    _patch_student_env(monkeypatch, db)
    if seal_mode == "helper_boom":
        _seed_sitting(db, sitting_id, "unsealed")

        def _boom(_ids):
            raise RuntimeError("helper boom")

        monkeypatch.setattr(mock_exam_service, "sealed_sitting_ids", _boom)
    else:
        _seed_sitting(db, sitting_id, seal_mode)

    app.dependency_overrides[writing_student.get_current_student] = _student_fixture
    try:
        client = TestClient(app)
        resp = client.get(f"/api/writing/my-essays/{essay_id}")
        assert resp.status_code == 409
        assert resp.json()["detail"] == "Kết quả thi thử chưa công bố."
        assert db.tables["writing_essays"][0]["student_first_viewed_at"] is None
        assert not any(c["table"] == "writing_feedback_current" for c in db.calls)
        assert not any(c["table"] == "writing_essays" and c["op"] == "update" for c in db.calls)

        # Unseal -> 200 with full feedback + instructor_note and first-view stamp.
        db.table_errors.clear()
        monkeypatch.setattr(mock_exam_service, "sealed_sitting_ids", mock_exam_service._DEFAULT_SEALED_SITTING_IDS)
        db.tables["mock_exam_sittings"] = [{"id": sitting_id, "sealed": False}]
        ok_resp = client.get(f"/api/writing/my-essays/{essay_id}")
        assert ok_resp.status_code == 200
        payload = ok_resp.json()
        assert payload["feedback"]["overall_band_score"] == 8.0
        assert payload["instructor_note"] == "Secret note"
        assert "sitting_id" not in payload["essay"]
        assert db.tables["writing_essays"][0]["student_first_viewed_at"] is not None
    finally:
        app.dependency_overrides.pop(writing_student.get_current_student, None)


@pytest.mark.parametrize("seal_mode", ["sealed_true", "missing_sitting", "db_error", "helper_boom"])
@pytest.mark.parametrize("legacy_missing_sp_col", [False, True])
def test_export_my_essay_docx_returns_409_when_sealed_and_200_after_unseal(
    monkeypatch, seal_mode, legacy_missing_sp_col,
):
    essay_id = str(uuid4())
    sitting_id = str(uuid4())
    db = _FakeDB({
        "writing_essays": [{
            "id": essay_id,
            "student_id": _STUDENT_ID,
            "status": "delivered",
            "hide_subbands": False,
            "student_first_viewed_at": None,
            "sitting_id": sitting_id,
            "deleted_at": None,
        }],
    })
    db.missing_self_practice_committed = legacy_missing_sp_col
    _patch_student_env(monkeypatch, db)
    if seal_mode == "helper_boom":
        _seed_sitting(db, sitting_id, "unsealed")

        def _boom(_ids):
            raise RuntimeError("helper boom")

        monkeypatch.setattr(mock_exam_service, "sealed_sitting_ids", _boom)
    else:
        _seed_sitting(db, sitting_id, seal_mode)

    render_ctx = MagicMock(return_value={
        "feedback": {},
        "essay_text": "E",
        "prompt_text": "Q",
        "task_type": "task2",
        "student_name": "Học Viên",
        "student_code": "STU001",
    })
    render_docx = MagicMock(return_value=(b"PK-fake-docx", "STU001_20261215_T2.docx"))
    monkeypatch.setattr(writing_student.essay_service, "get_essay_render_context", render_ctx)
    monkeypatch.setattr("services.writing_word_exporter.render_essay_to_docx", render_docx)

    app.dependency_overrides[writing_student.get_current_student] = _student_fixture
    try:
        client = TestClient(app)
        resp = client.get(f"/api/writing/my-essays/{essay_id}/export.docx")
        assert resp.status_code == 409
        assert resp.json()["detail"] == "Kết quả thi thử chưa công bố."
        assert render_ctx.call_count == 0
        assert render_docx.call_count == 0
        assert db.tables["writing_essays"][0]["student_first_viewed_at"] is None

        # Non-owner still receives 404 (ownership boundary precedes seal disclosure).
        app.dependency_overrides[writing_student.get_current_student] = lambda: {
            **_student_fixture(),
            "id": _OTHER_STUDENT_ID,
        }
        not_mine = client.get(f"/api/writing/my-essays/{essay_id}/export.docx")
        assert not_mine.status_code == 404
        not_mine_detail = client.get(f"/api/writing/my-essays/{essay_id}")
        assert not_mine_detail.status_code == 404

        # Unseal -> 200 docx stream for owner.
        app.dependency_overrides[writing_student.get_current_student] = _student_fixture
        db.table_errors.clear()
        monkeypatch.setattr(mock_exam_service, "sealed_sitting_ids", mock_exam_service._DEFAULT_SEALED_SITTING_IDS)
        db.tables["mock_exam_sittings"] = [{"id": sitting_id, "sealed": False}]
        ok_resp = client.get(f"/api/writing/my-essays/{essay_id}/export.docx")
        assert ok_resp.status_code == 200
        assert ok_resp.content == b"PK-fake-docx"
        assert render_ctx.call_count == 1
        assert render_docx.call_count == 1
        assert db.tables["writing_essays"][0]["student_first_viewed_at"] is not None
    finally:
        app.dependency_overrides.pop(writing_student.get_current_student, None)
