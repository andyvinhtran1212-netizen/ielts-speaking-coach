"""Tests for mục 651 (D-785) — class boards run off the event loop & tally backfill race."""

from __future__ import annotations

import asyncio
import threading
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from routers import admin_class_assignments as mod


class _Query:
    def __init__(self, db: "_RaceDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload: dict | None = None
        self._filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, start, end):
        self._range = (start, end)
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
            if kind == "is":
                if val == "null" and rv is not None:
                    return False
                if val != "null" and rv is not val:
                    return False
        return True

    def execute(self):
        with self._db.lock:
            self._db.threads.append(threading.get_ident())
            rows = self._db.tables.setdefault(self._table, [])
            if self._op == "update":
                updated = []
                for r in rows:
                    if self._matches(r):
                        if self._table == "class_assignment_items" and "submitted_at" in (self._payload or {}):
                            self._db.submitted_writes += 1
                        r.update(self._payload or {})
                        updated.append(dict(r))
                return SimpleNamespace(data=updated)
            matched = [dict(r) for r in rows if self._matches(r)]
            if hasattr(self, "_range"):
                start, end = self._range
                matched = matched[start : end + 1]
            if self._limit is not None:
                matched = matched[: self._limit]
            return SimpleNamespace(data=matched)


class _RaceDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables
        self.lock = threading.Lock()
        self.threads: list[int] = []
        self.submitted_writes = 0

    def table(self, name: str) -> _Query:
        return _Query(self, name)


def _base_tables(
    *,
    skill: str = "speaking",
    kind: str = "daily",
    content_config: dict | None = None,
    with_writing_backfill: bool = False,
):
    now = datetime.now(timezone.utc)
    due = (now + timedelta(days=2)).isoformat()
    graded_at = (now - timedelta(hours=3)).isoformat()
    item = {
        "id": "i-1",
        "assignment_id": "a-1",
        "student_id": "s-1",
        "submitted_at": None,
        "score": None,
        "state": "assigned",
        "artifact_kind": None,
        "artifact_id": None,
        "passed_at": None,
        "mastery": None,
    }
    tables: dict[str, list[dict]] = {
        "cohorts": [{"id": "c-1", "name": "IELTS 6.5"}],
        "class_assignments": [
            {
                "id": "a-1",
                "cohort_id": "c-1",
                "title": "Bài 1",
                "skill": skill,
                "kind": kind,
                "status": "published",
                "due_at": due,
                "created_at": graded_at,
                "content_id": "bank-1",
                "content_config": content_config or {},
            }
        ],
        "class_assignment_items": [item],
        "students": [{"id": "s-1", "full_name": "Nguyễn An", "student_code": "HV01", "user_id": "u-1"}],
        "course_writing_submissions": (
            [
                {
                    "id": "w-1",
                    "class_assignment_item_id": "i-1",
                    "graded_at": graded_at,
                    "clean": 4,
                    "total": 5,
                    "attempt_no": 1,
                }
            ]
            if with_writing_backfill
            else []
        ),
    }
    return tables, graded_at


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["tally", "tally_advanced_vocab", "speaking_daily", "speaking_performance"])
async def test_class_boards_execute_db_reads_off_event_loop(route):
    loop_tid = threading.get_ident()
    extra_cfg = {"runtime": {"kind": "advanced_vocab"}} if route == "tally_advanced_vocab" else {}
    tables, _ = _base_tables(skill="speaking", content_config=extra_cfg)
    db = _RaceDB(tables)

    fake_report = {
        "students": [{"item": {"student_id": "s-1", "submitted_at": None, "score": None, "state": "assigned"}}],
        "assignment": {"id": "a-1"},
    }

    with (
        patch.object(mod, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})),
        patch.object(mod, "supabase_admin", db),
        patch.object(mod, "reconcile_ledger_from_sessions", return_value=None),
        patch.object(mod, "reconcile_test_attempts", return_value=None),
        patch.object(mod, "reconcile_course_items", return_value=None),
        patch.object(mod, "left_memberships_for_cohort", return_value={}),
        patch.object(mod, "_response_flags_for", return_value={}),
        patch.object(mod, "_course_writing_count", return_value=(0, True)),
        patch.object(mod, "_advanced_vocab_assignment_tally", return_value={"students": []}),
        patch("services.advanced_vocab_service.assignment_results", return_value=fake_report),
    ):
        if route in ("tally", "tally_advanced_vocab"):
            await mod.assignment_tally("c-1", "a-1", "Bearer x")
        elif route == "speaking_daily":
            await mod.speaking_daily_board("c-1", 21, "Bearer x")
        else:
            await mod.speaking_performance("c-1", "Bearer x")

    assert db.threads, "expected DB queries to run"
    assert loop_tid not in db.threads
    # All DB calls inside one request share the same worker thread (no nested fan-out).
    assert len(set(db.threads)) == 1


