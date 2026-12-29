"""Tests for Mục 787 · D-984 (SPEAKING-REPAIR-PURGED-1).

Verifies that all three admin Speaking repair routes reject sessions whose
content has been purged by retention (``content_purged_at IS NOT NULL``),
including mid-grading races on both primary and fallback session writes,
the incomplete-response branch of rebuild-summary, multi-part Full Test
checks before the loop, and the response re-check before mutating feedback.
"""

from __future__ import annotations

import asyncio
import copy
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin, sessions as sessions_router  # noqa: E402
from routers.admin import sessions as admin_sessions  # noqa: E402

PURGED_MSG = "Nội dung bài này đã hết hạn lưu nên không chấm lại được. Điểm cũ được giữ nguyên."


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.action = "select"
        self.payload = None
        self.equals: list[tuple[str, object]] = []
        self.ins: list[tuple[str, set[object]]] = []
        self.is_null: list[str] = []
        self._limit: int | None = None

    def select(self, *_args, **_kwargs):
        self.action = "select"
        return self

    def update(self, payload, *_args, **_kwargs):
        self.action = "update"
        self.payload = payload
        return self

    def eq(self, col, val, *_args, **_kwargs):
        self.equals.append((col, val))
        return self

    def in_(self, col, vals, *_args, **_kwargs):
        self.ins.append((col, set(vals)))
        return self

    def is_(self, col, val, *_args, **_kwargs):
        if val == "null":
            self.is_null.append(col)
        return self

    def limit(self, n, *_args, **_kwargs):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for col, val in self.equals:
            if row.get(col) != val:
                return False
        for col, vals in self.ins:
            if row.get(col) not in vals:
                return False
        for col in self.is_null:
            if row.get(col) is not None:
                return False
        return True

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self.table == "sessions" and self.action == "update" and self.payload:
            if self.db.fail_optional_session_columns and any(
                k in self.payload for k in ("last_regraded_at", "last_regraded_by", "regrade_count")
            ):
                raise RuntimeError("column last_regraded_at does not exist")
            if self.db.on_session_update:
                cb = self.db.on_session_update
                self.db.on_session_update = None
                cb(self.db)
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(copy.deepcopy(self.payload))
                    updated.append(copy.deepcopy(row))
                    self.db.updates.append((self.table, row.get("id"), copy.deepcopy(self.payload)))
            return SimpleNamespace(data=updated)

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
    def __init__(self, *, sessions=None, questions=None, responses=None, fail_optional_session_columns: bool = False):
        self.tables = {
            "sessions": list(sessions or []),
            "questions": list(questions or []),
            "responses": list(responses or []),
        }
        self.fail_optional_session_columns = fail_optional_session_columns
        self.on_session_update = None
        self.updates: list[tuple[str, object, dict]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def row(self, table: str, row_id: str) -> dict:
        return next(r for r in self.tables[table] if r["id"] == row_id)


async def _admin(_authorization):
    return {"id": "admin-1", "email": "admin@example.test"}


def _wire(monkeypatch, db: _FakeDB, *, band: float = 8.0, incomplete=None, on_regrade=None):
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
    monkeypatch.setattr(
        admin,
        "_run_regrade_response",
        on_regrade or (lambda *_a, **_k: asyncio.sleep(0, result={"overall_band": band, "re_transcribed": False})),
    )


@pytest.mark.parametrize("path", ["response", "session", "rebuild"])
def test_purged_session_returns_409_before_ai_and_writes(monkeypatch, path):
    ai_called = []
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "completed", "overall_band": 6.5,
            "content_purged_at": "2026-12-20T00:00:00+00:00",
            "regrade_count": 0,
        }],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Q1"}],
        responses=[{
            "id": "r1", "session_id": "s1", "question_id": "q1",
            "transcript": "ans", "grading_status": "failed", "overall_band": None, "regrade_count": 0,
        }],
    )

    async def _regrade(*_a, **_k):
        ai_called.append(True)
        return {"overall_band": 8.0, "re_transcribed": False}

    _wire(monkeypatch, db, on_regrade=_regrade)

    with pytest.raises(HTTPException) as exc_info:
        if path == "response":
            asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer test"))
        elif path == "session":
            asyncio.run(admin.admin_regrade_session("s1", force=False, authorization="Bearer test"))
        else:
            asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == PURGED_MSG
    assert ai_called == []
    assert db.updates == []
    assert db.row("sessions", "s1")["overall_band"] == 6.5


def test_full_test_rebuild_rejects_all_three_when_one_part_purged(monkeypatch):
    db = _FakeDB(
        sessions=[
            {"id": "p1", "user_id": "u1", "mode": "test_full", "part": 1, "full_test_attempt_id": "att-1", "status": "completed", "overall_band": 6.0, "content_purged_at": None},
            {"id": "p2", "user_id": "u1", "mode": "test_full", "part": 2, "full_test_attempt_id": "att-1", "status": "completed", "overall_band": 6.0, "content_purged_at": "2026-12-20T00:00:00+00:00"},
            {"id": "p3", "user_id": "u1", "mode": "test_full", "part": 3, "full_test_attempt_id": "att-1", "status": "completed", "overall_band": 6.0, "content_purged_at": None},
        ],
    )
    _wire(monkeypatch, db, band=8.0)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(admin.admin_rebuild_summary("p1", p2_id="p2", p3_id="p3", authorization="Bearer test"))

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == PURGED_MSG
    assert db.updates == []


