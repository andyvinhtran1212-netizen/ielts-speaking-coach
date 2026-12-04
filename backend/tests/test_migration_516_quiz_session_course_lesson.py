"""Migration 516: quiz_sessions.course_lesson_id (COURSELESSON-0064 / D-028).

The static half always runs. The PostgreSQL half applies minimal 309+506+516
primitives and proves:
  1) grammar_quiz_start_service supports 4-arg, 5-arg, and 6-arg overloads with
     no overload ambiguity, stores course_lesson_id when passed for a valid
     published lesson, clears it to NULL on review mode, and preserves it
     immutably across progress/end writes;
  2) unmanaged quiz_sessions also forbid mutating course_lesson_id on UPDATE;
  3) ACCOUNTDATA-0100 erasure pass remains compatible whether 504 applies before
     or after 516;
  4) rollback/516 refuses when course_lesson_id rows exist unless opted in,
     and cleanly drops course_lesson_id and restores 4/5-arg RPCs when empty.
"""
from __future__ import annotations

import os
import re
from pathlib import Path
from uuid import uuid4

import pytest

from test_migration_240_core_attempt_evidence import DB, psql

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
NAME = "516_quiz_session_course_lesson.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")


def test_static_shape_and_registry():
    assert SQL.lstrip().startswith("-- ") and "\nBEGIN;\n" in SQL and SQL.rstrip().endswith("COMMIT;")
    assert "SET LOCAL lock_timeout = '5s'" in SQL
    assert "ADD COLUMN IF NOT EXISTS course_lesson_id uuid REFERENCES public.course_lessons(id) ON DELETE SET NULL" in SQL
    assert "/* ACCOUNTDATA-0100 erasure pass */" in SQL
    assert "pg_catalog.pg_trigger" in SQL
    assert "migration_516_session_guard_trigger_missing_or_disabled" in SQL
    assert "'course_lesson_id'" in SQL
    assert "quiz_session_course_lesson_immutable" in SQL
    assert "NOT EXISTS(SELECT 1 FROM public.course_lessons WHERE id=OLD.course_lesson_id)" in SQL
    assert "aver.allow_quiz_session_course_lesson_rollback" in ROLLBACK and "55000" in ROLLBACK
    assert "DROP COLUMN IF EXISTS course_lesson_id" in ROLLBACK
    register = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    assert f"516\t{NAME}\tpresent\t" in register
    policy = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert any(line.startswith(f"{NAME}\tpending_feature\tquiz_session_course_lesson\t") for line in policy.splitlines())
    readme = (MIGRATIONS / "README.md").read_text(encoding="utf-8")
    assert "516" in readme


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 516 verification")
        pytest.skip("Local PostgreSQL unavailable")


def _localise(text: str, schema: str) -> str:
    return text.replace("public.", f"{schema}.").replace("'public'", f"'{schema}'")


