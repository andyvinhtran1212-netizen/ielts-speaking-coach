"""Tests for QUIZ-BANK-DELETE-GUARD-1 + Migration 517 race mapping (admin_quiz.delete_bank)."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from fastapi import HTTPException

from routers import admin_quiz
from tests.loop_gate import WAIT, LoopGate, until


_BANK_ID = "00000000-0000-4000-8000-000000000101"
_BANK_UUID = UUID(_BANK_ID)


class _FakeDbError(Exception):
    def __init__(
        self,
        message: str,
        *,
        code: str | None = None,
        details: str | None = None,
    ):
        rendered = message if not details else f"{message} | details={details}"
        super().__init__(rendered)
        self.message = message
        self.code = code
        self.details = details


class _GuardBuilder:
    def __init__(self, parent, table: str):
        self._parent = parent
        self._table = table
        self._op = "select"
        self._filters: list[tuple[str, object]] = []
        self._limit: int | None = None

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col: str, val):
        self._filters.append((col, val))
        return self

    def limit(self, count: int):
        self._limit = count
        return self

    def execute(self):
        self._parent.calls.append(
            {
                "table": self._table,
                "op": self._op,
                "filters": list(self._filters),
                "limit": self._limit,
            }
        )
        if self._parent.on_execute is not None:
            self._parent.on_execute(self._table, self._op)
        if self._table in self._parent.table_errors:
            raise self._parent.table_errors[self._table]
        if self._table in self._parent.fail_tables:
            raise RuntimeError(f"db error on {self._table}")
        if self._op == "delete":
            if self._parent.delete_error is not None:
                raise self._parent.delete_error
            return SimpleNamespace(data=[])
        rows = list(self._parent.tables.get(self._table, []))
        for col, val in self._filters:
            rows = [r for r in rows if r.get(col) == val]
        if self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows)


class _GuardClient:
    def __init__(
        self,
        tables: dict[str, list[dict]],
        *,
        fail_tables: set[str] | None = None,
        table_errors: dict[str, Exception] | None = None,
        on_execute=None,
        delete_error: Exception | None = None,
    ):
        self.tables = tables
        self.fail_tables = fail_tables or set()
        self.table_errors = table_errors or {}
        self.on_execute = on_execute
        self.delete_error = delete_error
        self.calls: list[dict] = []

    def table(self, name: str):
        return _GuardBuilder(self, name)


def _patch(monkeypatch, client: _GuardClient):
    monkeypatch.setattr(admin_quiz, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    monkeypatch.setattr(admin_quiz, "supabase_admin", client)


@pytest.mark.parametrize(
    ("table", "row"),
    [
        ("quiz_sessions", {"id": "qs-1", "bank_id": _BANK_ID}),
        ("quiz_attempts", {"id": "qa-1", "bank_id": _BANK_ID}),
        ("quiz_word_stats", {"id": "qws-1", "bank_id": _BANK_ID}),
        ("course_section_submissions", {"id": "css-1", "bank_id": _BANK_ID}),
        ("course_writing_submissions", {"id": "cws-1", "bank_id": _BANK_ID}),
        ("course_pronunciation_submissions", {"id": "cps-1", "bank_id": _BANK_ID}),
        ("course_writing_drafts", {"id": "cwd-1", "bank_id": _BANK_ID}),
        ("course_lessons", {"id": "cl-1", "practice_bank_id": _BANK_ID}),
        ("class_assignments", {"id": "ca-1", "skill": "course", "content_id": _BANK_ID}),
    ],
)
def test_delete_bank_returns_409_without_deleting_when_referenced(monkeypatch, table, row):
    client = _GuardClient(
        {
            "quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}],
            table: [row],
        }
    )
    _patch(monkeypatch, client)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == (
        "Bank đã có học viên làm hoặc đang được dùng trong khoá/lớp; không thể xoá. "
        "Dùng nút Ẩn để ngừng hiển thị."
    )
    assert not any(c["table"] == "quiz_banks" and c["op"] == "delete" for c in client.calls)


@pytest.mark.parametrize(
    ("db_err", "expected_detail"),
    [
        (
            _FakeDbError(
                'update or delete on table "quiz_banks" violates foreign key constraint "quiz_sessions_bank_id_fkey"',
                code="23503",
            ),
            admin_quiz._BANK_DELETE_CONFLICT_DETAIL,
        ),
        (
            _FakeDbError(
                'ERROR: 23503: quiz_bank_in_use — quiz_banks row is referenced by class_assignments (skill=course)'
            ),
            admin_quiz._BANK_DELETE_CONFLICT_DETAIL,
        ),
        (
            _FakeDbError(
                'violates foreign key constraint "course_lessons_practice_bank_id_fkey" on table "course_lessons"'
            ),
            admin_quiz._BANK_DELETE_CONFLICT_DETAIL,
        ),
        (
            _FakeDbError(
                'violates foreign key constraint "class_assignment_content_locks_quiz_bank_id_fkey" on table "class_assignment_content_locks"'
            ),
            admin_quiz._BANK_DELETE_CONFLICT_DETAIL,
        ),
        (
            _FakeDbError(
                "could not serialize access due to concurrent update",
                code="40001",
            ),
            admin_quiz._BANK_DELETE_CONCURRENT_RETRY_DETAIL,
        ),
        (
            _FakeDbError(
                "deadlock detected",
                code="40P01",
            ),
            admin_quiz._BANK_DELETE_CONCURRENT_RETRY_DETAIL,
        ),
    ],
)
def test_delete_bank_maps_concurrent_migration_517_db_conflict_to_409(
    monkeypatch, db_err, expected_detail
):
    """When prechecks saw 0 rows at t=1 and a learner/teacher inserted usage at t=2,
    migration 517 raises 23503 / 40001 / 40P01 on DELETE; route must return 409 (not 500)."""
    client = _GuardClient(
        {"quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}]},
        delete_error=db_err,
    )
    _patch(monkeypatch, client)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))

    assert exc_info.value.status_code == 409
    assert exc_info.value.detail == expected_detail


def test_delete_bank_allows_empty_bank_and_ignores_non_course_assignments(monkeypatch):
    client = _GuardClient(
        {
            "quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}],
            "class_assignments": [{"id": "ca-g", "skill": "grammar", "content_id": _BANK_ID}],
        }
    )
    _patch(monkeypatch, client)

    res = asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
    assert res == {"id": _BANK_ID, "deleted": True}
    assert any(
        c["table"] == "quiz_banks" and c["op"] == "delete" and ("id", _BANK_ID) in c["filters"]
        for c in client.calls
    )


@pytest.mark.parametrize(
    "table",
    [
        "quiz_sessions",
        "quiz_attempts",
        "quiz_word_stats",
        "course_section_submissions",
        "course_writing_submissions",
        "course_pronunciation_submissions",
        "course_writing_drafts",
        "course_lessons",
        "class_assignments",
    ],
)
def test_delete_bank_returns_503_fail_closed_when_usage_check_fails(monkeypatch, table):
    client = _GuardClient(
        {"quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}]},
        fail_tables={table},
    )
    _patch(monkeypatch, client)

    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))

    assert exc_info.value.status_code == 503
    assert exc_info.value.detail == "Không kiểm được dữ liệu liên quan; chưa xoá bank."
    assert not any(c["table"] == "quiz_banks" and c["op"] == "delete" for c in client.calls)


def test_delete_bank_tolerates_unapplied_506_course_lessons_but_fails_closed_otherwise(monkeypatch):
    """M1-R2: When migration 506 (`course_lessons`) is not yet applied on Production,
    missing-relation on `course_lessons` skips cleanly while non-missing errors on
    `course_lessons` and missing-relation errors on baseline tables still return 503."""
    # (a) course_lessons missing relation (PGRST205 / 42P01) -> unused bank deletes (200).
    ok_client = _GuardClient(
        {"quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}]},
        table_errors={
            "course_lessons": _FakeDbError(
                "Could not find the table 'public.course_lessons' in the schema cache (PGRST205)",
                code="PGRST205",
            )
        },
    )
    _patch(monkeypatch, ok_client)
    res = asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
    assert res == {"id": _BANK_ID, "deleted": True}
    assert any(c["table"] == "quiz_banks" and c["op"] == "delete" for c in ok_client.calls)

    # Subsequent checks after skipped course_lessons still enforce 409 (e.g. class_assignments).
    in_use_client = _GuardClient(
        {
            "quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}],
            "class_assignments": [{"id": "ca-1", "skill": "course", "content_id": _BANK_ID}],
        },
        table_errors={
            "course_lessons": _FakeDbError(
                'relation "public.course_lessons" does not exist',
                code="42P01",
            )
        },
    )
    _patch(monkeypatch, in_use_client)
    with pytest.raises(HTTPException) as exc_409:
        asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
    assert exc_409.value.status_code == 409
    assert not any(c["table"] == "quiz_banks" and c["op"] == "delete" for c in in_use_client.calls)

    # (b) course_lessons missing-COLUMN errors (42703 / PGRST204) -> MUST fail closed with 503!
    for col_err in (
        _FakeDbError(
            "Could not find the 'practice_bank_id' column of 'course_lessons' in the schema cache",
            code="PGRST204",
        ),
        _FakeDbError(
            'column course_lessons.practice_bank_id does not exist',
            code="42703",
        ),
    ):
        col_client = _GuardClient(
            {"quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}]},
            table_errors={"course_lessons": col_err},
        )
        _patch(monkeypatch, col_client)
        with pytest.raises(HTTPException) as exc_col:
            asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
        assert exc_col.value.status_code == 503
        assert not any(c["table"] == "quiz_banks" and c["op"] == "delete" for c in col_client.calls)

    # (c) course_lessons timeout / network error -> fails closed with 503.
    timeout_client = _GuardClient(
        {"quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}]},
        table_errors={"course_lessons": RuntimeError("postgrest read timeout on course_lessons")},
    )
    _patch(monkeypatch, timeout_client)
    with pytest.raises(HTTPException) as exc_timeout:
        asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
    assert exc_timeout.value.status_code == 503
    assert not any(c["table"] == "quiz_banks" and c["op"] == "delete" for c in timeout_client.calls)


@pytest.mark.parametrize(
    "baseline_table",
    [
        "quiz_sessions",
        "quiz_attempts",
        "quiz_word_stats",
        "course_section_submissions",
        "course_writing_submissions",
        "course_pronunciation_submissions",
        "course_writing_drafts",
        "class_assignments",
    ],
)
def test_delete_bank_returns_503_on_missing_relation_for_every_baseline_table(
    monkeypatch, baseline_table
):
    baseline_missing_client = _GuardClient(
        {"quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}]},
        table_errors={
            baseline_table: _FakeDbError(
                f'relation "public.{baseline_table}" does not exist',
                code="42P01",
            )
        },
    )
    _patch(monkeypatch, baseline_missing_client)
    with pytest.raises(HTTPException) as exc_base:
        asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
    assert exc_base.value.status_code == 503
    assert not any(
        c["table"] == "quiz_banks" and c["op"] == "delete"
        for c in baseline_missing_client.calls
    )


def test_delete_bank_preserves_404_and_grammar_409_and_offloads_to_thread(monkeypatch):
    missing_client = _GuardClient({"quiz_banks": []})
    _patch(monkeypatch, missing_client)
    with pytest.raises(HTTPException) as exc_404:
        asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
    assert exc_404.value.status_code == 404

    grammar_client = _GuardClient(
        {"quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": "GR-01"}]}
    )
    _patch(monkeypatch, grammar_client)
    with pytest.raises(HTTPException) as exc_gr:
        asyncio.run(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
    assert exc_gr.value.status_code == 409
    assert "Grammar" in str(exc_gr.value.detail)

    gate = LoopGate()
    thread_client = _GuardClient(
        {"quiz_banks": [{"id": _BANK_ID, "meta": {}, "grammar_canonical_code": None}]},
        on_execute=lambda t, op: gate.park() if t == "quiz_sessions" and op == "select" else None,
    )
    _patch(monkeypatch, thread_client)

    async def scenario():
        req = asyncio.create_task(admin_quiz.delete_bank(_BANK_UUID, authorization="Bearer x"))
        try:
            entered = await until(lambda: gate.inside >= 1, stop=req)
            responsive = entered and not req.done() and not gate.released
        finally:
            gate.release()
        result = await asyncio.wait_for(req, WAIT)
        return result, responsive

    result, responsive = asyncio.run(scenario())
    assert not gate.timed_out
    assert responsive
    assert result == {"id": _BANK_ID, "deleted": True}
