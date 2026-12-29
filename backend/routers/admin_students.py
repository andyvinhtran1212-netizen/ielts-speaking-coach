"""routers/admin_students.py — Admin endpoints for Writing Coach student management.

Sprint W2: student CRUD + bulk CSV import. STUDENTARCHIVE-0029: DELETE archives
the learner (migration 326 `fn_archive_student`) and deletes no row; POST
`/{id}/restore` undoes it. A true erase is not reachable from these routes.

Auth pattern: each endpoint calls `await require_admin(authorization)`
inline, matching routers/admin.py.
"""

from __future__ import annotations

import asyncio
import threading
from typing import Optional
from uuid import UUID

from fastapi import APIRouter, File, Header, HTTPException, Query, UploadFile, status
from pydantic import BaseModel, Field

from models.admin_students import AdminStudentDirectoryRowOut
from database import supabase_admin
from routers.admin import require_admin
from services import student_service, test_data_visibility
from services.class_assignment_service import safe_backfill_late_joiner


router = APIRouter(
    prefix="/admin/students",
    tags=["admin-students"],
)


# ── Request bodies ────────────────────────────────────────────────────

class CreateStudentRequest(BaseModel):
    student_code: str = Field(..., min_length=1, max_length=64)
    full_name:    str = Field(..., min_length=1, max_length=255)
    target_band:  Optional[float] = Field(default=None, ge=0, le=9)
    target_date:  Optional[str]   = None  # ISO date string; DB validates
    persona_notes: Optional[str]  = None
    current_band_estimate: Optional[float] = Field(default=None, ge=0, le=9)
    # Sprint 18.1 — "Convert thành học viên": link this roster row to an EXISTING
    # auth user directly (instead of waiting for activation to set user_id). When
    # omitted, behaviour is unchanged (user_id NULL until activation).
    user_id: Optional[str] = None


class UpdateStudentRequest(BaseModel):
    student_code: Optional[str]   = Field(default=None, min_length=1, max_length=64)
    full_name:    Optional[str]   = Field(default=None, min_length=1, max_length=255)
    target_band:  Optional[float] = Field(default=None, ge=0, le=9)
    target_date:  Optional[str]   = None
    persona_notes: Optional[str]  = None
    current_band_estimate: Optional[float] = Field(default=None, ge=0, le=9)


# In-process lock only: serializes student creation and CSV imports within a
# single worker process so concurrent duplicate user_id pre-checks cannot race
# (same single-process caveat as Mục 827). Cross-worker uniqueness on
# student_code is enforced by the database UNIQUE constraint.
_STUDENT_WRITE_LOCK = threading.Lock()


# ── Endpoints ─────────────────────────────────────────────────────────

@router.post("", status_code=status.HTTP_201_CREATED)
async def create_student(
    body: CreateStudentRequest,
    authorization: str | None = Header(None),
):
    """Create student profile. Returns the inserted row."""
    admin = await require_admin(authorization)
    data = body.model_dump(exclude_none=True)

    def _create():
        with _STUDENT_WRITE_LOCK:
            return student_service.create_student(data=data, admin_id=admin["id"])

    return await asyncio.to_thread(_create)


@router.post("/import")
async def import_students_csv(
    file: UploadFile = File(..., description="UTF-8 CSV with student_code, full_name (required)"),
    authorization: str | None = Header(None),
):
    """Bulk import via CSV. Returns {imported, errors}."""
    admin = await require_admin(authorization)

    raw = await file.read()
    try:
        csv_content = raw.decode("utf-8-sig")  # Excel starts the file with a BOM
    except UnicodeDecodeError:
        raise HTTPException(
            400, "Tệp chưa đúng bảng mã. Trong Excel chọn Lưu thành, kiểu CSV UTF-8.")

    def _import():
        with _STUDENT_WRITE_LOCK:
            return student_service.bulk_import_students(
                csv_content=csv_content,
                admin_id=admin["id"],
            )

    return await asyncio.to_thread(_import)


