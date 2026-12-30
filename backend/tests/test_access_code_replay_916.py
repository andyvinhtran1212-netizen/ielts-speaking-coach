"""Mục 916 · D-1188 — Idempotent access-code issuance replay tests.

Covers all 8 Phản biện conditions:
1. Plain INSERT (never upsert); 23505 on `id` vs `code` vs other columns.
2. Lookup by derived `id` BEFORE already_has_course, archived cohort, removed product.
3. Resume missing steps without reverting later admin actions (removed from code -> 409,
   locked account -> stays locked, active account with newer code -> untouched,
   removed from class -> stays out).
4. Compensating revoke re-reads `users.access_code_used` before revoking.
5. Deterministic uuid5 bound to (admin_id, route, client_request_id[, source_code_id]);
   missing admin_id rejected; cross-admin isolation.
6. Content match compares permissions as a set and expires_at as UTC instant;
   mismatch (incl. edited session_limit) returns 409 naming the existing code.
7. Audit dedup via deterministic id derived from (new_code_id, action); refill keeps
   both `refill` and `create` rows (and distinct refills of one source keep distinct rows).
"""
from __future__ import annotations

import asyncio
import sys
import uuid
from copy import deepcopy
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))

import httpx
import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from routers import admin as admin_module
from routers.admin import access_code_admin as aca
from services import access_code_gen as acg


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _PGError(Exception):
    def __init__(self, message: str, *, code: str = "23505", details: str = ""):
        super().__init__(message)
        self.code = code
        self.pgcode = code
        self.message = message
        self.details = details


class _Res:
    def __init__(self, data=None, count=None):
        self.data = [] if data is None else data
        self.count = count


class _FakeDB:
    """In-memory PostgREST stub with plain-INSERT semantics and op recording."""

    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "access_codes": [],
            "user_code_assignments": [],
            "users": [],
            "students": [],
            "student_cohort_memberships": [],
            "access_code_audit": [],
        }
        self.ops: list[tuple[str, str, object]] = []
        self.hooks: dict[tuple[str, str], object] = {}

    def table(self, name: str):
        return _Query(self, name)


