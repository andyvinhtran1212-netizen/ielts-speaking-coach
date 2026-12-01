"""FREETRIAL-0047 T001 (H23a): migration 371 on a disposable PostgreSQL.

Static checks always run. The PostgreSQL checks need TEST_PG_URL (127.0.0.1, database
postgres or aver_*) and set REQUIRE_PG=1 to forbid skips. Each test works in its own
schema: ``public.`` becomes the schema, ``trial_private`` and ``storage.`` get
sibling schemas, so nothing outside the test is touched.
"""
from __future__ import annotations

import asyncio
import json
from decimal import Decimal
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import asyncpg
import pytest
import pytest_asyncio

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
NAME = "371_free_trial.sql"
FORWARD = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")
TRIAL_TABLES = ("trial_accounts", "trial_usage", "trial_rate_events", "trial_captcha_tokens",
                "trial_email_tombstones", "trial_writing_submissions", "trial_speaking_results", "trial_spend_ledger")
LIMITS = {"day_count": 5, "total_count": 20, "in_flight_hours": 4,
          "reserve_anthropic_usd": 0.6, "reserve_openai_usd": 0,
          "day_cap_anthropic": 5, "day_cap_openai": 5, "day_cap_total": 5,
          "total_cap_anthropic": 150, "total_cap_openai": 150, "total_cap_total": 150}


def _conv(limits: dict) -> dict:
    """Older tests spell one anthropic-only budget (reserve_usd / day_usd_cap / total_usd_cap)."""
    out = dict(limits)
    if "reserve_usd" in out:
        out["reserve_anthropic_usd"], out["reserve_openai_usd"] = out.pop("reserve_usd"), 0
    if "day_usd_cap" in out:
        out["day_cap_anthropic"] = out["day_cap_openai"] = out["day_cap_total"] = out.pop("day_usd_cap")
    if "total_usd_cap" in out:
        out["total_cap_anthropic"] = out["total_cap_openai"] = out["total_cap_total"] = out.pop("total_usd_cap")
    return out

# Tables whose rows are keyed by user_id, and by student_id (joined through students).
USER_KEYED = (
    "user_code_assignments", "sessions", "quiz_sessions", "quiz_attempts", "vocabulary_exercise_attempts",
    "vocabulary_set_sessions", "vocab_unit_attempts", "advanced_vocab_question_attempts", "flashcard_reviews",
    "listening_test_attempts", "listening_attempts", "listening_sessions", "exam_attempts", "mock_exam_sittings",
    "mock_exam_assignments", "dictation_sessions", "grammar_diagnostic_sessions", "grammar_lesson_attempts",
    "course_writing_submissions", "course_section_submissions", "course_pronunciation_submissions")
STUDENT_KEYED = ("student_cohort_memberships", "class_assignment_items", "writing_essays", "writing_drafts",
                 "writing_assignments", "essay_regrade_requests")
PRE = ("CREATE TABLE users (id uuid PRIMARY KEY, email text, is_active boolean NOT NULL DEFAULT false, "
       "access_code_used text, permissions text[] NOT NULL DEFAULT '{}', suspended_at timestamptz, role text, "
       "created_at timestamptz NOT NULL DEFAULT now());"
       "CREATE TABLE students (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);"
       "CREATE TABLE access_codes (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), used_by uuid);"
       "CREATE TABLE access_code_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), target_user_id uuid, action text);"
       "CREATE TABLE staff_security_audit (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), event text, "
       "target_user_id uuid, after jsonb);"
       "CREATE TABLE reading_test_attempts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, "
       "share_token text);"
       + "".join(f"CREATE TABLE {t} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid);" for t in USER_KEYED)
       + "".join(f"CREATE TABLE {t} (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), student_id uuid);"
                 for t in STUDENT_KEYED))


def _body(sql: str) -> str:
    return re.sub(r"--[^\n]*", "", sql)


# ── Static ──────────────────────────────────────────────────────────────────

def test_one_transaction_with_timeouts_and_no_budget_function_change():
    body = _body(FORWARD)
    assert body.count("BEGIN;") == 1 and body.strip().endswith("COMMIT;")
    assert "SET LOCAL lock_timeout = '5s'" in body and "SET LOCAL statement_timeout = '120s'" in body
    assert "fn_ai_budget" not in body and "ai_budget" not in body  # the shared budget path stays untouched


def test_definer_functions_pin_the_search_path():
    body = _body(FORWARD)
    for name in ("fn_trial_reserve", "fn_trial_settle"):
        header = body.split(f"CREATE OR REPLACE FUNCTION public.{name}(", 1)[1].split("AS $$", 1)[0]
        assert "SECURITY DEFINER" in header and "SET search_path = pg_catalog, pg_temp" in header, name
    assert "SECURITY INVOKER SET search_path = pg_catalog, public" in body


