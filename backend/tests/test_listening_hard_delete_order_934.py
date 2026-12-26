"""Mục 934 · D-1208: DELETE /admin/listening/tests/{id}/hard deletes DB row before storage audio."""
from __future__ import annotations

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from routers.listening import admin_import as mod


class _FakeStorageBucket:
    def __init__(self, db: "_FakeDB"):
        self.db = db

    def remove(self, paths: list[str]):
        for p in paths:
            self.db.events.append(("storage_remove", p))
            if p in self.db.storage_fail_paths:
                raise RuntimeError("storage error")
            self.db.removed_paths.append(p)


class _FakeStorage:
    def __init__(self, db: "_FakeDB"):
        self.db = db

    def from_(self, _bucket: str):
        return _FakeStorageBucket(self.db)


class _FakeQuery:
    def __init__(self, table: str, db: "_FakeDB"):
        self.table = table
        self.db = db
        self._op = "select"
        self._filters: list[tuple[str, object]] = []
        self._neq: list[tuple[str, object]] = []
        self._or_expr: str | None = None
        self._limit: int | None = None

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col: str, val: object):
        self._filters.append((col, val))
        return self

    def neq(self, col: str, val: object):
        # Như SQL: NULL <> x không đúng, nên dòng để trống cột này bị loại.
        self._neq.append((col, val))
        return self

    def in_(self, *_a, **_kw):
        return self

    def or_(self, expr: str):
        self._or_expr = expr
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def order(self, *_a, **_kw):
        return self

    def range(self, *_a, **_kw):
        return self

    def execute(self):
        if self._op == "delete":
            self.db.events.append(("db_delete", self.table))
            if self.db.delete_error is not None:
                raise self.db.delete_error
            if self.db.delete_returns_empty:
                return SimpleNamespace(data=[])
            return SimpleNamespace(data=[{"id": "t-1"}])

        if self.table == "listening_tests":
            if self._or_expr is not None:
                if self.db.ref_check_error is not None:
                    raise self.db.ref_check_error
                hits = [
                    r for r in self.db.other_tests
                    if f"eq.{r.get('full_audio_storage_path')}" in self._or_expr
                    or f"eq.{r.get('assembled_audio_storage_path')}" in self._or_expr
                ]
                return SimpleNamespace(data=hits[:self._limit] if self._limit else hits)
            return SimpleNamespace(data=list(self.db.tests))

        if self.table == "listening_content":
            if any(c == "audio_storage_path" for c, _ in self._filters):
                if self.db.ref_check_error is not None:
                    raise self.db.ref_check_error
                val = next(v for c, v in self._filters if c == "audio_storage_path")
                hits = [
                    r for r in self.db.other_content
                    if r.get("audio_storage_path") == val
                    and all(r.get(c) is not None and r.get(c) != v for c, v in self._neq)
                ]
                return SimpleNamespace(data=hits[:self._limit] if self._limit else hits)
            return SimpleNamespace(data=list(self.db.content))

        if self.table == "listening_exercises":
            return SimpleNamespace(data=list(self.db.exercises), count=len(self.db.exercises))

        if self.table == "listening_test_attempts":
            return SimpleNamespace(data=list(self.db.attempts), count=len(self.db.attempts))

        if self.table in {"class_assignments", "dictation_attempts", "listening_attempts"}:
            return SimpleNamespace(data=[], count=0)

        raise AssertionError(self.table)


class _FakeDB:
    def __init__(
        self,
        *,
        tests=None,
        content=None,
        exercises=None,
        attempts=None,
        other_tests=None,
        other_content=None,
        delete_error=None,
        delete_returns_empty=False,
        ref_check_error=None,
        storage_fail_paths=None,
    ):
        self.tests = tests if tests is not None else [{
            "id": "t-1",
            "test_id": "CAM-1",
            "full_audio_storage_path": "audio/full.mp3",
            "assembled_audio_storage_path": "audio/assembled.mp3",
        }]
        self.content = content if content is not None else [
            {"id": "c-1", "audio_storage_path": "audio/s1.mp3"},
        ]
        self.exercises = exercises if exercises is not None else [{"id": "e-1"}]
        self.attempts = attempts if attempts is not None else []
        self.other_tests = other_tests or []
        self.other_content = other_content or []
        self.delete_error = delete_error
        self.delete_returns_empty = delete_returns_empty
        self.ref_check_error = ref_check_error
        self.storage_fail_paths = set(storage_fail_paths or [])
        self.events: list[tuple[str, str]] = []
        self.removed_paths: list[str] = []
        self.storage = _FakeStorage(self)

    def table(self, name: str):
        return _FakeQuery(name, self)

    def rpc(self, fn_name: str, _params: dict):
        assert fn_name == "fn_hard_delete_listening_test"
        db = self

        class _Rpc:
            def execute(self):
                db.events.append(("db_delete", "listening_tests"))
                if db.delete_error is not None:
                    raise db.delete_error
                return SimpleNamespace(data=not db.delete_returns_empty)

        return _Rpc()


