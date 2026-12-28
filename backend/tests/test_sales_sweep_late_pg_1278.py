"""1278 · SALES-SWEEP-LATE-MAP-1 (D-1674) — real PostgreSQL verification suite.

Applied migrations inside a throwaway schema (recorded per 1278-ket-luan-bang.md A.5):
    383_course_commerce_core.sql
    384_credit_ledger_enrollment_rpcs.sql
    385_credit_lifecycle.sql
    394_course_open_alerts.sql
    503_credit_attempt_settle.sql
    511_access_code_one_live_grant_per_course.sql
    518_entitlement_end_of_day_vn.sql

One-line run command on a local disposable Postgres cluster (NO real mail, NO real keys,
ACCOUNT_ERASURE_ENABLED=false, LEARNER_OUTBOX_RETENTION_DAYS unset):

    cd backend && TEST_PG_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres REQUIRE_PG=1 ACCOUNT_ERASURE_ENABLED=false python -m pytest tests/test_sales_sweep_late_pg_1278.py -v

Break-code verification (1278-ket-luan-bang.md A.3–A.4 — run ONLY on a disposable test DB):
  - Step 1: drop entire ``FOR UPDATE SKIP LOCKED`` from ``fn_enrollment_orders_expire``, hold run 1
    uncommitted until run 2 reads → expect 2 ``expire`` rows in ``enrollment_order_events``.
  - Step 2: drop ``FOR UPDATE SKIP LOCKED`` + ``NOT EXISTS`` AND ``UNIQUE(dedupe_key)`` +
    ``ON CONFLICT`` from ``fn_enrollment_order_pay_reminders`` → expect 2 outbox rows.
  - Step 3: drop entire ``FOR UPDATE SKIP LOCKED`` from ``fn_credit_expire_reservations``, hold
    run 1 uncommitted until run 2 reads → run 2 raises ``credit_reservation_immutable``
    and rolls back (exit code / exception is the red signal; DB remains intact).
  - Step 5: drop ``FOR UPDATE OF a SKIP LOCKED`` AND ``UNIQUE(dedupe_key)`` + ``ON CONFLICT``
    from ``fn_course_open_alerts_enqueue`` → expect 2 outbox rows.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
from routers import admin_commerce, enrollment, me_access
from scripts import enrollment_sweep as sweep
from services import course_expiry_mail
from services import enrollment_order_counts as eoc
from services import enrollment_orders as eo
from services import entitlements as ent
from services import learner_email as le
from services import owner_alerts
from services import owner_order_digest as digest
from tests._pg_supabase import PgSupabase
from tests.test_migration_384_credit_ledger_enrollment_rpcs import ADMIN, pg  # noqa: F401

APPLIED_MIGRATIONS = (
    "385_credit_lifecycle.sql",
    "394_course_open_alerts.sql",
    "503_credit_attempt_settle.sql",
    "511_access_code_one_live_grant_per_course.sql",
    "518_entitlement_end_of_day_vn.sql",
)
MIGRATIONS_DIR = Path(__file__).resolve().parents[1] / "migrations"
AUTH = {"Authorization": "Bearer learner"}
ADMIN_AUTH = {"Authorization": "Bearer admin"}
VN = timezone(timedelta(hours=7))


@pytest_asyncio.fixture
async def pg_full(pg):  # noqa: F811
    """Extend the 383/384 harness with 385, 394, 503, 511, and 518 verbatim."""
    await pg.con.execute("ALTER TABLE users ADD COLUMN IF NOT EXISTS display_name text")
    await pg.con.execute(
        "ALTER TABLE access_codes "
        "ADD COLUMN IF NOT EXISTS permissions text[], "
        "ADD COLUMN IF NOT EXISTS session_limit integer, "
        "ADD COLUMN IF NOT EXISTS product_id uuid, "
        "ADD COLUMN IF NOT EXISTS grant_days integer, "
        "ADD COLUMN IF NOT EXISTS grant_credits integer"
    )
    await pg.con.execute(
        "ALTER TABLE writing_essays ADD COLUMN IF NOT EXISTS review_mode text"
    )
    for name in APPLIED_MIGRATIONS:
        sql = (MIGRATIONS_DIR / name).read_text(encoding="utf-8")
        await pg.con.execute(pg.sql(sql))
    assert await pg.con.fetchval(
        f"SELECT to_regprocedure('{pg.schema}.fn_entitlement_end_of_day_vn(timestamptz)') IS NOT NULL"
    )
    yield pg


@pytest.fixture
def wire(monkeypatch):
    def setup(harness, user_id):
        db = PgSupabase(harness.con, asyncio.get_running_loop())
        for mod in (eo, enrollment, admin_commerce, le, ent, me_access, course_expiry_mail):
            monkeypatch.setattr(mod, "supabase_admin", db)
        monkeypatch.setattr(eo.runtime_flags, "is_enabled_strict", lambda key, default=False: True)
        monkeypatch.setattr(sweep.settings, "ACCOUNT_ERASURE_ENABLED", False)
        monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", None)
        monkeypatch.setattr(sweep.settings, "CREDIT_CARRY_PERCENT", 100)
        monkeypatch.setattr(sweep.settings, "CREDIT_CARRY_VALID_DAYS", 60)

        async def learner(authorization):
            if authorization != AUTH["Authorization"]:
                raise HTTPException(401, "Invalid token")
            return {
                "id": str(user_id),
                "email": "learner@example.invalid",
                "email_confirmed_at": "2026-11-01T00:00:00Z",
            }

        async def admin(authorization):
            return {"id": str(ADMIN)}

        for mod in (enrollment, me_access):
            monkeypatch.setattr(mod, "get_supabase_user", AsyncMock(side_effect=learner))
        monkeypatch.setattr(admin_commerce, "require_admin", AsyncMock(side_effect=admin))
        s = eo.settings
        for key, val in (
            ("ENROLLMENT_PAY_HOURS", 48),
            ("ENROLL_BANK_BIN", "970436"),
            ("ENROLL_BANK_NAME", "VCB"),
            ("ENROLL_BANK_ACCOUNT_NO", "000011112222"),
            ("ENROLL_BANK_ACCOUNT_NAME", "AVER TEST"),
            ("LEARNER_EMAIL_FROM", "no-reply@example.invalid"),
            ("LEARNER_EMAIL_REPLY_TO", "support@example.invalid"),
            ("PUBLIC_SITE_URL", "https://staging.example.invalid"),
        ):
            monkeypatch.setattr(s, key, val)
        monkeypatch.setenv("RESEND_API_KEY", "re_fake_1278")
        return db

    return setup


async def _call(client, method, path, **kw):
    return await asyncio.to_thread(getattr(client, method), path, **kw)


@pytest.mark.asyncio
async def test_late_sweep_order_overdue_and_learner_report_timing(pg_full, wire):
    user_a = await pg_full.user(active=False)
    user_b = await pg_full.user(active=False)
    product = await pg_full.product(ai_credits=20, access_days=60)
    db = wire(pg_full, user_a)
    client = TestClient(main.app)

    # Order A: overdue before sweep, learner reports BEFORE sweep -> becomes transfer_reported.
    created_a = await pg_full.rpc("fn_enrollment_order_create", user_a, product, "AVER-AA2345", "req-a-0001", 24)
    code_a = created_a["order"]["order_code"]
    # Order B: overdue before sweep, learner reports AFTER sweep -> expired + late_transfer_reported_at.
    created_b = await pg_full.rpc("fn_enrollment_order_create", user_b, product, "AVER-BB2345", "req-b-0001", 24)
    code_b = created_b["order"]["order_code"]
    await pg_full.con.execute(
        "UPDATE enrollment_orders SET pay_by = now() - interval '3 hours' WHERE order_code IN ($1, $2)",
        code_a, code_b,
    )

    # Before sweep: order page still returns awaiting_transfer + transfer instructions.
    before = await _call(client, "get", f"/api/enrollment-orders/{code_a}", headers=AUTH)
    assert before.status_code == 200
    assert before.json()["order"]["status"] == "awaiting_transfer"
    assert before.json()["order"]["transfer"] is not None
    assert await asyncio.to_thread(eoc.count_orders_overdue, db, datetime.now(timezone.utc)) == 2

    # Learner A reports BEFORE sweep.
    rep_a = await pg_full.rpc("fn_enrollment_order_learner_action", user_a, code_a, "report_transfer", "before sweep")
    assert rep_a["status"] == "ok" and rep_a["late"] is False
    assert rep_a["order"]["status"] == "transfer_reported"

    # Run expire_orders step.
    expired = await pg_full.rpc("fn_enrollment_orders_expire", 500)
    assert expired["expired"] == 1
    assert await pg_full.con.fetchval("SELECT status FROM enrollment_orders WHERE order_code = $1", code_a) == "transfer_reported"
    assert await pg_full.con.fetchval("SELECT status FROM enrollment_orders WHERE order_code = $1", code_b) == "expired"

    # Learner B reports AFTER sweep -> stays expired with late_transfer_reported_at set.
    rep_b = await pg_full.rpc("fn_enrollment_order_learner_action", user_b, code_b, "report_transfer", "after sweep")
    assert rep_b["status"] == "ok" and rep_b["late"] is True
    assert rep_b["order"]["status"] == "expired"
    assert rep_b["order"]["late_transfer_reported_at"] is not None
    assert await asyncio.to_thread(eoc.count_expired_late_reported, db) == 1


@pytest.mark.asyncio
async def test_late_sweep_credits_hold_cost_and_carry_over_gate(pg_full, wire):
    user = await pg_full.user(active=True)
    product = await pg_full.product(ai_credits=10, access_days=30, credit_valid_days=30)
    ent_old = await pg_full.entitlement(
        user, product, credits=10,
        starts=datetime.now(timezone.utc) - timedelta(days=35),
        days=30, credits_days=30, source="enrollment_order",
    )
    # Create an open reservation (column is ``cost``, NOT ``amount`` — 1278-ket-luan-bang.md A.1).
    res_id = await pg_full.con.fetchval(
        """INSERT INTO credit_reservations
               (user_id, entitlement_id, feature, cost, request_key, status, expires_at)
           VALUES ($1, $2, 'writing_grading', 2, 'req-hold-1278', 'open', now() - interval '3 hours')
           RETURNING id""",
        user, ent_old,
    )
    await pg_full.con.execute(
        "INSERT INTO credit_ledger (user_id, entitlement_id, reservation_id, delta, reason, idempotency_key) "
        "VALUES ($1, $2, $3, -2, 'reserve', $4)",
        user, ent_old, res_id, f"res:{res_id}:reserve",
    )
    wire(pg_full, user)

    # While hold is open, step 4 MUST skip closing ent_old.
    before = await pg_full.rpc("fn_credit_expire_entitlements", None, 500, 100, 60)
    assert before["closed"] == 0
    assert await pg_full.con.fetchval("SELECT credits_closed_at FROM entitlements WHERE id = $1", ent_old) is None

    # Step 3 releases the expired hold (cost = 2).
    rel = await pg_full.rpc("fn_credit_expire_reservations", 500)
    assert rel["expired"] == 1
    assert await pg_full.con.fetchval("SELECT cost FROM credit_reservations WHERE id = $1", res_id) == 2
    assert await pg_full.con.fetchval("SELECT status FROM credit_reservations WHERE id = $1", res_id) == "expired"

    # Now step 4 closes ent_old cleanly.
    after = await pg_full.rpc("fn_credit_expire_entitlements", None, 500, 100, 60)
    assert after["closed"] == 1
    assert await pg_full.con.fetchval("SELECT credits_closed_at FROM entitlements WHERE id = $1", ent_old) is not None


@pytest.mark.asyncio
async def test_backlog_batch_caps_orders_500_open_alerts_200_mail_50(pg_full, wire):
    product = await pg_full.product(ai_credits=10, access_days=30, status="open", is_public=True)
    # 505 overdue orders -> first sweep closes 500, second closes 5. One learner
    # each: a learner can only have one open order per product.
    users = [await pg_full.user(active=True) for _ in range(505)]
    user = users[0]
    alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
    rows = [
        (
            "AVER-" + "".join(alphabet[(i // (31**p)) % 31] for p in range(6)),
            users[i], product, "awaiting_transfer", 100000, 30, 10, "Khoá thử", f"bulk-req-{i:04d}",
            datetime.now(timezone.utc) - timedelta(hours=2, seconds=i),
        )
        for i in range(505)
    ]
    await pg_full.con.executemany(
        """INSERT INTO enrollment_orders
               (order_code, user_id, product_id, status, tuition_vnd, access_days, ai_credits,
                product_title, request_key, pay_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)""",
        rows,
    )
    assert (await pg_full.rpc("fn_enrollment_orders_expire", sweep.BATCH))["expired"] == 500
    assert (await pg_full.rpc("fn_enrollment_orders_expire", sweep.BATCH))["expired"] == 5

    # 205 open alerts -> first sweep queues 200, second queues 5.
    alerts = [
        (product, f"wait{i}@example.invalid", f"{i:064x}")
        for i in range(205)
    ]
    await pg_full.con.executemany(
        "INSERT INTO course_open_alerts (product_id, email, unsubscribe_token) VALUES ($1,$2,$3)",
        alerts,
    )
    assert await pg_full.con.fetchval("SELECT fn_course_open_alerts_enqueue($1)", sweep.OPEN_ALERT_BATCH) == 200
    assert await pg_full.con.fetchval("SELECT fn_course_open_alerts_enqueue($1)", sweep.OPEN_ALERT_BATCH) == 5

    # Dispatch takes at most MAIL_BATCH (50) rows per run.
    wire(pg_full, user)
    sent_keys = []

    def fake_resend(request):
        sent_keys.append(request.headers.get("Idempotency-Key"))
        return httpx.Response(200, json={"id": "re_ok"})

    async def run_dispatch():
        async with httpx.AsyncClient(transport=httpx.MockTransport(fake_resend)) as http:
            return await le.dispatch_due(sweep.MAIL_BATCH, client=http)

    summary = await asyncio.to_thread(asyncio.run, run_dispatch())
    assert summary.due == 50
    assert summary.sent == 50
    assert len(sent_keys) == 50


@pytest.mark.asyncio
async def test_dispatch_crash_idempotency_key_and_attempt5_and_409(pg_full, wire):
    user = await pg_full.user(active=True)
    product = await pg_full.product(ai_credits=10, access_days=30)
    db = wire(pg_full, user)
    # Row 1: crashed after attempt 1 accepted by Resend -> still pending with attempts=1.
    row1 = await pg_full.con.fetchval(
        """INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, attempts, next_attempt_at)
           VALUES ($1, 'order_confirmed', 'order:r1:confirmed', $2::jsonb, 1, now() - interval '1 minute')
           RETURNING id""",
        user, json.dumps({
            "order_id": str(uuid4()), "order_code": "AVER-AA2222", "product_title": "Khoá thử",
            "starts_at": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(),
            "expires_at": (datetime.now(timezone.utc) + timedelta(days=30)).isoformat(),
            "ai_credits": 10,
        }),
    )
    # Row 2: crashed at MAX_ATTEMPTS (5) -> settle_unclaimed failed/attempts_exhausted, 0 send.
    row2 = await pg_full.con.fetchval(
        """INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, attempts, next_attempt_at)
           VALUES ($1, 'order_confirmed', 'order:r2:confirmed', $2::jsonb, 5, now() - interval '1 minute')
           RETURNING id""",
        user, json.dumps({
            "order_id": str(uuid4()), "order_code": "AVER-BB2222", "product_title": "Khoá thử",
            "starts_at": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(),
            "expires_at": (datetime.now(timezone.utc) + timedelta(days=30)).isoformat(),
            "ai_credits": 10,
        }),
    )
    # Row 3: Resend returns 409 invalid_idempotent_request (payload drift inside 24h).
    row3 = await pg_full.con.fetchval(
        """INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, attempts, next_attempt_at)
           VALUES ($1, 'order_confirmed', 'order:r3:confirmed', $2::jsonb, 4, now() - interval '1 minute')
           RETURNING id""",
        user, json.dumps({
            "order_id": str(uuid4()), "order_code": "AVER-CC2222", "product_title": "Khoá thử",
            "starts_at": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(),
            "expires_at": (datetime.now(timezone.utc) + timedelta(days=30)).isoformat(),
            "ai_credits": 10,
        }),
    )

    seen = []

    def fake_resend(request):
        key = request.headers.get("Idempotency-Key")
        seen.append(key)
        if key == str(row3):
            return httpx.Response(409, json={"name": "invalid_idempotent_request", "message": "drift"})
        return httpx.Response(200, json={"id": "re_ok"})

    async def run_dispatch():
        async with httpx.AsyncClient(transport=httpx.MockTransport(fake_resend)) as http:
            return await le.dispatch_due(50, client=http)

    summary = await asyncio.to_thread(asyncio.run, run_dispatch())
    assert str(row1) in seen
    assert str(row2) not in seen  # attempt 5 never resends
    assert str(row3) in seen
    assert summary.sent == 1 and summary.failed == 2
    assert await pg_full.con.fetchval("SELECT status FROM learner_email_outbox WHERE id = $1", row1) == "sent"
    assert await pg_full.con.fetchval("SELECT last_error_code FROM learner_email_outbox WHERE id = $1", row2) == "attempts_exhausted"
    assert await pg_full.con.fetchval("SELECT status FROM learner_email_outbox WHERE id = $1", row3) == "failed"
    assert await asyncio.to_thread(eoc.count_emails_stuck, db, datetime.now(timezone.utc), include_skipped=False) >= 2


@pytest.mark.asyncio
async def test_course_expiring_mid_loop_resume_no_duplicates(pg_full, wire):
    user1 = await pg_full.user(active=True)
    user2 = await pg_full.user(active=True)
    product = await pg_full.product(kind="online", ai_credits=10, access_days=30)
    now = datetime.now(timezone.utc)
    ent1 = await pg_full.entitlement(user1, product, credits=5, starts=now - timedelta(days=25), days=30)
    await pg_full.entitlement(user2, product, credits=5, starts=now - timedelta(days=25), days=30)
    wire(pg_full, user1)

    # Simulate partial commit of ent1 before process died.
    end1 = await pg_full.con.fetchval("SELECT expires_at FROM entitlements WHERE id = $1", ent1)
    key1 = course_expiry_mail.dedupe_key(str(ent1), end1, "7d")
    await pg_full.con.execute(
        "INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload) "
        "VALUES ($1, 'course_expiring', $2, '{}'::jsonb)",
        user1, key1,
    )
    res = await asyncio.to_thread(course_expiry_mail.enqueue, 500, now)
    assert res.duplicate == 1 and res.queued == 1
    assert await pg_full.con.fetchval("SELECT count(*) FROM learner_email_outbox WHERE template = 'course_expiring'") == 2


@pytest.mark.asyncio
async def test_overlap_two_connections_steps_1_to_5(pg_full):
    user = await pg_full.user(active=True)
    product = await pg_full.product(status="open", is_public=True, ai_credits=10, access_days=30)
    order = await pg_full.rpc("fn_enrollment_order_create", user, product, "AVER-VV2345", "req-ov-0001", 24)
    await pg_full.con.execute(
        "UPDATE enrollment_orders SET pay_by = now() - interval '1 hour' WHERE id = $1::uuid",
        order["order"]["id"],
    )
    # Reminder order still valid and inside reminder window.
    rem = await pg_full.rpc("fn_enrollment_order_create", await pg_full.user(active=True), product, "AVER-RM2345", "req-rm-0001", 24)
    await pg_full.con.execute(
        "UPDATE enrollment_orders SET pay_by = now() + interval '4 hours' WHERE id = $1::uuid",
        rem["order"]["id"],
    )
    # Expired reservation.
    ent_id = await pg_full.entitlement(user, product, credits=10, starts=datetime.now(timezone.utc) - timedelta(days=35), days=30)
    res_id = await pg_full.con.fetchval(
        """INSERT INTO credit_reservations
               (user_id, entitlement_id, feature, cost, request_key, status, expires_at)
           VALUES ($1, $2, 'writing_grading', 1, 'req-ov-hold-1', 'open', now() - interval '1 hour')
           RETURNING id""",
        user, ent_id,
    )
    await pg_full.con.execute(
        "INSERT INTO credit_ledger (user_id, entitlement_id, reservation_id, delta, reason, idempotency_key) "
        "VALUES ($1, $2, $3, -1, 'reserve', $4)",
        user, ent_id, res_id, f"res:{res_id}:reserve",
    )
    # Open alert.
    await pg_full.con.execute(
        "INSERT INTO course_open_alerts (product_id, email, unsubscribe_token) VALUES ($1, $2, $3)",
        product, "overlap@example.invalid", "a" * 64,
    )

    c1 = await pg_full.connect()
    c2 = await pg_full.connect()
    # Two concurrent expire_orders -> total 1 expired, 1 expire event.
    r1, r2 = await asyncio.gather(
        pg_full.rpc("fn_enrollment_orders_expire", 500, con=c1),
        pg_full.rpc("fn_enrollment_orders_expire", 500, con=c2),
    )
    assert r1["expired"] + r2["expired"] == 1
    assert await pg_full.con.fetchval(
        "SELECT count(*) FROM enrollment_order_events WHERE order_id = $1::uuid AND action = 'expire'",
        order["order"]["id"],
    ) == 1

    # Two concurrent pay_reminders -> 1 row (created_at is immutable, so min age is 0 here).
    q1, q2 = await asyncio.gather(
        pg_full.rpc("fn_enrollment_order_pay_reminders", 24, 0, 500, con=c1),
        pg_full.rpc("fn_enrollment_order_pay_reminders", 24, 0, 500, con=c2),
    )
    assert q1["queued"] + q2["queued"] == 1

    # Two concurrent expire_reservations -> 1 release row.
    h1, h2 = await asyncio.gather(
        pg_full.rpc("fn_credit_expire_reservations", 500, con=c1),
        pg_full.rpc("fn_credit_expire_reservations", 500, con=c2),
    )
    assert h1["expired"] + h2["expired"] == 1

    # Two concurrent expire_entitlements -> 1 expire ledger row.
    e1, e2 = await asyncio.gather(
        pg_full.rpc("fn_credit_expire_entitlements", None, 500, 100, 60, con=c1),
        pg_full.rpc("fn_credit_expire_entitlements", None, 500, 100, 60, con=c2),
    )
    assert e1["closed"] + e2["closed"] == 1

    # Two concurrent open_alerts -> 1 outbox row.
    a1, a2 = await asyncio.gather(
        c1.fetchval("SELECT fn_course_open_alerts_enqueue(200)"),
        c2.fetchval("SELECT fn_course_open_alerts_enqueue(200)"),
    )
    assert a1 + a2 == 1
    assert await pg_full.con.fetchval("SELECT count(*) FROM learner_email_outbox WHERE template = 'course_open_alert'") == 1


@pytest.mark.asyncio
async def test_owner_digest_window_and_alert_absent_without_overdue(pg_full, wire):
    user = await pg_full.user(active=True)
    db = wire(pg_full, user)
    # Stuck order email, ZERO overdue orders -> count_orders_overdue == 0 (no "sweep-overdue" banner).
    await pg_full.con.execute(
        """INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, status)
           VALUES ($1, 'order_created', 'order:stuck1:created', '{}'::jsonb, 'failed')""",
        user,
    )
    now_morning = datetime(2026, 1, 10, 8, 30, tzinfo=VN).astimezone(timezone.utc)
    assert await asyncio.to_thread(eoc.count_orders_overdue, db, now_morning) == 0
    assert await asyncio.to_thread(eoc.count_emails_stuck, db, now_morning, include_skipped=False) == 1

    cfg = owner_alerts.TransportConfig(recipients=("owner@example.invalid",), api_key="re_fake", missing=())
    calls = []

    async def fake_send(email, *, config, idempotency_key):
        calls.append((idempotency_key, email.subject, email.text))
        if len(calls) == 1:
            return owner_alerts.SendResult(True)
        return owner_alerts.SendResult(False, "http_409:invalid_idempotent_request")

    # Outside window -> skipped.
    outside = datetime(2026, 1, 10, 12, 0, tzinfo=VN).astimezone(timezone.utc)
    assert await digest.send_if_due(db, now=outside, config=cfg, sender=fake_send) == "outside_window"
    # First inside morning window -> sent with 0 PII.
    assert await digest.send_if_due(db, now=now_morning, config=cfg, sender=fake_send) == "sent"
    # Second inside same window -> Resend 409 already_sent.
    assert await digest.send_if_due(db, now=now_morning, config=cfg, sender=fake_send) == "already_sent"
    assert calls[0][0] == "enrollment-digest-2026-01-10-sang"
    assert "AVER-" not in calls[0][2] and "@" not in calls[0][2]


@pytest.mark.asyncio
async def test_backlog_over_500_steps_2_3_4_6(pg_full, wire):
    """Over 500 due rows at steps 2 (pay_reminders), 3 (expire_reservations),
    4 (expire_entitlements), and 6 (course_expiring): each single pass caps at 500,
    and the second pass clears the remaining 5."""
    product = await pg_full.product(kind="online", status="open", is_public=True, ai_credits=10, access_days=30)
    alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
    now = datetime.now(timezone.utc)

    # Step 2: 505 open orders in reminder window (1 learner per open order).
    users = [await pg_full.user(active=True) for _ in range(505)]
    order_rows = [
        (
            "AVER-" + "".join(alphabet[(i // (31**p)) % 31] for p in range(6)),
            users[i], product, "awaiting_transfer", 100000, 30, 10, "Khoá thử",
            f"rem-bulk-{i:04d}", now + timedelta(hours=4, seconds=i),
        )
        for i in range(505)
    ]
    await pg_full.con.executemany(
        """INSERT INTO enrollment_orders
               (order_code, user_id, product_id, status, tuition_vnd, access_days, ai_credits,
                product_title, request_key, pay_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)""",
        order_rows,
    )
    assert (await pg_full.rpc("fn_enrollment_order_pay_reminders", 24, 0, sweep.BATCH))["queued"] == 500
    assert (await pg_full.rpc("fn_enrollment_order_pay_reminders", 24, 0, sweep.BATCH))["queued"] == 5

    # Step 3: 505 open expired credit reservations (column is ``cost``).
    # Own learner: a later term of the same product would make step 6 skip them.
    holder = await pg_full.user(active=True)
    res_ent = await pg_full.entitlement(holder, product, credits=600, starts=now - timedelta(days=2), days=30)
    res_ids = []
    for i in range(505):
        rid = await pg_full.con.fetchval(
            """INSERT INTO credit_reservations
                   (user_id, entitlement_id, feature, cost, request_key, status, expires_at)
               VALUES ($1, $2, 'writing_grading', 1, $3, 'open', $4)
               RETURNING id""",
            holder, res_ent, f"bulk-hold-{i:04d}", now - timedelta(hours=1, seconds=i),
        )
        res_ids.append(rid)
    await pg_full.con.executemany(
        "INSERT INTO credit_ledger (user_id, entitlement_id, reservation_id, delta, reason, idempotency_key) "
        "VALUES ($1, $2, $3, -1, 'reserve', $4)",
        [(holder, res_ent, rid, f"res:{rid}:reserve") for rid in res_ids],
    )
    assert (await pg_full.rpc("fn_credit_expire_reservations", sweep.BATCH))["expired"] == 500
    assert (await pg_full.rpc("fn_credit_expire_reservations", sweep.BATCH))["expired"] == 5

    # Step 4: 505 expired active entitlements (different users to avoid lock contention).
    for i in range(505):
        await pg_full.entitlement(users[i], product, credits=1, starts=now - timedelta(days=35), days=30)
    assert (await pg_full.rpc("fn_credit_expire_entitlements", None, sweep.BATCH, 100, 60))["closed"] == 500
    assert (await pg_full.rpc("fn_credit_expire_entitlements", None, sweep.BATCH, 100, 60))["closed"] == 5

    # Step 6: 505 active online entitlements expiring in 5 days (started 25 days ago).
    for i in range(505):
        await pg_full.entitlement(users[i], product, credits=1, starts=now - timedelta(days=25), days=30)
    wire(pg_full, users[0])
    s1 = await asyncio.to_thread(course_expiry_mail.enqueue, sweep.BATCH, now)
    s2 = await asyncio.to_thread(course_expiry_mail.enqueue, sweep.BATCH, now)
    assert s1.queued == 500
    assert s2.queued == 5


@pytest.mark.asyncio
async def test_first_run_mixed_template_outbox_dispatch_cap_50(pg_full, wire):
    """First-run backlog mixing 6 template types (>50 rows): respects MAIL_BATCH=50,
    skips expired order_created and stale 7d course_expiring, sends valid rows once."""
    product = await pg_full.product(kind="online", status="open", is_public=True, ai_credits=10, access_days=30)
    product_slug = await pg_full.con.fetchval("SELECT slug FROM course_products WHERE id = $1", product)
    alphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ"
    now = datetime.now(timezone.utc)
    main_user = await pg_full.user(active=True)
    wire(pg_full, main_user)

    # 10 expired order_created (pay_by < now) -> skipped/no_longer_applies.
    for i in range(10):
        u = await pg_full.user(active=True)
        o = (await pg_full.rpc("fn_enrollment_order_create", u, product, f"AVER-E{alphabet[i]}2345", f"mix-exp-{i:03d}", 24))["order"]
        await pg_full.con.execute("UPDATE enrollment_orders SET pay_by = now() - interval '1 hour' WHERE id = $1::uuid", o["id"])
        await pg_full.con.execute(
            "INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, next_attempt_at) "
            "VALUES ($1, 'order_created', $2, $3::jsonb, $4) ON CONFLICT (dedupe_key) DO NOTHING",
            u, f"order:{o['id']}:created", json.dumps({"order_id": o["id"], "order_code": o["order_code"], "product_title": "Khoá thử", "tuition_vnd": 1_000_000, "pay_by": o["pay_by"]}),
            now - timedelta(minutes=60 - i),
        )
        await pg_full.con.execute("UPDATE learner_email_outbox SET next_attempt_at = $1 WHERE dedupe_key = $2", now - timedelta(minutes=60 - i), f"order:{o['id']}:created")

    # 5 valid order_created -> sent.
    for i in range(5):
        u = await pg_full.user(active=True)
        o = (await pg_full.rpc("fn_enrollment_order_create", u, product, f"AVER-V{alphabet[i]}2345", f"mix-ok-{i:03d}", 48))["order"]
        await pg_full.con.execute("UPDATE learner_email_outbox SET next_attempt_at = $1 WHERE dedupe_key = $2", now - timedelta(minutes=45 - i), f"order:{o['id']}:created")

    # 5 order_confirmed -> sent.
    for i in range(5):
        await pg_full.con.execute(
            "INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, next_attempt_at) "
            "VALUES ($1, 'order_confirmed', $2, $3::jsonb, $4)",
            main_user, f"order:mix-conf-{i}:confirmed",
            json.dumps({
                "order_id": str(uuid4()), "order_code": f"AVER-C{alphabet[i]}2345", "product_title": "Khoá thử",
                "starts_at": (now - timedelta(hours=1)).isoformat(),
                "expires_at": (now + timedelta(days=30)).isoformat(),
                "ai_credits": 10,
            }),
            now - timedelta(minutes=35 - i),
        )

    # 5 order_needs_info (order still needs_info matching payload) -> sent.
    sup_by = now + timedelta(hours=24)
    for i in range(5):
        u = await pg_full.user(active=True)
        o = (await pg_full.rpc("fn_enrollment_order_create", u, product, f"AVER-N{alphabet[i]}2345", f"mix-ni-{i:03d}", 48))["order"]
        await pg_full.con.execute("DELETE FROM learner_email_outbox WHERE dedupe_key = $1", f"order:{o['id']}:created")
        await pg_full.con.execute(
            "UPDATE enrollment_orders SET status = 'needs_info', info_kind = 'underpaid', "
            "admin_message = 'Thieu tien', received_vnd = 500000, supplement_by = $1 WHERE id = $2::uuid",
            sup_by, o["id"],
        )
        await pg_full.con.execute(
            "INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, next_attempt_at) "
            "VALUES ($1, 'order_needs_info', $2, $3::jsonb, $4)",
            u, f"order:{o['id']}:ni",
            json.dumps({
                "order_id": o["id"], "order_code": o["order_code"], "product_title": "Khoá thử",
                "info_kind": "underpaid", "admin_message": "Thieu tien",
                "supplement_by": sup_by.isoformat(), "tuition_vnd": 1_000_000, "received_vnd": 500000,
            }),
            now - timedelta(minutes=25 - i),
        )

    # 5 stale course_expiring 7d (now < 1d left) -> skipped/no_longer_applies.
    # 5 valid course_expiring 1d (now < 1d left) -> sent.
    for i in range(5):
        eu_stale = await pg_full.user(active=True)
        e_stale = await pg_full.entitlement(eu_stale, product, credits=2, starts=now - timedelta(days=29, hours=12), days=30)
        end_s = await pg_full.con.fetchval("SELECT expires_at FROM entitlements WHERE id = $1", e_stale)
        await pg_full.con.execute(
            "INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, next_attempt_at) "
            "VALUES ($1, 'course_expiring', $2, $3::jsonb, $4)",
            eu_stale, f"mix-ce-stale-{i}",
            json.dumps({"entitlement_id": str(e_stale), "product_slug": product_slug, "product_title": "Khoá thử", "expires_at": end_s.isoformat(), "mark": "7d"}),
            now - timedelta(minutes=18 - i),
        )
        eu_ok = await pg_full.user(active=True)
        e_ok = await pg_full.entitlement(eu_ok, product, credits=2, starts=now - timedelta(days=29, hours=12), days=30)
        end_ok = await pg_full.con.fetchval("SELECT expires_at FROM entitlements WHERE id = $1", e_ok)
        await pg_full.con.execute(
            "INSERT INTO learner_email_outbox (user_id, template, dedupe_key, payload, next_attempt_at) "
            "VALUES ($1, 'course_expiring', $2, $3::jsonb, $4)",
            eu_ok, f"mix-ce-ok-{i}",
            json.dumps({"entitlement_id": str(e_ok), "product_slug": product_slug, "product_title": "Khoá thử", "expires_at": end_ok.isoformat(), "mark": "1d"}),
            now - timedelta(minutes=12 - i),
        )

    # 25 course_open_alert (newest next_attempt_at) -> 15 handled in run 1, 10 remain pending.
    for i in range(25):
        aid = await pg_full.con.fetchval(
            "INSERT INTO course_open_alerts (product_id, email, unsubscribe_token) VALUES ($1, $2, $3) RETURNING id",
            product, f"mixoa{i}@example.invalid", f"{i + 1000:064x}",
        )
        await pg_full.con.execute(
            "INSERT INTO learner_email_outbox (to_email, template, dedupe_key, payload, next_attempt_at) "
            "VALUES ($1, 'course_open_alert', $2, $3::jsonb, $4)",
            f"mixoa{i}@example.invalid", f"open_alert:{aid}",
            json.dumps({"alert_id": str(aid), "product_slug": product_slug, "product_title": "Khoá thử", "unsubscribe_token": f"{i + 1000:064x}"}),
            now - timedelta(seconds=300 - i),
        )

    sent_keys = []

    def fake_resend(request):
        sent_keys.append(request.headers.get("Idempotency-Key"))
        return httpx.Response(200, json={"id": "re_mix"})

    async def run_dispatch():
        async with httpx.AsyncClient(transport=httpx.MockTransport(fake_resend)) as http:
            return await le.dispatch_due(sweep.MAIL_BATCH, client=http, now=now)

    summary = await asyncio.to_thread(asyncio.run, run_dispatch())
    assert summary.due == 50
    assert (summary.sent, summary.skipped) == (35, 15)
    assert len(sent_keys) == len(set(sent_keys)) == 35
    # 10 expired order_created + 5 stale 7d course_expiring
    assert await pg_full.con.fetchval("SELECT count(*) FROM learner_email_outbox WHERE status = 'pending'") == 10
