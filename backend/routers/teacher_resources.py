"""Teacher resource library, viewer side (TEACHERKIT-0111).

* ``GET  /api/teacher-resources``                         — published packages.
* ``POST /api/teacher-resources/{id}/files/{kind}/open``  — sign, log, then return the URL.

404 while ``TEACHER_RESOURCES_ENABLED`` is off. The caller needs an open access
row, or admin privilege; the instructor role alone gives nothing. Both routes
are exempt from the activation gate, so an account that never redeemed a code can
use a grant; the gate still refuses an account waiting to be deleted (FR-002).
"""

from __future__ import annotations

import asyncio
import logging
from typing import Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel

from database import supabase_admin
from routers.auth import get_supabase_user
from services import staff_guard, teacher_resources as kits
from services.staff_security import account_suspended_exception

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/teacher-resources", tags=["teacher-resources"],
                   dependencies=[Depends(kits.require_enabled)])

FileKind = Literal["slides_pptx", "slides_pdf", "handout_pdf", "teacher_pdf"]


def _unavailable() -> HTTPException:
    """A new object each time: a shared one keeps every raise's frames alive."""
    return HTTPException(503, "Kho học liệu đang gặp lỗi. Thử lại sau ít phút.")


class ResourceFile(BaseModel):
    kind: FileKind
    filename: str
    size_bytes: int


class TeacherResource(BaseModel):
    id: str
    title: str
    skill: str
    target_band: float
    minutes: int
    summary: str
    teaching_idea: Optional[str]
    source_kind: str
    source_note: Optional[str]
    published_at: Optional[str]
    files: list[ResourceFile]


class TeacherResourceList(BaseModel):
    items: list[TeacherResource]


class OpenRequest(BaseModel):
    mode: Literal["view", "download"]


class OpenedFile(BaseModel):
    url: str
    expires_in: int


def _shape(row: dict) -> dict:
    order = list(kits.KINDS)
    files = sorted(row.get("teacher_resource_files") or [], key=lambda f: order.index(f["kind"]))
    return {**row, "files": files}


def _require_view(user: dict, authorization: str | None) -> str:
    """The caller's id, or 403. Blocking; each route calls it in a thread."""
    try:
        suspended = kits.is_suspended(user["id"])
        allowed = not suspended and kits.has_access(user["id"])
    except Exception as exc:  # noqa: BLE001 - fail closed (FR-003)
        logger.error("[teacher_resources] access read failed error=%s", type(exc).__name__)
        raise _unavailable() from exc
    if suspended:
        raise account_suspended_exception(403)
    if not allowed and not staff_guard.holds_admin_privilege(user, authorization, db=supabase_admin):
        raise HTTPException(403, "Tài khoản này chưa có quyền xem kho học liệu, hoặc quyền đã hết hạn.")
    return user["id"]


def _published() -> list[dict]:
    return kits.paged(lambda: supabase_admin.table("teacher_resources").select(kits.PUBLIC_COLUMNS)
                      .eq("published", True).order("published_at", desc=True).order("id"))


@router.get("", response_model=TeacherResourceList)
async def list_teacher_resources(response: Response, authorization: str | None = Header(default=None)):
    user = await get_supabase_user(authorization)
    await asyncio.to_thread(_require_view, user, authorization)
    try:
        rows = await asyncio.to_thread(_published)
    except Exception as exc:  # noqa: BLE001
        logger.error("[teacher_resources] list failed error=%s", type(exc).__name__)
        raise _unavailable() from exc
    response.headers["Cache-Control"] = "private, no-store"
    return {"items": [_shape(row) for row in rows]}


@router.post("/{resource_id}/files/{kind}/open", response_model=OpenedFile)
async def open_teacher_resource_file(resource_id: UUID, kind: FileKind, body: OpenRequest, response: Response,
                                     authorization: str | None = Header(default=None)):
    user = await get_supabase_user(authorization)
    user_id = await asyncio.to_thread(_require_view, user, authorization)
    if body.mode == "view" and kits.KINDS[kind][0] != kits.PDF_MIME:
        raise HTTPException(422, "Tệp PowerPoint chỉ tải về được, không xem trên trình duyệt.")
    try:
        url = await asyncio.to_thread(kits.open_file, user_id, str(resource_id), kind, body.mode)
    except Exception as exc:  # noqa: BLE001 - no URL without its log row (FR-007)
        logger.error("[teacher_resources] open failed resource=%s kind=%s error=%s",
                     resource_id, kind, type(exc).__name__)
        raise _unavailable() from exc
    if url is None:
        raise HTTPException(404, "Không tìm thấy tệp này.")
    response.headers["Cache-Control"] = "private, no-store"
    return {"url": url, "expires_in": kits.SIGNED_URL_SECONDS}
