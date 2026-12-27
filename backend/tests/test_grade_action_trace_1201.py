"""Tests for Mục 1201 (D-1563) — GRADE-ACTION-TRACE-1.

Covers:
  - ``save_final_bands``: writes ``mock_final_bands`` using DB-returned ``after``
    (never client input), skips identical numeric saves (7 == 7.0), still writes
    when ``before`` is None or ``needs_retest`` update raises, attaches
    ``audit_logged: false`` only on failure (without mutating DB row)
  - ``bulk_save_final_bands``: counts ``audit_failed_count``, keeps saved items
    in ``saved``, stops writing trace after a timeout error
  - ``_deliver_essay`` / ``bulk_mark_delivered`` / ``_revoke_essay``: exact
    ``governance_audit`` payloads, no trace on refused (404/409/sealed) paths,
    no learner PII/essay text, ``audit_logged: false`` / ``audit_failed_count``
    when trace insert fails
  - ``return_work`` snapshots ``previous_score`` & ``previous_submitted_at``
    from the pre-return row and declares both in ``account_data_inventory.JSON_PATHS``
"""
from __future__ import annotations

import asyncio
import copy
import json
from types import SimpleNamespace
from uuid import UUID

import pytest

from routers import admin_class_assignments as aca
from routers import admin_writing as aw
from services import account_data_inventory as inv
from services import mock_review_workflow as mrw
from services import staff_action_trace as sat

ADMIN_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
REVIEW_ID = UUID("11111111-1111-4111-8111-111111111111")
SITTING_ID = "22222222-2222-4222-8222-222222222222"


class _Q:
    def __init__(self, db: _DB, table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: list = []

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = copy.deepcopy(payload)
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = copy.deepcopy(payload)
        return self

    def eq(self, col, val):
        self._filters.append(lambda r, c=col, v=val: str(r.get(c)) == str(v))
        return self

    def is_(self, col, val):
        if val == "null":
            self._filters.append(lambda r, c=col: r.get(c) is None)
        return self

    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self._filters.append(lambda r, c=col, a=allowed: str(r.get(c)) in a)
        return self

    def limit(self, _n):
        return self

    def execute(self):
        if self._table == "governance_audit" and self._op == "insert":
            if self._db.audit_exc is not None:
                self._db.audit_attempts += 1
                raise self._db.audit_exc
        if self._table == "mock_exam_sittings" and self._op == "update" and self._db.fail_retest:
            raise RuntimeError("retest flag update failed")
        rows = self._db.tables.setdefault(self._table, [])
        matched = [r for r in rows if all(f(r) for f in self._filters)]
        if self._op == "select":
            return SimpleNamespace(data=copy.deepcopy(matched))
        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            rows.extend(copy.deepcopy(items))
            return SimpleNamespace(data=copy.deepcopy(items))
        if self._op == "update":
            updated = []
            for r in matched:
                r.update(copy.deepcopy(self._payload))
                if self._table == "mock_exam_reviews" and self._db.server_final_bands is not None:
                    r["final_bands"] = copy.deepcopy(self._db.server_final_bands)
                updated.append(copy.deepcopy(r))
            return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class _DB:
    def __init__(self, tables: dict[str, list[dict]], *, audit_exc=None, fail_retest=False, server_final_bands=None):
        self.tables = copy.deepcopy(tables)
        self.audit_exc = audit_exc
        self.audit_attempts = 0
        self.fail_retest = fail_retest
        self.server_final_bands = server_final_bands
        self.rpc_outcomes: dict[str, dict] = {}

    def table(self, name: str) -> _Q:
        return _Q(self, name)

    def rpc(self, name: str, params: dict):
        if name == "fn_deliver_writing_essay":
            eid = str(params["p_essay_id"])
            res = self.rpc_outcomes.get(eid, {"ok": True, "status": "delivered"})
            return SimpleNamespace(execute=lambda: SimpleNamespace(data=res))
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=None))


def _review_tables(*, before=None):
    return {
        "mock_exam_reviews": [{
            "id": str(REVIEW_ID),
            "sitting_id": SITTING_ID,
            "status": "claimed",
            "claimed_by": ADMIN_ID,
            "final_bands": before,
        }],
        "mock_exam_sittings": [{"id": SITTING_ID, "needs_retest": False}],
        "governance_audit": [],
    }


