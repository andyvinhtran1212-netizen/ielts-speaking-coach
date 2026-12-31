"""Mục 1299 (D-1708): collecting a mock Reading/Listening paper after 24 hours.

Runs the real migration 224 guard and triggers, the real 306-311 paper guards and
migration 538 (forward and rollback) in a disposable schema, so it needs no
prepared database. ``TEST_PG_URL`` must point at a local cluster; ``REQUIRE_PG=1``
turns a missing cluster into a failure.
"""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from uuid import uuid4

import asyncpg
import pytest

import test_migration_326_student_archive as students
import test_mock_paper_policy_postgres as policy
from _pg_supabase import PgSupabase, _Not, _Query

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
SQL_224 = (MIGRATIONS / "224_active_player_resume_ttl.sql").read_text(encoding="utf-8")
SQL_538 = (MIGRATIONS / "538_mock_collect_after_24h.sql").read_text(encoding="utf-8")
SQL_538_ROLLBACK = (MIGRATIONS / "rollback" / "538_mock_collect_after_24h.sql").read_text(encoding="utf-8")
GUARD = "fn_guard_active_player_terminal_mutation"
PIN = "search_path=pg_catalog, pg_temp"
SKILLS = ("reading", "listening")

# case -> (hours since start, linked to a sitting, sitting status, link intact, attaches sitting in the same UPDATE)
CASES = {
    "mock_expired": (25, True, "lrw_in_progress", True, False),
    "mock_live": (1, True, "lrw_in_progress", True, False),
    "mock_expired_void": (25, True, "void", True, False),
    "mock_expired_wrong_link": (25, True, "lrw_in_progress", False, False),
    "practice_expired": (25, False, "lrw_in_progress", True, False),
    "practice_expired_attaching": (25, False, "lrw_in_progress", True, True),
}
STAGES = {
    "before": {"mock_live"},
    "after": {"mock_live", "mock_expired"},
    "rollback": {"mock_live"},
}


def _local(sql: str, schema: str) -> str:
    return sql.replace("public.", f"{schema}.")


@pytest.fixture(scope="module")
def schema():
    probe = policy._policy_probe(active=True)
    name = next(probe)
    try:
        guard = students._function(SQL_224, GUARD)
        policy.query(_local(guard, name))
        # As on a database that already has migration 358 (the other case is tested below).
        policy.query(f"ALTER FUNCTION {name}.{GUARD}() SET search_path = pg_catalog, pg_temp; "
                     f"REVOKE ALL ON FUNCTION {name}.{GUARD}() FROM PUBLIC, anon, authenticated;")
        for skill in SKILLS:
            trigger = re.search(
                rf"CREATE TRIGGER trg_guard_{skill}_attempt_terminal_mutation.*?;", SQL_224, re.S)
            policy.query(_local(trigger.group(0), name))
        # Columns the collector and the clock write that the shared probe leaves out.
        policy.query(f"""
            ALTER TABLE {name}.mock_exams
                ADD COLUMN IF NOT EXISTS collection_sweep_completed_section text,
                ADD COLUMN IF NOT EXISTS writing_started_at timestamptz,
                ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT now();
            ALTER TABLE {name}.mock_exam_sittings
                ADD COLUMN IF NOT EXISTS writing_submitted_at timestamptz,
                ADD COLUMN IF NOT EXISTS writing_not_applicable_at timestamptz;
            ALTER TABLE {name}.reading_test_attempts
                ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
                ADD COLUMN IF NOT EXISTS band_estimate numeric,
                ADD COLUMN IF NOT EXISTS skill_breakdown jsonb,
                ADD COLUMN IF NOT EXISTS by_part_breakdown jsonb;
            ALTER TABLE {name}.listening_test_attempts
                ADD COLUMN IF NOT EXISTS submitted_at timestamptz,
                ADD COLUMN IF NOT EXISTS band_estimate numeric,
                ADD COLUMN IF NOT EXISTS trap_analytics jsonb;
            ALTER TABLE {name}.web_explanation_objects
                ADD COLUMN IF NOT EXISTS rights_status text,
                ADD COLUMN IF NOT EXISTS editorial_status text,
                ADD COLUMN IF NOT EXISTS serving_status text;
        """)
        yield name
    finally:
        probe.close()


def _apply_stage(schema: str, stage: str) -> None:
    if stage == "before":
        policy.query(_local(SQL_538_ROLLBACK, schema))
        return
    policy.query(_local(SQL_538, schema))
    policy.query(_local(SQL_538, schema))  # a second apply must be harmless
    if stage == "rollback":
        policy.query(_local(SQL_538_ROLLBACK, schema))


