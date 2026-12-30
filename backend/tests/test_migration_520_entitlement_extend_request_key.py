"""ADMIN-EXTEND-IDEMPOTENT-KEY-1 (#415, D-448, D-1353): live PostgreSQL tests for migration 520.

Applies 383 + 384 + 518 (helper + 4-arg VN end-of-day extend) + 520 verbatim
(``public.`` rewritten to a throwaway schema) on a LOCAL disposable cluster
configured by ``TEST_PG_URL``. Verifies BOTH 4-arg and 5-arg signatures coexist
and preserve migration 518's Asia/Ho_Chi_Minh end-of-day rounding. Set
``REQUIRE_PG=1`` to forbid skips. Zero source-file-reading assertions (TESTPOLICY-0057).
"""
from __future__ import annotations

import asyncio
import json
import os
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4
from zoneinfo import ZoneInfo

import asyncpg
import pytest
import pytest_asyncio

from test_migration_384_credit_ledger_enrollment_rpcs import PRE

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
M383 = (MIGRATIONS / "383_course_commerce_core.sql").read_text(encoding="utf-8")
M384 = (MIGRATIONS / "384_credit_ledger_enrollment_rpcs.sql").read_text(encoding="utf-8")
M511_PATH = MIGRATIONS / "511_access_code_one_live_grant_per_course.sql"
M518_PATH = MIGRATIONS / "518_entitlement_end_of_day_vn.sql"
M520 = (MIGRATIONS / "520_entitlement_extend_request_key.sql").read_text(encoding="utf-8")
ROLLBACK_520 = (MIGRATIONS / "rollback" / "520_entitlement_extend_request_key.sql").read_text(encoding="utf-8")

# Used only when running on a branch before PR #3496 (migration 518) merges.
_M518_EXTEND_STUB = """
CREATE OR REPLACE FUNCTION public.fn_entitlement_end_of_day_vn(p_ts timestamptz)
RETURNS timestamptz
LANGUAGE sql IMMUTABLE
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT CASE
        WHEN p_ts IS NULL THEN NULL
        ELSE (date_trunc('day', p_ts AT TIME ZONE 'Asia/Ho_Chi_Minh')
              + interval '1 day' - interval '1 microsecond')
             AT TIME ZONE 'Asia/Ho_Chi_Minh'
    END;
$$;
REVOKE ALL ON FUNCTION public.fn_entitlement_end_of_day_vn(timestamptz)
    FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.fn_entitlement_admin_extend(
    p_admin_id uuid, p_entitlement_id uuid, p_days integer, p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_ent public.entitlements%ROWTYPE;
    v_before jsonb;
BEGIN
    IF p_admin_id IS NULL OR p_days IS NULL OR p_days NOT BETWEEN 1 AND 3650
       OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 3 AND 500 THEN
        RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'entitlement_extend_invalid_argument';
    END IF;
    SELECT * INTO v_ent FROM public.entitlements WHERE id = p_entitlement_id FOR UPDATE;
    IF NOT FOUND THEN
        RETURN jsonb_build_object('status', 'not_found');
    ELSIF v_ent.status = 'revoked' THEN
        RETURN jsonb_build_object('status', 'revoked', 'entitlement_id', v_ent.id);
    ELSIF v_ent.expires_at IS NULL THEN
        RETURN jsonb_build_object('status', 'no_expiry', 'entitlement_id', v_ent.id);
    ELSIF v_ent.credits_closed_at IS NOT NULL THEN
        RETURN jsonb_build_object('status', 'credits_closed', 'entitlement_id', v_ent.id);
    END IF;
    v_before := jsonb_build_object('expires_at', v_ent.expires_at, 'credits_expire_at', v_ent.credits_expire_at);
    UPDATE public.entitlements
       SET expires_at = public.fn_entitlement_end_of_day_vn(((greatest(expires_at, statement_timestamp()) AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => p_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh'),
           credits_expire_at = public.fn_entitlement_end_of_day_vn(((credits_expire_at AT TIME ZONE 'Asia/Ho_Chi_Minh') + make_interval(days => p_days)) AT TIME ZONE 'Asia/Ho_Chi_Minh')
     WHERE id = v_ent.id RETURNING * INTO v_ent;
    INSERT INTO public.entitlement_events (entitlement_id, action, actor_id, actor_kind, before, after, reason)
    VALUES (v_ent.id, 'extend', p_admin_id, 'admin', v_before,
            jsonb_build_object('expires_at', v_ent.expires_at, 'credits_expire_at', v_ent.credits_expire_at,
                               'days', p_days),
            p_reason);
    RETURN jsonb_build_object('status', 'extended', 'entitlement_id', v_ent.id, 'expires_at', v_ent.expires_at,
                              'credits_expire_at', v_ent.credits_expire_at);
END;
$$;
REVOKE ALL ON FUNCTION public.fn_entitlement_admin_extend(uuid, uuid, integer, text)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.fn_entitlement_admin_extend(uuid, uuid, integer, text)
    TO service_role;
"""

VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")


def _expected_vn_eod(base: datetime, days: int) -> datetime:
    local_plus = base.astimezone(VN_TZ) + timedelta(days=days)
    eod_local = local_plus.replace(hour=23, minute=59, second=59, microsecond=999999)
    return eod_local.astimezone(timezone.utc)


def _url() -> str:
    url = os.environ.get("TEST_PG_URL")
    if not url:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("TEST_PG_URL is required when REQUIRE_PG=1")
        pytest.skip("Disposable TEST_PG_URL is not configured")
    target = urlsplit(url)
    assert target.hostname in {"127.0.0.1", "localhost", "::1"}
    assert target.path == "/postgres" or target.path.lstrip("/").startswith("aver_")
    return url


class Harness:
    def __init__(self, con: asyncpg.Connection, schema: str):
        self.con = con
        self.schema = schema
        self.extra: list[asyncpg.Connection] = []

    def sql(self, text: str) -> str:
        return text.replace("public.", f"{self.schema}.")

    async def connect(self) -> asyncpg.Connection:
        other = await asyncpg.connect(_url())
        await other.execute(f"SET search_path = {self.schema}, pg_catalog")
        self.extra.append(other)
        return other

    async def rpc(self, name: str, *args, con: asyncpg.Connection | None = None) -> dict:
        conn = con or self.con
        params = ", ".join(f"${i}" for i in range(1, len(args) + 1))
        raw = await conn.fetchval(f"SELECT {self.schema}.{name}({params})", *args)
        return json.loads(raw)

    async def user(self, label: str = "u") -> str:
        uid = uuid4()
        await self.con.execute(
            f"INSERT INTO {self.schema}.users (id, email, is_active) VALUES ($1, $2, true)",
            uid,
            f"{label}-{uid.hex[:8]}@example.test",
        )
        return str(uid)

    async def entitlement(self, user_id: str, *, days: int = 30, credits_days: int = 30, carry_days: int = 10):
        course = await self.con.fetchval(
            f"INSERT INTO {self.schema}.courses (code, name) VALUES ($1, 'Course') RETURNING id",
            "C" + uuid4().hex[:6],
        )
        product = await self.con.fetchval(
            f"""INSERT INTO {self.schema}.course_products
                (course_id, slug, kind, title, status, is_public, tuition_vnd, access_days, features)
                VALUES ($1, $2, 'online', 'Khoá thử', 'open', true, 1000000, 30, ARRAY['writing'])
                RETURNING id""",
            course,
            "p-" + uuid4().hex[:10],
        )
        now = datetime.now(timezone.utc)
        ent_id = await self.con.fetchval(
            f"""INSERT INTO {self.schema}.entitlements
                (user_id, product_id, course_id, source, source_ref, starts_at,
                 expires_at, credits_expire_at, carry_settled_at, carry_expires_at)
                VALUES ($1::uuid, $2::uuid, $3::uuid, 'admin_grant', gen_random_uuid(), $4,
                        $5, $6, $7, $8)
                RETURNING id""",
            user_id,
            product,
            course,
            now - timedelta(days=5),
            now + timedelta(days=days),
            now + timedelta(days=credits_days),
            now - timedelta(days=1),
            now + timedelta(days=carry_days),
        )
        return str(ent_id)


