"""COURSEACCESS-0055 FR-006..FR-010 (G04-T06): codes that carry a product.

Activation refuses a code for a course the user already holds (409, before the
claim RPC); admin code creation validates product terms; a product code cannot
be reassigned; ``describe_code_grant`` is a read-only description. Legacy codes
(no ``product_id``) never reach any of the new branches (FR-008).
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
import pytest

import routers.auth as auth
from routers.admin import _common as admin_common
from services import entitlements as ent

USER, CODE_ID, PRODUCT, COURSE, COHORT = "u-1", "code-1", "prod-1", "course-1", "cohort-1"


class FakeQuery:
    def __init__(self, db, table):
        self.db, self.table, self.filters, self.op = db, table, {}, "select"

    def select(self, *_a, **_k): return self
    def eq(self, k, v): self.filters[k] = v; return self
    def limit(self, *_a): return self
    def in_(self, k, v): self.filters[k] = list(v); return self
    def update(self, values): self.op = "update"; self.db.writes.append((self.table, "update", values)); return self
    def insert(self, values): self.op = "insert"; self.db.writes.append((self.table, "insert", values)); return self

    def execute(self):
        if self.db.fail_tables.get(self.table):
            raise RuntimeError("db down")
        rows = [r for r in self.db.tables.get(self.table, [])
                if all(r.get(k) == v for k, v in self.filters.items() if not isinstance(v, list))]
        return SimpleNamespace(data=rows, count=len(rows))


class FakeDB:
    def __init__(self, **tables):
        self.tables, self.writes, self.rpcs, self.fail_tables = tables, [], [], {}

    def table(self, name): return FakeQuery(self, name)

    def rpc(self, name, params):
        if name == "fn_activate_attempt_check":
            return SimpleNamespace(execute=lambda: SimpleNamespace(data={"allowed": True, "retry_after_s": 0}))
        self.rpcs.append(name)   # the claim RPC: recorded, then fails so the flow stops here
        raise RuntimeError("stop at the claim")


def code_row(**kw):
    return {"id": CODE_ID, "code": "PRODCODE", "is_used": False, "is_revoked": False, "is_active": True,
            "used_by": None, "expires_at": None, "cohort_id": None, "grants_role": None,
            "permissions": [], "product_id": PRODUCT, "grant_credits": 8, "grant_days": None, **kw}


@pytest.fixture
def activate(monkeypatch, live_activate_rate_limit):
    def build(row, *, has_course, products=None, product_error=False):
        db = FakeDB(access_codes=[row])
        monkeypatch.setattr(auth, "supabase_admin", db)
        monkeypatch.setattr(auth, "get_supabase_user", AsyncMock(return_value={
            "id": USER, "email": "a@example.com", "user_metadata": {}}))

        def fetch(_ids):
            if product_error:
                raise RuntimeError("db down")
            return products if products is not None else {PRODUCT: {"id": PRODUCT, "course_id": COURSE}}
        calls = []
        monkeypatch.setattr(ent, "fetch_products", fetch)
        monkeypatch.setattr(ent, "has_course_entitlement",
                            lambda uid, cid, kinds=None: calls.append((uid, cid)) or has_course)
        app = FastAPI(); app.include_router(auth.router)
        client = TestClient(app, raise_server_exceptions=False)
        resp = client.post("/auth/activate", json={"access_code": "prodcode"}, headers={"Authorization": "Bearer x"})
        return db, calls, resp
    return build


def test_user_already_holding_the_course_gets_409_and_the_code_is_not_spent(activate):
    db, calls, resp = activate(code_row(), has_course=True)
    assert resp.status_code == 409
    assert resp.json()["detail"]["error_code"] == "already_has_course"
    assert calls == [(USER, COURSE)]            # only live entitlement rows (FR-009), same course
    assert db.rpcs == [] and db.writes == []     # nothing claimed, nothing written


def test_failed_product_read_fails_closed_with_503_and_unspent_code(activate):
    db, _calls, resp = activate(code_row(), has_course=False, product_error=True)
    assert resp.status_code == 503
    assert resp.json()["detail"]["error_code"] == "activation_unavailable"
    assert db.rpcs == [] and db.writes == []


def test_missing_product_fails_closed(activate):
    db, _c, resp = activate(code_row(), has_course=False, products={})
    assert resp.status_code == 503 and db.rpcs == []


def test_legacy_code_never_runs_the_product_check(activate):
    """FR-008: no product_id → the new branch is skipped; the flow continues to the
    claim RPC exactly as before (here the fake RPC stops it, which proves it got there)."""
    db, calls, _resp = activate(code_row(product_id=None, grant_credits=None), has_course=True)
    assert calls == []
    assert db.rpcs == ["fn_activation_serialize"]


def test_own_used_code_keeps_its_specific_400_message(activate):
    _db, calls, resp = activate(code_row(is_used=True, used_by=USER), has_course=True)
    assert resp.status_code == 400 and resp.json()["detail"] == "Bạn đã kích hoạt mã này rồi."
    assert calls == []


# ── admin: resolve_product_code_grant (FR-006 / FR-010) ─────────────────────

def _admin_db(monkeypatch, kind="class", archived=None):
    db = FakeDB(course_products=[{"id": PRODUCT, "kind": kind, "archived_at": archived}])
    monkeypatch.setattr(admin_common, "supabase_admin", db)
    return db


def test_legacy_fields_pass_through_untouched(monkeypatch):
    assert admin_common.resolve_product_code_grant(None, None, None, None) == {}
    with pytest.raises(HTTPException) as e:
        admin_common.resolve_product_code_grant(None, 30, None, None)
    assert e.value.status_code == 422


def test_product_code_forces_empty_permissions_and_keeps_terms(monkeypatch):
    _admin_db(monkeypatch)
    got = admin_common.resolve_product_code_grant(PRODUCT, 90, 8, COHORT)
    assert got == {"product_id": PRODUCT, "grant_days": 90, "grant_credits": 8, "permissions": []}


@pytest.mark.parametrize("kind,credits,cohort,archived", [
    ("online", 8, COHORT, None),        # FR-010
    ("class", None, COHORT, None),      # grant_credits required (0 allowed)
    ("class", 8, None, None),           # class product needs a class
    ("class", 8, COHORT, "2026-01-01"), # archived product
])
def test_invalid_product_terms_are_422(monkeypatch, kind, credits, cohort, archived):
    _admin_db(monkeypatch, kind=kind, archived=archived)
    with pytest.raises(HTTPException) as e:
        admin_common.resolve_product_code_grant(PRODUCT, None, credits, cohort)
    assert e.value.status_code == 422


def test_zero_credits_and_repractice_without_class_are_allowed(monkeypatch):
    _admin_db(monkeypatch, kind="repractice")
    got = admin_common.resolve_product_code_grant(PRODUCT, None, 0, None)
    assert got["grant_credits"] == 0 and got["permissions"] == []


def test_unknown_product_is_422(monkeypatch):
    monkeypatch.setattr(admin_common, "supabase_admin", FakeDB(course_products=[]))
    with pytest.raises(HTTPException) as e:
        admin_common.resolve_product_code_grant(PRODUCT, None, 5, COHORT)
    assert e.value.status_code == 422


# ── describe_code_grant: pure read ──────────────────────────────────────────

def test_describe_legacy_code_is_empty(monkeypatch):
    db = FakeDB()
    monkeypatch.setattr(ent, "supabase_admin", db)
    out = ent.describe_code_grant({"id": CODE_ID, "product_id": None, "expires_at": None}, USER)
    assert out["kind"] is None and out["days"] is None and out["ai_credits"] is None
    assert out["already_has_course"] is False and db.writes == []


def test_describe_product_code_uses_code_terms_and_writes_nothing(monkeypatch):
    db = FakeDB(
        course_products=[{"id": PRODUCT, "course_id": COURSE, "kind": "class", "title": "Khoá A",
                          "short_title": "A", "access_days": 365}],
        cohorts=[{"id": COHORT, "name": "Lớp 1"}])
    monkeypatch.setattr(ent, "supabase_admin", db)
    monkeypatch.setattr(ent, "has_course_entitlement", lambda *_a, **_k: True)
    row = code_row(grant_days=30, cohort_id=COHORT, expires_at="2027-01-31T00:00:00+00:00")
    out = ent.describe_code_grant(row, USER)
    assert (out["kind"], out["course_label"], out["cohort_label"]) == ("class", "A", "Lớp 1")
    assert out["days"] == 30 and out["ai_credits"] == 8       # grant_days beats product.access_days
    assert out["already_has_course"] is True and out["code_expires_on"] == "2027-01-31"
    assert db.writes == []
    # No grant_days → falls back to the product's access_days.
    assert ent.describe_code_grant(code_row(cohort_id=COHORT), USER)["days"] == 365


# ── admin routes (called directly; require_admin and the DB are faked) ──────

import asyncio
from routers.admin import access_code_admin, access_codes as access_codes_routes


def _run(coro):
    return asyncio.new_event_loop().run_until_complete(coro)


def test_generate_stores_product_terms_and_forces_empty_permissions(monkeypatch):
    _admin_db(monkeypatch)
    captured = {}

    async def admin(_auth): return {"id": "admin-1"}

    def insert_many(_table, rows):
        captured["rows"] = rows
        return SimpleNamespace(data=[{**r, "id": f"c{i}", "code": f"X{i}"} for i, r in enumerate(rows)]), ["X0"]
    monkeypatch.setattr(access_codes_routes, "require_admin", admin)
    monkeypatch.setattr(access_codes_routes, "insert_with_unique_codes", insert_many)
    monkeypatch.setattr(access_codes_routes, "_audit_entitlement", lambda *a, **k: None)

    async def not_archived(*_a, **_k): return None
    monkeypatch.setattr(access_codes_routes, "_refuse_archived_cohort", not_archived)
    body = admin_common.GenerateCodesRequest(count=1, permissions=["all"], code_type="direct", cohort_id=COHORT,
                                             product_id=PRODUCT, grant_credits=8, grant_days=60)
    _run(access_codes_routes.generate_access_codes(body, "Bearer x"))
    row = captured["rows"][0]
    assert row["permissions"] == [] and row["product_id"] == PRODUCT
    assert (row["grant_credits"], row["grant_days"]) == (8, 60)


def test_generate_without_product_is_unchanged(monkeypatch):
    captured = {}

    async def admin(_auth): return {"id": "admin-1"}

    def insert_many(_table, rows):
        captured["rows"] = rows
        return SimpleNamespace(data=rows), ["X0"]
    monkeypatch.setattr(access_codes_routes, "require_admin", admin)
    monkeypatch.setattr(access_codes_routes, "insert_with_unique_codes", insert_many)
    monkeypatch.setattr(access_codes_routes, "_audit_entitlement", lambda *a, **k: None)

    async def not_archived(*_a, **_k): return None
    monkeypatch.setattr(access_codes_routes, "_refuse_archived_cohort", not_archived)
    body = admin_common.GenerateCodesRequest(count=1, permissions=["all"])
    _run(access_codes_routes.generate_access_codes(body, "Bearer x"))
    row = captured["rows"][0]
    assert row["permissions"] == ["all"] and "product_id" not in row


def test_reassign_of_a_product_code_is_409_and_touches_nothing(monkeypatch):
    db = FakeDB(access_codes=[{"id": CODE_ID, "code": "C", "permissions": [], "is_revoked": False,
                               "product_id": PRODUCT}])

    async def admin(_auth): return {"id": "admin-1"}
    monkeypatch.setattr(access_code_admin, "require_admin", admin)
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)
    body = access_code_admin.ReassignRequest(from_user_id="a", to_user_id="b", reason="x" * 12)
    with pytest.raises(HTTPException) as e:
        _run(access_code_admin.reassign_code(CODE_ID, body, "Bearer x"))
    assert e.value.status_code == 409
    assert e.value.detail["error_code"] == "product_code_not_reassignable"
    assert db.writes == []


def test_refill_of_a_product_code_is_409_and_creates_nothing(monkeypatch):
    db = FakeDB(access_codes=[{"id": CODE_ID, "code": "C", "permissions": [], "is_revoked": False,
                               "used_by": USER, "code_type": "direct", "cohort_id": None,
                               "product_id": PRODUCT}])

    async def admin(_auth): return {"id": "admin-1"}
    monkeypatch.setattr(access_code_admin, "require_admin", admin)
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)

    def boom(*_a, **_k):
        raise AssertionError("a refill of a product code must not issue a legacy code")
    monkeypatch.setattr(access_code_admin, "_issue_code_and_assign", boom)
    body = access_code_admin.RefillRequest(reason="x" * 12)
    with pytest.raises(HTTPException) as e:
        _run(access_code_admin.refill_code(CODE_ID, body, "Bearer x"))
    assert e.value.status_code == 409
    assert e.value.detail["error_code"] == "product_code_not_refillable"
    assert db.writes == []


def test_patch_cannot_change_terms_of_a_used_code(monkeypatch):
    db = FakeDB(access_codes=[{"id": CODE_ID, "is_used": True, "used_by": USER, "cohort_id": None,
                               "product_id": PRODUCT, "grant_days": None, "grant_credits": 8}])

    async def admin(_auth): return {"id": "admin-1"}
    monkeypatch.setattr(access_code_admin, "require_admin", admin)
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)
    with pytest.raises(HTTPException) as e:
        _run(access_code_admin.patch_access_code(
            CODE_ID, admin_common.PatchCodeRequest(grant_credits=99), "Bearer x"))
    assert e.value.status_code == 409 and db.writes == []


def test_patch_unused_code_validates_merged_terms_and_clears_permissions(monkeypatch):
    db = FakeDB(access_codes=[{"id": CODE_ID, "is_used": False, "used_by": None, "cohort_id": COHORT,
                               "product_id": PRODUCT, "grant_days": None, "grant_credits": 8}],
                course_products=[{"id": PRODUCT, "kind": "class", "archived_at": None}])

    async def admin(_auth): return {"id": "admin-1"}
    monkeypatch.setattr(access_code_admin, "require_admin", admin)
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)
    monkeypatch.setattr(admin_common, "supabase_admin", db)
    monkeypatch.setattr(access_code_admin, "_audit_entitlement", lambda *a, **k: None)
    _run(access_code_admin.patch_access_code(CODE_ID, admin_common.PatchCodeRequest(grant_credits=12), "Bearer x"))
    update = [w for w in db.writes if w[0] == "access_codes" and w[1] == "update"][0][2]
    assert update["grant_credits"] == 12 and update["permissions"] == []


# ── HOLD round 1, item 2: one validation over the final state of an unused code ─

def _patch_world(monkeypatch, code, products=None):
    db = FakeDB(access_codes=[code],
                course_products=products or [{"id": PRODUCT, "kind": "class", "archived_at": None}])

    async def admin(_auth): return {"id": "admin-1"}
    monkeypatch.setattr(access_code_admin, "require_admin", admin)
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)
    monkeypatch.setattr(admin_common, "supabase_admin", db)
    monkeypatch.setattr(access_code_admin, "_audit_entitlement", lambda *a, **k: None)
    return db


def _unused(**kw):
    return {"id": CODE_ID, "is_used": False, "used_by": None, "cohort_id": COHORT, "product_id": PRODUCT,
            "grant_days": None, "grant_credits": 8, "grants_role": None, "code_type": "direct", **kw}


def test_patch_cannot_attach_a_product_to_an_instructor_code(monkeypatch):
    db = _patch_world(monkeypatch, _unused(product_id=None, grant_credits=None, grants_role="instructor"))
    with pytest.raises(HTTPException) as e:
        _run(access_code_admin.patch_access_code(
            CODE_ID, admin_common.PatchCodeRequest(product_id=PRODUCT, grant_credits=5), "Bearer x"))
    assert e.value.status_code == 422 and db.writes == []


def test_class_only_edit_cannot_strip_the_class_of_an_unused_class_product_code(monkeypatch):
    db = _patch_world(monkeypatch, _unused(code_type="mass"))
    with pytest.raises(HTTPException) as e:
        _run(access_code_admin.patch_access_code(
            CODE_ID, admin_common.PatchCodeRequest(cohort_id=None), "Bearer x"))
    assert e.value.status_code == 422 and db.writes == []


def test_class_only_edit_of_a_legacy_code_is_untouched(monkeypatch):
    db = _patch_world(monkeypatch, _unused(product_id=None, grant_credits=None, code_type="mass", cohort_id=None))
    _run(access_code_admin.patch_access_code(
        CODE_ID, admin_common.PatchCodeRequest(notes="x"), "Bearer x"))
    assert [w[2] for w in db.writes if w[1] == "update"] == [{"notes": "x"}]


def test_used_product_code_keeps_a_notes_edit_that_resends_the_class(monkeypatch):
    db = _patch_world(monkeypatch, _unused(is_used=True, used_by=USER))
    _run(access_code_admin.patch_access_code(
        CODE_ID, admin_common.PatchCodeRequest(cohort_id=COHORT, notes="n"), "Bearer x"))
    update = [w[2] for w in db.writes if w[1] == "update"][0]
    assert update == {"cohort_id": COHORT, "notes": "n"}


def test_generate_rejects_an_instructor_code_with_a_product_via_the_shared_check(monkeypatch):
    _admin_db(monkeypatch)
    with pytest.raises(HTTPException) as e:
        admin_common.resolve_product_code_grant(PRODUCT, None, 5, COHORT, "instructor")
    assert e.value.status_code == 422


def test_permission_only_patch_of_a_product_code_stores_empty_permissions(monkeypatch):
    """Codex P2: used or unused, a product code never keeps a permission list."""
    for used in (False, True):
        db = _patch_world(monkeypatch, _unused(is_used=used, used_by=USER if used else None))
        _run(access_code_admin.patch_access_code(
            CODE_ID, admin_common.PatchCodeRequest(permissions=["all"]), "Bearer x"))
        update = [w[2] for w in db.writes if w[1] == "update"][0]
        assert update == {"permissions": []}


def test_permission_only_patch_of_a_legacy_code_is_unchanged(monkeypatch):
    db = _patch_world(monkeypatch, _unused(product_id=None, grant_credits=None, cohort_id=None, code_type="mass"))
    _run(access_code_admin.patch_access_code(
        CODE_ID, admin_common.PatchCodeRequest(permissions=["practice_single"]), "Bearer x"))
    assert [w[2] for w in db.writes if w[1] == "update"] == [{"permissions": ["practice_single"]}]


# ── Migration 511 mapping: the DB refusal under the learner lock becomes a 409 ──

class _RpcDB(FakeDB):
    def __init__(self, receipt, **tables):
        super().__init__(**tables)
        self.receipt = receipt

    def rpc(self, name, params):
        if name == "fn_activate_attempt_check":
            return SimpleNamespace(execute=lambda: SimpleNamespace(data={"allowed": True, "retry_after_s": 0}))
        self.rpcs.append(name)
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=self.receipt))


def _race_client(monkeypatch, *, held_after):
    db = _RpcDB({"status": "activation_error", "phase": "claim", "sqlstate": "P0001"},
                access_codes=[code_row()])
    monkeypatch.setattr(auth, "supabase_admin", db)
    monkeypatch.setattr(auth, "get_supabase_user", AsyncMock(return_value={
        "id": USER, "email": "a@example.com", "user_metadata": {}}))
    state = {"calls": 0}

    def held(*_a, **_k):
        state["calls"] += 1
        return held_after if state["calls"] > 1 else False        # False at the pre-check, then the race result
    monkeypatch.setattr(ent, "fetch_products", lambda _ids: {PRODUCT: {"id": PRODUCT, "course_id": COURSE}})
    monkeypatch.setattr(ent, "has_course_entitlement", held)
    app = FastAPI(); app.include_router(auth.router)
    client = TestClient(app, raise_server_exceptions=False)
    return db, client.post("/auth/activate", json={"access_code": "prodcode"}, headers={"Authorization": "Bearer x"})


def test_a_claim_rolled_back_by_a_concurrent_grant_is_reported_as_already_has_course(live_activate_rate_limit, monkeypatch):
    db, resp = _race_client(monkeypatch, held_after=True)
    assert db.rpcs == ["fn_activation_serialize"]
    assert resp.status_code == 409 and resp.json()["detail"]["error_code"] == "already_has_course"


def test_any_other_claim_failure_keeps_the_generic_error(live_activate_rate_limit, monkeypatch):
    _db, resp = _race_client(monkeypatch, held_after=False)
    assert resp.status_code == 500 and "already_has_course" not in resp.text


def test_generate_and_assign_maps_the_trigger_refusal_to_409(monkeypatch):
    db = FakeDB(users=[{"id": USER}], course_products=[{"id": PRODUCT, "kind": "class", "archived_at": None}])

    async def admin(_auth): return {"id": "admin-1"}
    monkeypatch.setattr(access_code_admin, "require_admin", admin)
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)
    monkeypatch.setattr(admin_common, "supabase_admin", db)
    monkeypatch.setattr(ent, "fetch_products", lambda _ids: {PRODUCT: {"id": PRODUCT, "course_id": COURSE}})
    monkeypatch.setattr(ent, "has_course_entitlement", lambda *_a, **_k: False)   # pre-check passes: the race

    async def not_archived(*_a, **_k): return None
    monkeypatch.setattr(access_code_admin, "_refuse_archived_cohort", not_archived)

    def trigger_refuses(**_kw):
        raise RuntimeError("{'message': 'already_has_course', 'code': 'P0001'}")
    monkeypatch.setattr(access_code_admin, "_issue_code_and_assign", trigger_refuses)
    body = access_code_admin.GenerateAndAssignRequest(user_id=USER, code_type="direct", cohort_id=COHORT,
                                                     product_id=PRODUCT, grant_credits=5)
    with pytest.raises(HTTPException) as e:
        _run(access_code_admin.generate_and_assign_code(body, "Bearer x"))
    assert e.value.status_code == 409 and e.value.detail["error_code"] == "already_has_course"


@pytest.mark.parametrize("sqlstate", ["40P01", "55P03"])
def test_generate_and_assign_reports_a_grant_deadlock_or_lock_timeout_as_retryable(monkeypatch, sqlstate):
    db = FakeDB(users=[{"id": USER}], course_products=[{"id": PRODUCT, "kind": "class", "archived_at": None}])

    async def admin(_auth): return {"id": "admin-1"}
    monkeypatch.setattr(access_code_admin, "require_admin", admin)
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)
    monkeypatch.setattr(admin_common, "supabase_admin", db)
    monkeypatch.setattr(ent, "fetch_products", lambda _ids: {PRODUCT: {"id": PRODUCT, "course_id": COURSE}})
    monkeypatch.setattr(ent, "has_course_entitlement", lambda *_a, **_k: False)

    async def not_archived(*_a, **_k): return None
    monkeypatch.setattr(access_code_admin, "_refuse_archived_cohort", not_archived)

    def deadlock(**_kw):
        raise RuntimeError("{'message': 'deadlock detected', 'code': '%s'}" % sqlstate)
    monkeypatch.setattr(access_code_admin, "_issue_code_and_assign", deadlock)
    body = access_code_admin.GenerateAndAssignRequest(user_id=USER, code_type="direct", cohort_id=COHORT,
                                                     product_id=PRODUCT, grant_credits=5)
    with pytest.raises(HTTPException) as e:
        _run(access_code_admin.generate_and_assign_code(body, "Bearer x"))
    assert e.value.status_code == 503 and e.value.detail["error_code"] == "grant_conflict"
    assert e.value.headers == {"Retry-After": "2"}
