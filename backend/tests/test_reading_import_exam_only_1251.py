"""Mục 1251 (D-1647, READING-IMPORT-EXAM-ONLY-1) behavioral tests.

TESTPOLICY-0057 compliant: zero source-reading regex assertions.
"""
from __future__ import annotations

import asyncio
import io
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from starlette.datastructures import UploadFile

from routers import admin_reading as ar
from routers import reading_student as rs
from scripts import import_ilr_rdg_001, import_reading_drills

ADMIN = {"id": "admin-1251"}
DEFAULT_WARN = "Đề chỉ dùng trong kỳ thi vì yêu cầu không nói đưa ra thư viện."


class _Parsed:
    test_id = "RDG-1251"
    title = "Test 1251"
    time_limit_minutes_explicit = False
    passages: list = []
    warnings: list = []

    def as_preview(self) -> dict:
        return {
            "content_type": "reading_full_test",
            "library": "l3_test",
            "test_id": self.test_id,
            "title": self.title,
            "time_limit_minutes": 60,
        }


def _plan(status: str = "published") -> dict:
    return {
        "test_row": {
            "test_id": "RDG-1251",
            "title": "Test 1251",
            "status": status,
            "time_limit_minutes": 60,
        },
        "passage_rows": [
            {"slug": "p1", "title": "P1"},
            {"slug": "p2", "title": "P2"},
        ],
        "passage_questions": [
            ("p1", [{"q_num": 1, "prompt": "Q1"}]),
            ("p2", [{"q_num": 2, "prompt": "Q2"}]),
        ],
    }


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, object]] = []

    def select(self, _cols: str = "*"):
        self.op = "select"
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = dict(payload)
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = dict(payload)
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col: str, val):
        self.filters.append((col, val))
        return self

    def is_(self, col: str, val):
        self.filters.append((col, None if val == "null" else val))
        return self

    def limit(self, _n: int):
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeDB:
    def __init__(
        self,
        *,
        existing_row: dict | None = None,
        fail_passage_slug: str | None = None,
        fail_question_slug: str | None = None,
        fail_open_mode: str | None = None,
    ):
        self.tests: list[dict] = [dict(existing_row)] if existing_row else []
        self.passages: list[dict] = []
        self.questions: dict[str, list[dict]] = {}
        self.events: list[tuple[str, str, dict | None]] = []
        self.insert_payloads: list[dict] = []
        self.update_payloads: list[dict] = []
        self.fail_passage_slug = fail_passage_slug
        self.fail_question_slug = fail_question_slug
        self.fail_open_mode = fail_open_mode

    def table(self, name: str):
        return _Query(self, name)

    def _f(self, q: _Query, col: str):
        for c, v in q.filters:
            if c == col:
                return v
        return None

    def execute(self, q: _Query):
        if q.table == "reading_tests":
            if q.op == "select":
                rows = [
                    dict(t) for t in self.tests
                    if all(t.get(c) == v for c, v in q.filters)
                ]
                return SimpleNamespace(data=rows)
            if q.op == "insert":
                row = {"id": "t-uuid-1251", **dict(q.payload)}
                self.tests.append(row)
                self.insert_payloads.append(dict(q.payload))
                self.events.append(("test", "insert", dict(q.payload)))
                return SimpleNamespace(data=[dict(row)])
            if q.op == "update":
                self.update_payloads.append(dict(q.payload))
                if q.payload == {"is_public": True, "exam_only": False}:
                    self.events.append(("test", "open_library", dict(q.payload)))
                    if self.fail_open_mode == "raise":
                        raise RuntimeError("trigger blocked")
                    if self.fail_open_mode == "empty":
                        return SimpleNamespace(data=[])
                else:
                    self.events.append(("test", "update", dict(q.payload)))
                matched = []
                for t in self.tests:
                    if all(t.get(c) == v for c, v in q.filters):
                        t.update(q.payload)
                        matched.append(dict(t))
                return SimpleNamespace(data=matched)
        if q.table == "reading_passages":
            if q.op == "select":
                return SimpleNamespace(
                    data=[
                        dict(p) for p in self.passages
                        if all(p.get(c) == v for c, v in q.filters)
                    ]
                )
            if q.op == "insert":
                slug = q.payload["slug"]
                if slug == self.fail_passage_slug:
                    raise RuntimeError("passage boom")
                row = {"id": f"pid-{slug}", **dict(q.payload)}
                self.passages.append(row)
                self.events.append(("passage", "insert", {"slug": slug}))
                return SimpleNamespace(data=[dict(row)])
            if q.op == "update":
                slug = q.payload["slug"]
                if slug == self.fail_passage_slug:
                    raise RuntimeError("passage boom")
                matched = [p for p in self.passages if all(p.get(c) == v for c, v in q.filters)]
                for p in matched:
                    p.update(q.payload)
                self.events.append(("passage", "update", {"slug": slug}))
                return SimpleNamespace(data=[dict(p) for p in matched])
            if q.op == "delete":
                pid = self._f(q, "id")
                self.passages = [p for p in self.passages if p["id"] != pid]
                return SimpleNamespace(data=[])
        raise AssertionError(f"Unexpected DB call: {q.table} {q.op}")


