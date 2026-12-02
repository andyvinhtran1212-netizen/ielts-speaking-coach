"""COURSEACCESS-0055 FR-009 (G04-T06): migration 511, one live access-code grant per course.

Static checks read the SQL; the PostgreSQL checks apply 383, 384 and 511 verbatim
(``public.`` rewritten to a throwaway schema) on a LOCAL disposable cluster: set
TEST_PG_URL, and REQUIRE_PG=1 to forbid skips. They prove, with two real
connections, that two codes of one course used at the same time grant once.
"""
import asyncio
import re
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio

import test_migration_384_credit_ledger_enrollment_rpcs as m384

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
NAME = "511_access_code_one_live_grant_per_course.sql"
FORWARD = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")
M383 = (MIGRATIONS / "383_course_commerce_core.sql").read_text(encoding="utf-8")


def _body(sql: str) -> str:
    return re.sub(r"--[^\n]*", "", sql)


# ── Static ──────────────────────────────────────────────────────────────────

def test_one_transaction_one_definer_function_no_table_change():
    body = _body(FORWARD)
    assert body.count("BEGIN;") == 1 and body.strip().endswith("COMMIT;")
    assert "SET LOCAL lock_timeout = '5s'" in body
    assert "SET LOCAL search_path = pg_catalog, pg_temp" in body
    assert re.findall(r"CREATE OR REPLACE FUNCTION public\.(\w+)\(", body) == ["fn_access_code_entitlement_sync"]
    header = body.split("CREATE OR REPLACE FUNCTION ", 1)[1].split("AS $$", 1)[0]
    assert "SECURITY DEFINER" in header and "SET search_path = pg_catalog, pg_temp" in header
    assert not re.search(r"\b(CREATE TABLE|ALTER TABLE|DROP TABLE|DROP FUNCTION|CREATE TRIGGER|CREATE OR REPLACE TRIGGER)\b", body)
    assert not re.search(r"pg_advisory_lock\(", body)


def test_guard_order_lock_then_check_then_grant_and_only_for_a_first_grant():
    function = _body(FORWARD).split("AS $$", 1)[1].split("$$;", 1)[0]
    own = function.index("WHERE source = 'access_code' AND source_ref = NEW.id AND user_id = NEW.used_by")
    lock = function.index("fn_credit_lock_user(NEW.used_by)")
    check = function.index("MESSAGE = 'already_has_course'")
    grant = function.index("INSERT INTO public.entitlements")
    ledger = function.index("INSERT INTO public.credit_ledger")
    assert own < lock < check < grant < ledger
    # "Live" is has_course_entitlement's test: active, started, not expired.
    live = function[lock:check]
    assert "e.status = 'active'" in live and "e.starts_at <= v_now" in live
    assert "e.expires_at IS NULL OR e.expires_at > v_now" in live
    # The clock is read after the lock, and statement_timestamp() is not used for the check.
    assert live.index("fn_credit_lock_user") < live.index("v_now := clock_timestamp()")
    assert "statement_timestamp()" not in _body(FORWARD).split("AS $$", 1)[1]


def test_everything_but_the_guard_is_the_383_body():
    """The new body is 383's with only the FR-009 block added: remove it and compare."""
    def squash(text):
        return re.sub(r"\s+", "", re.sub(r"--[^\n]*", "", text))

    def function(sql):
        start = sql.index("CREATE OR REPLACE FUNCTION public.fn_access_code_entitlement_sync()")
        return sql[start:sql.index("$$;", start)]
    guard = re.search(r"    -- FR-009, under the learner's lock.*?(?=    v_days := )", function(FORWARD), re.S).group(0)
    assert "fn_credit_lock_user" in guard and "already_has_course" in guard
    body = function(FORWARD).replace(guard, "")
    # Two more deltas, both about the clock: v_now, and used_at clamped to it.
    body = body.replace("    v_now timestamptz;\n", "")
    clamp = re.search(r"    -- A code is never used in the future.*?v_starts := least\(coalesce\(NEW.used_at, v_now\), v_now\);", body, re.S).group(0)
    body = body.replace(clamp, "    v_starts := coalesce(NEW.used_at, statement_timestamp());")
    assert squash(body) == squash(function(M383))


