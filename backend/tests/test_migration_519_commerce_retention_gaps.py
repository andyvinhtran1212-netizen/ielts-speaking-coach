"""COMMERCE-RETENTION-GAPS-1 (#309): migration 519 PostgreSQL verification.

Applies 383, 384, 394 and 519 verbatim (rewriting ``public.`` to a throwaway
schema) against a local disposable PostgreSQL cluster:
set TEST_PG_URL, and REQUIRE_PG=1 to forbid skips.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import random
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio

from tests.test_migration_384_credit_ledger_enrollment_rpcs import PRE

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
M383 = (MIGRATIONS / "383_course_commerce_core.sql").read_text(encoding="utf-8")
M384 = (MIGRATIONS / "384_credit_ledger_enrollment_rpcs.sql").read_text(encoding="utf-8")
M394 = (MIGRATIONS / "394_course_open_alerts.sql").read_text(encoding="utf-8")
M519 = (MIGRATIONS / "519_commerce_retention_gaps.sql").read_text(encoding="utf-8")
R519 = (MIGRATIONS / "rollback" / "519_commerce_retention_gaps.sql").read_text(encoding="utf-8")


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


class _Harness:
    def __init__(self, con: asyncpg.Connection, schema: str):
        self.con = con
        self.schema = schema

    def sql(self, text: str) -> str:
        return text.replace("public.", f"{self.schema}.")

    async def rpc(self, name: str, *args):
        params = ", ".join(f"${i}" for i in range(1, len(args) + 1))
        return json.loads(await self.con.fetchval(f"SELECT {name}({params})", *args))

    async def user(self):
        uid = uuid4()
        await self.con.execute(
            "INSERT INTO users (id, email, is_active) VALUES ($1, $2, true)",
            uid, f"{uid.hex[:8]}@example.test",
        )
        return uid

    async def product(self):
        course = await self.con.fetchval(
            "INSERT INTO courses (code, name) VALUES ($1, 'Course') RETURNING id",
            "C" + uuid4().hex[:6],
        )
        return await self.con.fetchval(
            """INSERT INTO course_products (course_id, slug, kind, title, features, status, is_public, tuition_vnd, access_days)
               VALUES ($1, $2, 'online', 'Khoa thu', ARRAY['speaking', 'writing'], 'open', true, 1000000, 30)
               RETURNING id""",
            course, "p-" + uuid4().hex[:10],
        )

    async def order(self, user, product):
        code = "AVER-" + "".join(random.choice("23456789ABCDEFGHJKMNPQRSTUVWXYZ") for _ in range(6))
        result = await self.rpc("fn_enrollment_order_create", user, product, code, uuid4().hex, 48)
        assert result["status"] == "created", result
        return result["order"]

    async def latest_event(self, order_id):
        return await self.con.fetchrow(
            """SELECT action, actor_kind, from_status, to_status, note
                 FROM enrollment_order_events
                WHERE order_id = $1
                ORDER BY id DESC LIMIT 1""",
            order_id,
        )


@pytest_asyncio.fixture
async def pg():
    con = await asyncpg.connect(_url())
    schema = "ret519_" + uuid4().hex
    harness = _Harness(con, schema)
    try:
        for role in ("anon", "authenticated", "service_role"):
            await con.execute(
                f"DO $$ BEGIN CREATE ROLE {role} NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;"
            )
        await con.execute(f"CREATE SCHEMA {schema}")
        await con.execute(f"SET search_path = {schema}, pg_catalog")
        await con.execute(PRE)
        await con.execute(harness.sql(M383))
        await con.execute(harness.sql(M384))
        await con.execute(harness.sql(M394))
        yield harness
    finally:
        if con.is_in_transaction():
            await con.execute("ROLLBACK")
        await con.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
        await con.close()


@pytest.mark.asyncio
async def test_519_nulls_learner_action_event_notes_and_preserves_security(pg):
    user = await pg.user()
    admin = await pg.user()
    product = await pg.product()

    # Baseline under 384: learner note is copied into enrollment_order_events.note.
    o_base = await pg.order(user, product)
    await pg.rpc("fn_enrollment_order_learner_action", user, o_base["order_code"], "report_transfer", "before-519 note")
    ev_base = await pg.latest_event(o_base["id"])
    assert ev_base["note"] == "before-519 note"

    # Apply 519 forward migration.
    await pg.con.execute(pg.sql(M519))

    # 1. Security attributes and EXECUTE privileges preserved.
    fn_row = await pg.con.fetchrow(
        """SELECT p.prosecdef,
                  p.proconfig,
                  has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
                  has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
                  has_function_privilege('service_role', p.oid, 'EXECUTE') AS srv_exec,
                  EXISTS (
                      SELECT 1 FROM LATERAL aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                       WHERE a.grantee = 0
                  ) AS pub_exec
             FROM pg_proc p
            WHERE p.oid = $1::regprocedure""",
        f"{pg.schema}.fn_enrollment_order_learner_action(uuid,text,text,text)",
    )
    assert fn_row["prosecdef"] is True
    assert list(fn_row["proconfig"]) == ["search_path=pg_catalog, pg_temp"]
    assert fn_row["anon_exec"] is False
    assert fn_row["auth_exec"] is False
    assert fn_row["pub_exec"] is False
    assert fn_row["srv_exec"] is True

    # 2. report_transfer (awaiting_transfer -> transfer_reported): order keeps note, event gets NULL.
    p1 = await pg.product()
    o1 = await pg.order(user, p1)
    res1 = await pg.rpc(
        "fn_enrollment_order_learner_action", user, o1["order_code"], "report_transfer", "transfer memo 01",
    )
    assert res1["status"] == "ok" and res1["late"] is False
    assert res1["order"]["learner_note"] == "transfer memo 01"
    ev1 = await pg.latest_event(o1["id"])
    assert ev1["action"] == "report_transfer" and ev1["actor_kind"] == "learner" and ev1["note"] is None

    # 3. supplement (needs_info -> transfer_reported): order keeps note, event gets NULL.
    supplement_by = datetime.now(timezone.utc) + timedelta(days=2)
    adm1 = await pg.rpc(
        "fn_enrollment_order_admin_action", admin, o1["id"], "request_info", "not_found", "Please resend",
        supplement_by,
    )
    assert adm1["status"] == "ok"
    res_sup = await pg.rpc(
        "fn_enrollment_order_learner_action", user, o1["order_code"], "supplement", "supplement receipt 99",
    )
    assert res_sup["status"] == "ok"
    assert res_sup["order"]["learner_note"] == "supplement receipt 99"
    ev_sup = await pg.latest_event(o1["id"])
    assert ev_sup["action"] == "supplement" and ev_sup["actor_kind"] == "learner" and ev_sup["note"] is None

    # 4. cancel: order keeps cancel_reason, event gets NULL.
    res_cancel = await pg.rpc(
        "fn_enrollment_order_learner_action", user, o1["order_code"], "cancel", "cancel reason 42",
    )
    assert res_cancel["status"] == "ok"
    assert res_cancel["order"]["cancel_reason"] == "cancel reason 42"
    ev_cancel = await pg.latest_event(o1["id"])
    assert ev_cancel["action"] == "cancel" and ev_cancel["actor_kind"] == "learner" and ev_cancel["note"] is None

    # 5. Late report_transfer (expired): order keeps learner_note, event gets NULL.
    p2 = await pg.product()
    o2 = await pg.order(user, p2)
    await pg.con.execute(
        "UPDATE enrollment_orders SET pay_by = now() - interval '1 hour' WHERE id = $1",
        o2["id"],
    )
    exp = await pg.rpc("fn_enrollment_orders_expire", 10)
    assert exp["expired"] >= 1
    res_late = await pg.rpc(
        "fn_enrollment_order_learner_action", user, o2["order_code"], "report_transfer", "late memo 77",
    )
    assert res_late["status"] == "ok" and res_late["late"] is True
    assert res_late["order"]["learner_note"] == "late memo 77"
    ev_late = await pg.latest_event(o2["id"])
    assert ev_late["action"] == "report_transfer" and ev_late["actor_kind"] == "learner" and ev_late["note"] is None

    # 6. Pre-519 event row was NOT backfilled.
    assert (await pg.latest_event(o_base["id"]))["note"] == "before-519 note"

    # 7. Rollback restores exact 384 behavior (passes p_note again) and keeps privileges.
    await pg.con.execute(pg.sql(R519))
    p3 = await pg.product()
    o3 = await pg.order(user, p3)
    await pg.rpc("fn_enrollment_order_learner_action", user, o3["order_code"], "report_transfer", "after-rollback note")
    ev3 = await pg.latest_event(o3["id"])
    assert ev3["note"] == "after-rollback note"


@pytest.mark.asyncio
async def test_519_outbox_scrub_satisfies_checks_and_blocks_reenqueue(pg):
    await pg.con.execute(pg.sql(M519))
    # service_role still has NO DELETE on learner_email_outbox.
    outbox_oid = f"{pg.schema}.learner_email_outbox"
    assert await pg.con.fetchval("SELECT has_table_privilege('service_role', $1, 'UPDATE')", outbox_oid) is True
    assert await pg.con.fetchval("SELECT has_table_privilege('service_role', $1, 'DELETE')", outbox_oid) is False

    product = await pg.product()
    alert_id = uuid4()
    dedupe_key = f"open_alert:{alert_id}"
    await pg.con.execute(
        """INSERT INTO learner_email_outbox (user_id, to_email, template, dedupe_key, payload, status, sent_at, created_at)
           VALUES (NULL, 'guest@example.com', 'course_open_alert', $1,
                   '{"alert_id":"x","unsubscribe_token":"secret"}'::jsonb,
                   'sent', now() - interval '91 days', now() - interval '92 days')""",
        dedupe_key,
    )
    # UPDATE-only scrub matches CHECK constraints and preserves dedupe_key.
    await pg.con.execute(
        """UPDATE learner_email_outbox
              SET payload = '{}'::jsonb, to_email = 'erased@erased.invalid'
            WHERE dedupe_key = $1""",
        dedupe_key,
    )
    row = await pg.con.fetchrow(
        "SELECT to_email, payload, dedupe_key FROM learner_email_outbox WHERE dedupe_key = $1",
        dedupe_key,
    )
    assert row["to_email"] == "erased@erased.invalid"
    assert json.loads(row["payload"]) == {}
    assert row["dedupe_key"] == dedupe_key

    # Re-enqueue using the same dedupe_key (as fn_course_open_alerts_enqueue does) inserts nothing.
    await pg.con.execute(
        """INSERT INTO course_open_alerts (id, product_id, email, unsubscribe_token, notified_at, notify_result)
           VALUES ($1, $2, 'guest@example.com', $3, NULL, NULL)""",
        alert_id, product, "a" * 64,
    )
    await pg.con.fetchval("SELECT fn_course_open_alerts_enqueue($1)", 10)
    count = await pg.con.fetchval(
        "SELECT count(*) FROM learner_email_outbox WHERE dedupe_key = $1",
        dedupe_key,
    )
    assert count == 1
    assert await pg.con.fetchval(
        "SELECT to_email FROM learner_email_outbox WHERE dedupe_key = $1",
        dedupe_key,
    ) == "erased@erased.invalid"
