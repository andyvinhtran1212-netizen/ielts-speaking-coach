"""The progress write of PATCH /api/course/lessons/{id}/progress against a REAL PostgreSQL
(COURSELESSON-0064 FR-046). Migration 506 is built in a throwaway database; the real
statement and the real clamp/completion plan run against it.

* the saved position is overwritten (rewind resumes where the learner is), `max` never decreases;
* `completed_at` is set once, by the threshold or by the reading button, and never overwritten;
* `opened_at` is set only when `opened: true`;
* a repeat call with the same values gives the same result;
* the write only ever touches the caller's own row;
* two concurrent writes cannot lower `max`.

Set TEST_PG_URL to a LOCAL disposable cluster (CI sets it, with REQUIRE_PG=1). Synthetic ids only.
"""
from __future__ import annotations

import asyncio
import os
from pathlib import Path
from urllib.parse import urlparse, urlunparse
from uuid import uuid4

import asyncpg
import pytest
from sqlalchemy.pool import NullPool

from services.async_pg_engine import create_asyncpg_engine
from test_migration_240_core_attempt_evidence import DB, psql

from routers import course_learner as mod

MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"


def _require_pg():
    try:
        ok = bool(DB) and psql("SELECT 1") == "1"
    except Exception:
        ok = False
    if not ok:
        if os.environ.get("REQUIRE_PG") == "1":
            pytest.fail("Local PostgreSQL required for the course learner progress test")
        pytest.skip("Local PostgreSQL unavailable")


def _url(dbname: str, scheme: str) -> str:
    return urlunparse(urlparse(DB)._replace(scheme=scheme, path=f"/{dbname}"))


@pytest.fixture
def pg():
    _require_pg()
    name = "h06_" + uuid4().hex[:12]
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
            await conn.execute((MIGRATIONS / "506_course_lessons.sql").read_text(encoding="utf-8"))
        finally:
            await conn.close()

    loop.run_until_complete(setup())
    engine = create_asyncpg_engine(_url(name, "postgresql+asyncpg"), poolclass=NullPool)

    class Handle:
        def sql(self, statement, *args):
            async def go():
                conn = await asyncpg.connect(_url(name, "postgresql"))
                try:
                    return await conn.fetch(statement, *args)
                finally:
                    await conn.close()
            return loop.run_until_complete(go())

        def user(self):
            uid = uuid4()
            self.sql("INSERT INTO public.users (id) VALUES ($1)", uid)
            return str(uid)

        def lesson(self, *, source=None, ref=None, seconds=None):
            course, lid = uuid4(), uuid4()
            self.sql("INSERT INTO public.courses (id) VALUES ($1)", course)
            self.sql("""INSERT INTO public.course_lessons (id, course_id, stage_no, stage_title, lesson_no, lesson_code,
                          title, video_source, video_ref, video_seconds, is_published)
                        VALUES ($1, $2, 1, 'S', 1, 'B01', 'T', $3, $4, $5, true)""", lid, course, source, ref, seconds)
            return {"id": str(lid), "video_source": source, "video_seconds": seconds}

        _seq = 0

        def save(self, user, lesson, pos, *, completed=None, opened=None, epoch=None, seq=None):  # pos None = do not touch the position
            if pos is not None and epoch is None:                  # default: a page session the server really issued
                cur = self.sql("""SELECT open_epoch FROM public.course_lesson_progress
                                  WHERE user_id = $1::uuid AND lesson_id = $2::uuid""", user, lesson["id"])
                if not cur or cur[0]["open_epoch"] == 0:
                    self.save(user, lesson, None, opened=True)
                epoch = self.sql("""SELECT open_epoch FROM public.course_lesson_progress
                                    WHERE user_id = $1::uuid AND lesson_id = $2::uuid""", user, lesson["id"])[0]["open_epoch"]
            if pos is not None and seq is None:
                Handle._seq += 1
                seq = Handle._seq                                  # a later call is a later write
            body = mod.ProgressPatch(video_position_seconds=pos, position_epoch=epoch if pos is not None else None,
                                     position_seq=seq if pos is not None else None, completed=completed, opened=opened)
            params = {"uid": user, "lid": lesson["id"], **mod.plan_progress(lesson, body)}

            async def go():
                async with engine.begin() as conn:
                    return dict((await conn.execute(mod._SAVE_PROGRESS, params)).mappings().one())
            return loop.run_until_complete(go())

        def save_together(self, user, lesson, positions):
            async def one(pos):
                body = mod.ProgressPatch(video_position_seconds=pos, position_epoch=1, position_seq=pos + 1)
                params = {"uid": user, "lid": lesson["id"], **mod.plan_progress(lesson, body)}
                async with engine.begin() as conn:
                    await conn.execute(mod._SAVE_PROGRESS, params)

            async def go():
                await asyncio.gather(*(one(p) for p in positions))
            loop.run_until_complete(go())

        def row(self, user, lesson):
            return dict(self.sql("""SELECT video_position_seconds, max_position_seconds, open_epoch, completed_at, opened_at
                                    FROM public.course_lesson_progress WHERE user_id = $1::uuid AND lesson_id = $2::uuid""",
                                 user, lesson["id"])[0])

        def count(self):
            return self.sql("SELECT count(*) AS n FROM public.course_lesson_progress")[0]["n"]

        run = staticmethod(loop.run_until_complete)

    handle = Handle()
    yield handle
    loop.run_until_complete(engine.dispose())
    loop.close()
    psql(f"DROP DATABASE IF EXISTS {name} WITH (FORCE)")