def _wire(monkeypatch, db: _FakeDB, *, status: str = "published"):
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(ar, "validate_reading_test", lambda _p: [])
    monkeypatch.setattr(ar, "build_reading_test_payloads", lambda _p: _plan(status))
    monkeypatch.setattr(ar, "_l3_slug_preflight", lambda _tid, _slugs: (None, []))
    monkeypatch.setattr(ar, "_count_active_reading_attempts", lambda _tid: 0)
    monkeypatch.setattr(ar, "_fetch_passage_question_rows", lambda _pid: [])
    monkeypatch.setattr(ar, "_extract_question_images", lambda _rows: {})
    monkeypatch.setattr(ar, "_restore_question_images", lambda *_a: None)
    monkeypatch.setattr(ar, "_reading_test_dup_warnings", lambda _p: [])

    def _replace(_tid, pid, q_rows, _prev):
        if db.fail_question_slug and pid == f"pid-{db.fail_question_slug}":
            raise RuntimeError("questions boom")
        db.questions[pid] = list(q_rows)
        db.events.append(("questions", "replace", {"passage_id": pid}))

    monkeypatch.setattr(ar, "_replace_passage_questions", _replace)


def _upload(filename: str, text: str) -> UploadFile:
    return UploadFile(filename=filename, file=io.BytesIO(text.encode("utf-8")))


def test_commit_l3_parsed_requires_audience_and_rejects_invalid():
    with pytest.raises(TypeError):
        asyncio.run(ar._commit_l3_parsed(_Parsed(), True, ADMIN))  # type: ignore[call-arg]
    with pytest.raises(ValueError, match="audience"):
        asyncio.run(ar._commit_l3_parsed(_Parsed(), True, ADMIN, audience="public"))


def test_both_scripts_pass_audience_library(monkeypatch):
    seen: list[str] = []

    async def fake_commit(parsed, **kwargs):
        seen.append(kwargs.get("audience"))
        return {"committed_id": None, "action": "created", "validation_errors": []}

    monkeypatch.setitem(sys.modules, "routers.admin_reading", SimpleNamespace(_commit_l3_parsed=fake_commit))
    monkeypatch.setattr(import_reading_drills, "_parse", lambda _b, _t, published=True: _Parsed())
    monkeypatch.setattr(import_reading_drills, "validate_reading_test", lambda _p: [])
    monkeypatch.setattr(import_ilr_rdg_001, "_parse", lambda: _Parsed())

    asyncio.run(import_reading_drills.commit(Path("/unused"), ["TFNG"]))
    asyncio.run(import_ilr_rdg_001.commit())
    assert seen == ["library", "library"]


