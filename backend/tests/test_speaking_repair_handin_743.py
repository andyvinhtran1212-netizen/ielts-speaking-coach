"""Tests for Mục 743 (SPEAKING-REPAIR-HANDIN-1 · D-891).

Verifies that all three admin Speaking rescue paths:
  - admin_regrade_response
  - admin_regrade_session
  - admin_rebuild_summary
resolve a canonical ``completed_at`` from ``responses.persisted_at`` (across all
three parts for ``test_full``), reject suspicious (>25h after ``started_at``) or
incomplete/failed lookups without stamping wall-clock ``now``, write the class
hand-in via ``_record_class_submission(..., archive_gated=False)`` even on the
fallback session update branch, and sync class item scores outside the try block.
"""

from __future__ import annotations

import asyncio
import copy
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin, sessions as sessions_router  # noqa: E402
from services import class_assignment_service  # noqa: E402


class _NotProxy:
    def __init__(self, query):
        self._query = query

    def is_(self, column, value):
        self._query.not_is.append((column, value))
        return self._query


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.action = "select"
        self.payload = None
        self.equals: list[tuple[str, object]] = []
        self.ins: list[tuple[str, set[object]]] = []
        self.is_null: list[str] = []
        self.not_is: list[tuple[str, object]] = []
        self._limit: int | None = None
        self.not_ = _NotProxy(self)

    def select(self, *_args, **_kwargs):
        self.action = "select"
        return self

    def update(self, payload, *_args, **_kwargs):
        self.action = "update"
        self.payload = payload
        return self

    def eq(self, column, value, *_args, **_kwargs):
        self.equals.append((column, value))
        return self

    def in_(self, column, values, *_args, **_kwargs):
        self.ins.append((column, set(values)))
        return self

    def is_(self, column, value, *_args, **_kwargs):
        if value == "null":
            self.is_null.append(column)
        return self

    def limit(self, n, *_args, **_kwargs):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for col, val in self.equals:
            if col == "class_assignment_items.id":
                item_ids = {it["id"] for it in self.db.tables["class_assignment_items"] if it.get("assignment_id") == row.get("id")}
                if val not in item_ids:
                    return False
                continue
            if row.get(col) != val:
                return False
        for col, vals in self.ins:
            if row.get(col) not in vals:
                return False
        for col in self.is_null:
            if row.get(col) is not None:
                return False
        for col, val in self.not_is:
            if val == "null" and row.get(col) is None:
                return False
        return True

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self.table == "responses" and self.action == "select" and self.db.fail_responses_select:
            raise RuntimeError("responses lookup unavailable")
        if self.table == "sessions" and self.action == "update" and self.payload:
            if self.db.fail_optional_session_columns and any(
                k in self.payload for k in ("last_regraded_at", "last_regraded_by", "regrade_count")
            ):
                raise RuntimeError("column last_regraded_at does not exist")

        if self.action == "update":
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(copy.deepcopy(self.payload))
                    updated.append(copy.deepcopy(row))
                    self.db.updates.append((self.table, row.get("id"), copy.deepcopy(self.payload)))
            return SimpleNamespace(data=updated)

        matched = [copy.deepcopy(row) for row in rows if self._matches(row)]
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=matched)


