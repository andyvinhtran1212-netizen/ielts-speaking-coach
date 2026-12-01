"""Migration 480: writing_ai_score_snapshots + writing_score_pairs (SCOREPAIR-0102 T002).

The static half always runs. The PostgreSQL half applies 480 to minimal copies of
writing_essays / writing_feedback / users / runtime_flags and proves FR-001
(snapshot trigger), FR-003 (append-only, hard-delete cascade, pinned definer
function), FR-007 and FR-010 (flags), FR-009 (a failing trigger never fails the
grading write), FR-011 (reviewer account deleted) and FR-012 (an exception for
one parent never opens another row), plus the migration-first scenario and the
rollback guard.

Set TEST_PG_URL to a LOCAL disposable cluster and REQUIRE_PG=1 to forbid skips.
Synthetic ids only.
"""
from __future__ import annotations

import os
import subprocess
import time
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

import pytest

from test_migration_240_core_attempt_evidence import DB, psql

BACKEND = Path(__file__).resolve().parents[1]
MIGRATIONS = BACKEND / "migrations"
NAME = "480_writing_score_pairs.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
ROLLBACK = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")
BANDS = "overall_band_score, band_main_criterion, band_coherence_cohesion, band_lexical_resource, band_grammatical_range"


def test_static_shape_and_ledgers():
    assert SQL.lstrip().startswith("-- ") and "\nBEGIN;\n" in SQL and SQL.rstrip().endswith("RESET lock_timeout;")
    assert "SET LOCAL lock_timeout = '5s'" in SQL
    # Repo Guard HOLDs on bb4b4ff2 / 7fa78ddc: CREATE TRIGGER holds SHARE ROW EXCLUSIVE on writing_feedback
    # until COMMIT, so the trigger is the last statement of the single explicit transaction and the
    # backfill comes after its COMMIT, in committed batches that lock their rows FOR SHARE.
    assert SQL.count("\nBEGIN;\n") == 1 and SQL.count("\nCOMMIT;") == 1
    first_commit = SQL.index("\nCOMMIT;")
    trigger = SQL.index("CREATE OR REPLACE TRIGGER trg_writing_feedback_ai_snapshot")
    backfill = SQL.index("DO $backfill$")
    assert trigger < first_commit < backfill
    # A pair may only name a snapshot of its own essay (composite FKs on (essay_id, snapshot_id)).
    assert "UNIQUE (essay_id, id)" in SQL and SQL.count("REFERENCES public.writing_ai_score_snapshots (essay_id, id)") == 2
    assert SQL[trigger:first_commit].count(";") == 1                       # nothing slow after the trigger
    assert "ON public.writing_feedback" not in SQL[first_commit:]          # no DDL on the hot table after COMMIT
    tail = SQL[backfill:]
    assert "FOR SHARE OF f;" in tail and "COMMIT;" in tail and "LIMIT v_batch" in tail
    assert "SET statement_timeout = '30min';" in SQL[first_commit:backfill]
    assert "SET lock_timeout = '5s';" in SQL[first_commit:backfill]
    # FR-003: the guard is a definer function with a pinned path and no client EXECUTE.
    guard = SQL.split("fn_writing_score_pairs_append_only()", 1)[1].split("$$;", 2)[0]
    assert "SECURITY DEFINER" in guard and "SET search_path = pg_catalog, public, pg_temp" in guard
    assert "pg_trigger_depth() > 1" in guard
    assert "FROM public.writing_essays WHERE id = OLD.essay_id" in guard
    assert "FROM public.users WHERE id = OLD.reviewer_id" in guard
    assert "set_config" not in SQL and "current_setting" not in SQL.split("-- ── Flags", 1)[0]
    assert "REVOKE ALL ON FUNCTION public.fn_writing_score_pairs_append_only()" in SQL
    assert "REVOKE ALL ON FUNCTION public.fn_writing_feedback_ai_snapshot()" in SQL
    # FR-009: whole snapshot body inside WHEN OTHERS, then RETURN NEW.
    body = SQL.split("fn_writing_feedback_ai_snapshot()", 1)[1].split("$$;", 2)[0]
    assert "EXCEPTION WHEN OTHERS THEN" in body and "[score-snapshot] failed feedback=%" in body
    assert body.rstrip().endswith("RETURN NEW;\nEND;")
    assert "WHEN (NEW.source LIKE 'ai\\_%')" in SQL
    # No client write path: backend only, RLS on, no policy.
    assert "CREATE POLICY" not in SQL and SQL.count("ENABLE ROW LEVEL SECURITY") == 2
    assert "GRANT SELECT, INSERT ON public.writing_score_pairs TO service_role" in SQL
    assert "UPDATE" not in SQL.split("-- ── Privileges", 1)[1].split("-- ── Append-only", 1)[0].replace("-- ", "").replace("UPDATE or", "")
    assert "CHECK (source" not in SQL                      # no CHECK on snapshot source
    assert "'writing_score_pairs_record', false" in SQL and "'writing_ai_snapshot_capture', true" in SQL
    assert "ON CONFLICT (key) DO NOTHING" in SQL
    # Rollback: lock before check, fixed order, flag opt-in.
    assert "aver.allow_score_pairs_rollback" in ROLLBACK and "55000" in ROLLBACK
    assert ROLLBACK.index("LOCK TABLE") < ROLLBACK.index("SELECT EXISTS")
    register = (MIGRATIONS / "register.tsv").read_text(encoding="utf-8")
    assert f"480\t{NAME}\tpresent\t" in register
    policy = (MIGRATIONS / "forward-policy.tsv").read_text(encoding="utf-8")
    assert any(line.startswith(f"{NAME}\tpending_feature\twriting_score_pairs\t") for line in policy.splitlines())


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 480 verification")
        pytest.skip("Local PostgreSQL unavailable")