def test_rollback_checks_before_dropping_and_keeps_the_mark():
    rollback = _body(ROLLBACK)
    assert rollback.index("ACCESS EXCLUSIVE MODE") < rollback.index("RAISE EXCEPTION") < rollback.index("DROP FUNCTION")
    for kept in ("first_activated_at", "trg_users_first_activated_at", "trg_users_zz_first_activated_at"):
        assert f"DROP {kept}" not in rollback and "ALTER TABLE public.users" not in rollback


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
        return (text.replace("public.", f"{self.schema}.")
                .replace("trial_private", f"{self.schema}_tp").replace("storage.", f"{self.schema}_st."))

    async def connect(self) -> asyncpg.Connection:
        other = await asyncpg.connect(_url())
        await other.execute(f"SET search_path = {self.schema}, pg_catalog")
        self.extra.append(other)
        return other

    async def migrate(self):
        await self.con.execute(self.sql(FORWARD))

    async def user(self, **columns) -> str:
        uid = uuid4()
        columns = {"id": uid, **columns}
        names = ", ".join(columns)
        marks = ", ".join(f"${i + 1}" for i in range(len(columns)))
        await self.con.execute(f"INSERT INTO users ({names}) VALUES ({marks})", *columns.values())
        return uid

    async def account(self, uid, blocked=False):
        await self.con.execute(
            "INSERT INTO trial_accounts (user_id, email_norm_hash, blocked) VALUES ($1, $2, $3)",
            uid, uuid4().hex, blocked)

    async def reserve(self, uid, kind="speaking", key=None, limits=None, con=None):
        raw = await (con or self.con).fetchval(
            "SELECT fn_trial_reserve($1, $2, $3, $4::jsonb)::text", uid, kind, key or uuid4(),
            json.dumps(_conv(LIMITS if limits is None else limits)))
        return json.loads(raw)

    async def settle(self, uid, reservation_id, outcome="settled", actual=None, actual_openai=None):
        raw = await self.con.fetchval(
            "SELECT fn_trial_settle($1, $2, $3, $4, $5)::text", uid, reservation_id, outcome, actual, actual_openai)
        return json.loads(raw)

    async def mark(self, uid):
        return await self.con.fetchval("SELECT first_activated_at FROM users WHERE id = $1", uid)


async def _prepare():
    con = await asyncpg.connect(_url())
    schema = "trial_" + uuid4().hex[:24]
    harness = Harness(con, schema)
    for role in ("anon", "authenticated", "service_role"):
        await con.execute(f"DO $$ BEGIN CREATE ROLE {role}; EXCEPTION WHEN duplicate_object THEN NULL; END $$")
    await con.execute(
        f"CREATE SCHEMA {schema}; CREATE SCHEMA {schema}_st; SET search_path = {schema}, pg_catalog;" + PRE
        + f"CREATE TABLE {schema}_st.buckets (id text PRIMARY KEY, name text, public boolean, "
          "file_size_limit bigint, allowed_mime_types text[]);"
          f"CREATE TABLE {schema}_st.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text);")
    await con.execute(f"GRANT USAGE ON SCHEMA {schema} TO anon, authenticated, service_role")
    return harness


async def _cleanup(harness: Harness):
    for other in harness.extra:
        if not other.is_closed():
            await other.close()
    con, schema = harness.con, harness.schema
    if con.is_in_transaction():
        await con.execute("ROLLBACK")
    await con.execute("RESET ROLE")
    await con.execute(f"DROP SCHEMA IF EXISTS {schema} CASCADE")
    await con.execute(f"DROP SCHEMA IF EXISTS {schema}_tp CASCADE")
    await con.execute(f"DROP SCHEMA IF EXISTS {schema}_st CASCADE")
    await con.close()


@pytest_asyncio.fixture
async def bare():
    harness = await _prepare()
    try:
        yield harness
    finally:
        await _cleanup(harness)


@pytest_asyncio.fixture
async def pg():
    harness = await _prepare()
    try:
        await harness.migrate()
        await harness.migrate()  # re-runnable
        yield harness
    finally:
        await _cleanup(harness)


# ── privileges ──────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_rls_on_and_clients_have_no_privilege_on_tables_functions_or_the_view(pg):
    for table in TRIAL_TABLES:
        assert await pg.con.fetchval(f"SELECT relrowsecurity FROM pg_class WHERE oid = '{pg.schema}.{table}'::regclass")
        for role in ("anon", "authenticated"):
            for privilege in ("SELECT", "INSERT", "UPDATE", "DELETE"):
                assert not await pg.con.fetchval(f"SELECT has_table_privilege('{role}', '{pg.schema}.{table}', '{privilege}')")
        assert await pg.con.fetchval(f"SELECT has_table_privilege('service_role', '{pg.schema}.{table}', 'SELECT')")
    view = f"{pg.schema}_tp.v_user_activation_evidence"
    for role in ("anon", "authenticated"):
        assert not await pg.con.fetchval(f"SELECT has_schema_privilege('{role}', '{pg.schema}_tp', 'USAGE')")
        assert not await pg.con.fetchval(f"SELECT has_table_privilege('{role}', '{view}', 'SELECT')")
    assert await pg.con.fetchval(f"SELECT has_schema_privilege('service_role', '{pg.schema}_tp', 'USAGE')")
    assert await pg.con.fetchval(f"SELECT has_table_privilege('service_role', '{view}', 'SELECT')")
    for signature in ("fn_trial_reserve(uuid,text,uuid,jsonb)", "fn_trial_settle(uuid,uuid,text,numeric,numeric)"):
        for role in ("anon", "authenticated"):
            assert not await pg.con.fetchval(f"SELECT has_function_privilege('{role}', '{pg.schema}.{signature}', 'EXECUTE')")
        assert await pg.con.fetchval(f"SELECT has_function_privilege('service_role', '{pg.schema}.{signature}', 'EXECUTE')")
    uid = await pg.user(is_active=True)
    for role in ("anon", "authenticated"):
        await pg.con.execute(f"SET ROLE {role}")
        try:
            with pytest.raises(asyncpg.InsufficientPrivilegeError):
                await pg.reserve(uid)
            for sql in ("SELECT * FROM trial_usage", f"SELECT * FROM {pg.schema}_tp.v_user_activation_evidence",
                        "DELETE FROM trial_accounts"):
                with pytest.raises(asyncpg.InsufficientPrivilegeError):
                    await pg.con.execute(sql)
            with pytest.raises(asyncpg.InsufficientPrivilegeError):
                await pg.con.execute("UPDATE users SET first_activated_at = NULL")
        finally:
            await pg.con.execute("RESET ROLE")


