"""Tests for mục 650 (D-784) — get_full_test_summary runs off the event loop."""

from __future__ import annotations

import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from routers import sessions as mod


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self._filters:
            rv = row.get(col)
            if kind == "eq" and rv != val:
                return False
            if kind == "in" and rv not in val:
                return False
        return True

    def execute(self):
        self._db.threads.append(threading.get_ident())
        self._db.tables_read.append(self._table)
        rows = [dict(r) for r in self._db.tables.get(self._table, []) if self._matches(r)]
        if self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables
        self.threads: list[int] = []
        self.tables_read: list[str] = []

    def table(self, name: str) -> _Query:
        return _Query(self, name)


def _full_test_tables(*, sitting_id: str | None = None, owner_id: str = "u-1"):
    attempt_id = "att-1"
    sessions = [
        {
            "id": f"p{part}",
            "user_id": owner_id,
            "mode": "test_full",
            "part": part,
            "status": "completed",
            "topic": f"Topic {part}",
            "overall_band": 6.5,
            "band_fc": 6.5,
            "band_lr": 6.5,
            "band_gra": 6.5,
            "band_p": 6.5,
            "started_at": "2026-12-23T01:00:00+00:00",
            "full_test_attempt_id": attempt_id,
            "sitting_id": sitting_id,
        }
        for part in (1, 2, 3)
    ]
    questions = [
        {"id": f"q{part}-{idx}", "session_id": f"p{part}"}
        for part, count in ((1, 9), (2, 1), (3, 5))
        for idx in range(count)
    ]
    responses = [
        {
            "id": f"r{part}",
            "session_id": f"p{part}",
            "question_id": f"q{part}",
            "feedback": {"strengths": ["Clear answer"], "improvements": ["More detail"], "grammar_issues": []},
            "grading_status": "completed",
            "pronunciation_status": None,
            "pronunciation_score": None,
            "pronunciation_accuracy": None,
            "pronunciation_fluency": None,
            "pronunciation_completeness": None,
            "pronunciation_payload": None,
        }
        for part in (1, 2, 3)
    ]
    return {"sessions": sessions, "questions": questions, "responses": responses}


@pytest.mark.asyncio
async def test_full_test_summary_runs_db_reads_off_event_loop():
    loop_tid = threading.get_ident()
    db = _FakeDB(_full_test_tables())
    with (
        patch.object(mod, "get_supabase_user", new=AsyncMock(return_value={"id": "u-1"})),
        patch.object(mod, "supabase_admin", db),
    ):
        out = await mod.get_full_test_summary("p1", None, None, "Bearer x")

    assert out["result_status"] == "ready"
    assert out["results_ready"] is True
    assert out["overall_band"] == 6.5
    assert "responses" in db.tables_read
    assert db.threads
    assert loop_tid not in db.threads
    assert len(set(db.threads)) == 1


@pytest.mark.asyncio
async def test_full_test_summary_sealed_sitting_skips_responses_table():
    loop_tid = threading.get_ident()
    db = _FakeDB(_full_test_tables(sitting_id="sit-1"))
    with (
        patch.object(mod, "get_supabase_user", new=AsyncMock(return_value={"id": "u-1"})),
        patch.object(mod, "supabase_admin", db),
        patch("services.mock_exam_service.is_sealed", return_value=True) as sealed_mock,
    ):
        out = await mod.get_full_test_summary("p1", None, None, "Bearer x")

    sealed_mock.assert_called_once_with("sit-1")
    assert out["result_status"] == "sealed"
    assert out["results_sealed"] is True
    assert out["results_ready"] is False
    assert out["overall_band"] is None
    assert "responses" not in db.tables_read
    assert loop_tid not in db.threads


@pytest.mark.asyncio
async def test_full_test_summary_other_user_gets_404():
    db = _FakeDB(_full_test_tables(owner_id="u-owner"))
    with (
        patch.object(mod, "get_supabase_user", new=AsyncMock(return_value={"id": "u-other"})),
        patch.object(mod, "supabase_admin", db),
    ):
        with pytest.raises(HTTPException) as exc:
            await mod.get_full_test_summary("p1", None, None, "Bearer x")

    assert exc.value.status_code == 404
    assert "responses" not in db.tables_read
