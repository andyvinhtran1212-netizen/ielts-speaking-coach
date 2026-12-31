"""Teacher resource library, admin side (TEACHERKIT-0111).

Packages, files, publishing, view access and the open log. 404 while
``TEACHER_RESOURCES_ENABLED`` is off; every route then awaits ``require_admin``
first. Every change writes one ``governance_audit`` row and reports
``audit_logged: false`` when that write fails.
"""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Annotated, Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Depends, File, Header, HTTPException, Query, UploadFile
from pydantic import AwareDatetime, BaseModel, ConfigDict, StringConstraints, Field

from database import supabase_admin
from routers.admin import _actor_id, require_admin
from routers.teacher_resources import FileKind
from services import storage_limits, teacher_resources as kits
from services.enrollment_orders import user_ids_by_email

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin/teacher-resources", tags=["admin-teacher-resources"],
                   dependencies=[Depends(kits.require_enabled)])

OPENS_PAGE = 100

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=120)]


def _not_found() -> HTTPException:
    """A new object each time: a shared one keeps every raise's frames alive."""
    return HTTPException(404, "Không tìm thấy gói này.")


def _text(limit: int):
    return Annotated[str, StringConstraints(strip_whitespace=True, max_length=limit)]


class PackageCreate(BaseModel):
    title: Title


class PackageEdit(BaseModel):
    """Only the fields sent are changed; ``null`` or blank clears a draft field."""

    title: Optional[Title] = None
    skill: Optional[Literal["speaking", "writing", "reading", "listening"]] = None
    target_band: Optional[float] = Field(default=None, ge=4, le=9, multiple_of=0.5)
    minutes: Optional[int] = Field(default=None, ge=15, le=240)
    summary: Optional[_text(300)] = None
    teaching_idea: Optional[_text(4000)] = None
    source_kind: Optional[Literal["self_written", "permitted", "page_reference"]] = None
    source_note: Optional[_text(500)] = None
    internal_note: Optional[_text(2000)] = None


class MissingItem(BaseModel):
    code: str
    label: str


class AdminResourceFile(BaseModel):
    kind: FileKind
    filename: str
    size_bytes: int
    uploaded_at: str


class AdminTeacherResource(BaseModel):
    id: str
    title: str
    skill: Optional[str]
    target_band: Optional[float]
    minutes: Optional[int]
    summary: Optional[str]
    teaching_idea: Optional[str]
    source_kind: Optional[str]
    source_note: Optional[str]
    internal_note: Optional[str]
    published: bool
    published_at: Optional[str]
    created_at: str
    updated_at: str
    files: list[AdminResourceFile]
    missing: list[MissingItem]


class AdminTeacherResourceList(BaseModel):
    items: list[AdminTeacherResource]


class PackageChanged(BaseModel):
    item: AdminTeacherResource
    audit_logged: bool


class PackagePublish(BaseModel):
    published: bool


class AccessRow(BaseModel):
    user_id: str
    email: Optional[str]
    display_name: Optional[str]
    source: Literal["manual", "rental"]
    state: Literal["active", "expired", "revoked"]
    granted_at: str
    expires_at: Optional[str]
    revoked_at: Optional[str]


class AccessList(BaseModel):
    items: list[AccessRow]


class AccessGrant(BaseModel):
    """Always a manual grant; a ``source`` sent by the browser is refused (FR-014)."""

    model_config = ConfigDict(extra="forbid")

    email: _text(320)
    expires_at: Optional[AwareDatetime] = None


class AccessRevoke(BaseModel):
    user_id: UUID


class AccessChanged(BaseModel):
    user_id: str
    audit_logged: bool


class OpenRow(BaseModel):
    id: int
    user_id: str
    email: Optional[str]
    display_name: Optional[str]
    resource_id: str
    resource_title: Optional[str]
    kind: str
    mode: str
    filename: str
    sha256: str
    opened_at: str


class OpenList(BaseModel):
    items: list[OpenRow]
    next_before: Optional[int]


def _audit(admin: dict, action: str, detail: dict) -> bool:
    try:
        supabase_admin.table("governance_audit").insert({
            "action": f"teacher_resource.{action}",
            "admin_id": _actor_id(admin),
            "detail": json.dumps(detail, ensure_ascii=False, sort_keys=True),
        }).execute()
        return True
    except Exception:  # noqa: BLE001
        logger.exception("[admin_teacher_resources] audit write failed action=%s", action)
        return False