@pytest.mark.asyncio
async def test_service_role_cannot_write_the_money_tables_directly(pg):
    uid = await pg.user()
    await pg.account(uid)
    await pg.reserve(uid)
    await pg.con.execute("SET ROLE service_role")
    try:
        assert await pg.con.fetchval("SELECT count(*) FROM trial_usage") == 1
        assert await pg.con.fetchval("SELECT count(*) FROM trial_spend_ledger") == 2
        for sql in ("UPDATE trial_spend_ledger SET spent_usd = 0", "DELETE FROM trial_spend_ledger",
                    "INSERT INTO trial_spend_ledger (vn_day, provider, spent_usd) VALUES (current_date - 3, 'openai', 1)",
                    "UPDATE trial_usage SET reserved_usd = 0", "DELETE FROM trial_usage"):
            with pytest.raises(asyncpg.InsufficientPrivilegeError):
                await pg.con.execute(sql)
        await pg.con.execute("DELETE FROM trial_rate_events")        # the other tables stay writable
    finally:
        await pg.con.execute("RESET ROLE")


@pytest.mark.asyncio
async def test_nan_cannot_be_stored_in_the_money_columns(pg):
    uid = await pg.user()
    await pg.account(uid)
    for sql in ("INSERT INTO trial_spend_ledger (vn_day, provider, spent_usd) VALUES (current_date, 'openai', 'NaN')",
                "INSERT INTO trial_usage (user_id, kind, vn_day, status, request_key, reserved_usd) "
                f"VALUES ('{uid}', 'speaking', current_date, 'reserved', gen_random_uuid(), 'NaN')",
                "INSERT INTO trial_spend_ledger (vn_day, provider, spent_usd) VALUES (current_date, 'google', 1)"):
        with pytest.raises(asyncpg.CheckViolationError):
            await pg.con.execute(sql)


@pytest.mark.asyncio
async def test_the_audio_bucket_is_private_and_guarded(pg):
    row = await pg.con.fetchrow(f"SELECT public, file_size_limit FROM {pg.schema}_st.buckets WHERE id = 'trial-audio'")
    assert row["public"] is False and row["file_size_limit"] == 10485760
    assert await pg.con.fetchval(
        "SELECT count(*) FROM pg_policy WHERE polname = 'trial_audio_backend_only' AND NOT polpermissive")


# ── the mark: truth table rows 1-13 of plan.md ──────────────────────────────

@pytest.mark.asyncio
async def test_truth_table_rows_1_to_6(pg):
    inactive = await pg.user()                                   # 1
    assert await pg.mark(inactive) is None
    active = await pg.user(is_active=True)                       # 2
    assert await pg.mark(active) is not None
    stamp = await pg.con.fetchval("SELECT now() - interval '30 days'")
    for active_flag in (False, True):                            # 3 and 4
        uid = await pg.user(is_active=active_flag, first_activated_at=stamp)
        assert await pg.mark(uid) == stamp
    await pg.con.execute("UPDATE users SET email = 'x' WHERE id = $1", inactive)  # 5: edit, still NULL
    assert await pg.mark(inactive) is None
    await pg.con.execute("UPDATE users SET is_active = true WHERE id = $1", inactive)  # 6
    assert await pg.mark(inactive) is not None


@pytest.mark.asyncio
async def test_truth_table_rows_7_to_11_and_13(pg):
    stamp = await pg.con.fetchval("SELECT now() - interval '90 days'")
    other = await pg.con.fetchval("SELECT now() - interval '10 days'")
    for flag in (False, True):                                    # 7 and 8: backfill a NULL mark
        uid = await pg.user(is_active=flag)
        if flag:  # an active row with a NULL mark can only come from before 371: switch the trigger off to make one
            await pg.con.execute("ALTER TABLE users DISABLE TRIGGER trg_users_zz_first_activated_at")
            await pg.con.execute("UPDATE users SET first_activated_at = NULL WHERE id = $1", uid)
            await pg.con.execute("ALTER TABLE users ENABLE TRIGGER trg_users_zz_first_activated_at")
        assert await pg.mark(uid) is None
        await pg.con.execute("UPDATE users SET first_activated_at = $2 WHERE id = $1", uid, stamp)
        assert await pg.mark(uid) == stamp
        await pg.con.execute("UPDATE users SET first_activated_at = NULL WHERE id = $1", uid)   # 9
        assert await pg.mark(uid) == stamp
        await pg.con.execute("UPDATE users SET first_activated_at = $2 WHERE id = $1", uid, other)  # 10
        assert await pg.mark(uid) == stamp
        await pg.con.execute("UPDATE users SET is_active = NOT is_active WHERE id = $1", uid)   # 11
        assert await pg.mark(uid) == stamp
    uid = await pg.user()                                         # 13: trigger does not run
    await pg.con.execute("UPDATE users SET email = 'y' WHERE id = $1", uid)
    assert await pg.mark(uid) is None


