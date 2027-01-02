"""Contract and PostgreSQL tests for Mục 752 step 2 migrations (473, 522*, 523*).

*522 and 523 are provisional numbers (521 is taken by item 727).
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
M523 = MIGRATIONS / "523_account_erasure_course_result_releases.sql"
M514 = MIGRATIONS / "514_account_erasure_contact_ip_hash.sql"
RB473 = ROLLBACKS / "473_course_test_release_schema.sql"
RB522 = ROLLBACKS / "522_course_result_releases.sql"
RB523 = ROLLBACKS / "523_account_erasure_course_result_releases.sql"

PG_PSQL = shutil.which("psql")


def _extract_erase_fn(sql: str) -> str:
    start = sql.index("CREATE OR REPLACE FUNCTION public.fn_account_erase_learner(")
    end = sql.index("\nREVOKE ALL ON FUNCTION public.fn_account_erase_learner(", start)
    return sql[start:end].rstrip() + "\n"


# ── Structural / contract tests (always run, zero Postgres required) ──────────


def test_split_migration_boundaries():
    s473 = M473.read_text(encoding="utf-8")
    s522 = M522.read_text(encoding="utf-8")
    s523 = M523.read_text(encoding="utf-8")
    s522_code = "\n".join(line for line in s522.splitlines() if not line.lstrip().startswith("--"))

    # 473 only adds class_assignments columns + revokes direct quiz reads.
    for col in (
        "result_release_mode",
        "release_default_level",
        "release_scheduled_at",
        "release_schedule_level",
        "release_expected_at",
        "release_mode_locked_at",
        "opens_at",
        "late_until",
        "retake_of",
        "retake_kind",
    ):
        assert col in s473, col
    assert "CREATE TABLE" not in s473
    assert "fn_account_erasure_row_allowed" not in s473
    assert "quiz_attempts_select" in s473
    assert "quiz_sessions_select" in s473
    assert "quiz_word_stats_select" in s473

    # 522 owns course_result_releases + RLS (without FORCE) + lock triggers.
    assert "CREATE TABLE IF NOT EXISTS public.course_result_releases" in s522_code
    assert "ENABLE ROW LEVEL SECURITY" in s522_code
    assert "FORCE ROW LEVEL SECURITY" not in s522_code
    assert "REVOKE ALL ON TABLE public.course_result_releases FROM PUBLIC, anon, authenticated, service_role;" in s522_code
    assert "GRANT SELECT, INSERT ON TABLE public.course_result_releases TO service_role" in s522_code
    assert "GRANT ALL" not in s522_code
    assert "fn_account_erasure_row_allowed" in s522_code
    assert "trg_course_release_mode_lock" in s522_code
    assert "trg_course_release_lock_on_submit" in s522_code
    assert "SET search_path = pg_catalog, pg_temp" in s522_code

    # 523 checks 514 preconditions and deletes releases before delete loop.
    assert "verified_contact_email" in s523
    assert "ip_hash = NULL" in s523
    assert s523.index("DELETE FROM public.course_result_releases") < s523.index(
        "-- Deletes, in the plan's order"
    )

    for name, sql in (("473", s473), ("522", s522), ("523", s523)):
        code = "\n".join(line for line in sql.splitlines() if not line.lstrip().startswith("--"))
        assert code.count("BEGIN;") >= 1 and code.count("COMMIT;") >= 1, name
        assert code.count("$$") % 2 == 0, name


def test_523_is_exact_514_body_plus_single_release_delete_block():
    fn514 = _extract_erase_fn(M514.read_text(encoding="utf-8"))
    fn523 = _extract_erase_fn(M523.read_text(encoding="utf-8"))
    rb523 = _extract_erase_fn(RB523.read_text(encoding="utf-8"))

    assert rb523 == fn514, "rollback/523 must restore exact 514 body verbatim"

    marker = "    -- Course test release rows (migration 522, provisional)"
    loop_marker = "    -- Deletes, in the plan's order"
    i = fn523.index(marker)
    j = fn523.index(loop_marker)
    reconstructed = fn523[:i] + fn523[j:]
    assert reconstructed == fn514, "523 changed lines of 514 outside the single delete block"


def test_register_and_forward_policy_entries():
    reg = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    pol = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")

    assert "473\t473_course_test_release_schema.sql\tpresent\tG11-T21\tCOURSETESTRELEASE-0082" in reg
    assert "522\t522_course_result_releases.sql\tpresent\tG11-T21\tCOURSETESTRELEASE-0082" in reg
    assert "523\t523_account_erasure_course_result_releases.sql\tpresent\tG11-T21\tCOURSETESTRELEASE-0082" in reg

    assert "473_course_test_release_schema.sql\tpending_feature\tcourse_test_release" in pol
    assert "522_course_result_releases.sql\tpending_feature\tcourse_test_release" in pol
    assert "523_account_erasure_course_result_releases.sql\tpending_feature\taccount_data_rights" in pol


# ── Real PostgreSQL runtime tests (TEST_PG_URL; REQUIRE_PG=1 fails loudly) ────


class _UrlPG:
    def __init__(self, parsed, database: str):
        self.parsed = parsed
        self.database = database
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
        self.env["PGCONNECT_TIMEOUT"] = "5"

    def _url(self, database: str | None = None) -> str:
        return self.parsed._replace(path="/" + (database or self.database)).geturl()

    def run_sql(self, sql: str, *, check: bool = True, role: str | None = None, database: str | None = None):
        prefix = f"SET ROLE {role};\n" if role else ""
        res = subprocess.run(
            [
                PG_PSQL,
                self._url(database),
                "-X",
                "-v",
                "ON_ERROR_STOP=1",
                "-At",
                "-f",
                "-",
            ],
            input=prefix + sql,
            text=True,
            capture_output=True,
            env=self.env,
            timeout=30,
        )
        if check and res.returncode != 0:
            raise AssertionError(f"psql failed (rc={res.returncode}): {res.stderr or res.stdout}")
        return res

    def run_file(self, path: Path, *, check: bool = True):
        res = subprocess.run(
            [
                PG_PSQL,
                self._url(),
                "-X",
                "-v",
                "ON_ERROR_STOP=1",
                "-f",
                str(path),
            ],
            text=True,
            capture_output=True,
            env=self.env,
            timeout=30,
        )
        if check and res.returncode != 0:
            raise AssertionError(f"psql -f {path.name} failed (rc={res.returncode}): {res.stderr or res.stdout}")
        return res


_BOOTSTRAP_SQL = """
DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tbl_owner') THEN CREATE ROLE tbl_owner NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF;
END $$;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
GRANT USAGE, CREATE ON SCHEMA public TO tbl_owner;
GRANT USAGE ON SCHEMA public TO anon, authenticated, service_role;

