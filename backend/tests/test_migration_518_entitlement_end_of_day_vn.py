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
    """Collapse whitespace outside single-quoted SQL literals while stripping -- comments."""
    no_comments = re.sub(r"--[^\n]*", "", sql)
    parts = re.split(r"('(?:''|[^'])*')", no_comments)
    return "".join(
        part if i % 2 == 1 else re.sub(r"\s+", "", part)
        for i, part in enumerate(parts)
    )


_USER_CHANGED = "ERRCODE = '{}', MESSAGE = 'order_confirm_user_changed'"


def _with_app_errcode(def_384: str) -> str:
    """384's confirm body with the one intended change besides the expiry: P0001.

    PostgREST 14 retries SQLSTATE 40001 without end, so 518 and its rollback
    both raise P0001 there; the rollback must not bring 40001 back.
    """
    old = _USER_CHANGED.format("40001")
    assert def_384.count(old) == 1
    return def_384.replace(old, _USER_CHANGED.format("P0001"))


async def _snapshot_fn(con: asyncpg.Connection, schema: str, sig: str) -> dict:
    row = await con.fetchrow(
        """SELECT p.oid,
                  pg_get_functiondef(p.oid) AS def,
                  p.prosecdef,
                  p.proconfig,
                  p.provolatile::text AS provolatile,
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

    def vn_add_eod(ts_expr: str, days_expr: str) -> str:
        return (
            f"{helper_ref}(({ts_expr} AT TIME ZONE 'Asia/Ho_Chi_Minh') "
            f"+ make_interval(days => {days_expr})) AT TIME ZONE 'Asia/Ho_Chi_Minh')"
        )

    confirm_unwrapped = strip_exact(
        after[TARGET_RPCS[0]]["def"],
        [
            (
                f"v_expires := {vn_add_eod('v_starts', 'v_order.access_days')};",
                "v_expires := v_starts + make_interval(days => v_order.access_days);",
            ),
            (
                f"ELSE {helper_ref}least(v_expires, {vn_add_eod('v_starts', 'v_order.credit_valid_days')})) END,",
                "ELSE least(v_expires, v_starts + make_interval(days => v_order.credit_valid_days)) END,",
            ),
        ],
    )
    assert _squash(confirm_unwrapped) == _squash(_with_app_errcode(before[TARGET_RPCS[0]]["def"]))

    grant_unwrapped = strip_exact(
        after[TARGET_RPCS[1]]["def"],
        [
            (
                f"ELSE {vn_add_eod('statement_timestamp()', 'v_days')} END,",
                "ELSE statement_timestamp() + make_interval(days => v_days) END,",
            ),
            (
                f"WHEN v_days IS NULL THEN {vn_add_eod('statement_timestamp()', 'v_product.credit_valid_days')}",
                "WHEN v_days IS NULL THEN statement_timestamp() + make_interval(days => v_product.credit_valid_days)",
            ),
            (
                f"ELSE {vn_add_eod('statement_timestamp()', 'least(v_days, v_product.credit_valid_days)')} END,",
                "ELSE statement_timestamp() + make_interval(days => least(v_days, v_product.credit_valid_days)) END,",
            ),
        ],
    )
    assert _squash(grant_unwrapped) == _squash(before[TARGET_RPCS[1]]["def"])

    extend_unwrapped = strip_exact(
        after[TARGET_RPCS[2]]["def"],
        [
            (
                f"SET expires_at = {vn_add_eod('greatest(expires_at, statement_timestamp())', 'p_days')},",
                "SET expires_at = greatest(expires_at, statement_timestamp()) + make_interval(days => p_days),",
            ),
            (
                f"credits_expire_at = {vn_add_eod('credits_expire_at', 'p_days')}",
                "credits_expire_at = credits_expire_at + make_interval(days => p_days)",
            ),
        ],
    )
    assert _squash(extend_unwrapped) == _squash(before[TARGET_RPCS[2]]["def"])

    sync_unwrapped = strip_exact(
        after[SYNC_FN]["def"],
        [
            (
                f"CASE WHEN v_days IS NULL THEN NULL ELSE {vn_add_eod('v_starts', 'v_days')} END)",
                "CASE WHEN v_days IS NULL THEN NULL ELSE v_starts + make_interval(days => v_days) END)",
            ),
        ],
    )
    assert _squash(sync_unwrapped) == _squash(before[SYNC_FN]["def"])

    # Trigger still points to fn_access_code_entitlement_sync() and is enabled.
    trg_ok = await db.con.fetchval(
        """SELECT EXISTS (
               SELECT 1 FROM pg_trigger
                WHERE tgname = 'trg_access_codes_entitlement_sync'
                  AND tgrelid = ($1 || '.access_codes')::regclass
                  AND tgfoid = ($1 || '.fn_access_code_entitlement_sync()')::regprocedure
                  AND tgenabled IN ('O', 'A')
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

    # Rollback restores the pre-518 definitions (confirm keeps P0001), drops helper, and leaves existing entitlements untouched.
    await db.rollback_518()
    assert await db.con.fetchval("SELECT to_regprocedure($1)", f"{db.schema}.{HELPER_FN}") is None
    after_rb = {sig: await _snapshot_fn(db.con, db.schema, sig) for sig in ALL_TARGET_FNS}
    for sig in ALL_TARGET_FNS:
        expected = before[sig]["def"]
        if sig == TARGET_RPCS[0]:
            expected = _with_app_errcode(expected)
        assert _squash(after_rb[sig]["def"]) == _squash(expected)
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


@pytest.mark.asyncio
async def test_session_timezone_dst_fall_back_matches_utc(db: Harness518):
    await db.apply_518()
    admin = await db.user()
    prod_class = await db.product(kind="class", access_days=30, ai_credits=0)
    prod_online = await db.product(access_days=30, credit_valid_days=30, ai_credits=5)

    # 1. Access-code sync across US DST fall-back (2024-11-03; past on every clock):
    #    2024-11-02 23:59:59.999999+07 (16:59:59.999999Z) + 1 day MUST be 2024-11-03 23:59:59.999999+07
    #    under BOTH UTC and America/New_York (never Nov 4).
    pre_dst = datetime(2024, 11, 2, 16, 59, 59, 999999, tzinfo=timezone.utc)
    expected_next_day = datetime(2024, 11, 3, 16, 59, 59, 999999, tzinfo=timezone.utc)
    results = {}
    for tz in ("UTC", "America/New_York"):
        u = await db.user()
        async with db.con.transaction():
            await db.con.execute(f"SET LOCAL TimeZone = '{tz}'")
            code_id = await db.code(prod_class, grant_days=1, used_by=u, used_at=pre_dst)
            results[tz] = await db.con.fetchval(
                "SELECT expires_at FROM entitlements WHERE source = 'access_code' AND source_ref = $1",
                code_id,
            )
    assert results["UTC"] == expected_next_day
    assert results["America/New_York"] == expected_next_day

    # 2. Admin extend across Nov 2026 DST fall-back (credits_expire_at adds directly without greatest(..., now)):
    #    2026-10-31 23:59:59.999999+07 (16:59:59.999999Z) + 1 day MUST be 2026-11-01 23:59:59.999999+07.
    ext_results = {}
    start_2026 = datetime(2026, 10, 1, 0, 0, 0, tzinfo=timezone.utc)
    for tz in ("UTC", "America/New_York"):
        u = await db.user()
        ent_id = await db.entitlement(u, prod_online, credits=5, starts=start_2026, days=30, credits_days=30)
        await db.con.execute(
            "UPDATE entitlements SET expires_at = $2, credits_expire_at = $2 WHERE id = $1",
            ent_id,
            datetime(2026, 10, 31, 16, 59, 59, 999999, tzinfo=timezone.utc),
        )
        async with db.con.transaction():
            await db.con.execute(f"SET LOCAL TimeZone = '{tz}'")
            res = await db.rpc("fn_entitlement_admin_extend", admin, ent_id, 1, "dst check")
            assert res["status"] == "extended"
            ext_results[tz] = await db.con.fetchval(
                "SELECT credits_expire_at FROM entitlements WHERE id = $1", ent_id
            )
    expected_nov1 = datetime(2026, 11, 1, 16, 59, 59, 999999, tzinfo=timezone.utc)
    assert ext_results["UTC"] == expected_nov1
    assert ext_results["America/New_York"] == expected_nov1


@pytest.mark.asyncio
async def test_postcondition_rejects_mixed_owner_missing_helper_execute(db: Harness518):
    other_role = f"t518_owner_{uuid4().hex[:8]}"
    orig_owner = await db.con.fetchval("SELECT current_user")
    await db.con.execute(f"CREATE ROLE {other_role} NOLOGIN")
    try:
        await db.con.execute(
            f"ALTER FUNCTION {db.schema}.fn_entitlement_admin_extend(uuid,uuid,integer,text) OWNER TO {other_role}"
        )
        with pytest.raises(asyncpg.PostgresError, match="owner lacks helper EXECUTE"):
            await db.apply_518()
    finally:
        if db.con.is_in_transaction():
            await db.con.execute("ROLLBACK")
        await db.con.execute(
            f"ALTER FUNCTION {db.schema}.fn_entitlement_admin_extend(uuid,uuid,integer,text) OWNER TO {orig_owner}"
        )
        await db.con.execute(f"DROP ROLE IF EXISTS {other_role}")