def test_register_policy_readme_and_rollback():
    register = [line.split("\t") for line in (MIGRATIONS / "register.tsv").read_text().splitlines()
                if line and not line.startswith("#")]
    assert ["511", NAME, "present", "G04-T06"] == next(r for r in register if r[0] == "511")[:4]
    policy = {line.split("\t")[0]: line.split("\t")[1:3]
              for line in (MIGRATIONS / "forward-policy.tsv").read_text().splitlines()
              if line and not line.startswith("#")}
    assert policy[NAME] == ["pending_feature", "access_code_one_live_grant"]
    assert "`511` is `pending_feature access_code_one_live_grant`" in (MIGRATIONS / "README.md").read_text()
    body = _body(ROLLBACK)
    assert "DROP TABLE" not in body and "DELETE" not in body
    assert "already_has_course" not in body.split("$$", 2)[1]      # the restored body is 383's


# ── PostgreSQL ──────────────────────────────────────────────────────────────

class Harness(m384.Harness):
    async def code(self, product, *, credits=5, used_by=None, con=None):
        return await (con or self.con).fetchval(
            """INSERT INTO access_codes (code, product_id, grant_credits, is_used, used_by, used_at)
               VALUES ($1, $2, $3, $4::uuid IS NOT NULL, $4::uuid, CASE WHEN $4::uuid IS NULL THEN NULL ELSE now() END)
               RETURNING id""",
            uuid4().hex[:12].upper(), product, credits, used_by)

    async def use(self, code, user, con=None):
        await (con or self.con).execute(
            "UPDATE access_codes SET is_used = true, used_by = $2, used_at = now() WHERE id = $1", code, user)

    async def counts(self, user):
        ents = await self.con.fetchval("SELECT count(*) FROM entitlements WHERE user_id = $1", user)
        credits = await self.con.fetchval(
            "SELECT coalesce(sum(delta), 0) FROM credit_ledger WHERE user_id = $1", user)
        return ents, credits

    async def class_products(self, n=2):
        course = await self.con.fetchval("INSERT INTO courses (code, name) VALUES ($1, 'C') RETURNING id",
                                         "C" + uuid4().hex[:6])
        return [await self.product("class", course=course, access_days=30) for _ in range(n)]


@pytest_asyncio.fixture
async def pg():
    con = await asyncpg.connect(m384._url())
    schema = "onegrant_" + uuid4().hex
    harness = Harness(con, schema)
    try:
        for role in ("anon", "authenticated", "service_role"):
            await con.execute(f"DO $$ BEGIN CREATE ROLE {role} NOLOGIN{' BYPASSRLS' if role == 'service_role' else ''}; EXCEPTION WHEN duplicate_object THEN NULL; END $$")
        await con.execute(f"CREATE SCHEMA {schema}; SET search_path = {schema}, pg_catalog;" + m384.PRE)
        await con.execute(f"GRANT USAGE ON SCHEMA {schema} TO anon, authenticated, service_role")
        await con.execute(harness.sql(m384.M1))
        await con.execute(harness.sql(m384.FORWARD))
        await con.execute(harness.sql(FORWARD))
        await con.execute(harness.sql(FORWARD))  # re-runnable
        yield harness
    finally:
        for other in harness.extra:
            if not other.is_closed():
                await other.close()
        if con.is_in_transaction():
            await con.execute("ROLLBACK")
        await con.execute("RESET ROLE")
        await con.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        await con.close()


@pytest.mark.asyncio
async def test_a_second_code_for_the_same_course_is_refused_and_leaves_no_trace(pg):
    user = await pg.user()
    first, second = await pg.class_products()
    await pg.code(first, credits=5, used_by=user)
    assert await pg.counts(user) == (1, 5)
    with pytest.raises(asyncpg.RaiseError, match="already_has_course"):
        await pg.code(second, credits=7, used_by=user)                 # admin issues a used code
    unused = await pg.code(second, credits=7)
    with pytest.raises(asyncpg.RaiseError, match="already_has_course"):
        await pg.use(unused, user)                                     # a learner redeems it
    assert await pg.counts(user) == (1, 5)                             # no entitlement, no credits
    assert await pg.con.fetchval("SELECT is_used FROM access_codes WHERE id = $1", unused) is False
    # Another learner, or another course, is unaffected.
    other = await pg.user()
    await pg.use(unused, other)
    assert await pg.counts(other) == (1, 7)
    (third,) = await pg.class_products(1)
    assert await pg.code(third, credits=2, used_by=user)
    assert await pg.counts(user) == (2, 7)


