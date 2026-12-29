"""Lược đồ đầy đủ cho mục 924: Postgres tạm trên máy, dựng từ mọi tệp migration.

Dựng một cơ sở dữ liệu khuôn (khoảng 30 giây), rồi mỗi ô nhận một bản sao riêng.
Chỉ nhận ``TEST_PG_URL`` trỏ tới máy này; cần có ``psql``.
"""
from __future__ import annotations

import asyncio
import json
import os
import shutil
import subprocess
import threading
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlparse, urlunparse
from uuid import uuid4

import asyncpg
import pytest

from tests._pg_supabase import JsonText, PgSupabase

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
TEST_PG_URL = os.environ.get("TEST_PG_URL", "")
# Thêm tệp vào đây phải ghi lý do.
KNOWN_FAILURES = {
    "357_public_schema_create_revoke.sql",      # từ chối hàm round() bù cho lược đồ gốc
}
BOOTSTRAP = """
CREATE SCHEMA extensions;
CREATE EXTENSION pgcrypto SCHEMA extensions; CREATE EXTENSION "uuid-ossp" SCHEMA extensions;
CREATE EXTENSION pg_trgm SCHEMA extensions; CREATE EXTENSION unaccent SCHEMA extensions;
GRANT USAGE ON SCHEMA public, extensions TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO service_role;
CREATE SCHEMA auth; CREATE SCHEMA storage;
CREATE TABLE auth.users(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, raw_user_meta_data jsonb,
  raw_app_meta_data jsonb, created_at timestamptz DEFAULT now(), last_sign_in_at timestamptz);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
  $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT current_setting('request.jwt.claim.role', true) $$;
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT '{}'::jsonb $$;
CREATE TABLE storage.buckets(id text PRIMARY KEY, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text, name text, owner uuid);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION storage.foldername(text) RETURNS text[] LANGUAGE sql AS $$ SELECT string_to_array($1, '/') $$;
INSERT INTO storage.buckets(id, name, public) SELECT b, b, false FROM unnest(ARRAY['audio-responses','writing-images','listening-audio','reading-images','listening-images','vocab-audio']) b;
CREATE TABLE public.users(id uuid PRIMARY KEY, email text, display_name text, role text DEFAULT 'user',
  access_code_used text, permissions jsonb, is_active boolean DEFAULT true, created_at timestamptz DEFAULT now());
CREATE TABLE public.sessions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid, mode text, part int, topic text,
  status text, started_at timestamptz DEFAULT now(), completed_at timestamptz, created_at timestamptz DEFAULT now(),
  overall_band numeric, band_fc numeric, band_lr numeric, band_gra numeric, band_p numeric, tokens_used int);
CREATE TABLE public.questions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid, question_text text, question_type text,
  order_num int, part int, created_at timestamptz DEFAULT now());
CREATE TABLE public.responses(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), session_id uuid, question_id uuid, user_id uuid,
  transcript text, feedback text, audio_url text, overall_band numeric,
  band_fc numeric, band_lr numeric, band_gra numeric, band_p numeric, recorded_at timestamptz DEFAULT now(),
  created_at timestamptz DEFAULT now());
CREATE TABLE public.access_codes(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text UNIQUE, is_used boolean DEFAULT false,
  used_by uuid, used_at timestamptz, created_at timestamptz DEFAULT now(), expires_at timestamptz,
  is_revoked boolean DEFAULT false, max_uses int DEFAULT 1, permissions text[] DEFAULT '{}');
CREATE TABLE public.topics(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), title text, category text, part int,
  is_active boolean DEFAULT true, created_at timestamptz DEFAULT now());
CREATE TABLE public.question_cache(id uuid PRIMARY KEY DEFAULT gen_random_uuid());
CREATE TABLE public._schema_migrations(filename text PRIMARY KEY, applied_at timestamptz DEFAULT now());
CREATE FUNCTION public.round(double precision, integer) RETURNS numeric LANGUAGE sql IMMUTABLE AS
  $$ SELECT pg_catalog.round($1::numeric, $2) $$;
"""
ROLES = """DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role BYPASSRLS; END IF;
END $$;"""
_template: str | None = None


def pg_ready() -> bool:
    url = urlparse(TEST_PG_URL)
    return (url.scheme in {"postgres", "postgresql"} and url.hostname in {"localhost", "127.0.0.1", "::1"}
            and not url.query and shutil.which("psql") is not None)