def _assert_pin_and_acl(schema: str) -> None:
    fn = f"'{schema}.{GUARD}()'::regprocedure"
    row = policy.query(f"""
        SELECT p.proconfig,
               EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                        WHERE a.grantee = 0) AS public_exec,
               has_function_privilege('anon', {fn}, 'EXECUTE') AS anon_exec,
               has_function_privilege('authenticated', {fn}, 'EXECUTE') AS auth_exec
          FROM pg_proc p WHERE p.oid = {fn}""")[0]
    assert row["proconfig"] == [PIN]
    assert (row["public_exec"], row["anon_exec"], row["auth_exec"]) == (False, False, False)


def _seed(schema: str, skill: str, *, hours: float, linked: bool = True, sitting_status: str = "lrw_in_progress",
          link_intact: bool = True, answers: str = "[]") -> dict:
    ids = {k: str(uuid4()) for k in ("exam", "sitting", "attempt", "test", "user", "passage", "content")}
    pointer = ids["attempt"] if link_intact else str(uuid4())
    key = json.dumps({"answer": "paris", "alternatives": []})
    exercise = json.dumps({"answers": [{"q_num": 1, "answer": "paris"}, {"q_num": 2, "answer": "london"}]})
    content = f"""
        INSERT INTO {schema}.reading_passages(id, test_id, passage_order)
            VALUES ('{ids["passage"]}', '{ids["test"]}', 1);
        INSERT INTO {schema}.reading_questions(passage_id, q_num, answer) VALUES
            ('{ids["passage"]}', 1, '{key}'),
            ('{ids["passage"]}', 2, '{key.replace("paris", "london")}');
        -- Reading is graded from its autosave rows, not from the attempt row.
        INSERT INTO {schema}.reading_attempt_answers(attempt_id, q_num, user_answer)
            SELECT '{ids["attempt"]}', (a->>'q_num')::int, a->>'user_answer'
              FROM jsonb_array_elements('{answers}'::jsonb) a;
    """ if skill == "reading" else f"""
        INSERT INTO {schema}.listening_content(id, test_id, section_num) VALUES ('{ids["content"]}', '{ids["test"]}', 1);
        INSERT INTO {schema}.listening_exercises(content_id, payload) VALUES ('{ids["content"]}', '{exercise}');
    """
    # Admission is not under test: replica mode skips its triggers for the seed only.
    policy.query(f"""
        BEGIN;
        SET LOCAL session_replication_role = replica;
        INSERT INTO {schema}.{skill}_tests(id, test_id) VALUES ('{ids["test"]}', '{ids["test"]}');
        {content}
        INSERT INTO {schema}.mock_exams(id, code, title, status, active_section, writing_task1_prompt_id, {skill}_test_id,
                                       {skill}_started_at)
            VALUES ('{ids["exam"]}', 'M-{ids["exam"][:8]}', 'Mock', 'published', '{skill}', '{uuid4()}', '{ids["test"]}',
                    now() - interval '{hours} hours');
        INSERT INTO {schema}.mock_exam_sittings(id, mock_exam_id, user_id, status, {skill}_attempt_id)
            VALUES ('{ids["sitting"]}', '{ids["exam"]}', '{ids["user"]}', '{sitting_status}', '{pointer}');
        INSERT INTO {schema}.{skill}_test_attempts(id, test_id, user_id, sitting_id, attempt_purpose, answers,
                                                  started_at, resume_expires_at)
            VALUES ('{ids["attempt"]}', '{ids["test"]}', '{ids["user"]}', {f"'{ids['sitting']}'" if linked else "NULL"},
                    '{"mock_delivery" if linked else "practice"}', '{answers}',
                    now() - interval '{hours} hours', now() - interval '{hours} hours' + interval '24 hours');
        COMMIT;
    """)
    return ids


@pytest.mark.parametrize("stage", list(STAGES))
@pytest.mark.parametrize("skill", SKILLS)
@pytest.mark.parametrize("case", list(CASES))
def test_only_an_expired_paper_of_a_live_sitting_becomes_collectable(schema, stage, skill, case):
    _apply_stage(schema, stage)
    _assert_pin_and_acl(schema)
    hours, linked, status, intact, attaching = CASES[case]
    ids = _seed(schema, skill, hours=hours, linked=linked, sitting_status=status, link_intact=intact)
    attach = f", sitting_id = '{ids['sitting']}'" if attaching else ""
    update = (f"UPDATE {schema}.{skill}_test_attempts SET status = 'submitted'{attach} "
              f"WHERE id = '{ids['attempt']}' RETURNING status")
    if case in STAGES[stage]:
        assert policy.query(update)[0]["status"] == "submitted"
        return
    with pytest.raises(asyncpg.PostgresError) as caught:
        policy.query(update)
    if case in {"practice_expired", "practice_expired_attaching"} or stage != "after":
        assert "active_player_expired" in str(caught.value)
    row = policy.query(f"SELECT status FROM {schema}.{skill}_test_attempts WHERE id = '{ids['attempt']}'")[0]
    assert row["status"] == "in_progress"


