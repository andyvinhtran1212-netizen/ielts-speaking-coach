"""H37: the five Low items of the SA review of #2768 (COURSEACCESS-0055 G04-T06).

SA comment: https://github.com/andyvinhtran1212-netizen/ielts-speaking-coach/pull/2768#issuecomment-7271747868
L1 PATCH error_code, L2 missing-product pre-check, L3 lock_timeout in the grant,
L4 describe_code_grant inputs, L5 rollback postcondition (PostgreSQL parts run with TEST_PG_URL).
"""
import asyncio
import os
import re

import asyncpg
import pytest
import pytest_asyncio
from fastapi import HTTPException

import test_access_code_product_t06 as t06
import test_migration_511_access_code_one_live_grant as m511
from routers.admin import _common as admin_common, access_code_admin
from services import entitlements as ent
from test_migration_511_access_code_one_live_grant import pg  # noqa: F401  (fixture)


def _admin(monkeypatch, db):
    async def admin(_auth): return {"id": "admin-1"}
    monkeypatch.setattr(access_code_admin, "require_admin", admin)
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)
    monkeypatch.setattr(admin_common, "supabase_admin", db)


# L1 ─────────────────────────────────────────────────────────────────────────
def test_l1_patch_of_a_used_code_answers_error_code_code_used(monkeypatch):
    db = t06.FakeDB(access_codes=[{"id": t06.CODE_ID, "is_used": True, "used_by": t06.USER, "cohort_id": None,
                                   "product_id": t06.PRODUCT, "grant_days": None, "grant_credits": 8}])
    _admin(monkeypatch, db)
    with pytest.raises(HTTPException) as e:
        t06._run(access_code_admin.patch_access_code(
            t06.CODE_ID, admin_common.PatchCodeRequest(grant_credits=99), "Bearer x"))
    assert e.value.status_code == 409 and e.value.detail["error_code"] == "code_used"
    assert db.writes == []


# L2 ─────────────────────────────────────────────────────────────────────────
def test_l2_generate_and_assign_with_a_vanished_product_is_a_clear_422_before_any_write(monkeypatch):
    db = t06.FakeDB(users=[{"id": t06.USER}], course_products=[{"id": t06.PRODUCT, "kind": "class", "archived_at": None}])
    _admin(monkeypatch, db)
    monkeypatch.setattr(ent, "fetch_products", lambda _ids: {})          # gone since validation

    def boom(**_kw): raise AssertionError("must not write")
    monkeypatch.setattr(access_code_admin, "_issue_code_and_assign", boom)
    body = access_code_admin.GenerateAndAssignRequest(user_id=t06.USER, code_type="direct", cohort_id=t06.COHORT,
                                                     product_id=t06.PRODUCT, grant_credits=5)
    with pytest.raises(HTTPException) as e:
        t06._run(access_code_admin.generate_and_assign_code(body, "Bearer x"))
    assert e.value.status_code == 422 and e.value.detail["error_code"] == "product_not_found"
    assert db.writes == []


# L4 ─────────────────────────────────────────────────────────────────────────
UID = "11111111-1111-1111-1111-111111111111"


@pytest.mark.parametrize("row,user", [
    ("not a dict", UID),
    (t06.code_row(), "  "),
    (t06.code_row(), None),
    (t06.code_row(grant_credits="8"), UID),
    (t06.code_row(grant_credits=True), UID),
    (t06.code_row(grant_credits=-1), UID),
    (t06.code_row(grant_days=0), UID),
    (t06.code_row(grant_days=99999), UID),
])
def test_l4_describe_code_grant_refuses_bad_inputs_without_touching_the_db(monkeypatch, row, user):
    db = t06.FakeDB()
    monkeypatch.setattr(ent, "supabase_admin", db)
    with pytest.raises(ValueError):
        ent.describe_code_grant(row, user)
    assert db.writes == []


