"""VOCAB-FLAG-BULK-COHORT-1 (#234, D-257): POST /admin/vocab/flag-bulk."""

from __future__ import annotations

import copy
import json
import logging
import time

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
        self.before_atomic_update = None

    def table(self, name: str):
        return _Query(self, name)


class _FakeSQLResult:
    def __init__(self, row):
        self._row = row

    def first(self):
        return self._row


class _FakeAsyncConn:
    """Simulates Postgres single-statement jsonb_set UPDATE semantics."""

    def __init__(self, db: _FakeDB):
        self._db = db

    async def execute(self, statement, params):
        sql = " ".join(str(statement).split())
        assert "UPDATE public.users" in sql
        assert "jsonb_set(" in sql
        assert "'{vocab_enabled}'" in sql

        user_id = params["user_id"]
        enabled = bool(params["enabled"])

        if user_id in self._db.fail_user_ids:
            raise RuntimeError(f"update failed for {user_id}")

        # Let tests inject a concurrent writer modifying another key right before
        # Postgres acquires the row lock and evaluates jsonb_set().
        if self._db.before_atomic_update is not None:
            self._db.before_atomic_update(user_id)

        user_row = next((r for r in self._db.tables["users"] if r.get("id") == user_id), None)
        if user_row is None:
            return _FakeSQLResult((False, False))

        raw_flags = user_row.get("feature_flags")
        flags = dict(raw_flags) if isinstance(raw_flags, dict) else {}
        current = flags.get("vocab_enabled") is True
        if current == enabled:
            return _FakeSQLResult((False, True))

        flags["vocab_enabled"] = enabled
        user_row["feature_flags"] = flags
        self._db.writes.append(("users", "jsonb_set", user_id, {"vocab_enabled": enabled}))
        return _FakeSQLResult((True, True))


class _FakeAsyncBegin:
    def __init__(self, db: _FakeDB):
        self._db = db

    async def __aenter__(self):
        return _FakeAsyncConn(self._db)

    async def __aexit__(self, *_exc):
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
        "targets": 3,        # u-dup (once!), u-already, u-student-role (archived + legacy inactive excluded)
        "already": 1,        # u-already
        "will_change": 2,    # u-dup, u-student-role
        "no_account": 1,     # s-noacc
        "global_enabled": False,
    }
    assert "u-dup" not in receipt
    assert "u-student-role" not in receipt
    assert env["db"].writes == []
    assert env["db"].tables["governance_audit"] == []
    assert "dup@example.com" not in caplog.text
    assert "u-dup" not in caplog.text