def _shape(row: dict) -> dict:
    order = list(kits.KINDS)
    files = sorted(row.get("teacher_resource_files") or [], key=lambda f: order.index(f["kind"]))
    return {**row, "files": files, "missing": kits.missing_items(row)}


def _changed(admin: dict, resource_id: str, action: str, detail: dict) -> dict:
    """Audit, then answer with the row as the database now holds it."""
    logged = _audit(admin, action, {"resource_id": resource_id, **detail})
    row = kits.get_package(resource_id)
    if row is None:
        raise _not_found()
    return {"item": _shape(row), "audit_logged": logged}


def _incomplete(missing: list[dict]) -> HTTPException:
    return HTTPException(409, {
        "code": "incomplete",
        "message": "Gói còn thiếu: " + ", ".join(m["label"] for m in missing) + ".",
        "missing": missing,
    })


def _update(resource_id: str, values: dict) -> None:
    try:
        rows = (supabase_admin.table("teacher_resources").update({**values, "updated_at": kits.now().isoformat()})
                .eq("id", resource_id).execute().data)
    except Exception as exc:
        # The DB CHECK settles an edit racing a publish.
        if "teacher_resources_published_complete" in str(exc):
            raise HTTPException(409, {"code": "conflict", "message": "Gói vừa được người khác sửa. Tải lại rồi thử lại.",
                                      "missing": []}) from exc
        raise
    if not rows:
        raise _not_found()


# ── Packages ─────────────────────────────────────────────────────────────────


@router.get("", response_model=AdminTeacherResourceList)
async def list_packages(authorization: str | None = Header(default=None)):
    await require_admin(authorization)

    def run():
        return kits.paged(lambda: supabase_admin.table("teacher_resources").select(kits.ADMIN_COLUMNS)
                          .order("updated_at", desc=True).order("id"))

    return {"items": [_shape(row) for row in await asyncio.to_thread(run)]}


@router.post("", response_model=PackageChanged, status_code=201)
async def create_package(body: PackageCreate, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)

    def run():
        row = supabase_admin.table("teacher_resources").insert(
            {"title": body.title, "created_by": _actor_id(admin)}).execute().data[0]
        return _changed(admin, str(row["id"]), "create", {"title": body.title})

    return await asyncio.to_thread(run)


@router.get("/access", response_model=AccessList)
async def list_access(authorization: str | None = Header(default=None)):
    await require_admin(authorization)

    def run():
        rows = kits.paged(lambda: supabase_admin.table("teacher_resource_access")
                          .select("user_id, source, granted_at, expires_at, revoked_at, "
                                  "users!teacher_resource_access_user_id_fkey(email, display_name)")
                          .order("granted_at", desc=True).order("user_id").order("source"))
        at = kits.now()
        return {"items": [{**row, **_person(row), "state": kits.access_state(row, at)} for row in rows]}

    return await asyncio.to_thread(run)