def _localise(text: str, schema: str) -> str:
    return (text.replace("public.", f"{schema}.").replace("'public'", f"'{schema}'")
            .replace("pg_catalog, public, pg_temp", f"pg_catalog, {schema}, pg_temp"))


def psql_full(sql: str) -> tuple[str, str]:
    """Like psql() but also returns stderr (WARNING lines) on success."""
    parsed = urlparse(DB)
    assert parsed.hostname in {"localhost", "127.0.0.1", "::1"} and not parsed.query
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    env["PGCONNECT_TIMEOUT"] = "3"
    run = subprocess.run(["psql", DB, "-X", "-v", "ON_ERROR_STOP=1", "-tAq", "-c", sql],
                         capture_output=True, text=True, timeout=30, env=env)
    if run.returncode:
        raise RuntimeError(run.stderr)
    return run.stdout.strip(), run.stderr


def apply_file(sql: str, *, settings: str = "") -> None:
    """Apply `sql` like the real runner does (psql -f): the backfill is a DO block that COMMITs,
    which cannot run inside psql -c, where a multi-statement string is one implicit transaction."""
    import tempfile
    assert urlparse(DB).hostname in {"localhost", "127.0.0.1", "::1"}
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    env["PGCONNECT_TIMEOUT"] = "3"
    with tempfile.NamedTemporaryFile("w", suffix=".sql", delete=False) as handle:
        handle.write(settings + sql)
        path = handle.name
    try:
        run = subprocess.run(["psql", DB, "-X", "-v", "ON_ERROR_STOP=1", "-q", "-f", path],
                             capture_output=True, text=True, timeout=120, env=env)
    finally:
        os.unlink(path)
    if run.returncode:
        raise RuntimeError(run.stderr)


BASE_TABLES = """
    CREATE TABLE {s}.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
    CREATE TABLE {s}.writing_essays (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        task_type text NOT NULL DEFAULT 'task2',
        current_version int NOT NULL DEFAULT 1);
    CREATE TABLE {s}.writing_feedback (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        essay_id uuid NOT NULL REFERENCES {s}.writing_essays(id) ON DELETE CASCADE,
        overall_band_score numeric(2,1) NOT NULL,
        band_main_criterion numeric(2,1), band_coherence_cohesion numeric(2,1),
        band_lexical_resource numeric(2,1), band_grammatical_range numeric(2,1),
        prompt_version text NOT NULL, model_used text,
        version int NOT NULL DEFAULT 1, source text, parent_version int,
        UNIQUE (essay_id, version));
    CREATE TABLE {s}.runtime_flags (
        key text PRIMARY KEY, enabled boolean NOT NULL DEFAULT true, note text,
        updated_at timestamptz NOT NULL DEFAULT now(), updated_by uuid);
"""


def _roles():
    psql("""DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='m480_nosel') THEN CREATE ROLE m480_nosel; END IF;
    END $$""")
    psql("ALTER ROLE service_role BYPASSRLS")


def _new_schema(prefix="m480_"):
    _require_pg()
    _roles()
    name = prefix + uuid4().hex
    psql(f"CREATE SCHEMA {name}")
    psql(f"GRANT USAGE ON SCHEMA {name} TO anon, authenticated, service_role, m480_nosel")
    psql(BASE_TABLES.format(s=name))
    # As Supabase default privileges give every client role ALL on new public tables.
    psql(f"""GRANT ALL ON ALL TABLES IN SCHEMA {name} TO anon, authenticated, service_role;
             GRANT DELETE ON {name}.writing_essays TO m480_nosel""")
    return name


@pytest.fixture
def schema():
    name = _new_schema()
    migrated = _localise(SQL, name)
    apply_file(migrated)
    apply_file(migrated)  # idempotent re-apply
    yield name
    psql(f"DROP SCHEMA {name} CASCADE")


def as_role(role, sql):
    return psql(f"BEGIN; SET LOCAL ROLE {role}; {sql}; COMMIT")


def rejects(sql, needle, role=None):
    with pytest.raises(RuntimeError) as err:
        as_role(role, sql) if role else psql(sql)
    assert needle in str(err.value), str(err.value)