class _Query:
    def __init__(self, db: _FakeDB, name: str):
        self.db = db
        self.name = name
        self.op = "select"
        self.payload = None
        self.filters: list[tuple[str, object]] = []
        self._limit: int | None = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def insert(self, payload, *_a, **_k):
        self.op = "insert"
        self.payload = payload
        return self

    def update(self, payload, *_a, **_k):
        self.op = "update"
        self.payload = payload
        return self

    def upsert(self, payload, *_a, **_k):
        self.op = "upsert"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def eq(self, col: str, val):
        self.filters.append((col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append((col, ("in", set(vals))))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for col, val in self.filters:
            if isinstance(val, tuple) and val[0] == "in":
                if row.get(col) not in val[1]:
                    return False
            elif row.get(col) != val:
                return False
        return True

    def execute(self):
        self.db.ops.append((self.name, self.op, deepcopy(self.payload)))
        hook = self.db.hooks.get((self.name, self.op))
        if callable(hook):
            handled = hook(self)
            if handled is not None:
                return handled

        rows = self.db.tables.setdefault(self.name, [])
        if self.op == "select":
            matched = [deepcopy(r) for r in rows if self._matches(r)]
            if self._limit is not None:
                matched = matched[:self._limit]
            return _Res(matched)

        if self.op == "insert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            inserted = []
            for raw in items:
                row = deepcopy(raw)
                if "id" not in row or not row["id"]:
                    row["id"] = str(uuid.uuid4())
                if self.name == "access_codes":
                    if any(r.get("id") == row["id"] for r in rows):
                        raise _PGError(
                            'duplicate key value violates unique constraint "access_codes_pkey"',
                            details=f"Key (id)=({row['id']}) already exists.",
                        )
                    if any(r.get("code") == row.get("code") for r in rows):
                        raise _PGError(
                            'duplicate key value violates unique constraint "access_codes_code_key"',
                            details=f"Key (code)=({row.get('code')}) already exists.",
                        )
                    row.setdefault("is_revoked", False)
                elif self.name == "user_code_assignments":
                    if any(r.get("user_id") == row["user_id"] and r.get("code_id") == row["code_id"] for r in rows):
                        raise _PGError(
                            'duplicate key value violates unique constraint "user_code_assignments_user_code_key"',
                            details=f"Key (user_id, code_id)=({row['user_id']}, {row['code_id']}) already exists.",
                        )
                elif self.name == "access_code_audit":
                    if any(r.get("id") == row["id"] for r in rows):
                        raise _PGError(
                            'duplicate key value violates unique constraint "access_code_audit_pkey"',
                            details=f"Key (id)=({row['id']}) already exists.",
                        )
                rows.append(row)
                inserted.append(deepcopy(row))
            return _Res(inserted)

        if self.op == "upsert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            out = []
            for raw in items:
                row = deepcopy(raw)
                if self.name == "user_code_assignments":
                    existing = next(
                        (r for r in rows if r.get("user_id") == row["user_id"] and r.get("code_id") == row["code_id"]),
                        None,
                    )
                    if existing is not None:
                        existing.update(row)
                        out.append(deepcopy(existing))
                        continue
                row.setdefault("id", str(uuid.uuid4()))
                rows.append(row)
                out.append(deepcopy(row))
            return _Res(out)

        if self.op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(deepcopy(self.payload))
                    updated.append(deepcopy(r))
            return _Res(updated)

        if self.op == "delete":
            kept = [r for r in rows if not self._matches(r)]
            self.db.tables[self.name] = kept
            return _Res([])

        raise AssertionError(f"Unsupported op {self.op}")


def _setup(monkeypatch, *, admin_id: str | None = "admin-1"):
    db = _FakeDB()
    db.tables["users"].append({
        "id": "u-1",
        "is_active": False,
        "access_code_used": None,
        "permissions": None,
    })
    db.tables["students"].append({
        "id": "st-1",
        "user_id": "u-1",
        "archived_at": None,
    })

    async def _require_admin(_authz):
        return {} if admin_id is None else {"id": admin_id}

    async def _refuse_archived(_cohort_id, context=""):
        return None

    async def _noop_backfill(*_a, **_k):
        return {"backfilled": 0, "backfill_failed": False, "backfill_partial": False}

    def _add_student(_db, *, student_id, cohort_id, added_by):
        existing = next(
            (r for r in db.tables["student_cohort_memberships"]
             if r["student_id"] == student_id and r["cohort_id"] == cohort_id),
            None,
        )
        if existing is not None:
            existing["is_active"] = True
            return
        db.tables["student_cohort_memberships"].append({
            "id": str(uuid.uuid4()),
            "student_id": student_id,
            "cohort_id": cohort_id,
            "is_active": True,
            "added_by": added_by,
        })

    monkeypatch.setattr(aca, "require_admin", _require_admin)
    monkeypatch.setattr(aca, "supabase_admin", db)
    monkeypatch.setattr(admin_module, "supabase_admin", db)
    monkeypatch.setattr(aca, "_refuse_archived_cohort", _refuse_archived)
    monkeypatch.setattr(aca, "add_student", _add_student)
    monkeypatch.setattr(aca, "safe_backfill_late_joiner", _noop_backfill)
    return db


# ── Condition 1: 23505 column detection + plain INSERT ───────────────────────


def test_collision_classifiers_distinguish_id_vs_code_vs_other():
    id_err = _PGError(
        'duplicate key value violates unique constraint "access_codes_pkey"',
        details="Key (id)=(abc) already exists.",
    )
    pkey_only = _PGError('duplicate key value violates unique constraint "access_codes_pkey"')
    code_err = _PGError(
        'duplicate key value violates unique constraint "access_codes_code_key"',
        details="Key (code)=(AAAA-BBBB-CCCC) already exists.",
    )
    other_err = _PGError(
        'duplicate key value violates unique constraint "user_code_assignments_user_code_key"',
        details="Key (user_id, code_id)=(u1, c1) already exists.",
    )

    assert acg.is_id_collision(id_err) is True
    assert acg._is_code_collision(id_err) is False

    assert acg.is_id_collision(pkey_only) is True
    assert acg._is_code_collision(pkey_only) is False

    assert acg.is_id_collision(code_err) is False
    assert acg._is_code_collision(code_err) is True

    assert acg.is_id_collision(other_err) is False
    assert acg._is_code_collision(other_err) is False


def test_insert_does_not_retry_on_id_collision():
    calls = 0

    class _Table:
        def select(self, *_a):
            return self

        def in_(self, *_a):
            return self

        def insert(self, _row):
            nonlocal calls
            calls += 1
            return self

        def execute(self):
            if calls == 0:
                return _Res([])
            raise _PGError(
                'duplicate key value violates unique constraint "access_codes_pkey"',
                details="Key (id)=(fixed-id) already exists.",
            )

    with pytest.raises(_PGError):
        acg.insert_one_with_unique_code(lambda: _Table(), {"id": "fixed-id"})
    assert calls == 1


# ── Condition 5: admin_id binding & UUID validation ──────────────────────────


def test_missing_admin_id_rejected_when_client_request_id_supplied(monkeypatch):
    _setup(monkeypatch, admin_id=None)
    req_id = str(uuid.uuid4())

    with pytest.raises(HTTPException) as exc1:
        _run(aca.generate_and_assign_code(
            aca.GenerateAndAssignRequest(user_id="u-1", client_request_id=req_id),
            authorization="Bearer x",
        ))
    assert exc1.value.status_code == 403

    with pytest.raises(HTTPException) as exc2:
        _run(aca.refill_code(
            "src-1",
            aca.RefillRequest(client_request_id=req_id),
            authorization="Bearer x",
        ))
    assert exc2.value.status_code == 403


def test_invalid_uuid_rejected():
    with pytest.raises(ValidationError):
        aca.GenerateAndAssignRequest(user_id="u-1", client_request_id="not-a-uuid")
    with pytest.raises(ValidationError):
        aca.RefillRequest(client_request_id="not-a-uuid")


def test_different_admin_derives_different_id_and_cannot_replay_other_admin_code(monkeypatch):
    db = _setup(monkeypatch, admin_id="admin-1")
    req_id = str(uuid.uuid4())

    first = _run(aca.generate_and_assign_code(
        aca.GenerateAndAssignRequest(user_id="u-1", permissions=["writing"], client_request_id=req_id),
        authorization="Bearer a1",
    ))
    assert "replayed" not in first

    async def _admin2(_authz):
        return {"id": "admin-2"}

    monkeypatch.setattr(aca, "require_admin", _admin2)
    second = _run(aca.generate_and_assign_code(
        aca.GenerateAndAssignRequest(user_id="u-1", permissions=["writing"], client_request_id=req_id),
        authorization="Bearer a2",
    ))
    assert second["code_id"] != first["code_id"]
    assert len(db.tables["access_codes"]) == 2


# ── Lost reply replay + Condition 7 (audit dedup) ────────────────────────────


def test_generate_and_assign_replay_returns_same_code_and_single_audit_row(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())
    body = aca.GenerateAndAssignRequest(
        user_id="u-1",
        permissions=["writing", "practice_single"],
        session_limit=10,
        expires_at="2026-12-20T23:59:59+07:00",
        client_request_id=req_id,
    )

    first = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    second = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))

    assert second["code_id"] == first["code_id"]
    assert second["code"] == first["code"]
    assert second["replayed"] is True
    assert len(db.tables["access_codes"]) == 1
    assert len(db.tables["user_code_assignments"]) == 1
    assert len(db.tables["access_code_audit"]) == 1
    assert db.tables["access_code_audit"][0]["action"] == "create"
    # Never used upsert on access_codes or user_code_assignments
    assert not [op for op in db.ops if op[0] in {"access_codes", "user_code_assignments"} and op[1] == "upsert"]