CREATE SCHEMA auth;
CREATE TABLE auth.users (
    id uuid PRIMARY KEY,
    email text,
    email_confirmed_at timestamptz,
    deleted_at timestamptz
);
GRANT USAGE ON SCHEMA auth TO tbl_owner, service_role;
GRANT SELECT ON auth.users TO tbl_owner, service_role;

CREATE TABLE public.users (
    id uuid PRIMARY KEY,
    email text,
    role text NOT NULL DEFAULT 'learner',
    is_active boolean NOT NULL DEFAULT true,
    suspended_at timestamptz,
    suspended_by uuid,
    suspension_reason text
);
CREATE TABLE public.students (
    id uuid PRIMARY KEY,
    user_id uuid REFERENCES public.users(id),
    name text
);
CREATE TABLE public.class_assignments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    skill text NOT NULL,
    content_config jsonb NOT NULL DEFAULT '{}'::jsonb,
    due_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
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
ALTER TABLE public.quiz_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.quiz_word_stats ENABLE ROW LEVEL SECURITY;
CREATE POLICY quiz_attempts_select ON public.quiz_attempts FOR SELECT USING (true);
CREATE POLICY quiz_sessions_select ON public.quiz_sessions FOR SELECT USING (true);
CREATE POLICY quiz_word_stats_select ON public.quiz_word_stats FOR SELECT USING (true);
GRANT SELECT ON public.quiz_attempts, public.quiz_sessions, public.quiz_word_stats TO anon, authenticated;