def essay(schema, task="task2"):
    eid = str(uuid4())
    psql(f"INSERT INTO {schema}.writing_essays (id, task_type) VALUES ('{eid}', '{task}')")
    return eid


def feedback(schema, eid, *, version=1, source="ai_pro", overall="6.5", pv="writing-v3", cc="6.0", fid=None):
    fid = fid or str(uuid4())
    src = "NULL" if source is None else f"'{source}'"
    psql(f"""INSERT INTO {schema}.writing_feedback (id, essay_id, version, source, overall_band_score,
             band_main_criterion, band_coherence_cohesion, band_lexical_resource, band_grammatical_range,
             prompt_version, model_used) VALUES ('{fid}', '{eid}', {version}, {src}, {overall}, 6.5, {cc}, 7.0, 6.0, '{pv}', 'model-x')""")
    return fid


def snaps(schema, fid):
    return int(psql(f"SELECT count(*) FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{fid}'"))


def pair(schema, eid, key=None, snap=None, reviewer=None):
    key = key or f"essay:{eid}:{uuid4()}"
    snap = snap or "NULL"
    rev = f"'{reviewer}'" if reviewer else "NULL"
    return psql(f"""INSERT INTO {schema}.writing_score_pairs (essay_id, delivered_at, delivery_key,
        ai_first_snapshot_id, ai_before_edit_snapshot_id, teacher_overall, current_version, current_source,
        reviewer_id, reviewer_role, reviewer_can_edit_bands, delivery_path, context, task_type)
        VALUES ('{eid}', now(), '{key}', {snap}, {snap}, 6.5, 1, 'ai_pro', {rev}, 'admin', true,
                'admin_mark_delivered', 'class_assignment', 'task2') RETURNING id""")


def test_snapshot_on_insert_keeps_five_bands_and_strips_suffix(schema):
    eid = essay(schema)
    fid = feedback(schema, eid, pv="writing-v3-instructor-pending")
    row = psql(f"""SELECT source, overall, band_main, band_cc, band_lr, band_gra, prompt_version_base,
                          model_used, task_type, legacy, captured_late, feedback_version
                   FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{fid}'""")
    assert row == "ai_pro|6.5|6.5|6.0|7.0|6.0|writing-v3|model-x|task2|f|f|1"
    for suffix in ("-instructor", "-composed", "-instructor-composed"):
        other = feedback(schema, essay(schema), pv="writing-v3" + suffix)
        assert psql(f"SELECT prompt_version_base FROM {schema}.writing_ai_score_snapshots "
                    f"WHERE writing_feedback_id = '{other}'") == "writing-v3"


def test_only_ai_rows_are_captured_and_new_sources_too(schema):
    eid = essay(schema)
    assert snaps(schema, feedback(schema, eid, version=1, source="composed")) == 0
    assert snaps(schema, feedback(schema, eid, version=2, source="partial")) == 0
    assert snaps(schema, feedback(schema, eid, version=3, source="ai_flash")) == 1
    assert snaps(schema, feedback(schema, eid, version=4, source="ai_gpt")) == 1   # future source, no CHECK
    assert snaps(schema, feedback(schema, essay(schema), source=None)) == 0       # NULL source is not captured live


def test_update_snapshots_only_when_a_band_moves(schema):
    eid = essay(schema)
    fid = feedback(schema, eid)
    psql(f"UPDATE {schema}.writing_feedback SET prompt_version = 'writing-v3-instructor' WHERE id = '{fid}'")
    assert snaps(schema, fid) == 1                                                  # prompt_version only: no event
    psql(f"UPDATE {schema}.writing_feedback SET band_coherence_cohesion = 7.0 WHERE id = '{fid}'")
    assert snaps(schema, fid) == 2
    psql(f"UPDATE {schema}.writing_feedback SET band_coherence_cohesion = 7.0, prompt_version = 'x' WHERE id = '{fid}'")
    assert snaps(schema, fid) == 2                                                  # same value written again
    assert psql(f"SELECT string_agg(band_cc::text, ',' ORDER BY id) FROM {schema}.writing_ai_score_snapshots "
                f"WHERE writing_feedback_id = '{fid}'") == "6.0,7.0"                # the old snapshot is untouched
    psql(f"UPDATE {schema}.writing_feedback SET source = 'composed', overall_band_score = 8.0 WHERE id = '{fid}'")
    assert snaps(schema, fid) == 2                                                  # no longer an AI row


def test_kill_switch_missing_row_and_false(schema):
    eid = essay(schema)
    psql(f"DELETE FROM {schema}.runtime_flags WHERE key = 'writing_ai_snapshot_capture'")
    assert snaps(schema, feedback(schema, eid, version=1)) == 1                     # missing row = on
    psql(f"UPDATE {schema}.runtime_flags SET enabled = false WHERE key IS NOT NULL")
    psql(f"INSERT INTO {schema}.runtime_flags (key, enabled) VALUES ('writing_ai_snapshot_capture', false)")
    assert snaps(schema, feedback(schema, eid, version=2)) == 0                     # off: next write skips
    psql(f"UPDATE {schema}.runtime_flags SET enabled = true WHERE key = 'writing_ai_snapshot_capture'")
    assert snaps(schema, feedback(schema, eid, version=3)) == 1                     # on again, no restart


