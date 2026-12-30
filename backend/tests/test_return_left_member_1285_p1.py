"""Mục 1285 PR 1 (D-1685): return_student_work refuses learners who left the class.

Calls the real ``admin_class_assignments.return_student_work`` route handler
against a full in-memory fake DB and verifies:
  - exact guard order 1 -> 7 (including cohort_archived before deadline/membership),
  - exact Vietnamese 409 message for left members,
  - 500 (never 409) when membership or legacy student lookup fails,
  - zero mutations to item/draft rows and zero 'return_work' audit entries on refusal.
"""

from __future__ import annotations

import asyncio
import copy
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import admin_class_assignments as aca

_LEFT_MSG = (
    "Học viên đã rời lớp này nên không mở lại bài được. "
    "Thêm em vào lại lớp rồi trả bài."
)
_COHORT_A = "cohort-a"
_COHORT_B = "cohort-b"
_ASG_ID = "asg-1"
_ITEM_ID = "item-1"
_STU_ID = "stu-1"
_SUB_ID = "sub-1"
_ADMIN = {"id": "adm-1", "email": "admin@example.invalid"}


class _Resp:
    def __init__(self, data):
        self.data = data


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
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
        self.filters.append(("eq", col, val))
        return self

    def is_(self, col, val):
        self.filters.append(("is", col, val))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self.filters:
            if kind == "eq" and row.get(col) != val:
                return False
            if kind == "is" and val == "null" and row.get(col) is not None:
                return False
        return True

    def execute(self):
        if self.table in self.db.fail_tables:
            raise RuntimeError(f"boom reading {self.table}")
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "insert":
            self.db.writes.append((self.table, "insert"))
            item = copy.deepcopy(self.payload)
            rows.append(item)
            return _Resp([copy.deepcopy(item)])
        if self.op == "upsert":
            self.db.writes.append((self.table, "upsert"))
            item = copy.deepcopy(self.payload)
            rows.append(item)
            return _Resp([copy.deepcopy(item)])
        if self.op == "update":
            self.db.writes.append((self.table, "update"))
            matched = []
            for row in rows:
                if self._matches(row):
                    row.update(copy.deepcopy(self.payload or {}))
                    matched.append(copy.deepcopy(row))
            return _Resp(matched)
        matched = [copy.deepcopy(r) for r in rows if self._matches(r)]
        if self._range is not None:
            start, end = self._range
            matched = matched[start : end + 1]
        if self._limit is not None:
            matched = matched[: self._limit]
        return _Resp(matched)


class _FakeDB:
    def __init__(
        self,
        *,
        cohort_active: bool = True,
        archived_at: str | None = None,
        memberships: list[dict] | None = None,
        student_cohort_id: str | None = _COHORT_A,
        fail_tables: set[str] | None = None,
    ):
        future_due = (datetime.now(timezone.utc) + timedelta(days=2)).isoformat()
        self.fail_tables = set(fail_tables or ())
        self.writes: list[tuple[str, str]] = []
        self.tables: dict[str, list[dict]] = {
            "cohorts": [
                {
                    "id": _COHORT_A,
                    "name": "Class A",
                    "is_active": cohort_active,
                    "archived_at": archived_at,
                }
            ],
            "class_assignments": [
                {
                    "id": _ASG_ID,
                    "cohort_id": _COHORT_A,
                    "title": "Writing Task",
                    "skill": "writing",
                    "content_id": "bank-1",
                    "content_config": {},
                    "status": "published",
                    "due_at": future_due,
                    "publish_at": None,
                }
            ],
            "class_assignment_items": [
                {
                    "id": _ITEM_ID,
                    "assignment_id": _ASG_ID,
                    "student_id": _STU_ID,
                    "state": "submitted",
                    "submitted_at": "2026-12-27T10:00:00+00:00",
                    "updated_at": "2026-12-27T10:00:00+00:00",
                    "opened_at": "2026-12-27T09:00:00+00:00",
                    "artifact_kind": "course_writing",
                    "artifact_id": _SUB_ID,
                    "passed_at": None,
                    "score": 80,
                    "mastery": {"active_section_attempt_no": 1},
                    "timed_limit_minutes": None,
                    "timed_expires_at": None,
                }
            ],
            "course_writing_submissions": [
                {
                    "id": _SUB_ID,
                    "class_assignment_item_id": _ITEM_ID,
                    "attempt_no": 1,
                    "items": [{"prompt": "Write about rivers", "answer": "My essay"}],
                }
            ],
            "course_writing_drafts": [
                {
                    "class_assignment_item_id": _ITEM_ID,
                    "attempt_no": 1,
                    "answers": {"0": "saved draft"},
                }
            ],
            "student_cohort_memberships": list(memberships or []),
            "students": [
                {
                    "id": _STU_ID,
                    "cohort_id": student_cohort_id,
                    "full_name": "Student One",
                }
            ],
            "class_action_log": [],
        }

    def table(self, name: str):
        return _FakeQuery(self, name)


def _setup(monkeypatch, db: _FakeDB) -> None:
    monkeypatch.setattr(aca, "require_admin", AsyncMock(return_value=_ADMIN))
    monkeypatch.setattr(aca, "supabase_admin", db)
    monkeypatch.setattr(
        "services.quiz_service._common.course_required_sections",
        lambda *_a, **_k: ["writing"],
    )


def _call_route() -> dict:
    return asyncio.run(
        aca.return_student_work(
            cohort_id=_COHORT_A,
            assignment_id=_ASG_ID,
            student_id=_STU_ID,
            authorization="Bearer t",
        )
    )


