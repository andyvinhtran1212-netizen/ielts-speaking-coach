"""routers/admin_course_lessons — COURSELESSON-0064 FR-048 (T28).

Pins: admin-only; the list hides body_md and video_ref; PATCH takes only the two
flags; turning is_published off turns is_preview off; preview on an unpublished
lesson is 409; one governance_audit row per change; 404/409 never 500.
"""

from __future__ import annotations

import json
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
    def __init__(self, lessons=None, courses=None, audit_fails=False, update_raises=None):
        self.tables = {"courses": courses if courses is not None else [{"id": COURSE}],
                       "course_lessons": lessons or [], "governance_audit": []}
        self.audit_fails, self.update_raises = audit_fails, update_raises
        self.selects: list[str] = []
        self.updates: list[tuple[dict, list]] = []

    def table(self, name): return _Q(self, name)


class _Q:
    def __init__(self, db, name):
        self.db, self.name, self.eqs, self.op, self.payload, self.ordered = db, name, [], "select", None, None

    def select(self, cols="*"): self.db.selects.append(cols); return self
    def eq(self, f, v): self.eqs.append((f, v)); return self
    def limit(self, *_): return self
    def order(self, f): self.ordered = f; return self
    def update(self, payload): self.op, self.payload = "update", payload; return self
    def insert(self, payload): self.op, self.payload = "insert", payload; return self

    def execute(self):
        rows = self.db.tables[self.name]
        if self.op == "insert":
            if self.db.audit_fails:
                raise RuntimeError("audit down")
            rows.append(self.payload)
            return _Resp([self.payload])
        match = [r for r in rows if all(r.get(f) == v for f, v in self.eqs)]
        if self.op == "update":
            if self.db.update_raises:
                raise self.db.update_raises
            self.db.updates.append((self.payload, list(self.eqs)))
            for r in match:
                r.update(self.payload)
            return _Resp([dict(r) for r in match])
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


async def call_patch(db, body, lesson_id=LESSON):
    a, b = patched(db)
    with a, b:
        return await mod.patch_course_lesson(lesson_id, mod.LessonFlagsPatch(**body), "Bearer x")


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
    assert db.selects == [] and db.updates == []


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


# ── patch ────────────────────────────────────────────────────────────────


def test_patch_body_takes_only_the_two_flags():
    with pytest.raises(ValidationError):
        mod.LessonFlagsPatch(title="đổi tên")
    with pytest.raises(ValidationError):
        mod.LessonFlagsPatch(is_published=True, lesson_no=9)
    assert set(mod.LessonFlagsPatch.model_fields) == {"is_published", "is_preview"}


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [{}, {"is_published": None}])
async def test_empty_or_null_patch_is_400(body):
    db = FakeDb(lessons=[lesson()])
    a, b = patched(db)
    with a, b, pytest.raises(HTTPException) as exc:
        await mod.patch_course_lesson(LESSON, mod.LessonFlagsPatch(**body), "Bearer x")
    assert exc.value.status_code == 400 and db.updates == []


@pytest.mark.asyncio
async def test_publish_then_preview_updates_and_audits_each_change():
    db = FakeDb(lessons=[lesson()])
    out = await call_patch(db, {"is_published": True})
    assert out["is_published"] is True and out["is_preview"] is False and out["changed"] and out["audit_logged"]
    out = await call_patch(db, {"is_preview": True})
    assert out["is_preview"] is True
    audit = db.tables["governance_audit"]
    assert len(audit) == 2 and all(r["action"] == "course_lesson_flags" and r["admin_id"] == ADMIN["id"] for r in audit)
    detail = json.loads(audit[1]["detail"])
    assert detail == {"lesson_id": LESSON,
                      "old": {"is_published": True, "is_preview": False},
                      "new": {"is_published": True, "is_preview": True}}


@pytest.mark.asyncio
async def test_preview_on_an_unpublished_lesson_is_409_and_changes_nothing():
    db = FakeDb(lessons=[lesson()])
    with pytest.raises(HTTPException) as exc:
        await call_patch(db, {"is_preview": True})
    assert exc.value.status_code == 409 and exc.value.detail["code"] == "preview_requires_published"
    assert db.updates == [] and db.tables["governance_audit"] == []
    with pytest.raises(HTTPException) as exc:  # publishing off and preview on in one call is the same conflict
        await call_patch(FakeDb(lessons=[lesson(is_published=True)]), {"is_published": False, "is_preview": True})
    assert exc.value.status_code == 409


@pytest.mark.asyncio
async def test_unpublishing_also_turns_preview_off():
    db = FakeDb(lessons=[lesson(is_published=True, is_preview=True)])
    out = await call_patch(db, {"is_published": False})
    assert (out["is_published"], out["is_preview"]) == (False, False)
    assert db.updates[0][0] == {"is_published": False, "is_preview": False}


@pytest.mark.asyncio
async def test_noop_patch_writes_neither_row_nor_audit():
    db = FakeDb(lessons=[lesson(is_published=True)])
    out = await call_patch(db, {"is_published": True})
    assert out["changed"] is False
    assert db.updates == [] and db.tables["governance_audit"] == []


@pytest.mark.asyncio
async def test_unknown_lesson_is_404():
    with pytest.raises(HTTPException) as exc:
        await call_patch(FakeDb(lessons=[]), {"is_published": True})
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_update_is_conditional_on_the_flags_that_were_read():
    db = FakeDb(lessons=[lesson()])
    await call_patch(db, {"is_published": True})
    _, eqs = db.updates[0]
    assert ("id", LESSON) in eqs and ("is_published", False) in eqs and ("is_preview", False) in eqs


@pytest.mark.asyncio
async def test_a_concurrent_change_is_409_not_an_overwrite():
    db = FakeDb(lessons=[lesson()])
    real_execute = _Q.execute

    def stale(self):  # another admin flips the flag between our read and our update
        if self.op == "update":
            self.db.tables["course_lessons"][0]["is_published"] = True
        return real_execute(self)

    with patch.object(_Q, "execute", stale), pytest.raises(HTTPException) as exc:
        await call_patch(db, {"is_published": True})
    assert exc.value.status_code == 409 and exc.value.detail["code"] == "lesson_changed"
    assert db.tables["governance_audit"] == []


@pytest.mark.asyncio
async def test_db_check_violation_is_409_not_500():
    db = FakeDb(lessons=[lesson(is_published=True)],
                update_raises=RuntimeError('violates check constraint "course_lessons_preview_published"'))
    with pytest.raises(HTTPException) as exc:
        await call_patch(db, {"is_preview": True})
    assert exc.value.status_code == 409 and exc.value.detail["code"] == "preview_requires_published"


@pytest.mark.asyncio
async def test_other_db_errors_are_500_without_leaking_the_message():
    db = FakeDb(lessons=[lesson()], update_raises=RuntimeError("connection secret=abc"))
    with pytest.raises(HTTPException) as exc:
        await call_patch(db, {"is_published": True})
    assert exc.value.status_code == 500 and "secret" not in str(exc.value.detail)


@pytest.mark.asyncio
async def test_failed_audit_write_is_reported_not_swallowed():
    db = FakeDb(lessons=[lesson()], audit_fails=True)
    out = await call_patch(db, {"is_published": True})
    assert out["changed"] is True and out["audit_logged"] is False