def test_flag_seeds(schema):
    rows = psql(f"SELECT key || '=' || enabled FROM {schema}.runtime_flags ORDER BY key")
    assert rows.splitlines() == ["writing_ai_snapshot_capture=true", "writing_score_pairs_record=false"]


def test_failing_trigger_never_fails_the_grading_write(schema):
    eid = essay(schema)
    # (1) the snapshot INSERT itself fails
    psql(f"ALTER TABLE {schema}.writing_ai_score_snapshots ADD CONSTRAINT boom CHECK (overall < 0)")
    out, err = psql_full(f"""INSERT INTO {schema}.writing_feedback (essay_id, version, source, overall_band_score,
        prompt_version) VALUES ('{eid}', 1, 'ai_pro', 6.5, 'v') RETURNING version""")
    assert out == "1" and "[score-snapshot] failed feedback=" in err
    assert "6.5" not in err and "model" not in err                                   # id only, no content
    psql(f"ALTER TABLE {schema}.writing_ai_score_snapshots DROP CONSTRAINT boom")
    # (2) the flag read fails (column renamed): also swallowed
    psql(f"ALTER TABLE {schema}.runtime_flags RENAME COLUMN enabled TO enabled_gone")
    out, err = psql_full(f"""INSERT INTO {schema}.writing_feedback (essay_id, version, source, overall_band_score,
        prompt_version) VALUES ('{eid}', 2, 'ai_pro', 6.5, 'v') RETURNING version""")
    psql(f"ALTER TABLE {schema}.runtime_flags RENAME COLUMN enabled_gone TO enabled")
    assert out == "2" and "[score-snapshot] failed feedback=" in err
    assert psql(f"SELECT count(*) FROM {schema}.writing_feedback WHERE essay_id = '{eid}'") == "2"
    assert psql(f"SELECT count(*) FROM {schema}.writing_ai_score_snapshots WHERE essay_id = '{eid}'") == "0"
    # (3) an UPDATE whose snapshot fails still updates
    psql(f"ALTER TABLE {schema}.writing_ai_score_snapshots ADD CONSTRAINT boom CHECK (overall < 0)")
    psql(f"UPDATE {schema}.writing_feedback SET overall_band_score = 7.0 WHERE essay_id = '{eid}' AND version = 1")
    assert psql(f"SELECT overall_band_score FROM {schema}.writing_feedback WHERE essay_id = '{eid}' AND version = 1") == "7.0"


def test_tables_are_append_only_even_for_the_owner_and_service_role(schema):
    eid = essay(schema)
    fid = feedback(schema, eid)
    snap = psql(f"SELECT id FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{fid}'")
    pid = pair(schema, eid, snap=snap)
    for table, ident in (("writing_ai_score_snapshots", snap), ("writing_score_pairs", pid)):
        rejects(f"UPDATE {schema}.{table} SET essay_id = essay_id WHERE id = {ident}", f"{table}_append_only")
        rejects(f"DELETE FROM {schema}.{table} WHERE id = {ident}", f"{table}_append_only")
        rejects(f"TRUNCATE {schema}.{table} CASCADE", f"{table}_append_only")
    # service_role holds only SELECT/INSERT: a write is refused before the trigger.
    rejects(f"UPDATE {schema}.writing_score_pairs SET teacher_overall = 9", "permission denied", role="service_role")
    rejects(f"DELETE FROM {schema}.writing_score_pairs", "permission denied", role="service_role")
    assert int(as_role("service_role", f"SELECT count(*) FROM {schema}.writing_score_pairs").splitlines()[-1]) == 1
    # Even with the privilege (as the grants were before 480's REVOKE) the trigger refuses.
    psql(f"GRANT UPDATE, DELETE, TRUNCATE ON {schema}.writing_score_pairs TO service_role")
    rejects(f"UPDATE {schema}.writing_score_pairs SET teacher_overall = 9", "writing_score_pairs_append_only", role="service_role")
    rejects(f"DELETE FROM {schema}.writing_score_pairs", "writing_score_pairs_append_only", role="service_role")
    rejects(f"TRUNCATE {schema}.writing_score_pairs", "writing_score_pairs_append_only", role="service_role")


def test_clients_have_no_access(schema):
    eid = essay(schema)
    for role in ("anon", "authenticated"):
        for table in ("writing_ai_score_snapshots", "writing_score_pairs", "writing_score_pairs_latest"):
            rejects(f"SELECT count(*) FROM {schema}.{table}", "permission denied", role=role)
        rejects(f"INSERT INTO {schema}.writing_score_pairs (essay_id) VALUES ('{eid}')", "permission denied", role=role)