@pytest.mark.asyncio
async def test_concurrent_tally_backfill_writes_once_and_both_responses_show_submitted():
    tables, graded_at = _base_tables(skill="course", with_writing_backfill=True)
    db = _RaceDB(tables)
    real_mark = mod.mark_item_submitted
    barrier = threading.Barrier(2, timeout=5)
    mark_results: list[bool] = []
    mark_lock = threading.Lock()

    def racing_mark(*args, **kwargs):
        # Both workers arrive before either writes submitted_at, forcing a real CAS race.
        barrier.wait()
        won = real_mark(*args, **kwargs)
        with mark_lock:
            mark_results.append(won)
        return won

    with (
        patch.object(mod, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})),
        patch.object(mod, "supabase_admin", db),
        patch.object(mod, "reconcile_ledger_from_sessions", return_value=None),
        patch.object(mod, "reconcile_test_attempts", return_value=None),
        patch.object(mod, "reconcile_course_items", return_value=None),
        patch.object(mod, "left_memberships_for_cohort", return_value={}),
        patch.object(mod, "_course_writing_count", return_value=(1, True)),
        patch.object(mod, "bank_has_mcq", return_value=False),
        patch.object(mod, "course_bank_is_multisection", return_value=False),
        # Đề đã nạp lại, không còn phần viết: ca duy nhất bảng còn tự thu bài (1170).
        patch.object(mod, "course_required_sections", return_value=[]),
        patch.object(mod, "course_section_attempt_no", return_value=1),
        patch.object(mod, "course_hand_in_score", return_value=80),
        patch.object(mod, "mark_item_submitted", side_effect=racing_mark),
    ):
        res_a, res_b = await asyncio.gather(
            mod.assignment_tally("c-1", "a-1", "Bearer x"),
            mod.assignment_tally("c-1", "a-1", "Bearer x"),
        )

    assert sorted(mark_results) == [False, True]
    assert db.submitted_writes == 1
    expected_dt = datetime.fromisoformat(graded_at)
    for res in (res_a, res_b):
        st = res["students"][0]
        assert st["status"] == "submitted"
        assert datetime.fromisoformat(st["submitted_at"]) == expected_dt
        assert st["score"] == 80
        assert st["artifact_kind"] == "course_writing"
        assert st["artifact_id"] == "w-1"
        assert res["counts"]["submitted"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("sections", [
    pytest.param({"return_value": ["writing"]}, id="chi-phan-viet"),
    pytest.param({"return_value": ["quiz", "writing"]}, id="chup-nhieu-phan-de-nay-mot-phan"),
    pytest.param({"side_effect": RuntimeError("read failed")}, id="khong-doc-duoc-cac-phan"),
])
async def test_tally_leaves_a_writing_hand_in_to_the_reconciler(sections):
    """1170: bài chưa thu thì để lượt đối chiếu quyết. Mở bảng tổng kết không được thu bài."""
    tables, _ = _base_tables(skill="course", with_writing_backfill=True)
    db = _RaceDB(tables)
    with (
        patch.object(mod, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})),
        patch.object(mod, "supabase_admin", db),
        patch.object(mod, "reconcile_ledger_from_sessions", return_value=None),
        patch.object(mod, "reconcile_test_attempts", return_value=None),
        patch.object(mod, "reconcile_course_items", return_value=None),
        patch.object(mod, "left_memberships_for_cohort", return_value={}),
        patch.object(mod, "_course_writing_count", return_value=(1, True)),
        patch.object(mod, "bank_has_mcq", return_value=False),
        patch.object(mod, "course_bank_is_multisection", return_value=False),
        patch.object(mod, "course_required_sections", **sections),
        patch.object(mod, "course_section_attempt_no", return_value=1),
    ):
        res = await mod.assignment_tally("c-1", "a-1", "Bearer x")

    assert db.submitted_writes == 0
    assert res["counts"]["submitted"] == 0


@pytest.mark.asyncio
async def test_tally_reconcilers_run_sequentially_with_separate_try_blocks():
    tables, _ = _base_tables(skill="speaking")
    db = _RaceDB(tables)
    calls: list[str] = []

    def rec_speaking(*_a):
        calls.append("speaking")

    def rec_tests(*_a):
        calls.append("test-attempts")
        raise RuntimeError("boom")

    def rec_course(*_a):
        calls.append("course")

    with (
        patch.object(mod, "require_admin", new=AsyncMock(return_value={"id": "admin-1"})),
        patch.object(mod, "supabase_admin", db),
        patch.object(mod, "reconcile_ledger_from_sessions", side_effect=rec_speaking),
        patch.object(mod, "reconcile_test_attempts", side_effect=rec_tests),
        patch.object(mod, "reconcile_course_items", side_effect=rec_course),
        patch.object(mod, "left_memberships_for_cohort", return_value={}),
        patch.object(mod, "_response_flags_for", return_value={}),
        patch.object(mod, "_course_writing_count", return_value=(0, True)),
    ):
        res = await mod.assignment_tally("c-1", "a-1", "Bearer x")

    assert calls == ["speaking", "test-attempts", "course"]
    assert res.get("homework_stale") is True