class _FakeDB:
    def __init__(
        self,
        *,
        sessions=None,
        questions=None,
        responses=None,
        class_assignments=None,
        class_assignment_items=None,
        cohorts=None,
        fail_responses_select: bool = False,
        fail_optional_session_columns: bool = False,
    ):
        self.tables = {
            "sessions": list(sessions or []),
            "questions": list(questions or []),
            "responses": list(responses or []),
            "class_assignments": list(class_assignments or []),
            "class_assignment_items": list(class_assignment_items or []),
            "cohorts": list(cohorts or []),
        }
        self.fail_responses_select = fail_responses_select
        self.fail_optional_session_columns = fail_optional_session_columns
        self.updates: list[tuple[str, object, dict]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def row(self, table: str, row_id: str) -> dict:
        return next(r for r in self.tables[table] if r["id"] == row_id)


async def _admin(_authorization):
    return {"id": "admin-1", "email": "admin@example.test"}


def _wire_common(monkeypatch, db: _FakeDB, *, band: float = 6.5, incomplete: list[str] | None = None):
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(
        admin,
        "_regrade_compute_session_bands",
        lambda _sid: {
            "overall_band": band,
            "band_fc": band,
            "band_lr": band,
            "band_gra": band,
            "band_p": band,
        },
    )
    monkeypatch.setattr(admin, "_regrade_incomplete_response_ids", lambda _sid, **_k: list(incomplete or []))

    async def _regrade_ok(*_args, **_kwargs):
        return {"overall_band": band, "re_transcribed": False}

    monkeypatch.setattr(admin, "_run_regrade_response", _regrade_ok)


def _assignment(due_at: str = "2026-12-20T12:00:00+00:00", cohort_id: str = "c1") -> dict:
    return {
        "id": "a1",
        "cohort_id": cohort_id,
        "status": "published",
        "available_from": "2026-12-20T08:00:00+00:00",
        "due_at": due_at,
    }


def _item(item_id: str = "item-1", *, submitted_at=None, score=None, artifact_id=None) -> dict:
    return {
        "id": item_id,
        "assignment_id": "a1",
        "student_id": "u1",
        "submitted_at": submitted_at,
        "score": score,
        "artifact_kind": "session" if artifact_id else None,
        "artifact_id": artifact_id,
    }


@pytest.mark.parametrize("path", ["response", "session", "rebuild"])
def test_all_three_rescue_paths_record_on_time_handin_with_persisted_at(monkeypatch, path):
    persisted = "2026-12-20T11:30:00+00:00"
    db = _FakeDB(
        sessions=[{
            "id": "s1",
            "user_id": "u1",
            "mode": "test_part",
            "part": 1,
            "status": "analysis_failed",
            "started_at": "2026-12-20T11:00:00+00:00",
            "completed_at": None,
            "class_assignment_item_id": "item-1",
            "regrade_count": 0,
        }],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Tell me about home"}],
        responses=[{
            "id": "r1",
            "session_id": "s1",
            "question_id": "q1",
            "transcript": "I live in a small town.",
            "grading_status": "completed",
            "overall_band": 6.5,
            "persisted_at": persisted,
            "regrade_count": 0,
        }],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item()],
        cohorts=[{"id": "c1", "archived_at": None}],
    )
    _wire_common(monkeypatch, db, band=6.5)

    if path == "response":
        asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer test"))
    elif path == "session":
        asyncio.run(admin.admin_regrade_session("s1", force=False, authorization="Bearer test"))
    else:
        asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    sess = db.row("sessions", "s1")
    item = db.row("class_assignment_items", "item-1")
    assert sess["status"] == "completed"
    assert sess["completed_at"] == persisted
    assert item["submitted_at"] == persisted
    assert item["score"] == 6.5
    assert item["artifact_id"] == "s1"


def test_full_test_part1_before_deadline_part3_after_deadline_refuses_handin(monkeypatch):
    db = _FakeDB(
        sessions=[
            {
                "id": "p1", "user_id": "u1", "mode": "test_full", "part": 1,
                "full_test_attempt_id": "att-1", "status": "analysis_failed",
                "started_at": "2026-12-20T11:30:00+00:00", "completed_at": None,
                "class_assignment_item_id": "item-1",
            },
            {
                "id": "p2", "user_id": "u1", "mode": "test_full", "part": 2,
                "full_test_attempt_id": "att-1", "status": "completed",
                "started_at": "2026-12-20T11:45:00+00:00", "completed_at": None,
                "class_assignment_item_id": None,
            },
            {
                "id": "p3", "user_id": "u1", "mode": "test_full", "part": 3,
                "full_test_attempt_id": "att-1", "status": "analysis_failed",
                "started_at": "2026-12-20T11:55:00+00:00", "completed_at": None,
                "class_assignment_item_id": None,
            },
        ],
        responses=[
            {"id": "r1", "session_id": "p1", "persisted_at": "2026-12-20T11:40:00+00:00"},
            {"id": "r2", "session_id": "p2", "persisted_at": "2026-12-20T11:50:00+00:00"},
            {"id": "r3", "session_id": "p3", "persisted_at": "2026-12-20T12:10:00+00:00"},
        ],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item()],
        cohorts=[{"id": "c1", "archived_at": None}],
    )
    _wire_common(monkeypatch, db, band=7.0)

    asyncio.run(admin.admin_rebuild_summary("p1", p2_id="p2", p3_id="p3", authorization="Bearer test"))

    assert db.row("sessions", "p1")["completed_at"] == "2026-12-20T12:10:00+00:00"
    item = db.row("class_assignment_items", "item-1")
    assert item["submitted_at"] is None
    assert item["score"] is None


