"""Migration 545: the private-content bucket and its restrictive guard.

Runs the committed SQL on a LOCAL disposable PostgreSQL database (TEST_PG_URL;
with REQUIRE_PG=1 a missing cluster fails instead of skipping).
"""

from __future__ import annotations

import os
import shutil
import subprocess
from pathlib import Path
from urllib.parse import urlparse
from uuid import uuid4

import pytest

from scripts.publish_private_content import BUCKET_OPTIONS
from services.private_content import BUCKET

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
NAME = "545_private_content_bucket.sql"
SQL = (MIGRATIONS / NAME).read_text(encoding="utf-8")
DOWN = (MIGRATIONS / "rollback" / NAME).read_text(encoding="utf-8")
CLIENT_ROLES = ("anon", "authenticated")


@pytest.fixture
def pg():
    raw = os.environ.get("TEST_PG_URL", "")
    parsed = urlparse(raw)
    if not raw or not shutil.which("psql"):
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("migration 545 requires a local PostgreSQL cluster")
        pytest.skip("TEST_PG_URL not configured")
    assert parsed.scheme in {"postgres", "postgresql"}
    assert parsed.hostname in {"127.0.0.1", "localhost", "::1"} and not parsed.query
    db = "privatecontent_" + uuid4().hex
    env = {k: v for k, v in os.environ.items() if not k.startswith("PG")}
    env["PGCONNECT_TIMEOUT"] = "5"

    def run(database, sql, check=True):
        url = parsed._replace(path="/" + database).geturl()
        result = subprocess.run(["psql", url, "-X", "-tAq", "-v", "ON_ERROR_STOP=1", "-f", "-"],
                                input=sql, capture_output=True, text=True, env=env, timeout=30)
        if check:
            assert result.returncode == 0, result.stderr
        return result

    run("postgres", f"CREATE DATABASE {db};")
    try:
        # The permissive policy below is the worst case the guard must survive.
        run(db, """
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
          END $$;
          CREATE SCHEMA storage;
          CREATE TABLE storage.buckets (id text PRIMARY KEY, name text, public boolean,
              file_size_limit bigint, allowed_mime_types text[]);
          CREATE TABLE storage.objects (id bigserial PRIMARY KEY, bucket_id text, name text);
          ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
          GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role;
          GRANT ALL ON storage.objects TO anon, authenticated, service_role;
          GRANT USAGE ON SEQUENCE storage.objects_id_seq TO anon, authenticated, service_role;
          CREATE POLICY wide_open ON storage.objects FOR ALL TO PUBLIC USING (true) WITH CHECK (true);
          INSERT INTO storage.buckets VALUES ('other', 'other', false, 1, NULL);
          INSERT INTO storage.objects (bucket_id, name) VALUES ('other', 'keep');
        """)
        yield lambda sql, check=True: run(db, sql, check)
    finally:
        run("postgres", f"DROP DATABASE IF EXISTS {db} WITH (FORCE);")


def _one(pg, sql):
    return pg(sql).stdout.strip()


def _fails(pg, sql):
    result = pg(sql, check=False)
    assert result.returncode != 0, sql
    return result.stderr


def test_runs_twice_and_matches_the_upload_script(pg):
    pg(SQL)
    pg(SQL)
    types = ",".join(BUCKET_OPTIONS["allowed_mime_types"])
    assert BUCKET_OPTIONS["public"] is False
    assert _one(pg, "SELECT public, file_size_limit, array_to_string(allowed_mime_types, ',') "
                    f"FROM storage.buckets WHERE id = '{BUCKET}'") == f"f|{BUCKET_OPTIONS['file_size_limit']}|{types}"
    assert _one(pg, "SELECT count(*) FROM storage.buckets") == "2"


def test_a_bucket_that_was_made_public_is_closed_again(pg):
    pg(f"INSERT INTO storage.buckets VALUES ('{BUCKET}', '{BUCKET}', true, NULL, NULL)")
    pg(SQL)
    assert _one(pg, f"SELECT public FROM storage.buckets WHERE id = '{BUCKET}'") == "f"