@pytest_asyncio.fixture
async def pg():
    con = await asyncpg.connect(_url())
    schema = "m520_" + uuid4().hex
    harness = Harness(con, schema)
    try:
        for role in ("anon", "authenticated", "service_role"):
            await con.execute(
                f"DO $$ BEGIN CREATE ROLE {role} NOLOGIN{' BYPASSRLS' if role == 'service_role' else ''}; "
                "EXCEPTION WHEN duplicate_object THEN NULL; END $$"
            )
        await con.execute(f"CREATE SCHEMA {schema}; SET search_path = {schema}, pg_catalog;" + PRE)
        await con.execute(f"GRANT USAGE ON SCHEMA {schema} TO anon, authenticated, service_role")
        await con.execute(harness.sql(M383))
        await con.execute(harness.sql(M384))
        if M518_PATH.is_file() and M511_PATH.is_file():
            await con.execute(harness.sql(M511_PATH.read_text(encoding="utf-8")))
            await con.execute(harness.sql(M518_PATH.read_text(encoding="utf-8")))
        else:
            await con.execute(harness.sql(_M518_EXTEND_STUB))
        await con.execute(harness.sql(M520))
        await con.execute(harness.sql(M520))  # idempotent re-apply
        yield harness
    finally:
        for other in harness.extra:
            if other.is_in_transaction():
                await other.execute("ROLLBACK")
            await other.close()
        if con.is_in_transaction():
            await con.execute("ROLLBACK")
        await con.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        await con.close()