def _patch_mrw(monkeypatch, db: _DB):
    monkeypatch.setattr(mrw, "supabase_admin", db)
    monkeypatch.setattr(mrw, "_required_skills", lambda _sid: ("listening", "reading", "writing", "speaking"))
    monkeypatch.setattr(mrw, "_unconvertible_skills", lambda _sid: set())
    monkeypatch.setattr(mrw, "_live_assessed_extra_skills", lambda *_a, **_k: ())


def test_save_final_bands_trace_uses_server_after_skips_same_numbers_and_handles_retest_failure(monkeypatch):
    # First save (before=None) + DB returns different overall than client sent
    server_fb = {"listening": 7.0, "reading": 7.0, "writing": 6.5, "speaking": 6.5, "overall": 6.5}
    db = _DB(_review_tables(before=None), server_final_bands=server_fb)
    _patch_mrw(monkeypatch, db)
    out = mrw.save_final_bands(
        REVIEW_ID, UUID(ADMIN_ID),
        {"listening": 7, "reading": 7, "writing": 6.5, "speaking": 6.5, "overall": 9.0},
        examiner_comment_vi="SECRET LEARNER NAME ZZZ",
    )
    assert "audit_logged" not in out
    assert len(db.tables["governance_audit"]) == 1
    row = db.tables["governance_audit"][0]
    assert row["action"] == "mock_final_bands"
    assert row["admin_id"] == ADMIN_ID
    detail = json.loads(row["detail"])
    assert detail["before"] is None
    assert detail["after"] == server_fb  # DB-returned row, NOT client overall=9.0!
    assert "SECRET LEARNER NAME ZZZ" not in row["detail"]

    # Saving numerically identical bands (7 == 7.0) -> NO new trace row
    db.tables["mock_exam_reviews"][0]["final_bands"]["overall"] = 7.0
    db.server_final_bands = None
    mrw.save_final_bands(
        REVIEW_ID, UUID(ADMIN_ID),
        {"listening": 7, "reading": 7, "writing": 6.5, "speaking": 6.5},
        examiner_comment_vi="Only comment changed",
    )
    assert len(db.tables["governance_audit"]) == 1

    # needs_retest update fails AFTER band write -> trace STILL written!
    db2 = _DB(_review_tables(before={"listening": 6.0, "reading": 6.0, "writing": 6.0, "speaking": 6.0, "overall": 6.0}), fail_retest=True)
    _patch_mrw(monkeypatch, db2)
    with pytest.raises(RuntimeError, match="retest flag"):
        mrw.save_final_bands(
            REVIEW_ID, UUID(ADMIN_ID),
            {"listening": 7.0, "reading": 7.0, "writing": 7.0, "speaking": 7.0},
            retest_flags={"writing": True},
        )
    assert len(db2.tables["governance_audit"]) == 1


def test_bulk_save_final_bands_counts_audit_failures_and_stops_after_timeout(monkeypatch):
    r1, r2 = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
    s1, s2 = "s1", "s2"
    db = _DB(
        {
            "mock_exam_reviews": [
                {"id": r1, "sitting_id": s1, "status": "claimed", "claimed_by": ADMIN_ID,
                 "final_bands": None, "ai_draft": {"listening": 7, "reading": 7, "writing": 7, "speaking": 7}},
                {"id": r2, "sitting_id": s2, "status": "claimed", "claimed_by": ADMIN_ID,
                 "final_bands": None, "ai_draft": {"listening": 6, "reading": 6, "writing": 6, "speaking": 6}},
            ],
            "governance_audit": [],
        },
        audit_exc=TimeoutError("57014 statement timeout"),
    )
    _patch_mrw(monkeypatch, db)
    out = mrw.bulk_save_final_bands([s1, s2], ADMIN_ID)
    assert out["saved"] == [s1, s2]
    assert out["audit_failed_count"] == 2
    assert db.audit_attempts == 1  # stopped after first timeout!


