"""Mục 946 (D-1223) — ASSIGN-DELETE-MID-ATTEMPT-1 route tests.

Exercises DELETE /admin/cohorts/{cohort_id}/assignments/{assignment_id}
against an in-memory PostgREST fake covering Reading/Listening in_progress
(including expired-lease rows), Speaking non-abandoned sessions, abandoned
cleanup, pagination past 100 items, cross-cohort/other-assignment isolation,
read-failure 503, SQLSTATE 23503 -> 409, and non-23503 DB error -> 500.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

import main
from routers import admin_class_assignments as aca

_COHORT = "00000000-0000-0000-0000-00000000c001"
_OTHER_COHORT = "00000000-0000-0000-0000-00000000c002"
_ASSIGN = "00000000-0000-0000-0000-00000000a001"
_OTHER_ASSIGN = "00000000-0000-0000-0000-00000000a002"
_CONFLICT_MSG = "Đã có học viên bắt đầu bài này — không xoá được. Hãy lưu trữ bài giao thay vì xoá."
_SUBMITTED_MSG = "Đã có học viên nộp bài này — không xoá được. Hãy lưu trữ bài giao thay vì xoá."
_UNAVAILABLE_MSG = "Chưa kiểm được có ai đang làm bài này không. Vui lòng thử lại."


class _CodeError(Exception):
    def __init__(self, message: str, code: str | None = None):
        super().__init__(message)
        self.code = code


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self._filters: list[tuple[str, str, object]] = []
        self._order_col: str | None = None
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col: str, val: object):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val: object):
        self._filters.append(("neq", col, val))
        return self

    def in_(self, col: str, vals):
        batch = list(vals)
        self.db.in_batch_sizes.append((self.table, len(batch)))
        self._filters.append(("in", col, batch))
        return self

    def order(self, col: str, desc: bool = False):
        self._order_col = col
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = int(n)
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col)
            if op == "eq" and rv != val:
                return False
            if op == "neq" and (rv is None or rv == val):
                return False
            if op == "in" and rv not in val:
                return False
        return True

    def execute(self):
        self.db.table_calls.append(self.table)
        if self.table == self.db.fail_table:
            if self.db.fail_skip > 0:
                self.db.fail_skip -= 1
            else:
                raise RuntimeError(f"boom on {self.table}")
        rows = [dict(r) for r in self.db.tables.get(self.table, []) if self._matches(r)]
        if self._order_col:
            rows.sort(key=lambda r: str(r.get(self._order_col) or ""))
        if self._range is not None:
            s, e = self._range
            rows = rows[s:e + 1]
        if self._limit is not None:
            rows = rows[:self._limit]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, *, rpc_result=True, rpc_error: Exception | None = None):
        self.tables: dict[str, list[dict]] = {
            "class_assignments": [{"id": _ASSIGN, "cohort_id": _COHORT}],
            "class_assignment_items": [{"id": "item-1", "assignment_id": _ASSIGN}],
            "reading_test_attempts": [],
            "listening_test_attempts": [],
            "sessions": [],
        }
        self.rpc_result = rpc_result
        self.rpc_error = rpc_error
        self.fail_table: str | None = None
        self.fail_skip: int = 0
        self.table_calls: list[str] = []
        self.in_batch_sizes: list[tuple[str, int]] = []
        self.rpc_calls: list[tuple[str, dict]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def rpc(self, fn: str, params: dict):
        self.rpc_calls.append((fn, params))
        if self.rpc_error is not None:
            err = self.rpc_error
            return SimpleNamespace(execute=lambda: (_ for _ in ()).throw(err))
        result = self.rpc_result
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=result))


def _delete(monkeypatch, db: _FakeDB, *, cohort_id: str = _COHORT, assignment_id: str = _ASSIGN):
    monkeypatch.setattr(aca, "require_admin", AsyncMock(return_value={"id": "adm"}))
    monkeypatch.setattr(aca, "supabase_admin", db)
    with TestClient(main.app) as client:
        return client.delete(
            f"/admin/cohorts/{cohort_id}/assignments/{assignment_id}",
            headers={"Authorization": "Bearer test"},
        )


@pytest.mark.parametrize("table_name", ["reading_test_attempts", "listening_test_attempts"])
def test_delete_blocks_in_progress_reading_listening_including_expired_lease(monkeypatch, table_name):
    db = _FakeDB()
    db.tables[table_name].append({
        "id": "att-1",
        "class_assignment_item_id": "item-1",
        "status": "in_progress",
        "lease_expires_at": "2020-01-01T00:00:00Z",
    })
    res = _delete(monkeypatch, db)
    assert res.status_code == 409
    assert res.json()["detail"] == _CONFLICT_MSG
    assert db.rpc_calls == []


@pytest.mark.parametrize("status_val", ["in_progress", "submitted", "analysis_failed", "grading_failed"])
def test_delete_blocks_non_abandoned_speaking_sessions(monkeypatch, status_val):
    db = _FakeDB()
    db.tables["sessions"].append({
        "id": "sess-1",
        "class_assignment_item_id": "item-1",
        "status": status_val,
    })
    res = _delete(monkeypatch, db)
    assert res.status_code == 409
    assert res.json()["detail"] == _CONFLICT_MSG
    assert db.rpc_calls == []


def test_delete_allows_unstarted_and_abandoned_and_other_assignment_work(monkeypatch):
    db = _FakeDB(rpc_result=True)
    db.tables["class_assignment_items"].append({"id": "item-other", "assignment_id": _OTHER_ASSIGN})
    db.tables["reading_test_attempts"].extend([
        {"id": "r-ab", "class_assignment_item_id": "item-1", "status": "abandoned"},
        {"id": "r-other", "class_assignment_item_id": "item-other", "status": "in_progress"},
    ])
    db.tables["listening_test_attempts"].extend([
        {"id": "l-ab", "class_assignment_item_id": "item-1", "status": "abandoned"},
        {"id": "l-other", "class_assignment_item_id": "item-other", "status": "in_progress"},
    ])
    db.tables["sessions"].extend([
        {"id": "s-ab", "class_assignment_item_id": "item-1", "status": "abandoned"},
        {"id": "s-other", "class_assignment_item_id": "item-other", "status": "in_progress"},
    ])
    res = _delete(monkeypatch, db)
    assert res.status_code == 204
    assert len(db.rpc_calls) == 1


def test_delete_keeps_submitted_rpc_false_409_and_cross_cohort_404(monkeypatch):
    db_sub = _FakeDB(rpc_result=False)
    res_sub = _delete(monkeypatch, db_sub)
    assert res_sub.status_code == 409
    assert res_sub.json()["detail"] == _SUBMITTED_MSG

    db_other = _FakeDB(rpc_result=None)
    db_other.tables["reading_test_attempts"].append({
        "id": "r-1",
        "class_assignment_item_id": "item-1",
        "status": "in_progress",
    })
    res_404 = _delete(monkeypatch, db_other, cohort_id=_OTHER_COHORT)
    assert res_404.status_code == 404
    assert set(db_other.table_calls) == {"class_assignments"}
    assert len(db_other.rpc_calls) == 1


@pytest.mark.parametrize("err", [
    _CodeError("update or delete violates foreign key constraint on dictation_attempts", code="23503"),
    RuntimeError("23503: listening_drill_playback FK violation"),
])
def test_delete_maps_23503_to_409(monkeypatch, err):
    db = _FakeDB(rpc_error=err)
    res = _delete(monkeypatch, db)
    assert res.status_code == 409
    assert res.json()["detail"] == _CONFLICT_MSG


def test_delete_non_23503_db_error_stays_500(monkeypatch):
    db = _FakeDB(rpc_error=_CodeError("serialization failure", code="40001"))
    res = _delete(monkeypatch, db)
    assert res.status_code == 500
    assert res.json()["detail"]["error_code"] == "internal_error"


@pytest.mark.parametrize("fail_table,fail_skip", [
    ("class_assignments", 1),  # Skip BlackEye route-guard read; fail the 946 pre-check read
    ("class_assignment_items", 0),
    ("reading_test_attempts", 0),
    ("listening_test_attempts", 0),
    ("sessions", 0),
])
def test_delete_precheck_read_failure_returns_503_without_deleting(monkeypatch, fail_table, fail_skip):
    db = _FakeDB()
    db.fail_table = fail_table
    db.fail_skip = fail_skip
    res = _delete(monkeypatch, db)
    assert res.status_code == 503
    assert res.json()["detail"]["error_code"] == "delete_check_unavailable"
    assert res.json()["detail"]["message"] == _UNAVAILABLE_MSG
    assert db.rpc_calls == []


def test_delete_paginates_over_100_items_and_catches_attempt_on_page_2(monkeypatch):
    db = _FakeDB()
    db.tables["class_assignment_items"] = [
        {"id": f"item-{i:03d}", "assignment_id": _ASSIGN}
        for i in range(125)
    ]
    db.tables["listening_test_attempts"].append({
        "id": "l-late",
        "class_assignment_item_id": "item-123",
        "status": "in_progress",
    })
    res = _delete(monkeypatch, db)
    assert res.status_code == 409
    assert res.json()["detail"] == _CONFLICT_MSG
    assert db.rpc_calls == []
    assert db.in_batch_sizes
    assert all(size <= 100 for _, size in db.in_batch_sizes)
    assert any(size == 100 for _, size in db.in_batch_sizes)
    assert any(size == 25 for _, size in db.in_batch_sizes)
