"""1276 PR 2 · PRODUCT-EDIT-LIVE-MAP-1 (D-1672) — real PostgreSQL verification suite.

Applied migrations inside a throwaway schema (recorded per 1276-ket-luan-bang.md A.2):
    383_course_commerce_core.sql
    384_credit_ledger_enrollment_rpcs.sql
    385_credit_lifecycle.sql
    394_course_open_alerts.sql
    503_credit_attempt_settle.sql
    511_access_code_one_live_grant_per_course.sql
    518_entitlement_end_of_day_vn.sql

Note (1276-ket-luan-bang.md A.3): activation-code tests ALWAYS use a ``class`` (or
``repractice``) product because FR-010 forbids issuing access codes for ``online`` products.
Note (1276-ket-luan-bang.md A.1): ``review_mode`` is resolved LIVE by
``entitlements.resolve_review_mode`` (lines 334–360) per spec 0055 FR-020 / plan 5.7, and
previously submitted essays keep their stored ``writing_essays.review_mode``.

One-line run command on a local disposable Postgres cluster (NO real mail, NO real keys):

    cd backend && TEST_PG_URL=postgresql://postgres:postgres@127.0.0.1:5432/postgres REQUIRE_PG=1 python -m pytest tests/test_product_edit_live_pg_1276.py -v
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import AsyncMock

import asyncpg
import pytest
import pytest_asyncio
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
from routers import admin_commerce, courses_public, enrollment, me_access
from services import enrollment_orders as eo
from services import entitlements as ent
from services import course_outline, essay_service
from services import learner_email as le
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
    yield pg


@pytest.fixture
def wire(monkeypatch):
    def setup(harness, user_id):
        db = PgSupabase(harness.con, asyncio.get_running_loop())
        for mod in (eo, enrollment, admin_commerce, le, ent, me_access, courses_public, course_outline):
            monkeypatch.setattr(mod, "supabase_admin", db)
        monkeypatch.setattr(eo.runtime_flags, "is_enabled_strict", lambda key, default=False: True)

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
            ("PUBLIC_SITE_URL", "https://staging.example.invalid"),
        ):
            monkeypatch.setattr(s, key, val)
        return db

    return setup


async def _call(client, method, path, **kw):
    return await asyncio.to_thread(getattr(client, method), path, **kw)


@pytest.mark.asyncio
async def test_snapshot_terms_vs_live_product_across_order_states(pg_full, wire):
    user = await pg_full.user(active=True)
    product = await pg_full.product(
        kind="online",
        title="Writing Gốc",
        short_title="WG",
        tuition_vnd=1_000_000,
        access_days=30,
        ai_credits=20,
        credit_valid_days=20,
        features=("writing", "speaking"),
        review_mode="ai_instant",
    )
    slug = await pg_full.con.fetchval("SELECT slug FROM course_products WHERE id = $1", product)
    wire(pg_full, user)
    client = TestClient(main.app)

    # Create order at original terms (awaiting_transfer).
    created = await _call(client, "post", "/api/enrollment-orders", json={"product_slug": slug, "request_key": "req-1276-0001"}, headers=AUTH)
    assert created.status_code == 201
    code = created.json()["order"]["order_code"]
    order_id = await pg_full.con.fetchval("SELECT id::text FROM enrollment_orders WHERE order_code = $1", code)

    # Admin edits live product terms + closes course.
    patch = await _call(
        client, "patch", f"/admin/course-products/{product}",
        json={
            "title": "Writing Mới",
            "short_title": "WM",
            "tuition_vnd": 1_800_000,
            "access_days": 90,
            "ai_credits": 50,
            "credit_valid_days": 45,
            "status": "closed",
            "presentation": {"level_from": "5.0", "level_to": "6.5"},
        },
        headers=ADMIN_AUTH,
    )
    assert patch.status_code == 200, patch.text

    # Existing order keeps snapshot title/tuition/days/credits, reads live short_title.
    ord_view = (await _call(client, "get", f"/api/enrollment-orders/{code}", headers=AUTH)).json()["order"]
    assert ord_view["tuition_vnd"] == 1_000_000
    assert ord_view["access_days"] == 30
    assert ord_view["ai_credits"] == 20
    assert ord_view["credit_valid_days"] == 20
    assert ord_view["product"]["title"] == "Writing Gốc"
    assert ord_view["product"]["short_title"] == "WM"

    # Closing the course still allows confirming the existing open order.
    confirmed = await _call(client, "post", f"/admin/enrollment-orders/{order_id}/confirm", json={"received_vnd": 1_000_000}, headers=ADMIN_AUTH)
    assert confirmed.status_code == 200, confirmed.text
    assert confirmed.json()["credits_granted"] == 20

    # /api/me/courses reads live title & short_title for the active entitlement.
    items = (await _call(client, "get", "/api/me/courses", headers=AUTH)).json()["items"]
    mine = next(i for i in items if i["source"] == "enrollment_order")
    assert mine["title"] == "Writing Mới"
    assert mine["short_title"] == "WM"

    # New order creation is blocked while status == 'closed'.
    user2 = await pg_full.user(active=True)
    res2 = await pg_full.rpc("fn_enrollment_order_create", user2, product, "AVER-CC2345", "req-1276-0002", 48)
    assert res2["status"] == "product_unavailable"


@pytest.mark.asyncio
async def test_review_mode_matches_fr020_existing_essay_keeps_old_mode(pg_full, wire):
    user = await pg_full.user(active=True)
    product = await pg_full.product(
        kind="online", features=("writing",), review_mode="ai_instant", ai_credits=10, access_days=30,
    )
    ent_id = await pg_full.entitlement(user, product, credits=10, days=30, source="enrollment_order")
    wire(pg_full, user)
    client = TestClient(main.app)

    # Mode BEFORE change -> ai_instant; essay submitted now stores ai_instant.
    assert await asyncio.to_thread(ent.resolve_review_mode, user, entitlement_id=str(ent_id)) == "ai_instant"
    essay_before = await pg_full.essay(user, status="delivered", review_mode="ai_instant")

    # Admin changes product review_mode to teacher_review.
    patch = await _call(
        client, "patch", f"/admin/course-products/{product}",
        json={"review_mode": "teacher_review"},
        headers=ADMIN_AUTH,
    )
    assert patch.status_code == 200, patch.text

    # Future submissions resolve to teacher_review (FR-020 / plan 5.7).
    assert await asyncio.to_thread(ent.resolve_review_mode, user, entitlement_id=str(ent_id)) == "teacher_review"
    # Already-submitted essay keeps its stored review_mode untouched.
    assert await pg_full.con.fetchval("SELECT review_mode FROM writing_essays WHERE id = $1", essay_before) == "ai_instant"


@pytest.mark.asyncio
async def test_checkout_page_open_before_price_change_creates_order_at_new_price(pg_full, wire):
    user = await pg_full.user(active=True)
    product = await pg_full.product(kind="online", tuition_vnd=1_200_000, access_days=30, ai_credits=10)
    slug = await pg_full.con.fetchval("SELECT slug FROM course_products WHERE id = $1", product)
    wire(pg_full, user)
    client = TestClient(main.app)

    # Buyer loaded catalog when price was 1.2M; admin updates price to 1.5M before submit.
    patch = await _call(client, "patch", f"/admin/course-products/{product}", json={"tuition_vnd": 1_500_000}, headers=ADMIN_AUTH)
    assert patch.status_code == 200

    # CreateOrder has no expected_tuition_vnd -> creates order silently at new price (1.5M).
    created = await _call(client, "post", "/api/enrollment-orders", json={"product_slug": slug, "request_key": "req-1276-price"}, headers=AUTH)
    assert created.status_code == 201
    assert created.json()["order"]["tuition_vnd"] == 1_500_000


@pytest.mark.asyncio
async def test_kind_and_course_id_locked_and_feature_removal_409(pg_full, wire):
    user = await pg_full.user(active=True)
    product = await pg_full.product(kind="online", features=("writing", "speaking"), ai_credits=10, access_days=30)
    other_course = await pg_full.con.fetchval("INSERT INTO courses (code, name) VALUES ('COTH', 'Other') RETURNING id")
    await pg_full.rpc("fn_enrollment_order_create", user, product, "AVER-KK2345", "req-1276-lock", 48)
    wire(pg_full, user)
    client = TestClient(main.app)

    # Trigger blocks changing kind or course_id once an order exists.
    with pytest.raises(asyncpg.exceptions.RaiseError, match="course_product_kind_locked"):
        await pg_full.con.execute("UPDATE course_products SET kind = 'class' WHERE id = $1", product)
    with pytest.raises(asyncpg.exceptions.RaiseError, match="course_product_kind_locked"):
        await pg_full.con.execute("UPDATE course_products SET course_id = $1 WHERE id = $2", other_course, product)

    # Removing a feature while open order exists -> 409 feature_in_use; adding succeeds (D-375).
    rm = await _call(client, "patch", f"/admin/course-products/{product}", json={"features": ["writing"]}, headers=ADMIN_AUTH)
    assert rm.status_code == 409 and rm.json()["detail"]["error_code"] == "feature_in_use"
    add = await _call(client, "patch", f"/admin/course-products/{product}", json={"features": ["writing", "speaking", "reading"]}, headers=ADMIN_AUTH)
    assert add.status_code == 200


@pytest.mark.asyncio
async def test_unused_activation_code_on_class_product_live_fields(pg_full, wire):
    # FR-010: access codes MUST be issued on kind in ('class', 'repractice'), never 'online'.
    online = await pg_full.product(kind="online", features=("writing",), access_days=30)
    with pytest.raises(asyncpg.exceptions.RaiseError, match="access_code_product_kind"):
        await pg_full.con.execute(
            "INSERT INTO access_codes (code, product_id, grant_days, grant_credits) VALUES ('BAD-ONLINE-1', $1, 14, 10)",
            online,
        )

    class_product = await pg_full.product(
        kind="class",
        features=("writing", "speaking"),
        access_days=30,
        ai_credits=20,
        review_mode="ai_instant",
    )
    code_null = await pg_full.con.fetchval(
        "INSERT INTO access_codes (code, product_id, grant_days, grant_credits) VALUES ('CLS-NULL-1276', $1, NULL, 10) RETURNING id",
        class_product,
    )
    code_fixed = await pg_full.con.fetchval(
        "INSERT INTO access_codes (code, product_id, grant_days, grant_credits) VALUES ('CLS-FIX-1276', $1, 14, 10) RETURNING id",
        class_product,
    )
    wire(pg_full, await pg_full.user(active=True))
    client = TestClient(main.app)

    # Patch class product BEFORE redemption: access_days=90, ai_credits=99, review_mode='teacher_review'.
    patch = await _call(
        client, "patch", f"/admin/course-products/{class_product}",
        json={"access_days": 90, "ai_credits": 99, "review_mode": "teacher_review", "features": ["writing"]},
        headers=ADMIN_AUTH,
    )
    # Current behavior (1276-ket-luan-bang.md B.3): _guard_feature_removal does not count unused codes.
    assert patch.status_code == 200

    # Redeem code_null -> grant_days NULL reads LIVE 90 days (end-of-day VN, mig 518), credits=10 (code), review_mode live.
    u1 = await pg_full.user(active=True)
    used_at = datetime.now(timezone.utc)
    await pg_full.con.execute(
        "UPDATE access_codes SET is_used = true, used_by = $1, used_at = $2 WHERE id = $3",
        u1, used_at, code_null,
    )
    ent1 = await pg_full.con.fetchrow("SELECT id, expires_at, credits_expire_at, review_mode FROM entitlements WHERE source_ref = $1", code_null)
    assert ent1["credits_expire_at"] is None
    assert ent1["review_mode"] is None  # resolves live via resolve_review_mode
    exp1_vn = ent1["expires_at"].astimezone(VN)
    assert (exp1_vn.hour, exp1_vn.minute, exp1_vn.second) == (23, 59, 59)
    assert (exp1_vn.date() - used_at.astimezone(VN).date()).days == 90
    assert await pg_full.con.fetchval("SELECT delta FROM credit_ledger WHERE entitlement_id = $1 AND reason = 'grant'", ent1["id"]) == 10
    assert await asyncio.to_thread(ent.resolve_review_mode, u1, entitlement_id=str(ent1["id"])) == "teacher_review"

    # Redeem code_fixed -> grant_days=14 keeps code's 14 days (end-of-day VN, mig 518).
    u2 = await pg_full.user(active=True)
    await pg_full.con.execute(
        "UPDATE access_codes SET is_used = true, used_by = $1, used_at = $2 WHERE id = $3",
        u2, used_at, code_fixed,
    )
    ent2 = await pg_full.con.fetchrow("SELECT expires_at FROM entitlements WHERE source_ref = $1", code_fixed)
    exp2_vn = ent2["expires_at"].astimezone(VN)
    assert (exp2_vn.hour, exp2_vn.minute, exp2_vn.second) == (23, 59, 59)
    assert (exp2_vn.date() - used_at.astimezone(VN).date()).days == 14


@pytest.mark.asyncio
async def test_order_states_transfer_reported_needs_info_and_expired_reenroll_keep_mail_price(pg_full, wire):
    """Covers transfer_reported, needs_info, expired->re-order, and mail outbox price snapshots."""
    import json

    u_rep = await pg_full.user(active=True)
    u_info = await pg_full.user(active=True)
    u_exp = await pg_full.user(active=True)
    product = await pg_full.product(
        kind="online",
        title="IELTS Gốc",
        tuition_vnd=1_000_000,
        access_days=30,
        ai_credits=20,
        credit_valid_days=20,
        features=("writing",),
    )
    o_rep = (await pg_full.rpc("fn_enrollment_order_create", u_rep, product, "AVER-TR2345", "req-1276-tr01", 48))["order"]
    await pg_full.rpc("fn_enrollment_order_learner_action", u_rep, o_rep["order_code"], "report_transfer", "da chuyen")
    o_info = (await pg_full.rpc("fn_enrollment_order_create", u_info, product, "AVER-N22345", "req-1276-ni01", 48))["order"]
    o_exp = (await pg_full.rpc("fn_enrollment_order_create", u_exp, product, "AVER-EX2345", "req-1276-ex01", 48))["order"]
    await pg_full.con.execute(
        "UPDATE enrollment_orders SET pay_by = now() - interval '2 hours' WHERE order_code = $1",
        o_exp["order_code"],
    )
    assert (await pg_full.rpc("fn_enrollment_orders_expire", 500))["expired"] == 1

    wire(pg_full, u_exp)
    client = TestClient(main.app)

    # Change live product tuition from 1.0M to 1.8M + title.
    patch = await _call(
        client, "patch", f"/admin/course-products/{product}",
        json={"tuition_vnd": 1_800_000, "title": "IELTS Mới"},
        headers=ADMIN_AUTH,
    )
    assert patch.status_code == 200, patch.text

    # 1) transfer_reported order & its order_created mail keep 1.0M and old title.
    rep_row = await pg_full.con.fetchrow(
        "SELECT status, tuition_vnd, product_title FROM enrollment_orders WHERE id = $1::uuid",
        o_rep["id"],
    )
    assert (rep_row["status"], rep_row["tuition_vnd"], rep_row["product_title"]) == ("transfer_reported", 1_000_000, "IELTS Gốc")
    rep_mail = json.loads(await pg_full.con.fetchval(
        "SELECT payload::text FROM learner_email_outbox WHERE dedupe_key = $1",
        f"order:{o_rep['id']}:created",
    ))
    assert rep_mail["tuition_vnd"] == 1_000_000 and rep_mail["product_title"] == "IELTS Gốc"

    # 2) needs_info triggered AFTER price change keeps snapshot 1.0M in order & outbox mail.
    ni = await _call(
        client, "post", f"/admin/enrollment-orders/{o_info['id']}/request-info",
        json={"info_kind": "underpaid", "received_vnd": 600_000, "message": "Thieu 400k"},
        headers=ADMIN_AUTH,
    )
    assert ni.status_code == 200, ni.text
    assert ni.json()["order"]["status"] == "needs_info"
    assert ni.json()["order"]["tuition_vnd"] == 1_000_000
    ni_raw = await pg_full.con.fetchval(
        "SELECT payload::text FROM learner_email_outbox WHERE template = 'order_needs_info' AND payload->>'order_id' = $1 ORDER BY created_at DESC LIMIT 1",
        o_info["id"],
    )
    assert ni_raw is not None
    ni_mail = json.loads(ni_raw)
    assert ni_mail["tuition_vnd"] == 1_000_000 and ni_mail["received_vnd"] == 600_000

    # 3) expired learner re-enrolls after price change -> NEW order & mail capture 1.8M.
    re_ord = (await pg_full.rpc("fn_enrollment_order_create", u_exp, product, "AVER-RR2345", "req-1276-rr01", 48))["order"]
    assert re_ord["tuition_vnd"] == 1_800_000 and re_ord["product_title"] == "IELTS Mới"
    re_mail = json.loads(await pg_full.con.fetchval(
        "SELECT payload::text FROM learner_email_outbox WHERE dedupe_key = $1",
        f"order:{re_ord['id']}:created",
    ))
    assert re_mail["tuition_vnd"] == 1_800_000


@pytest.mark.asyncio
async def test_catalog_live_fields_summary_visibility_order_expected_open_presentation_and_slug_note(pg_full, wire):
    """Reads back summary, is_public, display_order, expected_open_on, and presentation via GET /api/courses/{slug}.

    Note on ``slug``: base ``b044e171a`` precedes 1276 PR 1, so changing ``slug`` still
    returns 200 here and 404 on the old slug (once PR 1 merges, it returns 409 ``product_locked``).
    """
    product = await pg_full.product(
        kind="online",
        title="Khoá Catalog",
        summary="Tóm tắt cũ",
        is_public=True,
        display_order=1,
        status="coming_soon",
        tuition_vnd=1_000_000,
        access_days=30,
    )
    peer = await pg_full.product(
        kind="online",
        title="Khoá Thứ Tự",
        is_public=True,
        display_order=2,
        status="coming_soon",
        tuition_vnd=1_000_000,
        access_days=30,
    )
    slug = await pg_full.con.fetchval("SELECT slug FROM course_products WHERE id = $1", product)
    peer_slug = await pg_full.con.fetchval("SELECT slug FROM course_products WHERE id = $1", peer)
    wire(pg_full, await pg_full.user(active=True))
    client = TestClient(main.app)

    patch = await _call(
        client, "patch", f"/admin/course-products/{product}",
        json={
            "summary": "Tóm tắt mới",
            "display_order": 7,
            "expected_open_on": "2027-02-15",
            "presentation": {
                "level_from": "5.5",
                "level_to": "7.0",
                "faq": [{"q": "Học bao lâu?", "a": "30 ngày"}],
            },
        },
        headers=ADMIN_AUTH,
    )
    assert patch.status_code == 200, patch.text
    detail = await _call(client, "get", f"/api/courses/{slug}")
    assert detail.status_code == 200, detail.text
    body = detail.json()
    assert body["summary"] == "Tóm tắt mới"
    assert body["expected_open_on"] == "2027-02-15"
    assert body["level_from"] == "5.5" and body["level_to"] == "7.0"
    assert body["faq"] == [{"q": "Học bao lâu?", "a": "30 ngày"}]
    # GET /api/courses/{slug} does not expose display_order; verify ordering via GET /api/courses + DB.
    assert await pg_full.con.fetchval("SELECT display_order FROM course_products WHERE id = $1", product) == 7
    listing = await _call(client, "get", "/api/courses")
    assert listing.status_code == 200, listing.text
    slugs = [item["slug"] for item in listing.json()["items"]]
    assert slugs.index(peer_slug) < slugs.index(slug)

    hide = await _call(client, "patch", f"/admin/course-products/{product}", json={"is_public": False}, headers=ADMIN_AUTH)
    assert hide.status_code == 200
    assert (await _call(client, "get", f"/api/courses/{slug}")).status_code == 404


@pytest.mark.asyncio
async def test_review_mode_14b_writes_via_create_essay_row_only_without_grading(pg_full, wire, monkeypatch):
    """1276 ô 14b: persist an essay through essay_service.create_essay_row_only (no manual DB
    INSERT with review_mode, no AI grading call).

    Note: on base ``b044e171a``, ``writing_self_practice.py:911,1296`` still passes literal
    ``review_mode='ai_instant'``; no production router calls ``ent.resolve_review_mode`` yet.
    """
    await pg_full.con.execute(
        "ALTER TABLE writing_essays "
        "ADD COLUMN IF NOT EXISTS submitted_by_admin uuid, "
        "ADD COLUMN IF NOT EXISTS task_type text, "
        "ADD COLUMN IF NOT EXISTS prompt_text text, "
        "ADD COLUMN IF NOT EXISTS prompt_image_url text, "
        "ADD COLUMN IF NOT EXISTS essay_text text, "
        "ADD COLUMN IF NOT EXISTS word_count integer, "
        "ADD COLUMN IF NOT EXISTS analysis_level integer, "
        "ADD COLUMN IF NOT EXISTS form_of_address text, "
        "ADD COLUMN IF NOT EXISTS selected_model text, "
        "ADD COLUMN IF NOT EXISTS grading_tier text, "
        "ADD COLUMN IF NOT EXISTS instructor_ai_tier text"
    )
    user = await pg_full.user(active=True)
    student_id = await pg_full.con.fetchval("INSERT INTO students (user_id) VALUES ($1) RETURNING id", user)
    product = await pg_full.product(
        kind="online", features=("writing",), review_mode="ai_instant", ai_credits=10, access_days=30,
    )
    ent_id = await pg_full.entitlement(user, product, credits=10, days=30, source="enrollment_order")
    db = wire(pg_full, user)
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    client = TestClient(main.app)

    resolved_before = await asyncio.to_thread(ent.resolve_review_mode, user, entitlement_id=str(ent_id))
    assert resolved_before == "ai_instant"
    row_info = await asyncio.to_thread(
        lambda: essay_service.create_essay_row_only(
            data={
                "student_id": str(student_id),
                "task_type": "task2",
                "prompt_text": "Education and technology",
                "essay_text": "This essay discusses education and technology in modern society.",
                "analysis_level": 3,
                "status": "pending",
            },
            admin_id=str(ADMIN),
            review_mode=resolved_before,
        )
    )
    essay_id = row_info["essay_id"]
    assert await pg_full.con.fetchval("SELECT review_mode FROM writing_essays WHERE id = $1::uuid", essay_id) == "ai_instant"

    # Admin changes product review_mode -> future submissions resolve to teacher_review,
    # while the already-submitted essay keeps its stored ai_instant.
    patch = await _call(
        client, "patch", f"/admin/course-products/{product}",
        json={"review_mode": "teacher_review"},
        headers=ADMIN_AUTH,
    )
    assert patch.status_code == 200
    assert await asyncio.to_thread(ent.resolve_review_mode, user, entitlement_id=str(ent_id)) == "teacher_review"
    assert await pg_full.con.fetchval("SELECT review_mode FROM writing_essays WHERE id = $1::uuid", essay_id) == "ai_instant"