def test_explicit_cohort_ids_excludes_archived_inactive_and_dedupes(env):
    preview = _preview(env["client"], cohort_ids=[C1, C2, C_ARCH, C_LEGACY, C1], enabled=True)
    preview.pop("preview_receipt")
    assert preview == {
        "targets": 3,        # u-dup, u-already, u-student-role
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
    assert preview["will_change"] == 2  # u-dup, u-student-role

    # Swap cohort membership: remove s-student-role, add s-swap -> will_change stays 2!
    db.tables["student_cohort_memberships"] = [
        m for m in db.tables["student_cohort_memberships"] if m["student_id"] != "s-student-role"
    ]
    db.tables["student_cohort_memberships"].append(
        {"id": "m-swap", "cohort_id": C2, "student_id": "s-swap", "is_active": True}
    )
    db.tables["students"].append({"id": "s-swap", "user_id": "u-swap"})
    db.tables["users"].append(
        {"id": "u-swap", "role": "student", "email": "swap@example.com", "feature_flags": {}}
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
    assert db.tables["governance_audit"] == []
    by_id = {u["id"]: u for u in db.tables["users"]}
    assert by_id["u-dup"]["feature_flags"] == {"flashcard_enabled": True}
    assert by_id["u-swap"]["feature_flags"] == {}


def test_unrelated_concurrent_flag_edit_survives_atomic_vocab_update(env):
    db = env["db"]
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)

    # Simulate another admin editing unrelated keys on u-dup right before our
    # atomic jsonb_set UPDATE acquires the row lock in Postgres.
    def _concurrent_writer(uid: str):
        if uid == "u-dup":
            target = next(u for u in db.tables["users"] if u["id"] == "u-dup")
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
    by_id = {u["id"]: u for u in db.tables["users"]}
    assert by_id["u-dup"]["feature_flags"] == {
        "flashcard_enabled": True,
        "learner_v2": True,
        "vocab_curated_enabled": True,
        "vocab_enabled": True,
    }
    assert by_id["u-student-role"]["feature_flags"] == {"vocab_enabled": True}


def test_apply_rejects_tampered_expired_wrong_actor_cohort_and_operation_receipts(env, monkeypatch):
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    receipt = preview["preview_receipt"]

    # Non-ASCII receipt returns 409 (never 500)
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

    # Tampered signature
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

    # Wrong actor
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

    # Wrong cohort set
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

    # Wrong operation (disable instead of enable)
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

    # Expired receipt (exp <= current_time)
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


def test_apply_rejects_receipt_expiring_during_target_resolution(env, monkeypatch):
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    receipt = preview["preview_receipt"]
    orig_resolve = vocab_router._resolve_bulk_vocab_targets
    orig_time = time.time

    def _slow_resolve(*args, **kwargs):
        result = orig_resolve(*args, **kwargs)
        # Advance clock past expiry while target resolution was running.
        monkeypatch.setattr(vocab_router.time, "time", lambda: orig_time() + vocab_router._BULK_RECEIPT_TTL_SECONDS + 1)
        return result

    monkeypatch.setattr(vocab_router, "_resolve_bulk_vocab_targets", _slow_resolve)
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
    assert env["db"].tables["governance_audit"] == []


def test_apply_merges_flags_isolates_row_failure_and_writes_one_audit(env):
    preview = _preview(env["client"], cohort_ids=[C1, C2], enabled=True)
    env["db"].fail_user_ids.add("u-student-role")
    res = env["client"].post(
        "/admin/vocab/flag-bulk",
        json={
            "cohort_ids": [C2, C1],  # order-insensitive cohort normalization
            "enabled": True,
            "dry_run": False,
            "expected_count": 2,
            "preview_receipt": preview["preview_receipt"],
        },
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
    assert detail == {"enabled": True, "cohort_ids": [C2, C1], "changed": 1, "failed": 1}
    assert "u-dup" not in audits[0]["detail"]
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
    assert by_id["u-already"]["feature_flags"] == {"vocab_enabled": False}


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

    # Unrelated RuntimeError during target resolution must not be masked as missing receipt key.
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

    preview = _preview(env["client"], cohort_ids="all_cohorts", enabled=True)
    receipt = preview["preview_receipt"]
    assert {k: v for k, v in preview.items() if k != "preview_receipt"} == {
        "targets": 4,        # u-dup, u-already, u-student-role, u-page2
        "already": 1,        # u-already
        "will_change": 3,    # u-dup, u-student-role, u-page2
        "no_account": 1,     # s-noacc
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
    assert by_id["u-page2"]["feature_flags"] == {"vocab_enabled": True}
    assert by_id["u-dup"]["feature_flags"] == {"flashcard_enabled": True, "vocab_enabled": True}
    assert by_id["u-student-role"]["feature_flags"] == {"vocab_enabled": True}
    assert by_id["u-legacy"]["feature_flags"] == {}
    assert by_id["u-arch"]["feature_flags"] == {}


def test_set_vocab_enabled_sql_on_real_postgres():
    """Execute _SET_VOCAB_ENABLED_SQL against a disposable local PostgreSQL cluster.

    Uses TEST_PG_URL; when REQUIRE_PG=1 a missing cluster fails instead of skipping.
    """
    import asyncio
    import os
    import uuid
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

    schema = f"vfb_test_{uuid.uuid4().hex[:12]}"
    u_sibling = str(uuid.uuid4())
    u_null = str(uuid.uuid4())
    u_array = str(uuid.uuid4())
    u_bad_val = str(uuid.uuid4())
    u_missing = str(uuid.uuid4())

    sql = text(str(vocab_router._SET_VOCAB_ENABLED_SQL).replace("public.users", f"{schema}.users"))
    assert f"{schema}.users" in str(sql)

    async def _run():
        engine = create_asyncpg_engine(url)
        try:
            async with engine.begin() as conn:
                await conn.execute(text(f"CREATE SCHEMA {schema}"))
                await conn.execute(text(f"CREATE TABLE {schema}.users (id uuid PRIMARY KEY, feature_flags jsonb)"))
                await conn.execute(
                    text(
                        f"INSERT INTO {schema}.users (id, feature_flags) VALUES "
                        "(CAST(:u1 AS uuid), CAST(:f1 AS jsonb)), "
                        "(CAST(:u2 AS uuid), NULL), "
                        "(CAST(:u3 AS uuid), CAST(:f3 AS jsonb)), "
                        "(CAST(:u4 AS uuid), CAST(:f4 AS jsonb))"
                    ),
                    {
                        "u1": u_sibling,
                        "f1": json.dumps({"learner_v2": True, "vocab_curated_enabled": True}),
                        "u2": u_null,
                        "u3": u_array,
                        "f3": "[]",
                        "u4": u_bad_val,
                        "f4": json.dumps({"vocab_enabled": "yes", "flashcard_enabled": True}),
                    },
                )

            async with engine.begin() as conn:
                r1 = (await conn.execute(sql, {"user_id": u_sibling, "enabled": True})).first()
                r1_repeat = (await conn.execute(sql, {"user_id": u_sibling, "enabled": True})).first()
                r1_off = (await conn.execute(sql, {"user_id": u_sibling, "enabled": False})).first()
                r2 = (await conn.execute(sql, {"user_id": u_null, "enabled": True})).first()
                r3 = (await conn.execute(sql, {"user_id": u_array, "enabled": True})).first()
                r4 = (await conn.execute(sql, {"user_id": u_bad_val, "enabled": True})).first()
                r5 = (await conn.execute(sql, {"user_id": u_missing, "enabled": True})).first()
                rows = (await conn.execute(text(f"SELECT id::text, feature_flags FROM {schema}.users"))).all()

            by_id = {row[0]: row[1] for row in rows}
            return r1, r1_repeat, r1_off, r2, r3, r4, r5, by_id
        finally:
            try:
                async with engine.begin() as conn:
                    await conn.execute(text(f"DROP SCHEMA IF EXISTS {schema} CASCADE"))
            finally:
                await engine.dispose()

    r1, r1_repeat, r1_off, r2, r3, r4, r5, by_id = asyncio.run(_run())
    assert tuple(r1) == (True, True)
    assert tuple(r1_repeat) == (False, True)
    assert tuple(r1_off) == (True, True)
    assert tuple(r2) == (True, True)
    assert tuple(r3) == (True, True)
    assert tuple(r4) == (True, True)
    assert tuple(r5) == (False, False)
    assert by_id[u_sibling] == {"learner_v2": True, "vocab_curated_enabled": True, "vocab_enabled": False}
    assert by_id[u_null] == {"vocab_enabled": True}
    assert by_id[u_array] == {"vocab_enabled": True}
    assert by_id[u_bad_val] == {"vocab_enabled": True, "flashcard_enabled": True}