@pytest.mark.parametrize("path", ["response", "session", "rebuild"])
@pytest.mark.parametrize("fallback", [False, True])
def test_purge_racing_with_grading_preserves_old_score_and_skips_ledger(monkeypatch, path, fallback):
    handin_calls = []
    sync_calls = []
    monkeypatch.setattr(admin_sessions, "_record_repaired_class_handin", lambda *a, **k: handin_calls.append(a))
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *a, **k: sync_calls.append(a))

    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "completed", "overall_band": 6.5, "content_purged_at": None,
            "class_assignment_item_id": "item-1", "regrade_count": 0,
        }],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Q1"}],
        responses=[{
            "id": "r1", "session_id": "s1", "question_id": "q1",
            "transcript": "ans", "grading_status": "completed", "overall_band": 6.5, "regrade_count": 0,
        }],
        fail_optional_session_columns=fallback,
    )
    db.on_session_update = lambda d: d.row("sessions", "s1").__setitem__("content_purged_at", "2026-12-24T00:00:00+00:00")
    _wire(monkeypatch, db, band=8.0)

    with pytest.raises(HTTPException) as exc_info:
        if path == "response":
            asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer test"))
        elif path == "session":
            asyncio.run(admin.admin_regrade_session("s1", force=True, authorization="Bearer test"))
        else:
            asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == PURGED_MSG
    assert db.row("sessions", "s1")["overall_band"] == 6.5
    assert db.updates == []
    assert handin_calls == []
    assert sync_calls == []


def test_rebuild_incomplete_branch_rejects_race_purge(monkeypatch):
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "completed", "overall_band": 6.5, "content_purged_at": None,
        }],
    )
    db.on_session_update = lambda d: d.row("sessions", "s1").__setitem__("content_purged_at", "2026-12-24T00:00:00+00:00")
    _wire(monkeypatch, db, band=8.0, incomplete=["r2"])

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert exc_info.value.status_code == 409
    assert db.row("sessions", "s1")["overall_band"] == 6.5
    assert db.updates == []


def test_run_regrade_response_rechecks_purge_before_writing_feedback(monkeypatch):
    db = _FakeDB(
        sessions=[{"id": "s1", "part": 1, "content_purged_at": "2026-12-24T00:00:00+00:00"}],
        responses=[{"id": "r1", "session_id": "s1", "transcript": "a sufficiently long valid transcript for grading", "overall_band": 6.0, "regrade_count": 0}],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)

    async def _fake_grade(*_a, **_k):
        return {
            "overall_band": 8.0,
            "band_fc": 8.0,
            "band_lr": 8.0,
            "band_gra": 8.0,
            "band_p": 8.0,
            "feedback": {},
            "transcript": "a sufficiently long valid transcript for grading",
        }

    monkeypatch.setattr(admin, "_claude_grade", _fake_grade)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(
            admin._run_regrade_response(
                db.row("responses", "r1"),
                {"id": "s1", "user_id": "u1", "part": 1, "content_purged_at": None},
                "Describe your hometown",
                "admin@example.test",
            )
        )

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == PURGED_MSG
    assert db.row("responses", "r1")["overall_band"] == 6.0
    assert db.updates == []


def test_unpurged_session_still_repairs_normally(monkeypatch):
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "grading_failed", "overall_band": 5.5, "content_purged_at": None,
        }],
    )
    _wire(monkeypatch, db, band=7.0)

    res = asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert res["sessions"][0]["ok"] is True
    assert db.row("sessions", "s1")["status"] == "completed"
    assert db.row("sessions", "s1")["overall_band"] == 7.0


def test_regrade_session_aborts_loop_immediately_on_mid_loop_purge_409(monkeypatch):
    """M2: 409 content-purged raised by _run_regrade_response must abort the loop
    immediately instead of being swallowed into failed_ids and calling AI for
    remaining responses."""
    called_ids: list[str] = []
    db = _FakeDB(
        sessions=[{
            "id": "s1", "user_id": "u1", "mode": "test_part", "part": 1,
            "status": "completed", "overall_band": 6.5, "content_purged_at": None,
            "regrade_count": 0,
        }],
        questions=[
            {"id": "q1", "session_id": "s1", "question_text": "Q1"},
            {"id": "q2", "session_id": "s1", "question_text": "Q2"},
        ],
        responses=[
            {"id": "r1", "session_id": "s1", "question_id": "q1", "transcript": "a1", "grading_status": "failed", "overall_band": None, "regrade_count": 0},
            {"id": "r2", "session_id": "s1", "question_id": "q2", "transcript": "a2", "grading_status": "failed", "overall_band": None, "regrade_count": 0},
        ],
    )

    async def _regrade(resp, *_a, **_k):
        called_ids.append(resp["id"])
        raise HTTPException(409, PURGED_MSG)

    _wire(monkeypatch, db, on_regrade=_regrade)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(admin.admin_regrade_session("s1", force=False, authorization="Bearer test"))

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == PURGED_MSG
    assert called_ids == ["r1"]
    assert db.updates == []
    assert db.row("sessions", "s1")["overall_band"] == 6.5