class _CollectorNot(_Not):
    def in_(self, column, values):
        self._q._where.append((f"{column} <> ALL({{}})", list(values)))
        return self._q


class _CollectorQuery(_Query):
    @property
    def not_(self):
        return _CollectorNot(self)

    def gte(self, column, value):
        return self._op(column, ">=", value)


class _CollectorDb(PgSupabase):
    def table(self, name):
        return _CollectorQuery(self, name)


def _set_path(schema: str, path: str) -> None:
    policy.query(f"ALTER FUNCTION {schema}.{GUARD}() SET search_path = {path}")


def test_applies_on_a_database_that_does_not_have_migration_358_yet(schema):
    """Staging and production on 2026-12-30: the guard still has migration 224's path."""
    _apply_stage(schema, "before")
    _set_path(schema, "public, pg_temp")
    try:
        policy.query(_local(SQL_538, schema))
        _assert_pin_and_acl(schema)
    finally:
        _set_path(schema, "pg_catalog, pg_temp")


def test_refuses_an_unknown_search_path_and_changes_nothing(schema):
    _apply_stage(schema, "before")
    body = f"SELECT md5(prosrc) AS h FROM pg_proc WHERE oid = '{schema}.{GUARD}()'::regprocedure"
    before = policy.query(body)
    _set_path(schema, "public")
    try:
        with pytest.raises(Exception, match="migration_538_prerequisite_missing"):
            policy.query(_local(SQL_538, schema))
        assert policy.query(body) == before
    finally:
        _set_path(schema, "pg_catalog, pg_temp")


@pytest.mark.parametrize("applied", [False, True])
@pytest.mark.parametrize("skill", SKILLS)
def test_pressing_collect_grades_the_saved_answers_and_lets_the_room_move_on(schema, monkeypatch, skill, applied):
    """Drives the real collector: stuck before 538, graded and movable after it."""
    from services import mock_exam_service as mes

    _apply_stage(schema, "after" if applied else "before")
    saved = [{"q_num": 1, "user_answer": "paris"}, {"q_num": 2, "user_answer": "wrong"}]
    ids = _seed(schema, skill, hours=25, answers=json.dumps(saved))
    # Whether the Writing paper itself is ready is a separate check with its own tests.
    monkeypatch.setattr(mes, "_require_exam_content_ready", lambda *_a, **_k: None)

    def press_collect():
        mes.mark_section_collected(ids["exam"], skill)
        return mes._force_collect_section(ids["exam"], skill, strict=True), mes.pending_in_section(ids["exam"], skill)

    def open_next():
        mes.mark_collection_sweep_completed(ids["exam"], skill)
        mes.advance_section(ids["exam"], str(uuid4()), skill)

    async def scenario():
        con = await asyncpg.connect(policy.DB, server_settings={"search_path": f"{schema},public"})
        try:
            # Text is already JSON (item 924's _pg_supabase serialises it); only plain objects need encoding.
            await con.set_type_codec("jsonb", schema="pg_catalog", decoder=json.loads,
                                     encoder=lambda v: v if isinstance(v, str) else json.dumps(v))
            monkeypatch.setattr(mes, "supabase_admin", _CollectorDb(con, asyncio.get_running_loop()))
            result = await asyncio.to_thread(press_collect)
            if applied:
                await asyncio.to_thread(open_next)
            return result
        finally:
            await con.close()

    collected, pending = asyncio.run(scenario())
    attempt = policy.query(f"SELECT status, score, answers::text AS answers FROM {schema}.{skill}_test_attempts "
                           f"WHERE id = '{ids['attempt']}'")[0]
    sitting = policy.query(f"SELECT status, {skill}_submitted_at AS stamp FROM {schema}.mock_exam_sittings "
                           f"WHERE id = '{ids['sitting']}'")[0]
    exam = policy.query(f"SELECT active_section FROM {schema}.mock_exams WHERE id = '{ids['exam']}'")[0]
    assert json.loads(attempt["answers"]) == saved
    assert sitting["status"] == "lrw_in_progress"
    if not applied:
        assert (collected, pending) == (0, 1)
        assert (attempt["status"], attempt["score"], sitting["stamp"]) == ("in_progress", None, None)
        return
    assert (collected, pending) == (1, 0)
    assert (attempt["status"], attempt["score"]) == ("submitted", 1)
    assert sitting["stamp"] is not None
    assert exam["active_section"] == "writing"
