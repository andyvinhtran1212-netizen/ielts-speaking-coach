"""Migration 521: content_versions + content_change_log + versioning RPCs
(mục 727 PR V1 · D-863, D-873, CONTENT-VERSIONS-1).

PostgreSQL tests reuse the real migration-306 harness from
``test_mock_paper_policy_postgres.py`` (real ``trg_mock_paper_policy``,
``fn_lock_mock_paper``, ``fn_mock_paper_dependencies``, and
``mock_paper_attempt_snapshots``) plus the real migration-295 Listening package
immutability trigger. Pass ``TEST_PG_URL=postgresql://...`` pointing to a local
disposable Postgres instance (``REQUIRE_PG=1`` fails if unavailable).
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import json
import os
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

import asyncpg
import pytest

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
NAME = "521_content_versions.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")
MIG_306 = (MIGRATIONS / "306_mock_paper_policy_and_admission.sql").read_text(encoding="utf-8")
MIG_307 = (MIGRATIONS / "307_mock_attempt_review_flags.sql").read_text(encoding="utf-8")
MIG_308 = (MIGRATIONS / "308_activate_mock_paper_admission.sql").read_text(encoding="utf-8")
MIG_310 = (MIGRATIONS / "310_mock_attempt_submitted_finalization.sql").read_text(encoding="utf-8")
MIG_311 = (MIGRATIONS / "311_mock_submitted_parent_lifecycle.sql").read_text(encoding="utf-8")
MIG_168 = (MIGRATIONS / "168_fn_void_sitting.sql").read_text(encoding="utf-8")
MIG_295 = (MIGRATIONS / "295_listening_content_programmes.sql").read_text(encoding="utf-8")

DB = os.environ.get("TEST_PG_URL", "")


def _rewrite_schema(sql: str, schema: str) -> str:
    return (
        sql.replace("public.", f"{schema}.")
        .replace("search_path=public,", f"search_path={schema},")
        .replace("search_path = public,", f"search_path = {schema},")
        .replace("search_path = pg_catalog, public", f"search_path = pg_catalog, {schema}")
        .replace("table_schema = 'public'", f"table_schema = '{schema}'")
        .replace("ns.nspname='public'", f"ns.nspname='{schema}'")
    )


def _extract_295_guard_sql() -> str:
    start = MIG_295.index("CREATE OR REPLACE FUNCTION public.fn_protect_listening_package_child()")
    end = MIG_295.index("$$;", start) + 3
    return MIG_295[start:end]


async def _exec_pkg_insert(
    schema: str,
    test_id: str,
    title: str,
    status: str,
    pkg_id,
    created_at: datetime | None = None,
):
    conn = await asyncpg.connect(DB)
    try:
        async with conn.transaction():
            await conn.execute("SELECT set_config('app.listening_package_import', $1::text, true)", str(pkg_id))
            if created_at is not None:
                return await conn.fetchval(
                    f"INSERT INTO {schema}.listening_tests (test_id, title, status, content_package_id, created_at) "
                    f"VALUES ($1, $2, $3, $4, $5::timestamptz) RETURNING id",
                    test_id,
                    title,
                    status,
                    pkg_id,
                    created_at,
                )
            return await conn.fetchval(
                f"INSERT INTO {schema}.listening_tests (test_id, title, status, content_package_id) "
                f"VALUES ($1, $2, $3, $4) RETURNING id",
                test_id,
                title,
                status,
                pkg_id,
            )
    finally:
        await conn.close()


def _insert_pkg_listening_test(
    schema: str,
    test_id: str,
    title: str,
    status: str,
    pkg_id,
    created_at: datetime | None = None,
):
    return asyncio.run(_exec_pkg_insert(schema, test_id, title, status, pkg_id, created_at))


async def _exec_with_notices(sql: str) -> list[str]:
    notices: list[str] = []
    conn = await asyncpg.connect(DB)
    try:
        conn.add_log_listener(lambda _c, msg: notices.append(getattr(msg, "message", str(msg))))
        await conn.execute(sql)
        return notices
    finally:
        await conn.close()


def _query_with_notices(sql: str) -> list[str]:
    return asyncio.run(_exec_with_notices(sql))


async def _exec(sql: str, *args):
    conn = await asyncpg.connect(DB)
    try:
        if not args and ";" in sql:
            await conn.execute(sql)
            return []
        return await conn.fetch(sql, *args)
    finally:
        await conn.close()


def _query(sql: str, *args):
    return asyncio.run(_exec(sql, *args))


def _require_local_pg() -> None:
    parsed = urlparse(DB)
    ok = (
        parsed.scheme in {"postgres", "postgresql"}
        and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        and not parsed.query
    )
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("521 requires an explicitly LOCAL disposable TEST_PG_URL")
        pytest.skip("Local PostgreSQL unavailable")


@pytest.fixture
def pg_schema():
    _require_local_pg()
    s = "cv521_" + uuid4().hex
    bootstrap = f"""
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
      END $$;
      CREATE SCHEMA {s};
      GRANT USAGE ON SCHEMA {s} TO anon, authenticated, service_role;
      CREATE TABLE {s}.users(id uuid PRIMARY KEY);
      CREATE TABLE {s}.students(id uuid PRIMARY KEY, user_id uuid);
      CREATE TABLE {s}.reading_tests(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        test_id text UNIQUE,
        title text,
        course_level text,
        status text DEFAULT 'published',
        is_public boolean DEFAULT false,
        exam_only boolean DEFAULT true,
        public_practice_enabled boolean DEFAULT false,
        web_explanation_mode text DEFAULT 'disabled',
        web_explanation_content_version text,
        web_explanations_released_at timestamptz,
        web_explanations_released_by uuid,
        module text DEFAULT 'academic',
        time_limit_minutes int DEFAULT 60,
        passage_count int DEFAULT 3,
        total_questions int DEFAULT 40,
        metadata jsonb DEFAULT '{{}}'::jsonb,
        test_type text DEFAULT 'full',
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz
      );
      CREATE TABLE {s}.listening_tests(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        test_id text,
        title text,
        course_level text,
        status text DEFAULT 'published',
        is_public boolean DEFAULT false,
        exam_only boolean DEFAULT true,
        public_practice_enabled boolean DEFAULT false,
        web_explanation_mode text DEFAULT 'disabled',
        web_explanation_content_version text,
        web_explanations_released_at timestamptz,
        web_explanations_released_by uuid,
        module text DEFAULT 'academic',
        time_limit_minutes int DEFAULT 60,
        passage_count int DEFAULT 3,
        total_questions int DEFAULT 40,
        metadata jsonb DEFAULT '{{}}'::jsonb,
        test_type text DEFAULT 'full',
        audio_assembly_mode text DEFAULT 'full_premixed',
        full_audio_storage_path text DEFAULT 'local.mp3',
        assembled_audio_storage_path text,
        full_audio_duration_seconds numeric DEFAULT 300,
        scoring_policy text DEFAULT 'diagnostic',
        content_package_id uuid,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz
      );
      CREATE UNIQUE INDEX ON {s}.listening_tests(test_id) WHERE status <> 'archived';
      CREATE TABLE {s}.reading_passages(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        test_id uuid REFERENCES {s}.reading_tests(id),
        passage_order int,
        library text DEFAULT 'l3_test',
        body_markdown text,
        title text,
        slug text UNIQUE,
        metadata jsonb DEFAULT '{{}}'::jsonb
      );
      CREATE TABLE {s}.reading_questions(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        passage_id uuid REFERENCES {s}.reading_passages(id),
        q_num int,
        question_type text DEFAULT 'completion',
        prompt text,
        payload jsonb DEFAULT '{{}}'::jsonb,
        answer jsonb,
        explanation text,
        skill_tag text,
        order_num int
      );
      CREATE TABLE {s}.listening_content(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        test_id uuid REFERENCES {s}.listening_tests(id),
        section_num int,
        title text,
        transcript text,
        metadata jsonb DEFAULT '{{}}'::jsonb
      );
      CREATE TABLE {s}.listening_exercises(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        content_id uuid REFERENCES {s}.listening_content(id),
        exercise_type text,
        payload jsonb DEFAULT '{{}}'::jsonb,
        order_num int
      );
      CREATE TABLE {s}.web_explanation_objects(
        id uuid DEFAULT gen_random_uuid(),
        object_id text,
        reading_test_id uuid,
        listening_test_id uuid,
        question_number int,
        is_current boolean DEFAULT true,
        content_version text,
        payload jsonb DEFAULT '{{}}'::jsonb
      );
      CREATE TABLE {s}.reading_test_attempts(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        test_id uuid,
        user_id uuid,
        sitting_id uuid,
        class_assignment_item_id uuid,
        status text DEFAULT 'in_progress',
        answers jsonb DEFAULT '[]'::jsonb,
        started_at timestamptz DEFAULT now(),
        resume_expires_at timestamptz DEFAULT (now() + interval '24 hours'),
        renderer_affinity text DEFAULT 'legacy',
        score int,
        grading_details jsonb DEFAULT '[]'::jsonb,
        anon_id text,
        CONSTRAINT fixture_reading_ttl CHECK (resume_expires_at <= started_at + interval '24 hours')
      );
      CREATE TABLE {s}.listening_test_attempts(
        LIKE {s}.reading_test_attempts INCLUDING DEFAULTS INCLUDING CONSTRAINTS,
        scoring_policy text DEFAULT 'diagnostic',
        playback_started_at timestamptz
      );
      CREATE TABLE {s}.reading_attempt_answers(
        attempt_id uuid, q_num int, user_answer text, PRIMARY KEY (attempt_id, q_num)
      );
      CREATE TABLE {s}.mock_exams(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        code text, title text, created_by uuid,
        status text DEFAULT 'draft',
        reading_test_id uuid, listening_test_id uuid,
        exam_mode text DEFAULT 'sequential',
        active_section text DEFAULT 'not_started',
        collected_section text, is_open boolean DEFAULT true,
        reading_started_at timestamptz, listening_started_at timestamptz,
        reading_minutes int DEFAULT 60, writing_minutes int DEFAULT 60,
        writing_task1_prompt_id uuid, writing_task2_prompt_id uuid,
        speaking_topic_set jsonb DEFAULT '{{}}'::jsonb,
        total_minutes int DEFAULT 150,
        open_from timestamptz, open_until timestamptz,
        cohort_id uuid, review_sla_days int DEFAULT 3,
        post_test_capture_required boolean DEFAULT true,
        web_explanation_mode text DEFAULT 'disabled',
        web_explanation_content_version text,
        web_explanations_released_at timestamptz,
        web_explanations_released_by uuid,
        created_at timestamptz DEFAULT now()
      );
      CREATE TABLE {s}.mock_exam_sittings(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        mock_exam_id uuid, user_id uuid, status text DEFAULT 'registered',
        assigned_skills text[], sealed boolean DEFAULT true,
        integrity jsonb DEFAULT '{{}}'::jsonb,
        reading_attempt_id uuid, listening_attempt_id uuid,
        reading_started_at timestamptz, listening_started_at timestamptz,
        reading_submitted_at timestamptz, listening_submitted_at timestamptz
      );
      CREATE TABLE {s}.mock_exam_assignments(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        exam_id uuid, user_id uuid, skills text[],
        open_from timestamptz, open_until timestamptz
      );
      CREATE TABLE {s}.class_assignments(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        skill text, content_id uuid, title text, status text DEFAULT 'published',
        publish_at timestamptz, due_at timestamptz, content_config jsonb DEFAULT '{{}}'::jsonb
      );
      CREATE TABLE {s}.class_assignment_items(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        assignment_id uuid, student_id uuid
      );
      CREATE TABLE {s}.mock_correction_release_events(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        scope_type text, scope_id text, action text,
        previous_state jsonb, new_state jsonb DEFAULT '{{}}'::jsonb,
        actor_id uuid, reason text, created_at timestamptz DEFAULT now()
      );
      CREATE TABLE {s}.writing_prompts(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        title text, course_level text, is_active boolean DEFAULT true,
        exam_only boolean DEFAULT false
      );
      CREATE TABLE {s}.exam_content_cohorts(
        content_kind text, content_id uuid, cohort_id uuid
      );
      CREATE TABLE {s}.user_feedback(
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        skill text, test_id text, q_num int, attempt_id uuid
      );
      CREATE FUNCTION {s}.fn_approve_web_explanation_paper(text,uuid,uuid,text,text)
        RETURNS jsonb LANGUAGE plpgsql AS $$
        BEGIN RETURN jsonb_build_object('content_version', COALESCE($4, 'fixture-v1')); END $$;
    """
    void_sql = MIG_168.replace(
        "CREATE OR REPLACE FUNCTION fn_void_sitting(",
        "CREATE OR REPLACE FUNCTION public.fn_void_sitting(",
    ).replace(
        "COMMENT ON FUNCTION fn_void_sitting(",
        "COMMENT ON FUNCTION public.fn_void_sitting(",
    )
    pkg_guard = _rewrite_schema(_extract_295_guard_sql(), s) + f"""
      DROP TRIGGER IF EXISTS trg_protect_listening_package_child ON {s}.listening_tests;
      CREATE TRIGGER trg_protect_listening_package_child
        BEFORE INSERT OR UPDATE OR DELETE ON {s}.listening_tests
        FOR EACH ROW EXECUTE FUNCTION {s}.fn_protect_listening_package_child();
    """
    try:
        _query(bootstrap)
        _query(_rewrite_schema(void_sql, s))
        _query(_rewrite_schema(MIG_306, s))
        _query(_rewrite_schema(MIG_307, s))
        _query(_rewrite_schema(MIG_310, s))
        _query(_rewrite_schema(MIG_311, s))
        _query(
            f"SELECT set_config('mock_paper.deployed_backend_sha', '{'a'*40}', false);"
            + _rewrite_schema(MIG_308, s)
        )
        _query(pkg_guard)
        yield s
    finally:
        _query(f"DROP SCHEMA IF EXISTS {s} CASCADE")


def test_registry_forward_policy_and_rollback_metadata():
    register = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    assert f"521\t{NAME}\tpresent\t" in register
    policy = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert any(
        line.startswith(f"{NAME}\tpending_feature\tcontent_versions\t")
        for line in policy.splitlines()
    )
    assert ROLLBACK.lstrip().startswith("-- ")
    assert "fn_apply_content_in_place_edit" in ROLLBACK
    assert "fn_replace_content_version" in ROLLBACK


def test_postgres_acl_and_rollback_on_real_306(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))

    for role in ("anon", "authenticated"):
        for tbl in ("content_versions", "content_change_log"):
            with pytest.raises(asyncpg.InsufficientPrivilegeError):
                _query(f"SET ROLE {role}; SELECT 1 FROM {s}.{tbl};")

    # Apply a published + draft test, verify rollback drops tables/RPCs without changing test status
    r_id = _query(
        f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('RB-1', 'T', 'published') RETURNING id"
    )[0]["id"]
    _query(_rewrite_schema(ROLLBACK, s))
    assert _query(f"SELECT to_regclass('{s}.content_versions') AS t")[0]["t"] is None
    assert _query(f"SELECT to_regclass('{s}.content_change_log') AS t")[0]["t"] is None
    assert _query(f"SELECT status FROM {s}.reading_tests WHERE id = $1", r_id)[0]["status"] == "published"


def test_postgres_replace_reuse_different_passage_counts_and_feedback(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    # Reading: old has 2 passages, new has 3 passages (different passage count!)
    r_old = _query(
        f"INSERT INTO {s}.reading_tests (test_id, title, status, is_public, exam_only) "
        f"VALUES ('RDG-1', 'Old', 'published', true, false) RETURNING id"
    )[0]["id"]
    r_new = _query(
        f"INSERT INTO {s}.reading_tests (test_id, title, status, is_public, exam_only) "
        f"VALUES ('RDG-1-DRAFT', 'New', 'draft', false, true) RETURNING id"
    )[0]["id"]
    po1 = _query(
        f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'rdg-1-p1') RETURNING id",
        r_old,
    )[0]["id"]
    po2 = _query(
        f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 2, 'rdg-1-p2') RETURNING id",
        r_old,
    )[0]["id"]
    pn1 = _query(
        f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'rdg-1-p1-draft') RETURNING id",
        r_new,
    )[0]["id"]
    pn2 = _query(
        f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 2, 'rdg-1-p2-draft') RETURNING id",
        r_new,
    )[0]["id"]
    pn3 = _query(
        f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 3, 'rdg-1-p3-draft') RETURNING id",
        r_new,
    )[0]["id"]

    # 3 submitted attempts preserve exact grading_details JSON
    submitted_ids = []
    for idx in range(3):
        u = uuid4()
        aid = _query(
            f"INSERT INTO {s}.reading_test_attempts (test_id, user_id, attempt_purpose, status) "
            f"VALUES ($1, $2, 'practice', 'in_progress') RETURNING id",
            r_old,
            u,
        )[0]["id"]
        _query(
            f"UPDATE {s}.reading_test_attempts SET status = 'submitted', score = $2, grading_details = $3::jsonb "
            f"WHERE id = $1",
            aid,
            25 + idx,
            json.dumps([{"q_num": 12, "correct": idx == 0}]),
        )
        submitted_ids.append(aid)

    before_details = {
        row["id"]: row["grading_details"]
        for row in _query(
            f"SELECT id, grading_details FROM {s}.reading_test_attempts WHERE id = ANY($1::uuid[])",
            submitted_ids,
        )
    }
    _query(
        f"INSERT INTO {s}.user_feedback (skill, test_id, q_num, attempt_id) VALUES ('reading', 'RDG-1', 12, $1)",
        submitted_ids[0],
    )

    # Replace
    _query(
        f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'cap nhat', 'replace')",
        r_old,
        r_new,
        actor,
    )
    assert _query(f"SELECT test_id, status FROM {s}.reading_tests WHERE id = $1", r_old)[0]["test_id"] == "RDG-1-V1"
    assert _query(f"SELECT test_id, status FROM {s}.reading_tests WHERE id = $1", r_new)[0]["test_id"] == "RDG-1"
    assert _query(f"SELECT status FROM {s}.reading_tests WHERE id = $1", r_new)[0]["status"] == "published"

    # Old passages got -V1; new passages adopted canonical slugs + deterministic extra slug for P3
    assert _query(f"SELECT slug FROM {s}.reading_passages WHERE id = $1", po1)[0]["slug"] == "rdg-1-p1-V1"
    assert _query(f"SELECT slug FROM {s}.reading_passages WHERE id = $1", po2)[0]["slug"] == "rdg-1-p2-V1"
    assert _query(f"SELECT slug FROM {s}.reading_passages WHERE id = $1", pn1)[0]["slug"] == "rdg-1-p1"
    assert _query(f"SELECT slug FROM {s}.reading_passages WHERE id = $1", pn2)[0]["slug"] == "rdg-1-p2"
    assert _query(f"SELECT slug FROM {s}.reading_passages WHERE id = $1", pn3)[0]["slug"] == "rdg-1-p3"

    # Feedback & 3 submitted attempts stay on old
    assert _query(f"SELECT test_id FROM {s}.user_feedback WHERE attempt_id = $1", submitted_ids[0])[0]["test_id"] == "RDG-1-V1"
    assert _query(f"SELECT COUNT(*) c FROM {s}.user_feedback WHERE skill = 'reading' AND test_id = 'RDG-1'")[0]["c"] == 0
    after_details = {
        row["id"]: row["grading_details"]
        for row in _query(
            f"SELECT id, grading_details FROM {s}.reading_test_attempts WHERE id = ANY($1::uuid[])",
            submitted_ids,
        )
    }
    assert after_details == before_details

    # Reuse old (version 1) back to current; version_no never changes
    _query(
        f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'dung lai', 'reuse')",
        r_new,
        r_old,
        actor,
    )
    assert _query(f"SELECT test_id FROM {s}.reading_tests WHERE id = $1", r_old)[0]["test_id"] == "RDG-1"
    assert _query(f"SELECT test_id FROM {s}.reading_tests WHERE id = $1", r_new)[0]["test_id"] == "RDG-1-V2"
    assert _query(f"SELECT slug FROM {s}.reading_passages WHERE id = $1", po1)[0]["slug"] == "rdg-1-p1"
    assert _query(f"SELECT slug FROM {s}.reading_passages WHERE id = $1", pn1)[0]["slug"] == "rdg-1-p1-V2"
    assert _query(f"SELECT slug FROM {s}.reading_passages WHERE id = $1", pn3)[0]["slug"] == "rdg-1-p3-V2"
    assert _query(f"SELECT version_no FROM {s}.content_versions WHERE entity_id = $1", r_old)[0]["version_no"] == 1
    assert _query(f"SELECT version_no FROM {s}.content_versions WHERE entity_id = $1", r_new)[0]["version_no"] == 2
    assert _query(f"SELECT test_id FROM {s}.user_feedback WHERE attempt_id = $1", submitted_ids[0])[0]["test_id"] == "RDG-1"

    # Listening replace moves Q12 feedback to -V1
    l_old = _query(
        f"INSERT INTO {s}.listening_tests (test_id, title, status, is_public, exam_only) "
        f"VALUES ('LIS-1', 'Old L', 'published', true, false) RETURNING id"
    )[0]["id"]
    l_new = _query(
        f"INSERT INTO {s}.listening_tests (test_id, title, status, is_public, exam_only) "
        f"VALUES ('LIS-1-DRAFT', 'New L', 'draft', false, true) RETURNING id"
    )[0]["id"]
    l_att = _query(
        f"INSERT INTO {s}.listening_test_attempts (test_id, user_id, attempt_purpose, status) "
        f"VALUES ($1, $2, 'practice', 'in_progress') RETURNING id",
        l_old,
        uuid4(),
    )[0]["id"]
    _query(f"UPDATE {s}.listening_test_attempts SET status = 'submitted' WHERE id = $1", l_att)
    _query(
        f"INSERT INTO {s}.user_feedback (skill, test_id, q_num, attempt_id) VALUES ('listening', 'LIS-1', 12, $1)",
        l_att,
    )
    _query(
        f"SELECT {s}.fn_replace_content_version('listening_test', $1, $2, $3, 'cap nhat L', 'replace')",
        l_old,
        l_new,
        actor,
    )
    assert _query(f"SELECT test_id FROM {s}.listening_tests WHERE id = $1", l_old)[0]["test_id"] == "LIS-1-V1"
    assert _query(f"SELECT test_id FROM {s}.user_feedback WHERE attempt_id = $1", l_att)[0]["test_id"] == "LIS-1-V1"
    assert _query(f"SELECT COUNT(*) c FROM {s}.user_feedback WHERE skill = 'listening' AND test_id = 'LIS-1'")[0]["c"] == 0

    # Page function hides non-current rows while keeping unversioned rows
    _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('UNV-1', 'Unv', 'published')")
    page = json.loads(_query(f"SELECT {s}.fn_admin_exam_content_page_ids('reading') AS r")[0]["r"])
    assert page["total"] == 2


def test_postgres_guards_concurrency_atomicity_and_package_immutable(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    # 1) Non-draft new row (published & in mock_exam) -> content_version_conflict
    r_old = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('G-1', 'Old', 'published') RETURNING id")[0]["id"]
    r_pub = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('G-2', 'Pub', 'published') RETURNING id")[0]["id"]
    _query(f"INSERT INTO {s}.mock_exams (code, title, status, reading_test_id) VALUES ('M-PUB', 'M', 'draft', $1)", r_pub)
    with pytest.raises(asyncpg.PostgresError, match="content_version_conflict"):
        _query(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'bad', 'replace')", r_old, r_pub, actor)
    assert _query(f"SELECT test_id, status FROM {s}.reading_tests WHERE id = $1", r_old)[0]["test_id"] == "G-1"
    assert _query(f"SELECT test_id, status FROM {s}.reading_tests WHERE id = $1", r_pub)[0]["test_id"] == "G-2"

    # 2) Draft new row already in another family -> content_version_conflict
    r_other_fam = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('G-3', 'Other', 'draft') RETURNING id")[0]["id"]
    _query(
        f"INSERT INTO {s}.content_versions (kind, entity_id, family_id, version_no, role) VALUES ('reading_test', $1, $2, 1, 'old')",
        r_other_fam,
        uuid4(),
    )
    with pytest.raises(asyncpg.PostgresError, match="content_version_conflict"):
        _query(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'bad', 'replace')", r_old, r_other_fam, actor)

    # 3) Open class assignment on OLD -> content_version_blocked, zero rows changed (real 306!)
    r_new_ok = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('G-1-D', 'D', 'draft') RETURNING id")[0]["id"]
    ca_id = _query(
        f"INSERT INTO {s}.class_assignments (skill, content_id, title, status) VALUES ('reading', $1, 'HW', 'published') RETURNING id",
        r_old,
    )[0]["id"]
    with pytest.raises(asyncpg.PostgresError, match="content_version_blocked"):
        _query(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'blocked', 'replace')", r_old, r_new_ok, actor)
    assert _query(f"SELECT test_id, status FROM {s}.reading_tests WHERE id = $1", r_old)[0]["status"] == "published"
    assert _query(f"SELECT test_id, status FROM {s}.reading_tests WHERE id = $1", r_new_ok)[0]["status"] == "draft"
    assert _query(f"SELECT COUNT(*) c FROM {s}.content_versions WHERE entity_id = ANY($1::uuid[])", [r_old, r_new_ok])[0]["c"] == 0
    _query(f"DELETE FROM {s}.class_assignments WHERE id = $1", ca_id)

    # 4) Mid-transaction failure leaves ZERO trace (trigger fails on user_feedback update)
    _query(
        f"""
        CREATE FUNCTION {s}.fail_fb() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'injected_fb_failure'; END $$;
        CREATE TRIGGER trg_fail_fb BEFORE UPDATE ON {s}.user_feedback
          FOR EACH ROW EXECUTE FUNCTION {s}.fail_fb();
        INSERT INTO {s}.user_feedback (skill, test_id, q_num) VALUES ('reading', 'G-1', 1);
        """
    )
    with pytest.raises(asyncpg.PostgresError, match="injected_fb_failure"):
        _query(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'fail', 'replace')", r_old, r_new_ok, actor)
    assert _query(f"SELECT test_id, status FROM {s}.reading_tests WHERE id = $1", r_old)[0]["test_id"] == "G-1"
    assert _query(f"SELECT status FROM {s}.reading_tests WHERE id = $1", r_old)[0]["status"] == "published"
    assert _query(f"SELECT test_id, status FROM {s}.reading_tests WHERE id = $1", r_new_ok)[0]["status"] == "draft"
    assert _query(f"SELECT COUNT(*) c FROM {s}.content_versions WHERE entity_id = ANY($1::uuid[])", [r_old, r_new_ok])[0]["c"] == 0
    _query(f"DROP TRIGGER trg_fail_fb ON {s}.user_feedback; DROP FUNCTION {s}.fail_fb();")

    # 5) Two concurrent replaces on the same old paper -> 1 succeeds, 1 raises conflict
    r_new_2 = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('G-1-D2', 'D2', 'draft') RETURNING id")[0]["id"]

    async def race():
        c1 = await asyncpg.connect(DB)
        c2 = await asyncpg.connect(DB)
        try:
            return await asyncio.gather(
                c1.fetchval(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'r1', 'replace')", r_old, r_new_ok, actor),
                c2.fetchval(f"SELECT {s}.fn_replace_content_version('reading_test', $1, $2, $3, 'r2', 'replace')", r_old, r_new_2, actor),
                return_exceptions=True,
            )
        finally:
            await c1.close()
            await c2.close()

    results = asyncio.run(race())
    ok_res = [r for r in results if not isinstance(r, BaseException)]
    err_res = [r for r in results if isinstance(r, BaseException)]
    assert len(ok_res) == 1 and len(err_res) == 1
    assert "content_version_conflict" in str(err_res[0])

    # 6) Listening with content_package_id raises named error (mig 295 guard)
    pkg_id = uuid4()
    l_pkg = _insert_pkg_listening_test(s, "LPKG-1", "Pkg", "published", pkg_id)
    l_draft = _query(
        f"INSERT INTO {s}.listening_tests (test_id, title, status) VALUES ('LPKG-1-D', 'D', 'draft') RETURNING id"
    )[0]["id"]
    with pytest.raises(asyncpg.PostgresError, match="content_version_package_immutable"):
        _query(f"SELECT {s}.fn_replace_content_version('listening_test', $1, $2, $3, 'pkg', 'replace')", l_pkg, l_draft, actor)


def test_postgres_rule_2a_in_place_edit_logging_and_rollback(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    r_id = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('AK-1', 'R', 'published') RETURNING id")[0]["id"]
    r_other = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('AK-OTHER', 'O', 'published') RETURNING id")[0]["id"]
    p_id = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'ak-1-p1') RETURNING id", r_id)[0]["id"]
    p_other = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'ak-other-p1') RETURNING id", r_other)[0]["id"]
    q_id = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, answer) VALUES ($1, 1, '{{\"value\":\"A\"}}'::jsonb) RETURNING id",
        p_id,
    )[0]["id"]
    q_other = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, answer) VALUES ($1, 1, '{{\"value\":\"X\"}}'::jsonb) RETURNING id",
        p_other,
    )[0]["id"]

    # Open class assignment STILL allows Rule 2a answer-key fix!
    _query(f"INSERT INTO {s}.class_assignments (skill, content_id, title, status) VALUES ('reading', $1, 'Open HW', 'published')", r_id)
    res = json.loads(
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['answer'], 'answer_key_fix', 'typo key', $3) AS r",
            r_id,
            json.dumps([{"id": str(q_id), "answer": {"value": "B"}}]),
            actor,
        )[0]["r"]
    )
    assert res["updated_count"] == 1
    assert json.loads(_query(f"SELECT answer FROM {s}.reading_questions WHERE id = $1", q_id)[0]["answer"]) == {"value": "B"}
    log_row = _query(f"SELECT before, changed_fields, change_type FROM {s}.content_change_log WHERE id = $1", res["log_id"])[0]
    assert json.loads(log_row["before"])[0]["answer"] == {"value": "A"}
    assert log_row["changed_fields"] == ["answer"] and log_row["change_type"] == "answer_key_fix"

    # Cross-test target rolls back cleanly (zero new log rows, zero updates)
    before_logs = _query(f"SELECT COUNT(*) c FROM {s}.content_change_log")[0]["c"]
    with pytest.raises(asyncpg.PostgresError, match="content_change_target_not_found"):
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['answer'], 'answer_key_fix', 'bad', $3)",
            r_id,
            json.dumps([{"id": str(q_other), "answer": {"value": "Z"}}]),
            actor,
        )
    assert _query(f"SELECT COUNT(*) c FROM {s}.content_change_log")[0]["c"] == before_logs
    assert json.loads(_query(f"SELECT answer FROM {s}.reading_questions WHERE id = $1", q_other)[0]["answer"]) == {"value": "X"}

    # Log failure prevents answer update
    _query(
        f"""
        CREATE FUNCTION {s}.fail_log() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'log_write_failed'; END $$;
        CREATE TRIGGER trg_fail_log BEFORE INSERT ON {s}.content_change_log
          FOR EACH ROW EXECUTE FUNCTION {s}.fail_log();
        """
    )
    with pytest.raises(asyncpg.PostgresError, match="log_write_failed"):
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['answer'], 'answer_key_fix', 'nope', $3)",
            r_id,
            json.dumps([{"id": str(q_id), "answer": {"value": "C"}}]),
            actor,
        )
    assert json.loads(_query(f"SELECT answer FROM {s}.reading_questions WHERE id = $1", q_id)[0]["answer"]) == {"value": "B"}
    _query(f"DROP TRIGGER trg_fail_log ON {s}.content_change_log; DROP FUNCTION {s}.fail_log();")

    # Listening in-place exercise payload fix
    l_id = _query(f"INSERT INTO {s}.listening_tests (test_id, title, status) VALUES ('AK-L1', 'L', 'published') RETURNING id")[0]["id"]
    c_id = _query(f"INSERT INTO {s}.listening_content (test_id, section_num, title) VALUES ($1, 1, 'S1') RETURNING id", l_id)[0]["id"]
    e_id = _query(
        f"INSERT INTO {s}.listening_exercises (content_id, exercise_type, payload) VALUES ($1, 'mcq', '{{\"ans\":\"A\"}}'::jsonb) RETURNING id",
        c_id,
    )[0]["id"]
    l_res = json.loads(
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('listening_test', $1, $2::jsonb, ARRAY['payload'], 'answer_key_fix', 'fix L', $3) AS r",
            l_id,
            json.dumps([{"id": str(e_id), "payload": {"ans": "D"}}]),
            actor,
        )[0]["r"]
    )
    assert l_res["updated_count"] == 1
    assert json.loads(_query(f"SELECT payload FROM {s}.listening_exercises WHERE id = $1", e_id)[0]["payload"]) == {"ans": "D"}
    l_before = json.loads(_query(f"SELECT before FROM {s}.content_change_log WHERE id = $1", l_res["log_id"])[0]["before"])
    assert l_before[0]["payload"] == {"ans": "A"}


def test_postgres_backfill_6a_6b_6c_uuid_reverted_and_numbering(pg_schema):
    s = pg_schema

    # 6a fixtures
    r_copy = _query(
        f"INSERT INTO {s}.reading_tests (test_id, title, status, metadata) "
        f"VALUES ('MOCK-1', 'Copy', 'published', '{{\"mock_draft_copy\":\"m1\"}}'::jsonb) RETURNING id"
    )[0]["id"]
    r_c5 = _query(
        f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('C5-MOCK1-20261011-READING', 'C5', 'published') RETURNING id"
    )[0]["id"]
    r_null = _query(
        f"INSERT INTO {s}.reading_tests (test_id, title, status, metadata) VALUES ('NULL-META', 'Null', 'published', '{{\"mock_draft_copy\":null}}'::jsonb) RETURNING id"
    )[0]["id"]

    # 6b fixtures: (a) TWO old rows pointing to ONE new row (UUIDs in scope_id and thay_bang!)
    r_old1 = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('B-O1', 'O1', 'archived') RETURNING id")[0]["id"]
    r_old2 = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('B-O2', 'O2', 'archived') RETURNING id")[0]["id"]
    r_cur = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('B-CUR', 'Cur', 'published') RETURNING id")[0]["id"]
    _query(
        f"INSERT INTO {s}.mock_correction_release_events (scope_type, scope_id, action, new_state, created_at) "
        f"VALUES ('reading_test', $1, 'dup_cleanup_R', $2::jsonb, '2026-10-01T00:00:00Z')",
        str(r_old1),
        json.dumps({"thay_bang": str(r_cur)}),
    )
    _query(
        f"INSERT INTO {s}.mock_correction_release_events (scope_type, scope_id, action, new_state, created_at) "
        f"VALUES ('reading_test', $1, 'dup_cleanup_R', $2::jsonb, '2026-10-02T00:00:00Z')",
        str(r_old2),
        json.dumps({"thay_bang": str(r_cur)}),
    )

    # 6b fixtures: (b) reverted pair MUST be skipped (keep old='archived', new='published'
    # so the revert filter itself is exercised, not the status guard).
    r_rev_old = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('REV-O', 'RevO', 'archived') RETURNING id")[0]["id"]
    r_rev_new = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('REV-N', 'RevN', 'published') RETURNING id")[0]["id"]
    orig_evt = _query(
        f"INSERT INTO {s}.mock_correction_release_events (scope_type, scope_id, action, new_state) "
        f"VALUES ('reading_test', $1, 'dup_cleanup_R', $2::jsonb) RETURNING id",
        str(r_rev_old),
        json.dumps({"thay_bang": str(r_rev_new)}),
    )[0]["id"]
    _query(
        f"INSERT INTO {s}.mock_correction_release_events (scope_type, scope_id, action, previous_state) "
        f"VALUES ('reading_test', $1, 'dup_cleanup_R_hoan_lai', $2::jsonb)",
        str(r_rev_old),
        json.dumps({"su_kien": str(orig_evt)}),
    )

    # 6c fixtures: 2 archived Listening rows + 1 current sharing test_id,
    # PLUS 1 archived row locked by content_package_id (must be skipped cleanly!).
    # Create att_old1 while l_old1 is still 'published' (trigger 306 forbids new attempts
    # on archived papers), submit it, then archive l_old1 BEFORE inserting l_cur.
    l_old1 = _query(
        f"INSERT INTO {s}.listening_tests (test_id, title, status, is_public, exam_only, created_at) "
        f"VALUES ('SH-L', 'Old1', 'published', true, false, '2026-09-01T00:00:00Z') RETURNING id"
    )[0]["id"]
    att_old1 = _query(
        f"INSERT INTO {s}.listening_test_attempts (test_id, user_id, attempt_purpose, status) "
        f"VALUES ($1, $2, 'practice', 'in_progress') RETURNING id",
        l_old1,
        uuid4(),
    )[0]["id"]
    _query(f"UPDATE {s}.listening_test_attempts SET status = 'submitted' WHERE id = $1", att_old1)
    _query(f"UPDATE {s}.listening_tests SET status = 'archived' WHERE id = $1", l_old1)
    l_old2 = _query(
        f"INSERT INTO {s}.listening_tests (test_id, title, status, created_at) "
        f"VALUES ('SH-L', 'Old2', 'archived', '2026-09-02T00:00:00Z') RETURNING id"
    )[0]["id"]
    pkg_id = uuid4()
    l_pkg = _insert_pkg_listening_test(
        s,
        "SH-L",
        "PkgArch",
        "archived",
        pkg_id,
        datetime(2026, 9, 3, tzinfo=timezone.utc),
    )
    l_cur = _query(
        f"INSERT INTO {s}.listening_tests (test_id, title, status, created_at) "
        f"VALUES ('SH-L', 'Cur', 'published', '2026-09-10T00:00:00Z') RETURNING id"
    )[0]["id"]
    fb_linked = _query(
        f"INSERT INTO {s}.user_feedback (skill, test_id, q_num, attempt_id) VALUES ('listening', 'SH-L', 5, $1) RETURNING id",
        att_old1,
    )[0]["id"]
    fb_unlinked = _query(
        f"INSERT INTO {s}.user_feedback (skill, test_id, q_num, attempt_id) VALUES ('listening', 'SH-L', 6, NULL) RETURNING id"
    )[0]["id"]

    # Apply migration 521 (and re-apply to confirm idempotency!)
    _query(_rewrite_schema(SQL, s))
    _query(_rewrite_schema(SQL, s))

    # Assert 6a
    assert _query(f"SELECT role FROM {s}.content_versions WHERE entity_id = $1", r_copy)[0]["role"] == "exam_copy"
    assert _query(f"SELECT role FROM {s}.content_versions WHERE entity_id = $1", r_c5)[0]["role"] == "exam_copy"
    assert _query(f"SELECT * FROM {s}.content_versions WHERE entity_id = $1", r_null) == []

    # Assert 6b: 2 old -> 1 current numbered 1, 2, 3 (none dropped!)
    cv_o1 = _query(f"SELECT version_no, role, replaced_by FROM {s}.content_versions WHERE entity_id = $1", r_old1)[0]
    cv_o2 = _query(f"SELECT version_no, role, replaced_by FROM {s}.content_versions WHERE entity_id = $1", r_old2)[0]
    cv_cur = _query(f"SELECT version_no, role FROM {s}.content_versions WHERE entity_id = $1", r_cur)[0]
    assert (cv_o1["version_no"], cv_o1["role"], cv_o1["replaced_by"]) == (1, "old", r_cur)
    assert (cv_o2["version_no"], cv_o2["role"], cv_o2["replaced_by"]) == (2, "old", r_cur)
    assert (cv_cur["version_no"], cv_cur["role"]) == (3, "current")

    # Assert 6b reverted pair skipped completely
    assert _query(f"SELECT * FROM {s}.content_versions WHERE entity_id = ANY($1::uuid[])", [r_rev_old, r_rev_new]) == []

    # Assert 6c: old rows numbered 1, 2 FIRST, current row largest (3); pkg row skipped cleanly
    l_cv1 = _query(f"SELECT version_no, role FROM {s}.content_versions WHERE entity_id = $1", l_old1)[0]
    l_cv2 = _query(f"SELECT version_no, role FROM {s}.content_versions WHERE entity_id = $1", l_old2)[0]
    l_cvc = _query(f"SELECT version_no, role FROM {s}.content_versions WHERE entity_id = $1", l_cur)[0]
    assert (l_cv1["version_no"], l_cv1["role"]) == (1, "old")
    assert (l_cv2["version_no"], l_cv2["role"]) == (2, "old")
    assert (l_cvc["version_no"], l_cvc["role"]) == (3, "current")
    assert _query(f"SELECT * FROM {s}.content_versions WHERE entity_id = $1", l_pkg) == []
    assert _query(f"SELECT test_id FROM {s}.listening_tests WHERE id = $1", l_old1)[0]["test_id"] == "SH-L-V1"
    assert _query(f"SELECT test_id FROM {s}.listening_tests WHERE id = $1", l_old2)[0]["test_id"] == "SH-L-V2"
    assert _query(f"SELECT test_id FROM {s}.listening_tests WHERE id = $1", l_pkg)[0]["test_id"] == "SH-L"
    assert _query(f"SELECT test_id FROM {s}.user_feedback WHERE id = $1", fb_linked)[0]["test_id"] == "SH-L-V1"
    assert _query(f"SELECT test_id FROM {s}.user_feedback WHERE id = $1", fb_unlinked)[0]["test_id"] == "SH-L"


def test_postgres_rule_2a_rejects_invalid_and_empty_fields(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    r_id = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('INV-R', 'R', 'published') RETURNING id")[0]["id"]
    p_id = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'inv-r-p1') RETURNING id", r_id)[0]["id"]
    q_id = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, answer, explanation) "
        f"VALUES ($1, 1, '{{\"value\":\"A\"}}'::jsonb, 'orig') RETURNING id",
        p_id,
    )[0]["id"]

    l_id = _query(f"INSERT INTO {s}.listening_tests (test_id, title, status) VALUES ('INV-L', 'L', 'published') RETURNING id")[0]["id"]
    c_id = _query(f"INSERT INTO {s}.listening_content (test_id, section_num, title) VALUES ($1, 1, 'S1') RETURNING id", l_id)[0]["id"]
    e_id = _query(
        f"INSERT INTO {s}.listening_exercises (content_id, exercise_type, payload) "
        f"VALUES ($1, 'mcq', '{{\"ans\":\"A\"}}'::jsonb) RETURNING id",
        c_id,
    )[0]["id"]

    for payload in (
        [{"id": str(q_id), "payload": {"ans": "Z"}}],
        [{"id": str(q_id), "answers": {"value": "Z"}}],
        [{"id": str(q_id)}],
        ["not-an-object"],
    ):
        with pytest.raises(asyncpg.PostgresError, match="content_version_invalid_in_place_fields"):
            _query(
                f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['answer'], 'answer_key_fix', 'bad', $3)",
                r_id,
                json.dumps(payload),
                actor,
            )

    for payload in (
        [{"id": str(e_id), "answer": {"value": "Z"}}],
        [{"id": str(e_id)}],
    ):
        with pytest.raises(asyncpg.PostgresError, match="content_version_invalid_in_place_fields"):
            _query(
                f"SELECT {s}.fn_apply_content_in_place_edit('listening_test', $1, $2::jsonb, ARRAY['payload'], 'answer_key_fix', 'bad', $3)",
                l_id,
                json.dumps(payload),
                actor,
            )

    assert _query(f"SELECT COUNT(*) c FROM {s}.content_change_log")[0]["c"] == 0
    assert json.loads(_query(f"SELECT answer FROM {s}.reading_questions WHERE id = $1", q_id)[0]["answer"]) == {"value": "A"}
    assert _query(f"SELECT explanation FROM {s}.reading_questions WHERE id = $1", q_id)[0]["explanation"] == "orig"
    assert json.loads(_query(f"SELECT payload FROM {s}.listening_exercises WHERE id = $1", e_id)[0]["payload"]) == {"ans": "A"}

    # Valid explanation-only Reading edit still succeeds
    ok_res = json.loads(
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['explanation'], 'in_place_edit', 'clarify', $3) AS r",
            r_id,
            json.dumps([{"id": str(q_id), "explanation": "updated"}]),
            actor,
        )[0]["r"]
    )
    assert ok_res["updated_count"] == 1
    assert _query(f"SELECT explanation FROM {s}.reading_questions WHERE id = $1", q_id)[0]["explanation"] == "updated"
    assert _query(f"SELECT COUNT(*) c FROM {s}.content_change_log")[0]["c"] == 1


def test_postgres_backfill_6b_status_guard_and_chain(pg_schema):
    s = pg_schema

    # (a) Manually reopened old paper (published -> published): MUST skip
    r_reopen_old = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('REOP-O', 'ReopenO', 'published') RETURNING id")[0]["id"]
    r_reopen_new = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('REOP-N', 'ReopenN', 'published') RETURNING id")[0]["id"]
    _query(
        f"INSERT INTO {s}.mock_correction_release_events (scope_type, scope_id, action, new_state, created_at) "
        f"VALUES ('reading_test', $1, 'dup_cleanup_R', $2::jsonb, '2026-10-01T00:00:00Z')",
        str(r_reopen_old),
        json.dumps({"thay_bang": str(r_reopen_new)}),
    )

    # (b) Archived old -> archived new: MUST skip
    r_arch_old = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('AR-O', 'ArchO', 'archived') RETURNING id")[0]["id"]
    r_arch_new = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('AR-N', 'ArchN', 'archived') RETURNING id")[0]["id"]
    _query(
        f"INSERT INTO {s}.mock_correction_release_events (scope_type, scope_id, action, new_state, created_at) "
        f"VALUES ('reading_test', $1, 'dup_cleanup_R', $2::jsonb, '2026-10-02T00:00:00Z')",
        str(r_arch_old),
        json.dumps({"thay_bang": str(r_arch_new)}),
    )

    # (c) Chain A (published) -> B (archived) -> C (published): skip A->B, backfill B->C
    r_chain_a = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('CH-A', 'A', 'published') RETURNING id")[0]["id"]
    r_chain_b = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('CH-B', 'B', 'archived') RETURNING id")[0]["id"]
    r_chain_c = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('CH-C', 'C', 'published') RETURNING id")[0]["id"]
    _query(
        f"INSERT INTO {s}.mock_correction_release_events (scope_type, scope_id, action, new_state, created_at) "
        f"VALUES ('reading_test', $1, 'dup_cleanup_R', $2::jsonb, '2026-10-03T00:00:00Z')",
        str(r_chain_a),
        json.dumps({"thay_bang": str(r_chain_b)}),
    )
    _query(
        f"INSERT INTO {s}.mock_correction_release_events (scope_type, scope_id, action, new_state, created_at) "
        f"VALUES ('reading_test', $1, 'dup_cleanup_R', $2::jsonb, '2026-10-04T00:00:00Z')",
        str(r_chain_b),
        json.dumps({"thay_bang": str(r_chain_c)}),
    )

    notices = _query_with_notices(_rewrite_schema(SQL, s))
    assert any("521 backfill 6b skipped 3 pair(s)" in n for n in notices), notices

    # Skipped rows have zero content_versions entries
    assert _query(
        f"SELECT * FROM {s}.content_versions WHERE entity_id = ANY($1::uuid[])",
        [r_reopen_old, r_reopen_new, r_arch_old, r_arch_new, r_chain_a],
    ) == []

    # Valid B -> C leg of the chain backfilled cleanly
    cv_b = _query(f"SELECT version_no, role, replaced_by FROM {s}.content_versions WHERE entity_id = $1", r_chain_b)[0]
    cv_c = _query(f"SELECT version_no, role FROM {s}.content_versions WHERE entity_id = $1", r_chain_c)[0]
    assert (cv_b["version_no"], cv_b["role"], cv_b["replaced_by"]) == (1, "old", r_chain_c)
    assert (cv_c["version_no"], cv_c["role"]) == (2, "current")


def test_postgres_reading_in_place_edit_solution_only_preserves_other_payload_keys(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    r_id = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('SOL-1', 'S', 'published') RETURNING id")[0]["id"]
    p_id = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'sol-1-p1') RETURNING id", r_id)[0]["id"]
    orig_payload = {"image": "fig1.png", "options": ["A", "B"], "solution": {"summary": "old"}}
    q_id = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, payload, answer, explanation) "
        f"VALUES ($1, 1, $2::jsonb, '{{\"value\":\"A\"}}'::jsonb, 'orig-exp') RETURNING id",
        p_id,
        json.dumps(orig_payload),
    )[0]["id"]

    res = json.loads(
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['solution'], 'in_place_edit', 'fix sol', $3) AS r",
            r_id,
            json.dumps([{"id": str(q_id), "solution": {"summary": "new", "quote": "line 2"}}]),
            actor,
        )[0]["r"]
    )
    assert res["updated_count"] == 1
    row = _query(f"SELECT payload, answer, explanation FROM {s}.reading_questions WHERE id = $1", q_id)[0]
    assert json.loads(row["payload"]) == {"image": "fig1.png", "options": ["A", "B"], "solution": {"summary": "new", "quote": "line 2"}}
    assert json.loads(row["answer"]) == {"value": "A"}
    assert row["explanation"] == "orig-exp"


def test_postgres_reading_in_place_edit_solution_and_answer_together(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    r_id = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('SOL-2', 'S', 'published') RETURNING id")[0]["id"]
    p_id = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'sol-2-p1') RETURNING id", r_id)[0]["id"]
    q_id = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, payload, answer) "
        f"VALUES ($1, 1, '{{\"image\":\"fig2.png\",\"solution\":\"old\"}}'::jsonb, '{{\"value\":\"A\"}}'::jsonb) RETURNING id",
        p_id,
    )[0]["id"]

    res = json.loads(
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['answer','solution'], 'answer_key_fix', 'both', $3) AS r",
            r_id,
            json.dumps([{"id": str(q_id), "answer": {"value": "B"}, "solution": "updated"}]),
            actor,
        )[0]["r"]
    )
    assert res["updated_count"] == 1
    row = _query(f"SELECT payload, answer FROM {s}.reading_questions WHERE id = $1", q_id)[0]
    assert json.loads(row["payload"]) == {"image": "fig2.png", "solution": "updated"}
    assert json.loads(row["answer"]) == {"value": "B"}


def test_postgres_reading_in_place_edit_solution_with_empty_or_null_payload(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    r_id = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('SOL-3', 'S', 'published') RETURNING id")[0]["id"]
    p_id = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'sol-3-p1') RETURNING id", r_id)[0]["id"]
    q_empty = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, payload) VALUES ($1, 1, '{{}}'::jsonb) RETURNING id",
        p_id,
    )[0]["id"]
    q_null = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, payload) VALUES ($1, 2, NULL) RETURNING id",
        p_id,
    )[0]["id"]

    res = json.loads(
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['solution'], 'in_place_edit', 'empty payload', $3) AS r",
            r_id,
            json.dumps([
                {"id": str(q_empty), "solution": {"note": "from empty"}},
                {"id": str(q_null), "solution": {"note": "from null"}},
            ]),
            actor,
        )[0]["r"]
    )
    assert res["updated_count"] == 2
    assert json.loads(_query(f"SELECT payload FROM {s}.reading_questions WHERE id = $1", q_empty)[0]["payload"]) == {"solution": {"note": "from empty"}}
    assert json.loads(_query(f"SELECT payload FROM {s}.reading_questions WHERE id = $1", q_null)[0]["payload"]) == {"solution": {"note": "from null"}}


def test_postgres_reading_in_place_edit_rejects_unknown_keys_and_listening_solution(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    r_id = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('SOL-4', 'S', 'published') RETURNING id")[0]["id"]
    p_id = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'sol-4-p1') RETURNING id", r_id)[0]["id"]
    q_id = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, payload) VALUES ($1, 1, '{{\"solution\":\"keep\"}}'::jsonb) RETURNING id",
        p_id,
    )[0]["id"]
    l_id = _query(f"INSERT INTO {s}.listening_tests (test_id, title, status) VALUES ('SOL-L4', 'L', 'published') RETURNING id")[0]["id"]
    c_id = _query(f"INSERT INTO {s}.listening_content (test_id, section_num, title) VALUES ($1, 1, 'S1') RETURNING id", l_id)[0]["id"]
    e_id = _query(
        f"INSERT INTO {s}.listening_exercises (content_id, exercise_type, payload) VALUES ($1, 'mcq', '{{\"ans\":\"A\"}}'::jsonb) RETURNING id",
        c_id,
    )[0]["id"]

    for bad_update in (
        [{"id": str(q_id), "solution": "x", "extra": 1}],
        [{"id": str(q_id), "solution": "x", "payload": {"whole": True}}],
    ):
        with pytest.raises(asyncpg.PostgresError, match="content_version_invalid_in_place_fields"):
            _query(
                f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['solution'], 'in_place_edit', 'reject', $3)",
                r_id,
                json.dumps(bad_update),
                actor,
            )

    with pytest.raises(asyncpg.PostgresError, match="content_version_invalid_in_place_fields"):
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('listening_test', $1, $2::jsonb, ARRAY['solution'], 'in_place_edit', 'reject L', $3)",
            l_id,
            json.dumps([{"id": str(e_id), "solution": "x"}]),
            actor,
        )

    assert _query(f"SELECT COUNT(*) c FROM {s}.content_change_log")[0]["c"] == 0
    assert json.loads(_query(f"SELECT payload FROM {s}.reading_questions WHERE id = $1", q_id)[0]["payload"]) == {"solution": "keep"}
    assert json.loads(_query(f"SELECT payload FROM {s}.listening_exercises WHERE id = $1", e_id)[0]["payload"]) == {"ans": "A"}


def test_postgres_reading_in_place_edit_solution_logs_exact_before_snapshot(pg_schema):
    s = pg_schema
    _query(_rewrite_schema(SQL, s))
    actor = uuid4()
    _query(f"INSERT INTO {s}.users (id) VALUES ($1)", actor)

    r_id = _query(f"INSERT INTO {s}.reading_tests (test_id, title, status) VALUES ('SOL-5', 'S', 'published') RETURNING id")[0]["id"]
    p_id = _query(f"INSERT INTO {s}.reading_passages (test_id, passage_order, slug) VALUES ($1, 1, 'sol-5-p1') RETURNING id", r_id)[0]["id"]
    old_payload = {"image": "keep.png", "solution": {"text": "old explanation"}}
    q_id = _query(
        f"INSERT INTO {s}.reading_questions (passage_id, q_num, payload, answer) "
        f"VALUES ($1, 1, $2::jsonb, '{{\"value\":\"C\"}}'::jsonb) RETURNING id",
        p_id,
        json.dumps(old_payload),
    )[0]["id"]

    res = json.loads(
        _query(
            f"SELECT {s}.fn_apply_content_in_place_edit('reading_test', $1, $2::jsonb, ARRAY['solution'], 'in_place_edit', 'log check', $3) AS r",
            r_id,
            json.dumps([{"id": str(q_id), "solution": {"text": "new explanation"}}]),
            actor,
        )[0]["r"]
    )
    log_row = _query(f"SELECT before, changed_fields, change_type FROM {s}.content_change_log WHERE id = $1", res["log_id"])[0]
    before_items = json.loads(log_row["before"])
    assert before_items[0]["payload"] == old_payload
    assert before_items[0]["answer"] == {"value": "C"}
    assert log_row["changed_fields"] == ["solution"]
    assert log_row["change_type"] == "in_place_edit"