@router.get("", response_model=list[AdminStudentDirectoryRowOut])
async def list_students(
    search: Optional[str] = Query(default=None, max_length=128),
    limit:  int           = Query(default=50, ge=1, le=200),
    offset: int           = Query(default=0, ge=0),
    include_archived: bool = Query(default=False),
    authorization: str | None = Header(None),
):
    """List students; optional case-insensitive substring filter on
    student_code or full_name. Archived learners are listed only with
    ``include_archived=true``."""
    admin = await require_admin(authorization)
    return await asyncio.to_thread(
        _list_students_sync,
        admin,
        search=search,
        limit=limit,
        offset=offset,
        include_archived=include_archived,
    )


def _list_students_sync(
    admin: dict,
    *,
    search: Optional[str],
    limit: int,
    offset: int,
    include_archived: bool,
) -> list[dict]:
    hidden = {}
    if test_data_visibility.hide_for(email=admin.get("email"), is_admin=True):
        # Staging test data (TASK B2); excluded in SQL so pages stay full.
        hidden["exclude_ids"] = test_data_visibility.hidden_student_ids()
    return student_service.list_students(
        search=search, limit=limit, offset=offset, include_archived=include_archived,
        **hidden)


@router.get("/{student_id}")
async def get_student(
    student_id: UUID,
    authorization: str | None = Header(None),
):
    """Get student + recent essay history (up to 50)."""
    await require_admin(authorization)
    return await asyncio.to_thread(student_service.get_student_with_history, str(student_id))


@router.patch("/{student_id}")
async def update_student(
    student_id: UUID,
    body: UpdateStudentRequest,
    authorization: str | None = Header(None),
):
    """Update student profile. Empty body → 400.

    ``exclude_unset`` is intentional: optional profile fields can be cleared by
    sending JSON ``null``. Required identity fields may be omitted, but may not
    be explicitly cleared.
    """
    await require_admin(authorization)
    data = body.model_dump(exclude_unset=True)
    for required_field in ("student_code", "full_name"):
        if required_field in data and data[required_field] is None:
            raise HTTPException(422, f"{required_field} cannot be null")
    return await asyncio.to_thread(student_service.update_student, student_id=str(student_id), data=data)


@router.delete("/{student_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_student(
    student_id: UUID,
    reason: Optional[str] = Query(default=None, max_length=500),
    deactivate_account: bool = Query(default=False),
    authorization: str | None = Header(None),
):
    """Archive the learner (STUDENTARCHIVE-0029); no row is deleted.

    Ends every active class membership, optionally locks the linked account
    (``deactivate_account=true``) and writes an audit row. Idempotent: a repeat
    returns 204 without a second audit row. Unknown id → 404.
    """
    admin = await require_admin(authorization)
    await asyncio.to_thread(
        student_service.archive_student,
        student_id=str(student_id), actor_id=admin["id"],
        reason=(reason or "").strip() or None,
        deactivate_account=deactivate_account,
    )


class RestoreStudentRequest(BaseModel):
    reason: Optional[str] = Field(default=None, max_length=500)
    reactivate_account: bool = False


@router.post("/{student_id}/restore")
async def restore_student(
    student_id: UUID,
    body: Optional[RestoreStudentRequest] = None,
    authorization: str | None = Header(None),
):
    """Restore an archived learner and the class memberships the archive ended.

    409 ``not_archived`` when the learner is not archived; 404 when unknown.
    """
    admin = await require_admin(authorization)
    body = body or RestoreStudentRequest()
    result = await asyncio.to_thread(
        student_service.restore_student,
        student_id=str(student_id), actor_id=admin["id"],
        reason=(body.reason or "").strip() or None,
        reactivate_account=body.reactivate_account,
    )
    # Work given while the learner was archived skipped them. The restore has
    # already committed, so a failed backfill is reported, never raised.
    totals = {"backfilled": 0, "backfill_failed": False, "backfill_partial": False}
    for cohort_id in result.get("restored_cohort_ids") or []:
        outcome = await safe_backfill_late_joiner(supabase_admin, str(cohort_id), [str(student_id)])
        totals["backfilled"] += outcome["backfilled"]
        totals["backfill_failed"] = totals["backfill_failed"] or outcome["backfill_failed"]
        totals["backfill_partial"] = totals["backfill_partial"] or outcome["backfill_partial"]
    return {**result, **totals}