# ── backfill and the evidence view ──────────────────────────────────────────

@pytest.mark.asyncio
async def test_backfill_marks_every_account_with_evidence_and_nobody_else(bare):
    never = await bare.user()
    active = await bare.user(is_active=True)
    staff = await bare.user(role="instructor")
    by_code = await bare.user(access_code_used="CODE1")
    perms = await bare.user(permissions=["writing"])
    suspended = await bare.user(suspended_at=datetime(2026, 1, 1, tzinfo=timezone.utc))
    sessions_only = await bare.user()
    await bare.con.execute("INSERT INTO sessions (user_id) VALUES ($1)", sessions_only)
    reading_owned = await bare.user()
    await bare.con.execute("INSERT INTO reading_test_attempts (user_id) VALUES ($1)", reading_owned)
    reading_share = await bare.user()
    await bare.con.execute("INSERT INTO reading_test_attempts (user_id, share_token) VALUES ($1, 'tok')", reading_share)
    via_student = await bare.user()
    sid = await bare.con.fetchval("INSERT INTO students (user_id) VALUES ($1) RETURNING id", via_student)
    other_student_user = await bare.user()
    sid2 = await bare.con.fetchval("INSERT INTO students (user_id) VALUES ($1) RETURNING id", other_student_user)
    await bare.con.execute("INSERT INTO writing_essays (student_id) VALUES ($1)", sid2)
    assigned = await bare.user()
    await bare.con.execute("INSERT INTO user_code_assignments (user_id) VALUES ($1)", assigned)
    redeemed = await bare.user()
    await bare.con.execute("INSERT INTO access_codes (used_by) VALUES ($1)", redeemed)
    admin_toggled = await bare.user()
    await bare.con.execute(
        "INSERT INTO staff_security_audit (event, target_user_id, after) VALUES ('active_changed', $1, '{\"is_active\": true}')",
        admin_toggled)
    only_role_change = await bare.user()
    await bare.con.execute(
        "INSERT INTO staff_security_audit (event, target_user_id, after) VALUES ('role_changed', $1, '{}')", only_role_change)
    await bare.migrate()
    for uid in (active, staff, by_code, perms, suspended, sessions_only, reading_owned, via_student,
                other_student_user, assigned, redeemed, admin_toggled):
        assert await bare.mark(uid) is not None, uid
    for uid in (never, reading_share, only_role_change):
        assert await bare.mark(uid) is None, uid
    # The mark is the account's own created_at, not the time of the migration.
    assert await bare.con.fetchval(
        "SELECT count(*) FROM users WHERE first_activated_at IS NOT NULL AND first_activated_at <> created_at") == 0


@pytest.mark.asyncio
async def test_rejected_access_code_audit_rows_are_not_evidence(pg):
    uid = await pg.user()
    for action in ("promote_role_rejected", "enroll_reassign_rejected", "enroll_rejected_cohort_archived"):
        await pg.con.execute("INSERT INTO access_code_audit (target_user_id, action) VALUES ($1, $2)", uid, action)
    view = f"{pg.schema}_tp.v_user_activation_evidence"
    assert await pg.con.fetchval(f"SELECT count(*) FROM {view} WHERE user_id = $1", uid) == 0
    await pg.con.execute("INSERT INTO access_code_audit (target_user_id, action) VALUES ($1, 'activate')", uid)
    assert await pg.con.fetchval(f"SELECT count(*) FROM {view} WHERE user_id = $1", uid) == 1


@pytest.mark.asyncio
async def test_an_account_with_only_trial_traces_is_not_evidence(pg):
    uid = await pg.user()
    await pg.account(uid)
    r = await pg.reserve(uid)
    assert r["granted"]
    assert await pg.con.fetchval(
        f"SELECT count(*) FROM {pg.schema}_tp.v_user_activation_evidence WHERE user_id = $1", uid) == 0
    assert await pg.mark(uid) is None


# ── reserve and settle ──────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_a_grant_a_duplicate_and_an_in_flight_answer(pg):
    uid = await pg.user(is_active=True)
    await pg.account(uid)
    key = uuid4()
    first = await pg.reserve(uid, key=key)
    assert first["granted"] is True and first["reason"] == "ok"
    again = await pg.reserve(uid, key=key)
    assert again["granted"] is False and again["reason"] == "duplicate" and again["reservation_id"] == first["reservation_id"]
    assert (await pg.reserve(uid))["reason"] == "in_flight"


