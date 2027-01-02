"""Migration 392 (ENROLL-0060 T09, 1419 / D-1897): 5 attempts per 15 minutes.

Live PostgreSQL tests for backend/migrations/392_activate_attempt_limit_5_per_15m.sql
and its rollback using asyncpg (no psycopg). Creates a disposable database on the
LOCAL cluster in TEST_PG_URL, mimics hosted Supabase (a NOSUPERUSER migration
runner whose default privileges grant ALL on new tables/functions to
anon/authenticated/service_role), applies 334 + the 358 search_path pin + 392
twice, and verifies:

  - catalog, SECURITY DEFINER, search_path='pg_catalog, pg_temp', grants/RLS
  - threshold: 5 allowed, 6th refused (~900s), refusal writes nothing
  - sliding 15-minute window (10m30s still counts; >15m frees slot; retry_after_s)
  - 1-day per-user pruning
  - NULL user and non-READ COMMITTED callers fail closed
  - concurrency: 10 racing asyncpg connections allow strictly 5
  - rollback restores 10/10m while keeping search_path='pg_catalog, pg_temp'
  - missing prerequisite (no fn_activate_attempt_check) aborts cleanly

Set TEST_PG_URL to a LOCAL disposable cluster and REQUIRE_PG=1 to forbid skips.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
M334 = (MIGRATIONS / "334_activate_attempt_rate_limit.sql").read_text(encoding="utf-8")
FORWARD = (MIGRATIONS / "392_activate_attempt_limit_5_per_15m.sql").read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / "392_activate_attempt_limit_5_per_15m.sql").read_text(encoding="utf-8")

FN = "public.fn_activate_attempt_check"
OWNER = "act392_runner"
PIN_SQL = f"ALTER FUNCTION {FN}(uuid) SET search_path = pg_catalog, pg_temp;"
DB_URL = os.environ.get("TEST_PG_URL", "")


def _url(database: str) -> str:
    parsed = urlparse(DB_URL)
    if (
        parsed.scheme not in {"postgres", "postgresql"}
        or parsed.hostname not in {"localhost", "127.0.0.1", "::1"}
        or parsed.query
    ):
        raise RuntimeError(
            "Migration tests require a local disposable database URL without query overrides"
        )
    return parsed._replace(path=f"/{database}").geturl()


def _require_pg_url() -> str:
    if not DB_URL:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required (TEST_PG_URL unset) for migration 392")
        pytest.skip("TEST_PG_URL not set; skipping live PostgreSQL tests for migration 392")
    return _url("postgres")


async def _ensure_roles(admin: asyncpg.Connection) -> None:
    is_super = await admin.fetchval(
        "SELECT usesuper FROM pg_user WHERE usename = current_user"
    )
    if not is_super:
        pytest.fail("Migration 392 fixture requires a superuser on its disposable LOCAL cluster")
    await admin.execute(
        f"""
        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
                CREATE ROLE anon;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
                CREATE ROLE authenticated;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN
                CREATE ROLE service_role BYPASSRLS;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '{OWNER}') THEN
                CREATE ROLE {OWNER} NOSUPERUSER NOBYPASSRLS NOLOGIN;
            END IF;
        END $$;
        """
    )
    await admin.execute("ALTER ROLE service_role BYPASSRLS")


async def _new_database(prefix: str) -> tuple[asyncpg.Connection, str]:
    admin = await asyncpg.connect(_require_pg_url())
    try:
        await _ensure_roles(admin)
    except BaseException:
        await admin.close()
        raise
    database = f"{prefix}_{uuid4().hex[:12]}"
    await admin.execute(f"CREATE DATABASE {database}")
    conn = await asyncpg.connect(_url(database))
    try:
        await conn.execute(
            f"""
            GRANT USAGE, CREATE ON SCHEMA public TO {OWNER};
            GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
            ALTER DEFAULT PRIVILEGES FOR ROLE {OWNER} IN SCHEMA public
                GRANT ALL ON TABLES TO anon, authenticated, service_role;
            ALTER DEFAULT PRIVILEGES FOR ROLE {OWNER} IN SCHEMA public
                GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
            ALTER DEFAULT PRIVILEGES FOR ROLE {OWNER} IN SCHEMA public
                GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
            """
        )
    except BaseException:
        await conn.close()
        await admin.execute(f"DROP DATABASE IF EXISTS {database} WITH (FORCE)")
        await admin.close()
        raise
    await conn.close()
    return admin, database


async def _drop_database(admin: asyncpg.Connection, database: str) -> None:
    try:
        await admin.execute(f"DROP DATABASE IF EXISTS {database} WITH (FORCE)")
    finally:
        await admin.close()


async def _apply_as_owner(database: str, sql_text: str) -> None:
    conn = await asyncpg.connect(_url(database))
    try:
        await conn.execute(f"SET ROLE {OWNER}")
        await conn.execute(sql_text)
    finally:
        await conn.close()


async def _check(conn: asyncpg.Connection, user_id: str) -> dict:
    async with conn.transaction():
        await conn.execute("SET LOCAL ROLE service_role")
        raw = await conn.fetchval(f"SELECT {FN}($1::uuid)", user_id)
    return json.loads(raw) if isinstance(raw, str) else dict(raw)


async def _seed(conn: asyncpg.Connection, user_id: str, *ages: str) -> None:
    for age in ages:
        await conn.execute(
            "INSERT INTO public.activation_attempts (user_id, attempted_at) "
            f"VALUES ($1::uuid, clock_timestamp() - interval '{age}')",
            user_id,
        )


async def _row_count(conn: asyncpg.Connection, user_id: str) -> int:
    return int(
        await conn.fetchval(
            "SELECT count(*) FROM public.activation_attempts WHERE user_id = $1::uuid",
            user_id,
        )
    )


@pytest_asyncio.fixture
async def db():
    admin, database = await _new_database("act392")
    try:
        await _apply_as_owner(database, M334)
        await _apply_as_owner(database, PIN_SQL)
        await _apply_as_owner(database, FORWARD)
        await _apply_as_owner(database, FORWARD)  # idempotent re-run
        yield database
    finally:
        await _drop_database(admin, database)


@pytest.mark.asyncio
async def test_catalog_security_and_grants_preserved(db: str):
    conn = await asyncpg.connect(_url(db))
    try:
        row = await conn.fetchrow(
            """
            SELECT p.prosecdef,
                   p.proconfig,
                   pg_get_userbyid(p.proowner) AS owner,
                   has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
                   has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
                   has_function_privilege('service_role', p.oid, 'EXECUTE') AS svc_exec,
                   EXISTS (
                       SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                        WHERE a.grantee = 0
                   ) AS public_exec
              FROM pg_proc p
             WHERE p.oid = 'public.fn_activate_attempt_check(uuid)'::regprocedure
            """
        )
        assert row is not None
        assert row["prosecdef"] is True
        assert list(row["proconfig"]) == ["search_path=pg_catalog, pg_temp"]
        assert row["owner"] == OWNER
        assert row["anon_exec"] is False
        assert row["auth_exec"] is False
        assert row["public_exec"] is False
        assert row["svc_exec"] is True

        overload_count = await conn.fetchval(
            "SELECT count(*) FROM pg_proc WHERE proname = 'fn_activate_attempt_check'"
        )
        assert overload_count == 1

        table = await conn.fetchrow(
            """
            SELECT pg_get_userbyid(relowner) AS owner, relrowsecurity, relforcerowsecurity
              FROM pg_class
             WHERE oid = 'public.activation_attempts'::regclass
            """
        )
        assert table["owner"] == OWNER
        assert table["relrowsecurity"] is True
        assert table["relforcerowsecurity"] is False

        indexdef = await conn.fetchval(
            "SELECT indexdef FROM pg_indexes WHERE tablename = 'activation_attempts'"
        )
        assert indexdef == (
            "CREATE INDEX idx_activation_attempts_user_attempted ON public.activation_attempts "
            "USING btree (user_id, attempted_at)"
        )

        # Clients cannot execute function or touch table; service_role has SELECT only.
        user_id = str(uuid4())
        for role in ("anon", "authenticated"):
            with pytest.raises(asyncpg.InsufficientPrivilegeError):
                async with conn.transaction():
                    await conn.execute(f"SET LOCAL ROLE {role}")
                    await conn.fetchval(f"SELECT {FN}($1::uuid)", user_id)
            for stmt in (
                "SELECT 1 FROM public.activation_attempts",
                f"INSERT INTO public.activation_attempts (user_id) VALUES ('{user_id}'::uuid)",
                "DELETE FROM public.activation_attempts",
            ):
                with pytest.raises(asyncpg.InsufficientPrivilegeError):
                    async with conn.transaction():
                        await conn.execute(f"SET LOCAL ROLE {role}")
                        await conn.execute(stmt)

        for stmt in (
            f"INSERT INTO public.activation_attempts (user_id) VALUES ('{user_id}'::uuid)",
            f"DELETE FROM public.activation_attempts WHERE user_id = '{user_id}'::uuid",
        ):
            with pytest.raises(asyncpg.InsufficientPrivilegeError):
                async with conn.transaction():
                    await conn.execute("SET LOCAL ROLE service_role")
                    await conn.execute(stmt)
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_five_allowed_then_sixth_refused_and_refusal_records_nothing(db: str):
    conn = await asyncpg.connect(_url(db))
    try:
        user, other = str(uuid4()), str(uuid4())
        for _ in range(5):
            assert await _check(conn, user) == {"allowed": True, "retry_after_s": 0}
        refused = await _check(conn, user)
        assert refused["allowed"] is False
        assert 895 <= refused["retry_after_s"] <= 900
        assert await _row_count(conn, user) == 5

        for _ in range(5):
            assert (await _check(conn, user))["allowed"] is False
        assert await _row_count(conn, user) == 5
        assert (await _check(conn, other))["allowed"] is True
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_sliding_15_minute_window_and_retry_after(db: str):
    conn = await asyncpg.connect(_url(db))
    try:
        # 5 attempts 10m30s ago would have aged out under 334's 10m window,
        # but must STILL block under 392's 15m window (~270s remaining).
        still_blocked = str(uuid4())
        await _seed(conn, still_blocked, *["10 minutes 30 seconds"] * 5)
        refused = await _check(conn, still_blocked)
        assert refused["allowed"] is False
        assert 265 <= refused["retry_after_s"] <= 275

        # 5 attempts older than 15m free the window.
        expired = str(uuid4())
        await _seed(conn, expired, *["15 minutes 1 second"] * 5)
        assert await _check(conn, expired) == {"allowed": True, "retry_after_s": 0}

        # 6 in-window rows: the 2nd oldest (12m ago) frees a slot in ~180s.
        skewed = str(uuid4())
        await _seed(conn, skewed, "14 minutes 30 seconds", "12 minutes", *["1 minute"] * 4)
        refused_skewed = await _check(conn, skewed)
        assert refused_skewed["allowed"] is False
        assert 175 <= refused_skewed["retry_after_s"] <= 185
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_prunes_rows_older_than_one_day_only_for_this_user(db: str):
    conn = await asyncpg.connect(_url(db))
    try:
        user, other = str(uuid4()), str(uuid4())
        await _seed(conn, user, "2 days", "1 day 1 minute", "23 hours")
        await _seed(conn, other, "3 days")
        assert (await _check(conn, user))["allowed"] is True
        assert await _row_count(conn, user) == 2  # 23-hour row + new row
        assert await _row_count(conn, other) == 1
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_null_user_and_non_read_committed_fail_closed(db: str):
    conn = await asyncpg.connect(_url(db))
    try:
        with pytest.raises(asyncpg.PostgresError, match="activate_attempt_user_required"):
            async with conn.transaction():
                await conn.execute("SET LOCAL ROLE service_role")
                await conn.fetchval(f"SELECT {FN}(NULL)")

        user = str(uuid4())
        with pytest.raises(
            asyncpg.PostgresError, match="activate_attempt_check_requires_read_committed"
        ):
            async with conn.transaction(isolation="repeatable_read"):
                await conn.execute("SET LOCAL ROLE service_role")
                await conn.fetchval(f"SELECT {FN}($1::uuid)", user)
        assert await _row_count(conn, user) == 0
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_concurrent_calls_allow_exactly_five_of_ten(db: str):
    user = str(uuid4())
    barrier = asyncio.Barrier(10)

    async def worker() -> dict:
        conn = await asyncpg.connect(_url(db))
        try:
            await barrier.wait()
            return await _check(conn, user)
        finally:
            await conn.close()

    results = await asyncio.gather(*(worker() for _ in range(10)))
    allowed = [r for r in results if r["allowed"] is True]
    refused = [r for r in results if r["allowed"] is False]
    assert len(allowed) == 5
    assert len(refused) == 5
    assert all(r["retry_after_s"] > 0 for r in refused)

    conn = await asyncpg.connect(_url(db))
    try:
        assert await _row_count(conn, user) == 5
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_rollback_restores_10_per_10m_and_keeps_search_path_pin(db: str):
    await _apply_as_owner(db, ROLLBACK)
    conn = await asyncpg.connect(_url(db))
    try:
        proconfig = await conn.fetchval(
            "SELECT proconfig FROM pg_proc WHERE oid = 'public.fn_activate_attempt_check(uuid)'::regprocedure"
        )
        assert list(proconfig) == ["search_path=pg_catalog, pg_temp"]
        assert await conn.fetchval(
            f"SELECT has_function_privilege('anon', '{FN}(uuid)', 'EXECUTE')"
        ) is False
        assert await conn.fetchval(
            f"SELECT has_function_privilege('service_role', '{FN}(uuid)', 'EXECUTE')"
        ) is True

        user = str(uuid4())
        for _ in range(10):
            assert await _check(conn, user) == {"allowed": True, "retry_after_s": 0}
        refused = await _check(conn, user)
        assert refused["allowed"] is False
        assert 595 <= refused["retry_after_s"] <= 600

        expired = str(uuid4())
        await _seed(conn, expired, *["10 minutes 1 second"] * 10)
        assert await _check(conn, expired) == {"allowed": True, "retry_after_s": 0}
    finally:
        await conn.close()

    # Re-applying 392 switches back to 5/15m without losing existing rows.
    await _apply_as_owner(db, FORWARD)
    conn = await asyncpg.connect(_url(db))
    try:
        assert await _row_count(conn, user) == 10
        assert (await _check(conn, user))["allowed"] is False
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_missing_prerequisite_aborts_cleanly():
    admin, database = await _new_database("act392_missing")
    try:
        with pytest.raises(asyncpg.PostgresError, match="activate_attempt_objects_missing"):
            await _apply_as_owner(database, FORWARD)
    finally:
        await _drop_database(admin, database)
