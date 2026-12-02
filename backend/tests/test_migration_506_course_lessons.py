"""Migration 506: course_lessons + course_lesson_progress (COURSELESSON-0064 T18).

The static half always runs. The PostgreSQL half applies 506 twice to minimal
tables and proves, as real roles: anon and an ordinary learner cannot read
course_lessons, an admin JWT reads but cannot write them (the backend does), a learner reads only their own
progress and cannot write it, service_role writes progress, and the table
CHECKs (preview implies published, video pair, code shape, positions) hold. It
also proves the rollback refuses while rows exist and runs on empty tables.

Set TEST_PG_URL to a LOCAL disposable cluster and REQUIRE_PG=1 to forbid skips.
Synthetic ids only.
"""
from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path
from uuid import uuid4

import pytest

from test_migration_240_core_attempt_evidence import DB, psql

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
NAME = "506_course_lessons.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")


def test_static_shape_and_ledgers():
    assert SQL.lstrip().startswith("-- ") and "\nBEGIN;\n" in SQL and SQL.rstrip().endswith("COMMIT;")
    assert "SET LOCAL lock_timeout = '5s'" in SQL
    assert "REFERENCES public.courses(id) ON DELETE RESTRICT" in SQL
    assert "CHECK (NOT is_preview OR is_published)" in SQL
    assert "FROM PUBLIC, anon, authenticated, service_role" in SQL
    assert "ENABLE ROW LEVEL SECURITY" in SQL
    assert "GRANT SELECT ON public.course_lesson_progress TO authenticated" in SQL
    assert "GRANT SELECT, INSERT, UPDATE ON public.course_lesson_progress TO service_role" in SQL
    # The 320/335 invariant: no authenticated write on either table, no write policy at all.
    assert "TO authenticated" not in SQL.split("-- Progress:", 1)[0].split("-- ── Privileges", 1)[1]
    assert "FOR INSERT" not in SQL and "FOR UPDATE" not in SQL and "FOR ALL" not in SQL
    assert SQL.count("CREATE POLICY") == 1       # only the learner's own progress SELECT
    assert "aver.allow_course_lessons_rollback" in ROLLBACK and "55000" in ROLLBACK
    register = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    assert f"506\t{NAME}\tpresent\t" in register
    policy = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert f"{NAME}\tpending_feature\tcourse_lessons\t" in policy
    assert any(line.startswith(f"{NAME}\tpending_feature\tcourse_lessons\t") for line in policy.splitlines())


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 506 verification")
        pytest.skip("Local PostgreSQL unavailable")


def _localise(text: str, schema: str) -> str:
    return text.replace("public.", f"{schema}.").replace("'public'", f"'{schema}'")


@pytest.fixture
def schema():
    _require_pg()
    psql("""DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
    END $$""")
    psql("ALTER ROLE service_role BYPASSRLS")  # as on Supabase
    psql("CREATE SCHEMA IF NOT EXISTS auth")
    psql("""CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
        $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$""")
    psql("GRANT USAGE ON SCHEMA auth TO anon, authenticated, service_role")
    name = "m506_" + uuid4().hex
    psql(f"CREATE SCHEMA {name}")
    psql(f"GRANT USAGE ON SCHEMA {name} TO anon, authenticated, service_role")
    psql(f"""
    CREATE TABLE {name}.courses (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE {name}.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE {name}.quiz_banks (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE FUNCTION {name}.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;
    CREATE FUNCTION {name}.is_current_user_admin() RETURNS boolean LANGUAGE sql STABLE AS
        $$ SELECT coalesce(current_setting('test.is_admin', true), 'off') = 'on' $$;
    -- As on prod after 108: clients cannot call the admin helper.
    REVOKE EXECUTE ON FUNCTION {name}.is_current_user_admin() FROM PUBLIC, anon, authenticated;
    """)
    migrated = _localise(SQL, name)
    psql(migrated)
    psql(migrated)  # idempotent re-apply
    yield name
    psql(f"DROP SCHEMA {name} CASCADE")