def test_without_client_request_id_keeps_legacy_behavior(monkeypatch):
    db = _setup(monkeypatch)
    body = aca.GenerateAndAssignRequest(user_id="u-1", permissions=["all"])
    r1 = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    r2 = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert r1["code_id"] != r2["code_id"]
    assert "replayed" not in r1 and "replayed" not in r2
    assert len(db.tables["access_codes"]) == 2


def test_refill_replay_keeps_both_refill_and_create_audit_rows(monkeypatch):
    db = _setup(monkeypatch)
    db.tables["access_codes"].append({
        "id": "src-1",
        "code": "OLD1-OLD2-OLD3",
        "is_used": True,
        "used_by": "u-1",
        "is_active": True,
        "is_revoked": False,
        "code_type": "direct",
        "cohort_id": "coh-1",
        "permissions": ["writing"],
        "session_limit": 5,
        "expires_at": None,
    })

    req1 = str(uuid.uuid4())
    first = _run(aca.refill_code("src-1", aca.RefillRequest(client_request_id=req1), authorization="Bearer x"))
    replay = _run(aca.refill_code("src-1", aca.RefillRequest(client_request_id=req1), authorization="Bearer x"))
    assert replay["new_code_id"] == first["new_code_id"]
    assert replay["replayed"] is True
    assert len(db.tables["access_codes"]) == 2
    assert sorted(r["action"] for r in db.tables["access_code_audit"]) == ["create", "refill"]

    # A second distinct refill of the same source keeps its own pair of audit rows.
    req2 = str(uuid.uuid4())
    second = _run(aca.refill_code("src-1", aca.RefillRequest(client_request_id=req2), authorization="Bearer x"))
    assert second["new_code_id"] != first["new_code_id"]
    assert sorted(r["action"] for r in db.tables["access_code_audit"]) == ["create", "create", "refill", "refill"]


# ── Condition 2: lookup by id BEFORE all other checks ────────────────────────