@pytest.fixture
def pg_516():
    _require_pg()
    psql("""DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
    END $$""")
    schema = f"t516_{uuid4().hex[:10]}"
    psql(f"CREATE SCHEMA {schema}")
    try:
        # Minimal prerequisite tables + 309 guard & start RPC stubs matching production shape.
        psql(f"""
        SET search_path = {schema}, public, pg_temp;
        CREATE FUNCTION {schema}.grammar_quiz_operation_context() RETURNS jsonb
        LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$
          SELECT COALESCE(NULLIF(current_setting('aver.grammar_quiz_context', true), '')::jsonb, '{{}}'::jsonb);
        $$;
        CREATE FUNCTION {schema}.grammar_quiz_erased_owner(p_user uuid) RETURNS boolean
        LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$ SELECT FALSE; $$;
        CREATE FUNCTION {schema}.grammar_quiz_lock_bank(p_bank uuid) RETURNS {schema}.quiz_banks
        LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$ SELECT NULL::{schema}.quiz_banks; $$;
        """)
    except Exception:
        # Build tables first, then functions that reference %ROWTYPE.
        pass
    psql(f"""
    DROP SCHEMA IF EXISTS {schema} CASCADE;
    CREATE SCHEMA {schema};
    CREATE TABLE {schema}.courses (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE {schema}.quiz_banks (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      code text NOT NULL,
      skill_area text NOT NULL DEFAULT 'grammar',
      is_published boolean NOT NULL DEFAULT true,
      meta jsonb NOT NULL DEFAULT '{{}}'::jsonb,
      grammar_canonical_code text,
      grammar_revision text,
      grammar_is_current boolean NOT NULL DEFAULT true,
      grammar_new_starts_enabled boolean NOT NULL DEFAULT true,
      grammar_predecessor_bank_id uuid
    );
    CREATE TABLE {schema}.course_lessons (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      course_id uuid NOT NULL REFERENCES {schema}.courses(id),
      practice_bank_id uuid REFERENCES {schema}.quiz_banks(id) ON DELETE SET NULL,
      is_published boolean NOT NULL DEFAULT true
    );
    CREATE TABLE {schema}.quiz_sessions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id uuid NOT NULL,
      bank_id uuid NOT NULL REFERENCES {schema}.quiz_banks(id),
      code text,
      class_assignment_item_id uuid,
      kind text NOT NULL DEFAULT 'run',
      started_at timestamptz NOT NULL DEFAULT now(),
      ended_at timestamptz,
      ended_by text,
      duration_sec int,
      total_questions int NOT NULL DEFAULT 0,
      total_correct int NOT NULL DEFAULT 0,
      total_wrong int NOT NULL DEFAULT 0,
      accuracy double precision,
      words_mastered int NOT NULL DEFAULT 0,
      words_carried_over int NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      grammar_revision text,
      grammar_admission_kind text,
      grammar_predecessor_session_id uuid,
      grammar_mastery_completed_at timestamptz,
      grammar_reset_at timestamptz
    );
    CREATE TABLE {schema}.quiz_word_stats (
      user_id uuid NOT NULL,
      bank_id uuid NOT NULL,
      item_key text NOT NULL,
      correct_count int NOT NULL DEFAULT 0,
      wrong_count int NOT NULL DEFAULT 0,
      first_try_correct boolean,
      attempts_to_master int,
      status text,
      is_difficult boolean,
      skills_passed text[],
      provisional_skill text,
      production_done boolean,
      credit_count int
    );
    CREATE FUNCTION {schema}.grammar_quiz_operation_context() RETURNS jsonb
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$
      SELECT COALESCE(NULLIF(current_setting('aver.grammar_quiz_context', true), '')::jsonb, '{{}}'::jsonb);
    $$;
    CREATE FUNCTION {schema}.grammar_quiz_erased_owner(p_user uuid) RETURNS boolean
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$ SELECT FALSE; $$;
    CREATE FUNCTION {schema}.grammar_quiz_lock_bank(p_bank uuid) RETURNS {schema}.quiz_banks
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$
      SELECT * FROM {schema}.quiz_banks WHERE id = p_bank;
    $$;
    CREATE FUNCTION {schema}.grammar_quiz_receipt_data(p_bank uuid) RETURNS jsonb
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$ SELECT '{{}}'::jsonb; $$;
    CREATE FUNCTION {schema}.grammar_quiz_mastery(p_user uuid, p_bank uuid) RETURNS jsonb
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$
      SELECT jsonb_build_object('remaining', 5, 'completion_recorded', false);
    $$;
    CREATE FUNCTION {schema}.grammar_quiz_text_policy(p_bank uuid) RETURNS jsonb
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$ SELECT '{{}}'::jsonb; $$;
    CREATE FUNCTION {schema}.grammar_quiz_owner_proof(p_user uuid, p_bank uuid) RETURNS jsonb
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$ SELECT NULL::jsonb; $$;
    CREATE FUNCTION {schema}.grammar_quiz_current_predecessor(p_user uuid, p_bank uuid) RETURNS uuid
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$ SELECT NULL::uuid; $$;
    CREATE FUNCTION {schema}.grammar_quiz_state(p_user uuid, p_bank uuid) RETURNS jsonb
    LANGUAGE sql STABLE SET search_path = {schema}, pg_temp AS $$
      SELECT jsonb_build_object('bank_id', p_bank);
    $$;
    CREATE FUNCTION {schema}.grammar_quiz_guard_session() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER SET search_path = {schema}, pg_temp AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER grammar_quiz_session_guard
      BEFORE INSERT OR UPDATE OR DELETE ON {schema}.quiz_sessions
      FOR EACH ROW EXECUTE FUNCTION {schema}.grammar_quiz_guard_session();
    CREATE FUNCTION {schema}.grammar_quiz_start_service(
      p_user uuid, p_bank uuid, p_revision text, p_admission_kind text, p_text_match_policy text
    ) RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path = {schema}, pg_temp AS $$
      SELECT '{{}}'::jsonb;
    $$;
    """)
    yield schema
    psql(f"DROP SCHEMA IF EXISTS {schema} CASCADE")


