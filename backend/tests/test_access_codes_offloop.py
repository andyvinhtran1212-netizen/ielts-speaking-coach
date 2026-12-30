"""Mã kích hoạt và lớp: DB không chạy trên vòng sự kiện; mã đã dùng không bị xoá hẳn."""

from __future__ import annotations

from fastapi import HTTPException

from offloop_harness import FakeDB, run_route
from routers import cohorts
from routers.admin import access_code_admin as codes


async def _status(call):
    try:
        return await call
    except HTTPException as exc:
        return exc.status_code


def test_code_detail_and_audit(monkeypatch):
    db = FakeDB({"access_codes": [{"id": "c1", "code": "AB12", "permissions": []}]})
    out, _ = run_route(monkeypatch, codes, db, lambda: _status(codes.get_access_code_detail("c1", "x")), auth="require_admin")
    assert out != 500
    run_route(monkeypatch, codes, db, lambda: _status(codes.get_access_code_audit("c1", "x")), auth="require_admin")


def test_hard_delete_reads_before_it_writes(monkeypatch):
    db = FakeDB({"access_codes": []})
    out, calls = run_route(monkeypatch, codes, db,
                           lambda: _status(codes.hard_delete_access_code("c1", authorization="x")), auth="require_admin")
    assert out == 404 and {name for _op, name in calls} == {"access_codes"}


def test_create_cohort(monkeypatch):
    body = cohorts.CohortCreateRequest(name="Lớp A")
    _, calls = run_route(monkeypatch, cohorts, FakeDB(), lambda: cohorts.create_cohort(body, authorization="x"), auth="require_admin")
    assert ("insert", "cohorts") in calls