def _run_delete(db: _FakeDB):
    with (
        patch.object(mod, "supabase_admin", db),
        patch.object(mod, "require_admin", AsyncMock(return_value={"id": "admin"})),
        patch.object(mod, "active_exam_assignment_references", lambda *_a, **_kw: []),
    ):
        return asyncio.run(mod.admin_hard_delete_listening_test("t-1", authorization="Bearer tok"))


def test_hard_delete_policy_block_returns_409_and_keeps_all_audio():
    db = _FakeDB(delete_error=Exception("violates trigger trg_mock_paper_policy"))
    with pytest.raises(HTTPException) as err:
        _run_delete(db)
    assert err.value.status_code == 409
    assert err.value.detail == "Đề đã có người làm nên không xoá hẳn được. Hãy lưu trữ đề. Tệp nghe vẫn còn nguyên."
    assert "trg_mock_paper_policy" not in str(err.value.detail)
    assert db.removed_paths == []
    assert [e for e in db.events if e[0] == "storage_remove"] == []


@pytest.mark.parametrize(("reason", "status", "says_archive"), [
    ("history_preservation", 409, True),
    ("protected_dependency", 409, False),
    ("verification_unavailable", 503, False),
])
def test_hard_delete_policy_block_names_the_actual_reason(reason, status, says_archive):
    error = Exception('mock_paper_policy:{"reason": "%s", "operation": "delete"}' % reason)
    db = _FakeDB(delete_error=error)
    with pytest.raises(HTTPException) as err:
        _run_delete(db)
    assert err.value.status_code == status
    assert ("lưu trữ" in err.value.detail) is says_archive
    assert ("có người làm nên" in err.value.detail) is says_archive
    assert "Tệp nghe vẫn còn nguyên." in err.value.detail
    assert reason not in err.value.detail
    assert db.removed_paths == []


def test_hard_delete_other_db_error_keeps_all_audio():
    db = _FakeDB(delete_error=RuntimeError("connection reset"))
    with pytest.raises(RuntimeError, match="connection reset"):
        _run_delete(db)
    assert db.removed_paths == []


def test_hard_delete_empty_row_returns_404_and_keeps_all_audio():
    db = _FakeDB(delete_returns_empty=True)
    with pytest.raises(HTTPException) as err:
        _run_delete(db)
    assert err.value.status_code == 404
    assert db.removed_paths == []


def test_hard_delete_removes_audio_strictly_after_db_delete():
    db = _FakeDB()
    res = _run_delete(db)
    assert res["deleted"] is True
    assert db.events[0] == ("db_delete", "listening_tests")
    assert set(db.removed_paths) == {"audio/full.mp3", "audio/assembled.mp3", "audio/s1.mp3"}
    assert res["cascade_count"]["storage_files_removed"] == 3
    assert res["cascade_count"]["storage_files_failed"] == []


def test_hard_delete_keeps_shared_paths_and_handles_ref_check_error():
    db_shared = _FakeDB(
        other_tests=[{"id": "t-2", "full_audio_storage_path": "audio/full.mp3", "assembled_audio_storage_path": None}],
        other_content=[{"id": "c-2", "test_id": "t-2", "audio_storage_path": "audio/s1.mp3"}],
    )
    res_shared = _run_delete(db_shared)
    assert db_shared.removed_paths == ["audio/assembled.mp3"]
    assert res_shared["cascade_count"]["storage_files_removed"] == 1

    db_err = _FakeDB(ref_check_error=RuntimeError("read failed"))
    res_err = _run_delete(db_err)
    assert db_err.removed_paths == []
    assert res_err["cascade_count"]["storage_files_removed"] == 0


def test_hard_delete_keeps_audio_used_by_library_content_without_a_test():
    db = _FakeDB(other_content=[{"id": "c-lib", "test_id": None, "audio_storage_path": "audio/full.mp3"}])
    res = _run_delete(db)
    assert res["deleted"] is True
    assert set(db.removed_paths) == {"audio/assembled.mp3", "audio/s1.mp3"}


def test_hard_delete_reports_storage_remove_failures_without_failing_response():
    db = _FakeDB(storage_fail_paths={"audio/s1.mp3"})
    res = _run_delete(db)
    assert res["deleted"] is True
    assert res["cascade_count"]["storage_files_removed"] == 2
    assert res["cascade_count"]["storage_files_failed"] == ["audio/s1.mp3"]


def test_hard_delete_package_child_immutable_keeps_all_audio():
    class _Mig295Error(Exception):
        code = "55000"

    db = _FakeDB(delete_error=_Mig295Error("listening_package_child_immutable"))
    with pytest.raises(HTTPException) as err:
        _run_delete(db)
    assert err.value.status_code == 409
    assert "gói nội dung" in str(err.value.detail)
    assert db.removed_paths == []
    assert [e for e in db.events if e[0] == "storage_remove"] == []
