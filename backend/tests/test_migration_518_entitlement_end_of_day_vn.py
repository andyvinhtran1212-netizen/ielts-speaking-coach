"""ENTITLEMENT-END-OF-DAY-VN-1 (D-302 2B + D-303 Part B + D-406, item #275).

Live PostgreSQL tests for migration 518_entitlement_end_of_day_vn.sql and its
rollback. Applies 383, 384, 511, and 518 verbatim (``public.`` rewritten to a
throwaway schema) on a LOCAL disposable cluster: set TEST_PG_URL, and
REQUIRE_PG=1 to forbid skips.

Zero source-file-reading assertions (TESTPOLICY-0057): function-body diffs and
privilege checks compare live ``pg_get_functiondef`` / ``pg_proc`` snapshots
captured before and after applying 518 and its rollback.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

import asyncpg
import pytest
import pytest_asyncio

import test_migration_384_credit_ledger_enrollment_rpcs as m384

VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")
MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
NAME = "518_entitlement_end_of_day_vn.sql"
M383 = (MIGRATIONS / "383_course_commerce_core.sql").read_text(encoding="utf-8")
M384 = (MIGRATIONS / "384_credit_ledger_enrollment_rpcs.sql").read_text(encoding="utf-8")
M511 = (MIGRATIONS / "511_access_code_one_live_grant_per_course.sql").read_text(encoding="utf-8")
FORWARD = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")

TARGET_RPCS = (
    "fn_enrollment_order_confirm(uuid,uuid,text,boolean,integer,integer)",
    "fn_entitlement_admin_grant(uuid,uuid,uuid,integer,integer,text,text,uuid)",
    "fn_entitlement_admin_extend(uuid,uuid,integer,text)",
)
SYNC_FN = "fn_access_code_entitlement_sync()"
ALL_TARGET_FNS = (*TARGET_RPCS, SYNC_FN)
HELPER_FN = "fn_entitlement_end_of_day_vn(timestamptz)"


def _expected_eod_vn(ts: datetime) -> datetime:
    vn = ts.astimezone(VN_TZ)
    return datetime(vn.year, vn.month, vn.day, 23, 59, 59, 999999, tzinfo=VN_TZ).astimezone(timezone.utc)


def _squash(sql: str) -> str:
    no_comments = re.sub(r"--[^\n]*", "", sql)
    return re.sub(r"\s+", "", no_comments)


async def _snapshot_fn(con: asyncpg.Connection, schema: str, sig: str) -> dict:
    row = await con.fetchrow(
        """SELECT p.oid,
                  pg_get_functiondef(p.oid) AS def,
                  p.prosecdef,
                  p.proconfig,
                  p.provolatile,
                  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
                  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
                  has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_exec,
                  EXISTS (
                      SELECT 1
                        FROM LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       WHERE a.grantee = 0
                  ) AS public_exec
             FROM pg_proc p
            WHERE p.oid = ($1 || '.' || $2)::regprocedure""",
        schema,
        sig,
    )
    assert row is not None, f"Function not found: {schema}.{sig}"
    return dict(row)


async def _seed_pre_518(con: asyncpg.Connection, schema: str) -> None:
    def rewrite(text: str) -> str:
        return text.replace("public.", f"{schema}.")

    await con.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE; CREATE SCHEMA {schema}")
    await con.execute(f"SET search_path = {schema}, pg_catalog")
    await con.execute(m384.PRE)
    await con.execute(rewrite(M383))
    await con.execute(rewrite(M384))
    await con.execute(rewrite(M511))


class Harness518(m384.Harness):
    async def code(
        self,
        product,
        *,
        grant_days: int | None = 30,
        grant_credits: int = 5,
        used_by=None,
        used_at: datetime | None = None,
    ):
        return await self.con.fetchval(
            """INSERT INTO access_codes (code, product_id, grant_days, grant_credits, is_used, used_by, used_at)
               VALUES ($1, $2, $3, $4, $5::uuid IS NOT NULL, $5::uuid, $6)
               RETURNING id""",
            "C" + uuid4().hex[:10].upper(),
            product,
            grant_days,
            grant_credits,
            used_by,
            used_at,
        )

    async def apply_518(self) -> None:
        await self.con.execute(self.sql(FORWARD))

    async def rollback_518(self) -> None:
        await self.con.execute(self.sql(ROLLBACK))


@pytest_asyncio.fixture
async def db():
    url = m384._url()
    schema = f"t518_{uuid4().hex[:10]}"
    con = await asyncpg.connect(url)
    try:
        for role in ("anon", "authenticated", "service_role"):
            exists = await con.fetchval("SELECT 1 FROM pg_roles WHERE rolname = $1", role)
            if not exists:
                await con.execute(f"CREATE ROLE {role} NOLOGIN")
        await _seed_pre_518(con, schema)
        h = Harness518(con, schema)
        yield h
    finally:
        await con.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        await con.close()


@pytest.mark.asyncio
async def test_helper_rounding_bounds_idempotency_and_privileges(db: Harness518):
    await db.apply_518()
    # Re-runnable in place.
    await db.apply_518()

    # 14:20 VN Dec 18 (07:20Z) -> 23:59:59.999999 VN Dec 18 (16:59:59.999999Z)
    mid_day = datetime(2026, 12, 18, 7, 20, 0, tzinfo=timezone.utc)
    assert await db.con.fetchval("SELECT fn_entitlement_end_of_day_vn($1)", mid_day) == datetime(
        2026, 12, 18, 16, 59, 59, 999999, tzinfo=timezone.utc
    )

    # 17:00Z = 00:00 VN Dec 19 -> 23:59:59.999999 VN Dec 19 (16:59:59.999999Z)
    vn_midnight = datetime(2026, 12, 18, 17, 0, 0, tzinfo=timezone.utc)
    assert await db.con.fetchval("SELECT fn_entitlement_end_of_day_vn($1)", vn_midnight) == datetime(
        2026, 12, 19, 16, 59, 59, 999999, tzinfo=timezone.utc
    )

    # Idempotent at 23:59:59.999999 VN
    already_eod = datetime(2026, 12, 18, 16, 59, 59, 999999, tzinfo=timezone.utc)
    assert await db.con.fetchval("SELECT fn_entitlement_end_of_day_vn($1)", already_eod) == already_eod

    # NULL -> NULL
    assert await db.con.fetchval("SELECT fn_entitlement_end_of_day_vn(NULL::timestamptz)") is None

    # Metadata & privilege guard
    helper = await _snapshot_fn(db.con, db.schema, HELPER_FN)
    assert helper["provolatile"] == "i"
    assert helper["prosecdef"] is False
    assert helper["proconfig"] == ["search_path=pg_catalog, pg_temp"]
    assert helper["public_exec"] is False
    assert helper["anon_exec"] is False
    assert helper["auth_exec"] is False
    assert helper["svc_exec"] is False


@pytest.mark.asyncio
async def test_pg_get_functiondef_and_privileges_diff_only_on_expiry_expressions(db: Harness518):
    before = {sig: await _snapshot_fn(db.con, db.schema, sig) for sig in ALL_TARGET_FNS}
    await db.apply_518()
    after = {sig: await _snapshot_fn(db.con, db.schema, sig) for sig in ALL_TARGET_FNS}

    helper_ref = f"{db.schema}.fn_entitlement_end_of_day_vn("
    for sig in ALL_TARGET_FNS:
        b, a = before[sig], after[sig]
        assert a["prosecdef"] == b["prosecdef"] is True
        assert a["proconfig"] == b["proconfig"] == ["search_path=pg_catalog, pg_temp"]
        assert a["public_exec"] == b["public_exec"] is False
        assert a["anon_exec"] == b["anon_exec"] is False
        assert a["auth_exec"] == b["auth_exec"] is False
        assert a["svc_exec"] == b["svc_exec"]
        assert helper_ref in a["def"]

    # Stripping the exact expected helper wrappers restores the pre-518 DB-live functiondefs verbatim.
    def strip_exact(after_def: str, pairs: list[tuple[str, str]]) -> str:
        out = after_def
        for wrapped, original in pairs:
            assert out.count(wrapped) == 1, f"Expected exactly 1 occurrence of:\n{wrapped}"
            out = out.replace(wrapped, original, 1)
        return out

    confirm_unwrapped = strip_exact(
        after[TARGET_RPCS[0]]["def"],
        [
            (
                f"v_expires := {helper_ref}v_starts + make_interval(days => v_order.access_days));",
                "v_expires := v_starts + make_interval(days => v_order.access_days);",
            ),
            (
                f"ELSE {helper_ref}least(v_expires, {helper_ref}v_starts + make_interval(days => v_order.credit_valid_days)))) END,",
                "ELSE least(v_expires, v_starts + make_interval(days => v_order.credit_valid_days)) END,",
            ),
        ],
    )
    assert _squash(confirm_unwrapped) == _squash(before[TARGET_RPCS[0]]["def"])

    grant_unwrapped = strip_exact(
        after[TARGET_RPCS[1]]["def"],
        [
            (
                f"ELSE {helper_ref}statement_timestamp() + make_interval(days => v_days)) END,",
                "ELSE statement_timestamp() + make_interval(days => v_days) END,",
            ),
            (
                f"WHEN v_days IS NULL THEN {helper_ref}statement_timestamp() + make_interval(days => v_product.credit_valid_days))",
                "WHEN v_days IS NULL THEN statement_timestamp() + make_interval(days => v_product.credit_valid_days)",
            ),
            (
                f"ELSE {helper_ref}statement_timestamp() + make_interval(days => least(v_days, v_product.credit_valid_days))) END,",
                "ELSE statement_timestamp() + make_interval(days => least(v_days, v_product.credit_valid_days)) END,",
            ),
        ],
    )
    assert _squash(grant_unwrapped) == _squash(before[TARGET_RPCS[1]]["def"])

    extend_unwrapped = strip_exact(
        after[TARGET_RPCS[2]]["def"],
        [
            (
                f"SET expires_at = {helper_ref}greatest(expires_at, statement_timestamp()) + make_interval(days => p_days)),",
                "SET expires_at = greatest(expires_at, statement_timestamp()) + make_interval(days => p_days),",
            ),
            (
                f"credits_expire_at = {helper_ref}credits_expire_at + make_interval(days => p_days))",
                "credits_expire_at = credits_expire_at + make_interval(days => p_days)",
            ),
        ],
    )
    assert _squash(extend_unwrapped) == _squash(before[TARGET_RPCS[2]]["def"])

    sync_unwrapped = strip_exact(
        after[SYNC_FN]["def"],
        [
            (
                f"CASE WHEN v_days IS NULL THEN NULL ELSE {helper_ref}v_starts + make_interval(days => v_days)) END)",
                "CASE WHEN v_days IS NULL THEN NULL ELSE v_starts + make_interval(days => v_days) END)",
            ),
        ],
    )
    assert _squash(sync_unwrapped) == _squash(before[SYNC_FN]["def"])

    # Trigger still points to fn_access_code_entitlement_sync().
    trg_ok = await db.con.fetchval(
        """SELECT EXISTS (
               SELECT 1 FROM pg_trigger
                WHERE tgname = 'trg_access_codes_entitlement_sync'
                  AND tgrelid = ($1 || '.access_codes')::regclass
                  AND tgfoid = ($1 || '.fn_access_code_entitlement_sync()')::regprocedure
           )""",
        db.schema,
    )
    assert trg_ok is True


@pytest.mark.asyncio
async def test_order_confirm_grant_extend_and_chained_renewal_end_of_day_vn(db: Harness518):
    await db.apply_518()
    admin = await db.user()
    learner = await db.user()
    product_short_credit = await db.product(access_days=30, credit_valid_days=10, ai_credits=10)

    # 1. Confirm order: both expires_at (+30d) and shorter credits_expire_at (+10d) hit 23:59:59.999999 VN.
    order = await db.order(learner, product_short_credit)
    confirm = await db.rpc("fn_enrollment_order_confirm", admin, UUID(order["id"]), None, False, 60, None)
    assert confirm["status"] == "confirmed"
    ent_row = await db.con.fetchrow("SELECT * FROM entitlements WHERE id = $1", UUID(confirm["entitlement_id"]))
    assert ent_row["expires_at"] == _expected_eod_vn(ent_row["starts_at"] + timedelta(days=30))
    assert ent_row["credits_expire_at"] == _expected_eod_vn(ent_row["starts_at"] + timedelta(days=10))

    # 2. Chained renewal starting from an already-EOD entitlement stays at 23:59:59.999999 VN.
    order_renew = await db.order(learner, product_short_credit)
    confirm_renew = await db.rpc("fn_enrollment_order_confirm", admin, UUID(order_renew["id"]), None, False, 60, None)
    assert confirm_renew["status"] == "confirmed"
    renew_row = await db.con.fetchrow("SELECT * FROM entitlements WHERE id = $1", UUID(confirm_renew["entitlement_id"]))
    assert renew_row["starts_at"] == ent_row["expires_at"]
    assert renew_row["expires_at"] == _expected_eod_vn(ent_row["expires_at"] + timedelta(days=30))
    assert renew_row["credits_expire_at"] == _expected_eod_vn(ent_row["expires_at"] + timedelta(days=10))

    # 3. Admin grant (with and without days=NULL).
    learner2 = await db.user()
    prod_grant = await db.product(access_days=30, credit_valid_days=15, ai_credits=5)
    g1 = await db.rpc("fn_entitlement_admin_grant", admin, learner2, prod_grant, 30, 5, None, "admin test grant", uuid4())
    assert g1["status"] == "granted"
    g1_row = await db.con.fetchrow("SELECT * FROM entitlements WHERE id = $1", UUID(g1["entitlement_id"]))
    assert g1_row["expires_at"] == _expected_eod_vn(g1_row["starts_at"] + timedelta(days=30))
    assert g1_row["credits_expire_at"] == _expected_eod_vn(g1_row["starts_at"] + timedelta(days=15))

    prod_no_exp = await db.product(kind="class", access_days=None, credit_valid_days=12, ai_credits=5)
    learner3 = await db.user()
    g2 = await db.rpc("fn_entitlement_admin_grant", admin, learner3, prod_no_exp, None, 5, None, "no expiry grant", uuid4())
    assert g2["status"] == "granted"
    g2_row = await db.con.fetchrow("SELECT * FROM entitlements WHERE id = $1", UUID(g2["entitlement_id"]))
    assert g2_row["expires_at"] is None
    assert g2_row["credits_expire_at"] == _expected_eod_vn(g2_row["starts_at"] + timedelta(days=12))

    # 4. Admin extend: rounds expires_at and credits_expire_at; leaves credits NULL as NULL; leaves carry_expires_at untouched.
    learner4 = await db.user()
    carry_ts = datetime(2027, 2, 1, 10, 15, 0, tzinfo=timezone.utc)
    ent_null_cred = await db.entitlement(learner4, prod_grant, credits=5, days=10, credits_days=None)
    await db.con.execute(
        "UPDATE entitlements SET carry_settled_at = now(), carry_expires_at = $2 WHERE id = $1",
        ent_null_cred,
        carry_ts,
    )
    ext_null = await db.rpc("fn_entitlement_admin_extend", admin, ent_null_cred, 7, "extend null credits")
    assert ext_null["status"] == "extended"
    ext_null_row = await db.con.fetchrow("SELECT * FROM entitlements WHERE id = $1", ent_null_cred)
    assert ext_null_row["credits_expire_at"] is None
    assert ext_null_row["carry_expires_at"] == carry_ts
    ext_null_vn = ext_null_row["expires_at"].astimezone(VN_TZ)
    assert (ext_null_vn.hour, ext_null_vn.minute, ext_null_vn.second, ext_null_vn.microsecond) == (23, 59, 59, 999999)

    learner5 = await db.user()
    ent_with_cred = await db.entitlement(learner5, prod_grant, credits=5, days=20, credits_days=10)
    before_cred = await db.con.fetchval("SELECT credits_expire_at FROM entitlements WHERE id = $1", ent_with_cred)
    before_exp = await db.con.fetchval("SELECT expires_at FROM entitlements WHERE id = $1", ent_with_cred)
    ext_cred = await db.rpc("fn_entitlement_admin_extend", admin, ent_with_cred, 5, "extend with credits")
    assert ext_cred["status"] == "extended"
    ext_cred_row = await db.con.fetchrow("SELECT * FROM entitlements WHERE id = $1", ent_with_cred)
    assert ext_cred_row["expires_at"] == _expected_eod_vn(before_exp + timedelta(days=5))
    assert ext_cred_row["credits_expire_at"] == _expected_eod_vn(before_cred + timedelta(days=5))


@pytest.mark.asyncio
async def test_access_code_activation_and_rollback_fidelity(db: Harness518):
    before = {sig: await _snapshot_fn(db.con, db.schema, sig) for sig in ALL_TARGET_FNS}
    await db.apply_518()

    product_class = await db.product(kind="class", access_days=30, ai_credits=0)
    product_unlimited = await db.product(kind="class", access_days=None, ai_credits=0)

    # D-303: use past timestamps so 511's least(used_at, v_now) clamp never alters them on any clock.
    # 14:20 VN 2024-06-15 (07:20Z) + 30 days -> 2024-07-15 23:59:59.999999 VN (16:59:59.999999Z)
    u1 = await db.user()
    c1 = await db.code(product_class, grant_days=30, used_by=u1, used_at=datetime(2024, 6, 15, 7, 20, 0, tzinfo=timezone.utc))
    e1 = await db.con.fetchrow("SELECT * FROM entitlements WHERE source = 'access_code' AND source_ref = $1", c1)
    assert e1["expires_at"] == datetime(2024, 7, 15, 16, 59, 59, 999999, tzinfo=timezone.utc)

    # 511 guard still blocks a second live code for the same course (need a recent active grant > now).
    u_live = await db.user()
    recent_ts = datetime.now(timezone.utc) - timedelta(minutes=5)
    await db.code(product_class, grant_days=30, used_by=u_live, used_at=recent_ts)
    c_dup = await db.code(product_class, grant_days=30)
    with pytest.raises(asyncpg.PostgresError, match="already_has_course"):
        await db.con.execute(
            "UPDATE access_codes SET is_used = true, used_by = $2, used_at = $3 WHERE id = $1",
            c_dup,
            u_live,
            recent_ts + timedelta(minutes=1),
        )

    # 17:00Z (00:00 VN 2024-06-16) + 30 days -> 2024-07-16 23:59:59.999999 VN (16:59:59.999999Z)
    u2 = await db.user()
    c2 = await db.code(product_class, grant_days=30, used_by=u2, used_at=datetime(2024, 6, 15, 17, 0, 0, tzinfo=timezone.utc))
    e2 = await db.con.fetchrow("SELECT * FROM entitlements WHERE source = 'access_code' AND source_ref = $1", c2)
    assert e2["expires_at"] == datetime(2024, 7, 16, 16, 59, 59, 999999, tzinfo=timezone.utc)

    # grant_days NULL and product access_days NULL -> expires_at NULL
    u3 = await db.user()
    c3 = await db.code(product_unlimited, grant_days=None, used_by=u3, used_at=datetime(2024, 6, 15, 7, 20, 0, tzinfo=timezone.utc))
    e3 = await db.con.fetchrow("SELECT * FROM entitlements WHERE source = 'access_code' AND source_ref = $1", c3)
    assert e3["expires_at"] is None

    # Rollback restores exact pre-518 definitions, drops helper, and leaves existing entitlements untouched.
    await db.rollback_518()
    assert await db.con.fetchval("SELECT to_regprocedure($1)", f"{db.schema}.{HELPER_FN}") is None
    after_rb = {sig: await _snapshot_fn(db.con, db.schema, sig) for sig in ALL_TARGET_FNS}
    for sig in ALL_TARGET_FNS:
        assert _squash(after_rb[sig]["def"]) == _squash(before[sig]["def"])
        assert after_rb[sig]["prosecdef"] == before[sig]["prosecdef"]
        assert after_rb[sig]["proconfig"] == before[sig]["proconfig"]
        assert after_rb[sig]["svc_exec"] == before[sig]["svc_exec"]
        assert after_rb[sig]["anon_exec"] == before[sig]["anon_exec"]
        assert after_rb[sig]["auth_exec"] == before[sig]["auth_exec"]
        assert after_rb[sig]["public_exec"] == before[sig]["public_exec"]

    # Existing row stays unchanged.
    assert await db.con.fetchval("SELECT expires_at FROM entitlements WHERE id = $1", e1["id"]) == datetime(
        2024, 7, 15, 16, 59, 59, 999999, tzinfo=timezone.utc
    )

    # New activation after rollback uses exact 511 non-rounded formula again.
    u4 = await db.user()
    c4 = await db.code(product_class, grant_days=30, used_by=u4, used_at=datetime(2024, 6, 15, 7, 20, 0, tzinfo=timezone.utc))
    e4 = await db.con.fetchrow("SELECT * FROM entitlements WHERE source = 'access_code' AND source_ref = $1", c4)
    assert e4["expires_at"] == datetime(2024, 7, 15, 7, 20, 0, tzinfo=timezone.utc)