CREATE TABLE public.contact_messages (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid,
    name text,
    email text,
    ip_hash text,
    message text
);
CREATE TABLE public.account_deletion_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    status text NOT NULL,
    erasing_owner text,
    erasing_xact xid8,
    step_done text
);
CREATE TABLE public.account_data_exports (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    lease_until timestamptz
);
CREATE TABLE public.user_code_assignments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL,
    is_active boolean NOT NULL DEFAULT true,
    revoked_at timestamptz
);

CREATE FUNCTION public.fn_account_erasure_user()
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
    uid uuid;
    own text;
BEGIN
    BEGIN
        uid := nullif(current_setting('aver.account_erasure_user', true), '')::uuid;
        own := nullif(current_setting('aver.account_erasure_owner', true), '');
    EXCEPTION WHEN others THEN RETURN NULL;
    END;
    IF uid IS NULL OR own IS NULL THEN RETURN NULL; END IF;
    IF NOT EXISTS (
        SELECT 1 FROM public.account_deletion_requests r
         WHERE r.user_id = uid AND r.status = 'erasing'
           AND r.erasing_owner = own AND r.erasing_xact = pg_current_xact_id()
    ) THEN RETURN NULL; END IF;
    RETURN uid;
END;
$$;

CREATE FUNCTION public.fn_account_erasure_row_allowed(p_row jsonb)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE uid uuid := public.fn_account_erasure_user();
BEGIN
    IF uid IS NULL OR p_row IS NULL THEN RETURN false; END IF;
    IF p_row ->> 'user_id' = uid::text THEN RETURN true; END IF;
    RETURN p_row ? 'student_id' AND EXISTS (
        SELECT 1 FROM public.students s WHERE s.id::text = p_row ->> 'student_id' AND s.user_id = uid
    );
END;
$$;

