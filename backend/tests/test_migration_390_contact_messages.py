"""ENROLL-0060 T07 (G05-T07): migration 390, /contact messages.

Static checks read the SQL; the PostgreSQL checks apply 390 verbatim
(``public.`` rewritten to a throwaway schema) on a LOCAL disposable cluster:
set TEST_PG_URL, and REQUIRE_PG=1 to forbid skips.
"""
import asyncio
import os
import re
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
NAME = "390_contact_messages.sql"
FORWARD = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")
SIGNATURE = "fn_contact_submit(text,text,text,text,uuid,text)"
PRE = "CREATE TABLE users (id uuid PRIMARY KEY, email text);"
BODY = "Em muốn hỏi về khoá IELTS 6.5."


def _body(sql: str) -> str:
    return re.sub(r"--[^\n]*", "", sql)


# ── Static ──────────────────────────────────────────────────────────────────

def test_one_transaction_definer_function_with_pinned_search_path():
    body = _body(FORWARD)
    assert body.count("BEGIN;") == 1 and body.strip().endswith("COMMIT;")
    assert "SET LOCAL lock_timeout = '5s'" in body
    blocks = re.split(r"CREATE OR REPLACE FUNCTION ", body)[1:]
    assert len(blocks) == 1
    header = blocks[0].split("AS $$", 1)[0]
    assert "SECURITY DEFINER" in header and "SET search_path = pg_catalog, pg_temp" in header, header


def test_the_only_write_is_one_insert_and_nothing_is_seeded_or_altered():
    body = _body(FORWARD)
    assert re.findall(r"INSERT INTO (public\.\w+)", body) == ["public.contact_messages"]
    assert not re.search(r"\b(UPDATE\s+public\.|DELETE\s+FROM|ALTER\s+TABLE\s+public\.(?!contact_messages))", body)
    assert "ENABLE ROW LEVEL SECURITY" in body and "CREATE POLICY" not in body


def test_rollback_locks_and_checks_for_data_before_any_drop():
    rollback = _body(ROLLBACK)
    assert rollback.index("LOCK TABLE public.contact_messages IN ACCESS EXCLUSIVE MODE") < rollback.index(
        "RAISE EXCEPTION") < rollback.index("DROP FUNCTION")


def test_rollback_drops_the_function_before_the_table():
    rollback = _body(ROLLBACK)
    assert rollback.index("DROP FUNCTION IF EXISTS public.fn_contact_submit") < rollback.index(
        "DROP TABLE IF EXISTS public.contact_messages")


# ── PostgreSQL ──────────────────────────────────────────────────────────────

def _url() -> str:
    url = os.environ.get("TEST_PG_URL")
    if not url:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("TEST_PG_URL is required")
        pytest.skip("Disposable TEST_PG_URL is not configured")
    target = urlsplit(url)
    assert target.hostname in {"127.0.0.1", "localhost", "::1"}
    assert target.path == "/postgres" or target.path.lstrip("/").startswith("aver_")
    return url


class Harness:
    def __init__(self, con: asyncpg.Connection, schema: str):
        self.con, self.schema = con, schema
        self.extra: list[asyncpg.Connection] = []

    def sql(self, text: str) -> str:
        return text.replace("public.", f"{self.schema}.")

    async def connect(self) -> asyncpg.Connection:
        other = await asyncpg.connect(_url())
        await other.execute(f"SET search_path = {self.schema}, pg_catalog")
        self.extra.append(other)
        return other

    async def submit(self, email="khach@example.test", ip="ip-a", user=None, topic="enrollment", body=BODY, con=None):
        con = con or self.con
        raw = await con.fetchval(
            "SELECT fn_contact_submit($1, $2, $3, $4, $5, $6)::text", "Minh Anh", email, topic, body, user, ip)
        import json
        return json.loads(raw)

    async def count(self):
        return await self.con.fetchval("SELECT count(*) FROM contact_messages")

    async def age(self, minutes: int, where="true"):
        await self.con.execute(
            f"UPDATE contact_messages SET created_at = created_at - make_interval(mins => {minutes}) WHERE {where}")


