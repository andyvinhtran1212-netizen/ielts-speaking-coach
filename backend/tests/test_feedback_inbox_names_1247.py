"""Mục 1247 (D-1638) — FEEDBACK-INBOX-MOCK-CODE-ONLY-1.

Tests `GET /api/admin/feedback` through the real FastAPI route (`TestClient`),
never calling name-resolution helpers directly.
"""
from __future__ import annotations

import threading
import time
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

from routers import feedback as F


_AUTH = {"Authorization": "Bearer faketoken"}
_ADMIN = {"id": "admin-1", "role": "admin"}


def _client() -> TestClient:
    from main import app
    return TestClient(app)


class _Resp:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters: dict[str, object] = {}
        self.in_filters: dict[str, list] = {}
        self.cursor_expr: str | None = None
        self.order_by: list[tuple[str, bool]] = []
        self.range_window: tuple[int, int] | None = None
        self.limit_n: int | None = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self.filters[col] = val
        return self

    def lte(self, col, val):
        self.filters[f"{col}__lte"] = val
        return self

    def in_(self, col, vals):
        self.in_filters[col] = list(vals)
        return self

    def or_(self, expr):
        self.cursor_expr = expr
        return self

    def order(self, col, desc=False):
        self.order_by.append((col, desc))
        return self

    def range(self, start, end):
        self.range_window = (start, end)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        return self.db.execute(self)


class _FakeDB:
    def __init__(
        self,
        tables: dict[str, list[dict]] | None = None,
        *,
        fail_tables: set[str] | None = None,
        hang_tables: dict[str, float] | None = None,
        page_cap: int | None = None,
    ):
        self.tables = tables or {}
        self.fail_tables = fail_tables or set()
        self.hang_tables = hang_tables or {}
        self.page_cap = page_cap
        self.calls: list[dict] = []
        self._lock = threading.Lock()

    def table(self, name: str):
        return _Query(self, name)

    def execute(self, q: _Query):
        with self._lock:
            self.calls.append({
                "table": q.table,
                "in": dict(q.in_filters),
                "order": q.order_by[0][0] if q.order_by else None,
                "range": q.range_window,
            })
        if q.table in self.hang_tables:
            time.sleep(self.hang_tables[q.table])
        if q.table in self.fail_tables:
            raise RuntimeError(f"boom on {q.table}")
        rows = list(self.tables.get(q.table, []))
        for col, vals in q.in_filters.items():
            wanted = {str(v) for v in vals}
            rows = [r for r in rows if str(r.get(col)) in wanted]
        for col, val in q.filters.items():
            if col.endswith("__lte"):
                continue
            rows = [r for r in rows if r.get(col) == val]
        if q.cursor_expr and q.table == "user_feedback":
            import re as _re
            m = _re.search(r"and\(created_at\.eq\.([^,]+),id\.lt\.([^)]+)\)", q.cursor_expr)
            if m:
                c_at, c_id = m.group(1), m.group(2)
                rows = [
                    r for r in rows
                    if str(r.get("created_at") or "") < c_at
                    or (str(r.get("created_at") or "") == c_at and str(r.get("id") or "") < c_id)
                ]
        for col, desc in reversed(q.order_by):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if q.range_window is not None:
            start, end = q.range_window
            rows = rows[start:end + 1]
        if self.page_cap is not None and q.table != "user_feedback":
            rows = rows[:self.page_cap]
        if q.limit_n is not None:
            rows = rows[:q.limit_n]
        return _Resp(rows)


def _fb_item(
    fid: str,
    skill: str,
    test_id: str,
    *,
    q_num: int | None = 2,
    created_at: str = "2026-12-01T10:00:00+00:00",
) -> dict:
    return {
        "id": fid,
        "type": "flag",
        "skill": skill,
        "status": "new",
        "test_id": test_id,
        "q_num": q_num,
        "rating_de": None,
        "rating_audio": None,
        "category": None,
        "note": "Check answer",
        "created_by": "u1",
        "anon_id": None,
        "created_at": created_at,
    }


def _name_map(body: dict) -> dict[tuple[str, str], dict]:
    return {(n["skill"], n["test_id"]): n for n in body.get("names", [])}


