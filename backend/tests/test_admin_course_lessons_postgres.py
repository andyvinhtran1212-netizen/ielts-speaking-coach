"""PATCH /admin/course-lessons/{id} against a REAL PostgreSQL (COURSELESSON-0064 FR-048).

The review blocker on #2806: the flag update and its `governance_audit` row must
commit together. A route that updates and then inserts the audit row separately
leaves a published/preview change with no audit record when the second call
fails. These tests build migration 506 and 107 in a throwaway database and run
the real route code against it:

* both rows are written in one transaction;
* an audit failure leaves the lesson flags unchanged, and the same request then
  succeeds and is audited (the retry the reviewer worried about);
* a no-op writes nothing; a 409 writes nothing; unknown ids are 404;
* two concurrent requests serialise on the row lock, one audit row per change.

Set TEST_PG_URL to a LOCAL disposable cluster (CI sets it, with REQUIRE_PG=1).
Synthetic ids only.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlparse, urlunparse
from uuid import uuid4

import asyncpg
import pytest
from fastapi import HTTPException
from sqlalchemy.pool import NullPool

from services.async_pg_engine import create_asyncpg_engine
from test_migration_240_core_attempt_evidence import DB, psql

from routers import admin as admin_pkg
from routers import admin_course_lessons as mod

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
ADMIN = {"id": str(uuid4())}


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for the course lesson route test")
        pytest.skip("Local PostgreSQL unavailable")


def _url(dbname: str, scheme: str) -> str:
    parsed = urlparse(DB)
    return urlunparse(parsed._replace(scheme=scheme, path=f"/{dbname}"))


@pytest.fixture
def pg():
    """A throwaway database with the real 506 and 107 migrations applied."""
    _require_pg()
    name = "h13_" + uuid4().hex[:12]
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
            CREATE TABLE public.courses (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
            CREATE TABLE public.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
            CREATE TABLE public.quiz_banks (id uuid PRIMARY KEY DEFAULT gen_random_uuid());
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

        def lesson(self, *, published=False, preview=False):
            course, lesson = uuid4(), uuid4()
            self.sql("INSERT INTO public.courses (id) VALUES ($1)", course)
            self.sql("""INSERT INTO public.course_lessons (id, course_id, stage_no, stage_title, lesson_no,
                          lesson_code, title, is_published, is_preview)
                        VALUES ($1, $2, 1, 'S', 1, 'B01', 'T', $3, $4)""", lesson, course, published, preview)
            return str(lesson)

        def flags(self, lesson_id):
            row = self.sql("SELECT is_published, is_preview FROM public.course_lessons WHERE id = $1::uuid",
                           lesson_id)[0]
            return dict(row)

        def audit(self):
            return [dict(r) for r in self.sql(
                "SELECT action, admin_id::text AS admin_id, detail FROM public.governance_audit ORDER BY created_at")]

        def patch(self, lesson_id, **updates):
            async def go():
                with patch.object(admin_pkg, "_db_engine", engine):
                    return await mod._patch_flags(ADMIN, lesson_id, updates)
            return loop.run_until_complete(go())

    try:
        yield Handle()
    finally:
        loop.run_until_complete(engine.dispose())
        loop.close()
        psql(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")


def test_publish_then_preview_commit_each_change_with_its_audit_row(pg):
    lesson = pg.lesson()
    out = pg.patch(lesson, is_published=True)
    assert out["changed"] and out["audit_logged"] and out["is_published"] is True and out["is_preview"] is False
    out = pg.patch(lesson, is_preview=True)
    assert out["is_preview"] is True and "body_md" not in out and "video_ref" not in out
    assert pg.flags(lesson) == {"is_published": True, "is_preview": True}
    audit = pg.audit()
    assert len(audit) == 2 and all(a["action"] == "course_lesson_flags" and a["admin_id"] == ADMIN["id"] for a in audit)
    assert json.loads(audit[1]["detail"]) == {
        "lesson_id": lesson,
        "old": {"is_published": True, "is_preview": False},
        "new": {"is_published": True, "is_preview": True}}


def test_unpublishing_turns_preview_off_in_the_same_transaction_with_one_audit_row(pg):
    lesson = pg.lesson(published=True, preview=True)
    out = pg.patch(lesson, is_published=False)
    assert (out["is_published"], out["is_preview"]) == (False, False)
    assert pg.flags(lesson) == {"is_published": False, "is_preview": False}
    audit = pg.audit()
    assert len(audit) == 1
    assert json.loads(audit[0]["detail"])["old"] == {"is_published": True, "is_preview": True}


def test_audit_failure_leaves_the_flags_unchanged_and_a_retry_is_audited(pg):
    """The review blocker: no change without its audit row, and a retry must not
    report a no-op that skipped the audit."""
    lesson = pg.lesson()
    pg.sql("""CREATE FUNCTION public.fail_audit() RETURNS trigger LANGUAGE plpgsql AS
              $$ BEGIN RAISE EXCEPTION 'audit store down'; END $$""")
    pg.sql("""CREATE TRIGGER fail_audit BEFORE INSERT ON public.governance_audit
              FOR EACH ROW EXECUTE FUNCTION public.fail_audit()""")
    with pytest.raises(HTTPException) as exc:
        pg.patch(lesson, is_published=True)
    assert exc.value.status_code == 500 and "audit store down" not in str(exc.value.detail)
    assert pg.flags(lesson) == {"is_published": False, "is_preview": False}, "flags changed without an audit row"
    assert pg.audit() == []

    pg.sql("DROP TRIGGER fail_audit ON public.governance_audit")
    out = pg.patch(lesson, is_published=True)       # the retry
    assert out["changed"] is True and out["audit_logged"] is True
    assert pg.flags(lesson) == {"is_published": True, "is_preview": False}
    assert len(pg.audit()) == 1


def test_noop_and_conflict_write_neither_flags_nor_audit(pg):
    live = pg.lesson(published=True)
    out = pg.patch(live, is_published=True)
    assert out["changed"] is False and out["audit_logged"] is False
    assert pg.audit() == []
    off = pg.lesson()
    with pytest.raises(HTTPException) as exc:
        pg.patch(off, is_preview=True)
    assert exc.value.status_code == 409 and exc.value.detail["code"] == "preview_requires_published"
    assert pg.flags(off) == {"is_published": False, "is_preview": False}
    assert pg.audit() == []


def test_unknown_and_malformed_ids_are_404(pg):
    for lesson_id in (str(uuid4()), "not-a-uuid"):
        with pytest.raises(HTTPException) as exc:
            pg.patch(lesson_id, is_published=True)
        assert exc.value.status_code == 404
    assert pg.audit() == []


def test_concurrent_requests_serialise_on_the_row_lock(pg):
    lesson = pg.lesson()
    engine = pg_engine(pg)

    async def both():
        try:
            with patch.object(admin_pkg, "_db_engine", engine):
                return await asyncio.gather(
                    mod._patch_flags(ADMIN, lesson, {"is_published": True}),
                    mod._patch_flags(ADMIN, lesson, {"is_published": True}))
        finally:
            await engine.dispose()

    results = pg.run(both())
    assert sorted(r["changed"] for r in results) == [False, True], "exactly one request changes the flag"
    assert len(pg.audit()) == 1


def pg_engine(pg):
    """A second engine on the same throwaway database (the fixture's engine is bound to its loop)."""
    name = pg.sql("SELECT current_database() AS d")[0]["d"]
    return create_asyncpg_engine(_url(name, "postgresql+asyncpg"), poolclass=NullPool)


# ── 1448: bulk publish (row lock ordering, atomicity, audit) ─────────────


def _insert_course_lessons(pg, count=2, *, published=False, preview=False):
    course = uuid4()
    pg.sql("INSERT INTO public.courses (id) VALUES ($1)", course)
    ids = []
    for idx in range(1, count + 1):
        lid = uuid4()
        pg.sql("""INSERT INTO public.course_lessons (id, course_id, stage_no, stage_title, lesson_no,
                    lesson_code, title, is_published, is_preview)
                  VALUES ($1, $2, 1, 'S', $3, $4, $5, $6, $7)""",
               lid, course, idx, f"B{idx:02d}", f"Bài {idx}", published, preview)
        ids.append(str(lid))
    return str(course), ids


def test_bulk_publish_mid_batch_audit_failure_rolls_back_every_lesson(pg):
    course, [l1, l2] = _insert_course_lessons(pg, count=2, published=False, preview=False)
    ordered = sorted([l1, l2])
    second = ordered[1]
    pg.sql(f"""CREATE FUNCTION public.fail_second_audit() RETURNS trigger LANGUAGE plpgsql AS
              $$ BEGIN
                   IF NEW.detail LIKE '%{second}%' THEN
                     RAISE EXCEPTION 'audit store down on second lesson';
                   END IF;
                   RETURN NEW;
                 END $$""")
    pg.sql("""CREATE TRIGGER fail_second_audit BEFORE INSERT ON public.governance_audit
              FOR EACH ROW EXECUTE FUNCTION public.fail_second_audit()""")

    body = mod.BulkPublishRequest(
        is_published=True,
        items=[
            mod.BulkPublishItem(lesson_id=ordered[1], expected_is_published=False, expected_is_preview=False),
            mod.BulkPublishItem(lesson_id=ordered[0], expected_is_published=False, expected_is_preview=False),
        ],
    )
    engine = pg_engine(pg)

    async def go():
        try:
            with patch.object(admin_pkg, "_db_engine", engine):
                return await mod._bulk_publish_flags(ADMIN, course, body)
        finally:
            await engine.dispose()

    with pytest.raises(HTTPException) as exc:
        pg.run(go())
    assert exc.value.status_code == 500
    assert pg.flags(ordered[0]) == {"is_published": False, "is_preview": False}
    assert pg.flags(ordered[1]) == {"is_published": False, "is_preview": False}
    assert pg.audit() == []


def test_bulk_publish_concurrent_opposite_orders_never_deadlock_and_keep_audit_exact(pg):
    course, [l1, l2] = _insert_course_lessons(pg, count=2, published=False, preview=False)
    body_a = mod.BulkPublishRequest(
        is_published=True,
        items=[
            mod.BulkPublishItem(lesson_id=l1, expected_is_published=False, expected_is_preview=False),
            mod.BulkPublishItem(lesson_id=l2, expected_is_published=False, expected_is_preview=False),
        ],
    )
    body_b = mod.BulkPublishRequest(
        is_published=True,
        items=[
            mod.BulkPublishItem(lesson_id=l2, expected_is_published=False, expected_is_preview=False),
            mod.BulkPublishItem(lesson_id=l1, expected_is_published=False, expected_is_preview=False),
        ],
    )
    engine = pg_engine(pg)

    async def both():
        try:
            with patch.object(admin_pkg, "_db_engine", engine):
                return await asyncio.gather(
                    mod._bulk_publish_flags(ADMIN, course, body_a),
                    mod._bulk_publish_flags(ADMIN, course, body_b),
                    return_exceptions=True,
                )
        finally:
            await engine.dispose()

    r1, r2 = pg.run(both())
    oks = [r for r in (r1, r2) if not isinstance(r, BaseException)]
    conflicts = [r for r in (r1, r2) if isinstance(r, HTTPException) and r.status_code == 409]
    assert len(oks) == 1 and oks[0].changed_count == 2
    assert len(conflicts) == 1 and conflicts[0].detail["code"] == "lesson_changed"
    assert pg.flags(l1) == {"is_published": True, "is_preview": False}
    assert pg.flags(l2) == {"is_published": True, "is_preview": False}
    assert len(pg.audit()) == 2