@pytest.mark.asyncio
async def test_another_users_key_never_answers(pg):
    a, b = await pg.user(is_active=True), await pg.user(is_active=True)
    await pg.account(a)
    await pg.account(b)
    key = uuid4()
    ra = await pg.reserve(a, key=key)
    rb = await pg.reserve(b, key=key)
    assert ra["granted"] and rb["granted"] and ra["reservation_id"] != rb["reservation_id"]


@pytest.mark.asyncio
async def test_no_account_blocked_and_invalid_limits_refuse(pg):
    uid = await pg.user(is_active=True)
    assert (await pg.reserve(uid))["reason"] == "no_account"
    await pg.account(uid, blocked=True)
    assert (await pg.reserve(uid))["reason"] == "blocked"
    ok = await pg.user()
    await pg.account(ok)
    for missing in LIMITS:
        limits = {k: v for k, v in LIMITS.items() if k != missing}
        assert (await pg.reserve(ok, limits=limits))["reason"] == "limits_invalid", missing
    assert (await pg.reserve(ok, limits={**LIMITS, "day_count": "many"}))["reason"] == "limits_invalid"
    assert (await pg.reserve(ok, limits={**LIMITS, "reserve_usd": -1}))["reason"] == "limits_invalid"
    for bad in ("NaN", "Infinity", "-Infinity"):
        for key in ("reserve_anthropic_usd", "reserve_openai_usd", "day_cap_anthropic", "day_cap_openai",
                    "day_cap_total", "total_cap_anthropic", "total_cap_openai", "total_cap_total"):
            assert (await pg.reserve(ok, limits={**LIMITS, key: bad}))["reason"] == "limits_invalid", (key, bad)
    for key in ("day_count", "total_count"):
        for bad in ("NaN", "Infinity", 1.5):
            assert (await pg.reserve(ok, limits={**LIMITS, key: bad}))["reason"] == "limits_invalid", (key, bad)
    assert (await pg.reserve(ok, limits={**LIMITS, "in_flight_hours": -1}))["reason"] == "limits_invalid"
    for key in ("day_cap_anthropic", "day_cap_total", "total_cap_openai", "total_cap_total"):
        assert (await pg.reserve(ok, limits={**LIMITS, key: 1e30}))["reason"] == "limits_invalid", key
    assert await pg.con.fetchval("SELECT count(*) FROM trial_usage") == 0
    assert await pg.con.fetchval("SELECT count(*) FROM trial_spend_ledger") == 0
    with pytest.raises(asyncpg.PostgresError, match="trial_invalid_kind"):
        await pg.reserve(ok, kind="reading")


@pytest.mark.asyncio
async def test_daily_and_total_limits_count_consumed_but_not_released(pg):
    uid = await pg.user()
    await pg.account(uid)
    limits = {**LIMITS, "day_count": 2, "total_count": 3, "in_flight_hours": 0}
    first = await pg.reserve(uid, limits=limits)
    await pg.settle(uid, first["reservation_id"], "released")           # released does not count
    a = await pg.reserve(uid, limits=limits)
    await pg.settle(uid, a["reservation_id"], "settled", 0.1)
    b = await pg.reserve(uid, limits=limits)
    assert a["granted"] and b["granted"]
    assert (await pg.reserve(uid, limits=limits))["reason"] == "daily_limit"
    await pg.con.execute("UPDATE trial_usage SET vn_day = vn_day - 1 WHERE status = 'reserved'")
    await pg.settle(uid, b["reservation_id"], "settled", 0.1)
    await pg.con.execute("UPDATE trial_usage SET vn_day = vn_day - 1")
    c = await pg.reserve(uid, limits=limits)
    assert c["granted"]
    assert (await pg.reserve(uid, limits=limits))["reason"] == "total_limit"
    # Writing has its own counters.
    assert (await pg.reserve(uid, kind="writing", limits=limits))["granted"]


@pytest.mark.asyncio
async def test_site_budget_day_and_total_caps_stop_a_new_reservation(pg):
    a, b = await pg.user(), await pg.user()
    await pg.account(a)
    await pg.account(b)
    limits = {**LIMITS, "reserve_usd": 2, "day_usd_cap": 3, "total_usd_cap": 100}
    assert (await pg.reserve(a, limits=limits))["granted"]
    assert (await pg.reserve(b, limits=limits))["reason"] == "day_budget"
    limits = {**LIMITS, "reserve_usd": 2, "day_usd_cap": 100, "total_usd_cap": 3}
    assert (await pg.reserve(b, limits=limits))["reason"] == "total_budget"


@pytest.mark.asyncio
async def test_a_settled_line_counts_its_cost_but_never_more_than_it_reserved(pg):
    a, b = await pg.user(), await pg.user()
    await pg.account(a)
    await pg.account(b)
    limits = {**LIMITS, "reserve_usd": 1, "day_usd_cap": 1.5, "total_usd_cap": 100}
    r = await pg.reserve(a, limits=limits)
    result = await pg.settle(a, r["reservation_id"], "settled", 9.0)        # overrun
    assert result["overrun"] is True and result["status"] == "consumed"
    assert (await pg.reserve(b, limits=limits))["reason"] == "day_budget"   # 1 counted, not 9
    ok_limits = {**limits, "day_usd_cap": 2}
    assert (await pg.reserve(b, limits=ok_limits))["granted"]


