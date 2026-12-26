"""VOCAB-FLAG-BULK-COHORT-1 (#234, D-257): POST /admin/vocab/flag-bulk."""

from __future__ import annotations

import asyncio
import copy
import json
import logging
import time
import uuid

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

from routers.admin import vocab as vocab_router

C1 = "11111111-1111-4111-8111-111111111111"
C2 = "22222222-2222-4222-8222-222222222222"
C_ARCH = "33333333-3333-4333-8333-333333333333"
C_LEGACY = "44444444-4444-4444-8444-444444444444"


def _u(name: str) -> str:
    return str(uuid.uuid5(uuid.NAMESPACE_DNS, f"aver-vfb.{name}"))


S_DUP = _u("s-dup")
S_ALREADY = _u("s-already")
S_NOACC = _u("s-noacc")
S_E2E = _u("s-e2e")
S_ADMIN = _u("s-admin")
S_TEACHER = _u("s-teacher")
S_ARCH = _u("s-arch")
S_LEGACY = _u("s-legacy")
S_STUDENT_ROLE = _u("s-student-role")
S_SWAP = _u("s-swap")
S_PAGE2 = _u("s-page2")

U_DUP = _u("u-dup")
U_ALREADY = _u("u-already")
U_E2E = _u("u-e2e")
U_ADMIN = _u("u-admin")
U_TEACHER = _u("u-teacher")
U_ARCH = _u("u-arch")
U_LEGACY = _u("u-legacy")
U_STUDENT_ROLE = _u("u-student-role")
U_SWAP = _u("u-swap")
U_PAGE2 = _u("u-page2")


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
        self.before_tx_begin = None
        self.before_lock_users = None
        self.before_atomic_update = None
        self.tx_commits = 0
        self.tx_rollbacks = 0

    def table(self, name: str):
        return _Query(self, name)


class _FakeSQLRows:
    def __init__(self, rows):
        self._rows = rows

    def all(self):
        return self._rows


class _FakeAsyncConn:
    """Simulates the 6 transactional Postgres SQL statements with rollback."""

    def __init__(self, db: _FakeDB, tables_snapshot: dict, writes_snapshot: list):
        self._db = db
        self._tables = tables_snapshot
        self._writes = writes_snapshot

    async def execute(self, statement, params):
        sql = " ".join(str(statement).split())

        if "FROM public.cohorts c" in sql:
            assert "FOR NO KEY UPDATE" in sql
            all_cohorts = bool(params["all_cohorts"])
            allowed = {str(x) for x in params["cohort_ids"]}
            rows = [
                (r["id"],)
                for r in sorted(self._tables["cohorts"], key=lambda x: str(x["id"]))
                if r.get("is_active") is True
                and r.get("archived_at") is None
                and (all_cohorts or str(r["id"]) in allowed)
            ]
            return _FakeSQLRows(rows)

        if "FROM public.student_cohort_memberships scm" in sql:
            assert "FOR SHARE" in sql
            allowed = {str(x) for x in params["cohort_ids"]}
            rows = [
                (r["cohort_id"], r["student_id"])
                for r in sorted(self._tables["student_cohort_memberships"], key=lambda x: str(x["id"]))
                if str(r.get("cohort_id")) in allowed and r.get("is_active") is True
            ]
            return _FakeSQLRows(rows)

        if "FROM public.students s" in sql:
            assert "FOR SHARE" in sql
            assert "s.archived_at IS NULL" in sql
            m_ids = {str(x) for x in params["membership_student_ids"]}
            l_cids = {str(x) for x in params["legacy_cohort_ids"]}
            rows = [
                (r["id"], r.get("user_id"))
                for r in sorted(self._tables["students"], key=lambda x: str(x["id"]))
                if (str(r.get("id")) in m_ids or str(r.get("cohort_id")) in l_cids)
                and r.get("user_id") is not None
                and r.get("archived_at") is None
            ]
            return _FakeSQLRows(rows)

        if "FROM public.users u" in sql and "FOR NO KEY UPDATE" in sql:
            if self._db.before_lock_users is not None:
                self._db.before_lock_users()
            allowed = {str(x) for x in params["user_ids"]}
            rows = []
            for r in sorted(self._tables["users"], key=lambda x: str(x["id"])):
                if str(r.get("id")) not in allowed:
                    continue
                raw_flags = r.get("feature_flags")
                vocab_on = isinstance(raw_flags, dict) and raw_flags.get("vocab_enabled") is True
                rows.append((r["id"], r.get("role"), r.get("email"), vocab_on))
            return _FakeSQLRows(rows)

        if "UPDATE public.users u" in sql:
            assert "jsonb_set(" in sql
            assert "'{vocab_enabled}'" in sql
            target_ids = [str(x) for x in params["user_ids"]]
            enabled = bool(params["enabled"])

            if self._db.before_atomic_update is not None:
                for uid in target_ids:
                    self._db.before_atomic_update(uid, self._tables)

            target_set = set(target_ids)
            updated = []
            for r in self._tables["users"]:
                uid = str(r.get("id"))
                if uid not in target_set:
                    continue
                if uid in self._db.fail_user_ids:
                    raise RuntimeError(f"update failed for {uid}")
                raw_flags = r.get("feature_flags")
                flags = dict(raw_flags) if isinstance(raw_flags, dict) else {}
                current = flags.get("vocab_enabled") is True
                if current == enabled:
                    continue
                flags["vocab_enabled"] = enabled
                r["feature_flags"] = flags
                self._writes.append(("users", "jsonb_set", uid, {"vocab_enabled": enabled}))
                updated.append((uid,))
            return _FakeSQLRows(updated)

        raise AssertionError(f"Unexpected SQL in fake async conn: {sql}")