def test_class_archived_after_submission_time_still_records_handin(monkeypatch):
    persisted = "2026-12-20T11:30:00+00:00"
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "analysis_failed", "started_at": "2026-12-20T11:00:00+00:00",
            "completed_at": None, "class_assignment_item_id": "item-1",
        }],
        responses=[{"id": "r1", "session_id": "s1", "persisted_at": persisted}],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item()],
        cohorts=[{"id": "c1", "archived_at": "2026-12-21T00:00:00+00:00"}],
    )
    _wire_common(monkeypatch, db, band=6.0)

    asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "s1")["completed_at"] == persisted
    assert db.row("class_assignment_items", "item-1")["submitted_at"] == persisted
    assert db.row("class_assignment_items", "item-1")["score"] == 6.0


def test_full_test_with_in_progress_part_skips_completed_at_and_handin(monkeypatch):
    db = _FakeDB(
        sessions=[
            {
                "id": "p1", "user_id": "u1", "mode": "test_full", "part": 1,
                "full_test_attempt_id": "att-1", "status": "analysis_failed",
                "started_at": "2026-12-20T11:00:00+00:00", "completed_at": None,
                "class_assignment_item_id": "item-1",
            },
            {
                "id": "p2", "user_id": "u1", "mode": "test_full", "part": 2,
                "full_test_attempt_id": "att-1", "status": "completed",
                "started_at": "2026-12-20T11:10:00+00:00", "completed_at": None,
            },
            {
                "id": "p3", "user_id": "u1", "mode": "test_full", "part": 3,
                "full_test_attempt_id": "att-1", "status": "in_progress",
                "started_at": "2026-12-20T11:20:00+00:00", "completed_at": None,
            },
        ],
        responses=[
            {"id": "r1", "session_id": "p1", "persisted_at": "2026-12-20T11:05:00+00:00"},
            {"id": "r2", "session_id": "p2", "persisted_at": "2026-12-20T11:15:00+00:00"},
        ],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item()],
        cohorts=[{"id": "c1", "archived_at": None}],
    )
    _wire_common(monkeypatch, db, band=6.5)

    asyncio.run(admin.admin_rebuild_summary("p1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "p1")["status"] == "completed"
    assert db.row("sessions", "p1")["completed_at"] is None
    assert db.row("class_assignment_items", "item-1")["submitted_at"] is None


def test_existing_completed_at_is_preserved_and_already_submitted_item_only_updates_score(monkeypatch):
    original_completed = "2026-12-20T11:11:00+00:00"
    original_submitted = "2026-12-20T11:12:00+00:00"
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "completed", "started_at": "2026-12-20T11:00:00+00:00",
            "completed_at": original_completed, "class_assignment_item_id": "item-1",
        }],
        responses=[{"id": "r1", "session_id": "s1", "persisted_at": "2026-12-20T11:55:00+00:00"}],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item(submitted_at=original_submitted, score=5.5, artifact_id="s1")],
        cohorts=[{"id": "c1", "archived_at": None}],
    )
    _wire_common(monkeypatch, db, band=7.5)

    asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "s1")["completed_at"] == original_completed
    item = db.row("class_assignment_items", "item-1")
    assert item["submitted_at"] == original_submitted
    assert item["score"] == 7.5


def test_persisted_at_lookup_error_still_rescues_grade_but_skips_handin(monkeypatch, caplog):
    called = []
    monkeypatch.setattr(sessions_router, "_record_class_submission", lambda *a, **k: called.append((a, k)))
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "analysis_failed", "started_at": "2026-12-20T11:00:00+00:00",
            "completed_at": None, "class_assignment_item_id": "item-1",
        }],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item()],
        fail_responses_select=True,
    )
    _wire_common(monkeypatch, db, band=6.5)

    asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "s1")["status"] == "completed"
    assert db.row("sessions", "s1")["overall_band"] == 6.5
    assert db.row("sessions", "s1")["completed_at"] is None
    assert called == []


def test_persisted_at_over_25h_after_started_at_is_ignored(monkeypatch):
    called = []
    monkeypatch.setattr(sessions_router, "_record_class_submission", lambda *a, **k: called.append((a, k)))
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "analysis_failed", "started_at": "2026-12-20T10:00:00+00:00",
            "completed_at": None, "class_assignment_item_id": "item-1",
        }],
        responses=[{"id": "r1", "session_id": "s1", "persisted_at": "2026-12-21T11:01:00+00:00"}],
        class_assignments=[_assignment(due_at="2026-12-25T12:00:00+00:00")],
        class_assignment_items=[_item()],
    )
    _wire_common(monkeypatch, db, band=6.5)

    asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "s1")["status"] == "completed"
    assert db.row("sessions", "s1")["completed_at"] is None
    assert called == []