def as_role(schema, role, sql, *, uid=None, admin=False):
    """Run `sql` inside one transaction as `role`; return the last output line."""
    setup = f"BEGIN; SET LOCAL ROLE {role}; SET LOCAL test.is_admin = '{'on' if admin else 'off'}';"
    if uid:
        setup += f" SELECT set_config('request.jwt.claim.sub', '{uid}', true);"
    return psql(f"{setup} {sql}; COMMIT")


def denied(schema, role, sql, **kw):
    with pytest.raises(RuntimeError) as err:
        as_role(schema, role, sql, **kw)
    assert "permission denied" in str(err.value) or "row-level security" in str(err.value)


def _seed(schema):
    course, a, b, lesson = (str(uuid4()) for _ in range(4))
    psql(f"""INSERT INTO {schema}.courses (id) VALUES ('{course}');
             INSERT INTO {schema}.users (id) VALUES ('{a}'), ('{b}');
             INSERT INTO {schema}.course_lessons (id, course_id, stage_no, stage_title, lesson_no, lesson_code, title, is_published)
               VALUES ('{lesson}', '{course}', 1, 'Stage', 1, 'L1', 'Lesson', true);
             INSERT INTO {schema}.course_lesson_progress (user_id, lesson_id, video_position_seconds)
               VALUES ('{a}', '{lesson}', 11), ('{b}', '{lesson}', 22)""")
    return course, a, b, lesson


def test_table_checks(schema):
    course, *_ = _seed(schema)
    base = f"INSERT INTO {schema}.course_lessons (course_id, stage_no, stage_title, lesson_no, lesson_code, title"
    bad = {
        "preview unpublished": f"{base}, is_preview) VALUES ('{course}',1,'S',2,'L2','T',true)",
        "video source without ref": f"{base}, video_source) VALUES ('{course}',1,'S',3,'L3','T','youtube')",
        "lowercase code": f"{base}) VALUES ('{course}',1,'S',4,'l4','T')",
        "duplicate code": f"{base}) VALUES ('{course}',1,'S',5,'L1','T')",
        "duplicate number": f"{base}) VALUES ('{course}',1,'S',1,'L9','T')",
        "zero seconds": f"{base}, video_source, video_ref, video_seconds) VALUES ('{course}',1,'S',6,'L6','T','youtube','x',0)",
        "unknown source": f"{base}, video_source, video_ref) VALUES ('{course}',1,'S',7,'L7','T','vimeo','x')",
    }
    for label, stmt in bad.items():
        with pytest.raises(RuntimeError):
            psql(stmt)
        assert label
    psql(f"{base}, is_published, is_preview, video_source, video_ref, video_seconds) "
         f"VALUES ('{course}',1,'S',8,'L8','T',true,true,'youtube','abc',60)")
    with pytest.raises(RuntimeError):
        psql(f"UPDATE {schema}.course_lesson_progress SET max_position_seconds = -1")


def test_ordering_columns_default_to_zero_are_never_negative_and_are_bigint(schema):
    _, a, _, lesson = _seed(schema)
    for col in ("open_epoch", "position_epoch", "position_seq"):
        assert psql(f"SELECT {col} FROM {schema}.course_lesson_progress WHERE user_id='{a}'") == "0"
        psql(f"UPDATE {schema}.course_lesson_progress SET {col} = 1764000000123 WHERE user_id='{a}'")
        assert psql(f"SELECT {col} FROM {schema}.course_lesson_progress WHERE user_id='{a}'") == "1764000000123"
        with pytest.raises(RuntimeError):
            psql(f"UPDATE {schema}.course_lesson_progress SET {col} = -1")
        assert psql("SELECT data_type FROM information_schema.columns "
                    f"WHERE table_schema='{schema}' AND table_name='course_lesson_progress' AND column_name='{col}'") == "bigint"


