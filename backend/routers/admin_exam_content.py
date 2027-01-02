"""routers/admin_exam_content.py — màn "Đề kỳ thi" (Đợt 3).

One screen across all three libraries: which papers exist, what course level
they target, which classes they are meant for. The question is asked ACROSS
reading/listening/writing, so it gets its own router rather than three separate
per-library additions.

Admin-only throughout — nothing here is ever student-facing.
"""
from __future__ import annotations

import asyncio
from typing import Literal, Optional
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel, Field

from routers.admin import require_admin
from services import exam_content_service as svc
from services import listening_blackeye as blackeye
from services.errors import safe_error
from starlette.concurrency import run_in_threadpool


async def _guard_listening(kind, content_id):
    if kind == "listening":
        await run_in_threadpool(blackeye.guard_generic_target, svc.supabase_admin,
                                test_id=str(content_id), denied_status=503)

router = APIRouter(prefix="/admin/exam-content", tags=["admin-exam-content"])


class LevelBody(BaseModel):
    # Optional so the admin can CLEAR a level; "" is normalised to NULL by the
    # service. No pattern: the values are the centre's own course ladder and a
    # whitelist here would need a code change per new course.
    course_level: Optional[str] = Field(None, max_length=40)


class CohortsBody(BaseModel):
    # The FULL intended set — the screen shows every tick, so what it sends is
    # the state, not a delta.
    cohort_ids: list[str] = Field(default_factory=list, max_length=200)


class PublicOverlapReference(BaseModel):
    mock_exam_id: UUID
    paper_revision: int = Field(ge=0)
    dependency_revision: str = Field(min_length=1, max_length=128)


class PublicOverlapDecision(BaseModel):
    reason: str = Field(min_length=1, max_length=2000)
    paper_revision: int = Field(ge=0)
    references: list[PublicOverlapReference] = Field(min_length=1, max_length=200)


class VisibilityBody(BaseModel):
    is_public: bool
    expected_revision: int | None = Field(default=None, ge=0)
    overlap: PublicOverlapDecision | None = None


class StatusBody(BaseModel):
    status: str = Field(min_length=1, max_length=20)
    expected_revision: int | None = Field(default=None, ge=0)


class RestorePolicyBody(BaseModel):
    snapshot_id: UUID
    expected_revision: int = Field(ge=0)


class PaperPolicyReceipt(BaseModel):
    id: str
    policy_revision: int | None = None
    status: str | None = None
    is_public: bool | None = None


class PaperPolicyDependency(BaseModel):
    type: str
    id: str
    reason: str
    mock_exam_id: str | None = None
    code: str | None = None
    title: str | None = None
    paper_revision: int | None = None
    dependency_revision: str | None = None


class PaperPolicyInspection(BaseModel):
    id: UUID
    kind: Literal["reading", "listening"]
    policy_revision: int
    paper_revision: int
    policy: dict
    dependencies: list[PaperPolicyDependency]
    protected_references: list[PublicOverlapReference]
    restore_snapshots: list[dict]


ExamContentKind = Literal["reading", "listening", "writing"]
ExamContentStatus = Literal["draft", "published", "archived"]


class ExamContentMockReference(BaseModel):
    id: str
    code: str | None
    title: str | None
    status: ExamContentStatus | None


class ExamContentItem(BaseModel):
    """Canonical cross-library row returned to the admin catalog."""

    kind: ExamContentKind
    id: str
    code: str | None
    title: str | None
    status: ExamContentStatus
    exam_only: bool
    is_public: bool
    public_practice_enabled: bool
    web_explanation_mode: str | None
    course_level: str | None
    cohort_ids: list[str]
    mock_exams: list[ExamContentMockReference]
    publish_ready: bool
    readiness_reason: str | None
    web_explanation_count: int | None = Field(default=None, ge=0)
    web_explanation_ready_count: int | None = Field(default=None, ge=0)
    web_explanation_ready: bool | None = None
    web_explanation_state: Literal[
        "none", "incomplete", "blocked", "ready", "unknown"
    ] | None = None