def test_l4_describe_code_grant_accepts_boundary_values(monkeypatch):
    db = t06.FakeDB(course_products=[{"id": t06.PRODUCT, "course_id": t06.COURSE, "kind": "repractice",
                                      "title": "T", "short_title": None, "access_days": None}])
    monkeypatch.setattr(ent, "supabase_admin", db)
    monkeypatch.setattr(ent, "has_course_entitlement", lambda *_a, **_k: False)
    out = ent.describe_code_grant(t06.code_row(grant_credits=0, grant_days=3650), UID)
    assert out["ai_credits"] == 0 and out["days"] == 3650 and out["course_label"] == "T"


# L3 / L5, static ────────────────────────────────────────────────────────────
def _fn(sql):
    return m511._body(sql).split("AS $$", 1)[1].split("$$;", 1)[0]


def test_l3_the_wait_for_the_learner_lock_is_bounded_before_it_is_taken():
    fn = _fn(m511.FORWARD)
    assert fn.index("set_config('lock_timeout', '5s', true)") < fn.index("fn_credit_lock_user(NEW.used_by)")
    assert "lock_timeout" in m511._body(m511.FORWARD).split("$postcondition$")[1]


def test_l5_the_rollback_postcondition_checks_search_path_execute_and_trigger():
    post = m511._body(m511.ROLLBACK).split("$postcondition$")[1]
    assert "proconfig = ARRAY['search_path=pg_catalog, pg_temp']" in post
    for role in ("anon", "authenticated", "service_role"):
        assert f"has_function_privilege('{role}'" in post
    assert "aclexplode" in post and "tgfoid = v_fn" in post and "NOT LIKE '%already_has_course%'" in post


# PostgreSQL ─────────────────────────────────────────────────────────────────
@pytest_asyncio.fixture(autouse=True)
async def _supabase_roles_with_their_real_attributes():
    """Repo Guard HOLD on #2780: the shared 511 fixture runs a bare ``CREATE ROLE
    service_role``. Roles are cluster-wide and survive the test, so when this file ran
    first on a clean cluster the role existed WITHOUT BYPASSRLS and every later test
    that only creates a missing role (class_action_log, account_erasure_job) failed.
    Create them here, before that fixture, with the attributes Supabase gives them, so
    the result no longer depends on test order. Only when TEST_PG_URL is configured."""
    if not os.environ.get("TEST_PG_URL"):
        yield
        return
    con = await asyncpg.connect(m511.m384._url())
    try:
        await con.execute("""DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
        END $$""")
    finally:
        await con.close()
    yield


@pytest.mark.asyncio
async def test_l3_a_grant_stuck_behind_the_learner_lock_fails_with_55P03_and_leaves_nothing(pg):  # noqa: F811
    user = await pg.user()
    first, _ = await pg.class_products()
    code = await pg.code(first)
    holder, user_con = await pg.connect(), await pg.connect()
    await holder.execute("BEGIN")
    await holder.fetchval("SELECT fn_credit_lock_user($1)", user)
    try:
        with pytest.raises(asyncpg.exceptions.LockNotAvailableError):
            await asyncio.wait_for(pg.use(code, user, con=user_con), timeout=20)
    finally:
        await holder.execute("ROLLBACK")
    assert (await pg.counts(user)) == (0, 0)
    assert await pg.con.fetchval("SELECT is_used FROM access_codes WHERE id = $1", code) is False


@pytest.mark.asyncio
async def test_l5_a_rollback_that_leaves_execute_open_fails_its_postcondition(pg):  # noqa: F811
    broken = m511.ROLLBACK.replace(
        "REVOKE ALL ON FUNCTION public.fn_access_code_entitlement_sync() FROM PUBLIC, anon, authenticated, service_role;",
        "GRANT EXECUTE ON FUNCTION public.fn_access_code_entitlement_sync() TO anon;")
    assert broken != m511.ROLLBACK
    with pytest.raises(asyncpg.exceptions.ObjectNotInPrerequisiteStateError, match="rollback postcondition: EXECUTE"):
        await pg.con.execute(pg.sql(broken))
    await pg.con.execute("ROLLBACK") if pg.con.is_in_transaction() else None
    await pg.con.execute(pg.sql(m511.ROLLBACK))   # the real file passes
