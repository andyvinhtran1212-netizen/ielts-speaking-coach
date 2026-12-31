"""Mục 1450 (COURSELESSON-0064 FR-047 / D-1937): ZIP import against a REAL PostgreSQL.

Set TEST_PG_URL to a LOCAL disposable cluster (CI sets it, with REQUIRE_PG=1).
Synthetic fixtures only: verifies atomic commit/rollback, concurrent commits
(only one wins, the other gets 409), and existing publish/preview flags stay intact.
"""
from __future__ import annotations

import asyncio
import io
import json
import os
import zipfile
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlparse, urlunparse
from uuid import uuid4

import asyncpg
import pytest
from fastapi import HTTPException
from sqlalchemy.pool import NullPool

from routers import admin as admin_pkg
from routers import admin_course_lessons as mod
from services import course_lesson_zip_import as zi
from services.async_pg_engine import create_asyncpg_engine
from test_migration_240_core_attempt_evidence import DB, psql

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
ADMIN = {"id": str(uuid4())}
COURSE_CODE = "PG1450"


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for 1450 ZIP import test")
        pytest.skip("Local PostgreSQL unavailable")


def _url(dbname: str, scheme: str) -> str:
    parsed = urlparse(DB)
    return urlunparse(parsed._replace(scheme=scheme, path=f"/{dbname}"))


