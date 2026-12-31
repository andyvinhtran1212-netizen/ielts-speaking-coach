"""Unit tests for 1168 / D-1526: pre-generated UUID + single readback on lost insert reply."""
from __future__ import annotations

import logging
from types import SimpleNamespace
from uuid import UUID

from fastapi import HTTPException
import pytest

from services import essay_service as svc


class _Query:
    def __init__(self, table: str, db: _FakeDB):
        self._table = table
        self._db = db
        self._op: str | None = None
        self._payload: dict | None = None
        self._eqs: list[tuple[str, object]] = []
        self._limit: int | None = None

    def select(self, *_args, **_kwargs):
        self._op = "select"
        return self

    def insert(self, payload: dict):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def delete(self):
        self._op = "delete"
        return self

    def eq(self, col, val):
        self._eqs.append((col, val))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        self._db.ops.append((self._table, self._op, dict(self._payload) if self._payload else None))
        mode = self._db.modes.get(self._table, "ok")

        if self._op == "delete":
            raise AssertionError(f"1168 forbids deleting rows from {self._table}")

        if self._op == "insert":
            assert self._payload is not None
            if mode in ("ok", "commit_then_raise", "commit_then_empty", "commit_then_raise_readback_fail"):
                self._db.tables.setdefault(self._table, []).append(dict(self._payload))
                if mode in ("commit_then_raise", "commit_then_raise_readback_fail"):
                    raise RuntimeError("connection reset after commit")
                if mode == "commit_then_empty":
                    return SimpleNamespace(data=[])
                return SimpleNamespace(data=[dict(self._payload)])
            if mode in ("reject", "reject_readback_fail"):
                raise RuntimeError("insert rejected before commit")
            raise AssertionError(f"unknown mode {mode}")

        if self._op == "select":
            if mode in ("commit_then_raise_readback_fail", "reject_readback_fail"):
                raise RuntimeError("readback connection failed")
            rows = [dict(r) for r in self._db.tables.get(self._table, [])]
            for col, val in self._eqs:
                rows = [r for r in rows if r.get(col) == val]
            if self._limit is not None:
                rows = rows[:self._limit]
            return SimpleNamespace(data=rows)

        raise AssertionError(f"unexpected op {self._op}")


class _FakeDB:
    def __init__(self, modes: dict[str, str] | None = None):
        self.modes = modes or {}
        self.tables: dict[str, list[dict]] = {}
        self.ops: list[tuple[str, str | None, dict | None]] = []

    def table(self, name: str) -> _Query:
        return _Query(name, self)


def _essay_data() -> dict:
    return {
        "student_id": "stu-1",
        "task_type": "task2",
        "prompt_text": "Some prompt",
        "essay_text": "Some essay text here.",
        "analysis_level": 2,
    }


def _install(monkeypatch, db: _FakeDB) -> list[str]:
    mutations: list[str] = []
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(svc, "_ensure_student_exists", lambda _sid: None)
    monkeypatch.setattr(svc, "note_writing_mutation", lambda eid: mutations.append(eid))
    return mutations


@pytest.mark.parametrize("mode", ["commit_then_raise", "commit_then_empty"])
def test_create_essay_lost_reply_reads_back_same_id_and_creates_single_essay_and_job(monkeypatch, mode):
    db = _FakeDB({"writing_essays": mode, "writing_jobs": "ok"})
    mutations = _install(monkeypatch, db)

    out = svc.create_essay_row_only(data=_essay_data(), admin_id="admin-1")
    essay_id = out["essay_id"]
    UUID(essay_id)  # valid UUID
    assert len(db.tables["writing_essays"]) == 1
    assert db.tables["writing_essays"][0]["id"] == essay_id

    job = svc.schedule_grading_job(essay_id=essay_id, analysis_level=2)
    assert len(db.tables["writing_jobs"]) == 1
    assert db.tables["writing_jobs"][0]["essay_id"] == essay_id
    assert db.tables["writing_jobs"][0]["id"] == job["job_id"]
    assert mutations == [essay_id]
    assert not any(op == "delete" for _, op, _ in db.ops)