@pytest.mark.asyncio
async def test_expired_revoked_and_not_yet_started_entitlements_do_not_block_a_valid_renewal(pg):
    first, second = await pg.class_products()
    for label, make in {
        "expired": lambda u: pg.entitlement(u, first, starts=_ago(60), days=30),
        "not started": lambda u: pg.entitlement(u, first, starts=_ahead(30), days=30),
    }.items():
        user = await pg.user()
        await make(user)
        await pg.code(second, credits=3, used_by=user)
        assert (await pg.counts(user))[0] == 2, label
    revoked_user = await pg.user()
    ent = await pg.entitlement(revoked_user, first)
    await pg.con.execute("UPDATE entitlements SET status = 'revoked', revoked_at = now() WHERE id = $1", ent)
    await pg.code(second, credits=3, used_by=revoked_user)
    assert (await pg.counts(revoked_user))[0] == 2
    # Other sources of the same course are live entitlements too.
    held = await pg.user()
    await pg.entitlement(held, first)
    with pytest.raises(asyncpg.RaiseError, match="already_has_course"):
        await pg.code(second, credits=3, used_by=held)


def _ago(days):
    from datetime import datetime, timedelta, timezone
    return datetime.now(timezone.utc) - timedelta(days=days)


def _ahead(days):
    return _ago(-days)


@pytest.mark.asyncio
async def test_later_updates_of_an_already_granted_code_never_raise(pg):
    user = await pg.user()
    first, _second = await pg.class_products()
    code = await pg.code(first, used_by=user)
    await pg.con.execute("UPDATE access_codes SET is_active = true WHERE id = $1", code)
    await pg.con.execute("UPDATE access_codes SET is_active = false WHERE id = $1", code)   # revokes quietly
    assert (await pg.con.fetchrow("SELECT status FROM entitlements WHERE source_ref = $1", code))["status"] == "revoked"
    await pg.con.execute("UPDATE access_codes SET is_active = true WHERE id = $1", code)    # no regrant, no error
    assert await pg.counts(user) == (1, 5)


@pytest.mark.asyncio
async def test_two_codes_of_one_course_used_at_the_same_time_grant_exactly_once(pg):
    user = await pg.user()
    first, second = await pg.class_products()
    code_a, code_b = await pg.code(first, credits=5), await pg.code(second, credits=7)
    con_a, con_b = await pg.connect(), await pg.connect()
    await con_a.execute("BEGIN")
    await pg.use(code_a, user, con=con_a)                       # A holds the learner's lock, uncommitted
    task_b = asyncio.create_task(pg.use(code_b, user, con=con_b))
    await asyncio.sleep(0.5)
    assert not task_b.done(), "B must wait for A's learner lock, not pass its check on stale state"
    await con_a.execute("COMMIT")
    with pytest.raises(asyncpg.RaiseError, match="already_has_course"):
        await task_b
    ents, credits = await pg.counts(user)
    assert (ents, credits) == (1, 5)
    assert await pg.con.fetchval("SELECT is_used FROM access_codes WHERE id = $1", code_a) is True
    assert await pg.con.fetchval("SELECT is_used FROM access_codes WHERE id = $1", code_b) is False
    assert await pg.con.fetchval("SELECT count(*) FROM credit_ledger WHERE idempotency_key LIKE $1",
                                 f"code:{code_b}:%") == 0


@pytest.mark.asyncio
async def test_a_burst_of_codes_for_one_course_grants_once(pg):
    user = await pg.user()
    products = await pg.class_products(6)
    codes = [await pg.code(p, credits=1 + i) for i, p in enumerate(products)]
    cons = [await pg.connect() for _ in codes]
    results = await asyncio.gather(*(pg.use(c, user, con=k) for c, k in zip(codes, cons)),
                                   return_exceptions=True)
    wins = [r for r in results if r is None]
    refused = [r for r in results if isinstance(r, asyncpg.RaiseError) and "already_has_course" in str(r)]
    assert len(wins) == 1 and len(refused) == 5, results
    assert (await pg.counts(user))[0] == 1
    used = await pg.con.fetchval("SELECT count(*) FROM access_codes WHERE is_used")
    assert used == 1


