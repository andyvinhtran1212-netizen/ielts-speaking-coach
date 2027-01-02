"""Mục 1448 (FR-048 / D-1936): block opening an online course product with zero published lessons."""
from __future__ import annotations

from datetime import datetime, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

import main
from routers import admin_commerce
from tests import _commerce_fake_db
from tests._commerce_fake_db import FakeDB

AUTH = {"Authorization": "Bearer admin"}
NOW = datetime.now(timezone.utc)
COURSE_EMPTY = "c0000000-0000-4000-8000-000000000001"
COURSE_READY = "c0000000-0000-4000-8000-000000000002"
COURSE_MISSING = "c0000000-0000-4000-8000-000000000099"
PID = "a0000000-0000-4000-8000-000000000001"
MSG = (
    "Khoá chưa có bài nào được xuất bản nên chưa mở đăng ký được. "
    "Xuất bản ít nhất một bài ở mục Chương trình rồi mở lại."
)


def _product(**kw):
    base = {
        "id": PID,
        "course_id": COURSE_EMPTY,
        "slug": "khoa-online",
        "kind": "online",
        "title": "Khoá online",
        "short_title": None,
        "summary": None,
        "status": "draft",
        "is_public": False,
        "tuition_vnd": 1990000,
        "access_days": 180,
        "ai_credits": 10,
        "credit_valid_days": None,
        "features": ["writing"],
        "review_mode": "ai_instant",
        "display_order": 1,
        "expected_open_on": None,
        "presentation": {},
        "archived_at": None,
        "archived_by": None,
        "created_by": "admin-1",
        "created_at": NOW.isoformat(),
        "updated_at": NOW.isoformat(),
    }
    return {**base, **kw}


class _OpenLessonFakeDB(FakeDB):
    def __init__(self, *, tables, fail_tables=()):
        super().__init__(tables=tables)
        self.fail_tables = set(fail_tables)

    def table(self, name):
        if name in self.fail_tables:
            class _FailQ:
                def select(self, *_a, **_k): return self
                def eq(self, *_a, **_k): return self
                def limit(self, *_a, **_k): return self
                def is_(self, *_a, **_k): return self
                def execute(self): raise RuntimeError(f"read failed on {name}")
            return _FailQ()
        return super().table(name)


