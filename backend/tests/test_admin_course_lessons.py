"""routers/admin_course_lessons — COURSELESSON-0064 FR-048 (T28).

Pins (no database): admin-only; the list hides body_md and video_ref; PATCH takes
only the two flags; the flag rules of `plan_flags`. The transactional half (flag
update and governance_audit row commit or fail together) runs on a real
PostgreSQL in test_admin_course_lessons_postgres.py.
"""

from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from routers import admin_course_lessons as mod

COURSE = "11111111-0000-0000-0000-000000000001"
LESSON = "22222222-0000-0000-0000-000000000002"
ADMIN = {"id": "33333333-0000-0000-0000-000000000003"}


class _Resp:
    def __init__(self, data): self.data = data


class FakeDb:
    def __init__(self, lessons=None, courses=None):
        self.tables = {"courses": courses if courses is not None else [{"id": COURSE}],
                       "course_lessons": lessons or []}
        self.selects: list[str] = []

    def table(self, name): return _Q(self, name)


class _Q:
    def __init__(self, db, name):
        self.db, self.name, self.eqs, self.ordered = db, name, [], None

    def select(self, cols="*"): self.db.selects.append(cols); return self
    def eq(self, f, v): self.eqs.append((f, v)); return self
    def limit(self, *_): return self
    def order(self, f): self.ordered = f; return self

    def execute(self):
        rows = self.db.tables[self.name]
        match = [r for r in rows if all(r.get(f) == v for f, v in self.eqs)]
        if self.ordered:
            match.sort(key=lambda r: r[self.ordered])
        return _Resp([dict(r) for r in match])


def lesson(**kw):
    base = {"id": LESSON, "course_id": COURSE, "stage_no": 1, "stage_title": "S", "lesson_no": 1, "lesson_code": "B01",
            "title": "T", "summary": None, "video_source": "private_host", "video_seconds": 60,
            "practice_bank_id": None, "is_published": False, "is_preview": False, "updated_at": "x",
            "body_md": "SECRET BODY", "video_ref": "private/path.mp4"}
    return {**base, **kw}


def patched(db, admin=ADMIN):
    return patch.object(mod, "supabase_admin", db), patch.object(mod, "require_admin", AsyncMock(return_value=admin))


# ── guard ────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_both_routes_stop_at_the_admin_guard_before_touching_data():
    db = FakeDb(lessons=[lesson()])
    deny = AsyncMock(side_effect=HTTPException(403, "no"))
    with patch.object(mod, "supabase_admin", db), patch.object(mod, "require_admin", deny):
        with pytest.raises(HTTPException) as e1:
            await mod.list_course_lessons(COURSE, None)
        with pytest.raises(HTTPException) as e2:
            await mod.patch_course_lesson(LESSON, mod.LessonFlagsPatch(is_published=True), None)
    assert (e1.value.status_code, e2.value.status_code) == (403, 403)
    assert db.selects == []


# ── list ─────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_list_returns_every_lesson_in_order_without_body_or_video_ref():
    db = FakeDb(lessons=[lesson(id="b", lesson_no=2, lesson_code="B02", is_published=True), lesson()])
    a, b = patched(db)
    with a, b:
        out = await mod.list_course_lessons(COURSE, "Bearer x")
    assert [r["lesson_code"] for r in out["lessons"]] == ["B01", "B02"]
    assert [r["is_published"] for r in out["lessons"]] == [False, True], "unpublished lessons are listed too"
    assert "body_md" not in mod.LIST_COLUMNS and "video_ref" not in mod.LIST_COLUMNS
    assert any("course_lessons" in str(s) or "stage_no" in s for s in db.selects)


@pytest.mark.asyncio
async def test_list_of_an_unknown_course_is_404():
    db = FakeDb(courses=[])
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.list_course_lessons(COURSE, "Bearer x")
    assert exc.value.status_code == 404


# ── patch: body and flag rules ───────────────────────────────────────────


def test_patch_body_takes_only_the_two_flags():
    with pytest.raises(ValidationError):
        mod.LessonFlagsPatch(title="đổi tên")
    with pytest.raises(ValidationError):
        mod.LessonFlagsPatch(is_published=True, lesson_no=9)
    assert set(mod.LessonFlagsPatch.model_fields) == {"is_published", "is_preview"}


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [{}, {"is_published": None}])
async def test_empty_or_null_patch_is_400_before_any_database_work(body):
    with patch.object(mod, "require_admin", AsyncMock(return_value=ADMIN)), \
         patch.object(mod, "_patch_flags", AsyncMock()) as work, pytest.raises(HTTPException) as exc:
        await mod.patch_course_lesson(LESSON, mod.LessonFlagsPatch(**body), "Bearer x")
    assert exc.value.status_code == 400 and work.await_count == 0


@pytest.mark.asyncio
async def test_patch_without_the_sql_engine_is_a_500_never_a_non_atomic_write():
    from routers import admin as admin_pkg
    with patch.object(admin_pkg, "_db_engine", None), pytest.raises(HTTPException) as exc:
        await mod._patch_flags(ADMIN, LESSON, {"is_published": True})
    assert exc.value.status_code == 500


@pytest.mark.asyncio
async def test_a_malformed_lesson_id_is_404_without_touching_the_database():
    from routers import admin as admin_pkg
    with patch.object(admin_pkg, "_db_engine", None), pytest.raises(HTTPException) as exc:
        await mod._patch_flags(ADMIN, "not-a-uuid", {"is_published": True})
    assert exc.value.status_code == 404


OFF = {"is_published": False, "is_preview": False}
LIVE = {"is_published": True, "is_preview": False}
PREVIEW = {"is_published": True, "is_preview": True}


@pytest.mark.parametrize("old,updates,expected", [
    (OFF, {"is_published": True}, LIVE),
    (LIVE, {"is_preview": True}, PREVIEW),
    (PREVIEW, {"is_published": False}, OFF),          # unpublishing turns preview off
    (PREVIEW, {"is_preview": False}, LIVE),
    (OFF, {"is_published": True, "is_preview": True}, PREVIEW),
    (LIVE, {"is_published": True}, LIVE),             # no-op stays a no-op
])
def test_plan_flags_results(old, updates, expected):
    assert mod.plan_flags(old, updates) == expected


@pytest.mark.parametrize("old,updates", [
    (OFF, {"is_preview": True}),                       # preview needs a published lesson
    (LIVE, {"is_published": False, "is_preview": True}),   # the body contradicts itself
])
def test_plan_flags_conflicts_are_409_preview_requires_published(old, updates):
    with pytest.raises(HTTPException) as exc:
        mod.plan_flags(old, updates)
    assert exc.value.status_code == 409 and exc.value.detail["code"] == "preview_requires_published"


# ── H60 ──────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_list_with_a_malformed_course_id_is_404_without_touching_the_database():
    db = FakeDb()
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.list_course_lessons("not-a-uuid", "Bearer x")
    assert exc.value.status_code == 404 and db.selects == []
