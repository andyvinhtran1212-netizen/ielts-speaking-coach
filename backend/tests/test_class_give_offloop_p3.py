"""Mục 827 PR 3 (CLASS-GIVE-OFFLOOP-1): update_assignment, update_assignment_due,
return_student_work (vá lỗ chen nộp lại khi tính clear_score), delete_assignment off event loop."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from offloop_harness import FakeDB, run_route
from routers import admin_class_assignments as mod
from services.class_assignment_service import DueChangeRefused, return_item_to_student

CID = "c1"
AID = "a1"
SID = "s1"
IT_ID = "it1"
ADMIN = {"id": "admin-1", "email": "a@example.test", "user_metadata": {}}


def _base_tables():
    return {
        "cohorts": [{"id": CID, "course_id": "crs1", "status": "active", "name": "Lớp 1"}],
        "class_assignments": [{
            "id": AID, "cohort_id": CID, "title": "Bài 1", "skill": "course",
            "content_id": "b1", "status": "published", "due_at": None, "publish_at": None,
        }],
        "class_assignment_items": [{
            "id": IT_ID, "assignment_id": AID, "student_id": SID,
            "state": "graded", "submitted_at": "2026-12-20T01:00:00+00:00",
            "artifact_kind": "course_writing", "artifact_id": "sub-old",
            "score": 90, "opened_at": "2026-12-20T00:00:00+00:00",
        }],
        "course_writing_submissions": [{
            "id": "sub-old", "class_assignment_item_id": IT_ID,
            "total": 10, "clean": 10, "items": [],
        }],
        "students": [{"id": SID, "cohort_id": CID, "full_name": "Học viên A"}],
        "student_cohort_memberships": [
            {"id": "m1", "student_id": SID, "cohort_id": CID, "is_active": True},
        ],
    }


class _RaceDB:
    def __init__(self, tables, *, on_read_sub=None, on_before_item_update=None):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.on_read_sub = on_read_sub
        self.on_before_item_update = on_before_item_update
        self.draft_writes = 0

    def table(self, name):
        db = self

        class _Q:
            def __init__(self):
                self.op = "select"
                self.payload = None
                self.filters = []

            def select(self, *_a, **_k):
                return self

            def insert(self, payload, **_k):
                self.op, self.payload = "insert", payload
                return self

            def upsert(self, payload, **_k):
                self.op, self.payload = "upsert", payload
                return self

            def update(self, payload, **_k):
                self.op, self.payload = "update", payload
                return self

            def eq(self, col, val):
                self.filters.append((col, val))
                return self

            def is_(self, col, val):
                self.filters.append((col, None if val == "null" else val))
                return self

            def order(self, *_a, **_k):
                return self

            def range(self, *_a, **_k):
                return self

            def limit(self, *_a):
                return self

            def execute(self):
                if self.op == "select" and name == "course_writing_submissions" and db.on_read_sub:
                    cb = db.on_read_sub
                    db.on_read_sub = None
                    cb(db)
                if self.op in ("insert", "upsert") and "draft" in name:
                    db.draft_writes += 1
                    return SimpleNamespace(data=[self.payload])
                if self.op == "update" and name == "class_assignment_items" and db.on_before_item_update:
                    cb = db.on_before_item_update
                    db.on_before_item_update = None
                    cb(db)
                rows = db.tables.get(name, [])
                matched = [r for r in rows if all(r.get(c) == v for c, v in self.filters)]
                if self.op == "update":
                    for r in matched:
                        r.update(self.payload)
                    return SimpleNamespace(data=[dict(r) for r in matched])
                return SimpleNamespace(data=[dict(r) for r in matched])

        return _Q()


def test_pr3_routes_run_off_event_loop(monkeypatch):
    # 1. update_assignment
    db = FakeDB(_base_tables())
    out, calls = run_route(
        monkeypatch, mod, db,
        lambda: mod.update_assignment(CID, AID, mod.AssignmentPatch(status="archived"), authorization="x"),
        auth="require_admin",
    )
    assert out["status"] == "archived"
    assert ("update", "class_assignments") in calls

    # 2. update_assignment_due
    seen_due = {}
    db2 = FakeDB(_base_tables())
    monkeypatch.setattr(mod, "change_assignment_due_at", lambda _db, **kw: (
        seen_due.update(kw),
        {"assignment_title": "Bài 1", "previous_due_at": None, "due_at": kw["new_due_at"],
         "flips": {}, "submitted_count": 0, "changed_at": "2026-12-24T00:00:00+00:00"},
    )[1])
    monkeypatch.setattr(mod, "log_class_action", lambda *_a, **_k: True)
    body = mod.DuePatch(
        due_date="2026-12-30", due_time="19:00",
        expected_due_at="2026-12-28T12:00:00+00:00",
        confirm_rewrites=True, confirmed_flips={"late_to_on_time": 2},
    )
    out2, _ = run_route(
        monkeypatch, mod, db2,
        lambda: mod.update_assignment_due(CID, AID, body, authorization="x"),
        auth="require_admin",
    )
    assert out2["audit_logged"] is True
    assert seen_due["expected_due_at"] == "2026-12-28T12:00:00+00:00"
    assert seen_due["confirm_rewrites"] is True
    assert seen_due["confirmed_flips"] == {"late_to_on_time": 2}

    # 3. return_student_work
    db3 = FakeDB(_base_tables())
    monkeypatch.setattr(mod, "bank_has_mcq", lambda _bid: False)
    monkeypatch.setattr(
        "services.quiz_service._common.course_required_sections",
        lambda *_a, **_k: ["writing"],
    )
    seen_ret = {}
    monkeypatch.setattr(mod, "return_item_to_student", lambda _db, **kw: (
        seen_ret.update(kw),
        {"item_id": IT_ID, "artifact_kind": "course_writing", "artifact_id": "sub-old",
         "score_cleared": kw["clear_score"], "draft_restored": 1, "changed_at": "2026-12-24T00:00:00+00:00"},
    )[1])
    out3, calls3 = run_route(
        monkeypatch, mod, db3,
        lambda: mod.return_student_work(CID, AID, SID, authorization="x"),
        auth="require_admin",
    )
    assert out3["returned"] is True
    assert seen_ret["expected_artifact_id"] == "sub-old"
    assert seen_ret["expected_artifact_kind"] == "course_writing"
    assert seen_ret["expected_submitted_at"] == "2026-12-20T01:00:00+00:00"
    assert ("select", "class_assignment_items") in calls3

    # 4. delete_assignment
    db4 = FakeDB(_base_tables(), rpcs={"fn_delete_class_assignment_if_unsubmitted": [{"ok": True}]})
    _, calls4 = run_route(
        monkeypatch, mod, db4,
        lambda: mod.delete_assignment(CID, AID, authorization="x"),
        auth="require_admin",
    )
    assert ("select", "fn_delete_class_assignment_if_unsubmitted") in calls4


def test_condition_3_return_refuses_when_student_resubmits_during_score_check(monkeypatch):
    """Học viên nộp lại bài mới trong lúc return_student_work đang đọc course_writing_submissions
    -> không được xoá điểm mới hay gỡ lượt nộp mới."""
    def student_resubmits(d):
        d.tables["class_assignment_items"][0].update({
            "artifact_id": "sub-new",
            "submitted_at": "2026-12-24T05:00:00+00:00",
            "score": 95,
        })
        d.tables["course_writing_submissions"].append({
            "id": "sub-new", "class_assignment_item_id": IT_ID,
            "total": 10, "clean": 2, "items": [],
        })

    db = _RaceDB(_base_tables(), on_read_sub=student_resubmits)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "bank_has_mcq", lambda _bid: False)
    monkeypatch.setattr(
        "services.quiz_service._common.course_required_sections",
        lambda *_a, **_k: ["writing"],
    )

    with pytest.raises(HTTPException) as exc:
        asyncio.run(mod.return_student_work(CID, AID, SID, authorization="x"))
    assert exc.value.status_code == 409
    item = db.tables["class_assignment_items"][0]
    assert item["artifact_id"] == "sub-new"
    assert item["score"] == 95
    assert item["submitted_at"] == "2026-12-24T05:00:00+00:00"
    assert db.draft_writes == 0


def test_condition_3_return_cas_update_rejects_artifact_swap_before_write():
    """Đổi artifact_id ngay trước câu UPDATE cuối cùng -> CAS trả 0 dòng, điểm mới còn nguyên."""
    def swap_artifact(d):
        d.tables["class_assignment_items"][0]["artifact_id"] = "sub-new"
        d.tables["class_assignment_items"][0]["score"] = 99

    db = _RaceDB(_base_tables(), on_before_item_update=swap_artifact)
    with pytest.raises(Exception) as exc:
        return_item_to_student(
            db, item_id=IT_ID, clear_score=True,
            expected_artifact_kind="course_writing",
            expected_artifact_id="sub-old",
            expected_submitted_at="2026-12-20T01:00:00+00:00",
        )
    assert exc.value.__class__.__name__ == "ReturnNotPossible"
    assert db.tables["class_assignment_items"][0]["artifact_id"] == "sub-new"
    assert db.tables["class_assignment_items"][0]["score"] == 99


def test_condition_3_return_refuses_first_submission_arriving_midway(monkeypatch):
    """Lần đọc đầu chưa nộp, học viên nộp chen vào -> không được trả lại bài vừa nộp."""
    tables = _base_tables()
    tables["class_assignment_items"][0].update(
        submitted_at=None, artifact_kind=None, artifact_id=None, state="opened", score=None)
    db = _RaceDB(tables)
    real_return = mod.return_item_to_student

    def submit_then_return(d, **kw):
        d.tables["class_assignment_items"][0].update(
            submitted_at="2026-12-24T05:00:00+00:00", artifact_kind="course_writing",
            artifact_id="sub-old", state="graded", score=95)
        return real_return(d, **kw)

    monkeypatch.setattr(mod, "return_item_to_student", submit_then_return)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "log_class_action", lambda *_a, **_k: True)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(mod.return_student_work(CID, AID, SID, authorization="x"))
    assert exc.value.status_code == 409


def test_condition_3_delete_and_due_preserve_409_and_404(monkeypatch):
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value=ADMIN))
    # Delete: RPC returns False when student submitted concurrently -> 409
    db_del = FakeDB(_base_tables())
    db_del.rpc = lambda _n, _p: SimpleNamespace(execute=lambda: SimpleNamespace(data=False))
    monkeypatch.setattr(mod, "supabase_admin", db_del)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(mod.delete_assignment(CID, AID, authorization="x"))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Đã có học viên nộp bài này — không xoá được. Hãy lưu trữ bài giao thay vì xoá."

    # Delete: RPC returns None -> 404
    db_miss = FakeDB(_base_tables())
    db_miss.rpc = lambda _n, _p: SimpleNamespace(execute=lambda: SimpleNamespace(data=None))
    monkeypatch.setattr(mod, "supabase_admin", db_miss)
    with pytest.raises(HTTPException) as exc2:
        asyncio.run(mod.delete_assignment(CID, AID, authorization="x"))
    assert exc2.value.status_code == 404

    # Due: DueChangeRefused preserves 409 payload verbatim
    db_due = FakeDB(_base_tables())
    monkeypatch.setattr(mod, "supabase_admin", db_due)
    monkeypatch.setattr(mod, "change_assignment_due_at", lambda *_a, **_k: (_ for _ in ()).throw(
        DueChangeRefused({"code": "flips_changed", "late_to_on_time": 3})
    ))
    with pytest.raises(HTTPException) as exc3:
        asyncio.run(mod.update_assignment_due(CID, AID, mod.DuePatch(due_date="2026-12-30"), authorization="x"))
    assert exc3.value.status_code == 409
    assert exc3.value.detail == {"message": {"code": "flips_changed", "late_to_on_time": 3}}

    # Update: 0 rows -> 404
    db_upd = FakeDB({"class_assignments": []})
    monkeypatch.setattr(mod, "supabase_admin", db_upd)
    with pytest.raises(HTTPException) as exc4:
        asyncio.run(mod.update_assignment(CID, AID, mod.AssignmentPatch(status="archived"), authorization="x"))
    assert exc4.value.status_code == 404
    assert exc4.value.detail == "Không tìm thấy bài giao trong lớp này"