@router.post("/access", response_model=AccessChanged)
async def grant_access(body: AccessGrant, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    if body.expires_at is not None and body.expires_at <= kits.now():
        raise HTTPException(422, "Hạn xem phải ở tương lai.")

    def run():
        ids = user_ids_by_email(body.email, db=supabase_admin)
        if not ids:
            raise HTTPException(404, "Chưa có tài khoản nào dùng email này. Nhờ giáo viên đăng ký trước.")
        if len(ids) > 1:
            raise HTTPException(409, "Có nhiều tài khoản dùng email này. Kiểm tra lại ở trang Người dùng.")
        expires = body.expires_at.isoformat() if body.expires_at else None
        supabase_admin.table("teacher_resource_access").upsert({
            "user_id": ids[0], "source": "manual", "expires_at": expires,
            "granted_by": _actor_id(admin), "granted_at": kits.now().isoformat(),
            "revoked_by": None, "revoked_at": None,
        }, on_conflict="user_id,source").execute()
        return {"user_id": ids[0],
                "audit_logged": _audit(admin, "access_grant", {"user_id": ids[0], "expires_at": expires})}

    return await asyncio.to_thread(run)


@router.post("/access/revoke", response_model=AccessChanged)
async def revoke_access(body: AccessRevoke, authorization: str | None = Header(default=None)):
    """Closes the manual grant only; a rental grant follows its own package (FR-004)."""
    admin = await require_admin(authorization)

    def run():
        user_id = str(body.user_id)
        rows = (supabase_admin.table("teacher_resource_access").update(
            {"revoked_at": kits.now().isoformat(), "revoked_by": _actor_id(admin)})
                .eq("user_id", user_id).eq("source", "manual").is_("revoked_at", "null").execute().data)
        if not rows:
            raise HTTPException(404, "Người này không có quyền cấp tay nào đang mở.")
        return {"user_id": user_id, "audit_logged": _audit(admin, "access_revoke", {"user_id": user_id})}

    return await asyncio.to_thread(run)


@router.get("/opens", response_model=OpenList)
async def list_opens(before: Optional[int] = Query(default=None, ge=1),
                     authorization: str | None = Header(default=None)):
    await require_admin(authorization)

    def run():
        query = supabase_admin.table("teacher_resource_opens").select(
            "id, user_id, resource_id, kind, mode, filename, sha256, opened_at, "
            "users(email, display_name), teacher_resources(title)")
        if before is not None:
            query = query.lt("id", before)
        rows = query.order("id", desc=True).limit(OPENS_PAGE + 1).execute().data or []
        items = [{**row, **_person(row), "resource_title": (row.get("teacher_resources") or {}).get("title")}
                 for row in rows[:OPENS_PAGE]]
        return {"items": items, "next_before": items[-1]["id"] if len(rows) > OPENS_PAGE else None}

    return await asyncio.to_thread(run)


def _person(row: dict) -> dict:
    user = row.get("users") or {}
    return {"email": user.get("email"), "display_name": user.get("display_name")}


@router.patch("/{resource_id}", response_model=PackageChanged)
async def edit_package(resource_id: UUID, body: PackageEdit, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    # Blank text is "not filled in", the same as null, for every reader.
    values = {k: (v if v != "" else None) for k, v in body.model_dump(exclude_unset=True).items()}
    if not values:
        raise HTTPException(422, "Không có thay đổi nào.")
    if "title" in values and values["title"] is None:
        raise HTTPException(422, "Gói phải có tên.")

    def run():
        package = kits.get_package(str(resource_id))
        if package is None:
            raise _not_found()
        if package["published"] and (missing := kits.missing_items({**package, **values})):
            raise _incomplete(missing)
        _update(str(resource_id), values)
        return _changed(admin, str(resource_id), "edit", {"fields": sorted(values)})

    return await asyncio.to_thread(run)


@router.post("/{resource_id}/files/{kind}", response_model=PackageChanged)
async def upload_file(resource_id: UUID, kind: FileKind, file: UploadFile = File(...),
                      authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    cap = kits.size_cap(kind)
    data = await storage_limits.aread_upload_capped(
        file, cap, lambda size: storage_limits.upload_error(kits.BUCKET, 413, size=size, max_bytes=cap))

    def run():
        if problem := kits.file_problem(kind, data):
            raise HTTPException(422, problem)
        if kits.get_package(str(resource_id), "id") is None:
            raise _not_found()
        stored = kits.store_file(str(resource_id), kind, file.filename, data, _actor_id(admin))
        return _changed(admin, str(resource_id), "file",
                        {"kind": kind, "filename": stored["filename"], "sha256": stored["sha256"]})

    return await asyncio.to_thread(run)


@router.post("/{resource_id}/publish", response_model=PackageChanged)
async def publish_package(resource_id: UUID, body: PackagePublish, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)

    def run():
        package = kits.get_package(str(resource_id))
        if package is None:
            raise _not_found()
        if body.published and (missing := kits.missing_items(package)):
            raise _incomplete(missing)
        values: dict = {"published": body.published}
        if body.published and not package["published"]:
            values["published_at"] = kits.now().isoformat()
        _update(str(resource_id), values)
        return _changed(admin, str(resource_id), "publish" if body.published else "unpublish", {})

    return await asyncio.to_thread(run)