def test_mock_normal_exercise_deleted_and_same_code_two_skills(monkeypatch):
    exam_pub = str(uuid4())
    exam_arch = str(uuid4())
    ex_id = str(uuid4())
    r_mock_code = f"MOCK-{exam_pub}-READING"
    l_mock_code = f"MOCK-{exam_arch}-LISTENING"
    db = _FakeDB({
        "user_feedback": [
            _fb_item("f1", "reading", r_mock_code),
            _fb_item("f2", "listening", l_mock_code),
            _fb_item("f3", "reading", "SHARED-CODE"),
            _fb_item("f4", "listening", "SHARED-CODE"),
            _fb_item("f5", "listening", f"exercise:{ex_id}", q_num=None),
            _fb_item("f6", "reading", "DELETED-99"),
            _fb_item("f7", "reading", "MOCK-not-a-uuid-READING"),
            _fb_item("f8", "reading", "practice:my-passage", q_num=None),
            _fb_item("f9", "vocabulary", "vocabulary:work/career", q_num=None),
        ],
        "reading_tests": [
            {"id": "rt-mock", "test_id": r_mock_code, "title": "Venlow Reading (bản riêng)", "status": "published"},
            {"id": "rt-shared", "test_id": "SHARED-CODE", "title": "Reading Shared Title", "status": "published"},
        ],
        "listening_tests": [
            {"id": "lt-mock", "test_id": l_mock_code, "title": "Venlow Listening (bản riêng)", "status": "published", "updated_at": "2026-12-01T00:00:00+00:00"},
            {"id": "lt-shared", "test_id": "SHARED-CODE", "title": "Listening Shared Title", "status": "published", "updated_at": "2026-12-01T00:00:00+00:00"},
        ],
        "listening_content": [
            {"id": ex_id, "title": "Dictation Clip 1", "status": "published"},
        ],
        "mock_exams": [
            {"id": exam_pub, "title": "Mock Tháng 12", "status": "published"},
            {"id": exam_arch, "title": "Mock Cũ Đã Cất", "status": "archived"},
        ],
    })
    monkeypatch.setattr(F, "supabase_admin", db)

    with patch("routers.feedback.require_admin", new=AsyncMock(return_value=_ADMIN)):
        resp = _client().get("/api/admin/feedback", headers=_AUTH)

    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["data_status"] == "complete"
    assert body["count"] == 9
    names = _name_map(body)

    # Mock Reading copy with published exam
    mr = names[("reading", r_mock_code)]
    assert mr["title"] == "Venlow Reading (bản riêng)"
    assert mr["content_id"] == "rt-mock"
    assert mr["exam_id"] == exam_pub
    assert mr["exam_title"] == "Mock Tháng 12"
    assert mr["exam_status"] == "published"

    # Mock Listening copy with archived exam
    ml = names[("listening", l_mock_code)]
    assert ml["title"] == "Venlow Listening (bản riêng)"
    assert ml["content_id"] == "lt-mock"
    assert ml["content_linkable"] is True
    assert ml["exam_id"] == exam_arch
    assert ml["exam_title"] == "Mock Cũ Đã Cất"
    assert ml["exam_status"] == "archived"

    # Same code across two skills keeps distinct titles
    assert names[("reading", "SHARED-CODE")]["title"] == "Reading Shared Title"
    assert names[("listening", "SHARED-CODE")]["title"] == "Listening Shared Title"

    # Standalone exercise
    ex = names[("listening", f"exercise:{ex_id}")]
    assert ex["title"] == "Dictation Clip 1"
    assert ex["content_id"] == ex_id

    # Deleted, invalid mock UUID, practice:, vocabulary: absent from names (UI falls back to raw code)
    assert ("reading", "DELETED-99") not in names
    assert ("reading", "MOCK-not-a-uuid-READING") not in names
    assert ("reading", "practice:my-passage") not in names
    assert ("vocabulary", "vocabulary:work/career") not in names


def test_listening_prefers_active_row_and_most_recent_archived(monkeypatch):
    db = _FakeDB({
        "user_feedback": [
            _fb_item("f1", "listening", "LIS-DUP"),
            _fb_item("f2", "listening", "LIS-ALL-ARCH"),
            _fb_item("f3", "listening", "LIS-ONE-ARCH"),
        ],
        "listening_tests": [
            {"id": "l-arch-1", "test_id": "LIS-DUP", "title": "Old 1", "status": "archived", "updated_at": "2026-10-01T00:00:00+00:00"},
            {"id": "l-arch-2", "test_id": "LIS-DUP", "title": "Old 2", "status": "archived", "updated_at": "2026-11-01T00:00:00+00:00"},
            {"id": "l-live", "test_id": "LIS-DUP", "title": "Current Active", "status": "published", "updated_at": "2026-09-01T00:00:00+00:00"},
            {"id": "a-old", "test_id": "LIS-ALL-ARCH", "title": "Older Archived", "status": "archived", "updated_at": "2026-10-01T00:00:00+00:00"},
            {"id": "a-new", "test_id": "LIS-ALL-ARCH", "title": "Newest Archived", "status": "archived", "updated_at": "2026-12-01T00:00:00+00:00"},
            {"id": "o-1", "test_id": "LIS-ONE-ARCH", "title": "Sole Archived", "status": "archived", "updated_at": "2026-08-01T00:00:00+00:00"},
        ],
    })
    monkeypatch.setattr(F, "supabase_admin", db)

    with patch("routers.feedback.require_admin", new=AsyncMock(return_value=_ADMIN)):
        resp = _client().get("/api/admin/feedback", headers=_AUTH)

    assert resp.status_code == 200
    names = _name_map(resp.json())

    dup = names[("listening", "LIS-DUP")]
    assert dup["content_id"] == "l-live"
    assert dup["title"] == "Current Active"
    assert dup["content_linkable"] is True

    all_arch = names[("listening", "LIS-ALL-ARCH")]
    assert all_arch["content_id"] == "a-new"
    assert all_arch["title"] == "Newest Archived"
    assert all_arch["content_linkable"] is False

    one_arch = names[("listening", "LIS-ONE-ARCH")]
    assert one_arch["content_id"] == "o-1"
    assert one_arch["title"] == "Sole Archived"
    assert one_arch["content_linkable"] is True