def test_product_code_replay_bypasses_already_has_course_and_removed_product(monkeypatch):
    db = _setup(monkeypatch)
    prod_id = str(uuid.uuid4())
    course_id = str(uuid.uuid4())
    ent_state = {"has_course": False, "product_exists": True}

    def _resolve_product(pid, grant_days, grant_credits, cohort_id):
        if not ent_state["product_exists"]:
            raise HTTPException(422, {"error_code": "product_not_found", "message": "gone"})
        return {
            "product_id": pid,
            "grant_days": grant_days or 30,
            "grant_credits": grant_credits if grant_credits is not None else 5,
            "permissions": ["writing", "practice_full"],
        }

    from services import entitlements as ent_mod
    monkeypatch.setattr(aca, "resolve_product_code_grant", _resolve_product)
    monkeypatch.setattr(ent_mod, "fetch_products", lambda ids: {prod_id: {"id": prod_id, "course_id": course_id}})
    monkeypatch.setattr(ent_mod, "has_course_entitlement", lambda _u, _c: ent_state["has_course"])

    req_id = str(uuid.uuid4())
    body = aca.GenerateAndAssignRequest(
        user_id="u-1",
        code_type="mass",
        product_id=prod_id,
        grant_days=30,
        grant_credits=5,
        client_request_id=req_id,
    )
    first = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))

    # Now learner holds the course AND product was archived/removed!
    ent_state["has_course"] = True
    ent_state["product_exists"] = False
    replay = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert replay["code_id"] == first["code_id"]
    assert replay["replayed"] is True
    assert len(db.tables["access_codes"]) == 1


def test_replay_bypasses_archived_cohort_check(monkeypatch):
    db = _setup(monkeypatch)
    archived = {"flag": False}

    async def _cohort_guard(_cohort_id, context=""):
        if archived["flag"]:
            raise HTTPException(409, {"error_code": "cohort_archived", "message": "archived"})

    monkeypatch.setattr(aca, "_refuse_archived_cohort", _cohort_guard)
    req_id = str(uuid.uuid4())
    body = aca.GenerateAndAssignRequest(
        user_id="u-1", code_type="direct", cohort_id="coh-1", client_request_id=req_id,
    )
    first = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    archived["flag"] = True
    replay = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert replay["code_id"] == first["code_id"]
    assert replay["replayed"] is True


# ── Condition 6: set permissions + instant expires_at + mismatch 409 ─────────


def test_content_comparison_set_permissions_instant_expiry_and_mismatch_409(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())

    first = _run(aca.generate_and_assign_code(
        aca.GenerateAndAssignRequest(
            user_id="u-1",
            permissions=["writing", "practice_single"],
            session_limit=10,
            expires_at="2026-12-20T23:59:59+07:00",
            client_request_id=req_id,
        ),
        authorization="Bearer x",
    ))

    # Different permission order + equivalent UTC timestamp -> matches!
    same = _run(aca.generate_and_assign_code(
        aca.GenerateAndAssignRequest(
            user_id="u-1",
            permissions=["practice_single", "writing"],
            session_limit=10,
            expires_at="2026-12-20T16:59:59Z",
            client_request_id=req_id,
        ),
        authorization="Bearer x",
    ))
    assert same["replayed"] is True

    # Different session_limit -> 409 naming already-issued code
    with pytest.raises(HTTPException) as exc:
        _run(aca.generate_and_assign_code(
            aca.GenerateAndAssignRequest(
                user_id="u-1",
                permissions=["writing", "practice_single"],
                session_limit=99,
                expires_at="2026-12-20T16:59:59Z",
                client_request_id=req_id,
            ),
            authorization="Bearer x",
        ))
    assert exc.value.status_code == 409
    assert first["code"] in str(exc.value.detail)

    # Admin edited session_limit of the already-issued code in between -> 409 naming code!
    db.tables["access_codes"][0]["session_limit"] = 42
    with pytest.raises(HTTPException) as exc2:
        _run(aca.generate_and_assign_code(
            aca.GenerateAndAssignRequest(
                user_id="u-1",
                permissions=["writing", "practice_single"],
                session_limit=10,
                expires_at="2026-12-20T16:59:59Z",
                client_request_id=req_id,
            ),
            authorization="Bearer x",
        ))
    assert exc2.value.status_code == 409
    assert first["code"] in str(exc2.value.detail)


# ── Condition 3: do NOT revert later admin actions ───────────────────────────


def test_replay_after_removed_from_code_returns_409_and_does_not_reactivate(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())
    body = aca.GenerateAndAssignRequest(user_id="u-1", permissions=["writing"], client_request_id=req_id)

    _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    # Admin removes user from code and locks account later
    db.tables["user_code_assignments"][0]["is_active"] = False
    db.tables["users"][0]["is_active"] = False

    with pytest.raises(HTTPException) as exc:
        _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert exc.value.status_code == 409
    assert exc.value.detail["error_code"] == "assignment_removed"
    assert db.tables["user_code_assignments"][0]["is_active"] is False
    assert db.tables["users"][0]["is_active"] is False


def test_replay_after_account_locked_keeps_account_locked(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())
    body = aca.GenerateAndAssignRequest(user_id="u-1", permissions=["writing"], client_request_id=req_id)

    first = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert db.tables["users"][0]["is_active"] is True
    assert db.tables["users"][0]["access_code_used"] == first["code"]

    # Admin locks account later (access_code_used remains this code)
    db.tables["users"][0]["is_active"] = False
    replay = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert replay["replayed"] is True
    assert db.tables["users"][0]["is_active"] is False