@pytest.mark.asyncio
async def test_520_dual_signatures_privileges_idempotency_conflict_and_rollback(pg: Harness):
    # BOTH 4-arg (from 518) and 5-arg (from 520) coexist, both SECURITY DEFINER,
    # fixed search_path, VN end-of-day rounding, and service_role-only EXECUTE.
    legacy_sig = f"{pg.schema}.fn_entitlement_admin_extend(uuid,uuid,integer,text)"
    fn5_sig = f"{pg.schema}.fn_entitlement_admin_extend(uuid,uuid,integer,text,uuid)"
    assert await pg.con.fetchval("SELECT to_regprocedure($1)::text", legacy_sig) is not None
    assert await pg.con.fetchval("SELECT to_regprocedure($1)::text", fn5_sig) is not None
    for sig in (legacy_sig, fn5_sig):
        meta = await pg.con.fetchrow(
            "SELECT prosecdef, proconfig, prosrc FROM pg_proc WHERE oid = to_regprocedure($1)",
            sig,
        )
        assert meta["prosecdef"] is True
        assert meta["proconfig"] == ["search_path=pg_catalog, pg_temp"]
        assert "fn_entitlement_end_of_day_vn" in meta["prosrc"]
        assert await pg.con.fetchval("SELECT has_function_privilege('anon', to_regprocedure($1), 'EXECUTE')", sig) is False
        assert await pg.con.fetchval("SELECT has_function_privilege('authenticated', to_regprocedure($1), 'EXECUTE')", sig) is False
        assert await pg.con.fetchval("SELECT has_function_privilege('service_role', to_regprocedure($1), 'EXECUTE')", sig) is True

    # Index exists, unique, valid; append-only trigger still enabled.
    idx_ok = await pg.con.fetchval(
        f"""SELECT ix.indisunique AND ix.indisvalid AND ix.indnkeyatts = 1 AND a.attname = 'request_key'
              FROM pg_index ix
              JOIN pg_class i ON i.oid = ix.indexrelid
              JOIN pg_attribute a ON a.attrelid = ix.indrelid AND a.attnum = ix.indkey[0]
             WHERE ix.indrelid = '{pg.schema}.entitlement_events'::regclass
               AND i.relname = 'ux_entitlement_events_extend_request_key'"""
    )
    assert idx_ok is True
    trig_enabled = await pg.con.fetchval(
        f"""SELECT tgenabled::text FROM pg_trigger
             WHERE tgname = 'trg_entitlement_events_append_only'
               AND tgrelid = '{pg.schema}.entitlement_events'::regclass"""
    )
    assert trig_enabled in ("O", "A")

    admin1 = await pg.user("admin1")
    admin2 = await pg.user("admin2")
    learner = await pg.user("learner")
    ent1 = await pg.entitlement(learner)
    ent2 = await pg.entitlement(learner)

    before = await pg.con.fetchrow(
        f"SELECT expires_at, credits_expire_at, carry_expires_at FROM {pg.schema}.entitlements WHERE id = $1::uuid",
        ent1,
    )

    # NULL request_key rejected with 22023.
    with pytest.raises(asyncpg.exceptions.InvalidParameterValueError):
        await pg.rpc("fn_entitlement_admin_extend", admin1, ent1, 14, "Gia hạn đầu", None)

    key1 = str(uuid4())
    key2 = str(uuid4())

    first = await pg.rpc("fn_entitlement_admin_extend", admin1, ent1, 14, "Gia hạn bù", key1)
    assert first["status"] == "extended"
    assert first["entitlement_id"] == ent1

    after_first = await pg.con.fetchrow(
        f"SELECT expires_at, credits_expire_at, carry_expires_at FROM {pg.schema}.entitlements WHERE id = $1::uuid",
        ent1,
    )
    assert after_first["expires_at"] == _expected_vn_eod(before["expires_at"], 14)
    assert after_first["credits_expire_at"] == _expected_vn_eod(before["credits_expire_at"], 14)
    assert after_first["carry_expires_at"] == before["carry_expires_at"]

    # Stored request_key on entitlement_events.
    stored_key = await pg.con.fetchval(
        f"SELECT request_key::text FROM {pg.schema}.entitlement_events WHERE entitlement_id = $1::uuid AND action = 'extend'",
        ent1,
    )
    assert stored_key == key1

    # Legacy 4-arg overload stays callable with 518 VN end-of-day rounding.
    legacy_call = await pg.rpc("fn_entitlement_admin_extend", admin1, ent2, 10, "Mã cũ 4 tham số")
    assert legacy_call["status"] == "extended"
    assert legacy_call["entitlement_id"] == ent2

    # Different key extends normally a second time.
    second = await pg.rpc("fn_entitlement_admin_extend", admin1, ent1, 7, "Gia hạn thêm", key2)
    assert second["status"] == "extended"
    after_second = await pg.con.fetchrow(
        f"SELECT expires_at, credits_expire_at, carry_expires_at FROM {pg.schema}.entitlements WHERE id = $1::uuid",
        ent1,
    )
    assert after_second["expires_at"] == _expected_vn_eod(after_first["expires_at"], 7)
    assert after_second["carry_expires_at"] == before["carry_expires_at"]

    # Replay with key1 returns ORIGINAL event's expires_at / credits_expire_at (NOT second's).
    replay = await pg.rpc("fn_entitlement_admin_extend", admin1, ent1, 14, "Gia hạn bù", key1)
    assert replay == {
        "status": "replay",
        "entitlement_id": ent1,
        "expires_at": first["expires_at"],
        "credits_expire_at": first["credits_expire_at"],
    }

    # Same key1 with any differing field returns request_key_conflict without writing.
    for args in (
        (admin1, ent2, 14, "Gia hạn bù", key1),
        (admin2, ent1, 14, "Gia hạn bù", key1),
        (admin1, ent1, 15, "Gia hạn bù", key1),
        (admin1, ent1, 14, "Lý do khác", key1),
    ):
        conflict = await pg.rpc("fn_entitlement_admin_extend", *args)
        assert conflict == {"status": "request_key_conflict"}

    event_count = await pg.con.fetchval(
        f"SELECT count(*) FROM {pg.schema}.entitlement_events WHERE entitlement_id = $1::uuid AND action = 'extend'",
        ent1,
    )
    assert event_count == 2

    # Rollback drops 5-arg & unique index, keeps working 518 4-arg body, and preserves request_key column data.
    await pg.con.execute(pg.sql(ROLLBACK_520))
    assert await pg.con.fetchval("SELECT to_regprocedure($1)::text", fn5_sig) is None
    assert await pg.con.fetchval("SELECT to_regprocedure($1)::text", legacy_sig) is not None
    rb_src = await pg.con.fetchval("SELECT prosrc FROM pg_proc WHERE oid = to_regprocedure($1)", legacy_sig)
    assert "fn_entitlement_end_of_day_vn" in rb_src
    assert (
        await pg.con.fetchval(
            f"SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
            f"WHERE n.nspname = '{pg.schema}' AND c.relname = 'ux_entitlement_events_extend_request_key'"
        )
        == 0
    )
    restored = await pg.rpc("fn_entitlement_admin_extend", admin1, ent1, 5, "Sau rollback")
    assert restored["status"] == "extended"
    kept_key = await pg.con.fetchval(
        f"SELECT count(*) FROM {pg.schema}.entitlement_events WHERE request_key = $1::uuid",
        key1,
    )
    assert kept_key == 1

    # Forward 520 refuses to apply when migration 518 is NOT installed.
    await pg.con.execute(
        f"""CREATE OR REPLACE FUNCTION {pg.schema}.fn_entitlement_admin_extend(
                p_admin_id uuid, p_entitlement_id uuid, p_days integer, p_reason text
            ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
            SET search_path = pg_catalog, pg_temp AS $$
            BEGIN
                RETURN jsonb_build_object('status', 'extended');
            END; $$;"""
    )
    with pytest.raises(asyncpg.exceptions.ObjectNotInPrerequisiteStateError, match="518_required_apply_518_first"):
        await pg.con.execute(pg.sql(M520))
    if pg.con.is_in_transaction():
        await pg.con.execute("ROLLBACK")