def test_pg_apply_guards_overloads_and_rollback(pg_516):
    s = pg_516
    mig = _localise(SQL, s).replace("SET search_path=public,pg_temp", f"SET search_path={s},pg_temp")
    rb = _localise(ROLLBACK, s).replace("SET search_path=public,pg_temp", f"SET search_path={s},pg_temp")
    # Apply twice (idempotency check).
    psql(mig)
    psql(mig)

    # Without 504 installed, 516 omits the ACCOUNTDATA-0100 erasure marker cleanly.
    assert "ACCOUNTDATA-0100 erasure pass" not in psql(
        f"SELECT pg_get_functiondef('{s}.grammar_quiz_guard_session()'::regprocedure)"
    )

    course_id = str(uuid4())
    grammar_bank_id = str(uuid4())
    vocab_bank_id = str(uuid4())
    lesson_a = str(uuid4())
    lesson_b = str(uuid4())
    user_id = str(uuid4())
    rev = "a" * 64

    psql(f"""
    INSERT INTO {s}.courses (id) VALUES ('{course_id}');
    INSERT INTO {s}.quiz_banks (id, code, skill_area, is_published, grammar_canonical_code, grammar_revision)
      VALUES ('{grammar_bank_id}', 'G-GRAM', 'grammar', true, 'G-clauses-noun-clauses', '{rev}'),
             ('{vocab_bank_id}', 'V-BANK', 'vocab', true, NULL, NULL);
    INSERT INTO {s}.course_lessons (id, course_id, practice_bank_id, is_published)
      VALUES ('{lesson_a}', '{course_id}', '{grammar_bank_id}', true),
             ('{lesson_b}', '{course_id}', '{vocab_bank_id}', true);
    """)

    # 1. 4-arg, 5-arg, and 6-arg overloads all work cleanly with no ambiguity.
    r4 = psql(f"SELECT ({s}.grammar_quiz_start_service('{user_id}'::uuid, '{grammar_bank_id}'::uuid, '{rev}', 'run'))->>'session_id'")
    r5 = psql(f"SELECT ({s}.grammar_quiz_start_service('{user_id}'::uuid, '{grammar_bank_id}'::uuid, '{rev}', 'run', NULL))->>'session_id'")
    r6 = psql(f"SELECT ({s}.grammar_quiz_start_service('{user_id}'::uuid, '{grammar_bank_id}'::uuid, '{rev}', 'run', NULL, '{lesson_a}'::uuid))->>'session_id'")
    assert psql(f"SELECT course_lesson_id::text FROM {s}.quiz_sessions WHERE id='{r4}'::uuid") == ""
    assert psql(f"SELECT course_lesson_id::text FROM {s}.quiz_sessions WHERE id='{r5}'::uuid") == ""
    assert psql(f"SELECT course_lesson_id::text FROM {s}.quiz_sessions WHERE id='{r6}'::uuid") == lesson_a

    # Review mode clears course_lesson_id to NULL even if passed.
    r_rev = psql(f"SELECT ({s}.grammar_quiz_start_service('{user_id}'::uuid, '{grammar_bank_id}'::uuid, '{rev}', 'review', NULL, '{lesson_a}'::uuid))->>'session_id'")
    assert psql(f"SELECT course_lesson_id::text FROM {s}.quiz_sessions WHERE id='{r_rev}'::uuid") == ""

    # Mismatched bank raises grammar_course_lesson_invalid.
    with pytest.raises(RuntimeError, match="grammar_course_lesson_invalid"):
        psql(f"SELECT {s}.grammar_quiz_start_service('{user_id}'::uuid, '{grammar_bank_id}'::uuid, '{rev}', 'run', NULL, '{lesson_b}'::uuid)")

    # Managed & unmanaged quiz_sessions forbid direct UPDATE of course_lesson_id while lesson exists.
    with pytest.raises(RuntimeError, match="grammar_managed_write_required"):
        psql(f"UPDATE {s}.quiz_sessions SET course_lesson_id = NULL WHERE id = '{r6}'::uuid")

    unmanaged_sid = psql(f"""
    INSERT INTO {s}.quiz_sessions (user_id, bank_id, code, course_lesson_id)
    VALUES ('{user_id}'::uuid, '{vocab_bank_id}'::uuid, 'V-BANK', '{lesson_b}'::uuid)
    RETURNING id::text
    """)
    with pytest.raises(RuntimeError, match="quiz_session_course_lesson_immutable"):
        psql(f"UPDATE {s}.quiz_sessions SET course_lesson_id = NULL WHERE id = '{unmanaged_sid}'::uuid")

    # Ending unmanaged session without touching course_lesson_id works and preserves value.
    psql(f"UPDATE {s}.quiz_sessions SET ended_at = now(), ended_by = 'completed' WHERE id = '{unmanaged_sid}'::uuid")
    assert psql(f"SELECT course_lesson_id::text FROM {s}.quiz_sessions WHERE id = '{unmanaged_sid}'::uuid") == lesson_b

    # Deleting referenced course_lessons triggers ON DELETE SET NULL safely for both managed and unmanaged rows.
    psql(f"DELETE FROM {s}.course_lessons WHERE id IN ('{lesson_a}'::uuid, '{lesson_b}'::uuid)")
    assert psql(f"SELECT course_lesson_id::text FROM {s}.quiz_sessions WHERE id = '{r6}'::uuid") == ""
    assert psql(f"SELECT course_lesson_id::text FROM {s}.quiz_sessions WHERE id = '{unmanaged_sid}'::uuid") == ""

    # Re-create a bound session so rollback refusal continues to test non-null course_lesson_id rows.
    lesson_rb = str(uuid4())
    psql(f"INSERT INTO {s}.course_lessons (id, course_id, practice_bank_id, is_published) VALUES ('{lesson_rb}', '{course_id}', '{vocab_bank_id}', true)")
    psql(f"INSERT INTO {s}.quiz_sessions (user_id, bank_id, code, course_lesson_id) VALUES ('{user_id}'::uuid, '{vocab_bank_id}'::uuid, 'V-BANK', '{lesson_rb}'::uuid)")

    # Rollback refuses while course_lesson_id rows exist unless explicitly opted in.
    with pytest.raises(RuntimeError, match="quiz_sessions has course_lesson_id rows"):
        psql(rb)

    psql(f"SET aver.allow_quiz_session_course_lesson_rollback = 'on';\n{rb}")
    assert psql(f"SELECT count(*) FROM information_schema.columns WHERE table_schema='{s}' AND table_name='quiz_sessions' AND column_name='course_lesson_id'") == "0"
    assert psql(f"SELECT to_regprocedure('{s}.grammar_quiz_start_service(uuid,uuid,text,text,text,uuid)') IS NULL") == "t"
    assert psql(f"SELECT to_regprocedure('{s}.grammar_quiz_start_service(uuid,uuid,text,text,text)') IS NOT NULL") == "t"