def test_position_is_overwritten_but_max_never_decreases(pg):
    u, lesson = pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    assert pg.save(u, lesson, 200) == {"video_position_seconds": 200, "max_position_seconds": 200, "open_epoch": 1, "completed": False}
    assert pg.save(u, lesson, 50) == {"video_position_seconds": 50, "max_position_seconds": 200, "open_epoch": 1, "completed": False}
    assert pg.save(u, lesson, 999_999)["video_position_seconds"] == 600  # clamped to the video length


def test_the_threshold_completes_once_and_a_rewind_does_not_undo_it(pg):
    u, lesson = pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    assert pg.save(u, lesson, 539)["completed"] is False
    first = pg.save(u, lesson, 540)
    assert first["completed"] is True
    stamp = pg.row(u, lesson)["completed_at"]
    again = pg.save(u, lesson, 10)
    assert again["completed"] is True and pg.row(u, lesson)["completed_at"] == stamp


def test_the_threshold_uses_max_not_the_current_position(pg):
    u, lesson = pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    pg.save(u, lesson, 560)  # a skip straight to the end counts
    assert pg.row(u, lesson)["completed_at"] is not None


def test_completed_true_is_ignored_before_the_threshold_for_a_video_lesson(pg):
    u, lesson = pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    assert pg.save(u, lesson, 30, completed=True)["completed"] is False


def test_the_reading_button_completes_a_lesson_without_video_or_with_private_host(pg):
    u = pg.user()
    for lesson in (pg.lesson(), pg.lesson(source="private_host", ref="p/x.mp4", seconds=60)):
        assert pg.save(u, lesson, 0)["completed"] is False
        assert pg.save(u, lesson, 0, completed=True)["completed"] is True
        assert pg.save(u, lesson, 0)["completed"] is True  # reload still shows it done


def test_opened_at_is_set_only_by_opened_true_and_kept_otherwise(pg):
    u, lesson = pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    pg.save(u, lesson, None, completed=False)                               # no `opened`: the row has no opened_at
    assert pg.row(u, lesson)["opened_at"] is None
    pg.save(u, lesson, 6, opened=True, epoch=1)
    stamp = pg.row(u, lesson)["opened_at"]
    assert stamp is not None
    pg.save(u, lesson, 7)
    assert pg.row(u, lesson)["opened_at"] == stamp