@pytest.mark.asyncio
async def test_the_code_grant_waits_on_the_same_lock_as_every_other_grant(pg):
    """fn_credit_lock_user is the lock of admin grant, order confirm, convert and reserve."""
    user = await pg.user()
    first, _second = await pg.class_products()
    code = await pg.code(first)
    holder, user_con = await pg.connect(), await pg.connect()
    await holder.execute("BEGIN")
    await holder.fetchval("SELECT fn_credit_lock_user($1)", user)
    task = asyncio.create_task(pg.use(code, user, con=user_con))
    await asyncio.sleep(0.5)
    assert not task.done()
    await holder.execute("COMMIT")
    await task
    assert (await pg.counts(user))[0] == 1


@pytest.mark.asyncio
async def test_rollback_restores_the_383_behaviour_and_keeps_every_row(pg):
    """Proof that the guard is 511: without it the very same two uses both grant."""
    user = await pg.user()
    first, second = await pg.class_products()
    await pg.code(first, credits=5, used_by=user)
    await pg.con.execute(pg.sql(ROLLBACK))
    await pg.code(second, credits=7, used_by=user)
    assert await pg.counts(user) == (2, 12)
    await pg.con.execute(pg.sql(FORWARD))                       # forward again: guard is back
    course = await pg.con.fetchval("SELECT course_id FROM course_products WHERE id = $1", first)
    third = await pg.product("class", course=course, access_days=30)
    with pytest.raises(asyncpg.RaiseError, match="already_has_course"):
        await pg.code(third, credits=1, used_by=user)
    assert await pg.counts(user) == (2, 12)                     # nothing was deleted either way


@pytest.mark.asyncio
async def test_statement_start_order_opposite_to_lock_order_still_refuses(pg):
    """Repo Guard HOLD (round 2): B's statement starts first but gets the learner lock second.

    A's entitlement starts at A's (later) statement time. A check against B's
    ``statement_timestamp()`` would call that grant "not started yet" and let B
    grant too; the guard must read the clock after it holds the lock.
    """
    user = await pg.user()
    first, second = await pg.class_products()
    code_a, code_b = await pg.code(first, credits=5), await pg.code(second, credits=7)
    con_a, con_b = await pg.connect(), await pg.connect()
    # B's statement starts now, sleeps one second, and only then reaches its row.
    task_b = asyncio.create_task(con_b.execute(
        "WITH wait AS (SELECT pg_sleep(1)) "
        "UPDATE access_codes SET is_used = true, used_by = $2, used_at = clock_timestamp() "
        "FROM wait WHERE id = $1", code_b, user))
    await asyncio.sleep(0.3)
    await pg.use(code_a, user, con=con_a)       # A starts later, takes the lock first, commits
    assert not task_b.done()
    with pytest.raises(asyncpg.RaiseError, match="already_has_course"):
        await task_b
    assert await pg.counts(user) == (1, 5)
    assert await pg.con.fetchval("SELECT is_used FROM access_codes WHERE id = $1", code_b) is False


@pytest.mark.asyncio
async def test_a_client_clock_ahead_of_the_database_does_not_hide_the_grant(pg):
    """generate-and-assign stamps used_at from the app clock; the entitlement must not start in the DB's future."""
    user = await pg.user()
    first, second = await pg.class_products()
    ahead = _ahead(1)
    await pg.con.execute(
        "INSERT INTO access_codes (code, product_id, grant_credits, is_used, used_by, used_at) "
        "VALUES ('AHEAD0000001', $1, 5, true, $2, $3)", first, user, ahead)
    starts = await pg.con.fetchval("SELECT starts_at FROM entitlements WHERE user_id = $1", user)
    assert starts <= await pg.con.fetchval("SELECT clock_timestamp()")
    with pytest.raises(asyncpg.RaiseError, match="already_has_course"):
        await pg.code(second, credits=7, used_by=user)
    # A genuinely future-dated entitlement of another source still does not block a grant.
    other = await pg.user()
    await pg.entitlement(other, first, starts=_ahead(30), days=30)
    await pg.code(second, credits=1, used_by=other)
    assert (await pg.counts(other))[0] == 2