@pytest.mark.parametrize("role", CLIENT_ROLES)
def test_clients_are_shut_out_even_with_a_wide_open_policy(pg, role):
    pg(SQL)
    pg(f"INSERT INTO storage.objects (bucket_id, name) VALUES ('{BUCKET}', 'x')")
    as_role = f"SET ROLE {role}; "
    assert _one(pg, as_role + "SELECT string_agg(bucket_id, ',') FROM storage.objects") == "other"
    assert "row-level security" in _fails(
        pg, as_role + f"INSERT INTO storage.objects (bucket_id, name) VALUES ('{BUCKET}', 'y')")
    assert "row-level security" in _fails(
        pg, as_role + f"UPDATE storage.objects SET bucket_id = '{BUCKET}' WHERE bucket_id = 'other'")
    pg(as_role + f"UPDATE storage.objects SET name = 'z' WHERE bucket_id = '{BUCKET}'")
    pg(as_role + f"DELETE FROM storage.objects WHERE bucket_id = '{BUCKET}'")
    assert _one(pg, f"SELECT name FROM storage.objects WHERE bucket_id = '{BUCKET}'") == "x"
    # Other buckets keep the access they had.
    pg(as_role + "INSERT INTO storage.objects (bucket_id, name) VALUES ('other', 'new')")


def test_backend_role_reads_and_writes(pg):
    pg(SQL)
    assert _one(pg, "SET ROLE service_role; "
                    f"INSERT INTO storage.objects (bucket_id, name) VALUES ('{BUCKET}', 'x'); "
                    f"SELECT name FROM storage.objects WHERE bucket_id = '{BUCKET}'") == "x"


@pytest.mark.parametrize("broken, message", [
    (f"CREATE POLICY opens_it ON storage.objects FOR SELECT TO anon USING (bucket_id = '{BUCKET}')",
     "a permissive storage.objects policy names private-content"),
    ("ALTER TABLE storage.objects DISABLE ROW LEVEL SECURITY", "row level security is off"),
])
def test_refuses_and_leaves_nothing_behind(pg, broken, message):
    pg(broken)
    assert message in _fails(pg, SQL)
    assert _one(pg, f"SELECT count(*) FROM storage.buckets WHERE id = '{BUCKET}'") == "0"
    assert _one(pg, "SELECT count(*) FROM pg_policies WHERE policyname = 'private_content_backend_only'") == "0"


def test_rollback_only_while_empty(pg):
    pg(SQL)
    pg(f"INSERT INTO storage.objects (bucket_id, name) VALUES ('{BUCKET}', 'x')")
    assert "still has objects" in _fails(pg, DOWN)
    assert _one(pg, "SELECT count(*) FROM pg_policies WHERE policyname = 'private_content_backend_only'") == "1"
    pg(f"DELETE FROM storage.objects WHERE bucket_id = '{BUCKET}'")
    pg(DOWN)
    pg(DOWN)
    assert _one(pg, f"SELECT count(*) FROM storage.buckets WHERE id = '{BUCKET}'") == "0"
    assert _one(pg, "SELECT count(*) FROM pg_policies WHERE policyname = 'private_content_backend_only'") == "0"
    assert _one(pg, "SELECT count(*) FROM storage.objects") == "1"


def test_rollback_keeps_the_bucket_row_when_storage_blocks_the_delete(pg):
    pg(SQL)
    pg("""
      CREATE FUNCTION storage.protect_delete() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
        RAISE EXCEPTION USING ERRCODE = '42501',
          MESSAGE = 'Direct deletion from storage tables is not allowed. Use the Storage API instead.';
      END $$;
      CREATE TRIGGER protect BEFORE DELETE ON storage.buckets
        FOR EACH STATEMENT EXECUTE FUNCTION storage.protect_delete();
    """)
    result = pg(DOWN)
    assert "delete the empty bucket private-content" in result.stderr
    assert _one(pg, f"SELECT public FROM storage.buckets WHERE id = '{BUCKET}'") == "f"
    assert _one(pg, "SELECT count(*) FROM pg_policies WHERE policyname = 'private_content_backend_only'") == "0"


def test_rollback_stops_when_rls_would_hide_the_files(pg):
    pg(SQL)
    pg(f"INSERT INTO storage.objects (bucket_id, name) VALUES ('{BUCKET}', 'x'); "
       "GRANT ALL ON storage.buckets TO authenticated;")
    assert "affected by row-level security" in _fails(pg, "SET ROLE authenticated;\n" + DOWN)
    assert _one(pg, f"SELECT count(*) FROM storage.buckets WHERE id = '{BUCKET}'") == "1"