def test_create_essay_rejected_returns_500_with_no_row_and_retry_creates_one(monkeypatch):
    db = _FakeDB({"writing_essays": "reject"})
    _install(monkeypatch, db)

    with pytest.raises(HTTPException) as exc_info:
        svc.create_essay_row_only(data=_essay_data(), admin_id="admin-1")
    assert exc_info.value.status_code == 500
    assert db.tables.get("writing_essays", []) == []

    # Retry succeeds and produces exactly 1 essay
    db.modes["writing_essays"] = "ok"
    out = svc.create_essay_row_only(data=_essay_data(), admin_id="admin-1")
    assert len(db.tables["writing_essays"]) == 1
    assert db.tables["writing_essays"][0]["id"] == out["essay_id"]


def test_create_essay_readback_failure_logs_essay_id_returns_500_and_never_deletes(monkeypatch, caplog):
    db = _FakeDB({"writing_essays": "commit_then_raise_readback_fail"})
    _install(monkeypatch, db)

    with caplog.at_level(logging.ERROR):
        with pytest.raises(HTTPException) as exc_info:
            svc.create_essay_row_only(data=_essay_data(), admin_id="admin-1")

    assert exc_info.value.status_code == 500
    inserted_id = db.tables["writing_essays"][0]["id"]
    assert inserted_id in caplog.text
    assert [op for t, op, _ in db.ops if t == "writing_essays"] == ["insert", "select"]


@pytest.mark.parametrize("mode", ["commit_then_raise", "commit_then_empty"])
def test_schedule_grading_job_lost_reply_reads_back_same_id(monkeypatch, mode):
    db = _FakeDB({"writing_jobs": mode})
    mutations = _install(monkeypatch, db)

    out = svc.schedule_grading_job(essay_id="essay-1", analysis_level=2)
    job_id = out["job_id"]
    UUID(job_id)
    assert len(db.tables["writing_jobs"]) == 1
    assert db.tables["writing_jobs"][0]["id"] == job_id
    assert mutations == ["essay-1"]
    assert not any(op == "delete" for _, op, _ in db.ops)


def test_schedule_grading_job_rejected_and_readback_error_raise_500_without_delete(monkeypatch, caplog):
    db = _FakeDB({"writing_jobs": "reject"})
    _install(monkeypatch, db)
    with pytest.raises(HTTPException) as exc_info:
        svc.schedule_grading_job(essay_id="essay-1", analysis_level=2)
    assert exc_info.value.status_code == 500
    assert db.tables.get("writing_jobs", []) == []

    caplog.clear()
    db2 = _FakeDB({"writing_jobs": "commit_then_raise_readback_fail"})
    _install(monkeypatch, db2)
    with caplog.at_level(logging.ERROR):
        with pytest.raises(HTTPException) as exc_info2:
            svc.schedule_grading_job(essay_id="essay-1", analysis_level=2)
    assert exc_info2.value.status_code == 500
    job_id = db2.tables["writing_jobs"][0]["id"]
    assert job_id in caplog.text
    assert [op for t, op, _ in db2.ops if t == "writing_jobs"] == ["insert", "select"]


def test_normal_happy_path_sends_id_with_zero_extra_reads(monkeypatch):
    db = _FakeDB({"writing_essays": "ok", "writing_jobs": "ok"})
    _install(monkeypatch, db)

    eout = svc.create_essay_row_only(data=_essay_data(), admin_id="admin-1")
    jout = svc.schedule_grading_job(essay_id=eout["essay_id"], analysis_level=2)

    assert [op for _, op, _ in db.ops] == ["insert", "insert"]
    essay_payload = db.ops[0][2]
    job_payload = db.ops[1][2]
    assert essay_payload is not None and essay_payload["id"] == eout["essay_id"]
    assert job_payload is not None and job_payload["id"] == jout["job_id"]
    assert UUID(essay_payload["id"]) and UUID(job_payload["id"])
