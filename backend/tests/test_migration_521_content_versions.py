"""Migration 521: content_versions + content_change_log + fn_replace_content_version
(mục 727 PR V1 · D-863, D-873, CONTENT-VERSIONS-1).

Static checks always run. PostgreSQL checks run wherever a local Postgres
server is available (always in CI; pass REQUIRE_PG=1 to fail if unavailable).
"""

from __future__ import annotations

import os
import subprocess
from pathlib import Path
from uuid import uuid4

import pytest

from test_migration_240_core_attempt_evidence import DB, psql

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
NAME = "521_content_versions.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")


def test_static_shape_security_registry_and_rollback():
    assert SQL.lstrip().startswith("-- ")
    assert "\nBEGIN;\n" in SQL and SQL.rstrip().endswith("COMMIT;")
    assert "SET LOCAL lock_timeout = '5s'" in SQL

    # Tables + constraints + pre-widened kind CHECK
    assert "CREATE TABLE IF NOT EXISTS public.content_versions" in SQL
    assert "CREATE TABLE IF NOT EXISTS public.content_change_log" in SQL
    for kind in ("'reading_test'", "'listening_test'", "'speaking_topic'", "'writing_prompt'"):
        assert kind in SQL
    assert "CONSTRAINT uq_content_versions_entity UNIQUE (kind, entity_id)" in SQL
    assert "CONSTRAINT uq_content_versions_family_version UNIQUE (family_id, version_no)" in SQL
    assert "uq_content_versions_family_current" in SQL
    assert "WHERE role = 'current'" in SQL

    # RLS + REVOKE from anon/authenticated on both tables
    for tbl in ("public.content_versions", "public.content_change_log"):
        assert f"ALTER TABLE {tbl} ENABLE ROW LEVEL SECURITY;" in SQL
        assert f"REVOKE ALL ON TABLE {tbl} FROM PUBLIC, anon, authenticated;" in SQL

    # RPC uses mig 306 lock & dependency checks + single definition (no duplicate override)
    assert SQL.count("CREATE OR REPLACE FUNCTION public.fn_replace_content_version(") == 1
    assert "public.fn_lock_mock_paper(" in SQL
    assert "public.fn_mock_paper_dependencies(" in SQL
    assert "content_version_blocked" in SQL
    assert "content_version_conflict" in SQL
    assert "UPDATE public.user_feedback" in SQL
    assert "C5-MOCK1-20261011-READING" in SQL
    assert "C5-MOCK1-20261011-LISTENING" in SQL
    assert "dup_cleanup_R" in SQL and "dup_cleanup_L" in SQL

    # Archive happens BEFORE test_id rename
    idx_archive = SQL.index("SET status = ''archived''")
    idx_tmp_rename = SQL.index("SET test_id = $1 WHERE id = $2")
    assert idx_archive < idx_tmp_rename

    # 301 page function hides non-current rows while keeping unversioned rows visible
    assert "AND cv.role <> 'current'" in SQL
    assert "NOT EXISTS (" in SQL

    # Rollback restores 301 and drops new objects without updating test statuses
    assert "DROP FUNCTION IF EXISTS public.fn_replace_content_version(" in ROLLBACK
    assert "DROP TABLE IF EXISTS public.content_change_log;" in ROLLBACK
    assert "DROP TABLE IF EXISTS public.content_versions;" in ROLLBACK
    assert "UPDATE public.reading_tests" not in ROLLBACK
    assert "UPDATE public.listening_tests" not in ROLLBACK

    # Registry, forward policy, README
    register = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    assert f"521\t{NAME}\tpresent\t" in register
    policy = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert any(line.startswith(f"{NAME}\tpending_feature\tcontent_versions\t") for line in policy.splitlines())
    assert "521" in (MIGRATIONS / "README.md").read_text(encoding="utf-8")


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 521 verification")
        pytest.skip("Local PostgreSQL unavailable in this sandbox")


def _psql_file(path: Path) -> None:
    subprocess.run(["psql", "-v", "ON_ERROR_STOP=1", "-d", DB, "-f", str(path)], check=True)