def test_writing_deliver_bulk_and_revoke_trace_and_fail_soft(monkeypatch, caplog):
    e1 = "10000000-0000-4000-8000-000000000001"
    e2 = "10000000-0000-4000-8000-000000000002"
    e3 = "10000000-0000-4000-8000-000000000003"
    e4_sealed = "10000000-0000-4000-8000-000000000004"
    db = _DB({
        "writing_essays": [
            {"id": e1, "status": "reviewed", "sitting_id": None, "deleted_at": None},
            {"id": e2, "status": "reviewed", "sitting_id": None, "deleted_at": None},
            {"id": e3, "status": "delivered", "sitting_id": None, "deleted_at": None,
             "delivered_at": "2026-12-20T10:00:00Z", "delivery_method": "web_view"},
            {"id": e4_sealed, "status": "reviewed", "sitting_id": SITTING_ID, "deleted_at": None},
        ],
        "governance_audit": [],
    })
    db.rpc_outcomes[e3] = {"ok": False, "status": "delivered", "reason": "not_reviewed"}
    db.rpc_outcomes[e4_sealed] = {"ok": False, "status": "reviewed", "reason": "mock_sealed"}
    monkeypatch.setattr(aw, "supabase_admin", db)
    monkeypatch.setattr(aw.writing_assignment_status_sync, "mark_assignment_delivered", lambda _eid: None)
    monkeypatch.setattr(aw.writing_score_pairs, "record_delivery", lambda *_a, **_k: None)
    monkeypatch.setattr(aw, "note_writing_mutation", lambda _eid: None)
    monkeypatch.setattr(aw.instructor_workflow, "sync_revoke_review", lambda _eid: None)

    async def _fake_admin(_auth):
        return {"id": ADMIN_ID}

    async def _noop_obs(_ids):
        return None

    monkeypatch.setattr(aw, "require_admin", _fake_admin)
    monkeypatch.setattr(aw, "observe_writing_batch", _noop_obs)

    # Refused mock_sealed deliver -> 409 and ZERO trace rows
    with pytest.raises(aw.HTTPException) as exc_info:
        asyncio.run(aw.mark_delivered(
            UUID(e4_sealed),
            aw.MarkDeliveredRequest(method="web_view"),
            authorization="Bearer admin",
        ))
    assert exc_info.value.status_code == 409
    assert db.tables["governance_audit"] == []

    # Bulk deliver 3 essays (1 ineligible) -> exactly 2 writing_deliver rows
    res = asyncio.run(aw.bulk_mark_delivered(
        aw.BulkMarkDeliveredRequest(essay_ids=[e1, e2, e3], method="web_view"),
        authorization="Bearer admin",
    ))
    assert res["delivered"] == [e1, e2]
    assert res["skipped_count"] == 1
    assert "audit_failed_count" not in res
    assert [r["action"] for r in db.tables["governance_audit"]] == ["writing_deliver", "writing_deliver"]

    # Revoke e3 -> captures delivered_at & method before clearing
    rev = aw._revoke_essay(e3, actor_id=ADMIN_ID)
    assert rev["ok"] is True and "audit_logged" not in rev
    rev_row = db.tables["governance_audit"][-1]
    assert rev_row["action"] == "writing_revoke_delivery"
    assert json.loads(rev_row["detail"]) == {
        "delivered_at": "2026-12-20T10:00:00Z",
        "essay_id": e3,
        "method": "web_view",
    }

    # Refused revoke on reviewed essay -> ZERO extra trace rows
    rev_refused = aw._revoke_essay(e4_sealed, actor_id=ADMIN_ID)
    assert rev_refused["ok"] is False and rev_refused["reason"] == "not_delivered"
    assert len(db.tables["governance_audit"]) == 3

    # Audit table refuses writes -> primary deliver STILL ok with audit_logged: False and error logged
    db.audit_exc = RuntimeError("governance_audit locked")
    with caplog.at_level("ERROR"):
        out_fail = aw._deliver_essay(e1, "web_view", hide_subbands=True, actor_id=ADMIN_ID)
    assert out_fail["ok"] is True and out_fail["audit_logged"] is False
    assert any("governance_audit" in rec.getMessage() or rec.exc_info for rec in caplog.records)

    # Bulk mark delivered with audit write failure -> delivered still counted, audit_failed_count set
    bulk_fail = asyncio.run(aw.bulk_mark_delivered(
        aw.BulkMarkDeliveredRequest(essay_ids=[e1, e2], method="web_view"),
        authorization="Bearer admin",
    ))
    assert bulk_fail["delivered"] == [e1, e2]
    assert bulk_fail["audit_failed_count"] == 2
    assert bulk_fail["skipped_count"] == 0


