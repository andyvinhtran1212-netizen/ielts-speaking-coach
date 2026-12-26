"""Route tests for LATE-JOINER-ADMIN-CODE-1 (#446 / D-508).

Covers POST /admin/access-codes/generate-and-assign:
  1. Cohort selected + student profile -> joins cohort, calls backfill ONCE with exact
     cohort/student, returns cohort_joined=True + backfill counters.
  2. Cohort selected + no student profile -> skips add_student & backfill, returns
     cohort_joined=False, cohort_join_reason='no_student_profile'.
  3. add_student raises generic error -> skips backfill, returns cohort_joined=False,
     cohort_join_reason='join_failed' (never leaks exception message).
  4. add_student raises student_archived / cohort_archived -> returns exact fixed code.
  5. Backfill raises -> still returns 200 with cohort_joined=True, backfill_failed=True.
  6. No cohort selected -> response dict == exact legacy 4-key contract.
"""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock

import pytest
from postgrest.exceptions import APIError

from routers.admin import access_code_admin as aca
from services import class_assignment_service, student_service


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, table):
        self.db, self.table = db, table
        self.filters = []

    def select(self, *_args):
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def limit(self, _n):
        return self

    def execute(self):
        rows = [r for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
        return _Result(rows)


class _FakeDb:
    def __init__(self, *, students=None):
        self.tables = {
            "users": [{"id": "u-1", "is_active": True}],
            "students": list(students or []),
        }

    def table(self, name):
        return _Query(self, name)


def _setup_common(monkeypatch, db: _FakeDb, *, add_student_impl=None, backfill_impl=None):
    monkeypatch.setattr(aca, "supabase_admin", db)
    monkeypatch.setattr(aca, "require_admin", AsyncMock(return_value={"id": "admin-1", "role": "admin"}))
    monkeypatch.setattr(aca, "_actor_id", lambda _admin: "admin-1")
    monkeypatch.setattr(aca, "_audit_entitlement", lambda *a, **kw: None)
    monkeypatch.setattr(aca, "_refuse_archived_cohort", AsyncMock(return_value=None))
    monkeypatch.setattr(aca, "_activate_with_issued_code", lambda *_a, **_kw: None)
    monkeypatch.setattr(
        aca,
        "_issue_code_and_assign",
        lambda **_kw: {
            "id": "code-1",
            "code": "AVER-446X",
            "permissions": ["all"],
            "session_limit": None,
            "product_id": None,
            "grant_credits": None,
        },
    )
    add_calls = []

    def _add(db_arg, *, student_id, cohort_id, added_by):
        add_calls.append({"student_id": student_id, "cohort_id": cohort_id, "added_by": added_by})
        if add_student_impl is not None:
            return add_student_impl(db_arg, student_id=student_id, cohort_id=cohort_id, added_by=added_by)
        return None

    monkeypatch.setattr(aca, "add_student", _add)

    backfill_calls = []

    def _backfill(db_arg, cohort_id, student_ids):
        backfill_calls.append({"cohort_id": cohort_id, "student_ids": list(student_ids)})
        if backfill_impl is not None:
            return backfill_impl(db_arg, cohort_id, student_ids)
        return {"backfilled": 2, "backfill_failed": False, "backfill_partial": False}

    monkeypatch.setattr(class_assignment_service, "backfill_late_joiner", _backfill)
    return add_calls, backfill_calls


def _body(*, cohort_id: str | None):
    return aca.GenerateAndAssignRequest(
        user_id="u-1",
        permissions=["all"],
        code_type="direct" if cohort_id else "mass",
        cohort_id=cohort_id,
    )


def test_cohort_join_calls_backfill_once_and_returns_counts(monkeypatch):
    db = _FakeDb(students=[{"id": "st-1", "user_id": "u-1", "archived_at": None}])
    add_calls, backfill_calls = _setup_common(monkeypatch, db)

    res = asyncio.run(aca.generate_and_assign_code(_body(cohort_id="coh-1"), authorization="Bearer tok"))

    assert add_calls == [{"student_id": "st-1", "cohort_id": "coh-1", "added_by": "admin-1"}]
    assert backfill_calls == [{"cohort_id": "coh-1", "student_ids": ["st-1"]}]
    assert res == {
        "ok": True,
        "user_id": "u-1",
        "code": "AVER-446X",
        "code_id": "code-1",
        "cohort_joined": True,
        "cohort_join_reason": None,
        "backfilled": 2,
        "backfill_failed": False,
        "backfill_partial": False,
    }


def test_cohort_without_student_profile_skips_join_and_backfill(monkeypatch):
    db = _FakeDb(students=[])
    add_calls, backfill_calls = _setup_common(monkeypatch, db)

    res = asyncio.run(aca.generate_and_assign_code(_body(cohort_id="coh-1"), authorization="Bearer tok"))

    assert add_calls == []
    assert backfill_calls == []
    assert res["cohort_joined"] is False
    assert res["cohort_join_reason"] == "no_student_profile"
    assert res["backfilled"] == 0
    assert res["backfill_failed"] is False
    assert res["backfill_partial"] is False


def test_add_student_failure_skips_backfill_and_returns_fixed_reason(monkeypatch):
    db = _FakeDb(students=[{"id": "st-1", "user_id": "u-1", "archived_at": None}])

    def _boom(*_a, **_kw):
        raise RuntimeError("secret-db-exception-details")

    _add_calls, backfill_calls = _setup_common(monkeypatch, db, add_student_impl=_boom)
    res = asyncio.run(aca.generate_and_assign_code(_body(cohort_id="coh-1"), authorization="Bearer tok"))

    assert backfill_calls == []
    assert res["cohort_joined"] is False
    assert res["cohort_join_reason"] == "join_failed"
    assert "secret-db-exception-details" not in str(res)


@pytest.mark.parametrize(
    ("exc_factory", "expected_reason"),
    [
        (lambda: student_service.student_archived_error(["st-1"]), "student_archived"),
        (lambda: APIError({"code": "P0001", "message": "cohort_archived"}), "cohort_archived"),
    ],
)
def test_add_student_archive_race_maps_to_fixed_reason(monkeypatch, exc_factory, expected_reason):
    db = _FakeDb(students=[{"id": "st-1", "user_id": "u-1", "archived_at": None}])
    exc = exc_factory()

    def _boom(*_a, **_kw):
        raise exc

    _add_calls, backfill_calls = _setup_common(monkeypatch, db, add_student_impl=_boom)
    res = asyncio.run(aca.generate_and_assign_code(_body(cohort_id="coh-1"), authorization="Bearer tok"))

    assert backfill_calls == []
    assert res["cohort_joined"] is False
    assert res["cohort_join_reason"] == expected_reason


def test_backfill_failure_still_returns_200_with_backfill_failed(monkeypatch):
    db = _FakeDb(students=[{"id": "st-1", "user_id": "u-1", "archived_at": None}])

    def _fail_backfill(*_a, **_kw):
        raise RuntimeError("rpc timeout")

    _add_calls, backfill_calls = _setup_common(monkeypatch, db, backfill_impl=_fail_backfill)
    res = asyncio.run(aca.generate_and_assign_code(_body(cohort_id="coh-1"), authorization="Bearer tok"))

    assert len(backfill_calls) == 1
    assert res["ok"] is True
    assert res["cohort_joined"] is True
    assert res["cohort_join_reason"] is None
    assert res["backfilled"] == 0
    assert res["backfill_failed"] is True
    assert res["backfill_partial"] is False


def test_without_cohort_response_matches_exact_legacy_contract(monkeypatch):
    db = _FakeDb(students=[{"id": "st-1", "user_id": "u-1", "archived_at": None}])
    add_calls, backfill_calls = _setup_common(monkeypatch, db)

    res = asyncio.run(aca.generate_and_assign_code(_body(cohort_id=None), authorization="Bearer tok"))

    assert add_calls == []
    assert backfill_calls == []
    assert res == {
        "ok": True,
        "user_id": "u-1",
        "code": "AVER-446X",
        "code_id": "code-1",
    }