def test_replay_when_account_active_with_newer_code_does_not_overwrite(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())
    body = aca.GenerateAndAssignRequest(user_id="u-1", permissions=["writing"], client_request_id=req_id)

    _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    db.tables["users"][0]["access_code_used"] = "NEW-LATER-CODE"
    db.tables["users"][0]["permissions"] = ["all"]

    replay = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert replay["replayed"] is True
    assert db.tables["users"][0]["access_code_used"] == "NEW-LATER-CODE"
    assert db.tables["users"][0]["permissions"] == ["all"]


def test_replay_after_removed_from_class_does_not_re_add(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())
    body = aca.GenerateAndAssignRequest(
        user_id="u-1", code_type="direct", cohort_id="coh-1", client_request_id=req_id,
    )

    first = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert first["cohort_joined"] is True
    # Admin removes student from class later
    db.tables["student_cohort_memberships"][0]["is_active"] = False

    replay = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert replay["replayed"] is True
    assert replay["cohort_joined"] is False
    assert replay["cohort_join_reason"] == "left_cohort"
    assert db.tables["student_cohort_memberships"][0]["is_active"] is False


@pytest.mark.parametrize("still_in_class", [True, False])
def test_replay_gives_the_open_class_work_again_only_to_a_current_member(monkeypatch, still_in_class):
    """The first send joined the class, then its class work failed and the reply was lost."""
    db = _setup(monkeypatch)
    calls: list[tuple[str, list[str]]] = []

    async def _backfill(_db, cohort_id, student_ids):
        calls.append((cohort_id, list(student_ids)))
        failed = len(calls) == 1
        return {"backfilled": 0 if failed else 2, "backfill_failed": failed, "backfill_partial": False}

    monkeypatch.setattr(aca, "safe_backfill_late_joiner", _backfill)
    body = aca.GenerateAndAssignRequest(
        user_id="u-1", code_type="direct", cohort_id="coh-1", client_request_id=str(uuid.uuid4()),
    )
    first = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert (first["cohort_joined"], first["backfill_failed"]) == (True, True)
    db.tables["student_cohort_memberships"][0]["is_active"] = still_in_class

    replay = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert replay["replayed"] is True
    assert replay["code_id"] == first["code_id"]
    assert replay["cohort_joined"] is still_in_class
    assert calls == [("coh-1", ["st-1"])] * (2 if still_in_class else 1)
    assert replay["backfilled"] == (2 if still_in_class else 0)
    assert len(db.tables["student_cohort_memberships"]) == 1


# ── Resume after stopping at each write step + revoked code ──────────────────


@pytest.mark.parametrize("stage", ["after_code", "after_assign", "after_activate", "after_cohort"])
def test_replay_finishes_remaining_steps_after_partial_failure(monkeypatch, stage):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())
    derived_id = aca._derive_issuance_id("admin-1", "generate_and_assign", uuid.UUID(req_id))
    code_val = "PART-IAL1-CODE"

    db.tables["access_codes"].append({
        "id": derived_id,
        "code": code_val,
        "is_used": True,
        "used_by": "u-1",
        "used_at": "2026-12-20T00:00:00+00:00",
        "is_active": True,
        "is_revoked": False,
        "code_type": "direct",
        "cohort_id": "coh-1",
        "permissions": ["all"],
        "session_limit": None,
        "expires_at": None,
    })
    if stage in {"after_assign", "after_activate", "after_cohort"}:
        db.tables["user_code_assignments"].append({
            "id": "a-1",
            "user_id": "u-1",
            "code_id": derived_id,
            "is_active": True,
        })
    if stage in {"after_activate", "after_cohort"}:
        db.tables["users"][0]["is_active"] = True
        db.tables["users"][0]["access_code_used"] = code_val
        db.tables["users"][0]["permissions"] = ["all"]
    if stage == "after_cohort":
        db.tables["student_cohort_memberships"].append({
            "id": "m-1",
            "student_id": "st-1",
            "cohort_id": "coh-1",
            "is_active": True,
        })

    replay = _run(aca.generate_and_assign_code(
        aca.GenerateAndAssignRequest(
            user_id="u-1", code_type="direct", cohort_id="coh-1", client_request_id=req_id,
        ),
        authorization="Bearer x",
    ))
    assert replay["replayed"] is True
    assert replay["code_id"] == derived_id
    assert replay["cohort_joined"] is True
    assert len(db.tables["access_codes"]) == 1
    assert len(db.tables["user_code_assignments"]) == 1
    assert db.tables["users"][0]["is_active"] is True
    assert len(db.tables["student_cohort_memberships"]) == 1
    assert len(db.tables["access_code_audit"]) == 1