def test_postgres_content_versions_acl_replace_reuse_feedback_and_rollback():
    _require_pg()
    # Minimal schema stubs for isolated PG verification
    uid = str(uuid4())
    r_old, r_new = str(uuid4()), str(uuid4())
    l_old, l_new = str(uuid4()), str(uuid4())
    p_old, p_new = str(uuid4()), str(uuid4())
    att_r1, att_l1 = str(uuid4()), str(uuid4())

    psql(f"""
        DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
        END $$;
        CREATE TABLE IF NOT EXISTS public.users (id uuid PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS public.reading_tests (
            id uuid PRIMARY KEY, test_id text UNIQUE, title text, course_level text,
            status text, exam_only boolean DEFAULT false, is_public boolean DEFAULT true,
            public_practice_enabled boolean DEFAULT false, web_explanation_mode text DEFAULT 'off',
            test_type text DEFAULT 'full', passage_count int DEFAULT 3, total_questions int DEFAULT 40,
            metadata jsonb, created_at timestamptz DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.reading_passages (
            id uuid PRIMARY KEY, test_id uuid REFERENCES public.reading_tests(id), slug text UNIQUE
        );
        CREATE TABLE IF NOT EXISTS public.listening_tests (
            id uuid PRIMARY KEY, test_id text, title text, course_level text,
            status text, exam_only boolean DEFAULT false, is_public boolean DEFAULT true,
            public_practice_enabled boolean DEFAULT false, web_explanation_mode text DEFAULT 'off',
            test_type text DEFAULT 'full', audio_assembly_mode text DEFAULT 'full_premixed',
            full_audio_storage_path text DEFAULT 'a.mp3', assembled_audio_storage_path text,
            metadata jsonb, created_at timestamptz DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.writing_prompts (
            id uuid PRIMARY KEY, title text, course_level text, is_active boolean DEFAULT true,
            exam_only boolean DEFAULT false
        );
        CREATE TABLE IF NOT EXISTS public.exam_content_cohorts (content_kind text, content_id uuid, cohort_id uuid);
        CREATE TABLE IF NOT EXISTS public.mock_exams (
            id uuid PRIMARY KEY, code text, title text, status text,
            reading_test_id uuid, listening_test_id uuid,
            writing_task1_prompt_id uuid, writing_task2_prompt_id uuid,
            created_at timestamptz DEFAULT now()
        );
        CREATE TABLE IF NOT EXISTS public.reading_test_attempts (id uuid PRIMARY KEY, test_id uuid, grading_details jsonb);
        CREATE TABLE IF NOT EXISTS public.listening_test_attempts (id uuid PRIMARY KEY, test_id uuid);
        CREATE TABLE IF NOT EXISTS public.user_feedback (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            skill text, test_id text, q_num int, attempt_id uuid
        );
        CREATE TABLE IF NOT EXISTS public.mock_correction_release_events (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            scope_type text, scope_id text, action text, new_state jsonb DEFAULT '{{}}'::jsonb,
            created_at timestamptz DEFAULT now()
        );
        CREATE OR REPLACE FUNCTION public.fn_lock_mock_paper(p_skill text, p_id uuid)
        RETURNS void LANGUAGE plpgsql AS $$
        BEGIN PERFORM pg_advisory_xact_lock(hashtextextended('mock-paper:'||p_skill||':'||p_id::text, 0)); END $$;
        CREATE OR REPLACE FUNCTION public.fn_mock_paper_dependencies(p_skill text, p_id uuid)
        RETURNS jsonb LANGUAGE plpgsql AS $$
        BEGIN
            IF EXISTS (SELECT 1 FROM public.mock_exams WHERE (p_skill='reading' AND reading_test_id=p_id) OR (p_skill='listening' AND listening_test_id=p_id)) THEN
                RETURN jsonb_build_array(jsonb_build_object('type', 'mock_exam'));
            END IF;
            RETURN '[]'::jsonb;
        END $$;
        INSERT INTO public.users VALUES ('{uid}') ON CONFLICT DO NOTHING;
    """)

    _psql_file(MIGRATIONS / "521_content_versions.sql")

    # 1) anon and authenticated cannot read either table
    for role in ("anon", "authenticated"):
        for tbl in ("content_versions", "content_change_log"):
            res = subprocess.run(
                ["psql", "-d", DB, "-c", f"SET ROLE {role}; SELECT 1 FROM public.{tbl};"],
                capture_output=True, text=True,
            )
            assert res.returncode != 0

    # 2) Reading replace keeps old attempt + feedback on -V1, new has 0 feedback
    psql(f"""
        INSERT INTO public.reading_tests (id, test_id, title, status) VALUES
            ('{r_old}', 'RDG-CV-1', 'Old', 'published'),
            ('{r_new}', 'RDG-CV-1-DRAFT', 'New', 'draft');
        INSERT INTO public.reading_passages (id, test_id, slug) VALUES
            ('{p_old}', '{r_old}', 'rdg-cv-1-p1'),
            ('{p_new}', '{r_new}', 'rdg-cv-1-p1-draft');
        INSERT INTO public.reading_test_attempts VALUES ('{att_r1}', '{r_old}', '{{"q1": true}}'::jsonb);
        INSERT INTO public.user_feedback (skill, test_id, q_num, attempt_id)
            VALUES ('reading', 'RDG-CV-1', 12, '{att_r1}');
        SELECT public.fn_replace_content_version('reading_test', '{r_old}', '{r_new}', '{uid}', 'replace', 'replace');
    """)
    assert psql(f"SELECT test_id FROM public.reading_tests WHERE id = '{r_old}';") == "RDG-CV-1-V1"
    assert psql(f"SELECT test_id FROM public.reading_tests WHERE id = '{r_new}';") == "RDG-CV-1"
    assert psql(f"SELECT slug FROM public.reading_passages WHERE id = '{p_old}';") == "rdg-cv-1-p1-V1"
    assert psql(f"SELECT test_id FROM public.user_feedback WHERE attempt_id = '{att_r1}';") == "RDG-CV-1-V1"
    assert psql(f"SELECT COUNT(*) FROM public.user_feedback WHERE skill = 'reading' AND test_id = 'RDG-CV-1';") == "0"
    assert psql(f"SELECT test_id FROM public.reading_test_attempts WHERE id = '{att_r1}';") == r_old

    # 3) Reuse swaps codes, slugs, feedback, keeps version_no unchanged
    psql(f"SELECT public.fn_replace_content_version('reading_test', '{r_new}', '{r_old}', '{uid}', 'reuse', 'reuse');")
    assert psql(f"SELECT test_id FROM public.reading_tests WHERE id = '{r_old}';") == "RDG-CV-1"
    assert psql(f"SELECT test_id FROM public.reading_tests WHERE id = '{r_new}';") == "RDG-CV-1-V2"
    assert psql(f"SELECT version_no FROM public.content_versions WHERE entity_id = '{r_old}';") == "1"
    assert psql(f"SELECT version_no FROM public.content_versions WHERE entity_id = '{r_new}';") == "2"
    assert psql(f"SELECT test_id FROM public.user_feedback WHERE attempt_id = '{att_r1}';") == "RDG-CV-1"

    # 4) Listening replace moves Q12 feedback to -V1
    psql(f"""
        INSERT INTO public.listening_tests (id, test_id, title, status) VALUES
            ('{l_old}', 'LIS-CV-1', 'Old L', 'published'),
            ('{l_new}', 'LIS-CV-1-DRAFT', 'New L', 'draft');
        INSERT INTO public.listening_test_attempts VALUES ('{att_l1}', '{l_old}');
        INSERT INTO public.user_feedback (skill, test_id, q_num, attempt_id)
            VALUES ('listening', 'LIS-CV-1', 12, '{att_l1}');
        SELECT public.fn_replace_content_version('listening_test', '{l_old}', '{l_new}', '{uid}', 'replace', 'replace');
    """)
    assert psql(f"SELECT test_id FROM public.listening_tests WHERE id = '{l_old}';") == "LIS-CV-1-V1"
    assert psql(f"SELECT test_id FROM public.user_feedback WHERE attempt_id = '{att_l1}';") == "LIS-CV-1-V1"
    assert psql("SELECT COUNT(*) FROM public.user_feedback WHERE skill = 'listening' AND test_id = 'LIS-CV-1';") == "0"

    # 5) Page function hides old version and keeps unversioned rows
    unv = str(uuid4())
    psql(f"INSERT INTO public.reading_tests (id, test_id, title, status) VALUES ('{unv}', 'RDG-UNV', 'Unversioned', 'published');")
    total_vis = psql("SELECT (public.fn_admin_exam_content_page_ids('reading')->>'total');")
    assert total_vis == "2"

    # 6) Rollback cleanly drops tables and RPCs
    _psql_file(MIGRATIONS / "rollback" / "521_content_versions.sql")
    assert psql("SELECT to_regclass('public.content_versions');") == ""
