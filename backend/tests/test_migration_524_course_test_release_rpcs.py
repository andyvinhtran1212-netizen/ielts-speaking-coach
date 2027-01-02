"""Contract and PostgreSQL tests for COURSETESTRELEASE-0082 migration 524 (spec label 474).

Provisional number 524 depends on 441, 473, and 522. Static tests always run;
PostgreSQL runtime checks use TEST_PG_URL and fail loudly when REQUIRE_PG=1.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import uuid
from pathlib import Path
from urllib.parse import urlparse

import pytest

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
ROLLBACKS = MIGRATIONS / "rollback"

M473 = MIGRATIONS / "473_course_test_release_schema.sql"
M522 = MIGRATIONS / "522_course_result_releases.sql"
M524 = MIGRATIONS / "524_course_test_release_rpcs.sql"
RB524 = ROLLBACKS / "524_course_test_release_rpcs.sql"
PG_PSQL = shutil.which("psql")


def _code(sql: str) -> str:
    return "\n".join(ln for ln in sql.splitlines() if not ln.lstrip().startswith("--"))


def test_524_registered_and_pending_feature():
    reg = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    pol = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert "524\t524_course_test_release_rpcs.sql\tpresent\tG11-T23\tCOURSETESTRELEASE-0082" in reg
    assert "524_course_test_release_rpcs.sql\tpending_feature\tcourse_test_release" in pol


def test_524_sql_contract_and_no_pg_catalog_coalesce():
    sql = _code(M524.read_text(encoding="utf-8"))
    rb = _code(RB524.read_text(encoding="utf-8"))

    # Catch the syntax trap that bit 522: COALESCE is SQL syntax, never a pg_catalog function.
    assert "pg_catalog.coalesce(" not in sql.lower()
    assert "CREATE TABLE IF NOT EXISTS public.course_release_job_heartbeat" in sql
    assert "ENABLE ROW LEVEL SECURITY" in sql
    assert "FORCE ROW LEVEL SECURITY" not in sql

    for fn in (
        "fn_course_result_release_core",
        "fn_course_result_release",
        "fn_course_result_schedule",
        "fn_course_result_run_schedules",
        "fn_course_release_mode_set",
    ):
        assert f"CREATE OR REPLACE FUNCTION public.{fn}(" in sql
        assert f"DROP FUNCTION IF EXISTS public.{fn}(" in rb

    # Core function must be revoked from service_role as well as clients.
    assert (
        "REVOKE ALL ON FUNCTION public.fn_course_result_release_core("
        "uuid, uuid, uuid[], text, text, text, text, timestamptz)\n"
        "    FROM PUBLIC, anon, authenticated, service_role;"
    ) in sql
    # Lock-order rule: advisory lock first, items locked with FOR KEY SHARE before insert.
    assert "pg_advisory_xact_lock" in sql
    assert "hashtextextended('course_release:'" in sql
    assert "ORDER BY i.id\n           FOR KEY SHARE" in sql
    assert "FOR UPDATE" in sql  # only inside fn_course_release_mode_set
    assert "EXCEPTION WHEN OTHERS" in sql  # M9 per-assignment isolation
    assert "SET search_path = pg_catalog, pg_temp" in sql


@pytest.fixture
def pg():
    raw = os.environ.get("TEST_PG_URL", "")
    require = os.environ.get("REQUIRE_PG") == "1"
    if not raw or not PG_PSQL:
        if require:
            missing = "TEST_PG_URL" if not raw else "psql"
            pytest.fail(f"migration 524 requires a local PostgreSQL cluster ({missing} not set/available)")
        pytest.skip("TEST_PG_URL not configured")
    parsed = urlparse(raw)
    assert parsed.scheme in {"postgres", "postgresql"}
    assert parsed.hostname in {"127.0.0.1", "localhost", "::1"} and not parsed.query
    db = "coursetest524_" + uuid.uuid4().hex
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    env["PGCONNECT_TIMEOUT"] = "5"

    def run(sql: str, *, database: str | None = None, check: bool = True, role: str | None = None):
        url = parsed._replace(path="/" + (database or db)).geturl()
        prefix = f"SET ROLE {role};\n" if role else ""
        res = subprocess.run(
            [PG_PSQL, url, "-X", "-v", "ON_ERROR_STOP=1", "-At", "-f", "-"],
            input=prefix + sql,
            text=True,
            capture_output=True,
            env=env,
            timeout=30,
        )
        if check and res.returncode != 0:
            raise AssertionError(f"psql failed (rc={res.returncode}): {res.stderr or res.stdout}")
        return res

    run(f"CREATE DATABASE {db};", database="postgres")
    try:
        run("""
            DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
            END $$;
            CREATE EXTENSION IF NOT EXISTS pgcrypto;
            CREATE SCHEMA IF NOT EXISTS auth;
            CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
                SELECT current_setting('request.jwt.claim.role', true);
            $$;
            GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;
            GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role;
            GRANT EXECUTE ON FUNCTION auth.role() TO anon, authenticated, service_role;
            CREATE TABLE public.users (
                id uuid PRIMARY KEY, email text, role text NOT NULL DEFAULT 'learner',
                is_active boolean NOT NULL DEFAULT true, suspended_at timestamptz
            );
            CREATE TABLE public.cohorts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), instructor_id uuid);
            CREATE TABLE public.students (id uuid PRIMARY KEY, user_id uuid REFERENCES public.users(id), name text);
            CREATE TABLE public.class_assignments (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(), cohort_id uuid REFERENCES public.cohorts(id),
                skill text NOT NULL, content_config jsonb NOT NULL DEFAULT '{}'::jsonb,
                due_at timestamptz, created_at timestamptz NOT NULL DEFAULT now()
            );
            CREATE TABLE public.class_assignment_items (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                assignment_id uuid NOT NULL REFERENCES public.class_assignments(id) ON DELETE RESTRICT,
                student_id uuid NOT NULL REFERENCES public.students(id) ON DELETE RESTRICT,
                submitted_at timestamptz
            );
            CREATE TABLE public.quiz_attempts (id uuid PRIMARY KEY, user_id uuid);
            CREATE TABLE public.quiz_sessions (id uuid PRIMARY KEY, user_id uuid);
            CREATE TABLE public.quiz_word_stats (id uuid PRIMARY KEY, user_id uuid);
            CREATE FUNCTION public.fn_account_erasure_row_allowed(p_row jsonb) RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT false $$;
            GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO service_role;
        """)
        run(M473.read_text(encoding="utf-8"))
        run(M522.read_text(encoding="utf-8"))
        run(M524.read_text(encoding="utf-8"))
        run(M524.read_text(encoding="utf-8"))  # idempotent
        yield run
    finally:
        run(f"DROP DATABASE IF EXISTS {db} WITH (FORCE);", database="postgres")


def test_pg_524_rpcs_actor_guards_schedule_and_rollback(pg):
    u_admin = str(uuid.uuid4())
    u_teacher = str(uuid.uuid4())
    u_other = str(uuid.uuid4())
    u_revoked = str(uuid.uuid4())
    u_learner = str(uuid.uuid4())
    coh = str(uuid.uuid4())
    stu = str(uuid.uuid4())
    asg = str(uuid.uuid4())
    item = str(uuid.uuid4())

    pg(f"""
        INSERT INTO public.users(id, email, role) VALUES
            ('{u_admin}', 'a@t.local', 'admin'),
            ('{u_teacher}', 't@t.local', 'instructor'),
            ('{u_other}', 'o@t.local', 'instructor'),
            ('{u_revoked}', 'r@t.local', 'learner'),
            ('{u_learner}', 'l@t.local', 'learner');
        INSERT INTO public.cohorts(id, instructor_id) VALUES ('{coh}', '{u_teacher}');
        INSERT INTO public.students(id, user_id, name) VALUES ('{stu}', '{u_learner}', 'S1');
        INSERT INTO public.class_assignments(id, cohort_id, skill, content_config, result_release_mode)
        VALUES ('{asg}', '{coh}', 'course', '{{"completion_mode":"single_attempt"}}', 'teacher_release');
        INSERT INTO public.class_assignment_items(id, assignment_id, student_id, submitted_at)
        VALUES ('{item}', '{asg}', '{stu}', now() - interval '10 minutes');
    """)

    # authenticated cannot call any RPC.
    auth_res = pg(
        f"SELECT public.fn_course_result_release('{u_admin}', '{asg}', NULL, 'score', NULL, 'rk0', 'manual_class');",
        check=False,
        role="authenticated",
    )
    assert auth_res.returncode != 0

    # Other teacher & revoked teacher & learner receive not_found.
    for actor in (u_other, u_revoked, u_learner):
        out = pg(
            f"SELECT set_config('request.jwt.claim.role', 'service_role', false); "
            f"SELECT public.fn_course_result_release('{actor}', '{asg}', NULL, 'score', NULL, 'rk-{actor}', 'manual_class');",
            role="service_role",
        ).stdout
        assert "not_found" in out

    # Own teacher releases level 1 with released_by recorded.
    out = pg(
        f"SELECT set_config('request.jwt.claim.role', 'service_role', false); "
        f"SELECT public.fn_course_result_release('{u_teacher}', '{asg}', NULL, 'score', 'Well done', 'rk-1', 'manual_class');",
        role="service_role",
    ).stdout
    assert '"released": 1' in out
    assert pg(f"SELECT released_by FROM public.course_result_releases WHERE item_id = '{item}';").stdout.strip() == u_teacher

    # Repeat request_key is safe no-op.
    rep = pg(
        f"SELECT set_config('request.jwt.claim.role', 'service_role', false); "
        f"SELECT public.fn_course_result_release('{u_teacher}', '{asg}', NULL, 'score', NULL, 'rk-1', 'manual_class');",
        role="service_role",
    ).stdout
    assert '"replayed": true' in rep
    # The retry after a lost response reports what the first call released.
    assert '"released": 1' in rep and '"upgraded": 0' in rep

    # Leaving release mode drops its schedule, so switching back cannot fire it.
    other = str(uuid.uuid4())
    pg(f"""
        INSERT INTO public.class_assignments(id, cohort_id, skill, content_config, result_release_mode,
                                             release_scheduled_at, release_schedule_level)
        VALUES ('{other}', '{coh}', 'course', '{{"completion_mode":"single_attempt"}}', 'teacher_release',
                now() + interval '1 day', 'full');
    """)
    pg(
        f"SELECT set_config('request.jwt.claim.role', 'service_role', false); "
        f"SELECT public.fn_course_release_mode_set('{u_teacher}', '{other}', 'immediate');",
        role="service_role",
    )
    assert pg(f"SELECT release_scheduled_at IS NULL AND release_schedule_level IS NULL "
              f"FROM public.class_assignments WHERE id = '{other}';").stdout.strip() == "t"

    # Schedule run updates heartbeat.
    pg(
        "SELECT set_config('request.jwt.claim.role', 'service_role', false); "
        "SELECT public.fn_course_result_run_schedules(200);",
        role="service_role",
    )
    assert pg("SELECT count(*) FROM public.course_release_job_heartbeat WHERE job = 'course_release_schedule';").stdout.strip() == "1"

    # A due schedule releases what was handed in by then, once, and clears itself.
    due, late_stu, late_item, due_item = (str(uuid.uuid4()) for _ in range(4))
    pg(f"""
        INSERT INTO public.students(id, user_id, name) VALUES ('{late_stu}', NULL, 'S2');
        INSERT INTO public.class_assignments(id, cohort_id, skill, content_config, result_release_mode,
                                             release_scheduled_at, release_schedule_level)
        VALUES ('{due}', '{coh}', 'course', '{{"completion_mode":"single_attempt"}}', 'teacher_release',
                now() - interval '5 minutes', 'score_correctness');
        INSERT INTO public.class_assignment_items(id, assignment_id, student_id, submitted_at) VALUES
            ('{due_item}', '{due}', '{stu}', now() - interval '10 minutes'),
            ('{late_item}', '{due}', '{late_stu}', now() - interval '1 minute');
    """)
    for expected in ('"released": 1', '"assignments": 0'):
        ran = pg(
            "SELECT set_config('request.jwt.claim.role', 'service_role', false); "
            "SELECT public.fn_course_result_run_schedules(200);",
            role="service_role",
        ).stdout
        assert expected in ran
    assert pg(f"SELECT item_id, level, source, released_by IS NULL FROM public.course_result_releases "
              f"WHERE assignment_id = '{due}';").stdout.strip() == f"{due_item}|score_correctness|schedule|t"
    assert pg(f"SELECT release_scheduled_at IS NULL FROM public.class_assignments "
              f"WHERE id = '{due}';").stdout.strip() == "t"

    # M9 isolation: one failing due assignment keeps its schedule and reports failed=1
    # while another valid due assignment in the same batch still releases cleanly.
    bad_due, good_due, bad_item, good_item = (str(uuid.uuid4()) for _ in range(4))
    pg(f"""
        INSERT INTO public.class_assignments(id, cohort_id, skill, content_config, result_release_mode,
                                             release_scheduled_at, release_schedule_level) VALUES
            ('{bad_due}', '{coh}', 'course', '{{"completion_mode":"single_attempt"}}', 'teacher_release',
             now() - interval '5 minutes', 'score'),
            ('{good_due}', '{coh}', 'course', '{{"completion_mode":"single_attempt"}}', 'teacher_release',
             now() - interval '5 minutes', 'score');
        INSERT INTO public.class_assignment_items(id, assignment_id, student_id, submitted_at) VALUES
            ('{bad_item}', '{bad_due}', '{stu}', now() - interval '10 minutes'),
            ('{good_item}', '{good_due}', '{stu}', now() - interval '10 minutes');
        CREATE FUNCTION public._test_fail_bad_release() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.assignment_id = '{bad_due}'::uuid THEN
                RAISE EXCEPTION 'simulated_release_failure';
            END IF;
            RETURN NEW;
        END;
        $$;
        CREATE TRIGGER _trg_test_fail_bad_release
            BEFORE INSERT ON public.course_result_releases
            FOR EACH ROW EXECUTE FUNCTION public._test_fail_bad_release();
    """)
    try:
        iso_out = pg(
            "SELECT set_config('request.jwt.claim.role', 'service_role', false); "
            "SELECT public.fn_course_result_run_schedules(200);",
            role="service_role",
        ).stdout
        assert '"assignments": 1' in iso_out
        assert '"failed": 1' in iso_out
        assert pg(f"SELECT count(*) FROM public.course_result_releases WHERE item_id = '{good_item}';").stdout.strip() == "1"
        assert pg(f"SELECT count(*) FROM public.course_result_releases WHERE item_id = '{bad_item}';").stdout.strip() == "0"
        assert pg(f"SELECT release_scheduled_at IS NULL FROM public.class_assignments WHERE id = '{good_due}';").stdout.strip() == "t"
        assert pg(f"SELECT release_scheduled_at IS NOT NULL FROM public.class_assignments WHERE id = '{bad_due}';").stdout.strip() == "t"
    finally:
        pg("DROP TRIGGER IF EXISTS _trg_test_fail_bad_release ON public.course_result_releases; "
           "DROP FUNCTION IF EXISTS public._test_fail_bad_release();")

    # Rollback drops RPCs and heartbeat cleanly.
    pg(RB524.read_text(encoding="utf-8"))