def test_revoke_keeps_the_old_delivery_time_when_the_review_sync_fails(monkeypatch):
    essay_id = "10000000-0000-4000-8000-000000000003"
    db = _DB({
        "writing_essays": [{
            "id": essay_id, "status": "delivered", "sitting_id": None, "deleted_at": None,
            "delivered_at": "2026-12-20T10:00:00Z", "delivery_method": "web_view",
        }],
        "governance_audit": [],
    })
    monkeypatch.setattr(aw, "supabase_admin", db)
    monkeypatch.setattr(aw, "note_writing_mutation", lambda _eid: None)

    def _sync_fails(_eid):
        raise RuntimeError("review sync failed")

    monkeypatch.setattr(aw.instructor_workflow, "sync_revoke_review", _sync_fails)
    with pytest.raises(RuntimeError, match="review sync"):
        aw._revoke_essay(essay_id, actor_id=ADMIN_ID)

    assert db.tables["writing_essays"][0]["delivered_at"] is None
    (row,) = db.tables["governance_audit"]
    assert json.loads(row["detail"])["delivered_at"] == "2026-12-20T10:00:00Z"


def test_return_work_snapshots_previous_score_and_submitted_at(monkeypatch):
    cohort_id = "cohort-1"
    assignment_id = "asg-1"
    student_id = "stu-1"
    item_id = "item-1"
    pre_submitted_at = "2026-12-18T08:22:06Z"
    db = _DB({
        "class_assignments": [{
            "id": assignment_id,
            "cohort_id": cohort_id,
            "title": "Essay 1",
            "skill": "writing",
            "content_id": "content-1",
            "status": "published",
            "due_at": None,
            "publish_at": None,
        }],
        "class_assignment_items": [{
            "id": item_id,
            "assignment_id": assignment_id,
            "student_id": student_id,
            "artifact_kind": "course_writing",
            "artifact_id": None,
            "submitted_at": pre_submitted_at,
            "score": 8.5,
        }],
        "students": [{"id": student_id, "full_name": "SECRET LEARNER NAME"}],
    })
    captured_log: list[dict] = []

    async def _fake_admin(_auth):
        return {"id": ADMIN_ID, "email": "admin@example.com"}

    monkeypatch.setattr(aca, "require_admin", _fake_admin)
    monkeypatch.setattr(aca, "_require_cohort", lambda _cid: None)
    monkeypatch.setattr(aca, "supabase_admin", db)
    monkeypatch.setattr(aca, "is_accepting_submissions", lambda _asg: True)
    monkeypatch.setattr(
        aca,
        "return_item_to_student",
        lambda *_a, **_k: {
            "artifact_kind": "course_writing",
            "artifact_id": "art-1",
            "score_cleared": True,
            "draft_restored": True,
            "changed_at": "2026-12-27T05:00:00Z",
            "score": None,
            "submitted_at": None,
        },
    )

    def _capture_log(_db, **kwargs):
        captured_log.append(kwargs)
        return True

    monkeypatch.setattr(aca, "log_class_action", _capture_log)

    res = asyncio.run(aca.return_student_work(
        cohort_id=cohort_id,
        assignment_id=assignment_id,
        student_id=student_id,
        authorization="Bearer admin",
    ))
    assert res["returned"] is True and res["audit_logged"] is True
    assert len(captured_log) == 1
    details = captured_log[0]["details"]
    assert details["previous_score"] == 8.5
    assert details["previous_submitted_at"] == pre_submitted_at


def test_account_data_inventory_declares_return_work_previous_fields():
    paths = {(p.table, p.column, p.path): p.action for p in inv.JSON_PATHS}
    assert paths[("class_action_log", "details", "previous_score")] == "keep"
    assert paths[("class_action_log", "details", "previous_submitted_at")] == "keep"


def test_staff_action_trace_never_raises_on_db_error():
    db = _DB({}, audit_exc=RuntimeError("boom"))
    assert sat.record("test_action", ADMIN_ID, {"essay_id": "e1"}, db=db) is False