class ExamContentListResponse(BaseModel):
    items: list[ExamContentItem]
    total: int = Field(ge=0)
    failed_kinds: list[ExamContentKind]
    levels: list[str]


class ExamContentPageResponse(ExamContentListResponse):
    total_complete: bool
    levels_complete: bool
    failed_level_kinds: list[ExamContentKind]


@router.get("", response_model=ExamContentListResponse)
async def list_exam_content(
    kind: Optional[str] = Query(default=None),
    course_level: Optional[str] = Query(default=None),
    cohort_id: Optional[str] = Query(default=None),
    exam_only: Optional[bool] = Query(default=None),
    is_public: Optional[bool] = Query(default=None),
    authorization: str | None = Header(default=None),
):
    """Papers across all three libraries with level + classes, filterable."""
    await require_admin(authorization)

    def _list_exam_content_sync():
        try:
            res = svc.list_exam_content(
                kind, course_level, cohort_id, exam_only, is_public,
                q=None, attention=None, limit=None, offset=0,
            )
            return {
                "items":  res["items"],
                "total": res["total"],
                # Named so the screen can say "Listening không tải được" instead of
                # rendering an empty library as if it were genuinely empty.
                "failed_kinds": res["failed_kinds"],
                "levels": svc.known_course_levels(),
            }
        except svc.UnknownKindError as e:
            raise HTTPException(422, str(e))
        except ValueError as e:
            raise HTTPException(422, str(e))

    return await asyncio.to_thread(_list_exam_content_sync)