def test_single_import_api_omitted_audience_defaults_exam_only_and_warns(monkeypatch):
    db = _FakeDB()
    _wire(monkeypatch, db, status="published")
    monkeypatch.setattr(ar, "_split_frontmatter", lambda _t: ({"content_type": "reading_full_test"}, ""))
    monkeypatch.setattr(ar, "parse_reading_test", lambda _t: _Parsed())

    res = asyncio.run(ar.import_reading_content(
        file=_upload("test.md", "---\ncontent_type: reading_full_test\n---\n"),
        dry_run=False,
        audience=None,
        authorization="Bearer test",
    ))

    assert db.insert_payloads[0]["status"] == "draft"
    assert db.insert_payloads[0]["is_public"] is False
    assert db.insert_payloads[0]["exam_only"] is True
    assert db.tests[0]["status"] == "published"
    assert db.tests[0]["is_public"] is False
    assert db.tests[0]["exam_only"] is True
    assert res["status"] == "published"
    assert res["is_public"] is False
    assert res["exam_only"] is True
    assert DEFAULT_WARN in res["warnings"]
    assert "_audience_applied" not in res
    assert rs._test_is_public(db.tests[0]) is False


def test_bundle_import_api_library_inserts_closed_and_opens_last(monkeypatch):
    db = _FakeDB()
    _wire(monkeypatch, db, status="published")
    monkeypatch.setattr(
        "services.reading_prose_import.build_parsed_reading_test_from_prose",
        lambda *_a, **_k: _Parsed(),
    )

    res = asyncio.run(ar.import_reading_test_bundle(
        test_file=_upload("test.md", "# T"),
        solution_file=_upload("sol.md", "# S"),
        dry_run=False,
        published=True,
        mini=False,
        audience="library",
        authorization="Bearer test",
    ))

    # Inserted closed first even when audience="library".
    assert db.insert_payloads[0]["status"] == "draft"
    assert db.insert_payloads[0]["is_public"] is False
    assert db.insert_payloads[0]["exam_only"] is True
    # Opened strictly AFTER all questions were replaced.
    q_indices = [i for i, (tbl, op, _) in enumerate(db.events) if tbl == "questions" and op == "replace"]
    open_indices = [i for i, (tbl, op, _) in enumerate(db.events) if tbl == "test" and op == "open_library"]
    assert q_indices and open_indices and max(q_indices) < min(open_indices)
    assert db.tests[0]["status"] == "published"
    assert db.tests[0]["is_public"] is True
    assert db.tests[0]["exam_only"] is False
    assert res["is_public"] is True
    assert res["exam_only"] is False
    assert DEFAULT_WARN not in res["warnings"]
    assert rs._test_is_public(db.tests[0]) is True


def test_bundle_import_api_omitted_audience_defaults_exam_only_and_warns(monkeypatch):
    db = _FakeDB()
    _wire(monkeypatch, db, status="published")
    monkeypatch.setattr(
        "services.reading_prose_import.build_parsed_reading_test_from_prose",
        lambda *_a, **_k: _Parsed(),
    )

    res = asyncio.run(ar.import_reading_test_bundle(
        test_file=_upload("test.md", "# T"),
        solution_file=_upload("sol.md", "# S"),
        dry_run=False,
        published=True,
        mini=False,
        audience=None,
        authorization="Bearer test",
    ))

    assert db.tests[0]["is_public"] is False
    assert db.tests[0]["exam_only"] is True
    assert DEFAULT_WARN in res["warnings"]


def test_mid_import_failure_with_library_never_exposes_test(monkeypatch):
    db = _FakeDB(fail_question_slug="p2")
    _wire(monkeypatch, db, status="published")

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(_Parsed(), False, ADMIN, audience="library"))

    assert exc.value.status_code == 500
    assert db.tests[0]["status"] == "draft"
    assert db.tests[0]["is_public"] is False
    assert db.tests[0]["exam_only"] is True
    assert all(not p.get("is_public") for p in db.update_payloads)


@pytest.mark.parametrize("fail_mode", ["raise", "empty"])
def test_open_for_library_failure_keeps_closed_and_warns(monkeypatch, fail_mode):
    db = _FakeDB(fail_open_mode=fail_mode)
    _wire(monkeypatch, db, status="published")

    res = asyncio.run(ar._commit_l3_parsed(_Parsed(), False, ADMIN, audience="library"))

    assert db.tests[0]["status"] == "published"
    assert db.tests[0]["is_public"] is False
    assert db.tests[0]["exam_only"] is True
    assert res["is_public"] is False
    assert res["exam_only"] is True
    assert any("đã lưu, chưa mở" in w.lower() for w in res["warnings"])


