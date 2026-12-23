"""Mục 730 (D-867, READING-IMPORT-ARCHIVED-409-1) behavioral tests."""

from __future__ import annotations

import asyncio
import io
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, UploadFile

from routers import admin_reading as ar
from services import content_duplicate_check as dup
from services import reading_prose_import

ADMIN = {"id": "admin-730"}
OLD_UUID = "73000000-0000-4000-8000-000000000001"
NEW_UUID = "73000000-0000-4000-8000-000000000002"
_L3_MD = "---\ncontent_type: reading_full_test\n---\nbody"


class _Parsed:
    test_id = "RDG-730"
    title = "Reading 730"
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
        self.filters: list[tuple[str, object]] = []
        self.limit_n: int | None = None
        self.range_slice: tuple[int, int] | None = None

    def select(self, *_a, **_k):
        self.op = "select"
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

    def eq(self, col: str, val):
        self.filters.append((col, val))
        return self

    def like(self, col: str, pattern: str):
        self.filters.append(("__like__", (col, pattern)))
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, start: int, end: int):
        self.range_slice = (start, end)
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeDB:
    def __init__(
        self,
        *,
        tests: list[dict] | None = None,
        events: list[dict] | None = None,
        fail_status_read: bool = False,
        fail_ledger_read: bool = False,
    ):
        self.tables = {
            "reading_tests": [dict(r) for r in (tests or [])],
            "mock_correction_release_events": [dict(r) for r in (events or [])],
            "reading_passages": [],
        }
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
                return SimpleNamespace(data=[{"id": OLD_UUID}])
            return SimpleNamespace(data=[])
        if q.table == "reading_tests" and self.fail_status_read:
            raise RuntimeError("status read boom")
        if q.table == "mock_correction_release_events" and self.fail_ledger_read:
            raise RuntimeError("ledger read boom")
        rows = [
            dict(r) for r in self.tables.get(q.table, [])
            if all(
                (str(r.get(val[0]) or "").startswith(str(val[1]).rstrip("%")) if col == "__like__" else r.get(col) == val)
                for col, val in q.filters
            )
        ]
        if q.range_slice is not None:
            s, e = q.range_slice
            rows = rows[s:e + 1]
        elif q.limit_n is not None:
            rows = rows[:q.limit_n]
        return SimpleNamespace(data=rows)


def _wire(monkeypatch, db: _FakeDB, *, mock_dup: bool = True):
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
    if mock_dup:
        monkeypatch.setattr(ar, "_reading_test_dup_warnings", lambda _p: [])


def _upload(name: str, text: str = _L3_MD) -> UploadFile:
    return UploadFile(filename=name, file=io.BytesIO(text.encode("utf-8")))


def _archived_db(*, with_replacement: bool = True, fail_ledger: bool = False) -> _FakeDB:
    tests = [
        {"id": OLD_UUID, "test_id": "RDG-730", "title": "Old", "status": "archived", "time_limit_minutes": 60},
    ]
    events = []
    if with_replacement:
        tests.append({"id": NEW_UUID, "test_id": "RDG-730-NEW", "title": "New", "status": "published", "time_limit_minutes": 60})
        events.append({
            "scope_type": "reading_test",
            "scope_id": OLD_UUID,
            "action": "dup_cleanup_R",
            "new_state": {"thay_bang": NEW_UUID},
        })
    return _FakeDB(tests=tests, events=events, fail_ledger_read=fail_ledger)


def test_both_routes_block_archived_test_with_409_and_uuid_ledger_lookup(monkeypatch):
    db = _archived_db(with_replacement=True)
    _wire(monkeypatch, db)
    expected = "Mã này là bản đã cất. Hãy dùng mã khác, hoặc nhập vào bản đang dùng: RDG-730-NEW."

    with pytest.raises(HTTPException) as exc1:
        asyncio.run(ar.import_reading_content(file=_upload("test.md"), dry_run=False, authorization="Bearer t"))
    assert exc1.value.status_code == 409
    assert exc1.value.detail == expected

    with pytest.raises(HTTPException) as exc2:
        asyncio.run(ar.import_reading_test_bundle(
            test_file=_upload("t.md"), solution_file=_upload("s.md"),
            dry_run=False, published=True, mini=False, authorization="Bearer t",
        ))
    assert exc2.value.status_code == 409
    assert exc2.value.detail == expected
    assert db.writes == []


def test_archived_without_ledger_or_missing_replacement_or_ledger_error(monkeypatch):
    cases = [
        _archived_db(with_replacement=False),
        _archived_db(with_replacement=False, fail_ledger=True),
        _FakeDB(
            tests=[{"id": OLD_UUID, "test_id": "RDG-730", "status": "archived"}],
            events=[{"scope_type": "reading_test", "scope_id": OLD_UUID, "action": "dup_cleanup_R", "new_state": {"thay_bang": NEW_UUID}}],
        ),
    ]
    for db in cases:
        _wire(monkeypatch, db)
        with pytest.raises(HTTPException) as exc:
            asyncio.run(ar.import_reading_content(file=_upload("test.md"), dry_run=False, authorization="Bearer t"))
        assert exc.value.status_code == 409
        assert exc.value.detail == "Mã này là bản đã cất. Hãy dùng mã khác."
        assert db.writes == []


