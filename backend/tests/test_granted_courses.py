"""D-681: a course granted for re-practice opens from both course pages.

Both routes run for real over in-memory PostgREST rows; only the parts that do
not read grants (catalogue, class, assignments, credit balance) are stubbed.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from services import student_assigned as sa
from services import student_course as sc
from services import student_today as st
from tests.test_student_course import _DB

PRODUCTS = [
    {"id": "p-rp", "slug": "rp", "title": "Luyện lại 6.5", "kind": "repractice", "status": "open"},
    {"id": "p-rp-closed", "slug": "rpc", "title": "Luyện lại đã đóng", "kind": "repractice", "status": "closed"},
    {"id": "p-rp-old", "slug": "rpo", "title": "Luyện lại lưu trữ", "kind": "repractice", "status": "open",
     "archived_at": "2026-01-01T00:00:00Z"},
    {"id": "p-rp-untitled", "slug": "rpu", "title": None, "kind": "repractice", "status": "open"},
    {"id": "p-class", "slug": "cl", "title": "Lớp tối", "kind": "class", "status": "open"},
    {"id": "p-online", "slug": "on", "title": "Grammar online", "kind": "online", "status": "open"},
]
COURSES = [{"id": f"c{n}", "code": f"C{n}", "name": f"Khoá {n}"} for n in (1, 2, 3)]


def _grant(gid, product, course, *, user="u-1", starts_in=-5, ends_in=30, status="active"):
    now = datetime.now(timezone.utc)
    return {
        "id": gid, "user_id": user, "product_id": product, "course_id": course,
        "source": "admin_grant", "status": status, "created_at": gid,
        "starts_at": None if starts_in is None else (now + timedelta(days=starts_in)).isoformat(),
        "expires_at": None if ends_in is None else (now + timedelta(days=ends_in)).isoformat(),
    }


@pytest.fixture
def pages(monkeypatch):
    """`open(grants, klass=…, broken=…)` -> the JSON of both routes."""
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from routers import me_access, student_home
    from services import course_outline, entitlements, retention_policy

    async def signed_in(_authorization):
        return {"id": "u-1", "email": "a@x.test", "user_metadata": {}}

    monkeypatch.setattr(student_home, "get_supabase_user", signed_in)
    monkeypatch.setattr(student_home, "is_learner_v2_enabled", lambda _uid: True)
    monkeypatch.setattr(entitlements, "fetch_legacy_code_rows", lambda _uid: [])
    monkeypatch.setattr(me_access, "fetch_credit_balance", lambda _uid: {"total": 0, "items": []})
    monkeypatch.setattr(retention_policy, "window_view", lambda *_a: (None, None))
    monkeypatch.setattr(sc, "_catalog_for", lambda: [])
    monkeypatch.setattr(sc, "_assigned_open_for", lambda *_a: (0, False))
    app = FastAPI()
    app.include_router(student_home.router)
    client = TestClient(app)

    def open_pages(grants, *, klass=False, broken=()):
        db = _DB({"entitlements": grants, "course_products": PRODUCTS, "courses": COURSES},
                 table_errors={table: RuntimeError("down") for table in broken})
        for module in (entitlements, me_access, course_outline):
            monkeypatch.setattr(module, "supabase_admin", db)
        monkeypatch.setattr(sc, "_class_for", lambda *_a: {
            "name": "Lớp 7.0", "teacher_name": None, "course_title": None, "repractice": []} if klass else None)
        monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a, **_k: (klass, [], False))
        out = []
        for path in ("course", "assigned"):
            res = client.get(f"/api/student/{path}", headers={"Authorization": "Bearer x"})
            assert res.status_code == 200, res.text
            out.append(res.json())
        return out

    return open_pages


def _codes(rows, key):
    return [row[key] for row in rows]


@pytest.mark.parametrize("klass", [False, True])
def test_a_repractice_grant_reaches_both_pages_with_or_without_a_class(pages, klass):
    course, assigned = pages([_grant("g1", "p-rp", "c1")], klass=klass)
    assert course["repractice"] == [{"course_code": "C1", "title": "Luyện lại 6.5"}]
    assert course["has_class"] is klass and course["has_online"] is False
    assert (course["class"] or {}).get("repractice", course["repractice"]) == course["repractice"]
    assert assigned["repractice"] == [{"code": "C1", "title": "Luyện lại 6.5"}]
    assert assigned["has_class"] is klass and assigned["degraded"] == []


def test_a_class_grant_is_listed_on_course_only(pages):
    course, assigned = pages([_grant("g1", "p-class", "c2")])
    assert course["repractice"] == [{"course_code": "C2", "title": "Lớp tối"}]
    assert course["class"] is None and course["has_class"] is False
    assert assigned["repractice"] == []


@pytest.mark.parametrize("dead", [
    {"starts_in": 3},
    {"ends_in": -1},
    {"status": "revoked"},
])
def test_a_grant_that_opens_nothing_today_is_on_neither_page(pages, dead):
    course, assigned = pages([_grant("g1", "p-rp", "c1", **dead)])
    assert course["repractice"] == [] and assigned["repractice"] == []


def test_a_grant_without_start_or_end_dates_is_listed(pages):
    course, assigned = pages([_grant("g1", "p-rp", "c1", starts_in=None, ends_in=None)])
    assert _codes(course["repractice"], "course_code") == _codes(assigned["repractice"], "code") == ["C1"]


@pytest.mark.parametrize("product", ["p-rp-closed", "p-rp-old"])
def test_a_closed_or_archived_product_keeps_its_course(pages, product):
    course, assigned = pages([_grant("g1", product, "c1")])
    assert _codes(course["repractice"], "course_code") == _codes(assigned["repractice"], "code") == ["C1"]


def test_one_row_per_course_and_a_class_grant_never_hides_the_repractice_one(pages):
    course, assigned = pages([
        _grant("g1", "p-class", "c1"), _grant("g2", "p-rp", "c1"), _grant("g3", "p-rp-closed", "c1"),
        _grant("g4", "p-rp", "c2"),
    ])
    assert _codes(course["repractice"], "course_code") == ["C1", "C2"]
    assert assigned["repractice"] == [{"code": "C1", "title": "Luyện lại 6.5"},
                                      {"code": "C2", "title": "Luyện lại 6.5"}]


def test_a_later_renewal_does_not_hide_the_running_grant(pages):
    course, assigned = pages([_grant("g1", "p-rp", "c1", starts_in=20, ends_in=50), _grant("g2", "p-rp", "c1")])
    assert _codes(course["repractice"], "course_code") == _codes(assigned["repractice"], "code") == ["C1"]


def test_a_product_without_a_title_shows_the_course_name_on_both_pages(pages):
    course, assigned = pages([_grant("g1", "p-rp-untitled", "c3")])
    assert _codes(course["repractice"], "title") == _codes(assigned["repractice"], "title") == ["Khoá 3"]


def test_only_the_callers_grants_and_never_online_ones(pages):
    course, assigned = pages([_grant("g1", "p-rp", "c1", user="u-2"), _grant("g2", "p-online", "c2")])
    assert course["repractice"] == [] and assigned["repractice"] == []
    assert _codes(course["online"], "course_code") == ["C2"]


@pytest.mark.parametrize("table", ["entitlements", "course_products", "courses"])
def test_a_failed_grant_read_is_said_never_an_empty_list(pages, table):
    course, assigned = pages([_grant("g1", "p-rp", "c1")], klass=True, broken=[table])
    assert "online" in course["degraded"]
    assert assigned["degraded"] == ["repractice"] and assigned["repractice"] == []
    assert assigned["has_class"] is True


def test_the_assigned_page_keeps_the_courses_when_the_credit_read_fails(pages, monkeypatch):
    from routers import me_access

    def down(_uid):
        raise RuntimeError("credits down")

    monkeypatch.setattr(me_access, "fetch_credit_balance", down)
    course, assigned = pages([_grant("g1", "p-rp", "c1")])
    assert course["degraded"] == ["online"]
    assert _codes(assigned["repractice"], "code") == ["C1"] and assigned["degraded"] == []


def test_a_failed_assignment_read_keeps_the_courses(pages, monkeypatch):
    pages([_grant("g1", "p-rp", "c1")])

    def down(*_a, **_k):
        raise RuntimeError("list down")

    monkeypatch.setattr(st, "_visible_assignments_for", down)
    out = sa.get_assigned("u-1", "A", datetime.now(timezone.utc))
    assert out["degraded"] == ["items"] and _codes(out["repractice"], "code") == ["C1"]