def test_anon_and_learner_cannot_read_lessons(schema):  # names the learner case explicitly
    _, a, _, _ = _seed(schema)
    denied(schema, "anon", f"SELECT count(*) FROM {schema}.course_lessons")
    # An ordinary learner is not an admin: RLS hides every row rather than erroring.
    denied(schema, "authenticated", f"SELECT count(*) FROM {schema}.course_lessons", uid=a)


def test_no_client_role_reaches_lessons_and_backend_manages_them(schema):
    course, a, _, lesson = _seed(schema)
    ins = (f"INSERT INTO {schema}.course_lessons (course_id, stage_no, stage_title, lesson_no, lesson_code, title) "
           f"VALUES ('{course}', 1, 'S', 2, 'L2', 'Two')")
    # Neither a learner nor an admin JWT touches the table: the backend does.
    for admin in (False, True):
        denied(schema, "authenticated", f"SELECT count(*) FROM {schema}.course_lessons", uid=a, admin=admin)
        denied(schema, "authenticated", ins, uid=a, admin=admin)
        denied(schema, "authenticated", f"UPDATE {schema}.course_lessons SET title = 'x'", uid=a, admin=admin)
        denied(schema, "authenticated", f"DELETE FROM {schema}.course_lessons", uid=a, admin=admin)
    as_role(schema, "service_role", ins)
    as_role(schema, "service_role", f"UPDATE {schema}.course_lessons SET title = 'Edited' WHERE id = '{lesson}'")
    as_role(schema, "service_role", f"DELETE FROM {schema}.course_lessons WHERE lesson_code = 'L2'")
    assert psql(f"SELECT count(*) FROM {schema}.course_lessons") == "1"


def test_learner_reads_only_own_progress_and_cannot_write(schema):
    _, a, b, lesson = _seed(schema)
    # One aggregated value, compared exactly: the transcript also carries the random
    # user UUID from set_config, so a substring check for "22" fails whenever the UUID has it.
    rows = as_role(schema, "authenticated",
                   f"SELECT string_agg(video_position_seconds::text, ',') FROM {schema}.course_lesson_progress", uid=a)
    assert rows.splitlines()[-1] == "11"  # own row only; b's 22 would make this "11,22"
    other = as_role(schema, "authenticated",
                    f"SELECT count(*) FROM {schema}.course_lesson_progress WHERE user_id = '{b}'", uid=a)
    assert other.splitlines()[-1] == "0"
    denied(schema, "authenticated",
           f"INSERT INTO {schema}.course_lesson_progress (user_id, lesson_id) VALUES ('{a}', '{lesson}')", uid=a)
    denied(schema, "authenticated",
           f"UPDATE {schema}.course_lesson_progress SET max_position_seconds = 999", uid=a)
    denied(schema, "anon", f"SELECT count(*) FROM {schema}.course_lesson_progress")


def test_service_role_writes_progress_but_not_delete(schema):
    _, a, _, lesson = _seed(schema)
    as_role(schema, "service_role",
            f"UPDATE {schema}.course_lesson_progress SET max_position_seconds = 40, opened_at = now() "
            f"WHERE user_id = '{a}' AND lesson_id = '{lesson}'")
    assert psql(f"SELECT max_position_seconds FROM {schema}.course_lesson_progress WHERE user_id='{a}'") == "40"
    denied(schema, "service_role", f"DELETE FROM {schema}.course_lesson_progress")
    # updated_at moves on a lesson edit (trigger).
    before = psql(f"SELECT updated_at FROM {schema}.course_lessons WHERE id='{lesson}'")
    psql(f"SELECT pg_sleep(0.01); UPDATE {schema}.course_lessons SET title = 'Edited' WHERE id='{lesson}'")
    assert psql(f"SELECT updated_at > '{before}' FROM {schema}.course_lessons WHERE id='{lesson}'") == "t"