def test_status_read_failure_returns_500_on_commit_and_warns_on_dry_run(monkeypatch):
    db = _FakeDB(fail_status_read=True)
    _wire(monkeypatch, db)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar.import_reading_content(file=_upload("test.md"), dry_run=False, authorization="Bearer t"))
    assert exc.value.status_code == 500
    assert db.writes == []

    res = asyncio.run(ar.import_reading_content(file=_upload("test.md"), dry_run=True, authorization="Bearer t"))
    assert "Chưa kiểm được đề đã cất hay chưa." in res["warnings"]
    assert db.writes == []


def test_dry_run_on_archived_has_no_contradictory_overwrite_warning(monkeypatch):
    db = _archived_db(with_replacement=True)
    _wire(monkeypatch, db, mock_dup=False)

    res = asyncio.run(ar.import_reading_content(file=_upload("test.md"), dry_run=True, authorization="Bearer t"))
    assert res["validation_errors"] == []
    assert "Mã này là bản đã cất. Hãy dùng mã khác, hoặc nhập vào bản đang dùng: RDG-730-NEW." in res["warnings"]
    assert not any("ghi đè đề này" in w for w in res["warnings"]), res["warnings"]
    assert db.writes == []

    # Direct check on content_duplicate_check: published still warns overwrite; archived does not.
    _, pub_warnings = dup.check_reading_test_duplicates(
        _FakeDB(tests=[{"id": NEW_UUID, "test_id": "RDG-730-NEW", "title": "New", "status": "published"}]),
        test_id="RDG-730-NEW", title="Different", passages=[],
    )
    assert any("ghi đè đề này" in w for w in pub_warnings)

    _, arch_warnings = dup.check_reading_test_duplicates(
        _FakeDB(tests=[{"id": OLD_UUID, "test_id": "RDG-730", "title": "Old", "status": "archived"}]),
        test_id="RDG-730", title="Different", passages=[],
    )
    assert not any("ghi đè đề này" in w for w in arch_warnings)


@pytest.mark.parametrize("status", ["published", "draft"])
def test_published_and_draft_reimport_succeed_as_before(monkeypatch, status):
    db = _FakeDB(tests=[{"id": OLD_UUID, "test_id": "RDG-730", "status": status, "time_limit_minutes": 60}])
    # Mục 727 PR V2: published papers replace via fn_replace_content_version instead
    # of overwriting; pure drafts with 0 attempts/deps still update in place.
    def _rpc(name, params):
        class _Exec:
            def execute(self):
                if name == "fn_mock_paper_dependencies":
                    return SimpleNamespace(data=[])
                if name == "fn_replace_content_version":
                    return SimpleNamespace(data={
                        "old_code": "RDG-730-V1",
                        "new_version_no": 2,
                        "new_entity_id": params["p_new_entity_id"],
                    })
                return SimpleNamespace(data=[])
        return _Exec()
    db.rpc = _rpc
    _wire(monkeypatch, db)
    res = asyncio.run(ar.import_reading_content(file=_upload("test.md"), dry_run=False, authorization="Bearer t"))
    if status == "published":
        assert res["action"] == "replaced"
        assert res["replaced_id"] == OLD_UUID
    else:
        assert res["action"] == "updated"
        assert ("reading_tests", "update") in db.writes


def test_single_passage_archived_slug_returns_409_and_zero_writes(monkeypatch):
    class _ParsedPassage:
        content_type = "reading_passage_l1"
        library = "l1_vocab"
        slug = "arch-passage"
        title = "Archived Passage"
        body_markdown = "Body"
        image_url = None
        questions = []

        def as_preview(self) -> dict:
            return {"slug": self.slug, "title": self.title}

    db = _FakeDB()
    db.tables["reading_passages"] = [
        {"id": "p-arch", "slug": "arch-passage", "test_id": None, "status": "archived"},
    ]
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(ar, "parse_reading_passage", lambda _text: _ParsedPassage())
    monkeypatch.setattr(ar, "validate_reading_passage", lambda _p: [])
    monkeypatch.setattr(ar, "build_reading_passage_payload", lambda _p, slug: {"slug": slug, "title": "T"})

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar.import_reading_content(
            file=_upload("p.md", "---\ncontent_type: reading_passage_l1\n---\nbody"),
            dry_run=False,
            authorization="Bearer t",
        ))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Mã này là bài đã cất. Hãy dùng mã khác."
    assert db.writes == []


def test_single_passage_archived_slug_dry_run_warns_without_overwrite(monkeypatch):
    class _ParsedPassage:
        content_type = "reading_passage_l1"
        library = "l1_vocab"
        slug = "arch-passage"
        title = "Different Title"
        body_markdown = "Unique body text"
        image_url = None
        questions = []

        def as_preview(self) -> dict:
            return {"slug": self.slug, "title": self.title}

    db = _FakeDB()
    db.tables["reading_passages"] = [
        {"id": "p-arch", "slug": "arch-passage", "title": "Old", "body_markdown": "Old body", "test_id": None, "passage_order": None, "status": "archived"},
    ]
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(ar, "parse_reading_passage", lambda _text: _ParsedPassage())
    monkeypatch.setattr(ar, "validate_reading_passage", lambda _p: [])
    monkeypatch.setattr(ar, "build_reading_passage_payload", lambda _p, slug: {"slug": slug, "title": "T"})

    res = asyncio.run(ar.import_reading_content(
        file=_upload("p.md", "---\ncontent_type: reading_passage_l1\n---\nbody"),
        dry_run=True,
        authorization="Bearer t",
    ))
    assert res["validation_errors"] == []
    assert "Mã này là bài đã cất. Hãy dùng mã khác." in res["warnings"]
    assert not any("ghi đè bài này" in w for w in res["warnings"]), res["warnings"]
    assert db.writes == []