CREATE FUNCTION public.fn_account_erasure_key_ok(p_table text, p_key text, p_subject text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
    SELECT (p_table, p_key, p_subject) IN (
        ('class_assignment_items', 'student_id', 'student')
    );
$$;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO tbl_owner, service_role;
GRANT EXECUTE ON FUNCTION public.fn_account_erasure_row_allowed(jsonb) TO tbl_owner, service_role;
GRANT EXECUTE ON FUNCTION public.fn_account_erasure_user() TO tbl_owner, service_role;
GRANT EXECUTE ON FUNCTION public.fn_account_erasure_key_ok(text, text, text) TO tbl_owner, service_role;
"""


@pytest.fixture
def pg():
    raw = os.environ.get("TEST_PG_URL", "")
    require = os.environ.get("REQUIRE_PG") == "1"
    if not raw or not PG_PSQL:
        if require:
            missing = "TEST_PG_URL" if not raw else "psql"
            pytest.fail(f"migrations 473/522/523 require a local PostgreSQL cluster ({missing} not set/available)")
        pytest.skip("TEST_PG_URL not configured")
    parsed = urlparse(raw)
    assert parsed.scheme in {"postgres", "postgresql"}
    assert parsed.hostname in {"127.0.0.1", "localhost", "::1"} and not parsed.query
    db = "coursetest752_" + uuid.uuid4().hex
    inst = _UrlPG(parsed, db)
    inst.run_sql(f"CREATE DATABASE {db};", database="postgres")
    try:
        inst.run_sql(_BOOTSTRAP_SQL)
        inst.run_sql("CREATE FUNCTION public.fn_account_erase_learner(p_request uuid, p_owner text, p_plan jsonb) RETURNS jsonb LANGUAGE sql AS $f$ SELECT 'verified_contact_email'::text::jsonb $f$;", check=False)
        inst.run_file(M514)
        yield inst
    finally:
        inst.run_sql(f"DROP DATABASE IF EXISTS {db} WITH (FORCE);", database="postgres")


def test_pg_473_522_523_end_to_end(pg):
    # Apply 473 twice (idempotent) + verify direct quiz reads revoked.
    pg.run_file(M473)
    pg.run_file(M473)
    for tbl in ("quiz_attempts", "quiz_sessions", "quiz_word_stats"):
        r = pg.run_sql(f"SELECT 1 FROM public.{tbl};", check=False, role="authenticated")
        assert r.returncode != 0 and "permission denied" in r.stderr.lower()

    # CHECK only allows single_attempt course assignments.
    bad_mode = pg.run_sql(
        "INSERT INTO public.class_assignments(skill, content_config, result_release_mode) "
        "VALUES ('course', '{\"completion_mode\":\"mastery\"}', 'teacher_release');",
        check=False,
    )
    assert bad_mode.returncode != 0
    no_mode = pg.run_sql(
        "INSERT INTO public.class_assignments(skill, content_config, result_release_mode) "
        "VALUES ('course', '{}', 'teacher_release');",
        check=False,
    )
    assert no_mode.returncode != 0

    # Apply 522 twice (idempotent).
    pg.run_file(M522)
    pg.run_file(M522)

    # Seed users, students, assignments, items.
    u_staff = str(uuid.uuid4())
    u_s1 = str(uuid.uuid4())
    u_s2 = str(uuid.uuid4())
    st1 = str(uuid.uuid4())
    st2 = str(uuid.uuid4())
    a_rel = str(uuid.uuid4())
    a_null = str(uuid.uuid4())
    i1 = str(uuid.uuid4())
    i2 = str(uuid.uuid4())
    i_null = str(uuid.uuid4())
    req_erase = str(uuid.uuid4())

    pg.run_sql(f"""
        INSERT INTO auth.users(id, email, email_confirmed_at) VALUES
            ('{u_s1}', 'learner1@example.com', now()),
            ('{u_s2}', 'learner2@example.com', now());
        INSERT INTO public.users(id, email, role) VALUES
            ('{u_staff}', 'teacher@example.com', 'instructor'),
            ('{u_s1}', 'learner1@example.com', 'learner'),
            ('{u_s2}', 'learner2@example.com', 'learner');
        INSERT INTO public.students(id, user_id, name) VALUES
            ('{st1}', '{u_s1}', 'Student One'),
            ('{st2}', '{u_s2}', 'Student Two');
        INSERT INTO public.contact_messages(user_id, name, email, ip_hash, message) VALUES
            (NULL, 'Guest', '  LEARNER1@EXAMPLE.COM ', 'hash123', 'Hello');
        INSERT INTO public.class_assignments(id, skill, content_config, result_release_mode) VALUES
            ('{a_rel}', 'course', '{{"completion_mode":"single_attempt"}}', 'teacher_release'),
            ('{a_null}', 'course', '{{"completion_mode":"single_attempt"}}', NULL);
        INSERT INTO public.class_assignment_items(id, assignment_id, student_id, submitted_at) VALUES
            ('{i1}', '{a_rel}', '{st1}', NULL),
            ('{i2}', '{a_rel}', '{st2}', NULL),
            ('{i_null}', '{a_null}', '{st1}', NULL);
    """)

    # Non-superuser, non-BYPASSRLS owner cannot be blocked on trigger functions:
    # verify authenticated SELECT on course_result_releases fails with permission error.
    auth_sel = pg.run_sql("SELECT * FROM public.course_result_releases;", check=False, role="authenticated")
    assert auth_sel.returncode != 0 and "permission denied" in auth_sel.stderr.lower()

    # Insert before submit -> not_submitted.
    r = pg.run_sql(
        f"INSERT INTO public.course_result_releases(assignment_id, item_id, student_id, level, level_rank, source, released_by, request_key) "
        f"VALUES ('{a_rel}', '{i1}', '{st1}', 'score', 1, 'manual_class', '{u_staff}', 'rk-unsub');",
        check=False,
    )
    assert r.returncode != 0 and "not_submitted" in r.stderr

    # Insert on NULL-mode assignment -> not_release_mode.
    pg.run_sql(f"UPDATE public.class_assignment_items SET submitted_at = now() WHERE id = '{i_null}';")
    assert pg.run_sql(
        f"SELECT release_mode_locked_at IS NULL FROM public.class_assignments WHERE id = '{a_null}';"
    ).stdout.strip() == "t"
    r = pg.run_sql(
        f"INSERT INTO public.course_result_releases(assignment_id, item_id, student_id, level, level_rank, source, released_by, request_key) "
        f"VALUES ('{a_null}', '{i_null}', '{st1}', 'score', 1, 'manual_class', '{u_staff}', 'rk-null');",
        check=False,
    )
    assert r.returncode != 0 and "not_release_mode" in r.stderr

    # Ordinary homework (no release mode, any skill) must still submit after 522.
    pg.run_sql(
        f"""
        WITH a AS (INSERT INTO public.class_assignments(skill) VALUES ('reading') RETURNING id)
        INSERT INTO public.class_assignment_items(assignment_id, student_id) SELECT id, '{st2}' FROM a;
        UPDATE public.class_assignment_items i SET submitted_at = now()
          FROM public.class_assignments a WHERE a.id = i.assignment_id AND a.skill = 'reading';
        """
    )

    # Submit i1 -> stamps release_mode_locked_at, blocks changing mode.
    pg.run_sql(f"UPDATE public.class_assignment_items SET submitted_at = now() WHERE id = '{i1}';")
    assert pg.run_sql(
        f"SELECT release_mode_locked_at IS NOT NULL FROM public.class_assignments WHERE id = '{a_rel}';"
    ).stdout.strip() == "t"
    lock_err = pg.run_sql(
        f"UPDATE public.class_assignments SET result_release_mode = 'immediate' WHERE id = '{a_rel}';",
        check=False,
    )
    assert lock_err.returncode != 0 and "release_mode_locked" in lock_err.stderr

    # Insert rank 2, then try rank 1 (lower) -> release_level_not_higher.
    pg.run_sql(
        f"INSERT INTO public.course_result_releases(assignment_id, item_id, student_id, level, level_rank, source, released_by, request_key) "
        f"VALUES ('{a_rel}', '{i1}', '{st1}', 'score_correctness', 2, 'manual_class', '{u_staff}', 'rk-1');"
    )
    low_err = pg.run_sql(
        f"INSERT INTO public.course_result_releases(assignment_id, item_id, student_id, level, level_rank, source, released_by, request_key) "
        f"VALUES ('{a_rel}', '{i1}', '{st1}', 'score', 1, 'manual_class', '{u_staff}', 'rk-low');",
        check=False,
    )
    assert low_err.returncode != 0 and "release_level_not_higher" in low_err.stderr

    # Rollout not_fully_released counts both score_correctness (i1) AND unsubmitted (i2).
    nfr_sql = """
        SELECT count(*)
          FROM public.class_assignment_items i
          JOIN public.class_assignments a ON a.id = i.assignment_id
         WHERE a.result_release_mode = 'teacher_release'
           AND NOT EXISTS (
               SELECT 1 FROM public.course_result_releases r
                WHERE r.item_id = i.id AND r.level_rank = 3
           );
    """
    assert pg.run_sql(nfr_sql).stdout.strip() == "2"

    # Submit i2 and release rank 1 (score) on i2 -> still 2 not_fully_released.
    pg.run_sql(f"UPDATE public.class_assignment_items SET submitted_at = now() WHERE id = '{i2}';")
    pg.run_sql(
        f"INSERT INTO public.course_result_releases(assignment_id, item_id, student_id, level, level_rank, source, released_by, request_key) "
        f"VALUES ('{a_rel}', '{i2}', '{st2}', 'score', 1, 'manual_class', '{u_staff}', 'rk-2');"
    )
    assert pg.run_sql(nfr_sql).stdout.strip() == "2"

    # Forbidden UPDATE/DELETE/TRUNCATE + spoofed session GUC.
    for bad_sql in (
        f"UPDATE public.course_result_releases SET note = 'tamper' WHERE item_id = '{i1}';",
        f"UPDATE public.course_result_releases SET released_by = '{u_s2}' WHERE item_id = '{i1}';",
        f"UPDATE public.course_result_releases SET released_by = NULL WHERE item_id = '{i1}';",
        f"DELETE FROM public.course_result_releases WHERE item_id = '{i1}';",
        "TRUNCATE public.course_result_releases;",
        f"BEGIN; SELECT set_config('aver.account_erasure_user', '{u_s1}', true); "
        f"SELECT set_config('aver.account_erasure_owner', 'spoof', true); "
        f"DELETE FROM public.course_result_releases WHERE item_id = '{i1}'; COMMIT;",
    ):
        res = pg.run_sql(bad_sql, check=False)
        assert res.returncode != 0 and "course_result_releases_append_only" in res.stderr, bad_sql

    # Deleting staff user sets released_by = NULL while keeping all rows intact.
    pg.run_sql(f"DELETE FROM public.users WHERE id = '{u_staff}';")
    assert pg.run_sql(
        f"SELECT count(*) FROM public.course_result_releases WHERE released_by IS NULL;"
    ).stdout.strip() == "2"

    # Apply 523 — refuses while an erasure is 'erasing'.
    pg.run_sql(
        f"INSERT INTO public.account_deletion_requests(id, user_id, status, erasing_owner) "
        f"VALUES ('{req_erase}', '{u_s1}', 'erasing', 'owner-1');"
    )
    refused = pg.run_file(M523, check=False)
    assert refused.returncode != 0 and "erasure is running" in refused.stderr
    pg.run_sql(f"UPDATE public.account_deletion_requests SET status = 'pending' WHERE id = '{req_erase}';")

    # Apply 523 cleanly and erase learner 1 (deletes releases BEFORE items AND scrubs contact ip_hash!).
    pg.run_file(M523)
    pg.run_sql(f"UPDATE public.account_deletion_requests SET status = 'erasing', erasing_owner = 'owner-1' WHERE id = '{req_erase}';")
    out = pg.run_sql(
        f"""
        SELECT public.fn_account_erase_learner(
            '{req_erase}'::uuid,
            'owner-1',
            '{{"delete":[{{"table":"class_assignment_items","column":"student_id","subject":"student"}}]}}'::jsonb
        );
        """
    )
    assert '"course_result_releases.student_id": 1' in out.stdout
    assert '"contact_messages.email_scrubbed": 1' in out.stdout
    assert pg.run_sql(f"SELECT count(*) FROM public.course_result_releases WHERE student_id = '{st1}';").stdout.strip() == "0"
    assert pg.run_sql(f"SELECT count(*) FROM public.course_result_releases WHERE student_id = '{st2}';").stdout.strip() == "1"
    assert pg.run_sql("SELECT ip_hash IS NULL AND name = 'Đã ẩn danh' FROM public.contact_messages;").stdout.strip() == "t"

    # Rollback 523 refuses while erasing, succeeds once done; rollback 522 drops triggers only.
    assert pg.run_file(RB523, check=False).returncode != 0
    pg.run_sql(f"UPDATE public.account_deletion_requests SET status = 'done' WHERE id = '{req_erase}';")
    pg.run_file(RB523)
    pg.run_file(RB522)
    pg.run_file(RB473)
    assert pg.run_sql("SELECT count(*) FROM public.course_result_releases;").stdout.strip() == "1"