def test_latest_view_and_unique_delivery_key(schema):
    eid = essay(schema)
    first = pair(schema, eid, key="essay:a:1")
    second = pair(schema, eid, key="essay:a:2")
    rejects(f"""INSERT INTO {schema}.writing_score_pairs (essay_id, delivered_at, delivery_key, current_version,
        reviewer_role, reviewer_can_edit_bands, delivery_path, context, task_type)
        VALUES ('{eid}', now(), 'essay:a:1', 1, 'admin', true, 'reconcile', 'unknown', 'task2')""", "writing_score_pairs_delivery_key_key")
    rejects(f"""INSERT INTO {schema}.writing_score_pairs (essay_id, delivered_at, delivery_key, current_version,
        reviewer_role, reviewer_can_edit_bands, delivery_path, context, task_type)
        VALUES ('{eid}', now(), 'k3', 1, 'teacher', true, 'reconcile', 'unknown', 'task2')""", "reviewer_role_check")
    assert psql(f"SELECT id FROM {schema}.writing_score_pairs_latest WHERE essay_id = '{eid}'") == second
    assert first != second
    assert as_role("service_role", f"SELECT count(*) FROM {schema}.writing_score_pairs_latest").splitlines()[-1] == "1"


def test_a_pair_can_only_name_snapshots_of_its_own_essay(schema):
    mine, other = essay(schema), essay(schema)
    f_mine, f_other = feedback(schema, mine), feedback(schema, other)
    snap_mine = psql(f"SELECT id FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{f_mine}'")
    snap_other = psql(f"SELECT id FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{f_other}'")
    pair(schema, mine, snap=snap_mine)                                    # own snapshot: fine
    pair(schema, mine)                                                    # NULL snapshots: fine
    for column in ("ai_first_snapshot_id", "ai_before_edit_snapshot_id"):
        other_cols = "ai_before_edit_snapshot_id" if column == "ai_first_snapshot_id" else "ai_first_snapshot_id"
        rejects(f"""INSERT INTO {schema}.writing_score_pairs (essay_id, delivered_at, delivery_key, {column}, {other_cols},
            current_version, reviewer_role, reviewer_can_edit_bands, delivery_path, context, task_type)
            VALUES ('{mine}', now(), 'x:{column}', {snap_other}, NULL, 1, 'admin', true, 'reconcile', 'unknown', 'task2')""",
                "violates foreign key constraint")
    # Hard delete of both essays still works (the FK is checked at statement end).
    psql(f"DELETE FROM {schema}.writing_essays")
    assert psql(f"SELECT count(*) FROM {schema}.writing_score_pairs") == "0"


def test_hard_delete_of_essay_removes_both_tables_even_for_a_role_without_select(schema):
    eid, other = essay(schema), essay(schema)
    for e in (eid, other):
        fid = feedback(schema, e)
        snap = psql(f"SELECT id FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{fid}'")
        pair(schema, e, snap=snap)
    # m480_nosel may DELETE essays but has no SELECT on anything: the guard's own checks must still see the parent.
    as_role("m480_nosel", f"DELETE FROM {schema}.writing_essays")
    assert psql(f"SELECT count(*) FROM {schema}.writing_score_pairs") == "0"
    assert psql(f"SELECT count(*) FROM {schema}.writing_ai_score_snapshots") == "0"
    # The feedback row cascaded too; a deletion of just the feedback keeps the snapshot (no FK).
    e3 = essay(schema)
    f3 = feedback(schema, e3)
    psql(f"DELETE FROM {schema}.writing_feedback WHERE id = '{f3}'")
    assert snaps(schema, f3) == 1


def test_deleting_the_reviewer_keeps_pair_and_scores(schema):
    eid = essay(schema)
    reviewer = str(uuid4())
    psql(f"INSERT INTO {schema}.users (id) VALUES ('{reviewer}')")
    pid = pair(schema, eid, reviewer=reviewer)
    psql(f"DELETE FROM {schema}.users WHERE id = '{reviewer}'")
    row = psql(f"""SELECT reviewer_id IS NULL, reviewer_role, reviewer_can_edit_bands, teacher_overall, current_version
                   FROM {schema}.writing_score_pairs WHERE id = {pid}""")
    assert row == "t|admin|t|6.5|1"
    # Direct updates stay refused, including one that only nulls reviewer_id.
    other = str(uuid4())
    psql(f"INSERT INTO {schema}.users (id) VALUES ('{other}')")
    pid2 = pair(schema, essay(schema), reviewer=other)
    rejects(f"UPDATE {schema}.writing_score_pairs SET reviewer_id = NULL WHERE id = {pid2}", "writing_score_pairs_append_only")
    psql(f"DELETE FROM {schema}.users WHERE id = '{other}'")
    assert psql(f"SELECT reviewer_id IS NULL FROM {schema}.writing_score_pairs WHERE id = {pid2}") == "t"
    rejects(f"UPDATE {schema}.writing_score_pairs SET teacher_overall = 1 WHERE id = {pid2}", "writing_score_pairs_append_only")


PROBE = """
    CREATE TABLE {s}.probe (id int);
    CREATE FUNCTION {s}.probe_run() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN EXECUTE current_setting('test.stmt'); RETURN NEW; END $$;
    CREATE TRIGGER probe_t AFTER INSERT ON {s}.probe FOR EACH ROW EXECUTE FUNCTION {s}.probe_run();
"""


