"""Migration 512 (LISTENLEASE-0105): Listening answer compare-and-set + write lease.

The static half always runs. The PostgreSQL half applies 512 to a minimal
`listening_test_attempts` table in a throw-away schema and proves, with real
sessions, each FR-002/FR-003 outcome: the check order, serialization of a save
against a takeover under the attempt row lock (both orders), renew semantics,
the legacy function refusing a guarded attempt, and the rollback guard.

Set TEST_PG_URL to a LOCAL disposable cluster and REQUIRE_PG=1 to forbid skips.
"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4

import pytest

from test_migration_240_core_attempt_evidence import DB, psql

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
NAME = "512_listening_answer_write_lease.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")


def test_static_shape_and_ledgers():
    for fn in ("fn_listening_take_write_lease", "fn_listening_renew_write_lease",
               "fn_upsert_listening_answer_cas"):
        assert f"FUNCTION public.{fn}(" in SQL
        assert f"REVOKE ALL ON FUNCTION public.{fn}(" in SQL
        assert f"GRANT EXECUTE ON FUNCTION public.{fn}(" in SQL
        assert f"DROP FUNCTION IF EXISTS public.{fn}(" in ROLLBACK
    assert SQL.count("SET search_path = public, pg_temp") == 4
    assert "TO service_role" in SQL and "TO PUBLIC" not in SQL.upper()
    assert "FOR UPDATE" in SQL
    assert "ADD COLUMN IF NOT EXISTS write_guard_at timestamptz" in SQL
    assert "NOT NULL" not in SQL.split("ALTER TABLE", 1)[1].split(";", 1)[0].upper()
    assert "rollback_512_guarded_attempts_in_progress" in ROLLBACK
    register = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    assert f"512\t{NAME}\tpresent\t" in register
    policy = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert f"{NAME}\tpending_feature\tlistening_write_lease\t" in policy


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 512 verification")
        pytest.skip("Local PostgreSQL unavailable")


def _in_schema(sql: str, schema: str) -> str:
    return (sql.replace("public.", f"{schema}.")
               .replace("SET search_path = public, pg_temp", f"SET search_path = {schema}, pg_temp")
               .replace("table_schema = 'public'", f"table_schema = '{schema}'"))


@pytest.fixture
def schema():
    _require_pg()
    name = "m512_" + uuid4().hex[:12]
    psql("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') "
         "THEN CREATE ROLE service_role NOLOGIN; END IF; END $$")
    psql(f"CREATE SCHEMA {name}")
    psql(f"""CREATE TABLE {name}.listening_test_attempts (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id uuid NOT NULL,
        status text NOT NULL DEFAULT 'in_progress',
        answers jsonb NOT NULL DEFAULT '[]'::jsonb,
        resume_expires_at timestamptz NOT NULL DEFAULT now() + interval '1 day')""")
    # The 224 body of the legacy function: the migration replaces it.
    psql(f"""CREATE FUNCTION {name}.fn_upsert_listening_answer(
        p_attempt_id uuid, p_q_num integer, p_user_answer text) RETURNS integer
        LANGUAGE sql AS $$ SELECT 0 $$""")
    migrated = _in_schema(SQL, name)
    psql(migrated)
    psql(migrated)  # idempotent re-apply
    yield name
    psql(f"DROP SCHEMA {name} CASCADE")


def _attempt(schema, user, **cols):
    extra = "".join(f", {k}" for k in cols)
    vals = "".join(f", {v}" for v in cols.values())
    return psql(f"INSERT INTO {schema}.listening_test_attempts (user_id{extra}) "
                f"VALUES ('{user}'{vals}) RETURNING id")


def _take(schema, att, user, allow=True, ttl=60):
    out = psql(f"SELECT {schema}.fn_listening_take_write_lease("
               f"'{att}', '{user}', {ttl}, {'true' if allow else 'false'})")
    return json.loads(out) if out else None


def _cas(schema, att, user, q, answer, base, token, ttl=60):
    b = "NULL" if base is None else f"'{base}'"
    t = "NULL" if token is None else f"'{token}'"
    return json.loads(psql(
        f"SELECT {schema}.fn_upsert_listening_answer_cas('{att}', '{user}', {q}, "
        f"'{answer}', {b}, {t}, {ttl})"))


def _answers(schema, att):
    return json.loads(psql(f"SELECT answers FROM {schema}.listening_test_attempts WHERE id='{att}'"))


def test_admission_setting_and_ownership(schema):
    user, other = uuid4(), uuid4()
    att = _attempt(schema, user)
    assert _take(schema, att, user, allow=False) is None          # off: stays legacy
    assert psql(f"SELECT write_guard_at IS NULL FROM {schema}.listening_test_attempts WHERE id='{att}'") == "t"
    assert _take(schema, att, other) is None                       # not the owner
    first = _take(schema, att, user)
    assert first["lease_token"]
    # The owner can read their own attempt row, so the column must not hold the
    # credential: it holds the hex SHA-256 of the token the tab received.
    stored = psql(f"SELECT write_lease_token_sha256 FROM {schema}.listening_test_attempts WHERE id='{att}'")
    assert stored != first["lease_token"] and first["lease_token"] not in stored
    assert stored == psql(f"SELECT encode(sha256(convert_to('{first['lease_token']}', 'UTF8')), 'hex')")
    # Off never removes protection: an already guarded attempt can still re-take.
    second = _take(schema, att, user, allow=False)
    assert second["lease_token"] != first["lease_token"]
    guard = psql(f"SELECT write_guard_at FROM {schema}.listening_test_attempts WHERE id='{att}'")
    _take(schema, att, user)
    assert psql(f"SELECT write_guard_at FROM {schema}.listening_test_attempts WHERE id='{att}'") == guard


def test_legacy_attempt_is_untouched_and_legacy_function_refuses_a_guarded_one(schema):
    user = uuid4()
    att = _attempt(schema, user)
    assert _cas(schema, att, user, 1, "x", None, None)["reason"] == "not_guarded"
    assert psql(f"SELECT {schema}.fn_upsert_listening_answer('{att}', 7, 'old')") == "1"
    assert _answers(schema, att)[0]["user_answer"] == "old"
    _take(schema, att, user)
    assert psql(f"SELECT {schema}.fn_upsert_listening_answer('{att}', 7, 'sneaky')") == ""
    assert _answers(schema, att)[0]["user_answer"] == "old"


def test_cas_check_order_and_outcomes(schema):
    user, other = uuid4(), uuid4()
    att = _attempt(schema, user)
    token = _take(schema, att, user)["lease_token"]
    assert _cas(schema, att, other, 1, "a", None, token)["reason"] == "not_found"
    assert _cas(schema, att, user, 1, "a", None, None)["reason"] == "lease_required"
    assert _cas(schema, att, user, 1, "a", None, str(uuid4()))["reason"] == "lease_lost"
    ok = _cas(schema, att, user, 1, "a", None, token)
    assert ok == {"ok": True, "applied": True, "answer_count": 1}
    # A different base is a conflict and writes nothing; the stored value comes back.
    conflict = _cas(schema, att, user, 1, "b", "stale", token)
    assert conflict == {"ok": False, "reason": "answer_conflict", "stored_value": "a"}
    assert _answers(schema, att)[0]["user_answer"] == "a"
    # No answer yet is null, so a non-null base on an empty question conflicts.
    assert _cas(schema, att, user, 2, "z", "oops", token)["stored_value"] is None
    # Already applied (retry after a lost response): 200, nothing rewritten, base ignored.
    again = _cas(schema, att, user, 1, "a", "whatever", token)
    assert again["ok"] is True and again["applied"] is False
    # A correct base writes.
    assert _cas(schema, att, user, 1, "b", "a", token)["applied"] is True
    # Expired but not replaced: lease_expired first; renew keeps the token; same base retries fine.
    psql(f"UPDATE {schema}.listening_test_attempts SET write_lease_expires_at = now() - interval '1 second' WHERE id='{att}'")
    assert _cas(schema, att, user, 1, "c", "b", token)["reason"] == "lease_expired"
    # The already-applied rule never runs before the token checks: an old tab cannot use it.
    new_token = _take(schema, att, user)["lease_token"]
    assert _cas(schema, att, user, 1, "b", "x", token)["reason"] == "lease_lost"
    assert _cas(schema, att, user, 1, "c", "b", new_token)["applied"] is True
    # Not in progress / past resume expiry: not_open, nothing written.
    psql(f"UPDATE {schema}.listening_test_attempts SET resume_expires_at = now() - interval '1 second' WHERE id='{att}'")
    assert _cas(schema, att, user, 1, "d", "c", new_token)["reason"] == "not_open"
    psql(f"UPDATE {schema}.listening_test_attempts SET resume_expires_at = now() + interval '1 day', status='submitted' WHERE id='{att}'")
    assert _cas(schema, att, user, 1, "d", "c", new_token)["reason"] == "not_open"
    assert _answers(schema, att)[0]["user_answer"] == "c"


def test_save_extends_the_lease_and_renew_semantics(schema):
    user = uuid4()
    att = _attempt(schema, user)
    token = _take(schema, att, user, ttl=5)["lease_token"]
    psql(f"UPDATE {schema}.listening_test_attempts SET write_lease_expires_at = now() + interval '1 second' WHERE id='{att}'")
    _cas(schema, att, user, 1, "a", None, token, ttl=300)
    assert psql(f"SELECT write_lease_expires_at > now() + interval '200 seconds' FROM {schema}.listening_test_attempts WHERE id='{att}'") == "t"
    # Expired but still the stored token: renew works (expiry is not takeover).
    psql(f"UPDATE {schema}.listening_test_attempts SET write_lease_expires_at = now() - interval '1 minute' WHERE id='{att}'")
    assert psql(f"SELECT {schema}.fn_listening_renew_write_lease('{att}', '{user}', '{token}', 60)") != ""
    # Once another tab took the lease, the old token can never renew.
    _take(schema, att, user)
    assert psql(f"SELECT {schema}.fn_listening_renew_write_lease('{att}', '{user}', '{token}', 60)") == ""
    assert psql(f"SELECT {schema}.fn_listening_renew_write_lease('{att}', '{user}', NULL, 60)") == ""


def test_save_and_takeover_are_serialized_in_both_orders(schema):
    asyncpg = pytest.importorskip("asyncpg")
    user = uuid4()
    att = _attempt(schema, user)
    old = _take(schema, att, user)["lease_token"]

    async def race():
        a = await asyncpg.connect(DB)
        b = await asyncpg.connect(DB)
        try:
            # Save first: A's save holds the row lock, B's takeover waits, then takes over.
            tx = a.transaction()
            await tx.start()
            first = json.loads(await a.fetchval(
                f"SELECT {schema}.fn_upsert_listening_answer_cas($1, $2, 1, 'a', NULL, $3, 60)",
                uuid_(att), uuid_(user), uuid_(old)))
            takeover = asyncio.ensure_future(b.fetchval(
                f"SELECT {schema}.fn_listening_take_write_lease($1, $2, 60, true)",
                uuid_(att), uuid_(user)))
            await asyncio.sleep(0.4)
            assert not takeover.done()
            await tx.commit()
            new = json.loads(await takeover)["lease_token"]
            assert first["applied"] is True and new != old
            # Takeover first: B's takeover holds the lock, A's old-token save waits, then is refused.
            tx = b.transaction()
            await tx.start()
            newest = json.loads(await b.fetchval(
                f"SELECT {schema}.fn_listening_take_write_lease($1, $2, 60, true)",
                uuid_(att), uuid_(user)))["lease_token"]
            late = asyncio.ensure_future(a.fetchval(
                f"SELECT {schema}.fn_upsert_listening_answer_cas($1, $2, 2, 'zzz', NULL, $3, 60)",
                uuid_(att), uuid_(user), uuid_(new)))
            await asyncio.sleep(0.4)
            assert not late.done()
            await tx.commit()
            assert json.loads(await late)["reason"] == "lease_lost"
            return newest
        finally:
            await a.close()
            await b.close()

    newest = asyncio.run(race())
    answers = _answers(schema, att)
    assert [x["user_answer"] for x in answers] == ["a"]          # saved answer kept, refused one absent
    assert _cas(schema, att, user, 2, "b", None, newest)["applied"] is True


def test_two_concurrent_saves_with_the_same_base_yield_exactly_one_success(schema):
    asyncpg = pytest.importorskip("asyncpg")
    user = uuid4()
    att = _attempt(schema, user)
    token = _take(schema, att, user)["lease_token"]
    _cas(schema, att, user, 1, "start", None, token)

    async def race():
        a = await asyncpg.connect(DB)
        b = await asyncpg.connect(DB)
        try:
            sql = (f"SELECT {schema}.fn_upsert_listening_answer_cas($1, $2, 1, $3, 'start', $4, 60)")
            return await asyncio.gather(
                a.fetchval(sql, uuid_(att), uuid_(user), "from-a", uuid_(token)),
                b.fetchval(sql, uuid_(att), uuid_(user), "from-b", uuid_(token)))
        finally:
            await a.close()
            await b.close()

    results = [json.loads(r) for r in asyncio.run(race())]
    assert sorted(r["ok"] for r in results) == [False, True]
    loser = next(r for r in results if not r["ok"])
    winner = _answers(schema, att)[0]["user_answer"]
    assert loser["reason"] == "answer_conflict" and loser["stored_value"] == winner
    assert winner in {"from-a", "from-b"}


def test_rollback_holds_the_table_so_a_lease_taken_during_the_check_is_not_dropped(schema):
    asyncpg = pytest.importorskip("asyncpg")
    user = uuid4()
    att = _attempt(schema, user)
    rollback = ("SET listening.lease_admission_stopped = 'on'; " + _in_schema(ROLLBACK, schema))

    async def race():
        a = await asyncpg.connect(DB)
        try:
            tx = a.transaction()
            await tx.start()
            # A lease take is in flight (row lock held, not committed) when the rollback starts.
            await a.fetchval(f"SELECT {schema}.fn_listening_take_write_lease($1, $2, 60, true)",
                             uuid_(att), uuid_(user))
            loop = asyncio.get_running_loop()
            rolled = loop.run_in_executor(None, lambda: _try(rollback))
            await asyncio.sleep(0.6)
            assert not rolled.done()                          # waits for the table lock
            await tx.commit()
            return await rolled
        finally:
            await a.close()

    outcome = asyncio.run(race())
    assert "rollback_512_guarded_attempts_in_progress" in outcome   # the check sees the committed lease
    assert psql("SELECT count(*) FROM information_schema.columns "
                f"WHERE table_schema='{schema}' AND column_name='write_guard_at'") == "1"


def _try(sql):
    try:
        psql(sql)
        return "rolled back"
    except RuntimeError as exc:
        return str(exc)


def test_a_save_that_waited_on_the_row_lock_past_the_lease_expiry_is_refused(schema):
    asyncpg = pytest.importorskip("asyncpg")
    user = uuid4()
    att = _attempt(schema, user)
    token = _take(schema, att, user)["lease_token"]
    psql(f"UPDATE {schema}.listening_test_attempts SET write_lease_expires_at = now() + interval '1500 milliseconds' WHERE id='{att}'")

    async def race():
        a = await asyncpg.connect(DB)
        b = await asyncpg.connect(DB)
        try:
            tx = a.transaction()
            await tx.start()
            await a.fetchval(f"SELECT 1 FROM {schema}.listening_test_attempts WHERE id=$1 FOR UPDATE", uuid_(att))
            save = asyncio.ensure_future(b.fetchval(
                f"SELECT {schema}.fn_upsert_listening_answer_cas($1, $2, 1, 'late', NULL, $3, 60)",
                uuid_(att), uuid_(user), uuid_(token)))
            await asyncio.sleep(2.2)                          # the lease expires while B waits
            assert not save.done()
            await tx.commit()
            return json.loads(await save)
        finally:
            await a.close()
            await b.close()

    assert asyncio.run(race())["reason"] == "lease_expired"
    assert _answers(schema, att) == []


def test_take_and_renew_promise_the_full_ttl_from_after_the_lock(schema):
    asyncpg = pytest.importorskip("asyncpg")
    user = uuid4()
    att = _attempt(schema, user)
    old = _take(schema, att, user)["lease_token"]

    async def hold_then(call_sql, *args):
        a = await asyncpg.connect(DB)
        b = await asyncpg.connect(DB)
        try:
            tx = a.transaction()
            await tx.start()
            await a.fetchval(f"SELECT 1 FROM {schema}.listening_test_attempts WHERE id=$1 FOR UPDATE", uuid_(att))
            task = asyncio.ensure_future(b.fetchval(call_sql, *args))
            await asyncio.sleep(2.0)
            await tx.commit()
            await task
        finally:
            await a.close()
            await b.close()

    asyncio.run(hold_then(f"SELECT {schema}.fn_listening_renew_write_lease($1, $2, $3, 10)",
                          uuid_(att), uuid_(user), uuid_(old)))
    remaining = float(psql(f"SELECT extract(epoch FROM write_lease_expires_at - clock_timestamp()) "
                           f"FROM {schema}.listening_test_attempts WHERE id='{att}'"))
    assert remaining > 9.0, remaining                          # a transaction-start clock would give ~8
    asyncio.run(hold_then(f"SELECT {schema}.fn_listening_take_write_lease($1, $2, 10, true)",
                          uuid_(att), uuid_(user)))
    remaining = float(psql(f"SELECT extract(epoch FROM write_lease_expires_at - clock_timestamp()) "
                           f"FROM {schema}.listening_test_attempts WHERE id='{att}'"))
    assert remaining > 9.0, remaining


def uuid_(value):
    from uuid import UUID
    return UUID(str(value))


def test_rollback_refuses_while_a_guarded_attempt_is_in_progress_then_restores(schema):
    user = uuid4()
    att = _attempt(schema, user)
    _take(schema, att, user)
    rollback = _in_schema(ROLLBACK, schema)
    confirmed = "SET listening.lease_admission_stopped = 'on'; " + rollback.replace("BEGIN;", "BEGIN; ", 1)
    with pytest.raises(RuntimeError, match="rollback_512_admission_not_confirmed_stopped"):
        psql(rollback)                                         # the operator did not confirm
    with pytest.raises(RuntimeError, match="rollback_512_guarded_attempts_in_progress"):
        psql(confirmed)
    psql(f"UPDATE {schema}.listening_test_attempts SET status='submitted' WHERE id='{att}'")
    psql(confirmed)
    assert psql(f"SELECT to_regprocedure('{schema}.fn_upsert_listening_answer_cas(uuid, uuid, integer, text, text, uuid, integer)') IS NULL") == "t"
    assert psql("SELECT count(*) FROM information_schema.columns "
                f"WHERE table_schema='{schema}' AND column_name LIKE 'write_%'") == "0"
    # The restored legacy function writes again (no guard column any more).
    fresh = _attempt(schema, user)
    assert psql(f"SELECT {schema}.fn_upsert_listening_answer('{fresh}', 3, 'back')") == "1"
