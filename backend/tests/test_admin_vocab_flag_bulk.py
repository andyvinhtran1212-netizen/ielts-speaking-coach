"""VOCAB-FLAG-BULK-COHORT-1 (#234, D-257): POST /admin/vocab/flag-bulk."""

from __future__ import annotations

import copy
import json
import logging

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from routers.admin import vocab as vocab_router

C1 = "11111111-1111-4111-8111-111111111111"
C2 = "22222222-2222-4222-8222-222222222222"
C_ARCH = "33333333-3333-4333-8333-333333333333"
C_LEGACY = "44444444-4444-4444-8444-444444444444"


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, table: str):
        self._db = db
        self._table = table
        self._filters = []
        self._update = None
        self._insert = None
        self._limit = None
        self._offset = 0
        self._order_col = None
        self._order_desc = False

    def select(self, *_args, **_kwargs):
        return self

    def eq(self, col, val):
        self._filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._filters.append(lambda r: r.get(col) in allowed)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._offset = start
        self._limit = end - start + 1
        return self

    def order(self, col, desc=False, **_kwargs):
        self._order_col = col
        self._order_desc = bool(desc)
        return self

    def update(self, values):
        self._update = dict(values)
        return self

    def insert(self, row):
        self._insert = dict(row)
        return self

    def execute(self):
        if self._insert is not None:
            if self._table == "governance_audit" and self._db.fail_audit:
                raise RuntimeError("audit down")
            self._db.tables.setdefault(self._table, []).append(copy.deepcopy(self._insert))
            self._db.writes.append((self._table, "insert", copy.deepcopy(self._insert)))
            return _Result([copy.deepcopy(self._insert)])

        rows = [r for r in self._db.tables.setdefault(self._table, []) if all(f(r) for f in self._filters)]
        if self._update is not None:
            for r in rows:
                if self._table == "users" and r.get("id") in self._db.fail_user_ids:
                    raise RuntimeError(f"update failed for {r['id']}")
                r.update(copy.deepcopy(self._update))
                self._db.writes.append((self._table, "update", r.get("id"), copy.deepcopy(self._update)))
            return _Result(copy.deepcopy(rows))
        if self._order_col is not None:
            col = self._order_col
            rows = sorted(
                rows,
                key=lambda r: (r.get(col) is None, str(r.get(col) or "")),
                reverse=self._order_desc,
            )
        effective_limit = self._limit
        if self._db.page_cap is not None:
            effective_limit = (
                self._db.page_cap if effective_limit is None else min(effective_limit, self._db.page_cap)
            )
        if effective_limit is not None:
            rows = rows[self._offset: self._offset + effective_limit]
        return _Result(copy.deepcopy(rows))


class _FakeDB:
    def __init__(self, tables: dict, *, page_cap: int | None = None):
        self.tables = tables
        self.writes: list = []
        self.fail_user_ids: set[str] = set()
        self.fail_audit = False
        self.page_cap = page_cap

    def table(self, name: str):
        return _Query(self, name)