def test_replay_revoked_code_returns_409(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())
    derived_id = aca._derive_issuance_id("admin-1", "generate_and_assign", uuid.UUID(req_id))
    db.tables["access_codes"].append({
        "id": derived_id,
        "code": "REV1-REV2-REV3",
        "is_used": True,
        "used_by": "u-1",
        "is_active": False,
        "is_revoked": True,
        "code_type": "mass",
        "cohort_id": None,
        "permissions": ["all"],
    })
    with pytest.raises(HTTPException) as exc:
        _run(aca.generate_and_assign_code(
            aca.GenerateAndAssignRequest(user_id="u-1", client_request_id=req_id),
            authorization="Bearer x",
        ))
    assert exc.value.status_code == 409
    assert exc.value.detail["error_code"] == "client_request_id_revoked"
    assert "REV1-REV2-REV3" in str(exc.value.detail)


# ── Condition 4: concurrent requests where one fails activation ──────────────


def test_concurrent_insert_23505_replays_existing_code(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())
    derived_id = aca._derive_issuance_id("admin-1", "generate_and_assign", uuid.UUID(req_id))
    injected = {"done": False}

    def _race_on_insert(q):
        if injected["done"]:
            return None
        injected["done"] = True
        # Simulate another worker inserting the same derived_id right before our INSERT lands.
        db.tables["access_codes"].append({
            "id": derived_id,
            "code": "RACE-WIN1-CODE",
            "is_used": True,
            "used_by": "u-1",
            "is_active": True,
            "is_revoked": False,
            "code_type": "mass",
            "cohort_id": None,
            "permissions": ["all"],
            "session_limit": None,
            "expires_at": None,
        })
        db.tables["user_code_assignments"].append({
            "id": "a-win",
            "user_id": "u-1",
            "code_id": derived_id,
            "is_active": True,
        })
        raise _PGError(
            'duplicate key value violates unique constraint "access_codes_pkey"',
            details=f"Key (id)=({derived_id}) already exists.",
        )

    db.hooks[("access_codes", "insert")] = _race_on_insert
    res = _run(aca.generate_and_assign_code(
        aca.GenerateAndAssignRequest(user_id="u-1", client_request_id=req_id),
        authorization="Bearer x",
    ))
    assert res["code_id"] == derived_id
    assert res["code"] == "RACE-WIN1-CODE"
    assert res["replayed"] is True
    assert len(db.tables["access_codes"]) == 1


def test_activate_with_issued_code_skips_revoke_when_peer_finished_activation(monkeypatch):
    db = _setup(monkeypatch)
    db.tables["access_codes"].append({
        "id": "c-race",
        "code": "PEER-DONE-CODE",
        "used_by": "u-1",
        "is_active": True,
        "is_revoked": False,
        "permissions": ["all"],
    })
    db.tables["user_code_assignments"].append({
        "id": "a-race",
        "user_id": "u-1",
        "code_id": "c-race",
        "is_active": True,
    })

    def _peer_wins_then_error(user_id, code, permissions):
        # Peer request succeeded before our failure handler runs.
        db.tables["users"][0]["is_active"] = True
        db.tables["users"][0]["access_code_used"] = code
        raise RuntimeError("transient connection reset")

    monkeypatch.setattr(aca, "_activate_user_for_code", _peer_wins_then_error)
    with pytest.raises(RuntimeError):
        aca._activate_with_issued_code("u-1", db.tables["access_codes"][0])

    # Must NOT revoke the live grant that the peer request already activated!
    assert db.tables["access_codes"][0]["is_revoked"] is False
    assert db.tables["access_codes"][0]["is_active"] is True
    assert db.tables["user_code_assignments"][0]["is_active"] is True


def test_activate_with_issued_code_still_revokes_on_real_failure(monkeypatch):
    db = _setup(monkeypatch)
    db.tables["access_codes"].append({
        "id": "c-fail",
        "code": "FAIL-ACT1-CODE",
        "used_by": "u-1",
        "is_active": True,
        "is_revoked": False,
        "permissions": ["all"],
    })
    db.tables["user_code_assignments"].append({
        "id": "a-fail",
        "user_id": "u-1",
        "code_id": "c-fail",
        "is_active": True,
    })

    def _boom(_user_id, _code, _perms):
        raise HTTPException(409, "suspended")

    monkeypatch.setattr(aca, "_activate_user_for_code", _boom)
    with pytest.raises(HTTPException):
        aca._activate_with_issued_code("u-1", db.tables["access_codes"][0])

    assert db.tables["access_codes"][0]["is_revoked"] is True
    assert db.tables["access_codes"][0]["is_active"] is False
    assert db.tables["user_code_assignments"][0]["is_active"] is False


# ── Every compared field, and the refill route on its own ────────────────────