@pytest.mark.parametrize(
    ("existing_public", "existing_exam_only", "req_audience"),
    [
        (False, True, "library"),
        (True, False, "exam_only"),
    ],
)
def test_reimport_published_preserves_status_and_visibility(
    monkeypatch, existing_public, existing_exam_only, req_audience,
):
    db = _FakeDB(existing_row={
        "id": "t-uuid-1251",
        "test_id": "RDG-1251",
        "status": "published",
        "is_public": existing_public,
        "exam_only": existing_exam_only,
        "time_limit_minutes": 60,
    })
    # published=False in single-file re-import must NOT pull published test to draft.
    _wire(monkeypatch, db, status="draft")

    res = asyncio.run(ar._commit_l3_parsed(_Parsed(), False, ADMIN, audience=req_audience))

    assert db.tests[0]["status"] == "published"
    assert db.tests[0]["is_public"] is existing_public
    assert db.tests[0]["exam_only"] is existing_exam_only
    assert res["status"] == "published"
    assert res["is_public"] is existing_public
    assert res["exam_only"] is existing_exam_only
    for payload in db.update_payloads:
        assert "status" not in payload
        assert "is_public" not in payload
        assert "exam_only" not in payload


def test_reimport_draft_follows_audience_choice_and_opens_last(monkeypatch):
    db = _FakeDB(existing_row={
        "id": "t-uuid-1251",
        "test_id": "RDG-1251",
        "status": "draft",
        "is_public": False,
        "exam_only": True,
        "time_limit_minutes": 60,
    })
    _wire(monkeypatch, db, status="published")

    res = asyncio.run(ar._commit_l3_parsed(_Parsed(), False, ADMIN, audience="library"))

    assert db.update_payloads[0]["status"] == "draft"
    assert db.update_payloads[0]["is_public"] is False
    assert db.update_payloads[0]["exam_only"] is True
    assert db.tests[0]["status"] == "published"
    assert db.tests[0]["is_public"] is True
    assert db.tests[0]["exam_only"] is False
    assert res["is_public"] is True
    assert res["exam_only"] is False


def test_dry_run_surfaces_existing_test_visibility(monkeypatch):
    db_existing = _FakeDB(existing_row={
        "id": "t-uuid-1251",
        "test_id": "RDG-1251",
        "status": "published",
        "is_public": False,
        "exam_only": True,
        "time_limit_minutes": 60,
    })
    _wire(monkeypatch, db_existing)
    out_existing = asyncio.run(ar._commit_l3_parsed(_Parsed(), True, ADMIN, audience="exam_only"))
    assert out_existing["existing_test"] == {
        "id": "t-uuid-1251",
        "status": "published",
        "is_public": False,
        "exam_only": True,
    }

    db_new = _FakeDB()
    _wire(monkeypatch, db_new)
    out_new = asyncio.run(ar._commit_l3_parsed(_Parsed(), True, ADMIN, audience="exam_only"))
    assert out_new["existing_test"] is None


def test_l1_import_untouched_and_no_default_audience_warning(monkeypatch):
    db = _FakeDB()
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "require_admin", AsyncMock(return_value=ADMIN))
    monkeypatch.setattr(ar, "_split_frontmatter", lambda _t: ({"content_type": "reading_passage_l1"}, "Body"))
    monkeypatch.setattr(ar, "parse_reading_passage", lambda _t: SimpleNamespace(
        slug="l1-slug", title="L1", questions=[], image_url=None, as_preview=lambda: {"content_type": "reading_passage_l1"},
    ))
    monkeypatch.setattr(ar, "validate_reading_passage", lambda _p: [])
    monkeypatch.setattr(ar, "_reading_passage_dup_warnings", lambda _p: [])

    res = asyncio.run(ar.import_reading_content(
        file=_upload("l1.md", "---\ncontent_type: reading_passage_l1\n---\nBody"),
        dry_run=True,
        audience=None,
        authorization="Bearer test",
    ))
    assert DEFAULT_WARN not in res["warnings"]
    assert "existing_test" not in res
