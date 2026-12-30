"""routers/admin_mock_reviews.py — admin review console for 4-skill mocks (Phase 1).

Admin-gated (require_admin). Drives the sitting-level review lifecycle by
delegating to services/mock_review_workflow.py (the atomic-claim clone of
instructor_workflow). The per-skill grading surfaces are the EXISTING ones:
Writing → the admin_writing page (by essay id on the sitting); Reading /
Listening → the attempt review; Speaking → the session review. This console
aggregates the 4-skill final decision + release.

  GET  /admin/mock-reviews                        — active queue (queued+claimed)
  GET  /admin/mock-reviews/{id}                   — one review (+ sitting)
  POST /admin/mock-reviews/{id}/claim             — atomic claim
  POST /admin/mock-reviews/{id}/release-claim     — return to queue
  POST /admin/mock-reviews/{id}/final-bands       — save 4 bands (overall computed)
  POST /admin/mock-reviews/{id}/release           — RELEASE results (lifts seal)
"""
from __future__ import annotations

import asyncio
import logging
from uuid import UUID

from fastapi import APIRouter, Header, HTTPException, Query
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from routers.admin import require_admin
from services import mock_exam_service as svc
from services import mock_review_workflow as wf

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/admin/mock-reviews", tags=["admin-mock-reviews"])


class FinalBandsBody(BaseModel):
    final_bands: dict                        # {listening, reading, writing, speaking}
    examiner_comment_vi: str | None = None
    per_skill_notes: dict | None = None
    retest_flags: dict | None = None          # {listening, reading, writing, speaking}: bool
    decision_version: str | None = None


class SpeakingAssessmentBody(BaseModel):
    bands: dict                              # {fc, lr, gra, p} — overall server tính
    intro: str | None = None
    meta: dict | None = None
    metrics: list | None = None
    sections: list | None = None             # [{title, body, advice}]


class ReleaseBody(BaseModel):
    channel: str = "in_app"                  # in_app | email | manual
    decision_version: str | None = None


def _raise_for(e: Exception):
    if isinstance(e, wf.NotFoundError):
        raise HTTPException(404, str(e))
    if isinstance(e, wf.SkillNotInSittingError):
        # Before ValidationError (its base): nothing was written, and the body
        # matches /admin/mock-exams/sittings/{id}/retest-flags (PC-J213).
        raise HTTPException(422, detail={
            "error": "skill_not_in_sitting", "skills": e.skills, "message": str(e),
        })
    if isinstance(e, wf.ValidationError):
        raise HTTPException(400, str(e))
    if isinstance(e, wf.ReviewChangedError):
        raise HTTPException(409, detail={"code": e.code, "message": e.default_message})
    if isinstance(e, wf.ConflictError):
        raise HTTPException(409, str(e))
    if isinstance(e, PermissionError):
        raise HTTPException(403, str(e))
    if isinstance(e, (wf.MockReviewError, svc.MockExamError, HTTPException)):
        raise HTTPException(400, str(e))
    # PC-J225: any other exception's text (driver error, parse error) is not a
    # message written for the console and can quote the request.
    logger.warning("[admin-mock-reviews] unexpected %s mapped to 400", e.__class__.__name__)
    raise HTTPException(400, "Không xử lý được yêu cầu. Vui lòng tải lại trang và thử lại.")


@router.get("")
async def queue(
    status: str | None = Query(default=None),
    mock_exam_id: str | None = Query(default=None),
    authorization: str | None = Header(default=None),
):
    """Reviews are duyệt theo từng đề — mock_exam_id scopes the queue to one
    exam's sittings. Omitting it still works (cross-exam, legacy) but the
    console always passes it now."""
    await require_admin(authorization)
    statuses = [status] if status else None
    return {"reviews": await asyncio.to_thread(lambda: wf.get_queue(statuses, mock_exam_id=mock_exam_id))}


@router.get("/{review_id}")
async def get_review(review_id: UUID, authorization: str | None = Header(default=None)):
    await require_admin(authorization)
    review_id = str(review_id)
    review = await asyncio.to_thread(lambda: wf.get_review(review_id))
    if not review:
        raise HTTPException(404, "Review không tồn tại.")
    sitting = await asyncio.to_thread(lambda: svc.get_sitting(review["sitting_id"])) or {}
    names = await asyncio.to_thread(lambda: wf.resolve_display_names([sitting.get("user_id")]))
    sitting["student_name"] = names.get(sitting.get("user_id"), "—")
    required_skills = await asyncio.to_thread(lambda: wf.required_skills_for_sitting(review["sitting_id"]))
    speaking_session_ids = [
        str(sid) for sid in (sitting.get("speaking_session_ids") or []) if sid
    ]
    speaking_machine_bands = (
        await run_in_threadpool(wf.speaking_machine_bands_for_sessions, speaking_session_ids)
        if speaking_session_ids
        else None
    )
    blankable_map = await asyncio.to_thread(lambda: wf.blankable_reasons_for_sitting(review["sitting_id"]))
    writing_labels = await asyncio.to_thread(wf.sitting_writing_labels, review["sitting_id"])
    return {
        "review": review,
        "decision_version": wf.compute_decision_version(review),
        "sitting": sitting,
        "release_incomplete": await run_in_threadpool(wf.release_incomplete, review, sitting),
        "required_skills": required_skills,
        # Of those, the ones the examiner may legitimately leave blank: their raw
        # score has no published band, so there is nothing to enter. Without this
        # the console cannot tell "no band exists" from "you forgot one", and its
        # all-bands-required gate blocked the save before the server's own rule
        # could allow it (Codex review, PR #779).
        "blankable_skills": sorted(set(blankable_map) & set(required_skills)),
        "blankable_reasons": {s: blankable_map[s] for s in required_skills if s in blankable_map},
        "writing_labels": writing_labels,
        "speaking_machine_bands": speaking_machine_bands,
    }


@router.post("/{review_id}/claim")
async def claim(review_id: str, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(lambda: wf.claim(review_id, admin["id"]))
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/{review_id}/release-claim")
async def release_claim(review_id: str, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(lambda: wf.release(review_id, admin["id"]))
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/{review_id}/final-bands")
async def save_final_bands(
    review_id: str, body: FinalBandsBody,
    authorization: str | None = Header(default=None),
):
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(lambda: wf.save_final_bands(
            review_id, admin["id"], body.final_bands,
            examiner_comment_vi=body.examiner_comment_vi,
            per_skill_notes=body.per_skill_notes,
            retest_flags=body.retest_flags,
            decision_version=body.decision_version,
        ))
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/{review_id}/speaking-assessment")
async def save_speaking_assessment(
    review_id: str, body: SpeakingAssessmentBody,
    authorization: str | None = Header(default=None),
):
    """Form console nhập bài chấm Speaking trực tiếp (thay đường import docx)."""
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(lambda: wf.save_speaking_assessment(review_id, admin["id"], body.model_dump()))
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/{review_id}/release")
async def release(
    review_id: str, body: ReleaseBody,
    authorization: str | None = Header(default=None),
):
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(lambda: wf.release_results(
            review_id, admin["id"], channel=body.channel,
            decision_version=body.decision_version,
        ))
    except Exception as e:  # noqa: BLE001
        _raise_for(e)