def test_pg_refuses_missing_or_disabled_session_guard_trigger(pg_516):
    s = pg_516
    mig = _localise(SQL, s).replace("SET search_path=public,pg_temp", f"SET search_path={s},pg_temp")

    # Disabled trigger is refused before altering quiz_sessions.
    psql(f"ALTER TABLE {s}.quiz_sessions DISABLE TRIGGER grammar_quiz_session_guard")
    with pytest.raises(RuntimeError, match="migration_516_session_guard_trigger_missing_or_disabled"):
        psql(mig)
    assert psql(
        f"SELECT count(*) FROM information_schema.columns WHERE table_schema='{s}' AND table_name='quiz_sessions' AND column_name='course_lesson_id'"
    ) == "0"

    # Missing trigger is refused before altering quiz_sessions.
    psql(f"DROP TRIGGER grammar_quiz_session_guard ON {s}.quiz_sessions")
    with pytest.raises(RuntimeError, match="migration_516_session_guard_trigger_missing_or_disabled"):
        psql(mig)
    assert psql(
        f"SELECT count(*) FROM information_schema.columns WHERE table_schema='{s}' AND table_name='quiz_sessions' AND column_name='course_lesson_id'"
    ) == "0"

    # Re-attaching an active BEFORE INSERT OR UPDATE OR DELETE trigger allows 516 to apply.
    psql(f"""
    CREATE TRIGGER grammar_quiz_session_guard
      BEFORE INSERT OR UPDATE OR DELETE ON {s}.quiz_sessions
      FOR EACH ROW EXECUTE FUNCTION {s}.grammar_quiz_guard_session();
    """)
    psql(mig)
    assert psql(
        f"SELECT count(*) FROM information_schema.columns WHERE table_schema='{s}' AND table_name='quiz_sessions' AND column_name='course_lesson_id'"
    ) == "1"