def _setup(monkeypatch, *, products=(), lessons=(), courses=None, fail_tables=()):
    db = _OpenLessonFakeDB(
        tables={
            "course_products": [dict(p) for p in products],
            "course_lessons": [dict(l) for l in lessons],
            "courses": [
                {"id": COURSE_EMPTY, "code": "EMP", "name": "Trống"},
                {"id": COURSE_READY, "code": "RDY", "name": "Sẵn sàng"},
            ] if courses is None else [dict(c) for c in courses],
            "enrollment_orders": [],
            "entitlements": [],
        },
        fail_tables=fail_tables,
    )
    monkeypatch.setattr(admin_commerce, "supabase_admin", db)
    monkeypatch.setattr(admin_commerce, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    return TestClient(main.app), db


def _writes(db):
    return [(t, op) for t, op in db.calls if op in ("insert", "update", "delete")]


def test_create_online_open_on_empty_or_draft_only_course_is_409_no_write(monkeypatch):
    client, db = _setup(monkeypatch, lessons=[
        {"id": "l1", "course_id": COURSE_EMPTY, "is_published": False},
    ])
    res = client.post("/admin/course-products", headers=AUTH, json={
        "course_id": COURSE_EMPTY, "slug": "online-open", "kind": "online",
        "title": "Khoá A", "status": "open", "tuition_vnd": 1000000, "access_days": 90,
    })
    assert res.status_code == 409
    assert res.json()["detail"] == {"error_code": "course_has_no_lessons", "message": MSG}
    assert _writes(db) == []


def test_create_online_open_on_missing_course_is_404_course_not_found(monkeypatch):
    client, db = _setup(monkeypatch)
    res = client.post("/admin/course-products", headers=AUTH, json={
        "course_id": COURSE_MISSING, "slug": "online-miss", "kind": "online",
        "title": "Khoá M", "status": "open", "tuition_vnd": 1000000, "access_days": 90,
    })
    assert res.status_code == 404
    assert res.json()["detail"]["error_code"] == "course_not_found"
    assert _writes(db) == []


@pytest.mark.parametrize("kind,status,course_id", [
    ("class", "open", COURSE_EMPTY),
    ("repractice", "open", COURSE_EMPTY),
    ("online", "draft", COURSE_EMPTY),
    ("online", "open", COURSE_READY),
])
def test_create_allowed_cases(monkeypatch, kind, status, course_id):
    client, _db = _setup(monkeypatch, lessons=[
        {"id": "l2", "course_id": COURSE_READY, "is_published": True},
    ])
    res = client.post("/admin/course-products", headers=AUTH, json={
        "course_id": course_id, "slug": f"ok-{kind}-{status}", "kind": kind,
        "title": "Khoá OK", "status": status, "tuition_vnd": 1000000, "access_days": 90,
    })
    assert res.status_code == 201, res.text


def test_patch_transitions_to_open_online_on_empty_course_are_409_no_write(monkeypatch):
    def _eq_uuid(self, column, value):
        norm = lambda v: v.lower() if isinstance(v, str) else v
        self._filters.append(lambda r: norm(r.get(column)) == norm(value))
        return self

    monkeypatch.setattr(_commerce_fake_db._Query, "eq", _eq_uuid)

    # draft -> open
    client, db = _setup(monkeypatch, products=[_product(kind="online", status="draft")])
    res = client.patch(f"/admin/course-products/{PID}", headers=AUTH, json={"status": "open"})
    assert res.status_code == 409
    assert res.json()["detail"] == {"error_code": "course_has_no_lessons", "message": MSG}
    assert _writes(db) == []

    # class open -> online open (uppercase product UUID path)
    client2, db2 = _setup(monkeypatch, products=[_product(kind="class", status="open")])
    res2 = client2.patch(f"/admin/course-products/{PID.upper()}", headers=AUTH, json={"kind": "online"})
    assert res2.status_code == 409
    assert res2.json()["detail"] == {"error_code": "course_has_no_lessons", "message": MSG}
    assert _writes(db2) == []

    # already online open -> switch course_id to empty course
    client3, db3 = _setup(
        monkeypatch,
        products=[_product(course_id=COURSE_READY, kind="online", status="open")],
        lessons=[{"id": "l1", "course_id": COURSE_READY, "is_published": True}],
    )
    res3 = client3.patch(f"/admin/course-products/{PID}", headers=AUTH, json={"course_id": COURSE_EMPTY})
    assert res3.status_code == 409
    assert res3.json()["detail"] == {"error_code": "course_has_no_lessons", "message": MSG}
    assert _writes(db3) == []

    # already online open -> switch course_id to missing course -> 404
    res4 = client3.patch(f"/admin/course-products/{PID}", headers=AUTH, json={"course_id": COURSE_MISSING})
    assert res4.status_code == 404
    assert res4.json()["detail"]["error_code"] == "course_not_found"


def test_patch_open_empty_course_rename_only_is_allowed(monkeypatch):
    client, _db = _setup(monkeypatch, products=[_product(kind="online", status="open")])
    res = client.patch(f"/admin/course-products/{PID}", headers=AUTH, json={"title": "Tên mới"})
    assert res.status_code == 200
    assert res.json()["product"]["title"] == "Tên mới"


@pytest.mark.parametrize("course_id", [COURSE_EMPTY, COURSE_EMPTY.upper()])
def test_patch_open_empty_course_resending_the_same_state_is_allowed(monkeypatch, course_id):
    """The edit form sends kind, status and course_id back unchanged: nothing opens, so nothing is blocked."""
    client, db = _setup(monkeypatch, products=[_product(kind="online", status="open")])
    res = client.patch(f"/admin/course-products/{PID}", headers=AUTH, json={
        "kind": "online", "status": "open", "course_id": course_id, "title": "Tên mới",
    })
    assert res.status_code == 200, res.text
    assert ("course_products", "update") in _writes(db)


def test_patch_not_found_and_archived_win_over_empty_course(monkeypatch):
    client, db = _setup(monkeypatch, products=[_product(archived_at=NOW.isoformat())])
    r_missing = client.patch(
        "/admin/course-products/a0000000-0000-4000-8000-0000000000ff",
        headers=AUTH,
        json={"status": "open"},
    )
    assert r_missing.status_code == 404 and r_missing.json()["detail"]["error_code"] == "product_not_found"
    r_archived = client.patch(f"/admin/course-products/{PID}", headers=AUTH, json={"status": "open"})
    assert r_archived.status_code == 409 and r_archived.json()["detail"]["error_code"] == "product_archived"
    assert _writes(db) == []


@pytest.mark.parametrize("fail_table", ["course_lessons", "courses"])
def test_read_failure_returns_503_with_zero_writes(monkeypatch, fail_table):
    client, db = _setup(monkeypatch, products=[_product(kind="online", status="draft")], fail_tables={fail_table})
    if fail_table == "course_lessons":
        r_post = client.post("/admin/course-products", headers=AUTH, json={
            "course_id": COURSE_EMPTY, "slug": "err", "kind": "online",
            "title": "Khoá Err", "status": "open", "tuition_vnd": 1000000, "access_days": 90,
        })
        assert r_post.status_code == 503
    r_patch = client.patch(f"/admin/course-products/{PID}", headers=AUTH, json={"status": "open"})
    assert r_patch.status_code == 503
    assert _writes(db) == []
