"""Mục 698 (D-822, READING-IMPORT-PUBLISH-LAST-1) behavioral tests."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from routers import admin_reading as ar
from services.errors import safe_detail

ADMIN = {"id": "admin-698"}
NOTICE = "Đề đang ở bản nháp, chưa mở cho học viên. Nhập lại tệp này để hoàn tất."


class _Parsed:
    test_id = "RDG-698"
    time_limit_minutes_explicit = False

    def as_preview(self) -> dict:
        return {"test_id": self.test_id, "time_limit_minutes": 60}


def _plan(status: str = "published") -> dict:
    return {
        "test_row": {"test_id": "RDG-698", "title": "Test 698", "status": status, "time_limit_minutes": 60},
        "passage_rows": [
            {"slug": "p1", "title": "P1"},
            {"slug": "p2", "title": "P2"},
            {"slug": "p3", "title": "P3"},
        ],
        "passage_questions": [
            ("p1", [{"q_num": 1, "prompt": "Q1"}]),
            ("p2", [{"q_num": 2, "prompt": "Q2"}]),
            ("p3", [{"q_num": 3, "prompt": "Q3"}]),
        ],
    }


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, object]] = []
        self.cols = ""

    def select(self, cols: str = "*"):
        self.op = "select"
        self.cols = cols
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col: str, val):
        self.filters.append((col, val))
        return self

    def limit(self, _n: int):
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeDB:
    def __init__(
        self,
        *,
        existing_status: str | None = None,
        fail_passage_slug: str | None = None,
        fail_question_slug: str | None = None,
        flip_status_before_final: str | None = None,
    ):
        self.tests: list[dict] = []
        if existing_status is not None:
            self.tests.append({
                "id": "t-uuid-698",
                "test_id": "RDG-698",
                "status": existing_status,
                "time_limit_minutes": 60,
            })
        self.passages: list[dict] = []
        self.questions: dict[str, list[dict]] = {}
        self.test_status_history: list[str | None] = []
        self.select_cols: list[tuple[str, str]] = []
        self.final_update_filters: list[tuple[str, object]] | None = None
        self.fail_passage_slug = fail_passage_slug
        self.fail_question_slug = fail_question_slug
        self.flip_status_before_final = flip_status_before_final
        self._did_flip = False

    def table(self, name: str):
        return _FakeQuery(self, name)

    def _f(self, q: _FakeQuery, col: str):
        for c, v in q.filters:
            if c == col:
                return v
        return None

    def execute(self, q: _FakeQuery):
        if q.table == "reading_tests":
            if q.op == "select":
                self.select_cols.append((q.table, q.cols))
                tid = self._f(q, "test_id")
                return SimpleNamespace(data=[dict(t) for t in self.tests if t["test_id"] == tid])
            if q.op == "insert":
                row = {"id": "t-uuid-698", **dict(q.payload)}
                self.tests.append(row)
                self.test_status_history.append(row.get("status"))
                return SimpleNamespace(data=[dict(row)])
            if q.op == "update":
                if self.flip_status_before_final and not self._did_flip and self._f(q, "status") == "draft":
                    self._did_flip = True
                    self.tests[0]["status"] = self.flip_status_before_final
                if set(q.payload.keys()) == {"status"}:
                    self.final_update_filters = list(q.filters)
                matched = []
                for t in self.tests:
                    if all(t.get(c) == v for c, v in q.filters):
                        t.update(q.payload)
                        self.test_status_history.append(t.get("status"))
                        matched.append(dict(t))
                return SimpleNamespace(data=matched)
        if q.table == "reading_passages":
            if q.op == "select":
                if self._f(q, "slug"):
                    slug = self._f(q, "slug")
                    return SimpleNamespace(data=[dict(p) for p in self.passages if p["slug"] == slug])
                return SimpleNamespace(data=[dict(p) for p in self.passages])
            if q.op == "insert":
                slug = q.payload["slug"]
                if slug == self.fail_passage_slug:
                    raise RuntimeError("passage 3 boom")
                row = {"id": f"pid-{slug}", **dict(q.payload)}
                self.passages.append(row)
                return SimpleNamespace(data=[dict(row)])
            if q.op == "update":
                slug = q.payload["slug"]
                if slug == self.fail_passage_slug:
                    raise RuntimeError("passage 3 boom")
                matched = [p for p in self.passages if p["slug"] == slug]
                for p in matched:
                    p.update(q.payload)
                return SimpleNamespace(data=[dict(p) for p in matched])
            if q.op == "delete":
                pid = self._f(q, "id")
                self.passages = [p for p in self.passages if p["id"] != pid]
                return SimpleNamespace(data=[])
        if q.table == "reading_questions":
            if q.op == "delete":
                pid = self._f(q, "passage_id")
                self.questions.pop(pid, None)
                return SimpleNamespace(data=[])
            if q.op == "insert":
                pid = q.payload[0]["passage_id"]
                if pid == f"pid-{self.fail_question_slug}":
                    raise RuntimeError("final question insert boom")
                self.questions[pid] = list(q.payload)
                return SimpleNamespace(data=list(q.payload))
        return SimpleNamespace(data=[])


def _wire(monkeypatch, db: _FakeDB, status: str = "published"):
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "validate_reading_test", lambda _p: [])
    monkeypatch.setattr(ar, "build_reading_test_payloads", lambda _p: _plan(status))
    monkeypatch.setattr(ar, "_l3_slug_preflight", lambda *_a: (None, []))
    monkeypatch.setattr(ar, "_count_active_reading_attempts", lambda _tid: 0)
    monkeypatch.setattr(ar, "_fetch_passage_question_rows", lambda _pid: [])
    monkeypatch.setattr(ar, "_restore_passage_questions", lambda *_a: None)


def test_new_test_failure_at_passage_3_leaves_draft_and_reimport_publishes(monkeypatch):
    db = _FakeDB(existing_status=None, fail_passage_slug="p3")
    _wire(monkeypatch, db, status="published")

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(_Parsed(), dry_run=False, admin=ADMIN, audience="exam_only"))
    assert exc.value.status_code == 500
    # What the admin receives after the central 5xx handler: the notice and no failure text.
    sent = safe_detail(exc.value.status_code, exc.value.detail)
    assert sent == {
        "error_code": "reading_import_left_draft",
        "message": f"Không lưu được test. {NOTICE}",
    }
    assert db.tests[0]["status"] == "draft"
    assert "published" not in db.test_status_history
    assert any("status" in cols for tbl, cols in db.select_cols if tbl == "reading_tests")

    # Re-import succeeds -> transitions draft -> published with all 3 passages and questions.
    db.fail_passage_slug = None
    res = asyncio.run(ar._commit_l3_parsed(_Parsed(), dry_run=False, admin=ADMIN, audience="exam_only"))
    assert res["question_count"] == 3
    assert db.tests[0]["status"] == "published"
    assert len(db.passages) == 3
    assert db.final_update_filters == [("id", "t-uuid-698"), ("status", "draft")]


def test_new_test_failure_at_final_questions_leaves_draft(monkeypatch):
    db = _FakeDB(existing_status=None, fail_question_slug="p3")
    _wire(monkeypatch, db, status="published")

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(_Parsed(), dry_run=False, admin=ADMIN, audience="exam_only"))
    assert exc.value.status_code == 500
    # What the admin receives after the central 5xx handler: the notice and no failure text.
    sent = safe_detail(exc.value.status_code, exc.value.detail)
    assert sent == {
        "error_code": "reading_import_left_draft",
        "message": f"Không lưu được test. {NOTICE}",
    }
    assert db.tests[0]["status"] == "draft"
    assert "published" not in db.test_status_history


def test_existing_published_test_never_downgrades_to_draft(monkeypatch):
    db = _FakeDB(existing_status="published")
    _wire(monkeypatch, db, status="published")

    res = asyncio.run(ar._commit_l3_parsed(_Parsed(), dry_run=False, admin=ADMIN, audience="exam_only"))
    assert res["question_count"] == 3
    assert db.tests[0]["status"] == "published"
    assert "draft" not in db.test_status_history
    assert db.final_update_filters is None


def test_test_archived_after_the_check_is_refused_and_stays_archived(monkeypatch):
    db = _FakeDB(existing_status="archived")
    _wire(monkeypatch, db, status="published")
    # The pre-check still saw a draft; an admin archived the test right after it.
    monkeypatch.setattr(ar, "_lookup_l3_test_identity_and_status", lambda _tid: ("t-uuid-698", "draft"))
    monkeypatch.setattr(ar, "_lookup_archived_replacement_code", lambda _tid: None)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(_Parsed(), dry_run=False, admin=ADMIN, audience="exam_only"))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Mã này là bản đã cất. Hãy dùng mã khác."
    assert db.tests[0]["status"] == "archived"
    assert db.test_status_history == []
    assert db.passages == []


def test_file_with_draft_status_stays_draft_and_runs_guarded_final_update(monkeypatch):
    db = _FakeDB(existing_status=None)
    _wire(monkeypatch, db, status="draft")

    res = asyncio.run(ar._commit_l3_parsed(_Parsed(), dry_run=False, admin=ADMIN, audience="exam_only"))
    assert res["question_count"] == 3
    assert db.tests[0]["status"] == "draft"
    assert "published" not in db.test_status_history
    assert db.final_update_filters == [("id", "t-uuid-698"), ("status", "draft")]


def test_final_update_zero_rows_raises_409_without_overwriting_admin_change(monkeypatch):
    db = _FakeDB(existing_status=None, flip_status_before_final="archived")
    _wire(monkeypatch, db, status="published")

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(_Parsed(), dry_run=False, admin=ADMIN, audience="exam_only"))
    assert exc.value.status_code == 409
    assert NOTICE not in exc.value.detail
    assert db.tests[0]["status"] == "archived"
    assert db.final_update_filters == [("id", "t-uuid-698"), ("status", "draft")]


def test_failure_on_a_published_test_keeps_the_generic_500(monkeypatch):
    db = _FakeDB(existing_status="published", fail_passage_slug="p3")
    _wire(monkeypatch, db, status="published")

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(_Parsed(), dry_run=False, admin=ADMIN, audience="exam_only"))
    assert exc.value.status_code == 500
    assert safe_detail(500, exc.value.detail)["error_code"] == "internal_error"
    assert db.tests[0]["status"] == "published"
