"""Migration 537 (Mục 1265, D-1660): lookup indexes on sessions and responses.

Runs the real file through ``scripts/apply_migration_locked.sql``, as
``apply_migrations.sh`` does, in one disposable database per test.

Set TEST_PG_URL to a LOCAL disposable cluster and REQUIRE_PG=1 to forbid skips.
"""

from __future__ import annotations

import os
import shutil
import subprocess
import time
from pathlib import Path
from urllib.parse import urlparse, urlunparse
from uuid import uuid4

import pytest

from test_migration_240_core_attempt_evidence import DB, psql

BACKEND = Path(__file__).resolve().parents[1]
NAME = "537_sessions_responses_lookup_indexes.sql"
MIGRATION = BACKEND / "migrations" / NAME
ROLLBACK = BACKEND / "migrations" / "rollback" / NAME
LOCKED_APPLIER = BACKEND / "scripts" / "apply_migration_locked.sql"

TABLES = """
CREATE TABLE public.sessions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, started_at timestamptz);
CREATE TABLE public.responses (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid, question_id uuid);
CREATE UNIQUE INDEX uq_responses_session_question ON public.responses (session_id, question_id)
    WHERE session_id IS NOT NULL AND question_id IS NOT NULL;
CREATE TABLE public._schema_migrations (
    filename text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now());"""


def _command(url: str, *args: str) -> tuple[list[str], dict[str, str]]:
    environment = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
    environment["PGCONNECT_TIMEOUT"] = "3"
    return ["psql", url, "-X", "-v", "ON_ERROR_STOP=1", "-tAq", *args], environment


def _run(url: str, *args: str) -> subprocess.CompletedProcess:
    command, environment = _command(url, *args)
    return subprocess.run(command, capture_output=True, text=True, timeout=60, env=environment)


def _sql(url: str, sql: str) -> str:
    result = _run(url, "-c", sql)
    if result.returncode:
        raise RuntimeError(result.stderr)
    return result.stdout.strip()


def _apply_args() -> list[str]:
    return ["-v", f"MIGRATION_NAME={NAME}", "-v", f"MIGRATION_PATH={MIGRATION}",
            "-v", "BASELINE=0", "-v", "DRY_RUN=0", "-f", str(LOCKED_APPLIER)]


def _lookup_indexes(url: str) -> dict[str, str]:
    rows = _sql(url, """
        SELECT format('%s=%s:%s:%s', c.relname, i.indexrelid, i.indisvalid, pg_get_indexdef(i.indexrelid))
          FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
         WHERE c.relname IN ('idx_sessions_user_started', 'idx_responses_session')""")
    return dict(row.split("=", 1) for row in rows.splitlines())


def _recorded(url: str) -> bool:
    return _sql(url, f"SELECT count(*) FROM _schema_migrations WHERE filename = '{NAME}'") == "1"


@pytest.fixture
def database():
    try:
        available = shutil.which("psql") and psql("SELECT 1") == "1"
    except Exception:
        available = False
    if not available:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for migration 537 verification")
        pytest.skip("Local PostgreSQL unavailable")
    name = "lookupidx_" + uuid4().hex
    psql(f"CREATE DATABASE {name}")
    url = urlunparse(urlparse(DB)._replace(path="/" + name))
    try:
        _sql(url, TABLES)
        yield url
    finally:
        psql(f"DROP DATABASE {name} WITH (FORCE)")


def test_runner_builds_both_indexes_and_reapplying_changes_nothing(database):
    result = _run(database, *_apply_args())
    assert result.returncode == 0, result.stderr
    assert "__apply_migration_status__=processed" in result.stdout
    assert _recorded(database)
    built = _lookup_indexes(database)
    assert set(built) == {"idx_sessions_user_started", "idx_responses_session"}
    assert built["idx_sessions_user_started"].endswith("USING btree (user_id, started_at DESC)")
    assert built["idx_responses_session"].endswith("USING btree (session_id)")

    again = _run(database, "-f", str(MIGRATION))
    assert again.returncode == 0, again.stderr
    assert _lookup_indexes(database) == built
    skipped = _run(database, *_apply_args())
    assert "__apply_migration_status__=skipped" in skipped.stdout
    assert _sql(database, "SELECT to_regclass('public.uq_responses_session_question')")


def test_invalid_leftover_index_is_refused_until_dropped(database):
    _sql(database, "CREATE INDEX idx_responses_session ON public.responses (session_id)")
    _sql(database, "UPDATE pg_index SET indisvalid = false "
                   "WHERE indexrelid = 'public.idx_responses_session'::regclass")
    result = _run(database, *_apply_args())
    assert result.returncode != 0 and "migration_537_invalid_index" in result.stderr
    assert not _recorded(database)

    _sql(database, "DROP INDEX CONCURRENTLY public.idx_responses_session")
    retry = _run(database, *_apply_args())
    assert retry.returncode == 0, retry.stderr


@pytest.mark.parametrize("wrong", [
    "CREATE INDEX idx_responses_session ON public.responses (question_id)",
    "CREATE INDEX idx_responses_session ON public.responses (session_id) WHERE question_id IS NOT NULL",
    "CREATE INDEX idx_sessions_user_started ON public.sessions (user_id, started_at)",
], ids=["wrong-column", "partial", "ascending"])
def test_same_name_with_another_definition_is_refused(database, wrong):
    _sql(database, wrong)
    result = _run(database, *_apply_args())
    assert result.returncode != 0 and "migration_537_postcondition_failed" in result.stderr
    assert not _recorded(database)


def test_rollback_drops_only_the_two_new_indexes(database):
    assert _run(database, *_apply_args()).returncode == 0
    result = _run(database, "-f", str(ROLLBACK))
    assert result.returncode == 0, result.stderr
    assert _lookup_indexes(database) == {}
    assert _sql(database, "SELECT to_regclass('public.uq_responses_session_question')")


@pytest.mark.parametrize("other_index, save", [
    ("CREATE INDEX idx_sessions_user_started ON public.sessions (user_id, started_at DESC)",
     "INSERT INTO public.responses (session_id) VALUES (gen_random_uuid())"),
    ("CREATE INDEX idx_responses_session ON public.responses (session_id)",
     "INSERT INTO public.sessions (user_id, started_at) VALUES (gen_random_uuid(), now())"),
], ids=["responses", "sessions"])
def test_build_waits_for_an_open_transaction_without_blocking_writers(database, other_index, save):
    """An open writer delays the build; other learners can still save meanwhile."""
    _sql(database, other_index)  # leaves one build, so the wait below is on this table
    command, environment = _command(database, "-c", f"BEGIN; {save}; SELECT pg_sleep(8); COMMIT;")
    holder = subprocess.Popen(command, env=environment, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    build = None
    try:
        time.sleep(1)
        command, environment = _command(database, *_apply_args())
        build = subprocess.Popen(command, env=environment, text=True,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        deadline = time.monotonic() + 5
        while _sql(database, "SELECT count(*) FROM pg_locks WHERE NOT granted") == "0":
            assert build.poll() is None and time.monotonic() < deadline, "build never waited"
            time.sleep(0.1)
        _sql(database, f"SET statement_timeout = '1s'; {save}")
        assert build.poll() is None, "the save above must have happened during the build"
        _, errors = build.communicate(timeout=30)
        assert build.returncode == 0, errors
        assert _recorded(database)
    finally:
        for process in (holder, build):
            if process is not None and process.poll() is None:
                process.kill()
                process.wait()
