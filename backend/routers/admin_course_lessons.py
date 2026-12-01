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

Every change writes one `governance_audit` row (`course_lesson_flags`, detail =
lesson id and old → new flags). Same contract as `admin_library._audit`: a failed
audit write is logged and reported as `audit_logged: false`, not swallowed.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

from fastapi import APIRouter, Header, HTTPException
from pydantic import BaseModel, ConfigDict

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


def _audit(admin: dict, lesson_id: str, old: dict, new: dict) -> bool:
    try:
        supabase_admin.table("governance_audit").insert({
            "action": "course_lesson_flags",
            "admin_id": _actor_id(admin),
            "detail": json.dumps({"lesson_id": lesson_id, "old": old, "new": new},
                                 ensure_ascii=False, sort_keys=True),
        }).execute()
        return True
    except Exception:  # noqa: BLE001
        logger.exception("[admin_course_lessons] audit write failed lesson=%s", lesson_id)
        return False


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


def _patch_flags(admin: dict, lesson_id: str, updates: dict) -> dict[str, Any]:
    try:
        rows = (supabase_admin.table("course_lessons").select(LIST_COLUMNS)
                .eq("id", lesson_id).limit(1).execute().data) or []
    except Exception as exc:  # noqa: BLE001
        logger.error("[admin_course_lessons] read failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi tải bài học. Vui lòng thử lại.") from None
    if not rows:
        raise HTTPException(404, "Không tìm thấy bài học")
    current = rows[0]
    old = {"is_published": current["is_published"], "is_preview": current["is_preview"]}

    new = dict(old)
    new.update(updates)
    if updates.get("is_published") is False and updates.get("is_preview") is True:
        raise _preview_requires_published()  # the body contradicts itself
    if updates.get("is_published") is False:
        new["is_preview"] = False
    if new["is_preview"] and not new["is_published"]:
        raise _preview_requires_published()

    if new == old:
        return {**current, "audit_logged": True, "changed": False}

    try:
        # The old flags are in the WHERE clause: a concurrent change makes this
        # match nothing (409) instead of overwriting it.
        result = (supabase_admin.table("course_lessons").update(new)
                  .eq("id", lesson_id)
                  .eq("is_published", old["is_published"])
                  .eq("is_preview", old["is_preview"]).execute())
    except Exception as exc:  # noqa: BLE001
        if "course_lessons_preview_published" in str(exc):
            raise _preview_requires_published() from None
        logger.error("[admin_course_lessons] update failed: %s", exc, exc_info=True)
        raise HTTPException(500, "Lỗi khi cập nhật bài học. Vui lòng thử lại.") from None
    if not result.data:
        raise HTTPException(409, {"code": "lesson_changed",
                                  "message": "Bài học vừa được đổi ở nơi khác. Tải lại rồi thử lại."})

    audited = _audit(admin, lesson_id, old, new)
    return {**current, **new, "audit_logged": audited, "changed": True}


@router.get("/courses/{course_id}/lessons")
async def list_course_lessons(course_id: str, authorization: str | None = Header(default=None)) -> dict[str, Any]:
    await require_admin(authorization)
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
    return await asyncio.to_thread(_patch_flags, admin, lesson_id, updates)