def test_opened_and_completed_without_a_position_keep_where_the_learner_is(pg):
    """Repo Guard HOLD on 9fb3acc: a stale page-load position must never overwrite the resume point."""
    user = pg.user()
    unknown = pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=None)   # duration not recorded
    pg.save(user, unknown, 300)                                 # the player saved a newer position
    out = pg.save(user, unknown, None, opened=True)             # page-load `opened` carries no position
    assert out["video_position_seconds"] == 300 and out["max_position_seconds"] == 300
    out = pg.save(user, unknown, None, completed=True)          # the hand-completion button carries none either
    assert out["completed"] is True and out["video_position_seconds"] == 300
    assert pg.row(user, unknown)["video_position_seconds"] == 300
    other = pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    fresh = pg.save(pg.user(), other, None, opened=True)        # first write for a new row starts at 0
    assert fresh["video_position_seconds"] == 0 and fresh["completed"] is False


def test_a_late_older_write_never_replaces_a_newer_resume_point(pg):
    """Position writes are ordered by (epoch, seq): the keepalive of a page being left, or a second tab, can arrive late."""
    user = pg.user()
    lesson = pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    pg.save(user, lesson, 100, seq=1)
    pg.save(user, lesson, 40, seq=3)                           # the newest write: a rewind inside the session, allowed
    stale = pg.save(user, lesson, 250, seq=2)                  # older write arrives last
    assert stale["video_position_seconds"] == 40, "the resume point stays with the newest write"
    assert stale["max_position_seconds"] == 250, "what was watched still counts toward completion"
    assert pg.row(user, lesson)["video_position_seconds"] == 40
    same = pg.save(user, lesson, 999, seq=3)                   # an equal pair is not newer
    assert same["video_position_seconds"] == 40


def test_opened_hands_out_increasing_server_epochs_and_nothing_else_does(pg):
    user = pg.user()
    lesson = pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    assert pg.save(user, lesson, None, opened=True)["open_epoch"] == 1
    assert pg.save(user, lesson, 10, epoch=1)["open_epoch"] == 1, "a position save does not bump the epoch"
    assert pg.save(user, lesson, None, completed=False)["open_epoch"] == 1
    assert pg.save(user, lesson, None, opened=True)["open_epoch"] == 2
    assert pg.save(user, lesson, None, opened=True)["open_epoch"] == 3
    assert pg.row(user, lesson)["open_epoch"] == 3


def test_a_newer_page_session_beats_an_older_one_whatever_the_counters_or_clocks_say(pg):
    """Repo Guard HOLD on 28c2cc4: no device clock decides. Session 2 opened later, so it wins even with a tiny seq."""
    user = pg.user()
    lesson = pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    first = pg.save(user, lesson, None, opened=True)["open_epoch"]          # tab / device A
    second = pg.save(user, lesson, None, opened=True)["open_epoch"]         # tab / device B, opened later
    assert second > first
    pg.save(user, lesson, 200, epoch=first, seq=500)                   # A has been watching: many saves
    out = pg.save(user, lesson, 30, epoch=second, seq=1)               # B's first save has a small counter
    assert out["video_position_seconds"] == 30 and pg.row(user, lesson)["video_position_seconds"] == 30
    late = pg.save(user, lesson, 260, epoch=first, seq=501)            # A's request arrives after B's
    assert late["video_position_seconds"] == 30, "an older session's late write never wins"
    assert pg.save(user, lesson, 15, epoch=second, seq=2)["video_position_seconds"] == 15, "B can rewind"
    assert pg.row(user, lesson)["video_position_seconds"] == 15