def test_250_distinct_codes_batched_in_groups_of_100(monkeypatch):
    codes = [f"RD-{i:03d}" for i in range(250)]
    db = _FakeDB({
        "user_feedback": [_fb_item(f"f{i}", "reading", c) for i, c in enumerate(codes)],
        "reading_tests": [
            {"id": f"id-{i:03d}", "test_id": c, "title": f"Reading Paper {i:03d}", "status": "published"}
            for i, c in enumerate(codes)
        ],
    })
    monkeypatch.setattr(F, "supabase_admin", db)

    with patch("routers.feedback.require_admin", new=AsyncMock(return_value=_ADMIN)):
        resp = _client().get("/api/admin/feedback", headers=_AUTH)

    assert resp.status_code == 200
    body = resp.json()
    assert len(body["names"]) == 250
    names = _name_map(body)
    assert names[("reading", "RD-000")]["title"] == "Reading Paper 000"
    assert names[("reading", "RD-249")]["title"] == "Reading Paper 249"

    reading_calls = [c for c in db.calls if c["table"] == "reading_tests"]
    assert len(reading_calls) == 3
    assert [len(c["in"]["test_id"]) for c in reading_calls] == [100, 100, 50]
    assert all(c["order"] == "id" for c in reading_calls)


def test_table_error_or_hang_only_omits_that_table_and_preserves_data_status(monkeypatch):
    monkeypatch.setattr(F, "NAME_LOOKUP_TIMEOUT_SECONDS", 0.05)
    db = _FakeDB(
        {
            "user_feedback": [
                _fb_item("f1", "reading", "RD-1"),
                _fb_item("f2", "listening", "LIS-1"),
            ],
            "reading_tests": [
                {"id": "rt-1", "test_id": "RD-1", "title": "Readable Title", "status": "published"},
            ],
            "listening_tests": [
                {"id": "lt-1", "test_id": "LIS-1", "title": "Hidden Listening Title", "status": "published", "updated_at": "2026-12-01T00:00:00+00:00"},
            ],
        },
        fail_tables={"listening_tests"},
    )
    monkeypatch.setattr(F, "supabase_admin", db)

    with patch("routers.feedback.require_admin", new=AsyncMock(return_value=_ADMIN)):
        resp_err = _client().get("/api/admin/feedback", headers=_AUTH)

    assert resp_err.status_code == 200
    body_err = resp_err.json()
    assert body_err["data_status"] == "complete"
    assert body_err["count"] == 2
    names_err = _name_map(body_err)
    assert names_err[("reading", "RD-1")]["title"] == "Readable Title"
    assert ("listening", "LIS-1") not in names_err

    db_hang = _FakeDB(
        {
            "user_feedback": [
                _fb_item("f1", "reading", "RD-1"),
                _fb_item("f2", "listening", "LIS-1"),
            ],
            "reading_tests": [
                {"id": "rt-1", "test_id": "RD-1", "title": "Still Readable", "status": "published"},
            ],
            "listening_tests": [
                {"id": "lt-1", "test_id": "LIS-1", "title": "Slow Title", "status": "published", "updated_at": "2026-12-01T00:00:00+00:00"},
            ],
        },
        hang_tables={"listening_tests": 0.4},
    )
    monkeypatch.setattr(F, "supabase_admin", db_hang)

    with patch("routers.feedback.require_admin", new=AsyncMock(return_value=_ADMIN)):
        resp_hang = _client().get("/api/admin/feedback", headers=_AUTH)

    assert resp_hang.status_code == 200
    body_hang = resp_hang.json()
    assert body_hang["data_status"] == "complete"
    assert body_hang["count"] == 2
    names_hang = _name_map(body_hang)
    assert names_hang[("reading", "RD-1")]["title"] == "Still Readable"
    assert ("listening", "LIS-1") not in names_hang