@pytest_asyncio.fixture
async def pg():
    con = await asyncpg.connect(_url())
    schema = "contact_" + uuid4().hex
    harness = Harness(con, schema)
    try:
        for role in ("anon", "authenticated", "service_role"):
            await con.execute(f"DO $$ BEGIN CREATE ROLE {role}; EXCEPTION WHEN duplicate_object THEN NULL; END $$")
        await con.execute(f"CREATE SCHEMA {schema}; SET search_path = {schema}, pg_catalog;" + PRE)
        await con.execute(f"GRANT USAGE ON SCHEMA {schema} TO anon, authenticated, service_role")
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
async def test_rls_on_and_only_service_role_executes(pg):
    table = f"{pg.schema}.contact_messages"
    assert await pg.con.fetchval(f"SELECT relrowsecurity FROM pg_class WHERE oid = '{table}'::regclass")
    for role in ("anon", "authenticated"):
        assert not await pg.con.fetchval(f"SELECT has_table_privilege('{role}', '{table}', 'SELECT')")
    assert await pg.con.fetchval(f"SELECT has_table_privilege('service_role', '{table}', 'SELECT')")
    for privilege in ("INSERT", "UPDATE", "DELETE"):
        assert not await pg.con.fetchval(f"SELECT has_table_privilege('service_role', '{table}', '{privilege}')")
    regproc = f"{pg.schema}.{SIGNATURE}"
    assert await pg.con.fetchval(f"SELECT has_function_privilege('service_role', '{regproc}', 'EXECUTE')")
    for role in ("anon", "authenticated"):
        assert not await pg.con.fetchval(f"SELECT has_function_privilege('{role}', '{regproc}', 'EXECUTE')")
    # A client can neither send through the function nor read what others sent.
    insert_sql = (
        "INSERT INTO contact_messages (name, email, topic, body, ip_hash) "
        "VALUES ('x', 'a@b.test', 'other', 'xxxxxxxxxx', 'h')"
    )
    for role in ("anon", "authenticated"):
        await pg.con.execute(f"SET ROLE {role}")
        try:
            with pytest.raises(asyncpg.InsufficientPrivilegeError):
                await pg.submit()
            for sql in ("SELECT * FROM contact_messages", insert_sql,
                        "UPDATE contact_messages SET status = 'resolved'",
                        "DELETE FROM contact_messages"):
                with pytest.raises(asyncpg.InsufficientPrivilegeError):
                    await pg.con.execute(sql)
        finally:
            await pg.con.execute("RESET ROLE")


@pytest.mark.asyncio
async def test_a_send_stores_one_row_with_new_status_and_returns_no_row_data(pg):
    user = uuid4()
    await pg.con.execute("INSERT INTO users (id, email) VALUES ($1, 'u@example.test')", user)
    assert await pg.submit(user=user, topic="account") == {"allowed": True, "retry_after_s": 0}
    row = await pg.con.fetchrow("SELECT * FROM contact_messages")
    assert (row["name"], row["email"], row["topic"], row["body"], row["user_id"], row["ip_hash"], row["status"]) == (
        "Minh Anh", "khach@example.test", "account", BODY, user, "ip-a", "new")
    assert row["resolved_at"] is None
    await pg.con.execute("DELETE FROM users WHERE id = $1", user)
    assert await pg.con.fetchval("SELECT user_id FROM contact_messages") is None  # ON DELETE SET NULL


@pytest.mark.asyncio
@pytest.mark.parametrize("column,value", [
    ("topic", "billing"), ("body", "ngắn"), ("body", "x" * 4001), ("name", ""), ("name", "n" * 121),
    ("email", "no-at-sign"), ("email", "a" * 250 + "@ex.test"),
])
async def test_the_table_refuses_what_the_route_would_refuse(pg, column, value):
    values = {"name": "Minh Anh", "email": "khach@example.test", "topic": "other", "body": BODY, column: value}
    with pytest.raises(asyncpg.CheckViolationError):
        await pg.con.fetchval(
            "SELECT fn_contact_submit($1, $2, $3, $4, NULL, 'ip-x')::text",
            values["name"], values["email"], values["topic"], values["body"])
    assert await pg.count() == 0


@pytest.mark.asyncio
async def test_fourth_send_in_an_hour_from_one_ip_is_refused_and_writes_nothing(pg):
    for i in range(3):
        assert (await pg.submit(email=f"a{i}@example.test"))["allowed"]
    refused = await pg.submit(email="a9@example.test")
    assert refused["allowed"] is False and 1 <= refused["retry_after_s"] <= 3600
    assert await pg.count() == 3
    assert (await pg.submit(email="a9@example.test", ip="ip-b"))["allowed"]  # another IP is unaffected
    await pg.age(61, "ip_hash = 'ip-a'")  # the window slides
    assert (await pg.submit(email="a8@example.test"))["allowed"]