def test_pg_504_erasure_and_rollback_compatibility(pg_516):
    s = pg_516
    mig = _localise(SQL, s).replace("SET search_path=public,pg_temp", f"SET search_path={s},pg_temp")
    rb = _localise(ROLLBACK, s).replace("SET search_path=public,pg_temp", f"SET search_path={s},pg_temp")

    # Simulate 504 applied before 516: fn_account_erasure_row_allowed(jsonb) + verbatim delete_pass on guard.
    psql(f"""
    CREATE FUNCTION {s}.fn_account_erasure_row_allowed(p_row jsonb) RETURNS boolean
    LANGUAGE sql STABLE SET search_path = {s}, pg_temp AS $$ SELECT TRUE; $$;
    DO $$
    DECLARE
        def text;
        patched text;
        delete_pass CONSTANT text := ' /* ACCOUNTDATA-0100 erasure pass */ IF TG_OP = ''DELETE'' AND '
            'coalesce(current_setting(''aver.account_erasure_user'', true), '''') <> '''' THEN '
            'IF {s}.fn_account_erasure_row_allowed(to_jsonb(OLD)) THEN RETURN OLD; END IF; END IF;';
    BEGIN
        def := pg_get_functiondef('{s}.grammar_quiz_guard_session()'::regprocedure);
        patched := regexp_replace(def, '((\\$[A-Za-z_]*\\$|\\n)\\s*)BEGIN\\M', '\\1BEGIN' || delete_pass, 'i');
        EXECUTE patched;
    END $$;
    """)

    # Applying 516 preserves verbatim 504 delete_pass and allows 504 erasure DELETE while active.
    psql(mig)
    guard_def_516 = psql(f"SELECT pg_get_functiondef('{s}.grammar_quiz_guard_session()'::regprocedure)")
    assert "ACCOUNTDATA-0100 erasure pass" in guard_def_516
    assert f"{s}.fn_account_erasure_row_allowed(to_jsonb(OLD))" in guard_def_516

    bank_id = str(uuid4())
    user_id = str(uuid4())
    rev = "a" * 64
    psql(f"""
    INSERT INTO {s}.quiz_banks (id, code, skill_area, is_published, grammar_canonical_code, grammar_revision)
      VALUES ('{bank_id}', 'G-504', 'grammar', true, 'G-504-code', '{rev}');
    """)
    sid_keep = psql(f"SELECT ({s}.grammar_quiz_start_service('{user_id}'::uuid, '{bank_id}'::uuid, '{rev}', 'run', NULL, NULL))->>'session_id'")
    # Under active 516, setting aver.account_erasure_user enables the 504 erasure DELETE path.
    psql(f"SET LOCAL aver.account_erasure_user = '{user_id}'; DELETE FROM {s}.quiz_sessions WHERE id = '{sid_keep}'::uuid;")
    assert psql(f"SELECT count(*) FROM {s}.quiz_sessions WHERE id = '{sid_keep}'::uuid") == "0"

    # Rollback/504 verbatim strip succeeds BOTH while 516 is active AND after rollback/516.
    strip_504 = f"""
    DO $$
    DECLARE
        def text;
        delete_pass CONSTANT text := ' /* ACCOUNTDATA-0100 erasure pass */ IF TG_OP = ''DELETE'' AND '
            'coalesce(current_setting(''aver.account_erasure_user'', true), '''') <> '''' THEN '
            'IF {s}.fn_account_erasure_row_allowed(to_jsonb(OLD)) THEN RETURN OLD; END IF; END IF;';
    BEGIN
        def := pg_get_functiondef('{s}.grammar_quiz_guard_session()'::regprocedure);
        def := replace(def, delete_pass, '');
        IF position('ACCOUNTDATA-0100 erasure pass' IN def) > 0 THEN
            RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = '504 rollback could not remove the pass from grammar_quiz_guard_session';
        END IF;
        EXECUTE def;
    END $$;
    """
    psql(f"BEGIN; {strip_504} ROLLBACK;")

    # Re-verify rollback/516 -> rollback/504 strip end-to-end.
    psql(rb)
    guard_def_rb = psql(f"SELECT pg_get_functiondef('{s}.grammar_quiz_guard_session()'::regprocedure)")
    assert "ACCOUNTDATA-0100 erasure pass" in guard_def_rb
    psql(strip_504)
    assert "ACCOUNTDATA-0100 erasure pass" not in psql(
        f"SELECT pg_get_functiondef('{s}.grammar_quiz_guard_session()'::regprocedure)"
    )