@pytest.mark.parametrize("path", ["session", "rebuild"])
def test_fallback_session_update_still_writes_completed_at_and_records_handin(monkeypatch, path):
    persisted = "2026-12-20T11:30:00+00:00"
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "analysis_failed", "started_at": "2026-12-20T11:00:00+00:00",
            "completed_at": None, "class_assignment_item_id": "item-1",
            "regrade_count": 0,
        }],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Tell me about music"}],
        responses=[{
            "id": "r1", "session_id": "s1", "question_id": "q1",
            "transcript": "I enjoy acoustic music.", "grading_status": "completed",
            "overall_band": 6.5, "persisted_at": persisted, "regrade_count": 0,
        }],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item()],
        cohorts=[{"id": "c1", "archived_at": None}],
        fail_optional_session_columns=True,
    )
    _wire_common(monkeypatch, db, band=6.5)

    if path == "session":
        asyncio.run(admin.admin_regrade_session("s1", force=False, authorization="Bearer test"))
    else:
        asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "s1")["status"] == "completed"
    assert db.row("sessions", "s1")["completed_at"] == persisted
    assert db.row("class_assignment_items", "item-1")["submitted_at"] == persisted
    assert db.row("class_assignment_items", "item-1")["score"] == 6.5


def test_partial_rescue_does_not_write_completed_at_or_handin(monkeypatch):
    called = []
    monkeypatch.setattr(sessions_router, "_record_class_submission", lambda *a, **k: called.append((a, k)))
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "analysis_failed", "started_at": "2026-12-20T11:00:00+00:00",
            "completed_at": None, "class_assignment_item_id": "item-1",
        }],
        responses=[{"id": "r1", "session_id": "s1", "persisted_at": "2026-12-20T11:30:00+00:00"}],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item()],
    )
    _wire_common(monkeypatch, db, band=6.5, incomplete=["r2"])

    asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "s1")["status"] == "grading_failed"
    assert db.row("sessions", "s1")["completed_at"] is None
    assert called == []


def test_non_class_session_does_not_call_record_class_submission(monkeypatch):
    called = []
    monkeypatch.setattr(sessions_router, "_record_class_submission", lambda *a, **k: called.append((a, k)))
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "analysis_failed", "started_at": "2026-12-20T11:00:00+00:00",
            "completed_at": None, "class_assignment_item_id": None,
        }],
        responses=[{"id": "r1", "session_id": "s1", "persisted_at": "2026-12-20T11:30:00+00:00"}],
    )
    _wire_common(monkeypatch, db, band=6.5)

    asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "s1")["status"] == "completed"
    assert db.row("sessions", "s1")["completed_at"] == "2026-12-20T11:30:00+00:00"
    assert called == []


def test_full_test_all_ready_statuses_uses_latest_persisted_at(monkeypatch):
    db = _FakeDB(
        sessions=[
            {
                "id": "p1", "user_id": "u1", "mode": "test_full", "part": 1,
                "full_test_attempt_id": "att-1", "status": "submitted",
                "started_at": "2026-12-20T10:00:00+00:00", "completed_at": None,
                "class_assignment_item_id": "item-1",
            },
            {
                "id": "p2", "user_id": "u1", "mode": "test_full", "part": 2,
                "full_test_attempt_id": "att-1", "status": "grading_failed",
                "started_at": "2026-12-20T10:05:00+00:00", "completed_at": None,
            },
            {
                "id": "p3", "user_id": "u1", "mode": "test_full", "part": 3,
                "full_test_attempt_id": "att-1", "status": "analysis_failed",
                "started_at": "2026-12-20T10:10:00+00:00", "completed_at": None,
            },
        ],
        responses=[
            {"id": "r1", "session_id": "p1", "persisted_at": "2026-12-20T10:04:00+00:00"},
            {"id": "r2", "session_id": "p2", "persisted_at": "2026-12-20T10:09:00+00:00"},
            {"id": "r3", "session_id": "p3", "persisted_at": "2026-12-20T10:20:00+00:00"},
        ],
        class_assignments=[_assignment(due_at="2026-12-20T12:00:00+00:00")],
        class_assignment_items=[_item()],
        cohorts=[{"id": "c1", "archived_at": None}],
    )
    _wire_common(monkeypatch, db, band=7.0)

    asyncio.run(admin.admin_rebuild_summary("p1", p2_id="p2", p3_id="p3", authorization="Bearer test"))

    for sid in ("p1", "p2", "p3"):
        assert db.row("sessions", sid)["completed_at"] == "2026-12-20T10:20:00+00:00"
    assert db.row("class_assignment_items", "item-1")["submitted_at"] == "2026-12-20T10:20:00+00:00"
    assert db.row("class_assignment_items", "item-1")["score"] == 7.0