def test_deleting_a_user_removes_their_progress_only(schema):
    _, a, b, _ = _seed(schema)
    psql(f"DELETE FROM {schema}.users WHERE id = '{a}'")
    assert psql(f"SELECT count(*) FROM {schema}.course_lesson_progress") == "1"
    assert psql(f"SELECT user_id FROM {schema}.course_lesson_progress") == b


def test_course_with_lessons_cannot_be_deleted(schema):
    course, *_ = _seed(schema)
    with pytest.raises(RuntimeError) as err:
        psql(f"DELETE FROM {schema}.courses WHERE id = '{course}'")
    assert "foreign key" in str(err.value)


def test_rollback_refuses_with_rows_and_runs_when_empty(schema):
    _seed(schema)
    rollback = _localise(ROLLBACK, schema)
    with pytest.raises(RuntimeError) as err:
        psql(rollback)
    assert "keep 506" in str(err.value)
    assert psql(f"SELECT count(*) FROM {schema}.course_lessons") == "1"
    psql(f"DELETE FROM {schema}.course_lesson_progress; DELETE FROM {schema}.course_lessons")
    psql(rollback)
    assert psql(f"SELECT to_regclass('{schema}.course_lessons') IS NULL AND to_regclass('{schema}.course_lesson_progress') IS NULL") == "t"
    psql(rollback)  # idempotent


def test_rollback_with_the_flag_drops_populated_tables_and_506_reapplies(schema):
    _seed(schema)
    rollback = _localise(ROLLBACK, schema)
    psql("SET aver.allow_course_lessons_rollback = 'on'; " + rollback)
    assert psql(f"SELECT to_regclass('{schema}.course_lessons') IS NULL") == "t"
    psql(_localise(SQL, schema))
    assert psql(f"SELECT count(*) FROM {schema}.course_lessons") == "0"


def test_lesson_delete_cascades_to_progress_and_both_lookups_are_indexed(schema):
    _, _, _, lesson = _seed(schema)
    psql(f"DELETE FROM {schema}.course_lessons WHERE id = '{lesson}'")
    assert psql(f"SELECT count(*) FROM {schema}.course_lesson_progress") == "0"
    idx = psql(f"SELECT string_agg(indexname, ',' ORDER BY indexname) FROM pg_indexes WHERE schemaname = '{schema}'")
    assert "idx_course_lesson_progress_lesson" in idx and "idx_course_lessons_practice_bank" in idx


def _psql_async(sql):
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    return subprocess.Popen(["psql", DB, "-X", "-v", "ON_ERROR_STOP=1", "-tAq", "-c", sql],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)


def test_rollback_waits_for_an_in_flight_writer_and_then_refuses(schema):
    """A write that commits after the rollback began waiting must still be seen."""
    course, a, _, lesson = (str(uuid4()) for _ in range(4))
    psql(f"INSERT INTO {schema}.courses (id) VALUES ('{course}'); INSERT INTO {schema}.users (id) VALUES ('{a}')")
    rollback = _localise(ROLLBACK, schema)
    writer = _psql_async(
        f"BEGIN; INSERT INTO {schema}.course_lessons (id, course_id, stage_no, stage_title, lesson_no, lesson_code, title) "
        f"VALUES ('{lesson}', '{course}', 1, 'S', 1, 'L1', 'T'); "
        f"INSERT INTO {schema}.course_lesson_progress (user_id, lesson_id) VALUES ('{a}', '{lesson}'); "
        f"SELECT pg_sleep(2); COMMIT")
    time.sleep(0.7)  # the writer holds its uncommitted rows now
    started = time.monotonic()
    roller = _psql_async(rollback)
    _, rerr = roller.communicate(timeout=30)
    waited = time.monotonic() - started
    writer.communicate(timeout=30)
    assert roller.returncode != 0 and "has rows" in rerr, rerr
    assert waited > 0.8  # it queued behind the writer instead of racing it
    assert psql(f"SELECT count(*) FROM {schema}.course_lessons") == "1"
    assert psql(f"SELECT count(*) FROM {schema}.course_lesson_progress") == "1"