def _url(database: str) -> str:
    return urlunparse(urlparse(TEST_PG_URL)._replace(path=f"/{database}"))


def _psql(database: str, *args: str, sql: str | None = None) -> subprocess.CompletedProcess:
    return subprocess.run(["psql", _url(database), "-X", "-q", "-v", "ON_ERROR_STOP=1", *args],
                          input=sql, text=True, capture_output=True, check=False)


def _must(result: subprocess.CompletedProcess) -> None:
    if result.returncode:
        raise RuntimeError(result.stderr[-800:])


def _build_template() -> str:
    name = f"chg924_tpl_{uuid4().hex[:10]}"
    _must(_psql("postgres", sql=ROLES))
    _must(_psql("postgres", "-c", f"CREATE DATABASE {name}"))
    _must(_psql("postgres", "-c", f"ALTER DATABASE {name} SET search_path = public, extensions"))
    _must(_psql(name, sql=BOOTSTRAP))
    failed = {}
    for path in sorted(MIGRATIONS.glob("*.sql")):
        args = [] if "INDEX CONCURRENTLY" in path.read_text().upper() else ["-1"]
        if path.name.startswith("308_"):
            args += ["-c", f"SET mock_paper.deployed_backend_sha = '{'a' * 40}'"]
        result = _psql(name, *args, "-f", str(path))
        if result.returncode:
            failed[path.name] = result.stderr[-300:]
        else:
            _must(_psql(name, "-c", f"INSERT INTO public._schema_migrations(filename) VALUES ('{path.name}') ON CONFLICT DO NOTHING"))
    unexpected = {k: v for k, v in failed.items() if k not in KNOWN_FAILURES}
    if unexpected:
        _psql("postgres", "-c", f"DROP DATABASE IF EXISTS {name}")
        raise RuntimeError(f"Migration không áp được: {unexpected}")
    return name


class FakeStorage:
    """Ghi lại tệp bị xoá; không có kho tệp thật."""

    def __init__(self):
        self.removed: list[str] = []

    def from_(self, _bucket):
        return self

    def remove(self, paths):
        self.removed.extend(paths)

    def upload(self, path, file, file_options=None):
        return {"path": path}

    def create_signed_url(self, path, _ttl):
        return {"signedURL": f"https://example.test/{path}"}

    def create_signed_urls(self, paths, _ttl):
        return [{"path": p, "signedURL": f"https://example.test/{p}", "error": None} for p in paths]


@contextmanager
def full_db():
    """``(db, fetchval, execute)`` trên một bản sao riêng của khuôn."""
    if not pg_ready():
        pytest.skip("Local PostgreSQL unavailable (set TEST_PG_URL)")
    global _template
    if _template is None:
        _template = _build_template()
    name = f"chg924_{uuid4().hex[:12]}"
    _must(_psql("postgres", "-c", f"CREATE DATABASE {name} TEMPLATE {_template}"))
    # Kết nối sống trên vòng lặp riêng: PgSupabase chờ vòng lặp này, nên route
    # không được chạy trên chính nó.
    loop = asyncio.new_event_loop()
    thread = threading.Thread(target=loop.run_forever, daemon=True)
    thread.start()

    def run(coro):
        return asyncio.run_coroutine_threadsafe(coro, loop).result(timeout=30)

    con = run(asyncpg.connect(_url(name)))
    # PostgREST nhận chữ và để Postgres ép kiểu; asyncpg đòi đúng kiểu Python.
    for pg_type in ("date", "timestamptz", "uuid", "numeric"):
        run(con.set_type_codec(pg_type, schema="pg_catalog", encoder=str, decoder=str, format="text"))
    run(con.set_type_codec("jsonb", schema="pg_catalog", format="text", decoder=str,
                           encoder=lambda v: v if isinstance(v, JsonText) else json.dumps(v)))
    try:
        db = PgSupabase(con, loop)
        db.storage = FakeStorage()
        yield db, lambda q, *a: run(con.fetchval(q, *a)), lambda q, *a: run(con.execute(q, *a))
    finally:
        run(con.close())
        loop.call_soon_threadsafe(loop.stop)
        thread.join(timeout=10)
        loop.close()
        _psql("postgres", "-c", f"DROP DATABASE IF EXISTS {name}")


def drop_template() -> None:
    global _template
    if _template is not None:
        _psql("postgres", "-c", f"DROP DATABASE IF EXISTS {_template}")
        _template = None