# ── Bản 1.2: Full Test in-progress active guard ───────────────────────────────


@pytest.mark.parametrize("path", ["response", "session", "rebuild"])
def test_full_test_active_sibling_blocks_all_three_paths_with_409(monkeypatch, path):
    from fastapi import HTTPException

    ai_called = []
    db = _FakeDB(
        sessions=[
            {
                "id": "p1", "user_id": "u1", "mode": "test_full", "part": 1,
                "full_test_attempt_id": "att-active", "status": "analysis_failed",
                "started_at": "2026-12-20T10:00:00+00:00", "resume_expires_at": "2099-01-01T00:00:00+00:00",
                "completed_at": None, "class_assignment_item_id": "item-1",
            },
            {
                "id": "p2", "user_id": "u1", "mode": "test_full", "part": 2,
                "full_test_attempt_id": "att-active", "status": "in_progress",
                "started_at": "2026-12-20T10:05:00+00:00", "resume_expires_at": "2099-01-01T00:00:00+00:00",
                "completed_at": None,
            },
        ],
        questions=[{"id": "q1", "session_id": "p1", "question_text": "Describe home"}],
        responses=[{
            "id": "r1", "session_id": "p1", "question_id": "q1",
            "transcript": "Nice place", "grading_status": "failed", "overall_band": None,
            "persisted_at": "2026-12-20T10:04:00+00:00", "regrade_count": 0,
        }],
        class_assignments=[_assignment()],
        class_assignment_items=[_item()],
    )
    _wire_common(monkeypatch, db, band=6.5)

    async def _fail_if_called(*_a, **_k):
        ai_called.append(True)
        return {"overall_band": 6.5, "re_transcribed": False}

    monkeypatch.setattr(admin, "_run_regrade_response", _fail_if_called)

    with pytest.raises(HTTPException) as exc_info:
        if path == "response":
            asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer test"))
        elif path == "session":
            asyncio.run(admin.admin_regrade_session("p1", force=False, authorization="Bearer test"))
        else:
            asyncio.run(admin.admin_rebuild_summary("p1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert exc_info.value.status_code == 409
    assert "Học viên đang làm bài Full Test này" in str(exc_info.value.detail)
    assert ai_called == []
    assert db.updates == []


def test_full_test_expired_in_progress_sibling_is_not_blocked_but_skips_handin(monkeypatch):
    called = []
    monkeypatch.setattr(sessions_router, "_record_class_submission", lambda *a, **k: called.append((a, k)))
    db = _FakeDB(
        sessions=[
            {
                "id": "p1", "user_id": "u1", "mode": "test_full", "part": 1,
                "full_test_attempt_id": "att-exp", "status": "analysis_failed",
                "started_at": "2026-12-10T10:00:00+00:00", "resume_expires_at": "2026-12-11T10:00:00+00:00",
                "completed_at": None, "class_assignment_item_id": "item-1",
            },
            {
                "id": "p2", "user_id": "u1", "mode": "test_full", "part": 2,
                "full_test_attempt_id": "att-exp", "status": "in_progress",
                "started_at": "2026-12-10T10:05:00+00:00", "resume_expires_at": "2026-12-11T10:05:00+00:00",
                "completed_at": None,
            },
        ],
        responses=[{"id": "r1", "session_id": "p1", "persisted_at": "2026-12-10T10:04:00+00:00"}],
        class_assignments=[_assignment(due_at="2026-12-25T12:00:00+00:00")],
        class_assignment_items=[_item()],
    )
    _wire_common(monkeypatch, db, band=6.5)

    asyncio.run(admin.admin_rebuild_summary("p1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert db.row("sessions", "p1")["status"] == "completed"
    assert db.row("sessions", "p1")["completed_at"] is None
    assert called == []


def test_full_test_sibling_lookup_failure_fails_closed_503(monkeypatch):
    from fastapi import HTTPException

    class _FailSibDB(_FakeDB):
        def table(self, name: str):
            q = super().table(name)
            if name == "sessions":
                orig_execute = q.execute

                def _exec():
                    if any(col == "full_test_attempt_id" for col, _ in q.equals):
                        raise RuntimeError("db unavailable")
                    return orig_execute()

                q.execute = _exec
            return q

    ai_called = []
    db = _FailSibDB(
        sessions=[{
            "id": "p1", "user_id": "u1", "mode": "test_full", "part": 1,
            "full_test_attempt_id": "att-err", "status": "analysis_failed",
            "started_at": "2026-12-20T10:00:00+00:00", "resume_expires_at": "2099-01-01T00:00:00+00:00",
        }],
        questions=[{"id": "q1", "session_id": "p1", "question_text": "Q1"}],
        responses=[{"id": "r1", "session_id": "p1", "question_id": "q1", "transcript": "ans", "grading_status": "failed", "overall_band": None, "regrade_count": 0}],
    )
    _wire_common(monkeypatch, db, band=6.5)

    async def _fail_if_called(*_a, **_k):
        ai_called.append(True)
        return {"overall_band": 6.5, "re_transcribed": False}

    monkeypatch.setattr(admin, "_run_regrade_response", _fail_if_called)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer test"))

    assert exc_info.value.status_code == 503
    assert ai_called == []
    assert db.updates == []


# ── Bản 1.3: standalone / test_part active in_progress preservation ───────────


@pytest.mark.parametrize("path", ["response", "session", "rebuild"])
def test_active_test_part_with_remaining_incomplete_stays_in_progress(monkeypatch, path):
    ai_called = []
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "in_progress",
            "started_at": "2026-12-20T10:00:00+00:00",
            "resume_expires_at": "2099-01-01T00:00:00+00:00",
            "completed_at": None, "class_assignment_item_id": "item-1",
            "regrade_count": 0,
        }],
        questions=[
            {"id": "q1", "session_id": "s1", "question_text": "Q1"},
            {"id": "q2", "session_id": "s1", "question_text": "Q2"},
            {"id": "q3", "session_id": "s1", "question_text": "Q3"},
        ],
        responses=[
            {"id": "r1", "session_id": "s1", "question_id": "q1", "transcript": "a1", "grading_status": "failed", "overall_band": None, "regrade_count": 0},
            {"id": "r2", "session_id": "s1", "question_id": "q2", "transcript": "a2", "grading_status": "completed", "overall_band": 6.5, "regrade_count": 0},
        ],
    )
    _wire_common(monkeypatch, db, band=6.5, incomplete=["question:q3"])

    async def _regrade_ok(*_a, **_k):
        ai_called.append(True)
        return {"overall_band": 6.5, "re_transcribed": False}

    monkeypatch.setattr(admin, "_run_regrade_response", _regrade_ok)

    if path == "response":
        res = asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer test"))
        assert res["ok"] is True
        assert res["session_updated"] is False
        assert res["remaining_failed"] == 1
        assert len(ai_called) == 1
    elif path == "session":
        res = asyncio.run(admin.admin_regrade_session("s1", force=False, authorization="Bearer test"))
        assert res["ok"] is False
        assert res["partial_failure"] is True
        assert len(ai_called) == 1
    else:
        res = asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))
        assert res["sessions"][0]["ok"] is False

    assert db.row("sessions", "s1")["status"] == "in_progress"
    assert db.updates == []


def test_expired_test_part_with_remaining_incomplete_marks_grading_failed(monkeypatch):
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "in_progress",
            "started_at": "2026-12-10T10:00:00+00:00",
            "resume_expires_at": "2026-12-11T10:00:00+00:00",
            "completed_at": None, "class_assignment_item_id": "item-1",
            "regrade_count": 0,
        }],
        questions=[
            {"id": "q1", "session_id": "s1", "question_text": "Q1"},
            {"id": "q2", "session_id": "s1", "question_text": "Q2"},
        ],
        responses=[
            {"id": "r1", "session_id": "s1", "question_id": "q1", "transcript": "a1", "grading_status": "failed", "overall_band": None, "regrade_count": 0},
        ],
    )
    _wire_common(monkeypatch, db, band=6.5, incomplete=["question:q2"])

    res = asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert res["sessions"][0]["ok"] is False
    assert db.row("sessions", "s1")["status"] == "grading_failed"