@pytest.mark.parametrize("field, value", [
    ("used_by", "u-2"),
    ("code_type", "staff"),
    ("cohort_id", "coh-9"),
    ("permissions", ["writing"]),
    ("session_limit", 7),
    ("expires_at", "2026-12-21T00:00:00Z"),
    ("product_id", "prod-9"),
    ("grant_days", 60),
    ("grant_credits", 9),
])
def test_each_compared_field_alone_refuses_the_replay(monkeypatch, field, value):
    db = _setup(monkeypatch)
    body = aca.GenerateAndAssignRequest(user_id="u-1", client_request_id=str(uuid.uuid4()))
    first = _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    db.tables["access_codes"][0][field] = value
    with pytest.raises(HTTPException) as exc:
        _run(aca.generate_and_assign_code(body, authorization="Bearer x"))
    assert exc.value.status_code == 409
    assert first["code"] in str(exc.value.detail)
    assert len(db.tables["access_codes"]) == 1


def _refill_source(db, source_id="src-1", **extra):
    db.tables["access_codes"].append({
        "id": source_id, "code": f"OLD-{source_id}", "is_used": True, "used_by": "u-1",
        "is_active": True, "is_revoked": False, "code_type": "direct", "cohort_id": "coh-1",
        "permissions": ["writing"], "session_limit": 5, "expires_at": None, **extra,
    })


def _refill(source_id, request_id):
    return _run(aca.refill_code(source_id, aca.RefillRequest(client_request_id=request_id),
                                authorization="Bearer x"))


def test_one_request_id_on_two_source_codes_issues_two_codes(monkeypatch):
    db = _setup(monkeypatch)
    _refill_source(db, "src-1")
    _refill_source(db, "src-2")
    request_id = str(uuid.uuid4())
    assert _refill("src-1", request_id)["new_code_id"] != _refill("src-2", request_id)["new_code_id"]


def test_refill_replay_survives_a_class_archived_after_the_first_send(monkeypatch):
    db = _setup(monkeypatch)
    _refill_source(db)
    request_id = str(uuid.uuid4())
    first = _refill("src-1", request_id)

    async def archived(_cohort_id, context=""):
        raise HTTPException(409, "archived")

    monkeypatch.setattr(aca, "_refuse_archived_cohort", archived)
    replay = _refill("src-1", request_id)
    assert replay["replayed"] is True and replay["new_code_id"] == first["new_code_id"]


def test_refill_replay_of_a_revoked_code_is_refused(monkeypatch):
    db = _setup(monkeypatch)
    _refill_source(db)
    request_id = str(uuid.uuid4())
    first = _refill("src-1", request_id)
    db.tables["access_codes"][1]["is_revoked"] = True
    with pytest.raises(HTTPException) as exc:
        _refill("src-1", request_id)
    assert exc.value.status_code == 409 and first["new_code"] in str(exc.value.detail)


def test_refill_replay_with_changed_content_is_refused(monkeypatch):
    db = _setup(monkeypatch)
    _refill_source(db)
    request_id = str(uuid.uuid4())
    first = _refill("src-1", request_id)
    db.tables["access_codes"][1]["session_limit"] = 42
    with pytest.raises(HTTPException) as exc:
        _refill("src-1", request_id)
    assert exc.value.status_code == 409 and first["new_code"] in str(exc.value.detail)


def test_refill_that_loses_the_insert_race_returns_the_winning_code(monkeypatch):
    db = _setup(monkeypatch)
    _refill_source(db)
    request_id = str(uuid.uuid4())
    real, lookups = aca._find_code_by_id, []

    def first_lookup_is_too_early(code_id):
        lookups.append(code_id)
        return None if len(lookups) == 1 and len(db.tables["access_codes"]) == 2 else real(code_id)

    first = _refill("src-1", request_id)
    winner = next(r for r in db.tables["access_codes"] if r["id"] == first["new_code_id"])

    def refused(_q):
        raise _PGError("duplicate key value violates unique constraint",
                       details=f"Key (id)=({winner['id']}) already exists.")

    db.hooks[("access_codes", "insert")] = refused
    monkeypatch.setattr(aca, "_find_code_by_id", first_lookup_is_too_early)
    replay = _refill("src-1", request_id)
    assert replay["replayed"] is True and replay["new_code"] == winner["code"]


def test_replay_code_id_retries_uncertain_assignment_and_revokes_orphan_on_double_failure(monkeypatch):
    import httpx

    db = _setup(monkeypatch)
    attempts = []

    def _flaky_ensure(cid, uid, aid, reason, code):
        attempts.append((cid, uid, code))
        if len(attempts) == 1:
            raise httpx.ReadTimeout("timed out")

    monkeypatch.setattr(aca, "_ensure_assignment_for_replay", _flaky_ensure)
    cid_ok = str(uuid.uuid4())
    created = aca._issue_code_and_assign(
        user_id="u-1", admin_id="adm-1", reason="replay", code_id=cid_ok,
    )
    assert len(attempts) == 2
    row_ok = next(r for r in db.tables["access_codes"] if r["id"] == created["id"])
    assert row_ok.get("is_revoked") is not True
    assert row_ok.get("is_active") is True

    # Double uncertain failure revokes the newly inserted orphan code.
    attempts.clear()

    def _always_timeout(cid, uid, aid, reason, code):
        attempts.append((cid, uid, code))
        raise httpx.ReadTimeout("timed out again")

    monkeypatch.setattr(aca, "_ensure_assignment_for_replay", _always_timeout)
    cid_fail = str(uuid.uuid4())
    with pytest.raises(httpx.ReadTimeout):
        aca._issue_code_and_assign(
            user_id="u-1", admin_id="adm-1", reason="replay", code_id=cid_fail,
        )
    assert len(attempts) == 2
    row_fail = next(r for r in db.tables["access_codes"] if r["id"] == cid_fail)
    assert row_fail["is_revoked"] is True
    assert row_fail["is_active"] is False