class _FakeAsyncBegin:
    def __init__(self, db: _FakeDB):
        self._db = db
        self._tables_snapshot = None
        self._writes_snapshot = None

    async def __aenter__(self):
        if self._db.before_tx_begin is not None:
            self._db.before_tx_begin()
        self._tables_snapshot = copy.deepcopy(self._db.tables)
        self._writes_snapshot = copy.deepcopy(self._db.writes)
        return _FakeAsyncConn(self._db, self._tables_snapshot, self._writes_snapshot)

    async def __aexit__(self, exc_type, _exc, _tb):
        if exc_type is None:
            self._db.tables = self._tables_snapshot
            self._db.writes = self._writes_snapshot
            self._db.tx_commits += 1
        else:
            self._db.tx_rollbacks += 1
        return False


class _FakeAsyncEngine:
    def __init__(self, db: _FakeDB):
        self._db = db

    def begin(self):
        return _FakeAsyncBegin(self._db)


def _preview(client, *, cohort_ids, enabled, auth="Bearer admin"):
    res = client.post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": cohort_ids, "enabled": enabled, "dry_run": True},
        headers={"Authorization": auth},
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert isinstance(body.get("preview_receipt"), str) and body["preview_receipt"].startswith("v1.")
    return body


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
            {"id": _u("m1"), "cohort_id": C1, "student_id": S_DUP, "is_active": True},
            {"id": _u("m2"), "cohort_id": C2, "student_id": S_DUP, "is_active": True},
            {"id": _u("m3"), "cohort_id": C1, "student_id": S_ALREADY, "is_active": True},
            {"id": _u("m4"), "cohort_id": C1, "student_id": S_NOACC, "is_active": True},
            {"id": _u("m5"), "cohort_id": C1, "student_id": S_E2E, "is_active": True},
            {"id": _u("m6"), "cohort_id": C1, "student_id": S_ADMIN, "is_active": True},
            {"id": _u("m7"), "cohort_id": C2, "student_id": S_TEACHER, "is_active": True},
            {"id": _u("m8"), "cohort_id": C_ARCH, "student_id": S_ARCH, "is_active": True},
            {"id": _u("m9"), "cohort_id": C_LEGACY, "student_id": S_LEGACY, "is_active": True},
            {"id": _u("m10"), "cohort_id": C2, "student_id": S_STUDENT_ROLE, "is_active": True},
        ],
        "students": [
            {"id": S_DUP, "user_id": U_DUP, "cohort_id": C1},
            {"id": S_ALREADY, "user_id": U_ALREADY, "cohort_id": C1},
            {"id": S_NOACC, "user_id": None, "cohort_id": C1},
            {"id": S_E2E, "user_id": U_E2E, "cohort_id": C1},
            {"id": S_ADMIN, "user_id": U_ADMIN, "cohort_id": C1},
            {"id": S_TEACHER, "user_id": U_TEACHER, "cohort_id": C2},
            {"id": S_ARCH, "user_id": U_ARCH, "cohort_id": C_ARCH},
            {"id": S_LEGACY, "user_id": U_LEGACY, "cohort_id": C_LEGACY},
            {"id": S_STUDENT_ROLE, "user_id": U_STUDENT_ROLE, "cohort_id": C2},
        ],
        "users": [
            {"id": U_DUP, "role": "user", "email": "dup@example.com", "feature_flags": {"flashcard_enabled": True}},
            {"id": U_ALREADY, "role": "user", "email": "on@example.com", "feature_flags": {"vocab_enabled": True}},
            {"id": U_E2E, "role": "student", "email": "qa@staging-e2e.averlearning.com", "feature_flags": {}},
            {"id": U_ADMIN, "role": "admin", "email": "boss@example.com", "feature_flags": {}},
            {"id": U_TEACHER, "role": "instructor", "email": "t@example.com", "feature_flags": {}},
            {"id": U_ARCH, "role": "user", "email": "arch@example.com", "feature_flags": {}},
            {"id": U_LEGACY, "role": "user", "email": "leg@example.com", "feature_flags": {}},
            {"id": U_STUDENT_ROLE, "role": "student", "email": "st@example.com", "feature_flags": None},
        ],
        "governance_audit": [],
    }
    db = _FakeDB(tables)
    monkeypatch.setattr(vocab_router, "supabase_admin", db)
    monkeypatch.setattr(vocab_router, "_db_engine", _FakeAsyncEngine(db))
    monkeypatch.setattr(vocab_router.settings, "VOCAB_BANK_FEATURE_FLAG_ENABLED", False)

    async def _admin(auth):
        if auth == "Bearer learner":
            raise HTTPException(403, "Forbidden")
        if auth == "Bearer other-admin":
            return {"id": "admin-actor-2", "role": "admin"}
        return {"id": "admin-actor-1", "role": "admin"}

    monkeypatch.setattr(vocab_router, "require_admin", _admin)
    app = FastAPI()
    app.include_router(vocab_router.router)
    return {"db": db, "client": TestClient(app)}