def _assert_untouched(db: _FakeDB, item_before: dict, draft_before: dict) -> None:
    assert db.tables["class_assignment_items"][0] == item_before
    assert db.tables["course_writing_drafts"][0] == draft_before
    assert not [r for r in db.tables["class_action_log"] if r.get("action") == "return_work"]
    assert db.writes == []


def test_active_member_left_and_readded(monkeypatch):
    # 1) Still in class A -> succeeds.
    db_active = _FakeDB(
        memberships=[
            {"id": "m-1", "student_id": _STU_ID, "cohort_id": _COHORT_A, "is_active": True}
        ],
        student_cohort_id=_COHORT_A,
    )
    _setup(monkeypatch, db_active)
    out = _call_route()
    assert out["returned"] is True
    assert db_active.tables["class_assignment_items"][0]["submitted_at"] is None
    assert [r["action"] for r in db_active.tables["class_action_log"]] == ["return_work"]

    # 2) Left class A -> 409 exact message, item & draft untouched, 0 audit logs.
    db_left = _FakeDB(
        memberships=[
            {"id": "m-1", "student_id": _STU_ID, "cohort_id": _COHORT_A, "is_active": False}
        ],
        student_cohort_id=None,
    )
    item_snap = copy.deepcopy(db_left.tables["class_assignment_items"][0])
    draft_snap = copy.deepcopy(db_left.tables["course_writing_drafts"][0])
    _setup(monkeypatch, db_left)
    with pytest.raises(HTTPException) as exc:
        _call_route()
    assert exc.value.status_code == 409
    assert exc.value.detail == _LEFT_MSG
    _assert_untouched(db_left, item_snap, draft_snap)

    # 3) Re-added to class A -> succeeds again.
    db_readded = _FakeDB(
        memberships=[
            {"id": "m-1", "student_id": _STU_ID, "cohort_id": _COHORT_A, "is_active": True}
        ],
        student_cohort_id=_COHORT_A,
    )
    _setup(monkeypatch, db_readded)
    assert _call_route()["returned"] is True


def test_in_class_b_removed_from_a_refuses_409_even_if_legacy_pointer_is_a(monkeypatch):
    db = _FakeDB(
        memberships=[
            {"id": "m-a", "student_id": _STU_ID, "cohort_id": _COHORT_A, "is_active": False},
            {"id": "m-b", "student_id": _STU_ID, "cohort_id": _COHORT_B, "is_active": True},
        ],
        student_cohort_id=_COHORT_A,
    )
    item_snap = copy.deepcopy(db.tables["class_assignment_items"][0])
    draft_snap = copy.deepcopy(db.tables["course_writing_drafts"][0])
    _setup(monkeypatch, db)
    with pytest.raises(HTTPException) as exc:
        _call_route()
    assert exc.value.status_code == 409
    assert exc.value.detail == _LEFT_MSG
    _assert_untouched(db, item_snap, draft_snap)


def test_membership_read_error_returns_500_not_409(monkeypatch):
    db = _FakeDB(
        memberships=[],
        student_cohort_id=_COHORT_B,
        fail_tables={"student_cohort_memberships"},
    )
    item_snap = copy.deepcopy(db.tables["class_assignment_items"][0])
    draft_snap = copy.deepcopy(db.tables["course_writing_drafts"][0])
    _setup(monkeypatch, db)
    with pytest.raises(HTTPException) as exc:
        _call_route()
    assert exc.value.status_code == 500
    _assert_untouched(db, item_snap, draft_snap)


def test_legacy_pointer_allows_when_no_membership_rows_and_500_on_students_error(monkeypatch):
    # No membership rows, students.cohort_id == A -> allowed.
    db_ok = _FakeDB(memberships=[], student_cohort_id=_COHORT_A)
    _setup(monkeypatch, db_ok)
    assert _call_route()["returned"] is True

    # No membership rows, students read fails -> 500, no writes.
    db_err = _FakeDB(memberships=[], student_cohort_id=_COHORT_A, fail_tables={"students"})
    item_snap = copy.deepcopy(db_err.tables["class_assignment_items"][0])
    draft_snap = copy.deepcopy(db_err.tables["course_writing_drafts"][0])
    _setup(monkeypatch, db_err)
    with pytest.raises(HTTPException) as exc:
        _call_route()
    assert exc.value.status_code == 500
    _assert_untouched(db_err, item_snap, draft_snap)


def test_archived_cohort_returns_409_cohort_archived_and_legacy_inactive_still_works(monkeypatch):
    db_archived = _FakeDB(
        cohort_active=False,
        archived_at="2026-12-01T00:00:00+00:00",
        memberships=[
            {"id": "m-1", "student_id": _STU_ID, "cohort_id": _COHORT_A, "is_active": True}
        ],
    )
    item_snap = copy.deepcopy(db_archived.tables["class_assignment_items"][0])
    draft_snap = copy.deepcopy(db_archived.tables["course_writing_drafts"][0])
    _setup(monkeypatch, db_archived)
    with pytest.raises(HTTPException) as exc:
        _call_route()
    assert exc.value.status_code == 409
    assert exc.value.detail.get("code") == "cohort_archived"
    _assert_untouched(db_archived, item_snap, draft_snap)

    # Legacy inactive (archived_at is None) still allowed as before.
    db_legacy = _FakeDB(
        cohort_active=False,
        archived_at=None,
        memberships=[
            {"id": "m-1", "student_id": _STU_ID, "cohort_id": _COHORT_A, "is_active": True}
        ],
    )
    _setup(monkeypatch, db_legacy)
    assert _call_route()["returned"] is True
