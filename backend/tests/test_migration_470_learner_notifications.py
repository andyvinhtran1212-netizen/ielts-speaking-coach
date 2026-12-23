"""Migration 470 (G11-T08 / NOTIFY-0079, Mục 750 PR 1): learner notifications schema.

Static contract tests always run. The PostgreSQL half creates a disposable local
database on TEST_PG_URL (REQUIRE_PG=1 forbids skips), mimics hosted Supabase
(NOSUPERUSER runner with permissive default ACLs), applies 470 twice, and
exercises (a)-(g) from specs/0079-learner-notifications/tasks.md plus account
erasure cleanup and rollback safety.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

import pytest

from services import account_data_inventory as inv

BACKEND = Path(__file__).resolve().parents[1]
NAME = "470_learner_notifications.sql"
SQL = (BACKEND / "migrations" / NAME).read_text(encoding="utf-8")
ROLLBACK_SQL = (BACKEND / "migrations" / "rollback" / NAME).read_text(encoding="utf-8")
OWNER = "notify470_runner"
DB_URL = os.environ.get("TEST_PG_URL", "")

EXPECTED_KINDS = (
    "assignment_new",
    "reminder",
    "center_notice",
    "due_soon",
    "overdue",
    "result_ready",
    "course_test_released",
    "enrollment_order",
    "credits_granted",
    "course_expiring",
    "course_expired",
    "credits_low",
    "credits_out",
    "mock_assigned",
    "mock_closing",
    "mock_result",
    "feedback_reply",
    "maintenance",
    "survey_open",
    "survey_reminder",
)

EXPECTED_TABLES = (
    "notification_broadcasts",
    "learner_notifications",
    "notification_event_keys",
    "notification_email_prefs",
)


def _strip_comments(sql_text: str) -> str:
    return re.sub(r"--[^\n]*", "", sql_text)


CODE = _strip_comments(SQL)
ROLLBACK_CODE = _strip_comments(ROLLBACK_SQL)


# ── Static contracts (always run) ────────────────────────────────────────────

def test_one_transaction_with_lock_timeout_and_all_tables_and_kinds():
    assert CODE.strip().startswith("BEGIN;") and CODE.strip().endswith("COMMIT;")
    assert "SET LOCAL lock_timeout = '5s';" in CODE
    for table in EXPECTED_TABLES:
        assert f"CREATE TABLE IF NOT EXISTS public.{table}" in CODE
        assert f"ALTER TABLE public.{table} ENABLE ROW LEVEL SECURITY;" in CODE
        assert f"REVOKE ALL ON TABLE public.{table} FROM PUBLIC, anon, authenticated, service_role;" in CODE
    # Broadcast audit rows are never deleted by service_role.
    assert "GRANT SELECT, INSERT, UPDATE ON TABLE public.notification_broadcasts TO service_role;" in CODE
    for kind in EXPECTED_KINDS:
        assert f"'{kind}'" in CODE, kind
    assert "CREATE UNIQUE INDEX IF NOT EXISTS uq_learner_notifications_group_unread" in CODE


def test_functions_are_pinned_definer_with_pg_temp_last_and_service_only():
    assert CODE.count("SECURITY DEFINER") >= 3
    for sig in (
        "public.fn_notify(uuid, text, text, jsonb, jsonb, text, text, uuid)",
        "public.fn_notify_batch(jsonb)",
        "public.fn_notifications_purge(integer)",
    ):
        assert f"REVOKE ALL ON FUNCTION {sig}\n    FROM PUBLIC, anon, authenticated;" in CODE
        assert f"GRANT EXECUTE ON FUNCTION {sig}\n    TO service_role;" in CODE
    for match in re.finditer(r"SET search_path\s*=\s*([^\n]+)", CODE):
        value = match.group(1).strip().rstrip(";")
        assert value.endswith("pg_temp"), f"search_path must end in pg_temp: {value}"
    # No empty search_path (violates migration 358 / client_write_invariant).
    assert "SET search_path = ''" not in CODE
    # 'public' is not a role name in has_function_privilege(); must use aclexplode grantee = 0.
    assert "has_function_privilege('public'" not in CODE
    assert "a.grantee = 0" in CODE
    # Deterministic lock order in fn_notify_batch prevents deadlocks under concurrent batches.
    assert "ORDER BY value->>'user_id', value->>'kind', value->>'group_key', value->>'dedupe_key'" in CODE


def test_postconditions_and_rollback_safety():
    for marker in (
        "service_role_missing",
        "notify_table_missing:",
        "notify_rls_disabled:",
        "notify_table_client_privilege:",
        "notify_table_service_missing:",
        "notify_group_unique_index_missing",
        "notify_fn_missing:",
        "notify_fn_client_executable:",
        "notify_fn_service_missing:",
        "notify_fn_not_pinned_definer:",
        "notify_fn_search_path_invalid:",
    ):
        assert marker in CODE, marker

    assert ROLLBACK_CODE.strip().startswith("BEGIN;") and ROLLBACK_CODE.strip().endswith("COMMIT;")
    assert "aver.allow_notify_rollback" in ROLLBACK_CODE
    assert "status = 'sent'" in ROLLBACK_CODE
    assert ROLLBACK_CODE.index("DROP FUNCTION IF EXISTS") < ROLLBACK_CODE.index("DROP TABLE IF EXISTS")


def test_account_data_inventory_entries_match_spec():
    assert inv.action_for("learner_notifications", "user_id") == "delete"
    assert inv.action_for("notification_email_prefs", "user_id") == "delete"
    assert inv.action_for("notification_broadcasts", "created_by") == "staff_actor"
    assert any(
        p.table == "notification_broadcasts"
        and p.column == "audience"
        and p.path == "ids"
        and p.action == "keep"
        for p in inv.JSON_PATHS
    )


# ── PostgreSQL 17 integration harness ────────────────────────────────────────

def _url(database: str) -> str:
    parsed = urlparse(DB_URL)
    if (
        parsed.scheme not in {"postgres", "postgresql"}
        or parsed.hostname not in {"localhost", "127.0.0.1", "::1"}
        or parsed.query
    ):
        raise RuntimeError("Migration tests require a local disposable database URL without query overrides")
    return parsed._replace(path=f"/{database}").geturl()


def _env() -> dict:
    env = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
    env["PGCONNECT_TIMEOUT"] = "10"
    return env


def _psql_args(database: str, *, app: str = "notify470") -> list[str]:
    url = _url(database)
    url += ("&" if "?" in url else "?") + f"application_name={app}"
    return ["psql", url, "-X", "-v", "ON_ERROR_STOP=1", "-tAq"]


def _sql(database: str, query: str, *, timeout: int = 60) -> str:
    result = subprocess.run(
        [*_psql_args(database), "-c", query],
        capture_output=True, text=True, timeout=timeout, env=_env(),
    )
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


def _apply_file(database: str, text: str) -> None:
    result = subprocess.run(
        [*_psql_args(database), "-f", "-"],
        input=f"SET ROLE {OWNER};\n{text}",
        capture_output=True, text=True, timeout=120, env=_env(),
    )
    if result.returncode:
        raise RuntimeError(result.stderr)


def _require_pg() -> None:
    try:
        available = bool(DB_URL) and bool(shutil.which("psql")) and _sql("postgres", "SELECT 1") == "1"
    except Exception:
        available = False
    if not available:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 470 verification")
        pytest.skip("Local PostgreSQL unavailable")
    _sql(
        "postgres",
        f"""DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='{OWNER}') THEN
            CREATE ROLE {OWNER} NOSUPERUSER NOBYPASSRLS NOLOGIN;
          END IF;
        END $$;""",
    )
    _sql("postgres", "ALTER ROLE service_role BYPASSRLS")


@pytest.fixture()
def pg_db():
    _require_pg()
    db_name = f"notify470_{uuid4().hex[:12]}"
    _sql("postgres", f"CREATE DATABASE {db_name};")
    try:
        _sql(
            db_name,
            f"""
            CREATE EXTENSION IF NOT EXISTS pgcrypto;
            GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role, {OWNER};
            GRANT CREATE ON SCHEMA public TO {OWNER};
            ALTER DEFAULT PRIVILEGES FOR ROLE {OWNER} IN SCHEMA public
              GRANT ALL ON TABLES TO anon, authenticated, service_role;
            ALTER DEFAULT PRIVILEGES FOR ROLE {OWNER} IN SCHEMA public
              GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
            CREATE TABLE public.users (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                email text NOT NULL,
                created_at timestamptz NOT NULL DEFAULT now()
            );
            ALTER TABLE public.users OWNER TO {OWNER};
            """,
        )
        # Apply twice to verify idempotency.
        _apply_file(db_name, SQL)
        _apply_file(db_name, SQL)
        yield db_name
    finally:
        _sql("postgres", f"DROP DATABASE IF EXISTS {db_name} WITH (FORCE);")


def _notify(db: str, user_id: str, kind: str, severity: str, group_key: str | None, dedupe_key: str) -> dict:
    gk = "NULL" if group_key is None else f"'{group_key}'"
    out = _sql(
        db,
        f"SET ROLE service_role; SELECT public.fn_notify("
        f"'{user_id}'::uuid, '{kind}', '{severity}', "
        f"'{{\"type\":\"class_item\",\"id\":\"item-1\"}}'::jsonb, "
        f"'{{\"assignment_title\":\"Bài 1\"}}'::jsonb, {gk}, '{dedupe_key}', NULL);",
    )
    return json.loads(out)


def test_pg_fn_notify_dedupe_grouping_read_warning_concurrency_purge_and_erasure(pg_db: str):
    user_id = _sql(pg_db, "INSERT INTO public.users(email) VALUES ('a@example.test') RETURNING id;")
    staff_id = _sql(pg_db, "INSERT INTO public.users(email) VALUES ('s@example.test') RETURNING id;")

    # (a) Duplicate dedupe_key returns created then duplicate.
    r1 = _notify(pg_db, user_id, "assignment_new", "normal", "grp-1", "dk-1")
    r2 = _notify(pg_db, user_id, "assignment_new", "normal", "grp-1", "dk-1")
    assert r1["status"] == "created" and r1["notification_id"]
    assert r2["status"] == "duplicate" and r2["notification_id"] is None

    # (b) Same unread normal group merges into one row with event_count=2.
    r3 = _notify(pg_db, user_id, "assignment_new", "normal", "grp-1", "dk-2")
    assert r3["status"] == "grouped" and r3["notification_id"] == r1["notification_id"]
    assert _sql(pg_db, f"SELECT event_count FROM public.learner_notifications WHERE id = '{r1['notification_id']}';") == "2"

    # (c) After read_at is set, same group creates a new row.
    _sql(pg_db, f"UPDATE public.learner_notifications SET read_at = now() WHERE id = '{r1['notification_id']}';")
    r4 = _notify(pg_db, user_id, "assignment_new", "normal", "grp-1", "dk-3")
    assert r4["status"] == "created" and r4["notification_id"] != r1["notification_id"]

    # (d) Warning severity never groups.
    w1 = _notify(pg_db, user_id, "overdue", "warning", "grp-warn", "dk-w1")
    w2 = _notify(pg_db, user_id, "overdue", "warning", "grp-warn", "dk-w2")
    assert w1["status"] == "created" and w2["status"] == "created"
    assert w1["notification_id"] != w2["notification_id"]

    # (e) 20 concurrent calls on the same group collapse into one row with event_count=20.
    def _call(i: int) -> dict:
        return _notify(pg_db, user_id, "due_soon", "normal", "grp-race", f"dk-race-{i}")

    with ThreadPoolExecutor(max_workers=10) as pool:
        results = list(pool.map(_call, range(20)))
    statuses = [r["status"] for r in results]
    assert statuses.count("created") == 1
    assert statuses.count("grouped") == 19
    assert _sql(
        pg_db,
        f"SELECT count(*) || ':' || max(event_count) FROM public.learner_notifications "
        f"WHERE user_id = '{user_id}' AND kind = 'due_soon' AND group_key = 'grp-race';",
    ) == "1:20"

    # (f) authenticated and anon cannot SELECT tables or EXECUTE functions.
    for role in ("authenticated", "anon"):
        for table in EXPECTED_TABLES:
            with pytest.raises(RuntimeError):
                _sql(pg_db, f"SET ROLE {role}; SELECT 1 FROM public.{table} LIMIT 1;")
        with pytest.raises(RuntimeError):
            _sql(pg_db, f"SET ROLE {role}; SELECT public.fn_notifications_purge(90);")

    # (g) fn_notifications_purge(90) removes notifications > 90d and keys > 120d.
    _sql(
        pg_db,
        f"UPDATE public.learner_notifications SET last_event_at = now() - interval '95 days' WHERE id = '{r1['notification_id']}';"
        f"UPDATE public.notification_event_keys SET created_at = now() - interval '125 days' WHERE dedupe_key = 'dk-1';"
        f"UPDATE public.notification_event_keys SET created_at = now() - interval '100 days' WHERE dedupe_key = 'dk-2';",
    )
    purged = json.loads(_sql(pg_db, "SET ROLE service_role; SELECT public.fn_notifications_purge(90);"))
    assert purged["notifications_deleted"] >= 1
    assert purged["event_keys_deleted"] == 1
    assert _sql(pg_db, "SELECT count(*) FROM public.notification_event_keys WHERE dedupe_key = 'dk-2';") == "1"

    # (h) Account erasure: deleting a learner removes all their notifications and email prefs.
    _sql(pg_db, f"INSERT INTO public.notification_email_prefs(user_id) VALUES ('{user_id}');")
    _sql(pg_db, f"DELETE FROM public.users WHERE id = '{user_id}';")
    assert _sql(pg_db, f"SELECT count(*) FROM public.learner_notifications WHERE user_id = '{user_id}';") == "0"
    assert _sql(pg_db, f"SELECT count(*) FROM public.notification_email_prefs WHERE user_id = '{user_id}';") == "0"

    # (i) Rollback guard refuses once a broadcast is sent, succeeds with override.
    _sql(
        pg_db,
        f"INSERT INTO public.notification_broadcasts(created_by, created_role, kind, title, body, audience, channels, request_key, status) "
        f"VALUES ('{staff_id}', 'admin', 'center_notice', 'Test', 'Body', '{{\"type\":\"all\"}}'::jsonb, "
        f"ARRAY['in_app'], 'req-key-0001', 'sent');",
    )
    with pytest.raises(RuntimeError, match="sent rows"):
        _apply_file(pg_db, ROLLBACK_SQL)
    _apply_file(pg_db, f"SET aver.allow_notify_rollback = 'on';\n{ROLLBACK_SQL}")
    assert _sql(pg_db, "SELECT pg_catalog.to_regclass('public.learner_notifications') IS NULL;") == "t"


def test_pg_fn_notify_batch_concurrent_reversed_order_no_deadlock(pg_db: str):
    user_ids = [
        _sql(pg_db, f"INSERT INTO public.users(email) VALUES ('u{i}@example.test') RETURNING id;")
        for i in range(4)
    ]

    def _build_batch(tag: str, reverse: bool) -> list[dict]:
        items = [
            {
                "user_id": uid,
                "kind": "assignment_new",
                "severity": "normal",
                "target": {"type": "class_item", "id": f"item-{g}"},
                "params": {"assignment_title": f"Bài {g}"},
                "group_key": f"grp-{g}",
                "dedupe_key": f"dk-{tag}-{ui}-{g}",
            }
            for ui, uid in enumerate(user_ids)
            for g in range(5)
        ]
        return list(reversed(items)) if reverse else items

    def _run_batch(args: tuple[str, bool]) -> dict:
        tag, reverse = args
        payload = json.dumps(_build_batch(tag, reverse)).replace("'", "''")
        out = _sql(pg_db, f"SET ROLE service_role; SELECT public.fn_notify_batch('{payload}'::jsonb);")
        return json.loads(out)

    # Run two overlapping batches in opposite order concurrently (repeated rounds).
    for rnd in range(5):
        with ThreadPoolExecutor(max_workers=2) as pool:
            res = list(pool.map(_run_batch, [(f"fwd-{rnd}", False), (f"rev-{rnd}", True)]))
        for r in res:
            assert r["created"] + r["grouped"] == 20
            assert r["duplicate"] == 0

    assert _sql(
        pg_db,
        "SELECT count(*) || ':' || sum(event_count) FROM public.learner_notifications "
        "WHERE kind = 'assignment_new';",
    ) == "20:200"