def test_exceptions_do_not_open_other_rows_in_the_same_transaction(schema):
    psql(PROBE.format(s=schema))
    gone_essay, kept_essay, third = essay(schema), essay(schema), essay(schema)
    gone_user, kept_user = str(uuid4()), str(uuid4())
    psql(f"INSERT INTO {schema}.users (id) VALUES ('{gone_user}'), ('{kept_user}')")
    pair(schema, gone_essay, reviewer=gone_user)
    kept_pair = pair(schema, kept_essay, reviewer=kept_user)
    pair(schema, third, reviewer=kept_user)
    fid = feedback(schema, kept_essay)
    snap = psql(f"SELECT id FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{fid}'")
    legit = (f"DELETE FROM {schema}.writing_essays WHERE id = '{gone_essay}'; "
             f"DELETE FROM {schema}.users WHERE id = '{gone_user}'; ")
    attacks = {
        "delete other pair": f"DELETE FROM {schema}.writing_score_pairs WHERE essay_id = '{kept_essay}'",
        "delete other snapshot": f"DELETE FROM {schema}.writing_ai_score_snapshots WHERE id = {snap}",
        "null a living reviewer": f"UPDATE {schema}.writing_score_pairs SET reviewer_id = NULL WHERE id = {kept_pair}",
        "truncate": f"TRUNCATE {schema}.writing_score_pairs",
    }
    for label, stmt in attacks.items():
        # The attack runs inside a trigger (depth > 1), after both legitimate cascades in the same transaction.
        sql = (f"BEGIN; {legit} SELECT set_config('test.stmt', $q${stmt}$q$, true); "
               f"INSERT INTO {schema}.probe VALUES (1); COMMIT")
        with pytest.raises(RuntimeError) as err:
            psql(sql)
        assert "_append_only" in str(err.value), (label, str(err.value))
    # Each attempt rolled back whole, so both rows we protect are still there.
    assert psql(f"SELECT count(*) FROM {schema}.writing_score_pairs WHERE essay_id IN ('{gone_essay}', '{kept_essay}')") == "2"


def test_update_exception_is_limited_to_the_reviewer_column(schema):
    """Inside the window where the reviewer is already gone but the pair still names them
    (an AFTER DELETE trigger that fires before the SET NULL action), only a pure
    reviewer_id -> NULL passes; changing anything else is refused."""
    psql(PROBE.format(s=schema))
    psql(f"""DROP TRIGGER probe_t ON {schema}.probe;
             CREATE TRIGGER "AA_probe" AFTER DELETE ON {schema}.users
                 FOR EACH ROW EXECUTE FUNCTION {schema}.probe_run()""")
    eid = essay(schema)
    for stmt in (f"UPDATE {schema}.writing_score_pairs SET reviewer_id = NULL, teacher_overall = 1",
                 f"UPDATE {schema}.writing_score_pairs SET reviewer_id = NULL, reviewer_role = 'unknown'",
                 f"UPDATE {schema}.writing_score_pairs SET reviewer_id = NULL, reviewer_can_edit_bands = false",
                 f"UPDATE {schema}.writing_score_pairs SET reviewer_id = NULL, essay_id = '{essay(schema)}'"):
        reviewer = str(uuid4())
        psql(f"INSERT INTO {schema}.users (id) VALUES ('{reviewer}')")
        pair(schema, eid, reviewer=reviewer)
        sql = (f"BEGIN; SELECT set_config('test.stmt', $q${stmt}$q$, true); "
               f"DELETE FROM {schema}.users WHERE id = '{reviewer}'; COMMIT")
        with pytest.raises(RuntimeError) as err:
            psql(sql)
        assert "writing_score_pairs_append_only" in str(err.value), (stmt, str(err.value))
    # The same window with the pure reviewer_id -> NULL succeeds (control: the harness reaches the guard).
    reviewer = str(uuid4())
    psql(f"INSERT INTO {schema}.users (id) VALUES ('{reviewer}')")
    pid = pair(schema, eid, reviewer=reviewer)
    psql(f"""BEGIN; SELECT set_config('test.stmt', $q$UPDATE {schema}.writing_score_pairs SET reviewer_id = NULL
             WHERE id = {pid}$q$, true); DELETE FROM {schema}.users WHERE id = '{reviewer}'; COMMIT""")
    assert psql(f"SELECT reviewer_id IS NULL FROM {schema}.writing_score_pairs WHERE id = {pid}") == "t"


