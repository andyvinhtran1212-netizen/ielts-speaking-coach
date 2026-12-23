"""Mục 730 (D-867, READING-IMPORT-ARCHIVED-409-1) behavioral tests."""

from __future__ import annotations

import asyncio
import io
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, UploadFile

from routers import admin_reading as ar
from services import reading_prose_import

ADMIN = {"id": "admin-730"}


class _Parsed:
    test_id = "RDG-730"
    time_limit_minutes_explicit = False
    passages = []

    def as_preview(self) -> dict:
        return {"test_id": self.test_id, "time_limit_minutes": 60}


def _plan() -> dict:
    return {
        "test_row": {"test_id": "RDG-730", "title": "Test 730", "status": "published", "time_limit_minutes": 60},
        "passage_rows": [{"slug": "p1", "title": "P1"}],
        "passage_questions": [("p1", [{"q_num": 1, "prompt": "Q1"}])],
    }


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.cols = ""

    def select(self, cols: str = "*"):
        self.op = "select"
        self.cols = cols
        return self

    def insert(self, payload, **_k):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload, **_k):
        self.op = "update"
        self.payload = payload
        return self

    def upsert(self, payload, **_k):
        self.op = "upsert"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, _n: int):
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeDB:
    def __init__(
        self,
        *,
        status: str | None = "archived",
        replacement: str | None = None,
        fail_status_read: bool = False,
        fail_ledger_read: bool = False,
    ):
        self.status = status
        self.replacement = replacement
        self.fail_status_read = fail_status_read
        self.fail_ledger_read = fail_ledger_read
        self.writes: list[tuple[str, str]] = []

    def table(self, name: str):
        return _FakeQuery(self, name)

    def execute(self, q: _FakeQuery):
        if q.op in ("insert", "update", "upsert", "delete"):
            self.writes.append((q.table, q.op))
            if q.table == "reading_passages":
                return SimpleNamespace(data=[{"id": "pid-1"}])
            if q.table == "reading_tests":
                return SimpleNamespace(data=[{"id": "tid-1"}])
            return SimpleNamespace(data=[])
        if q.table == "reading_tests":
            if self.fail_status_read:
                raise RuntimeError("status read boom")
            if self.status is None:
                return SimpleNamespace(data=[])
            return SimpleNamespace(data=[{"id": "tid-1", "test_id": "RDG-730", "status": self.status, "time_limit_minutes": 60}])
        if q.table == "mock_correction_release_events":
            if self.fail_ledger_read:
                raise RuntimeError("ledger read boom")
            if self.replacement:
                return SimpleNamespace(data=[{"new_state": {"thay_bang": self.replacement}}])
            return SimpleNamespace(data=[])
        if q.table == "reading_passages":
            return SimpleNamespace(data=[])
        return SimpleNamespace(data=[])


def _wire(monkeypatch, db: _FakeDB):
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(ar, "parse_reading_test", lambda _text: _Parsed())
    monkeypatch.setattr(reading_prose_import, "build_parsed_reading_test_from_prose", lambda *_a, **_k: _Parsed())
    monkeypatch.setattr(ar, "validate_reading_test", lambda _p: [])
    monkeypatch.setattr(ar, "build_reading_test_payloads", lambda _p: _plan())
    monkeypatch.setattr(ar, "_l3_slug_preflight", lambda *_a: (None, []))
    monkeypatch.setattr(ar, "_count_active_reading_attempts", lambda _tid: 0)
    monkeypatch.setattr(ar, "_fetch_passage_question_rows", lambda _pid: [])
    monkeypatch.setattr(ar, "_restore_passage_questions", lambda *_a: None)
    monkeypatch.setattr(ar, "_reading_test_dup_warnings", lambda _p: [])


_L3_MD = "---\ncontent_type: reading_full_test\n---\nbody"


def _upload(name: str, text: str = _L3_MD) -> UploadFile:
    return UploadFile(filename=name, file=io.BytesIO(text.encode("utf-8")))


def test_both_routes_block_archived_test_with_409_and_zero_writes(monkeypatch):
    db = _FakeDB(status="archived", replacement="RDG-730-NEW")
    _wire(monkeypatch, db)
    expected = "Mã này là bản đã cất. Hãy dùng mã khác, hoặc nhập vào bản đang dùng: RDG-730-NEW."

    with pytest.raises(HTTPException) as exc1:
        asyncio.run(ar.import_reading_content(
            file=_upload("test.md"),
            dry_run=False,
            authorization="Bearer t",
        ))
    assert exc1.value.status_code == 409
    assert exc1.value.detail == expected

    with pytest.raises(HTTPException) as exc2:
        asyncio.run(ar.import_reading_test_bundle(
            test_file=_upload("t.md"),
            solution_file=_upload("s.md"),
            dry_run=False,
            published=True,
            mini=False,
            authorization="Bearer t",
        ))
    assert exc2.value.status_code == 409
    assert exc2.value.detail == expected
    assert db.writes == []


def test_archived_without_ledger_or_on_ledger_error_drops_replacement_clause(monkeypatch):
    for fail_ledger in (False, True):
        db = _FakeDB(status="archived", replacement=None, fail_ledger_read=fail_ledger)
        _wire(monkeypatch, db)
        with pytest.raises(HTTPException) as exc:
            asyncio.run(ar.import_reading_content(
                file=_upload("test.md"),
                dry_run=False,
                authorization="Bearer t",
            ))
        assert exc.value.status_code == 409
        assert exc.value.detail == "Mã này là bản đã cất. Hãy dùng mã khác."
        assert db.writes == []


def test_status_read_failure_returns_500_and_writes_nothing(monkeypatch):
    db = _FakeDB(status="archived", fail_status_read=True)
    _wire(monkeypatch, db)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar.import_reading_content(
            file=_upload("test.md"),
            dry_run=False,
            authorization="Bearer t",
        ))
    assert exc.value.status_code == 500
    assert db.writes == []


def test_dry_run_on_archived_adds_warning_without_errors_or_writes(monkeypatch):
    db = _FakeDB(status="archived", replacement="RDG-730-V2")
    _wire(monkeypatch, db)
    res = asyncio.run(ar.import_reading_content(
        file=_upload("test.md"),
        dry_run=True,
        authorization="Bearer t",
    ))
    assert res["validation_errors"] == []
    assert "Mã này là bản đã cất. Hãy dùng mã khác, hoặc nhập vào bản đang dùng: RDG-730-V2." in res["warnings"]
    assert db.writes == []


@pytest.mark.parametrize("status", ["published", "draft"])
def test_published_and_draft_reimport_succeed_as_before(monkeypatch, status):
    db = _FakeDB(status=status)
    _wire(monkeypatch, db)
    res = asyncio.run(ar.import_reading_content(
        file=_upload("test.md"),
        dry_run=False,
        authorization="Bearer t",
    ))
    assert res["action"] == "updated"
    assert ("reading_tests", "update") in db.writes