@pytest.mark.asyncio
async def test_erasing_an_account_never_lowers_the_site_spend(pg):
    a, b = await pg.user(), await pg.user()
    await pg.account(a)
    await pg.account(b)
    limits = {**LIMITS, "reserve_usd": 2, "day_usd_cap": 3, "total_usd_cap": 3}
    r = await pg.reserve(a, limits=limits)
    await pg.settle(a, r["reservation_id"], "settled", 2.0)
    assert (await pg.reserve(b, limits=limits))["reason"] == "day_budget"
    # Erasure of the account that spent: its usage rows go (here through the cascade), the spend stays.
    await pg.con.execute("DELETE FROM trial_usage WHERE user_id = $1", a)
    await pg.con.execute("DELETE FROM trial_accounts WHERE user_id = $1", a)
    await pg.con.execute("DELETE FROM users WHERE id = $1", a)
    assert await pg.con.fetchval("SELECT count(*) FROM trial_usage") == 0
    assert (await pg.reserve(b, limits=limits))["reason"] == "day_budget"
    old = {**limits, "day_usd_cap": 100}
    assert (await pg.reserve(b, limits=old))["reason"] == "total_budget"
    assert await pg.con.fetchval("SELECT sum(spent_usd) FROM trial_spend_ledger") == 2


def _split(**kw) -> dict:
    return {**LIMITS, "in_flight_hours": 0, **kw}


@pytest.mark.asyncio
async def test_each_provider_has_its_own_day_and_total_cap_and_a_combined_one(pg):
    uid = await pg.user()
    await pg.account(uid)
    two = _split(day_count=50, total_count=500, reserve_anthropic_usd=1, reserve_openai_usd=0.5)
    # anthropic day cap hit first (1 + 1 > 1.5) while openai and the combined cap still have room
    assert (await pg.reserve(uid, limits={**two, "day_cap_anthropic": 1.5}))["granted"]
    assert (await pg.reserve(uid, limits={**two, "day_cap_anthropic": 1.5}))["reason"] == "day_budget"
    # openai day cap (0.5 + 0.5 > 0.8) stops it although anthropic has room
    assert (await pg.reserve(uid, limits={**two, "day_cap_openai": 0.8}))["reason"] == "day_budget"
    # the combined day cap (1.5 + 1.5 > 2.5) stops it although each provider is under its own
    assert (await pg.reserve(uid, limits={**two, "day_cap_total": 2.5}))["reason"] == "day_budget"
    # total caps follow the same three rules
    assert (await pg.reserve(uid, limits={**two, "total_cap_anthropic": 1.5}))["reason"] == "total_budget"
    assert (await pg.reserve(uid, limits={**two, "total_cap_openai": 0.8}))["reason"] == "total_budget"
    assert (await pg.reserve(uid, limits={**two, "total_cap_total": 2.5}))["reason"] == "total_budget"
    assert (await pg.reserve(uid, limits=two))["granted"]


@pytest.mark.asyncio
async def test_the_ledger_and_usage_split_by_provider_and_settle_each_one(pg):
    uid = await pg.user()
    await pg.account(uid)
    two = _split(reserve_anthropic_usd=1, reserve_openai_usd=0.5)
    r = await pg.reserve(uid, limits=two)
    rows = {k: float(v) for k, v in await pg.con.fetch("SELECT provider, spent_usd FROM trial_spend_ledger")}
    assert rows == {"anthropic": 1, "openai": 0.5}
    assert await pg.con.fetchval("SELECT reserved_usd FROM trial_usage") == 1.5
    result = await pg.settle(uid, r["reservation_id"], "settled", 0.25, 0.9)    # anthropic cheaper, openai overran
    assert result["overrun"] is True
    rows = {k: float(v) for k, v in await pg.con.fetch("SELECT provider, spent_usd FROM trial_spend_ledger")}
    assert rows == {"anthropic": 0.25, "openai": 0.5}                            # openai never counts above its hold
    assert float(await pg.con.fetchval("SELECT actual_usd FROM trial_usage")) == pytest.approx(1.15)
    r2 = await pg.reserve(uid, limits=two)
    await pg.settle(uid, r2["reservation_id"], "released")
    rows = {k: float(v) for k, v in await pg.con.fetch("SELECT provider, spent_usd FROM trial_spend_ledger")}
    assert rows == {"anthropic": 0.25, "openai": 0.5}
    r3 = await pg.reserve(uid, limits=two)
    await pg.settle(uid, r3["reservation_id"], "settled")                        # no actuals: they cost what they held
    rows = {k: float(v) for k, v in await pg.con.fetch("SELECT provider, spent_usd FROM trial_spend_ledger")}
    assert rows == {"anthropic": 1.25, "openai": 1.0}