# ── Assignment fails twice inside one issuance (1210 + 1219 on the 916 path) ─


class _Lost(httpx.ReadTimeout):
    """The reply never came back, so the write may or may not have landed."""


def _issue(req_id):
    return _run(aca.generate_and_assign_code(
        aca.GenerateAndAssignRequest(user_id="u-1", client_request_id=req_id), authorization="Bearer x",
    ))


def test_resending_after_the_assignment_failed_twice_never_reports_the_revoked_code(monkeypatch):
    db = _setup(monkeypatch)
    req_id = str(uuid.uuid4())

    def _fail(_query):
        raise _Lost("timed out")

    db.hooks[("user_code_assignments", "insert")] = _fail
    with pytest.raises(_Lost):
        _issue(req_id)
    assert db.tables["access_codes"][0]["is_revoked"] is True

    db.hooks.clear()
    with pytest.raises(HTTPException) as exc:
        _issue(req_id)
    assert exc.value.status_code == 409
    assert exc.value.detail["error_code"] == "client_request_id_revoked"
    assert db.tables["user_code_assignments"] == []
    assert db.tables["users"][0]["is_active"] is False

    fresh = _issue(str(uuid.uuid4()))
    assert not fresh.get("replayed")
    assert [r["is_revoked"] for r in db.tables["access_codes"]] == [True, False]


@pytest.mark.parametrize("already_active", [False, True])
def test_a_slow_first_send_does_not_revoke_the_code_its_resend_already_delivered(monkeypatch, already_active):
    """The browser gave up on the first send and sent it again; the second one finished first."""
    db = _setup(monkeypatch)
    db.tables["users"][0]["is_active"] = already_active
    req_id = str(uuid.uuid4())
    seen: list = []

    def _slow_first_send(_query):
        if len(seen) >= 2:
            return None
        seen.append(None)
        if len(seen) == 2:
            seen.append(None)
            seen.append(_issue(req_id))
        raise _Lost("timed out")

    db.hooks[("user_code_assignments", "insert")] = _slow_first_send
    first = _issue(req_id)

    assert seen[-1]["replayed"] is True
    assert first["code_id"] == seen[-1]["code_id"]
    assert len(db.tables["access_codes"]) == 1
    assert db.tables["access_codes"][0]["is_revoked"] is False
    assert db.tables["user_code_assignments"][0]["is_active"] is True
    assert db.tables["users"][0]["is_active"] is True


@pytest.mark.parametrize("rival_lands", ["before_the_collision", "after_the_collision"])
@pytest.mark.parametrize("rival_user", ["u-1", "u-2"])
def test_a_rival_request_is_never_taken_for_our_own_row_after_a_code_collision(monkeypatch, rival_lands, rival_user):
    """The first code is taken; before the second try a rival stores a row under our request id."""
    db = _setup(monkeypatch)
    db.tables["users"].append({**db.tables["users"][0], "id": "u-2"})
    req_id, tries = str(uuid.uuid4()), []

    def _rival(row):
        db.tables["access_codes"].append({
            **row, "code": "RIVAL-CODE", "used_by": rival_user, "is_revoked": False,
        })

    def _insert(query):
        tries.append(dict(query.payload))
        if len(tries) == 1:
            if rival_lands == "before_the_collision":
                _rival(tries[0])
            raise _PGError('duplicate key value violates unique constraint "access_codes_code_key"',
                           details=f"Key (code)=({query.payload['code']}) already exists.")
        if len(tries) == 2 and rival_lands == "after_the_collision":
            _rival(tries[0])
        return None

    db.hooks[("access_codes", "insert")] = _insert
    if rival_user == "u-1":
        out = _issue(req_id)
        assert out["replayed"] is True and out["code"] == "RIVAL-CODE"
    else:
        with pytest.raises(HTTPException) as exc:
            _issue(req_id)
        assert exc.value.status_code == 409
        assert db.tables["user_code_assignments"] == []
    assert len(tries) == 2
    assert [r["code"] for r in db.tables["access_codes"]] == ["RIVAL-CODE"]
    assert db.tables["access_codes"][0]["is_revoked"] is False
