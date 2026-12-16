"""Migration 517: atomic DB-level delete guards for quiz_banks & listening_tests (D-247 A3).

Offline registry checks verify register.tsv and forward-policy.tsv entries
(repository-wide SQL/trigger/privilege scanners run in their dedicated suites).
The PostgreSQL behavioural & concurrency suite runs whenever TEST_PG_URL points
to a disposable localhost cluster (enforced with REQUIRE_PG=1 in CI PG17) and
proves:
  1) Pre-517 hole: deleting quiz_banks or listening_tests previously erased
     learner sessions/attempts and cleared course_lessons.practice_bank_id;
  2) Forward 517 + idempotent re-apply: all 13 FKs (11 learner/lesson tables +
     2 class_assignment_content_locks FKs) use ON DELETE NO ACTION, no cascading
     child FK remains on listening_exercises, triggers
     trg_guard_class_assignment_content_target and
     trg_guard_listening_test_delete_references and their SECURITY DEFINER
     functions fn_guard_class_assignment_content_target and
     fn_guard_listening_test_delete_references are active in pg_trigger / pg_proc
     with pinned search_path and zero API-role EXECUTE, and RLS is enabled on
     class_assignment_content_locks;
  3) Independent refusal for every quiz_banks usage source (including
     quiz_attempts-only and quiz_word_stats-only) and every listening_tests
     usage source (including scheduled future publish_at published assignments),
     while unused banks/bundles, naturally expired assignments, and
     single-statement user cascades still delete cleanly;
  4) True two-connection asyncpg lock-wait concurrency races across BOTH commit
     orders at BOTH READ COMMITTED and REPEATABLE READ;
  5) Preflight orphan rejection, historical course_writing_drafts orphan NOT
     VALID resilience, index-ownership mismatch rejection & pre-existing index
     preservation on rollback, and rollback/517 + re-apply round-trip.
"""

from __future__ import annotations

import asyncio
import os
import shutil
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest

from test_migration_240_core_attempt_evidence import DB, psql

REPO = Path(__file__).resolve().parents[2]
BACKEND = REPO / "backend"
MIGRATIONS = BACKEND / "migrations"
NAME = "517_quiz_bank_and_listening_test_delete_guards.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")


# ── Offline registry & forward-policy check ──────────────────────────────────