def test_fake_table_in_session_search_path_is_ignored(schema):
    psql(PROBE.format(s=schema))
    eid = essay(schema)
    pair(schema, eid)
    fake = "m480_fake_" + uuid4().hex
    psql(f"CREATE SCHEMA {fake}; CREATE TABLE {fake}.writing_essays (id uuid); CREATE TABLE {fake}.users (id uuid)")
    try:
        for stmt in (f"DELETE FROM {schema}.writing_score_pairs",
                     f"UPDATE {schema}.writing_score_pairs SET reviewer_id = NULL"):
            # The essay still exists, but the session path offers an empty look-alike first.
            sql = (f"BEGIN; SET LOCAL search_path = {fake}, {schema}; "
                   f"SELECT set_config('test.stmt', $q${stmt}$q$, true); INSERT INTO {schema}.probe VALUES (1); COMMIT")
            with pytest.raises(RuntimeError) as err:
                psql(sql)
            assert "writing_score_pairs_append_only" in str(err.value)
    finally:
        psql(f"DROP SCHEMA {fake} CASCADE")
    cfg = psql(f"""SELECT string_agg(p.proname || ':' || p.prosecdef || ':' || coalesce(p.proconfig::text, ''), ';' ORDER BY p.proname)
                   FROM pg_proc p WHERE p.pronamespace = '{schema}'::regnamespace
                    AND p.proname IN ('fn_writing_score_pairs_append_only', 'fn_writing_feedback_ai_snapshot')""")
    assert cfg == (f"fn_writing_feedback_ai_snapshot:true:{{\"search_path=pg_catalog, {schema}, pg_temp\"}};"
                   f"fn_writing_score_pairs_append_only:true:{{\"search_path=pg_catalog, {schema}, pg_temp\"}}")
    for fn in ("fn_writing_score_pairs_append_only", "fn_writing_feedback_ai_snapshot"):
        assert psql(f"SELECT has_function_privilege('anon', '{schema}.{fn}()', 'EXECUTE') OR "
                    f"has_function_privilege('authenticated', '{schema}.{fn}()', 'EXECUTE') OR "
                    f"has_function_privilege('service_role', '{schema}.{fn}()', 'EXECUTE')") == "f"


BACKFILL_PART = SQL[SQL.index("-- ── Backfill: one snapshot"):]


def _newest(schema, fid):
    return psql(f"SELECT overall FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{fid}' "
                f"ORDER BY id DESC LIMIT 1")


def test_backfill_waits_for_a_concurrent_regrade_and_keeps_the_newest_band_newest(schema):
    """Repo Guard HOLD 7fa78ddc: a re-grade that is mid-flight while the backfill batch runs must not
    leave the OLD band as the snapshot with the highest id."""
    eid = essay(schema)
    psql(f"UPDATE {schema}.runtime_flags SET enabled = false WHERE key = 'writing_ai_snapshot_capture'")
    fid = feedback(schema, eid, overall="5.5")                       # pre-existing AI row, no snapshot
    psql(f"UPDATE {schema}.runtime_flags SET enabled = true WHERE key = 'writing_ai_snapshot_capture'")
    assert snaps(schema, fid) == 0
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    writer = subprocess.Popen(
        ["psql", DB, "-X", "-v", "ON_ERROR_STOP=1", "-tAq", "-c",
         f"BEGIN; UPDATE {schema}.writing_feedback SET overall_band_score = 7.5 WHERE id = '{fid}'; "
         f"SELECT pg_sleep(2); COMMIT"], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, env=env)
    time.sleep(0.8)                                                  # the writer holds the row, snapshot S2 uncommitted
    started = time.time()
    apply_file(_localise(BACKFILL_PART, schema))
    waited = time.time() - started
    assert writer.wait(timeout=30) == 0, writer.stderr.read()
    assert waited > 0.8, "the batch did not wait for the in-flight re-grade"
    assert _newest(schema, fid) == "7.5"                             # newest id carries the newest band
    assert int(psql(f"SELECT count(*) FROM {schema}.writing_ai_score_snapshots WHERE writing_feedback_id = '{fid}' "
                    f"AND overall = 5.5")) == 0                      # the stale band was never written


def test_backfill_snapshots_the_band_committed_after_its_statement_started(schema):
    eid = essay(schema)
    psql(f"UPDATE {schema}.runtime_flags SET enabled = false WHERE key = 'writing_ai_snapshot_capture'")
    fid = feedback(schema, eid, overall="5.5")
    psql(f"UPDATE {schema}.runtime_flags SET enabled = true WHERE key = 'writing_ai_snapshot_capture'")
    apply_file(_localise(BACKFILL_PART, schema))
    psql(f"UPDATE {schema}.writing_feedback SET overall_band_score = 6.0 WHERE id = '{fid}'")
    assert _newest(schema, fid) == "6.0" and snaps(schema, fid) == 2     # trigger after backfill: ids in band order
    apply_file(_localise(BACKFILL_PART, schema))                          # re-run adds nothing
    assert snaps(schema, fid) == 2