@pytest.mark.asyncio
async def test_holds_with_more_than_four_decimals_are_rounded_once_and_stay_consistent(pg):
    a, b = await pg.user(), await pg.user()
    await pg.account(a)
    await pg.account(b)
    odd = _split(reserve_anthropic_usd=0.12345, reserve_openai_usd=0.23455)
    r = await pg.reserve(a, limits=odd)
    assert r["granted"], r
    row = await pg.con.fetchrow(
        "SELECT reserved_anthropic_usd a, reserved_openai_usd o, reserved_usd t FROM trial_usage")
    assert (float(row["a"]), float(row["o"]), float(row["t"])) == (0.1235, 0.2346, 0.3581)
    rows = {k: float(v) for k, v in await pg.con.fetch("SELECT provider, spent_usd FROM trial_spend_ledger")}
    assert rows == {"anthropic": 0.1235, "openai": 0.2346}
    # the caps compare the rounded values: exactly at the cap is allowed, one step over is not
    edge = _split(reserve_anthropic_usd=0.12345, reserve_openai_usd=0.23455,
                  day_cap_anthropic=0.247, day_cap_openai=0.4692, day_cap_total=0.7162)
    assert (await pg.reserve(b, limits=edge))["granted"]
    assert (await pg.reserve(b, limits={**edge, "day_cap_anthropic": 0.2469}))["reason"] == "day_budget"
    # a settle with extra decimals stores and counts the rounded figure
    await pg.settle(a, r["reservation_id"], "settled", 0.10004, 0.23455)
    rows = {k: float(v) for k, v in await pg.con.fetch("SELECT provider, spent_usd FROM trial_spend_ledger")}
    assert rows["anthropic"] == pytest.approx(0.1 + 0.1235) and rows["openai"] == pytest.approx(0.2346 * 2)
    assert (await pg.reserve(b, limits={**odd, "reserve_anthropic_usd": 1e9}))["reason"] == "limits_invalid"


@pytest.mark.asyncio
async def test_usage_reserved_is_always_the_provider_sum(pg):
    uid = await pg.user()
    await pg.account(uid)
    with pytest.raises(asyncpg.CheckViolationError):
        await pg.con.execute(
            "INSERT INTO trial_usage (user_id, kind, vn_day, status, request_key, reserved_anthropic_usd, "
            f"reserved_openai_usd, reserved_usd) VALUES ('{uid}', 'speaking', current_date, 'reserved', "
            "gen_random_uuid(), 1, 1, 5)")


@pytest.mark.asyncio
async def test_the_ledger_follows_reserve_settle_and_release(pg):
    uid = await pg.user()
    await pg.account(uid)
    limits = {**LIMITS, "reserve_usd": 1.5, "in_flight_hours": 0}
    first = await pg.reserve(uid, limits=limits)
    assert await pg.con.fetchval("SELECT spent_usd FROM trial_spend_ledger WHERE provider = 'anthropic'") == 1.5
    await pg.settle(uid, first["reservation_id"], "settled", 0.5)       # cost 0.5 of 1.5 reserved
    assert await pg.con.fetchval("SELECT spent_usd FROM trial_spend_ledger WHERE provider = 'anthropic'") == 0.5
    second = await pg.reserve(uid, limits=limits)
    assert await pg.con.fetchval("SELECT spent_usd FROM trial_spend_ledger WHERE provider = 'anthropic'") == 2.0
    await pg.settle(uid, second["reservation_id"], "released")
    assert await pg.con.fetchval("SELECT spent_usd FROM trial_spend_ledger WHERE provider = 'anthropic'") == 0.5
    third = await pg.reserve(uid, limits=limits)
    await pg.settle(uid, third["reservation_id"], "settled", 9.0)        # overrun counts what was reserved
    assert await pg.con.fetchval("SELECT spent_usd FROM trial_spend_ledger WHERE provider = 'anthropic'") == 2.0


@pytest.mark.asyncio
async def test_settle_is_scoped_to_the_reservation_user_and_status(pg):
    a, b = await pg.user(), await pg.user()
    await pg.account(a)
    await pg.account(b)
    r = await pg.reserve(a)
    rid = r["reservation_id"]
    with pytest.raises(asyncpg.PostgresError, match="reservation_not_found"):
        await pg.settle(b, rid)                                              # someone else's id
    with pytest.raises(asyncpg.PostgresError, match="reservation_not_found"):
        await pg.settle(a, uuid4())
    with pytest.raises(asyncpg.PostgresError, match="trial_invalid_outcome"):
        await pg.settle(a, rid, "refunded")
    for bad in (Decimal("NaN"), Decimal("Infinity"), Decimal("-Infinity"), Decimal("-1")):
        with pytest.raises(asyncpg.PostgresError, match="trial_invalid_amount"):
            await pg.settle(a, rid, "settled", bad)
    assert (await pg.settle(a, rid, "timeout_settled", 0.2))["status"] == "consumed"
    assert await pg.con.fetchval("SELECT reason FROM trial_usage WHERE id = $1", rid) == "timeout_settled"
    with pytest.raises(asyncpg.PostgresError, match="reservation_not_found"):
        await pg.settle(a, rid)                                              # second settle charges nothing


@pytest.mark.asyncio
async def test_twenty_parallel_reserves_grant_exactly_the_daily_limit(pg):
    uid = await pg.user()
    await pg.account(uid)
    limits = {**LIMITS, "day_count": 5, "total_count": 50, "in_flight_hours": 0}
    cons = [await pg.connect() for _ in range(20)]
    results = await asyncio.gather(*(pg.reserve(uid, limits=limits, con=c) for c in cons))
    assert sum(1 for r in results if r["granted"]) == 5
    assert sorted({r["reason"] for r in results}) == ["daily_limit", "ok"]
    assert await pg.con.fetchval("SELECT count(*) FROM trial_usage WHERE status = 'reserved'") == 5