@pytest.fixture
def env(monkeypatch):
    tables = {
        "cohorts": [
            {"id": C1, "name": "IELTS A", "is_active": True, "archived_at": None},
            {"id": C2, "name": "IELTS B", "is_active": True, "archived_at": None},
            {"id": C_ARCH, "name": "Archived", "is_active": False, "archived_at": "2026-01-01T00:00:00Z"},
            {"id": C_LEGACY, "name": "Legacy Inactive", "is_active": False, "archived_at": None},
        ],
        "student_cohort_memberships": [
            {"id": "m1", "cohort_id": C1, "student_id": "s-dup", "is_active": True},
            {"id": "m2", "cohort_id": C2, "student_id": "s-dup", "is_active": True},
            {"id": "m3", "cohort_id": C1, "student_id": "s-already", "is_active": True},
            {"id": "m4", "cohort_id": C1, "student_id": "s-noacc", "is_active": True},
            {"id": "m5", "cohort_id": C1, "student_id": "s-e2e", "is_active": True},
            {"id": "m6", "cohort_id": C1, "student_id": "s-admin", "is_active": True},
            {"id": "m7", "cohort_id": C2, "student_id": "s-teacher", "is_active": True},
            {"id": "m8", "cohort_id": C_ARCH, "student_id": "s-arch", "is_active": True},
            {"id": "m9", "cohort_id": C_LEGACY, "student_id": "s-legacy", "is_active": True},
            {"id": "m10", "cohort_id": C2, "student_id": "s-student-role", "is_active": True},
        ],
        "students": [
            {"id": "s-dup", "user_id": "u-dup"},
            {"id": "s-already", "user_id": "u-already"},
            {"id": "s-noacc", "user_id": None},
            {"id": "s-e2e", "user_id": "u-e2e"},
            {"id": "s-admin", "user_id": "u-admin"},
            {"id": "s-teacher", "user_id": "u-teacher"},
            {"id": "s-arch", "user_id": "u-arch"},
            {"id": "s-legacy", "user_id": "u-legacy"},
            {"id": "s-student-role", "user_id": "u-student-role"},
        ],
        "users": [
            {"id": "u-dup", "role": "user", "email": "dup@example.com", "feature_flags": {"flashcard_enabled": True}},
            {"id": "u-already", "role": "user", "email": "on@example.com", "feature_flags": {"vocab_enabled": True}},
            {"id": "u-e2e", "role": "student", "email": "qa@staging-e2e.averlearning.com", "feature_flags": {}},
            {"id": "u-admin", "role": "admin", "email": "boss@example.com", "feature_flags": {}},
            {"id": "u-teacher", "role": "instructor", "email": "t@example.com", "feature_flags": {}},
            {"id": "u-arch", "role": "user", "email": "arch@example.com", "feature_flags": {}},
            {"id": "u-legacy", "role": "user", "email": "leg@example.com", "feature_flags": {}},
            {"id": "u-student-role", "role": "student", "email": "st@example.com", "feature_flags": None},
        ],
        "governance_audit": [],
    }
    db = _FakeDB(tables)
    monkeypatch.setattr(vocab_router, "supabase_admin", db)
    monkeypatch.setattr(vocab_router.settings, "VOCAB_BANK_FEATURE_FLAG_ENABLED", False)

    async def _admin(auth):
        if auth == "Bearer learner":
            raise HTTPException(403, "Forbidden")
        return {"id": "admin-actor-1", "role": "admin"}

    monkeypatch.setattr(vocab_router, "require_admin", _admin)
    app = FastAPI()
    app.include_router(vocab_router.router)
    return {"db": db, "client": TestClient(app)}


def test_dry_run_dedupes_filters_roles_test_emails_archived_and_inactive(env, caplog):
    with caplog.at_level(logging.INFO):
        res = env["client"].post(
            "/admin/vocab/flag-bulk",
            json={"cohort_ids": "all_cohorts", "enabled": True, "dry_run": True},
            headers={"Authorization": "Bearer admin"},
        )
    assert res.status_code == 200
    assert res.json() == {
        "targets": 3,        # u-dup (once!), u-already, u-student-role (archived + legacy inactive excluded)
        "already": 1,        # u-already
        "will_change": 2,    # u-dup, u-student-role
        "no_account": 1,     # s-noacc
        "global_enabled": False,
    }
    assert env["db"].writes == []
    assert env["db"].tables["governance_audit"] == []
    assert "dup@example.com" not in caplog.text
    assert "u-dup" not in caplog.text


def test_explicit_cohort_ids_excludes_archived_inactive_and_dedupes(env):
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [C1, C2, C_ARCH, C_LEGACY, C1], "enabled": True, "dry_run": True},
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 200
    assert res.json() == {
        "targets": 3,        # u-dup, u-already, u-student-role
        "already": 1,
        "will_change": 2,
        "no_account": 1,
        "global_enabled": False,
    }


def test_apply_conflict_returns_409_without_writing_or_auditing(env):
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [C1, C2], "enabled": True, "dry_run": False, "expected_count": 99},
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 409
    assert env["db"].writes == []
    assert env["db"].tables["governance_audit"] == []


def test_apply_merges_flags_isolates_row_failure_and_writes_one_audit(env):
    env["db"].fail_user_ids.add("u-student-role")
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [C1, C2], "enabled": True, "dry_run": False, "expected_count": 2},
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 200
    assert res.json() == {"changed": 1, "failed": 1}

    by_id = {u["id"]: u for u in env["db"].tables["users"]}
    assert by_id["u-dup"]["feature_flags"] == {"flashcard_enabled": True, "vocab_enabled": True}
    assert by_id["u-student-role"]["feature_flags"] is None
    assert by_id["u-arch"]["feature_flags"] == {}
    assert by_id["u-legacy"]["feature_flags"] == {}
    assert by_id["u-e2e"]["feature_flags"] == {}
    assert by_id["u-admin"]["feature_flags"] == {}
    assert by_id["u-teacher"]["feature_flags"] == {}

    audits = env["db"].tables["governance_audit"]
    assert len(audits) == 1
    assert audits[0]["action"] == "vocab_flag_bulk"
    assert audits[0]["admin_id"] == "admin-actor-1"
    detail = json.loads(audits[0]["detail"])
    assert detail == {"enabled": True, "cohort_ids": [C1, C2], "changed": 1, "failed": 1}
    assert "u-dup" not in audits[0]["detail"]
    assert "dup@example.com" not in audits[0]["detail"]