def _make_zip(lessons: list[tuple[str, int, str, str]]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("course.yaml", f"code: {COURSE_CODE}\n")
        zf.writestr("S01-intro/stage.yaml", 'stage_no: 1\ntitle: "Mở đầu"\n')
        for code, no, title, body in lessons:
            zf.writestr(
                f"S01-intro/{code}.md",
                f"---\nlesson_code: {code}\nlesson_no: {no}\ntitle: \"{title}\"\n---\n{body}\n",
            )
    return buf.getvalue()


@pytest.fixture
def pg():
    _require_pg()
    name = "h1450_" + uuid4().hex[:12]
    psql(f"CREATE DATABASE {name}")
    loop = asyncio.new_event_loop()

    async def setup():
        conn = await asyncpg.connect(_url(name, "postgresql"))
        try:
            await conn.execute("""DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon; END IF;
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated; END IF;
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role; END IF;
            END $$;
            CREATE SCHEMA IF NOT EXISTS auth;
            CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS
                $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
            CREATE TABLE public.courses (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), code text NOT NULL UNIQUE);
            CREATE TABLE public.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
            CREATE TABLE public.quiz_banks (
                id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
                code text NOT NULL,
                skill_area text NOT NULL DEFAULT 'grammar',
                is_published boolean NOT NULL DEFAULT true
            );
            CREATE FUNCTION public.update_updated_at_column() RETURNS trigger LANGUAGE plpgsql AS
                $$ BEGIN NEW.updated_at = now(); RETURN NEW; END $$;""")
            await conn.execute((MIGRATIONS / "107_governance_audit.sql").read_text(encoding="utf-8"))
            await conn.execute((MIGRATIONS / "506_course_lessons.sql").read_text(encoding="utf-8"))
        finally:
            await conn.close()

    loop.run_until_complete(setup())
    engine = create_asyncpg_engine(_url(name, "postgresql+asyncpg"), poolclass=NullPool)

    class Handle:
        def run(self, coro):
            return loop.run_until_complete(coro)

        def sql(self, statement, *args):
            async def go():
                conn = await asyncpg.connect(_url(name, "postgresql"))
                try:
                    return await conn.fetch(statement, *args)
                finally:
                    await conn.close()
            return loop.run_until_complete(go())

        def engine(self):
            return create_asyncpg_engine(_url(name, "postgresql+asyncpg"), poolclass=NullPool)

        def course(self):
            cid = uuid4()
            self.sql("INSERT INTO public.courses (id, code) VALUES ($1, $2)", cid, COURSE_CODE)
            return str(cid)

        def existing(self, course_id):
            rows = self.sql(
                f"SELECT {mod.IMPORT_COLUMNS} FROM public.course_lessons WHERE course_id = $1::uuid ORDER BY id",
                course_id,
            )
            return [dict(r) for r in rows]

        def audit(self):
            return [dict(r) for r in self.sql(
                "SELECT action, admin_id::text AS admin_id, detail FROM public.governance_audit ORDER BY created_at"
            )]

    try:
        yield Handle()
    finally:
        loop.run_until_complete(engine.dispose())
        loop.close()
        psql(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")


def test_import_atomic_rollback_on_audit_failure(pg):
    cid = pg.course()
    z = _make_zip([("B01", 1, "Bài một", "Nội dung 1"), ("B02", 2, "Bài hai", "Nội dung 2")])
    plan_hash = zi.compute_plan_hash(zip_bytes=z, course_id=cid, existing_lessons=[], banks=[])
    pg.sql("""CREATE FUNCTION public.fail_import_audit() RETURNS trigger LANGUAGE plpgsql AS
              $$ BEGIN RAISE EXCEPTION 'audit down'; END $$""")
    pg.sql("""CREATE TRIGGER fail_import_audit BEFORE INSERT ON public.governance_audit
              FOR EACH ROW EXECUTE FUNCTION public.fail_import_audit()""")
    eng = pg.engine()

    async def go():
        try:
            with patch.object(admin_pkg, "_db_engine", eng):
                return await mod._commit_import(ADMIN, cid, z, plan_hash)
        finally:
            await eng.dispose()

    with pytest.raises(HTTPException) as exc:
        pg.run(go())
    assert exc.value.status_code == 500
    assert pg.existing(cid) == []
    assert pg.audit() == []


def test_concurrent_imports_only_one_commits_and_existing_flags_preserved(pg):
    cid = pg.course()
    pg.sql("""INSERT INTO public.course_lessons
                (id, course_id, stage_no, stage_title, lesson_no, lesson_code, title, body_md, is_published, is_preview)
              VALUES ($1, $2::uuid, 1, 'Mở đầu', 1, 'B01', 'Cũ', 'Cũ', true, true)""",
           uuid4(), cid)
    existing = pg.existing(cid)
    z = _make_zip([("B01", 1, "Mới", "Nội dung mới"), ("B02", 2, "Thêm mới", "Nội dung 2")])
    plan_hash = zi.compute_plan_hash(zip_bytes=z, course_id=cid, existing_lessons=existing, banks=[])
    eng = pg.engine()

    async def both():
        try:
            with patch.object(admin_pkg, "_db_engine", eng):
                return await asyncio.gather(
                    mod._commit_import(ADMIN, cid, z, plan_hash),
                    mod._commit_import(ADMIN, cid, z, plan_hash),
                    return_exceptions=True,
                )
        finally:
            await eng.dispose()

    r1, r2 = pg.run(both())
    oks = [r for r in (r1, r2) if not isinstance(r, BaseException)]
    conflicts = [r for r in (r1, r2) if isinstance(r, HTTPException) and r.status_code == 409]
    assert len(oks) == 1 and len(conflicts) == 1
    rows = {r["lesson_code"]: r for r in pg.existing(cid)}
    assert rows["B01"]["is_published"] is True and rows["B01"]["is_preview"] is True
    assert rows["B01"]["title"] == "Mới"
    assert rows["B02"]["is_published"] is False and rows["B02"]["is_preview"] is False
    audits = pg.audit()
    assert len(audits) == 1 and audits[0]["action"] == "course_lessons_import"
    detail = json.loads(audits[0]["detail"])
    assert detail["counts"] == {"insert": 1, "update": 1, "unchanged": 0}
    assert "Nội dung mới" not in audits[0]["detail"]


@pytest.mark.parametrize("other_change", [
    # another import holds the course row and adds a lesson that clashes with nothing in the file
    """SELECT 1 FROM public.courses WHERE id = '{cid}' FOR UPDATE;
       INSERT INTO public.course_lessons (course_id, stage_no, stage_title, lesson_no, lesson_code, title)
       VALUES ('{cid}', 1, 'S', 9, 'B09', 'Bài chín')""",
    # an admin publishes the lesson through the PATCH route, which locks only the lesson row
    "UPDATE public.course_lessons SET is_published = true WHERE course_id = '{cid}'",
])
def test_commit_waits_for_an_open_change_then_refuses_the_stale_plan(pg, other_change):
    cid = pg.course()
    pg.sql("""INSERT INTO public.course_lessons (course_id, stage_no, stage_title, lesson_no, lesson_code, title, body_md)
              VALUES ($1::uuid, 1, 'S', 1, 'B01', 'Cũ', 'Cũ')""", cid)
    z = _make_zip([("B01", 1, "Mới", "Nội dung mới")])
    plan_hash = zi.compute_plan_hash(zip_bytes=z, course_id=cid, existing_lessons=pg.existing(cid), banks=[])
    name = pg.sql("SELECT current_database() AS d")[0]["d"]
    eng = pg.engine()

    async def go():
        other = await asyncpg.connect(_url(name, "postgresql"))
        try:
            tx = other.transaction()
            await tx.start()
            await other.execute(other_change.format(cid=cid))
            with patch.object(admin_pkg, "_db_engine", eng):
                task = asyncio.create_task(mod._commit_import(ADMIN, cid, z, plan_hash))
                for _ in range(200):  # until the import is blocked by the open transaction (or finished without waiting)
                    waiting = await other.fetchval(
                        "SELECT count(*) FROM pg_locks WHERE NOT granted AND pid IN "
                        "(SELECT pid FROM pg_stat_activity WHERE datname = current_database())")
                    if waiting or task.done():
                        break
                    await asyncio.sleep(0.02)
                await tx.commit()
                return await task
        finally:
            await other.close()
            await eng.dispose()

    with pytest.raises(HTTPException) as exc:
        pg.run(go())
    assert exc.value.status_code == 409 and exc.value.detail["code"] == "plan_changed"
    assert {r["lesson_code"]: r["title"] for r in pg.existing(cid)}["B01"] == "Cũ"
    assert pg.audit() == []


def test_importing_the_same_content_again_writes_nothing_and_logs_nothing(pg):
    cid = pg.course()
    z = _make_zip([("B01", 1, "Bài một", "Nội dung 1")])
    eng = pg.engine()

    async def go():
        try:
            with patch.object(admin_pkg, "_db_engine", eng):
                first = await mod._commit_import(ADMIN, cid, z, zi.compute_plan_hash(
                    zip_bytes=z, course_id=cid, existing_lessons=[], banks=[]))
                async with eng.connect() as conn:
                    rows = (await conn.execute(mod._SELECT_COURSE_LESSONS_FOR_UPDATE, {"course_id": cid})).scalars().all()
                again = await mod._commit_import(ADMIN, cid, z, zi.compute_plan_hash(
                    zip_bytes=z, course_id=cid, existing_lessons=[mod._json_row(r) for r in rows], banks=[]))
                return first, again
        finally:
            await eng.dispose()

    first, again = pg.run(go())
    assert (first.insert_count, first.audit_logged) == (1, True)
    assert (again.insert_count, again.update_count, again.unchanged_count, again.audit_logged) == (0, 0, 1, False)
    assert len(pg.audit()) == 1


def test_a_failed_write_never_logs_the_lesson_text(pg, caplog):
    cid = pg.course()
    pg.sql("ALTER TABLE public.course_lessons ADD CONSTRAINT zz_refuse CHECK (title <> 'Bài một')")
    z = _make_zip([("B01", 1, "Bài một", "CHỮ BÀI RIÊNG")])
    eng = pg.engine()

    async def go():
        try:
            with patch.object(admin_pkg, "_db_engine", eng):
                await mod._commit_import(ADMIN, cid, z, zi.compute_plan_hash(
                    zip_bytes=z, course_id=cid, existing_lessons=[], banks=[]))
        finally:
            await eng.dispose()

    with pytest.raises(HTTPException) as exc:
        pg.run(go())
    assert exc.value.status_code == 500
    assert "import commit failed" in caplog.text and "CHỮ BÀI RIÊNG" not in caplog.text
    assert pg.existing(cid) == [] and pg.audit() == []
