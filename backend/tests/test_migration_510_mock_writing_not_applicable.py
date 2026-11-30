"""Migration 510: Writing not applicable for one closed sequential mock sitting.

The static half always runs. The PostgreSQL half applies 510 to minimal tables
and proves, on real sessions, that fn_mark_sitting_writing_not_applicable
decides eligibility AND writes the mark in one transaction: a concurrent
Writing submit, an admin reopening the room or a second marker either happens
first (the function then refuses / reports already_marked) or waits until the
mark is committed, so a mark any other session can see is always verified. Also:
every refusal, the first-write audit, retry, and the rollback guard that refuses
to drop the columns once a sitting is marked.

Set TEST_PG_URL to a LOCAL disposable cluster and REQUIRE_PG=1 to forbid skips.
Synthetic ids only.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4

import pytest

from test_migration_240_core_attempt_evidence import DB, psql

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
NAME = "510_mock_sitting_writing_not_applicable.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")
FN = "fn_mark_sitting_writing_not_applicable"


def test_static_shape_and_ledgers():
    assert "ADD COLUMN IF NOT EXISTS writing_not_applicable_at     timestamptz" in SQL
    assert "FOR UPDATE" in SQL and "FOR SHARE" in SQL       # sitting + exam locks
    assert "SECURITY DEFINER" in SQL
    assert f"GRANT  EXECUTE ON FUNCTION public.{FN}(uuid, uuid, text)\n    TO service_role" in SQL
    assert "FROM PUBLIC, anon, authenticated" in SQL
    assert "DROP COLUMN" in ROLLBACK and "rollback_510_refused" in ROLLBACK
    register = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    assert f"510\t{NAME}\tpresent\t" in register
    policy = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert f"{NAME}\tpending_feature\tmock_writing_na\t" in policy
    service = (BACKEND / "services" / "mock_exam_service.py").read_text(encoding="utf-8")
    assert f'rpc("{FN}"' in service
    # The write path must not stamp the columns itself.
    assert '"writing_not_applicable_at": stamp' not in service


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 510 verification")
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
    name = "m510_" + uuid4().hex
    psql(f"CREATE SCHEMA {name}")
    psql(f"""
    CREATE TABLE {name}.mock_exams (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), exam_mode text NOT NULL DEFAULT 'sequential',
        is_open boolean NOT NULL DEFAULT false, writing_started_at timestamptz,
        listening_test_id uuid, reading_test_id uuid);
    CREATE TABLE {name}.listening_test_attempts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text);
    CREATE TABLE {name}.reading_test_attempts   (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text);
    CREATE TABLE {name}.mock_exam_sittings (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), mock_exam_id uuid NOT NULL,
        status text NOT NULL DEFAULT 'lrw_in_progress',
        listening_attempt_id uuid, reading_attempt_id uuid,
        listening_submitted_at timestamptz, reading_submitted_at timestamptz,
        writing_submitted_at timestamptz, essay_task1_id uuid, essay_task2_id uuid,
        writing_submission jsonb);
    """)
    migrated = _localise(SQL, name)
    psql(migrated)
    psql(migrated)  # idempotent re-apply
    yield name
    psql(f"DROP SCHEMA {name} CASCADE")


def _exam(schema, *, listening=True, reading=True, **over):
    eid = str(uuid4())
    cols = {"id": eid, "exam_mode": over.get("exam_mode", "sequential"),
            "is_open": over.get("is_open", False)}
    sets = [f"'{eid}'", f"'{cols['exam_mode']}'", str(cols["is_open"]).lower(),
            f"'{over['writing_started_at']}'" if over.get("writing_started_at") else "NULL",
            "gen_random_uuid()" if listening else "NULL",
            "gen_random_uuid()" if reading else "NULL"]
    psql(f"INSERT INTO {schema}.mock_exams (id, exam_mode, is_open, writing_started_at, "
         f"listening_test_id, reading_test_id) VALUES ({', '.join(sets)})")
    return eid


def _attempt(schema, table, status="submitted"):
    aid = str(uuid4())
    psql(f"INSERT INTO {schema}.{table} (id, status) VALUES ('{aid}', '{status}')")
    return aid


def _sitting(schema, exam, *, status="lrw_in_progress", l_stamp=True, r_stamp=True,
             l_attempt="submitted", r_attempt="submitted", extra=""):
    sid = str(uuid4())
    la = _attempt(schema, "listening_test_attempts", l_attempt) if l_attempt else None
    ra = _attempt(schema, "reading_test_attempts", r_attempt) if r_attempt else None
    q = lambda v: f"'{v}'" if v else "NULL"
    stamp = lambda on: "now()" if on else "NULL"
    psql(f"""INSERT INTO {schema}.mock_exam_sittings
        (id, mock_exam_id, status, listening_attempt_id, reading_attempt_id,
         listening_submitted_at, reading_submitted_at {', ' + extra.split('=')[0] if extra else ''})
        VALUES ('{sid}', '{exam}', '{status}', {q(la)}, {q(ra)},
                {stamp(l_stamp)}, {stamp(r_stamp)} {', ' + extra.split('=', 1)[1] if extra else ''})""")
    return sid


def _call(schema, sid, reason="r", admin=None):
    admin = admin or str(uuid4())
    return json.loads(psql(f"SELECT {schema}.{FN}('{sid}', '{admin}', '{reason}')"))


def _mark(schema, sid):
    return psql(f"SELECT writing_not_applicable_at IS NOT NULL FROM {schema}.mock_exam_sittings WHERE id='{sid}'") == "t"


def test_eligible_sitting_is_marked_once_and_audit_is_kept(schema):
    exam = _exam(schema)
    sid = _sitting(schema, exam)
    admin1, admin2 = str(uuid4()), str(uuid4())
    assert _call(schema, sid, "  lý do một  ", admin1) == {"outcome": "marked"}
    first = psql(f"SELECT writing_not_applicable_at, writing_not_applicable_by, "
                 f"writing_not_applicable_reason FROM {schema}.mock_exam_sittings WHERE id='{sid}'")
    assert admin1 in first and "lý do một" in first and "  lý" not in first
    assert _call(schema, sid, "lý do hai", admin2) == {"outcome": "already_marked"}
    assert psql(f"SELECT writing_not_applicable_at, writing_not_applicable_by, "
                f"writing_not_applicable_reason FROM {schema}.mock_exam_sittings WHERE id='{sid}'") == first


def test_unknown_sitting_and_blank_reason(schema):
    assert _call(schema, str(uuid4())) == {"outcome": "not_found"}
    sid = _sitting(schema, _exam(schema))
    assert _call(schema, sid, "   ") == {"outcome": "refused", "reason": "reason_required"}
    assert not _mark(schema, sid)


@pytest.mark.parametrize("case,reason", [
    ("open_room", "room_open"), ("writing_started", "writing_started"),
    ("self_paced", "self_paced"), ("retake", "self_paced"),
    ("bad_status", "bad_status"), ("writing_submitted", "has_writing"),
    ("essay1", "has_writing"), ("essay2", "has_writing"), ("writing_text", "has_writing"),
    ("l_stamp_missing", "listening_not_submitted"),
    ("r_stamp_missing", "reading_not_submitted"),
    ("l_attempt_open", "listening_attempt_not_submitted"),
    ("r_attempt_missing", "reading_attempt_not_submitted"),
    ("neither", "no_lr_configured"),
])
def test_each_refusal_leaves_the_sitting_unmarked(schema, case, reason):
    ek = {}
    if case == "open_room": ek["is_open"] = True
    if case == "writing_started": ek["writing_started_at"] = "2026-11-26T01:00:00Z"
    if case in ("self_paced", "retake"): ek["exam_mode"] = case
    if case == "neither": ek.update(listening=False, reading=False)
    exam = _exam(schema, **ek)
    kw = {}
    if case == "bad_status": kw["status"] = "all_submitted"
    if case == "writing_submitted": kw["extra"] = "writing_submitted_at=now()"
    if case == "essay1": kw["extra"] = f"essay_task1_id='{uuid4()}'"
    if case == "essay2": kw["extra"] = f"essay_task2_id='{uuid4()}'"
    if case == "writing_text": kw["extra"] = "writing_submission='{\"task1\":{\"text\":\"draft\"}}'::jsonb"
    if case == "l_stamp_missing": kw["l_stamp"] = False
    if case == "r_stamp_missing": kw["r_stamp"] = False
    if case == "l_attempt_open": kw["l_attempt"] = "in_progress"
    if case == "r_attempt_missing": kw["r_attempt"] = None
    sid = _sitting(schema, exam, **kw)
    assert _call(schema, sid) == {"outcome": "refused", "reason": reason}
    assert not _mark(schema, sid)


def test_only_one_configured_section_is_enough(schema):
    exam = _exam(schema, reading=False)
    sid = _sitting(schema, exam, r_stamp=False, r_attempt=None)
    assert _call(schema, sid) == {"outcome": "marked"}


def test_two_simultaneous_marks_yield_one_original_decision(schema):
    asyncpg = pytest.importorskip("asyncpg")
    sid = _sitting(schema, _exam(schema))
    a_admin, b_admin = str(uuid4()), str(uuid4())

    async def race():
        a = await asyncpg.connect(DB)
        b = await asyncpg.connect(DB)
        try:
            tx = a.transaction()
            await tx.start()
            first = await a.fetchval(f"SELECT {schema}.{FN}($1::uuid, $2::uuid, 'a')", sid, a_admin)
            second = asyncio.ensure_future(
                b.fetchval(f"SELECT {schema}.{FN}($1::uuid, $2::uuid, 'b')", sid, b_admin))
            await asyncio.sleep(0.5)
            assert not second.done()        # waits on the sitting lock
            await tx.commit()
            return json.loads(first), json.loads(await second)
        finally:
            await a.close(); await b.close()

    first, second = asyncio.run(race())
    assert first == {"outcome": "marked"} and second == {"outcome": "already_marked"}
    assert psql(f"SELECT writing_not_applicable_by FROM {schema}.mock_exam_sittings WHERE id='{sid}'") == a_admin


def test_room_cannot_reopen_while_a_mark_is_deciding(schema):
    asyncpg = pytest.importorskip("asyncpg")
    exam = _exam(schema)
    sid = _sitting(schema, exam)

    async def race():
        a = await asyncpg.connect(DB)
        b = await asyncpg.connect(DB)
        try:
            tx = a.transaction()
            await tx.start()
            out = await a.fetchval(f"SELECT {schema}.{FN}($1::uuid, $2::uuid, 'a')", sid, str(uuid4()))
            reopen = asyncio.ensure_future(
                b.execute(f"UPDATE {schema}.mock_exams SET is_open = true WHERE id = $1::uuid", exam))
            await asyncio.sleep(0.5)
            assert not reopen.done()        # exam row is share-locked until commit
            await tx.commit()
            await reopen
            return json.loads(out)
        finally:
            await a.close(); await b.close()

    assert asyncio.run(race()) == {"outcome": "marked"}
    assert _mark(schema, sid)


def test_writing_submit_committed_first_wins_and_blocks_the_mark(schema):
    asyncpg = pytest.importorskip("asyncpg")
    sid = _sitting(schema, _exam(schema))

    async def race():
        a = await asyncpg.connect(DB)
        b = await asyncpg.connect(DB)
        try:
            tx = a.transaction()
            await tx.start()
            await a.execute(f"UPDATE {schema}.mock_exam_sittings SET writing_submitted_at = now() WHERE id = $1::uuid", sid)
            call = asyncio.ensure_future(
                b.fetchval(f"SELECT {schema}.{FN}($1::uuid, $2::uuid, 'b')", sid, str(uuid4())))
            await asyncio.sleep(0.5)
            assert not call.done()          # waits for the in-flight Writing submit
            await tx.commit()
            return json.loads(await call)
        finally:
            await a.close(); await b.close()

    assert asyncio.run(race()) == {"outcome": "refused", "reason": "has_writing"}
    assert not _mark(schema, sid)


def test_interrupted_call_leaves_no_visible_mark(schema):
    asyncpg = pytest.importorskip("asyncpg")
    sid = _sitting(schema, _exam(schema))

    async def go():
        a = await asyncpg.connect(DB)
        try:
            tx = a.transaction()
            await tx.start()
            await a.fetchval(f"SELECT {schema}.{FN}($1::uuid, $2::uuid, 'a')", sid, str(uuid4()))
            await tx.rollback()
        finally:
            await a.close()

    asyncio.run(go())
    assert not _mark(schema, sid)
    assert _call(schema, sid) == {"outcome": "marked"}


def test_function_is_service_role_only(schema):
    assert psql(f"SELECT has_function_privilege('service_role', '{schema}.{FN}(uuid,uuid,text)', 'EXECUTE')") == "t"
    for role in ("anon", "authenticated"):
        assert psql(f"SELECT has_function_privilege('{role}', '{schema}.{FN}(uuid,uuid,text)', 'EXECUTE')") == "f"


def test_rollback_refuses_once_a_sitting_is_marked_and_works_before(schema):
    exam = _exam(schema)
    sid = _sitting(schema, exam)
    rb = _localise(ROLLBACK, schema)
    assert _call(schema, sid) == {"outcome": "marked"}
    with pytest.raises(RuntimeError, match="rollback_510_refused"):
        psql(rb)
    assert _mark(schema, sid)               # nothing was dropped
    psql(f"UPDATE {schema}.mock_exam_sittings SET writing_not_applicable_at = NULL")
    psql(rb)
    assert psql(f"SELECT count(*) FROM information_schema.columns WHERE table_schema='{schema}' "
                f"AND column_name LIKE 'writing_not_applicable_%'") == "0"
    assert psql(f"SELECT to_regprocedure('{schema}.{FN}(uuid,uuid,text)') IS NULL") == "t"


def test_rollback_waits_for_an_in_flight_mark_and_then_refuses(schema):
    """The rollback must lock the table before it looks for marks, so a mark that
    is still in flight is either finished (and seen) or blocked, never dropped."""
    asyncpg = pytest.importorskip("asyncpg")
    sid = _sitting(schema, _exam(schema))
    rb = _localise(ROLLBACK, schema)

    async def race():
        a = await asyncpg.connect(DB)
        b = await asyncpg.connect(DB)
        try:
            tx = a.transaction()
            await tx.start()
            marked = await a.fetchval(
                f"SELECT {schema}.{FN}($1::uuid, $2::uuid, 'a')", sid, str(uuid4()))
            assert json.loads(marked) == {"outcome": "marked"}
            rolling = asyncio.ensure_future(b.execute(rb))
            await asyncio.sleep(0.5)
            assert not rolling.done()        # waits for the in-flight mark
            await tx.commit()
            with pytest.raises(Exception, match="rollback_510_refused"):
                await rolling
        finally:
            await a.close(); await b.close()

    asyncio.run(race())
    assert _mark(schema, sid)                # the committed mark survived
    assert psql(f"SELECT count(*) FROM information_schema.columns WHERE table_schema='{schema}' "
                f"AND column_name LIKE 'writing_not_applicable_%'") == "3"
    assert psql(f"SELECT to_regprocedure('{schema}.{FN}(uuid,uuid,text)') IS NOT NULL") == "t"


def test_rollback_locks_the_table_before_checking_for_marks():
    lock = ROLLBACK.index("LOCK TABLE public.mock_exam_sittings IN ACCESS EXCLUSIVE MODE")
    assert lock < ROLLBACK.index("rollback_510_refused") < ROLLBACK.index("ALTER TABLE public.mock_exam_sittings")
