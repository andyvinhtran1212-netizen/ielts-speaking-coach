"""routers/admin_course_lessons.py — lesson list and publish flags (COURSELESSON-0064 T28).

Backs the "Chương trình" card of `/admin/courses/[id]` (G09-T13), which only reads
the lesson list and flips two flags. Lessons themselves come from
`scripts/import_course_lessons.py`; this router never creates or deletes one.

``course_lessons`` has no client policy (migration 506): the backend reads and
writes it as service_role, after `require_admin`.

* `GET /admin/courses/{course_id}/lessons` — every lesson of the course in
  `lesson_no` order, published or not. It carries no `body_md` and never the
  `video_ref` (a private-host path stays server-side; the card needs neither).
* `PATCH /admin/course-lessons/{id}` — `{is_published?, is_preview?}` and nothing
  else (FR-048). Turning `is_published` off also turns `is_preview` off; turning
  `is_preview` on while the lesson is not published is a 409
  `preview_requires_published`. The database CHECK `course_lessons_preview_published`
  is the last line: a race that would break it is also a 409, never a 500.

Every effective change writes one `governance_audit` row (`course_lesson_flags`,
detail = lesson id and old → new flags) in the SAME database transaction as the
flag update (row locked with FOR UPDATE): if the audit insert fails, the flags
are not changed, and a committed change always has its audit row. This needs the
configured SQL engine (`routers.admin._db_engine`); without it the route is a
500, never a silent non-atomic write.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
from typing import Any

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, ConfigDict
from sqlalchemy import text

from database import supabase_admin
from routers.admin import _actor_id, require_admin

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin", tags=["admin", "course-lessons"])

# `body_md` and `video_ref` are deliberately not selected.
LIST_COLUMNS = (
    "id, course_id, stage_no, stage_title, lesson_no, lesson_code, title, summary, "
    "video_source, video_seconds, practice_bank_id, is_published, is_preview, updated_at"
)


class LessonFlagsPatch(BaseModel):
    model_config = ConfigDict(extra="forbid")

    is_published: bool | None = None
    is_preview: bool | None = None


def _preview_requires_published() -> HTTPException:
    return HTTPException(409, {
        "code": "preview_requires_published",
        "message": "Chỉ bài đã xuất bản mới được bật xem thử.",
    })


def _list_lessons(course_id: str) -> list[dict]:
    try:
        course = (supabase_admin.table("courses").select("id").eq("id", course_id).limit(1).execute().data) or []
        if not course:
            raise HTTPException(404, "Không tìm thấy khoá")
        return (supabase_admin.table("course_lessons").select(LIST_COLUMNS)
                .eq("course_id", course_id).order("lesson_no").execute().data) or []
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        logger.error("[admin_course_lessons] list failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải chương trình. Vui lòng thử lại.") from None


_UUID_RE = re.compile(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

_SELECT_FOR_UPDATE = text(
    f"SELECT to_jsonb(t) FROM (SELECT {LIST_COLUMNS} FROM public.course_lessons "
    "WHERE id = CAST(:id AS uuid) FOR UPDATE) t")
_SELECT_ROW = text(
    f"SELECT to_jsonb(t) FROM (SELECT {LIST_COLUMNS} FROM public.course_lessons "
    "WHERE id = CAST(:id AS uuid)) t")
_UPDATE_FLAGS = text(
    "UPDATE public.course_lessons SET is_published = :is_published, is_preview = :is_preview "
    "WHERE id = CAST(:id AS uuid)")
_INSERT_AUDIT = text(
    "INSERT INTO public.governance_audit (action, admin_id, detail) "
    "VALUES ('course_lesson_flags', CAST(:admin_id AS uuid), :detail)")


def plan_flags(old: dict, updates: dict) -> dict:
    """The flags a PATCH would leave (FR-048); 409 when the request is impossible."""
    new = {**old, **updates}
    if updates.get("is_published") is False and updates.get("is_preview") is True:
        raise _preview_requires_published()  # the body contradicts itself
    if updates.get("is_published") is False:
        new["is_preview"] = False
    if new["is_preview"] and not new["is_published"]:
        raise _preview_requires_published()
    return new


def _json_row(value: Any) -> dict:
    return json.loads(value) if isinstance(value, str) else dict(value)


async def _patch_flags(admin: dict, lesson_id: str, updates: dict) -> dict[str, Any]:
    from routers import admin as admin_pkg

    if not _UUID_RE.match(lesson_id):
        raise HTTPException(404, "Không tìm thấy bài học")
    engine = admin_pkg._require_db_engine()
    try:
        async with engine.begin() as conn:
            found = (await conn.execute(_SELECT_FOR_UPDATE, {"id": lesson_id})).scalar_one_or_none()
            if found is None:
                raise HTTPException(404, "Không tìm thấy bài học")
            current = _json_row(found)
            old = {"is_published": current["is_published"], "is_preview": current["is_preview"]}
            new = plan_flags(old, updates)
            if new == old:
                return {**current, "audit_logged": False, "changed": False}
            await conn.execute(_UPDATE_FLAGS, {"id": lesson_id, **new})
            await conn.execute(_INSERT_AUDIT, {
                "admin_id": _actor_id(admin),
                "detail": json.dumps({"lesson_id": lesson_id, "old": old, "new": new},
                                     ensure_ascii=False, sort_keys=True),
            })
            row = _json_row((await conn.execute(_SELECT_ROW, {"id": lesson_id})).scalar_one())
        # Leaving the block commits the update and the audit row together.
        return {**row, "audit_logged": True, "changed": True}
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        if "course_lessons_preview_published" in str(exc):
            raise _preview_requires_published() from None
        logger.error("[admin_course_lessons] patch failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi cập nhật bài học. Vui lòng thử lại.") from None


@router.get("/courses/{course_id}/lessons")
async def list_course_lessons(course_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    await require_admin(authorization)
    if not _UUID_RE.match(course_id):
        raise HTTPException(404, "Không tìm thấy khoá")
    return {"lessons": await asyncio.to_thread(_list_lessons, course_id)}


@router.patch("/course-lessons/{lesson_id}")
async def patch_course_lesson(
    lesson_id: str,
    body: LessonFlagsPatch,
    authorization: str | None = Header(default=None),
) -> dict[str, Any]:
    admin = await require_admin(authorization)
    updates = body.model_dump(exclude_unset=True)
    if not updates or any(v is None for v in updates.values()):
        raise HTTPException(400, "Cần ít nhất một trường is_published hoặc is_preview (true/false)")
    return await _patch_flags(admin, lesson_id, updates)