def test_interrupted_backfill_converges_on_rerun_without_duplicates(schema):
    psql(f"UPDATE {schema}.runtime_flags SET enabled = false WHERE key = 'writing_ai_snapshot_capture'")
    # Fixed, ordered ids: the backfill batches by ORDER BY id, so with batch size 3 rows 1-3 and 4-6
    # commit and the poison row (8th) sits in the third batch whatever order the rows were inserted.
    ids = [f"00000000-0000-4000-8000-{n:012d}" for n in range(1, 16)]
    poison = ids[7]
    for n, fid in enumerate(ids):
        feedback(schema, essay(schema), overall="9.0" if fid == poison else "6.0", fid=fid)
    psql(f"UPDATE {schema}.runtime_flags SET enabled = true WHERE key = 'writing_ai_snapshot_capture'")
    psql(f"ALTER TABLE {schema}.writing_ai_score_snapshots ADD CONSTRAINT poison CHECK (overall < 9)")
    small = "SET aver.score_snapshot_backfill_batch = 3;\n"
    with pytest.raises(RuntimeError):
        apply_file(_localise(BACKFILL_PART, schema), settings=small)        # fails in the batch holding the poison row
    done = int(psql(f"SELECT count(*) FROM {schema}.writing_ai_score_snapshots"))
    assert done == 6                                                      # batches 1 and 2 stayed committed, 3 rolled back
    psql(f"ALTER TABLE {schema}.writing_ai_score_snapshots DROP CONSTRAINT poison")
    apply_file(_localise(BACKFILL_PART, schema), settings=small)            # resume
    apply_file(_localise(BACKFILL_PART, schema), settings=small)            # and again: nothing more
    per_row = psql(f"SELECT max(c), min(c), count(*) FROM (SELECT count(*) c FROM {schema}.writing_ai_score_snapshots "
                   f"GROUP BY writing_feedback_id) t")
    assert per_row == "1|1|15"
    assert poison in psql(f"SELECT string_agg(writing_feedback_id::text, ',') FROM {schema}.writing_ai_score_snapshots")


def test_backfill_marks_legacy_and_does_not_duplicate_on_rerun():
    name = _new_schema("m480b_")
    try:
        eid = essay(name)
        ai, legacy, composed = (feedback(name, eid, version=v, source=s) for v, s in
                                ((1, "ai_pro"), (2, None), (3, "composed")))
        migrated = _localise(SQL, name)
        apply_file(migrated)
        apply_file(migrated)
        rows = psql(f"""SELECT writing_feedback_id::text || '|' || source || '|' || legacy
                        FROM {name}.writing_ai_score_snapshots ORDER BY feedback_version""").splitlines()
        assert rows == [f"{ai}|ai_pro|false", f"{legacy}|legacy|true"]           # composed is not backfilled
    finally:
        psql(f"DROP SCHEMA {name} CASCADE")


def _rollback(name, flag=False):
    pre = "SET aver.allow_score_pairs_rollback = 'on'; " if flag else ""
    return psql(pre + _localise(ROLLBACK, name))


def test_migration_first_then_rollback_guard(schema):
    """480 applied, no backend code, pair flag off: snapshots exist, pairs do not, rollback needs the opt-in."""
    eid = essay(schema)
    fid = feedback(schema, eid)
    assert snaps(schema, fid) == 1 and psql(f"SELECT count(*) FROM {schema}.writing_score_pairs") == "0"
    with pytest.raises(RuntimeError) as err:
        _rollback(schema)
    assert "writing_ai_score_snapshots has rows" in str(err.value)
    assert psql(f"SELECT to_regclass('{schema}.writing_ai_score_snapshots') IS NOT NULL") == "t"
    assert psql(f"SELECT count(*) FROM pg_trigger WHERE tgname = 'trg_writing_feedback_ai_snapshot'"
                f" AND tgrelid = '{schema}.writing_feedback'::regclass") == "1"
    _rollback(schema, flag=True)
    assert psql(f"SELECT to_regclass('{schema}.writing_ai_score_snapshots') IS NULL "
                f"AND to_regclass('{schema}.writing_score_pairs') IS NULL "
                f"AND to_regclass('{schema}.writing_score_pairs_latest') IS NULL") == "t"
    assert psql(f"SELECT count(*) FROM {schema}.runtime_flags") == "0"
    assert psql(f"SELECT count(*) FROM {schema}.writing_feedback") == "1"        # the grading data is untouched
    _rollback(schema)                                                          # re-run on the dropped state
    feedback(schema, essay(schema))                                            # grading still works without the trigger
    apply_file(_localise(SQL, schema))                                         # and 480 re-applies cleanly


def test_rollback_refuses_when_only_pairs_have_rows(schema):
    eid = essay(schema)
    pair(schema, eid)
    with pytest.raises(RuntimeError) as err:
        _rollback(schema)
    assert "writing_score_pairs has rows" in str(err.value)
    psql(f"ALTER TABLE {schema}.writing_score_pairs DISABLE TRIGGER trg_writing_score_pairs_append_only")
    psql(f"DELETE FROM {schema}.writing_score_pairs")
    psql(f"ALTER TABLE {schema}.writing_score_pairs ENABLE TRIGGER trg_writing_score_pairs_append_only")
    _rollback(schema)                                                          # both tables empty: allowed without the flag
    assert psql(f"SELECT to_regclass('{schema}.writing_score_pairs') IS NULL") == "t"