def test_dry_run_dedupes_filters_roles_test_emails_archived_and_inactive(env, caplog):
    with caplog.at_level(logging.INFO):
        preview = _preview(env["client"], cohort_ids="all_cohorts", enabled=True)
    receipt = preview.pop("preview_receipt")
    assert preview == {
        "targets": 3,
        "already": 1,
        "will_change": 2,
        "no_account": 1,
        "global_enabled": False,
    }
    assert U_DUP not in receipt
    assert U_STUDENT_ROLE not in receipt
    assert env["db"].writes == []
    assert env["db"].tables["governance_audit"] == []
    assert "dup@example.com" not in caplog.text
    assert U_DUP not in caplog.text


def test_explicit_cohort_ids_excludes_archived_inactive_and_dedupes(env):
    preview = _preview(env["client"], cohort_ids=[C1, C2, C_ARCH, C_LEGACY, C1], enabled=True)
    preview.pop("preview_receipt")
    assert preview == {
        "targets": 3,
        "already": 1,
        "will_change": 2,
        "no_account": 1,
        "global_enabled": False,
    }


def test_apply_conflict_returns_409_without_writing_or_auditing(env):
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": 99,
            "preview_receipt": preview["preview_receipt"],
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 409
    assert env["db"].writes == []
    assert env["db"].tables["governance_audit"] == []


def test_same_count_recipient_change_rejects_stale_receipt_with_zero_writes(env):
    db = env["db"]
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    assert preview["will_change"] == 2

    db.tables["student_cohort_memberships"] = [
        m for m in db.tables["student_cohort_memberships"] if m["student_id"] != S_STUDENT_ROLE
    ]
    db.tables["student_cohort_memberships"].append(
        {"id": _u("m-swap"), "cohort_id": C2, "student_id": S_SWAP, "is_active": True}
    )
    db.tables["students"].append({"id": S_SWAP, "user_id": U_SWAP, "cohort_id": C2})
    db.tables["users"].append(
        {"id": U_SWAP, "role": "student", "email": "swap@example.com", "feature_flags": {}}
    )

    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": 2,
            "preview_receipt": preview["preview_receipt"],
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 409
    assert "xem trước lại" in res.json()["detail"].lower()
    assert db.writes == []
    assert db.tx_commits == 0
    assert db.tx_rollbacks == 1
    assert db.tables["governance_audit"] == []
    by_id = {u["id"]: u for u in db.tables["users"]}
    assert by_id[U_DUP]["feature_flags"] == {"flashcard_enabled": True}
    assert by_id[U_SWAP]["feature_flags"] == {}


def test_concurrent_cohort_archive_during_apply_rolls_back_with_zero_writes(env):
    db = env["db"]
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)

    # Archive C2 right as the apply transaction begins (before FOR SHARE locks C2).
    def _archive_c2():
        for c in db.tables["cohorts"]:
            if c["id"] == C2:
                c["is_active"] = False
                c["archived_at"] = "2026-12-21T15:00:00Z"

    db.before_tx_begin = _archive_c2
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": 2,
            "preview_receipt": preview["preview_receipt"],
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 409
    assert db.writes == []
    assert db.tx_commits == 0
    assert db.tx_rollbacks == 1
    assert db.tables["governance_audit"] == []
    by_id = {u["id"]: u for u in db.tables["users"]}
    assert by_id[U_DUP]["feature_flags"] == {"flashcard_enabled": True}
    assert by_id[U_STUDENT_ROLE]["feature_flags"] is None