@pytest.mark.asyncio
async def test_retry_after_counts_down_to_when_the_oldest_slot_frees(pg):
    for i in range(3):
        await pg.submit(email=f"a{i}@example.test")
    await pg.age(50)
    refused = await pg.submit(email="z@example.test")
    assert refused["allowed"] is False and 500 <= refused["retry_after_s"] <= 610


@pytest.mark.asyncio
async def test_sixth_send_in_a_day_to_one_address_is_refused_whatever_the_case_or_ip(pg):
    for i in range(5):
        assert (await pg.submit(email="Khach@Example.test" if i % 2 else "khach@example.test", ip=f"ip-{i}"))["allowed"]
    refused = await pg.submit(email="KHACH@example.test", ip="ip-new")
    assert refused["allowed"] is False and 1 <= refused["retry_after_s"] <= 86400
    assert await pg.count() == 5
    await pg.age(24 * 60 + 1)
    assert (await pg.submit(email="khach@example.test", ip="ip-new"))["allowed"]


@pytest.mark.asyncio
async def test_an_unknown_ip_is_limited_by_the_address_only(pg):
    for _ in range(5):
        assert (await pg.submit(ip=None))["allowed"]
    assert (await pg.submit(ip=None))["allowed"] is False
    assert (await pg.submit(email="other@example.test", ip=None))["allowed"]


@pytest.mark.asyncio
async def test_concurrent_bursts_cannot_beat_the_limit(pg):
    cons = [await pg.connect() for _ in range(8)]
    results = await asyncio.gather(*[
        pg.submit(email=f"burst{i}@example.test", ip="ip-burst", con=con) for i, con in enumerate(cons)])
    assert sum(r["allowed"] for r in results) == 3
    assert await pg.count() == 3
    same = await asyncio.gather(*[
        pg.submit(email="same@example.test", ip=f"ip-{i}", con=con) for i, con in enumerate(cons)])
    assert sum(r["allowed"] for r in same) == 5
    assert await pg.count() == 8


@pytest.mark.asyncio
async def test_requires_read_committed_and_an_address(pg):
    with pytest.raises(asyncpg.NullValueNotAllowedError, match="contact_email_required"):
        await pg.con.fetchval("SELECT fn_contact_submit('n', '', 'other', $1, NULL, 'ip')::text", BODY)
    tx = pg.con.transaction(isolation="repeatable_read")
    await tx.start()
    try:
        with pytest.raises(asyncpg.RaiseError, match="read_committed"):
            await pg.submit()
    finally:
        await tx.rollback()


@pytest.mark.asyncio
async def test_site_wide_ceiling_stops_many_addresses_and_networks(pg):
    await pg.con.execute(
        "INSERT INTO contact_messages (name, email, topic, body, ip_hash) "
        "SELECT 'n', 'u' || g || '@example.test', 'other', 'xxxxxxxxxx', 'ip-' || g FROM generate_series(1, 300) g")
    verdict = await pg.submit(email="new@example.test", ip="ip-fresh")
    assert verdict["allowed"] is False and verdict["retry_after_s"] >= 1
    assert await pg.count() == 300
    await pg.age(61)
    assert (await pg.submit(email="new@example.test", ip="ip-fresh"))["allowed"] is True


@pytest.mark.asyncio
async def test_a_signed_in_sender_without_a_users_row_is_stored_as_anonymous(pg):
    assert (await pg.submit(user=uuid4()))["allowed"] is True
    assert await pg.con.fetchval("SELECT user_id FROM contact_messages") is None


@pytest.mark.asyncio
async def test_rollback_keeps_stored_messages_and_the_function(pg):
    await pg.submit()
    with pytest.raises(asyncpg.RaiseError, match="still holds messages"):
        await pg.con.execute(pg.sql(ROLLBACK))
    await pg.con.execute("ROLLBACK")  # the script's own BEGIN is left aborted by the refusal
    assert await pg.con.fetchval("SELECT count(*) FROM contact_messages") == 1
    assert await pg.con.fetchval(
        "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
        "WHERE n.nspname = $1 AND p.proname = 'fn_contact_submit'", pg.schema) == 1


@pytest.mark.asyncio
async def test_rollback_removes_the_function_and_the_table_when_nothing_is_stored(pg):
    await pg.con.execute(pg.sql(ROLLBACK))
    assert await pg.con.fetchval(f"SELECT to_regclass('{pg.schema}.contact_messages')") is None
    assert await pg.con.fetchval(
        "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
        "WHERE n.nspname = $1 AND p.proname = 'fn_contact_submit'", pg.schema) == 0