def test_apply_disable_and_audit_failure_does_not_fail_main_op(env, monkeypatch):
    monkeypatch.setattr(vocab_router.settings, "VOCAB_BANK_FEATURE_FLAG_ENABLED", True)
    env["db"].fail_audit = True
    preview = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [C1], "enabled": False, "dry_run": True},
        headers={"Authorization": "Bearer admin"},
    )
    assert preview.status_code == 200
    assert preview.json() == {
        "targets": 2,
        "already": 1,
        "will_change": 1,
        "no_account": 1,
        "global_enabled": True,
    }
    applied = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [C1], "enabled": False, "dry_run": False, "expected_count": 1},
        headers={"Authorization": "Bearer admin"},
    )
    assert applied.status_code == 200
    assert applied.json() == {"changed": 1, "failed": 0}
    by_id = {u["id"]: u for u in env["db"].tables["users"]}
    assert by_id["u-already"]["feature_flags"] == {"vocab_enabled": False}


def test_non_admin_forbidden_and_invalid_payloads_rejected(env):
    denied = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": "all_cohorts", "enabled": True, "dry_run": True},
        headers={"Authorization": "Bearer learner"},
    )
    assert denied.status_code == 403

    empty = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [], "enabled": True, "dry_run": True},
        headers={"Authorization": "Bearer admin"},
    )
    assert empty.status_code == 422

    bad_uuid = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": ["not-a-uuid"], "enabled": True, "dry_run": True},
        headers={"Authorization": "Bearer admin"},
    )
    assert bad_uuid.status_code == 422

    missing_expected = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [C1], "enabled": True, "dry_run": False},
        headers={"Authorization": "Bearer admin"},
    )
    assert missing_expected.status_code == 422


def test_all_cohorts_filters_active_in_db_and_paginates_past_page_cap(env):
    db = env["db"]
    db.page_cap = 500
    # Inactive cohorts sort BEFORE active ones (0000... < 1111...): without DB-side
    # eq("is_active", True), page 1 would contain only inactive rows.
    for i in range(600):
        db.tables["cohorts"].append(
            {"id": f"00000000-0000-4000-8000-{i:012d}", "name": f"Inactive {i}", "is_active": False, "archived_at": None}
        )
    # 500 active filler cohorts sort between C2 (2222...) and C_PAGE2 (ffff...),
    # pushing C_PAGE2 onto page 2 even after filtering is_active=True.
    for i in range(500):
        db.tables["cohorts"].append(
            {"id": f"55555555-0000-4000-8000-{i:012d}", "name": f"Active Filler {i}", "is_active": True, "archived_at": None}
        )
    c_page2 = "ffffffff-ffff-4fff-8fff-ffffffffffff"
    db.tables["cohorts"].append({"id": c_page2, "name": "Page 2 Active", "is_active": True, "archived_at": None})
    db.tables["student_cohort_memberships"].append(
        {"id": "m-page2", "cohort_id": c_page2, "student_id": "s-page2", "is_active": True}
    )
    db.tables["students"].append({"id": "s-page2", "user_id": "u-page2"})
    db.tables["users"].append({"id": "u-page2", "role": "student", "email": "p2@example.com", "feature_flags": {}})

    preview = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": "all_cohorts", "enabled": True, "dry_run": True},
        headers={"Authorization": "Bearer admin"},
    )
    assert preview.status_code == 200
    assert preview.json() == {
        "targets": 4,        # u-dup, u-already, u-student-role, u-page2
        "already": 1,        # u-already
        "will_change": 3,    # u-dup, u-student-role, u-page2
        "no_account": 1,     # s-noacc
        "global_enabled": False,
    }

    applied = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": "all_cohorts", "enabled": True, "dry_run": False, "expected_count": 3},
        headers={"Authorization": "Bearer admin"},
    )
    assert applied.status_code == 200
    assert applied.json() == {"changed": 3, "failed": 0}
    by_id = {u["id"]: u for u in db.tables["users"]}
    assert by_id["u-page2"]["feature_flags"] == {"vocab_enabled": True}
    assert by_id["u-dup"]["feature_flags"] == {"flashcard_enabled": True, "vocab_enabled": True}
    assert by_id["u-student-role"]["feature_flags"] == {"vocab_enabled": True}
    assert by_id["u-legacy"]["feature_flags"] == {}
    assert by_id["u-arch"]["feature_flags"] == {}