def test_registry_and_forward_policy_entries():
    register_rows = [
        line.split("\t")
        for line in (MIGRATIONS / "register.tsv").read_text(encoding="utf-8").splitlines()
        if line and not line.startswith("#")
    ]
    row_517 = next((r for r in register_rows if r[0] == "517"), None)
    assert row_517 is not None
    assert row_517[1] == NAME
    assert row_517[2] == "present"

    policy_rows = [
        line.split("\t")
        for line in (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8").splitlines()
        if line and not line.startswith("#")
    ]
    pol_517 = next((r for r in policy_rows if r[0] == NAME), None)
    assert pol_517 is not None
    assert pol_517[1] == "pending_feature"
    assert pol_517[2] == "content_delete_guards"


# ── PostgreSQL harness & helpers ─────────────────────────────────────────────


def _localise(text: str, schema: str) -> str:
    return text.replace("public.", f"{schema}.").replace("'public'", f"'{schema}'")


def _require_pg() -> None:
    try:
        available = bool(DB) and shutil.which("psql") and psql("SELECT 1") == "1"
    except Exception:
        available = False
    if not available:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 517 verification")
        pytest.skip("Local PostgreSQL unavailable")
    if psql("SELECT usesuper FROM pg_user WHERE usename=current_user") != "t":
        pytest.skip("Migration 517 probe requires a superuser on its disposable local cluster")


def _build_pre_517_schema(schema: str) -> None:
    psql(f"""
        CREATE SCHEMA {schema};
        CREATE TABLE {schema}.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
        CREATE TABLE {schema}.cohorts (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
        CREATE TABLE {schema}.courses (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
        CREATE TABLE {schema}.listening_content_packages (id uuid PRIMARY KEY DEFAULT gen_random_uuid());

        CREATE TABLE {schema}.quiz_banks (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            code text NOT NULL DEFAULT 'BANK-1',
            grammar_canonical_code text,
            meta jsonb NOT NULL DEFAULT '{{}}'::jsonb
        );
        CREATE TABLE {schema}.quiz_questions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.course_pronunciation_sets (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.quiz_sessions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.quiz_attempts (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            session_id uuid NOT NULL REFERENCES {schema}.quiz_sessions(id) ON DELETE CASCADE,
            bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.quiz_word_stats (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.course_section_submissions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.course_writing_submissions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.course_pronunciation_submissions (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id) ON DELETE CASCADE
        );
        -- Migration 194 originally created course_writing_drafts without a bank_id FK.
        CREATE TABLE {schema}.course_writing_drafts (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            bank_id uuid NOT NULL
        );
        -- Migration 506 created practice_bank_id with ON DELETE SET NULL.
        CREATE TABLE {schema}.course_lessons (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            course_id uuid NOT NULL REFERENCES {schema}.courses(id) ON DELETE RESTRICT,
            practice_bank_id uuid REFERENCES {schema}.quiz_banks(id) ON DELETE SET NULL
        );
        CREATE TABLE {schema}.class_assignments (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            cohort_id uuid NOT NULL REFERENCES {schema}.cohorts(id) ON DELETE CASCADE,
            skill text NOT NULL,
            content_id uuid,
            status text NOT NULL DEFAULT 'published',
            publish_at timestamptz,
            due_at timestamptz
        );

        CREATE TABLE {schema}.listening_tests (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            content_package_id uuid REFERENCES {schema}.listening_content_packages(id) ON DELETE RESTRICT
        );
        CREATE TABLE {schema}.listening_audit (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            test_id uuid NOT NULL UNIQUE REFERENCES {schema}.listening_tests(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.listening_content (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            test_id uuid REFERENCES {schema}.listening_tests(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.listening_exercises (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            content_id uuid NOT NULL REFERENCES {schema}.listening_content(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.listening_test_attempts (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            test_id uuid NOT NULL REFERENCES {schema}.listening_tests(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.dictation_attempts (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            test_id uuid NOT NULL REFERENCES {schema}.listening_tests(id) ON DELETE CASCADE
        );
        CREATE TABLE {schema}.listening_attempts (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id uuid NOT NULL REFERENCES {schema}.users(id) ON DELETE CASCADE,
            exercise_id uuid NOT NULL REFERENCES {schema}.listening_exercises(id) ON DELETE CASCADE
        );

        GRANT USAGE ON SCHEMA {schema} TO service_role;
        GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA {schema} TO service_role;
    """)


def _count(schema: str, table: str, where: str = "TRUE") -> int:
    return int(psql(f"SELECT count(*) FROM {schema}.{table} WHERE {where}"))


def _exec_error(sql: str, *, role: str | None = "service_role") -> tuple[str | None, str]:
    """Execute `sql` over asyncpg; return (sqlstate, message) or (None, '')."""
    async def run():
        conn = await asyncpg.connect(DB)
        try:
            if role:
                await conn.execute(f"SET ROLE {role}")
            await conn.execute(sql)
            return None, ""
        except asyncpg.PostgresError as exc:
            return exc.sqlstate, str(exc)
        finally:
            await conn.close()
    return asyncio.run(run())


async def _blocked_on_lock(observer, pid: int) -> bool:
    for _ in range(250):
        await observer.execute("SELECT pg_stat_clear_snapshot()")
        if await observer.fetchval(
            "SELECT wait_event_type = 'Lock' FROM pg_stat_activity WHERE pid = $1",
            pid,
        ):
            return True
        await asyncio.sleep(0.01)
    return False


def _race(
    first_sql: str,
    second_sql: str,
    *,
    second_isolation: str = "read_committed",
) -> tuple[str | None, str]:
    """Start `second`'s transaction snapshot FIRST (critical for testing
    REPEATABLE READ snapshot races), execute `first_sql` uncommitted until PG
    confirms `second_sql` blocks on a Lock, commit `first`, then finish/commit
    `second` and return `(sqlstate, message)` of `second_sql`."""
    async def run():
        first = await asyncpg.connect(DB)
        second = await asyncpg.connect(DB)
        observer = await asyncpg.connect(DB)
        task = None
        try:
            for conn in (first, second):
                await conn.execute("SET ROLE service_role")
            tx2 = second.transaction(isolation=second_isolation)
            await tx2.start()
            # Force second's transaction snapshot before first begins writing.
            await second.fetchval("SELECT 1")

            tx1 = first.transaction()
            await tx1.start()
            await first.execute(first_sql)

            task = asyncio.create_task(second.execute(second_sql))
            assert await _blocked_on_lock(observer, second.get_server_pid()), (
                "concurrent statement did not block on lock"
            )
            await tx1.commit()
            try:
                await asyncio.wait_for(task, timeout=5)
                await tx2.commit()
                return None, ""
            except asyncpg.PostgresError as exc:
                await tx2.rollback()
                return exc.sqlstate, str(exc)
        finally:
            if task is not None and not task.done():
                task.cancel()
            await observer.close()
            await first.close()
            await second.close()
    return asyncio.run(run())


@pytest.fixture(scope="module")
def pg_factory():
    _require_pg()
    psql("""DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
    END $$;""")
    created: list[str] = []

    def make() -> str:
        schema = "mig517_" + uuid4().hex[:12]
        created.append(schema)
        _build_pre_517_schema(schema)
        return schema

    try:
        yield make
    finally:
        for schema in created:
            psql(f"DROP SCHEMA IF EXISTS {schema} CASCADE")


@pytest.fixture(scope="module")
def migrated(pg_factory):
    schema = pg_factory()
    # Prove the pre-517 data-loss hole first.
    user, course, bank, test, content, exercise = (str(uuid4()) for _ in range(6))
    psql(f"""
        INSERT INTO {schema}.users (id) VALUES ('{user}');
        INSERT INTO {schema}.courses (id) VALUES ('{course}');
        INSERT INTO {schema}.quiz_banks (id) VALUES ('{bank}');
        INSERT INTO {schema}.quiz_sessions (user_id, bank_id) VALUES ('{user}', '{bank}');
        INSERT INTO {schema}.course_lessons (course_id, practice_bank_id) VALUES ('{course}', '{bank}');
        INSERT INTO {schema}.listening_tests (id) VALUES ('{test}');
        INSERT INTO {schema}.listening_content (id, test_id) VALUES ('{content}', '{test}');
        INSERT INTO {schema}.listening_exercises (id, content_id) VALUES ('{exercise}', '{content}');
        INSERT INTO {schema}.listening_test_attempts (user_id, test_id) VALUES ('{user}', '{test}');
        INSERT INTO {schema}.dictation_attempts (user_id, test_id) VALUES ('{user}', '{test}');
        INSERT INTO {schema}.listening_attempts (user_id, exercise_id) VALUES ('{user}', '{exercise}');
    """)
    psql(f"DELETE FROM {schema}.quiz_banks WHERE id = '{bank}'")
    assert _count(schema, "quiz_sessions") == 0
    assert psql(f"SELECT practice_bank_id IS NULL FROM {schema}.course_lessons") == "t"
    psql(f"DELETE FROM {schema}.listening_tests WHERE id = '{test}'")
    assert _count(schema, "listening_test_attempts") == 0
    assert _count(schema, "dictation_attempts") == 0
    assert _count(schema, "listening_attempts") == 0
    psql(f"DELETE FROM {schema}.course_lessons")

    # Apply 517 twice to verify idempotency and postconditions.
    psql(_localise(SQL, schema))
    psql(_localise(SQL, schema))
    return schema


# ── PostgreSQL behavioral tests ──────────────────────────────────────────────


def test_catalog_triggers_functions_and_lock_table_invariants(migrated):
    assert psql(
        f"SELECT count(*) FROM pg_trigger t "
        f"WHERE t.tgrelid = '{migrated}.class_assignments'::regclass "
        f"AND t.tgname = 'trg_guard_class_assignment_content_target' "
        f"AND NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')"
    ) == "1"
    assert psql(
        f"SELECT count(*) FROM pg_trigger t "
        f"WHERE t.tgrelid = '{migrated}.listening_tests'::regclass "
        f"AND t.tgname = 'trg_guard_listening_test_delete_references' "
        f"AND NOT t.tgisinternal AND t.tgenabled IN ('O', 'A')"
    ) == "1"
    for fn_sig, svc_exec in (
        ("fn_guard_class_assignment_content_target()", "f"),
        ("fn_guard_listening_test_delete_references()", "f"),
        ("fn_hard_delete_listening_test(uuid)", "t"),
    ):
        assert psql(
            f"SELECT p.prosecdef AND 'search_path=pg_catalog, pg_temp' = ANY(p.proconfig) "
            f"FROM pg_proc p WHERE p.oid = '{migrated}.{fn_sig}'::regprocedure"
        ) == "t"
        for role in ("anon", "authenticated"):
            assert psql(
                f"SELECT has_function_privilege('{role}', '{migrated}.{fn_sig}'::regprocedure, 'EXECUTE')"
            ) == "f"
        assert psql(
            f"SELECT has_function_privilege('service_role', '{migrated}.{fn_sig}'::regprocedure, 'EXECUTE')"
        ) == svc_exec
    assert psql(
        f"SELECT relrowsecurity FROM pg_class WHERE oid = '{migrated}.class_assignment_content_locks'::regclass"
    ) == "t"
    for role in ("anon", "authenticated"):
        assert psql(
            f"SELECT has_table_privilege('{role}', '{migrated}.class_assignment_content_locks'::regclass, 'SELECT,INSERT,UPDATE,DELETE')"
        ) == "f"


@pytest.mark.parametrize(
    "child_setup",
    [
        "quiz_sessions",
        "quiz_attempts",
        "quiz_word_stats",
        "course_section_submissions",
        "course_writing_submissions",
        "course_pronunciation_submissions",
        "course_writing_drafts",
        "course_lessons",
        "class_assignments_course",
    ],
)
def test_quiz_bank_delete_refused_for_every_usage_source(migrated, child_setup):
    user, cohort, course, bank, other_bank, session = (str(uuid4()) for _ in range(6))
    psql(f"""
        INSERT INTO {migrated}.users (id) VALUES ('{user}');
        INSERT INTO {migrated}.cohorts (id) VALUES ('{cohort}');
        INSERT INTO {migrated}.courses (id) VALUES ('{course}');
        INSERT INTO {migrated}.quiz_banks (id) VALUES ('{bank}'), ('{other_bank}');
        INSERT INTO {migrated}.quiz_questions (bank_id) VALUES ('{bank}');
    """)
    if child_setup == "quiz_sessions":
        psql(f"INSERT INTO {migrated}.quiz_sessions (id, user_id, bank_id) VALUES ('{session}', '{user}', '{bank}')")
    elif child_setup == "quiz_attempts":
        # Bind quiz_sessions to other_bank so ONLY quiz_attempts_bank_id_fkey guards `bank`.
        psql(f"""
            INSERT INTO {migrated}.quiz_sessions (id, user_id, bank_id) VALUES ('{session}', '{user}', '{other_bank}');
            INSERT INTO {migrated}.quiz_attempts (user_id, session_id, bank_id) VALUES ('{user}', '{session}', '{bank}');
        """)
    elif child_setup == "quiz_word_stats":
        psql(f"INSERT INTO {migrated}.quiz_word_stats (user_id, bank_id) VALUES ('{user}', '{bank}')")
    elif child_setup == "course_lessons":
        psql(f"INSERT INTO {migrated}.course_lessons (course_id, practice_bank_id) VALUES ('{course}', '{bank}')")
    elif child_setup == "class_assignments_course":
        psql(f"INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id, status) VALUES ('{cohort}', 'course', '{bank}', 'draft')")
    else:
        psql(f"INSERT INTO {migrated}.{child_setup} (user_id, bank_id) VALUES ('{user}', '{bank}')")

    state, _ = _exec_error(f"DELETE FROM {migrated}.quiz_banks WHERE id = '{bank}'")
    assert state == "23503"
    assert _count(migrated, "quiz_banks", f"id = '{bank}'") == 1
    assert _count(migrated, "quiz_questions", f"bank_id = '{bank}'") == 1


def test_unused_quiz_bank_deletes_with_questions_and_user_cascade_still_works(migrated):
    user, cohort, bank_unused, bank_used = (str(uuid4()) for _ in range(4))
    psql(f"""
        INSERT INTO {migrated}.users (id) VALUES ('{user}');
        INSERT INTO {migrated}.cohorts (id) VALUES ('{cohort}');
        INSERT INTO {migrated}.quiz_banks (id) VALUES ('{bank_unused}'), ('{bank_used}');
        INSERT INTO {migrated}.quiz_questions (bank_id) VALUES ('{bank_unused}');
        INSERT INTO {migrated}.course_pronunciation_sets (bank_id) VALUES ('{bank_unused}');
        -- A grammar assignment with the same UUID does not point to quiz_banks.
        INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id) VALUES ('{cohort}', 'grammar', '{bank_unused}');
        INSERT INTO {migrated}.quiz_sessions (user_id, bank_id) VALUES ('{user}', '{bank_used}');
        INSERT INTO {migrated}.course_writing_drafts (user_id, bank_id) VALUES ('{user}', '{bank_used}');
    """)
    state, msg = _exec_error(f"DELETE FROM {migrated}.quiz_banks WHERE id = '{bank_unused}'")
    assert state is None, msg
    assert _count(migrated, "quiz_banks", f"id = '{bank_unused}'") == 0
    assert _count(migrated, "quiz_questions", f"bank_id = '{bank_unused}'") == 0
    assert _count(migrated, "course_pronunciation_sets", f"bank_id = '{bank_unused}'") == 0

    # Deleting the user cascades their learner rows; afterward bank_used is unused and deletes cleanly.
    u_state, u_msg = _exec_error(f"DELETE FROM {migrated}.users WHERE id = '{user}'")
    assert u_state is None, u_msg
    b_state, b_msg = _exec_error(f"DELETE FROM {migrated}.quiz_banks WHERE id = '{bank_used}'")
    assert b_state is None, b_msg


@pytest.mark.parametrize(
    ("reason", "expected_state"),
    [
        ("listening_test_attempts", "23503"),
        ("dictation_attempts", "23503"),
        ("listening_attempts", "23503"),
        ("content_package", "55000"),
        ("active_class_assignment", "23503"),
        ("scheduled_class_assignment", "23503"),
    ],
)
def test_listening_test_delete_refused_for_every_usage_source(migrated, reason, expected_state):
    user, cohort, pkg, test, content, exercise = (str(uuid4()) for _ in range(6))
    pkg_sql = f"'{pkg}'" if reason == "content_package" else "NULL"
    psql(f"""
        INSERT INTO {migrated}.users (id) VALUES ('{user}');
        INSERT INTO {migrated}.cohorts (id) VALUES ('{cohort}');
        INSERT INTO {migrated}.listening_content_packages (id) VALUES ('{pkg}');
        INSERT INTO {migrated}.listening_tests (id, content_package_id) VALUES ('{test}', {pkg_sql});
        INSERT INTO {migrated}.listening_content (id, test_id) VALUES ('{content}', '{test}');
        INSERT INTO {migrated}.listening_exercises (id, content_id) VALUES ('{exercise}', '{content}');
    """)
    if reason in ("listening_test_attempts", "dictation_attempts"):
        psql(f"INSERT INTO {migrated}.{reason} (user_id, test_id) VALUES ('{user}', '{test}')")
    elif reason == "listening_attempts":
        psql(f"INSERT INTO {migrated}.listening_attempts (user_id, exercise_id) VALUES ('{user}', '{exercise}')")
    elif reason == "active_class_assignment":
        psql(f"INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id, status) VALUES ('{cohort}', 'listening', '{test}', 'published')")
    elif reason == "scheduled_class_assignment":
        psql(
            f"INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id, status, publish_at, due_at) "
            f"VALUES ('{cohort}', 'listening', '{test}', 'published', now() + interval '1 day', now() + interval '7 days')"
        )

    state, _ = _exec_error(f"DELETE FROM {migrated}.listening_tests WHERE id = '{test}'")
    assert state == expected_state
    assert _count(migrated, "listening_tests", f"id = '{test}'") == 1
    assert _count(migrated, "listening_content", f"id = '{content}'") == 1
    assert _count(migrated, "listening_exercises", f"id = '{exercise}'") == 1


def test_unused_listening_test_with_closed_or_naturally_expired_assignment_deletes_cleanly(migrated):
    cohort, test, content, exercise, expiring_assign = (str(uuid4()) for _ in range(5))
    psql(f"""
        INSERT INTO {migrated}.cohorts (id) VALUES ('{cohort}');
        INSERT INTO {migrated}.listening_tests (id) VALUES ('{test}');
        INSERT INTO {migrated}.listening_audit (test_id) VALUES ('{test}');
        INSERT INTO {migrated}.listening_content (id, test_id) VALUES ('{content}', '{test}');
        INSERT INTO {migrated}.listening_exercises (id, content_id) VALUES ('{exercise}', '{content}');
        INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id, status)
            VALUES ('{cohort}', 'listening', '{test}', 'archived');
        INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id, status, due_at)
            VALUES ('{cohort}', 'listening', '{test}', 'published', now() - interval '1 hour');
        -- Insert an assignment that expires 250ms later without any further UPDATE on class_assignments.
        INSERT INTO {migrated}.class_assignments (id, cohort_id, skill, content_id, status, due_at)
            VALUES ('{expiring_assign}', '{cohort}', 'listening', '{test}', 'published', clock_timestamp() + interval '250 milliseconds');
    """)
    assert _count(migrated, "class_assignment_content_locks", f"assignment_id = '{expiring_assign}'") == 1
    psql("SELECT pg_sleep(0.35)")
    assert _count(
        migrated,
        "class_assignment_content_locks",
        f"assignment_id = '{expiring_assign}' AND listening_due_at < clock_timestamp()",
    ) == 1

    state, msg = _exec_error(f"DELETE FROM {migrated}.listening_tests WHERE id = '{test}'")
    assert state is None, msg
    assert _count(migrated, "listening_tests", f"id = '{test}'") == 0
    assert _count(migrated, "listening_content", f"id = '{content}'") == 0
    assert _count(migrated, "listening_exercises", f"id = '{exercise}'") == 0


@pytest.mark.parametrize("isolation", ["read_committed", "repeatable_read"])
def test_concurrency_races_on_quiz_banks(migrated, isolation):
    user, cohort, b1, b2, b3, b4 = (str(uuid4()) for _ in range(6))
    psql(f"""
        INSERT INTO {migrated}.users (id) VALUES ('{user}');
        INSERT INTO {migrated}.cohorts (id) VALUES ('{cohort}');
        INSERT INTO {migrated}.quiz_banks (id) VALUES ('{b1}'), ('{b2}'), ('{b3}'), ('{b4}');
    """)

    # 1. Learner starts quiz_sessions while admin deletes quiz_banks -> rejected (23503 / 40001).
    s1, _ = _race(
        f"INSERT INTO {migrated}.quiz_sessions (user_id, bank_id) VALUES ('{user}', '{b1}')",
        f"DELETE FROM {migrated}.quiz_banks WHERE id = '{b1}'",
        second_isolation=isolation,
    )
    assert s1 in {"23503", "40001"}
    assert _count(migrated, "quiz_sessions", f"bank_id = '{b1}'") == 1
    assert _count(migrated, "quiz_banks", f"id = '{b1}'") == 1

    # 2. Reverse: admin deletes quiz_banks first -> late quiz_sessions insert fails 23503, 0 orphans.
    s2, _ = _race(
        f"DELETE FROM {migrated}.quiz_banks WHERE id = '{b2}'",
        f"INSERT INTO {migrated}.quiz_sessions (user_id, bank_id) VALUES ('{user}', '{b2}')",
        second_isolation=isolation,
    )
    assert s2 in {"23503", "40001"}
    assert _count(migrated, "quiz_sessions", f"bank_id = '{b2}'") == 0
    assert _count(migrated, "quiz_banks", f"id = '{b2}'") == 0

    # 3. Polymorphic class_assignments(skill='course') commits while admin deletes quiz_banks -> rejected even at REPEATABLE READ!
    s3, _ = _race(
        f"INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id) VALUES ('{cohort}', 'course', '{b3}')",
        f"DELETE FROM {migrated}.quiz_banks WHERE id = '{b3}'",
        second_isolation=isolation,
    )
    assert s3 in {"23503", "40001"}
    assert _count(migrated, "class_assignments", f"content_id = '{b3}'") == 1
    assert _count(migrated, "quiz_banks", f"id = '{b3}'") == 1

    # 4. Reverse: admin deletes quiz_banks first -> late class_assignments insert fails, 0 orphans.
    s4, _ = _race(
        f"DELETE FROM {migrated}.quiz_banks WHERE id = '{b4}'",
        f"INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id) VALUES ('{cohort}', 'course', '{b4}')",
        second_isolation=isolation,
    )
    assert s4 in {"23503", "40001"}
    assert _count(migrated, "class_assignments", f"content_id = '{b4}'") == 0
    assert _count(migrated, "quiz_banks", f"id = '{b4}'") == 0


@pytest.mark.parametrize("isolation", ["read_committed", "repeatable_read"])
def test_concurrency_races_on_listening_tests(migrated, isolation):
    user, cohort, t1, t2, c2, e2, t3, t4, t5, a5 = (str(uuid4()) for _ in range(10))
    psql(f"""
        INSERT INTO {migrated}.users (id) VALUES ('{user}');
        INSERT INTO {migrated}.cohorts (id) VALUES ('{cohort}');
        INSERT INTO {migrated}.listening_tests (id) VALUES ('{t1}'), ('{t2}'), ('{t3}'), ('{t4}'), ('{t5}');
        INSERT INTO {migrated}.listening_content (id, test_id) VALUES ('{c2}', '{t2}');
        INSERT INTO {migrated}.listening_exercises (id, content_id) VALUES ('{e2}', '{c2}');
        -- Seed an assignment on t5 that expires 250ms later so an expired lock row exists on t5.
        INSERT INTO {migrated}.class_assignments (id, cohort_id, skill, content_id, status, due_at)
            VALUES ('{a5}', '{cohort}', 'listening', '{t5}', 'published', clock_timestamp() + interval '250 milliseconds');
    """)
    psql("SELECT pg_sleep(0.35)")
    assert _count(
        migrated,
        "class_assignment_content_locks",
        f"assignment_id = '{a5}' AND listening_due_at < clock_timestamp()",
    ) == 1

    # 1. Learner starts listening_test_attempts while admin hard-deletes test -> rejected.
    s1, _ = _race(
        f"INSERT INTO {migrated}.listening_test_attempts (user_id, test_id) VALUES ('{user}', '{t1}')",
        f"DELETE FROM {migrated}.listening_tests WHERE id = '{t1}'",
        second_isolation=isolation,
    )
    assert s1 in {"23503", "40001"}
    assert _count(migrated, "listening_test_attempts", f"test_id = '{t1}'") == 1
    assert _count(migrated, "listening_tests", f"id = '{t1}'") == 1

    # 2. Learner submits exercise-level listening_attempts while admin hard-deletes test -> cascade rejected & rolled back.
    s2, _ = _race(
        f"INSERT INTO {migrated}.listening_attempts (user_id, exercise_id) VALUES ('{user}', '{e2}')",
        f"DELETE FROM {migrated}.listening_tests WHERE id = '{t2}'",
        second_isolation=isolation,
    )
    assert s2 in {"23503", "40001"}
    assert _count(migrated, "listening_tests", f"id = '{t2}'") == 1
    assert _count(migrated, "listening_content", f"id = '{c2}'") == 1
    assert _count(migrated, "listening_exercises", f"id = '{e2}'") == 1
    assert _count(migrated, "listening_attempts", f"exercise_id = '{e2}'") == 1

    # 3. Teacher schedules/publishes listening class_assignments while admin hard-deletes test -> rejected even at REPEATABLE READ.
    s3, _ = _race(
        f"INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id, status, publish_at, due_at) "
        f"VALUES ('{cohort}', 'listening', '{t3}', 'published', now() + interval '1 day', now() + interval '7 days')",
        f"DELETE FROM {migrated}.listening_tests WHERE id = '{t3}'",
        second_isolation=isolation,
    )
    assert s3 in {"23503", "40001"}
    assert _count(migrated, "class_assignments", f"content_id = '{t3}'") == 1
    assert _count(migrated, "listening_tests", f"id = '{t3}'") == 1

    # 4. Reverse: admin deletes listening_tests first -> late published class_assignments insert fails, 0 orphans.
    s4, _ = _race(
        f"DELETE FROM {migrated}.listening_tests WHERE id = '{t4}'",
        f"INSERT INTO {migrated}.class_assignments (cohort_id, skill, content_id, status) "
        f"VALUES ('{cohort}', 'listening', '{t4}', 'published')",
        second_isolation=isolation,
    )
    assert s4 in {"23503", "40001"}
    assert _count(migrated, "class_assignments", f"content_id = '{t4}'") == 0
    assert _count(migrated, "listening_tests", f"id = '{t4}'") == 0

    # 5. Teacher extends an elapsed assignment deadline (mig 306 inactive) while admin hard-deletes t5 -> EPQ / RR rejects delete!
    s5, _ = _race(
        f"UPDATE {migrated}.class_assignments SET due_at = clock_timestamp() + interval '7 days' WHERE id = '{a5}'",
        f"DELETE FROM {migrated}.listening_tests WHERE id = '{t5}'",
        second_isolation=isolation,
    )
    assert s5 in {"23503", "40001"}
    assert _count(migrated, "listening_tests", f"id = '{t5}'") == 1
    assert _count(
        migrated,
        "class_assignment_content_locks",
        f"assignment_id = '{a5}' AND listening_due_at > clock_timestamp()",
    ) == 1


def test_fn_hard_delete_listening_test_with_migration_306_advisory_lock_never_deadlocks(pg_factory):
    """With mig 306's BEFORE paper advisory lock triggers active on class_assignments,
    listening_test_attempts, and listening_tests (using the production trigger name
    trg_mock_paper_policy so trg_guard_listening_test_delete_references fires FIRST),
    fn_hard_delete_listening_test acquires Advisory Lock -> Tuple Lock BEFORE
    DELETE FROM listening_tests (and its BEFORE DELETE triggers) even start,
    preventing AB-BA 40P01 deadlocks and returning FOUND."""
    s306 = pg_factory()
    psql(f"""
        CREATE FUNCTION {s306}.fn_lock_mock_paper(p_skill text, p_id uuid)
        RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
            IF p_id IS NOT NULL THEN
                PERFORM pg_catalog.pg_advisory_xact_lock(
                    pg_catalog.hashtextextended('mock-paper:' || p_skill || ':' || p_id::text, 0)
                );
            END IF;
        END $$;

        CREATE FUNCTION {s306}.stub306_lock_ref() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
            IF TG_OP <> 'DELETE' AND NEW.skill = 'listening' AND NEW.content_id IS NOT NULL THEN
                PERFORM {s306}.fn_lock_mock_paper('listening', NEW.content_id);
            END IF;
            IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
            RETURN NEW;
        END $$;

        CREATE FUNCTION {s306}.stub306_lock_attempt() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
            PERFORM {s306}.fn_lock_mock_paper('listening', NEW.test_id);
            RETURN NEW;
        END $$;

        CREATE FUNCTION {s306}.stub306_lock_paper_delete() RETURNS trigger
        LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
        BEGIN
            PERFORM {s306}.fn_lock_mock_paper('listening', OLD.id);
            RETURN OLD;
        END $$;

        CREATE TRIGGER stub306_ref_lock BEFORE INSERT OR UPDATE OR DELETE
            ON {s306}.class_assignments FOR EACH ROW EXECUTE FUNCTION {s306}.stub306_lock_ref();
        CREATE TRIGGER stub306_attempt_lock BEFORE INSERT OR UPDATE
            ON {s306}.listening_test_attempts FOR EACH ROW EXECUTE FUNCTION {s306}.stub306_lock_attempt();
        -- Name matches 306 (`trg_mock_paper_policy` > `trg_guard_listening_test_delete_references`)
        -- so BEFORE DELETE trigger firing order matches production.
        CREATE TRIGGER trg_mock_paper_policy BEFORE DELETE
            ON {s306}.listening_tests FOR EACH ROW EXECUTE FUNCTION {s306}.stub306_lock_paper_delete();
    """)
    psql(_localise(SQL, s306))

    user, cohort, t1, t2, t3, t_order, a_order, t_ext, a_ext = (str(uuid4()) for _ in range(9))
    psql(f"""
        INSERT INTO {s306}.users (id) VALUES ('{user}');
        INSERT INTO {s306}.cohorts (id) VALUES ('{cohort}');
        INSERT INTO {s306}.listening_tests (id)
            VALUES ('{t1}'), ('{t2}'), ('{t3}'), ('{t_order}'), ('{t_ext}');
        INSERT INTO {s306}.class_assignments (id, cohort_id, skill, content_id, status, due_at)
            VALUES ('{a_order}', '{cohort}', 'listening', '{t_order}', 'published', clock_timestamp() + interval '250 milliseconds'),
                   ('{a_ext}', '{cohort}', 'listening', '{t_ext}', 'published', clock_timestamp() + interval '250 milliseconds');
    """)
    psql("SELECT pg_sleep(0.35)")
    assert _count(
        s306,
        "class_assignment_content_locks",
        f"assignment_id IN ('{a_order}', '{a_ext}') AND listening_due_at < clock_timestamp()",
    ) == 2

    # 0. Direct 3-connection lock-order proof (fails if early fn_lock_mock_paper is removed from RPC!):
    #    conn1 holds ONLY fn_lock_mock_paper('listening', t_order); conn2 runs fn_hard_delete_listening_test(t_order)
    #    and blocks on the advisory lock BEFORE ExecDelete or BEFORE DELETE trigger trg_guard_listening_test_delete_references
    #    can lock either class_assignment_content_locks or listening_tests. conn3 proves BOTH tuples remain unlocked (NOWAIT)!
    async def prove_advisory_before_tuple_locks():
        conn1 = await asyncpg.connect(DB)
        conn2 = await asyncpg.connect(DB)
        conn3 = await asyncpg.connect(DB)
        observer = await asyncpg.connect(DB)
        del_task = None
        try:
            for conn in (conn2, conn3):
                await conn.execute("SET ROLE service_role")
            tx1 = conn1.transaction()
            await tx1.start()
            await conn1.execute(f"SELECT {s306}.fn_lock_mock_paper('listening', '{t_order}')")

            del_task = asyncio.create_task(
                conn2.fetchval(f"SELECT {s306}.fn_hard_delete_listening_test('{t_order}')")
            )
            waited_advisory = False
            for _ in range(250):
                await observer.execute("SELECT pg_stat_clear_snapshot()")
                if await observer.fetchval(
                    "SELECT wait_event_type = 'Lock' AND wait_event = 'advisory' "
                    "FROM pg_stat_activity WHERE pid = $1",
                    conn2.get_server_pid(),
                ):
                    waited_advisory = True
                    break
                await asyncio.sleep(0.01)
            assert waited_advisory, "fn_hard_delete_listening_test did not block on advisory lock first"

            tx3 = conn3.transaction()
            await tx3.start()
            # Prove neither listening_tests nor the expired class_assignment_content_locks row was locked yet!
            got_test = await conn3.fetchval(
                f"SELECT id::text FROM {s306}.listening_tests WHERE id = '{t_order}' FOR KEY SHARE NOWAIT"
            )
            assert got_test == t_order
            await tx3.rollback()

            # Also verify via superuser observer that the expired lock row in class_assignment_content_locks
            # has NOT been locked/deleted by trg_guard_listening_test_delete_references while conn2 waits!
            tx_obs = observer.transaction()
            await tx_obs.start()
            got_lock_row = await observer.fetchval(
                f"SELECT assignment_id::text FROM {s306}.class_assignment_content_locks "
                f"WHERE assignment_id = '{a_order}' FOR UPDATE NOWAIT"
            )
            assert got_lock_row == a_order
            await tx_obs.rollback()

            await tx1.rollback()
            deleted = await asyncio.wait_for(del_task, timeout=5)
            assert deleted is True
        finally:
            if del_task is not None and not del_task.done():
                del_task.cancel()
            await observer.close()
            await conn3.close()
            await conn2.close()
            await conn1.close()

    asyncio.run(prove_advisory_before_tuple_locks())
    assert _count(s306, "listening_tests", f"id = '{t_order}'") == 0

    # 1. Assignment writer holds Advisory Lock + FK Share Lock -> fn_hard_delete_listening_test blocks on advisory lock, then fails 23503 (0 40P01).
    s1, _ = _race(
        f"INSERT INTO {s306}.class_assignments (cohort_id, skill, content_id, status) VALUES ('{cohort}', 'listening', '{t1}', 'published')",
        f"SELECT {s306}.fn_hard_delete_listening_test('{t1}')",
    )
    assert s1 == "23503"
    assert _count(s306, "listening_tests", f"id = '{t1}'") == 1

    # 2. Reverse: fn_hard_delete_listening_test holds Advisory Lock + Tuple Delete Lock -> attempt writer blocks on advisory lock, then fails 23503 (0 40P01).
    s2, _ = _race(
        f"SELECT {s306}.fn_hard_delete_listening_test('{t2}')",
        f"INSERT INTO {s306}.listening_test_attempts (user_id, test_id) VALUES ('{user}', '{t2}')",
    )
    assert s2 == "23503"
    assert _count(s306, "listening_tests", f"id = '{t2}'") == 0
    assert _count(s306, "listening_test_attempts", f"test_id = '{t2}'") == 0

    # 3. Expired-assignment deadline extension (trg_mock_paper_reference -> trg_guard_class_assignment_content_target)
    #    vs fn_hard_delete_listening_test (trg_guard_listening_test_delete_references -> trg_mock_paper_policy) -> 23503, 0 40P01!
    s_ext, _ = _race(
        f"UPDATE {s306}.class_assignments SET due_at = clock_timestamp() + interval '7 days' WHERE id = '{a_ext}'",
        f"SELECT {s306}.fn_hard_delete_listening_test('{t_ext}')",
    )
    assert s_ext == "23503"
    assert _count(s306, "listening_tests", f"id = '{t_ext}'") == 1

    # 4. Direct RPC RETURN FOUND: TRUE when deleted, FALSE when already absent or NULL.
    assert psql(f"SET ROLE service_role; SELECT {s306}.fn_hard_delete_listening_test('{t3}')").splitlines()[-1] == "t"
    assert psql(f"SET ROLE service_role; SELECT {s306}.fn_hard_delete_listening_test('{t3}')").splitlines()[-1] == "f"
    assert psql(f"SET ROLE service_role; SELECT {s306}.fn_hard_delete_listening_test(NULL)").splitlines()[-1] == "f"


def test_preflight_orphan_index_ownership_and_rollback_reapply(pg_factory):
    # 1. Orphan on a previously-FK-constrained table aborts fail-closed.
    s_orphan = pg_factory()
    user, missing_bank = str(uuid4()), str(uuid4())
    psql(f"""
        ALTER TABLE {s_orphan}.quiz_sessions DROP CONSTRAINT quiz_sessions_bank_id_fkey;
        INSERT INTO {s_orphan}.users (id) VALUES ('{user}');
        INSERT INTO {s_orphan}.quiz_sessions (user_id, bank_id) VALUES ('{user}', '{missing_bank}');
    """)
    with pytest.raises(RuntimeError, match="migration_517_orphans_exist"):
        psql(_localise(SQL, s_orphan))

    # 2. Historical pre-517 orphan in course_writing_drafts (had no FK in 194) stays NOT VALID without blocking apply,
    #    yet still blocks deleting live banks!
    s_draft = pg_factory()
    live_bank = str(uuid4())
    psql(f"""
        INSERT INTO {s_draft}.users (id) VALUES ('{user}');
        INSERT INTO {s_draft}.quiz_banks (id) VALUES ('{live_bank}');
        INSERT INTO {s_draft}.course_writing_drafts (user_id, bank_id) VALUES ('{user}', '{missing_bank}');
        INSERT INTO {s_draft}.course_writing_drafts (user_id, bank_id) VALUES ('{user}', '{live_bank}');
    """)
    psql(_localise(SQL, s_draft))
    assert psql(
        f"SELECT confdeltype || ':' || convalidated FROM pg_constraint "
        f"WHERE conrelid = '{s_draft}.course_writing_drafts'::regclass "
        f"AND conname = 'course_writing_drafts_bank_id_fkey'"
    ) == "a:false"
    state, _ = _exec_error(f"DELETE FROM {s_draft}.quiz_banks WHERE id = '{live_bank}'")
    assert state == "23503"

    # 3. Same-name index with mismatched definition is rejected by forward 517,
    #    and preserved untouched by rollback/517; pre-existing covering index is preserved too.
    s_idx_bad = pg_factory()
    psql(f"CREATE INDEX idx_517_quiz_word_stats_bank ON {s_idx_bad}.quiz_word_stats (user_id)")
    with pytest.raises(RuntimeError, match="migration_517_index_definition_mismatch"):
        psql(_localise(SQL, s_idx_bad))
    psql(_localise(ROLLBACK, s_idx_bad))
    assert psql(f"SELECT to_regclass('{s_idx_bad}.idx_517_quiz_word_stats_bank') IS NOT NULL") == "t"

    # 4. Rollback/517 preserves pre-existing baseline indexes (including an identically defined
    #    same-named unowned idx_517_* created before 517!), drops 517-stamped indexes, restores FKs, and re-applies.
    s_rb = pg_factory()
    psql(f"CREATE INDEX idx_517_quiz_word_stats_bank ON {s_rb}.quiz_word_stats (bank_id)")
    psql(f"CREATE INDEX idx_preexisting_section_bank ON {s_rb}.course_section_submissions (bank_id)")
    psql(_localise(SQL, s_rb))
    assert psql(f"SELECT to_regclass('{s_rb}.idx_517_course_section_submissions_bank') IS NULL") == "t"
    assert psql(f"SELECT to_regclass('{s_rb}.idx_517_dictation_attempts_test') IS NOT NULL") == "t"
    psql(_localise(ROLLBACK, s_rb))
    psql(_localise(ROLLBACK, s_rb))
    assert psql(f"SELECT to_regclass('{s_rb}.idx_517_quiz_word_stats_bank') IS NOT NULL") == "t"
    assert psql(f"SELECT to_regclass('{s_rb}.idx_preexisting_section_bank') IS NOT NULL") == "t"
    assert psql(f"SELECT to_regclass('{s_rb}.idx_517_dictation_attempts_test') IS NULL") == "t"
    assert psql(
        f"SELECT confdeltype FROM pg_constraint "
        f"WHERE conrelid = '{s_rb}.course_lessons'::regclass AND conname = 'course_lessons_practice_bank_id_fkey'"
    ) == "n"
    assert psql(
        f"SELECT confdeltype FROM pg_constraint "
        f"WHERE conrelid = '{s_rb}.quiz_sessions'::regclass AND conname = 'quiz_sessions_bank_id_fkey'"
    ) == "c"
    psql(_localise(SQL, s_rb))
    assert psql(
        f"SELECT confdeltype FROM pg_constraint "
        f"WHERE conrelid = '{s_rb}.course_lessons'::regclass AND conname = 'course_lessons_practice_bank_id_fkey'"
    ) == "a"