def test_concurrent_membership_removal_during_apply_rolls_back_with_zero_writes(env):
    db = env["db"]
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)

    # Remove s-student-role from C2 right as apply starts -> zero out-of-scope write.
    def _remove_member():
        for m in db.tables["student_cohort_memberships"]:
            if m["student_id"] == S_STUDENT_ROLE:
                m["is_active"] = False

    db.before_tx_begin = _remove_member
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": 2,
            "preview_receipt": preview["preview_receipt"],
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 409
    assert db.writes == []
    assert db.tx_commits == 0
    assert db.tx_rollbacks == 1
    assert db.tables["governance_audit"] == []
    by_id = {u["id"]: u for u in db.tables["users"]}
    assert by_id[U_DUP]["feature_flags"] == {"flashcard_enabled": True}
    assert by_id[U_STUDENT_ROLE]["feature_flags"] is None


def test_unrelated_concurrent_flag_edit_survives_atomic_vocab_update(env):
    db = env["db"]
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)

    def _concurrent_writer(uid: str, staged_tables: dict):
        if uid == U_DUP:
            target = next(u for u in staged_tables["users"] if u["id"] == U_DUP)
            target["feature_flags"] = {
                **(target.get("feature_flags") or {}),
                "learner_v2": True,
                "vocab_curated_enabled": True,
            }

    db.before_atomic_update = _concurrent_writer
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": 2,
            "preview_receipt": preview["preview_receipt"],
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 200
    assert res.json() == {"changed": 2, "failed": 0}
    assert db.tx_commits == 1
    by_id = {u["id"]: u for u in db.tables["users"]}
    assert by_id[U_DUP]["feature_flags"] == {
        "flashcard_enabled": True,
        "learner_v2": True,
        "vocab_curated_enabled": True,
        "vocab_enabled": True,
    }
    assert by_id[U_STUDENT_ROLE]["feature_flags"] == {"vocab_enabled": True}


def test_apply_rejects_tampered_non_ascii_expired_wrong_actor_cohort_and_op(env, monkeypatch):
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    receipt = preview["preview_receipt"]

    res_non_ascii = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": preview["will_change"],
            "preview_receipt": "v1.abc.chữ-có-dấu",
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res_non_ascii.status_code == 409

    tampered = receipt[:-1] + ("A" if receipt[-1] != "A" else "B")
    res_tampered = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": preview["will_change"],
            "preview_receipt": tampered,
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res_tampered.status_code == 409

    res_actor = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": preview["will_change"],
            "preview_receipt": receipt,
        },
        headers={"Authorization": "Bearer other-admin"},
    )
    assert res_actor.status_code == 409

    res_cohort = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1],
            "enabled": True,
            "dry_run": False,
            "expected_count": preview["will_change"],
            "preview_receipt": receipt,
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res_cohort.status_code == 409

    res_op = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": False,
            "dry_run": False,
            "expected_count": preview["will_change"],
            "preview_receipt": receipt,
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res_op.status_code == 409

    future = time.time() + vocab_router._BULK_RECEIPT_TTL_SECONDS
    monkeypatch.setattr(vocab_router.time, "time", lambda: future)
    res_expired = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": preview["will_change"],
            "preview_receipt": receipt,
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res_expired.status_code == 409
    assert env["db"].writes == []
    assert env["db"].tables["governance_audit"] == []


def test_apply_rejects_receipt_expiring_inside_transaction(env, monkeypatch):
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    receipt = preview["preview_receipt"]
    orig_time = time.time

    def _expire_before_write():
        monkeypatch.setattr(
            vocab_router.time,
            "time",
            lambda: orig_time() + vocab_router._BULK_RECEIPT_TTL_SECONDS + 1,
        )

    env["db"].before_lock_users = _expire_before_write
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1, C2],
            "enabled": True,
            "dry_run": False,
            "expected_count": preview["will_change"],
            "preview_receipt": receipt,
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 409
    assert env["db"].writes == []
    assert env["db"].tx_rollbacks == 1
    assert env["db"].tables["governance_audit"] == []


def test_batch_write_failure_rolls_back_entire_transaction_without_audit(env):
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    env["db"].fail_user_ids.add(U_STUDENT_ROLE)
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C2, C1],
            "enabled": True,
            "dry_run": False,
            "expected_count": 2,
            "preview_receipt": preview["preview_receipt"],
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 503
    assert env["db"].writes == []
    assert env["db"].tx_commits == 0
    assert env["db"].tx_rollbacks == 1
    assert env["db"].tables["governance_audit"] == []
    by_id = {u["id"]: u for u in env["db"].tables["users"]}
    assert by_id[U_DUP]["feature_flags"] == {"flashcard_enabled": True}
    assert by_id[U_STUDENT_ROLE]["feature_flags"] is None