@pytest.mark.asyncio
async def test_520_concurrent_retries_with_same_key_extend_once(pg: Harness):
    admin = await pg.user("admin")
    learner = await pg.user("learner")
    ent = await pg.entitlement(learner)
    key = str(uuid4())
    before = await pg.con.fetchval(
        f"SELECT expires_at FROM {pg.schema}.entitlements WHERE id = $1::uuid",
        ent,
    )

    c1 = await pg.connect()
    c2 = await pg.connect()
    results = await asyncio.gather(
        pg.rpc("fn_entitlement_admin_extend", admin, ent, 10, "Thử đồng thời", key, con=c1),
        pg.rpc("fn_entitlement_admin_extend", admin, ent, 10, "Thử đồng thời", key, con=c2),
    )
    statuses = sorted(r["status"] for r in results)
    assert statuses == ["extended", "replay"]
    assert results[0]["expires_at"] == results[1]["expires_at"]
    assert results[0]["credits_expire_at"] == results[1]["credits_expire_at"]

    after = await pg.con.fetchval(
        f"SELECT expires_at FROM {pg.schema}.entitlements WHERE id = $1::uuid",
        ent,
    )
    assert after == _expected_vn_eod(before, 10)
    event_count = await pg.con.fetchval(
        f"SELECT count(*) FROM {pg.schema}.entitlement_events WHERE entitlement_id = $1::uuid AND action = 'extend'",
        ent,
    )
    assert event_count == 1