def test_reopening_the_lesson_resumes_where_the_newest_write_left_it(pg):
    user = pg.user()
    lesson = pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=None)
    e1 = pg.save(user, lesson, None, opened=True)["open_epoch"]
    pg.save(user, lesson, 80, epoch=e1, seq=2)
    pg.save(user, lesson, 30, epoch=e1, seq=1)                         # swapped order within the session
    e2 = pg.save(user, lesson, None, opened=True)["open_epoch"]             # reload: a new session
    assert pg.row(user, lesson)["video_position_seconds"] == 80, "a reload alone never changes the resume point"
    pg.save(user, lesson, 5, epoch=e2, seq=1)                          # new session starts its counter again
    assert pg.row(user, lesson)["video_position_seconds"] == 5


def test_two_saves_in_swapped_order_reopen_at_the_latest_position(pg):
    user = pg.user()
    lesson = pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=None)
    pg.save(user, lesson, 80, seq=20)                          # sent second, arrives first
    pg.save(user, lesson, 30, seq=10)                          # sent first, arrives second
    done = pg.save(user, lesson, None, completed=True)         # completion carries no position
    assert done["completed"] is True
    assert pg.row(user, lesson)["video_position_seconds"] == 80


def test_a_repeat_call_gives_the_same_result(pg):
    u, lesson = pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    first = pg.save(u, lesson, 100, seq=5)
    assert first == pg.save(u, lesson, 100, seq=5), "the same position write twice: same result"
    opened = pg.save(u, lesson, None, opened=True)
    again = pg.save(u, lesson, None, opened=True)
    assert {k: v for k, v in opened.items() if k != "open_epoch"} == {k: v for k, v in again.items() if k != "open_epoch"}
    assert again["open_epoch"] == opened["open_epoch"] + 1, "each open is a new page session"
    assert pg.count() == 1


def test_a_write_only_touches_the_callers_own_row(pg):
    a, b, lesson = pg.user(), pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    pg.save(b, lesson, 400, opened=True)
    pg.save(a, lesson, 10)
    assert pg.row(b, lesson)["video_position_seconds"] == 400 and pg.row(a, lesson)["video_position_seconds"] == 10
    assert pg.count() == 2


def test_concurrent_writes_cannot_lower_max(pg):
    u, lesson = pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    pg.save(u, lesson, 1)
    for _ in range(3):  # interleaved saves of 300 and 100 in either commit order
        pg.save_together(u, lesson, [300, 100, 200, 50])
        assert pg.row(u, lesson)["max_position_seconds"] == 300


def test_save_with_a_session_never_issued_changes_nothing_and_blocks_nothing(pg):
    """A write carrying an epoch the server did not hand out is ignored whole and reported, so a forged or
    stale-from-nowhere epoch can never park the resume point beyond what real page opens can overtake."""
    user, lesson = pg.user(), pg.lesson(source="youtube", ref="dQw4w9WgXcQ", seconds=600)
    # new row, no session issued at all
    out = pg.save(user, lesson, 300, epoch=7, seq=1)
    assert out["video_position_seconds"] == 0 and out["max_position_seconds"] == 0 and out["open_epoch"] == 0
    row = pg.row(user, lesson)
    assert row["video_position_seconds"] == 0 and row["completed_at"] is None
    e1 = pg.save(user, lesson, None, opened=True)["open_epoch"]
    assert pg.save(user, lesson, 40, epoch=e1, seq=1)["video_position_seconds"] == 40
    bad = pg.save(user, lesson, 500, epoch=e1 + 50, seq=1)                 # epoch ahead of the issued one
    assert bad["video_position_seconds"] == 40 and bad["max_position_seconds"] == 40
    e2 = pg.save(user, lesson, None, opened=True)["open_epoch"]            # a real reopen still wins afterwards
    assert pg.save(user, lesson, 20, epoch=e2, seq=1)["video_position_seconds"] == 20
    assert pg.save(user, lesson, 25, epoch=e2, seq=2)["video_position_seconds"] == 25
    assert pg.save(user, lesson, None, opened=True)["video_position_seconds"] == 25