def test_apply_commits_atomically_and_writes_one_audit(env):
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C2, C1],
            "enabled": True,
            "dry_run": False,
            "expected_count": 2,
            "preview_receipt": preview["preview_receipt"],
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert res.status_code == 200
    assert res.json() == {"changed": 2, "failed": 0}
    assert env["db"].tx_commits == 1

    by_id = {u["id"]: u for u in env["db"].tables["users"]}
    assert by_id[U_DUP]["feature_flags"] == {"flashcard_enabled": True, "vocab_enabled": True}
    assert by_id[U_STUDENT_ROLE]["feature_flags"] == {"vocab_enabled": True}
    assert by_id[U_ARCH]["feature_flags"] == {}
    assert by_id[U_LEGACY]["feature_flags"] == {}
    assert by_id[U_E2E]["feature_flags"] == {}
    assert by_id[U_ADMIN]["feature_flags"] == {}
    assert by_id[U_TEACHER]["feature_flags"] == {}

    audits = env["db"].tables["governance_audit"]
    assert len(audits) == 1
    assert audits[0]["action"] == "vocab_flag_bulk"
    assert audits[0]["admin_id"] == "admin-actor-1"
    detail = json.loads(audits[0]["detail"])
    assert detail == {"enabled": True, "cohort_ids": [C2, C1], "changed": 2, "failed": 0}
    assert U_DUP not in audits[0]["detail"]
    assert "dup@example.com" not in audits[0]["detail"]


def test_apply_disable_and_audit_failure_does_not_fail_main_op(env, monkeypatch):
    monkeypatch.setattr(vocab_router.settings, "VOCAB_BANK_FEATURE_FLAG_ENABLED", True)
    env["db"].fail_audit = True
    preview = _preview(env["client"], cohort_ids=[C1], enabled=False)
    receipt = preview["preview_receipt"]
    assert {k: v for k, v in preview.items() if k != "preview_receipt"} == {
        "targets": 2,
        "already": 1,
        "will_change": 1,
        "no_account": 1,
        "global_enabled": True,
    }
    applied = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1],
            "enabled": False,
            "dry_run": False,
            "expected_count": 1,
            "preview_receipt": receipt,
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert applied.status_code == 200
    assert applied.json() == {"changed": 1, "failed": 0}
    by_id = {u["id"]: u for u in env["db"].tables["users"]}
    assert by_id[U_ALREADY]["feature_flags"] == {"vocab_enabled": False}


def test_fail_closed_503_when_atomic_engine_or_prod_secret_missing(env, monkeypatch):
    preview = _preview(env["client"], cohort_ids=[C1], enabled=True)
    monkeypatch.setattr(vocab_router, "_db_engine", None)
    no_db = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C1],
            "enabled": True,
            "dry_run": False,
            "expected_count": preview["will_change"],
            "preview_receipt": preview["preview_receipt"],
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert no_db.status_code == 503
    assert env["db"].writes == []

    monkeypatch.setattr(vocab_router.settings, "ENVIRONMENT", "staging")
    monkeypatch.setattr(vocab_router.settings, "SUPABASE_SERVICE_KEY", "")
    no_secret = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [C1], "enabled": True, "dry_run": True},
        headers={"Authorization": "Bearer admin"},
    )
    assert no_secret.status_code == 503

    monkeypatch.setattr(vocab_router.settings, "SUPABASE_SERVICE_KEY", "configured-secret")

    def _boom(*_args, **_kwargs):
        raise RuntimeError("unexpected resolution failure")

    monkeypatch.setattr(vocab_router, "_resolve_bulk_vocab_targets", _boom)
    with pytest.raises(RuntimeError, match="unexpected resolution failure"):
        env["client"].post(
            "/admin/vocab/flag-bulk",
            json={"cohort_ids": [C1], "enabled": True, "dry_run": True},
            headers={"Authorization": "Bearer admin"},
        )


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
        json={"cohort_ids": [C1], "enabled": True, "dry_run": False, "preview_receipt": "v1.x.y"},
        headers={"Authorization": "Bearer admin"},
    )
    assert missing_expected.status_code == 422

    missing_receipt = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={"cohort_ids": [C1], "enabled": True, "dry_run": False, "expected_count": 1},
        headers={"Authorization": "Bearer admin"},
    )
    assert missing_receipt.status_code == 422