@router.get("/page", response_model=ExamContentPageResponse)
async def list_exam_content_page(
    kind: Optional[str] = Query(default=None),
    course_level: Optional[str] = Query(default=None),
    cohort_id: Optional[str] = Query(default=None),
    exam_only: Optional[bool] = Query(default=None),
    is_public: Optional[bool] = Query(default=None),
    q: Optional[str] = Query(default=None, max_length=100),
    attention: Optional[str] = Query(default=None),
    limit: int = Query(default=25, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(default=None),
):
    """Bounded catalog page. Legacy list callers retain the full response."""
    await require_admin(authorization)

    def _list_exam_content_page_sync():
        try:
            res = svc.list_exam_content(
                kind, course_level, cohort_id, exam_only, is_public,
                q=q, attention=attention, limit=limit, offset=offset,
            )
            levels, failed_level_kinds = svc.known_course_levels_bounded_with_failures()
            return {
                **res,
                "total_complete": not bool(res["failed_kinds"]),
                "levels": levels,
                "levels_complete": not bool(failed_level_kinds),
                "failed_level_kinds": failed_level_kinds,
            }
        except (svc.UnknownKindError, ValueError) as e:
            raise HTTPException(422, str(e))

    return await asyncio.to_thread(_list_exam_content_page_sync)


@router.patch("/{kind}/{content_id}/visibility", response_model=PaperPolicyReceipt)
async def set_public_visibility(
    kind: str, content_id: str, body: VisibilityBody,
    authorization: str | None = Header(default=None),
):
    actor = await require_admin(authorization)
    await _guard_listening(kind, content_id)

    def _set_public_visibility_sync():
        try:
            row = svc.set_public_visibility(kind, content_id, body.is_public,
                actor_id=actor["id"], expected_revision=body.expected_revision,
                overlap=body.overlap.model_dump(mode="json") if body.overlap else None)
        except svc.UnknownKindError as e:
            raise HTTPException(422, str(e))
        except LookupError as e:
            raise HTTPException(404, str(e))
        return {"id": row.get("id"), "is_public": bool(row.get("is_public")),
                "policy_revision": row.get("policy_revision")}

    return await asyncio.to_thread(_set_public_visibility_sync)


@router.patch("/{kind}/{content_id}/status", response_model=PaperPolicyReceipt)
async def set_status(
    kind: str, content_id: str, body: StatusBody,
    authorization: str | None = Header(default=None),
):
    """Publish/archive from the one admin catalog used to assign papers."""
    actor = await require_admin(authorization)
    await _guard_listening(kind, content_id)
    def _set_status_sync():
        try:
            row = svc.set_status(kind, content_id, body.status,
                                 actor_id=actor["id"], expected_revision=body.expected_revision)
        except svc.UnknownKindError as e:
            raise HTTPException(422, str(e))
        except svc.ContentNotReadyError as e:
            raise HTTPException(422, str(e))
        except svc.ActiveAssignmentError as e:
            raise HTTPException(409, str(e))
        except svc.ActiveMockExamError as e:
            raise HTTPException(409, str(e))
        except svc.LifecycleLookupError as e:
            raise safe_error(
                e, status_code=503, error_code="content_lifecycle_check_failed",
                message="Chưa kiểm tra được đề này có đang được giao hoặc dùng cho kỳ thi nào không, nên chưa đổi. Bạn thử lại sau giây lát.",
                context="admin_exam_content.set_status",
            )
        except ValueError as e:
            raise HTTPException(422, str(e))
        except LookupError as e:
            raise HTTPException(404, str(e))
        return {"id": row.get("id"), "status": row.get("status"), "policy_revision": row.get("policy_revision")}

    return await asyncio.to_thread(_set_status_sync)


@router.get("/{kind}/{content_id}/policy", response_model=PaperPolicyInspection)
async def get_paper_policy(kind: Literal["reading", "listening"], content_id: UUID,
                           authorization: str | None = Header(default=None)):
    await require_admin(authorization)
    await _guard_listening(kind, content_id)
    from services.mock_paper_policy import inspect_policy
    return await asyncio.to_thread(inspect_policy, svc.supabase_admin, kind, str(content_id))


@router.post("/{kind}/{content_id}/policy/restore", response_model=PaperPolicyReceipt)
async def restore_paper_policy(kind: Literal["reading", "listening"], content_id: UUID,
                               body: RestorePolicyBody,
                               authorization: str | None = Header(default=None)):
    actor = await require_admin(authorization)
    await _guard_listening(kind, content_id)
    from services.mock_paper_policy import mutate
    row = await asyncio.to_thread(
        mutate, svc.supabase_admin, kind, str(content_id), {}, actor["id"],
        expected_revision=body.expected_revision, snapshot_id=body.snapshot_id,
    )
    return {"id":row["id"],"status":row["status"],"is_public":row["is_public"],
            "policy_revision":row["policy_revision"]}


@router.patch("/{kind}/{content_id}/level")
async def set_course_level(
    kind: str, content_id: str, body: LevelBody,
    authorization: str | None = Header(default=None),
):
    await require_admin(authorization)
    await _guard_listening(kind, content_id)

    def _set_course_level_sync():
        try:
            row = svc.set_course_level(kind, content_id, body.course_level)
        except svc.UnknownKindError as e:
            raise HTTPException(422, str(e))
        except LookupError as e:
            raise HTTPException(404, str(e))
        return {"id": row.get("id"), "course_level": row.get("course_level")}

    return await asyncio.to_thread(_set_course_level_sync)


@router.patch("/{kind}/{content_id}/cohorts")
async def set_cohorts(
    kind: str, content_id: str, body: CohortsBody,
    authorization: str | None = Header(default=None),
):
    """Thay TOÀN BỘ tập lớp của nội dung này — body là trạng thái, không phải delta.

    PATCH rather than PUT purely so the browser stays inside the CORS allowlist:
    _CORS_METHODS lists only the verbs the app actually uses, and adding PUT for
    one endpoint would mean a preflight that fails for everyone who has a cached
    one — the exact failure that swallowed a student's whole paper on
    2026-07-26. POST would be worse than either: it reads as "add one".
    """
    admin = await require_admin(authorization)
    await _guard_listening(kind, content_id)

    def _set_cohorts_sync():
        try:
            return svc.set_cohorts(kind, content_id, body.cohort_ids,
                                   created_by=admin.get("id"))
        except svc.UnknownKindError as e:
            raise HTTPException(422, str(e))
        except LookupError as e:
            raise HTTPException(404, str(e))

    return await asyncio.to_thread(_set_cohorts_sync)