@pytest.mark.asyncio
async def test_ten_parallel_reserves_with_one_in_flight_slot_grant_one(pg):
    uid = await pg.user()
    await pg.account(uid)
    cons = [await pg.connect() for _ in range(10)]
    results = await asyncio.gather(*(pg.reserve(uid, con=c) for c in cons))
    assert sum(1 for r in results if r["granted"]) == 1
    assert {r["reason"] for r in results} == {"ok", "in_flight"}


@pytest.mark.asyncio
async def test_parallel_reserves_of_many_users_never_pass_the_site_cap(pg):
    users = [await pg.user() for _ in range(12)]
    for uid in users:
        await pg.account(uid)
    limits = {**LIMITS, "reserve_usd": 1, "day_usd_cap": 4, "total_usd_cap": 100}
    cons = [await pg.connect() for _ in users]
    results = await asyncio.gather(*(pg.reserve(u, limits=limits, con=c) for u, c in zip(users, cons)))
    assert sum(1 for r in results if r["granted"]) == 4


@pytest.mark.asyncio
async def test_reserve_requires_read_committed(pg):
    uid = await pg.user()
    await pg.account(uid)
    tx = pg.con.transaction(isolation="repeatable_read")
    await tx.start()
    try:
        with pytest.raises(asyncpg.PostgresError, match="read_committed"):
            await pg.reserve(uid)
    finally:
        await tx.rollback()


# ── data rules ──────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_speaking_results_reject_urls_are_unique_per_key_and_cascade_with_the_user(pg):
    uid = await pg.user()
    key = uuid4()
    await pg.con.execute("INSERT INTO trial_speaking_results (user_id, request_key, audio_path) VALUES ($1, $2, 'u/a.webm')", uid, key)
    with pytest.raises(asyncpg.CheckViolationError):
        await pg.con.execute("INSERT INTO trial_speaking_results (user_id, request_key, audio_path) VALUES ($1, $2, 'https://x/a')", uid, uuid4())
    with pytest.raises(asyncpg.UniqueViolationError):
        await pg.con.execute("INSERT INTO trial_speaking_results (user_id, request_key) VALUES ($1, $2)", uid, key)
    await pg.con.execute("DELETE FROM users WHERE id = $1", uid)
    assert await pg.con.fetchval("SELECT count(*) FROM trial_speaking_results") == 0


@pytest.mark.asyncio
async def test_writing_submissions_and_usage_are_unique_per_user_and_key(pg):
    uid = await pg.user()
    key = uuid4()
    await pg.con.execute("INSERT INTO trial_writing_submissions (user_id, request_key, task, essay_text) VALUES ($1, $2, 2, 'x')", uid, key)
    with pytest.raises(asyncpg.UniqueViolationError):
        await pg.con.execute("INSERT INTO trial_writing_submissions (user_id, request_key, task, essay_text) VALUES ($1, $2, 1, 'y')", uid, key)
    with pytest.raises(asyncpg.CheckViolationError):
        await pg.con.execute("INSERT INTO trial_writing_submissions (user_id, request_key, task, essay_text) VALUES ($1, $2, 3, 'y')", uid, uuid4())


# ── rollback ────────────────────────────────────────────────────────────────

@pytest.mark.asyncio
async def test_rollback_refuses_while_trial_data_or_audio_exists_and_then_keeps_the_mark(pg):
    uid = await pg.user(is_active=True)
    await pg.account(uid)
    with pytest.raises(asyncpg.PostgresError, match="trial tables still hold rows"):
        await pg.con.execute(pg.sql(ROLLBACK))
    await pg.con.execute("ROLLBACK")
    assert await pg.con.fetchval("SELECT count(*) FROM trial_accounts") == 1
    await pg.con.execute("DELETE FROM trial_accounts")
    await pg.con.execute(f"INSERT INTO {pg.schema}_st.objects (bucket_id) VALUES ('trial-audio')")
    with pytest.raises(asyncpg.PostgresError, match="trial-audio still holds objects"):
        await pg.con.execute(pg.sql(ROLLBACK))
    await pg.con.execute("ROLLBACK")
    await pg.con.execute(f"DELETE FROM {pg.schema}_st.objects")
    mark = await pg.mark(uid)
    await pg.con.execute(pg.sql(ROLLBACK))
    for table in TRIAL_TABLES:
        assert await pg.con.fetchval(f"SELECT to_regclass('{pg.schema}.{table}')") is None
    assert await pg.con.fetchval(
        "SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
        "WHERE n.nspname = $1 AND p.proname IN ('fn_trial_reserve', 'fn_trial_settle')", pg.schema) == 0
    assert await pg.con.fetchval(f"SELECT count(*) FROM {pg.schema}_st.buckets WHERE id = 'trial-audio'") == 0
    # The monotonic mark, its function and its trigger stay.
    assert await pg.mark(uid) == mark
    assert await pg.con.fetchval(
        "SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_users_zz_first_activated_at' AND NOT tgisinternal") == 1
    await pg.con.execute("UPDATE users SET first_activated_at = NULL WHERE id = $1", uid)
    assert await pg.mark(uid) == mark