def test_200_cohort_list_keeps_receipt_compact(env):
    ids = [f"66666666-0000-4000-8000-{i:012d}" for i in range(200)]
    preview = _preview(env["client"], cohort_ids=ids, enabled=True)
    assert len(preview["preview_receipt"]) < 512


def test_all_cohorts_filters_active_in_db_and_paginates_past_page_cap(env):
    db = env["db"]
    db.page_cap = 500
    for i in range(600):
        db.tables["cohorts"].append(
            {"id": f"00000000-0000-4000-8000-{i:012d}", "name": f"Inactive {i}", "is_active": False, "archived_at": None}
        )
    for i in range(500):
        db.tables["cohorts"].append(
            {"id": f"55555555-0000-4000-8000-{i:012d}", "name": f"Active Filler {i}", "is_active": True, "archived_at": None}
        )
    c_page2 = "ffffffff-ffff-4fff-8fff-ffffffffffff"
    db.tables["cohorts"].append({"id": c_page2, "name": "Page 2 Active", "is_active": True, "archived_at": None})
    db.tables["student_cohort_memberships"].append(
        {"id": _u("m-page2"), "cohort_id": c_page2, "student_id": S_PAGE2, "is_active": True}
    )
    db.tables["students"].append({"id": S_PAGE2, "user_id": U_PAGE2, "cohort_id": c_page2})
    db.tables["users"].append({"id": U_PAGE2, "role": "student", "email": "p2@example.com", "feature_flags": {}})

    preview = _preview(env["client"], cohort_ids="all_cohorts", enabled=True)
    receipt = preview["preview_receipt"]
    assert {k: v for k, v in preview.items() if k != "preview_receipt"} == {
        "targets": 4,
        "already": 1,
        "will_change": 3,
        "no_account": 1,
        "global_enabled": False,
    }

    applied = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": "all_cohorts",
            "enabled": True,
            "dry_run": False,
            "expected_count": 3,
            "preview_receipt": receipt,
        },
        headers={"Authorization": "Bearer admin"},
    )
    assert applied.status_code == 200
    assert applied.json() == {"changed": 3, "failed": 0}
    by_id = {u["id"]: u for u in db.tables["users"]}
    assert by_id[U_PAGE2]["feature_flags"] == {"vocab_enabled": True}
    assert by_id[U_DUP]["feature_flags"] == {"flashcard_enabled": True, "vocab_enabled": True}
    assert by_id[U_STUDENT_ROLE]["feature_flags"] == {"vocab_enabled": True}
    assert by_id[U_LEGACY]["feature_flags"] == {}
    assert by_id[U_ARCH]["feature_flags"] == {}


def test_apply_bulk_vocab_in_transaction_on_real_postgres(monkeypatch):
    """Execute full single-TX eligibility + FOR SHARE/UPDATE + jsonb_set on real PG.

    Uses TEST_PG_URL; when REQUIRE_PG=1 a missing cluster fails instead of skipping.
    """
    import os
    from sqlalchemy import text
    from services.async_pg_engine import create_asyncpg_engine

    raw_url = (os.environ.get("TEST_PG_URL") or "").strip()
    if not raw_url:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("TEST_PG_URL is required")
        pytest.skip("Disposable TEST_PG_URL is not configured")

    if raw_url.startswith("postgres://"):
        url = raw_url.replace("postgres://", "postgresql+asyncpg://", 1)
    elif raw_url.startswith("postgresql://"):
        url = raw_url.replace("postgresql://", "postgresql+asyncpg://", 1)
    else:
        url = raw_url

    schema = f"vfb_tx_{uuid.uuid4().hex[:12]}"

    def _rewrite(stmt):
        rewritten = (
            str(stmt)
            .replace("public.cohorts", f"{schema}.cohorts")
            .replace("public.student_cohort_memberships", f"{schema}.student_cohort_memberships")
            .replace("public.students", f"{schema}.students")
            .replace("public.users", f"{schema}.users")
        )
        assert f"{schema}." in rewritten
        return text(rewritten)

    monkeypatch.setattr(vocab_router, "_LOCK_ELIGIBLE_COHORTS_SQL", _rewrite(vocab_router._LOCK_ELIGIBLE_COHORTS_SQL))
    monkeypatch.setattr(vocab_router, "_LOCK_ACTIVE_MEMBERSHIPS_SQL", _rewrite(vocab_router._LOCK_ACTIVE_MEMBERSHIPS_SQL))
    monkeypatch.setattr(vocab_router, "_LOCK_STUDENTS_SQL", _rewrite(vocab_router._LOCK_STUDENTS_SQL))
    monkeypatch.setattr(vocab_router, "_LOCK_USERS_SQL", _rewrite(vocab_router._LOCK_USERS_SQL))
    monkeypatch.setattr(vocab_router, "_BATCH_SET_VOCAB_ENABLED_SQL", _rewrite(vocab_router._BATCH_SET_VOCAB_ENABLED_SQL))

    c_active = str(uuid.uuid4())
    c_legacy = str(uuid.uuid4())
    s1, s2, s3, s_leg, s_arch = (str(uuid.uuid4()) for _ in range(5))
    u1, u2, u3, u_leg, u_arch = (str(uuid.uuid4()) for _ in range(5))

    async def _run():
        engine = create_asyncpg_engine(url)
        try:
            async with engine.begin() as conn:
                await conn.execute(text(f"CREATE SCHEMA {schema}"))
                await conn.execute(text(
                    f"CREATE TABLE {schema}.cohorts (id uuid PRIMARY KEY, is_active boolean NOT NULL, archived_at timestamptz)"
                ))
                await conn.execute(text(
                    f"CREATE TABLE {schema}.users (id uuid PRIMARY KEY, role text, email text, feature_flags jsonb)"
                ))
                await conn.execute(text(
                    f"CREATE TABLE {schema}.students (id uuid PRIMARY KEY, user_id uuid, cohort_id uuid, archived_at timestamptz)"
                ))
                await conn.execute(text(
                    f"CREATE TABLE {schema}.student_cohort_memberships "
                    "(id uuid PRIMARY KEY, cohort_id uuid NOT NULL, student_id uuid NOT NULL, is_active boolean NOT NULL)"
                ))
                await conn.execute(text(
                    f"INSERT INTO {schema}.cohorts VALUES "
                    "(CAST(:c1 AS uuid), true, NULL), (CAST(:c2 AS uuid), true, NULL)"
                ), {"c1": c_active, "c2": c_legacy})
                await conn.execute(text(
                    f"INSERT INTO {schema}.users VALUES "
                    "(CAST(:u1 AS uuid), 'student', 'a@example.com', CAST(:f1 AS jsonb)), "
                    "(CAST(:u2 AS uuid), 'user', 'b@example.com', NULL), "
                    "(CAST(:u3 AS uuid), 'student', 'c@example.com', CAST(:f3 AS jsonb)), "
                    "(CAST(:u4 AS uuid), 'student', 'd@example.com', CAST(:f4 AS jsonb)), "
                    "(CAST(:u5 AS uuid), 'student', 'arch@example.com', CAST(:f5 AS jsonb))"
                ), {
                    "u1": u1, "f1": json.dumps({"learner_v2": True, "vocab_curated_enabled": True}),
                    "u2": u2,
                    "u3": u3, "f3": "[]",
                    "u4": u_leg, "f4": json.dumps({"vocab_enabled": "yes", "flashcard_enabled": True}),
                    "u5": u_arch, "f5": json.dumps({}),
                })
                await conn.execute(text(
                    f"INSERT INTO {schema}.students VALUES "
                    "(CAST(:s1 AS uuid), CAST(:u1 AS uuid), CAST(:c1 AS uuid), NULL), "
                    "(CAST(:s2 AS uuid), CAST(:u2 AS uuid), CAST(:c1 AS uuid), NULL), "
                    "(CAST(:s3 AS uuid), CAST(:u3 AS uuid), CAST(:c1 AS uuid), NULL), "
                    "(CAST(:s4 AS uuid), CAST(:u4 AS uuid), CAST(:c2 AS uuid), NULL), "
                    "(CAST(:s5 AS uuid), CAST(:u5 AS uuid), CAST(:c1 AS uuid), now())"
                ), {
                    "s1": s1, "u1": u1, "s2": s2, "u2": u2, "s3": s3, "u3": u3,
                    "s4": s_leg, "u4": u_leg, "s5": s_arch, "u5": u_arch,
                    "c1": c_active, "c2": c_legacy,
                })
                await conn.execute(text(
                    f"INSERT INTO {schema}.student_cohort_memberships VALUES "
                    "(gen_random_uuid(), CAST(:c1 AS uuid), CAST(:s1 AS uuid), true), "
                    "(gen_random_uuid(), CAST(:c1 AS uuid), CAST(:s2 AS uuid), true), "
                    "(gen_random_uuid(), CAST(:c1 AS uuid), CAST(:s3 AS uuid), true), "
                    "(gen_random_uuid(), CAST(:c1 AS uuid), CAST(:s5 AS uuid), true)"
                ), {"c1": c_active, "s1": s1, "s2": s2, "s3": s3, "s5": s_arch})

            # Real 2-connection contention proof: conn_a holds FOR NO KEY UPDATE on cohorts
            # and FOR SHARE on memberships; conn_b with lock_timeout='200ms' must fail 55P03
            # on cohort archive, 337's FOR SHARE guard, and membership removal.
            from sqlalchemy.exc import DBAPIError
            async with engine.begin() as conn_a:
                await conn_a.execute(
                    vocab_router._LOCK_ELIGIBLE_COHORTS_SQL,
                    {"all_cohorts": False, "cohort_ids": [uuid.UUID(c_active)]},
                )
                await conn_a.execute(
                    vocab_router._LOCK_ACTIVE_MEMBERSHIPS_SQL,
                    {"cohort_ids": [uuid.UUID(c_active)]},
                )
                for label, contender_sql, contender_params in (
                    (
                        "cohort_archive",
                        f"UPDATE {schema}.cohorts SET is_active = false, archived_at = now() WHERE id = CAST(:cid AS uuid)",
                        {"cid": c_active},
                    ),
                    (
                        "guard_for_share",
                        f"SELECT id FROM {schema}.cohorts WHERE id = CAST(:cid AS uuid) FOR SHARE",
                        {"cid": c_active},
                    ),
                    (
                        "membership_remove",
                        f"UPDATE {schema}.student_cohort_memberships SET is_active = false WHERE student_id = CAST(:sid AS uuid)",
                        {"sid": s3},
                    ),
                ):
                    with pytest.raises(DBAPIError) as exc_info:
                        async with engine.begin() as conn_b:
                            await conn_b.execute(text("SET LOCAL lock_timeout = '200ms'"))
                            await conn_b.execute(text(contender_sql), contender_params)
                    orig = exc_info.value.orig
                    sqlstate = getattr(orig, "sqlstate", None)
                    err_text = str(exc_info.value).lower()
                    assert sqlstate == "55P03" or "lock timeout" in err_text or "lock_not_available" in err_text, (
                        f"{label}: expected 55P03/lock timeout, got sqlstate={sqlstate!r} err={exc_info.value}"
                    )

            target_ids = [u1, u2, u3, u_leg]
            # Simulate concurrent membership removal committed before apply -> rolls back 409 (0 writes).
            async with engine.begin() as conn:
                await conn.execute(text(
                    f"UPDATE {schema}.student_cohort_memberships SET is_active = false WHERE student_id = CAST(:s3 AS uuid)"
                ), {"s3": s3})
            with pytest.raises(vocab_router._BulkPreviewConflict):
                await vocab_router._apply_bulk_vocab_in_transaction(
                    cohort_ids=[c_active, c_legacy],
                    enabled=True,
                    expected_count=4,
                    expected_target_hash=vocab_router._hash_bulk_target_ids(target_ids),
                    receipt_exp=int(time.time()) + 600,
                    engine=engine,
                )
            async with engine.begin() as conn:
                u1_after_rollback = (await conn.execute(
                    text(f"SELECT feature_flags FROM {schema}.users WHERE id = CAST(:u1 AS uuid)"),
                    {"u1": u1},
                )).scalar_one()
            assert u1_after_rollback == {"learner_v2": True, "vocab_curated_enabled": True}

            # Re-activate s3 and apply atomically -> 4 eligible update (u_arch skipped), sibling keys survive.
            async with engine.begin() as conn:
                await conn.execute(text(
                    f"UPDATE {schema}.student_cohort_memberships SET is_active = true WHERE student_id = CAST(:s3 AS uuid)"
                ), {"s3": s3})
            changed = await vocab_router._apply_bulk_vocab_in_transaction(
                cohort_ids=[c_active, c_legacy],
                enabled=True,
                expected_count=4,
                expected_target_hash=vocab_router._hash_bulk_target_ids(target_ids),
                receipt_exp=int(time.time()) + 600,
                engine=engine,
            )
            async with engine.begin() as conn:
                rows = (await conn.execute(text(f"SELECT id::text, feature_flags FROM {schema}.users"))).all()
            return changed, {r[0]: r[1] for r in rows}
        finally:
            try:
                async with engine.begin() as conn:
                    await conn.execute(text(f"DROP SCHEMA IF EXISTS {schema} CASCADE"))
            finally:
                await engine.dispose()

    changed, by_id = asyncio.run(_run())
    assert changed == 4
    assert by_id[u1] == {"learner_v2": True, "vocab_curated_enabled": True, "vocab_enabled": True}
    assert by_id[u2] == {"vocab_enabled": True}
    assert by_id[u3] == {"vocab_enabled": True}
    assert by_id[u_leg] == {"vocab_enabled": True, "flashcard_enabled": True}
    assert by_id[u_arch] == {}