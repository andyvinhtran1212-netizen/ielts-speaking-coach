"""routers/instructor.py — W-4 instructor-ROLE surface (owner-scoped).

EVERY endpoint:
  • gates on require_instructor (role ∈ {instructor, admin}); admin uses /admin/*
    see-all and does NOT rely on these routes for its own work.
  • touches owner-scoped tables ONLY through the W-3 accessor / wrappers
    (instructor_db / instructor_essays / instructor_fan_out_roster / instructor_list_essays)
    so the owner filter can never be forgotten. The grep-test enforces no direct
    supabase_admin on a registry owner-table here. The two give routes write
    through the idempotent RPC (INSTRUCTORGIVE-0044, mig 360), which stamps
    assigned_by=me and re-checks ownership inside its transaction.
  • derives `me` from the auth context (require_instructor return), never the body.

Ownership violations raise PermissionError → 403 (global handler, generic message).
Non-owned column-owner objects fall out of the accessor scope → empty → 404
(uniform with non-existent: no existence leak). Essays use assert_essay_owned →
403 (uniform: non-owned-existing and non-existent both fail membership).

Grade loop (closed, no mark-delivered needed): reviews/queue → reviews/{id}/claim
(→ status 'claimed', essay-owner gated) → essays/{id}/feedback (→ essay 'reviewed')
→ reviews/{id}/deliver (instructor_workflow.deliver flips essay.status='delivered'
+ delivered_at → student-visible). mark-delivered is therefore REDUNDANT here.

DEFERRAL LEDGER — tracked so nothing silently drops; the meta-gate
(test_instructor_routes_isolation) forces an isolation test on each when added.

  OUT (won't build — admin-only or redundant):
    POST /essays (admin on-behalf = W-5 enroll) · POST /essays/{id}/mark-delivered
    (redundant — deliver does it) · POST /essays/bulk-mark-delivered · DELETE
    /essays/{id} (hard delete) · POST /extract-text · GET /stats · codes ·
    roster create/import/edit/delete · cohort-member management · tips ·
    regrade-request moderation queue · drafts.

  WIRED in W-6a (was Bucket B): GET /essays/{id}/status · GET /essays/{id}/render
    · GET /essays/{id}/export.docx · PATCH /essays/{id}/instructor-note
    (= teacher-comment, student-visible, AI-immutable) · GET /students/{id}/summary.

  WIRED in W-6a (was Bucket C, grade-loop): POST /essays/{id}/regrade ·
    POST /essays/{id}/revoke-delivery.

  AI-IMMUTABILITY: PATCH /essays/{id}/feedback (AI-mutate) is REJECTED for
    instructors (403) — the instructor's input is the SEPARATE teacher-comment
    (instructor_note); the AI grade is never mutated.

The admin_instructor_queue.py review-queue (admin-only) and admin_writing* are untouched.
"""

from __future__ import annotations

import asyncio
import io
from datetime import datetime, timezone
from typing import Literal, Optional
from uuid import UUID

import logging

from fastapi import APIRouter, BackgroundTasks, Header, HTTPException, Query, Request, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field, field_validator

from database import supabase_admin
from models.writing_give_preview import DuplicatesPreviewOut
from services.class_assignment_service import InvalidDueYearError
from services.cohort_assignment_service import Deadline, normalize_deadline
from routers.admin import require_instructor
from services import class_archive_service, essay_service, instructor_give_service, instructor_workflow, student_service, test_data_visibility
from services.access_code_gen import insert_with_unique_codes
from services.core_attempt_outcomes import observe_writing_batch
from services.writing_image_access import attach_signed_image_urls
from services.core_writing_observation import note_writing_mutation, observe_writing_partial_failure
from services.instructor_access import (
    instructor_db,
    instructor_fan_out_preview,
    instructor_fan_out_roster,
    instructor_list_essays,
    assert_essay_owned,
)
from services.instructor_workflow import ConflictError, NotFoundError
from services.writing_assignment_delete_guard import delete_unstarted_assignment
from services.writing_give_status import writing_give_timing
from services.writing_render import render_feedback_html, render_plain_text
from services.writing_word_exporter import render_essay_to_docx

router = APIRouter(prefix="/instructor", tags=["instructor"])


logger = logging.getLogger(__name__)


def _role_of(user_id: str) -> str | None:
    try:
        r = supabase_admin.table("users").select("role").eq("id", str(user_id)).limit(1).execute()
        return (r.data or [{}])[0].get("role")
    except Exception:
        return None


def _audit_impersonate(admin_id: str, target: str, detail: str) -> None:
    """⭐ Seam-3 — record EVERY admin impersonation, FAIL-CLOSED: if the audit row
    can't be written, the impersonation is DENIED (no un-audited impersonation).
    This is the single control that keeps ?as_instructor from being an escalation."""
    try:
        supabase_admin.table("governance_audit").insert({
            "action":            "impersonate",
            "admin_id":          str(admin_id),
            "target_instructor": str(target),
            "detail":            detail,
        }).execute()
    except Exception as exc:
        raise HTTPException(500, f"Không ghi được governance_audit — từ chối impersonation: {exc}")


async def _me(authorization: str | None, request: Request | None = None) -> str:
    """THE single owner-resolution point for /instructor/*. `me` = the caller,
    EXCEPT the one sanctioned override: an ADMIN with ?as_instructor=X acts as X
    (seam-3). Validated + audited here and ONLY here — routes never resolve `me`
    themselves, so impersonation can't leak in through a forgotten route."""
    caller = (await require_instructor(authorization))["id"]
    as_x = request.query_params.get("as_instructor") if request is not None else None
    if not as_x:
        return caller
    # Impersonation requested. Admin-only; a non-admin's param is IGNORED (act as
    # self) — never 500.
    if await asyncio.to_thread(lambda: _role_of(caller)) != "admin":
        return caller
    # The target must be a real instructor (else 403 — no impersonating non-GVs).
    if await asyncio.to_thread(lambda: _role_of(as_x)) != "instructor":
        raise HTTPException(403, "Không thể xem như: tài khoản không phải giảng viên.")
    # Audit EVERY impersonated request (fail-closed) before granting the override.
    await asyncio.to_thread(lambda: _audit_impersonate(caller, str(as_x), request.url.path if request else ""))
    return str(as_x)


def _whitelist(body: dict, allowed: tuple[str, ...]) -> dict:
    return {k: body[k] for k in allowed if k in body}


# ── Prompts (owner = created_by) ─────────────────────────────────────────────

_PROMPT_FIELDS = ("title", "task_type", "prompt_text", "difficulty", "tags")


@router.get("/prompts")
async def list_prompts(request: Request, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = await asyncio.to_thread(lambda: instructor_db(me).table("writing_prompts").select("*").order("created_at", desc=True).execute())
    prompts = r.data or []
    await asyncio.to_thread(lambda: attach_signed_image_urls(prompts))   # rows already scoped by instructor_db
    return prompts


@router.post("/prompts", status_code=status.HTTP_201_CREATED)
async def create_prompt(request: Request, body: dict, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    payload = _whitelist(body, _PROMPT_FIELDS)
    if not payload.get("title") or not payload.get("task_type") or not payload.get("prompt_text"):
        raise HTTPException(422, "title, task_type, prompt_text là bắt buộc.")
    from services.access_code_gen import insert_row_idempotent
    created = await asyncio.to_thread(
        lambda: insert_row_idempotent(lambda: instructor_db(me).table("writing_prompts"), payload),
    )  # stamps created_by
    return created or {}


@router.get("/prompts/{prompt_id}")
async def get_prompt(request: Request, prompt_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = await asyncio.to_thread(lambda: instructor_db(me).table("writing_prompts").select("*").eq("id", str(prompt_id)).limit(1).execute())
    if not r.data:
        raise HTTPException(404, "Không tìm thấy.")
    prompt = r.data[0]
    await asyncio.to_thread(lambda: attach_signed_image_urls([prompt]))
    return prompt


@router.patch("/prompts/{prompt_id}")
async def patch_prompt(request: Request, prompt_id: UUID, body: dict, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    payload = _whitelist(body, _PROMPT_FIELDS + ("is_active",))
    if not payload:
        raise HTTPException(422, "Không có trường hợp lệ để cập nhật.")
    # Mục 936 · D-1210: ownership check FIRST (404 without leaking counts).
    def _read_owned_prompt():
        return (
            instructor_db(me)
            .table("writing_prompts")
            .select("id, task_type, prompt_text, prompt_image_url, prompt_image_public_id")
            .eq("id", str(prompt_id))
            .limit(1)
            .execute()
        )
    existing = await asyncio.to_thread(_read_owned_prompt)
    if not existing.data:
        raise HTTPException(404, "Không tìm thấy.")     # 0 rows = not owned / not exist
    from services.writing_prompt_guard import check_prompt_edit_in_use
    await asyncio.to_thread(
        check_prompt_edit_in_use,
        supabase_admin,
        str(prompt_id),
        existing.data[0],
        payload,
        confirm_in_progress=body.get("confirm_in_progress") is True,
    )
    r = await asyncio.to_thread(lambda: instructor_db(me).table("writing_prompts").update(payload).eq("id", str(prompt_id)).execute())
    if not r.data:
        raise HTTPException(404, "Không tìm thấy.")     # 0 rows = not owned / not exist
    prompt = r.data[0]
    await asyncio.to_thread(lambda: attach_signed_image_urls([prompt]))
    return prompt


@router.delete("/prompts/{prompt_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_prompt(request: Request, prompt_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = await asyncio.to_thread(lambda: instructor_db(me).table("writing_prompts").delete().eq("id", str(prompt_id)).execute())
    if not r.data:
        raise HTTPException(404, "Không tìm thấy.")
    return None


# ── Assignments (owner = assigned_by) ────────────────────────────────────────

class FanOutBody(BaseModel):
    # Bounds match the admin fan-out (PC-J114): an out-of-range analysis_level
    # used to reach the DB CHECK (mig 104) and surface as a 500.
    request_id: UUID                                    # INSTRUCTORGIVE-0044 idempotency key
    prompt_ids: list[UUID] = Field(..., min_length=1, max_length=20)
    cohort_id: UUID
    name: Optional[str] = Field(None, max_length=200)   # matches admin fan-out
    allow_soft_check: bool = False
    deadline: Optional[Deadline] = None
    instructions: Optional[str] = Field(None, max_length=2000)
    analysis_level: int = Field(3, ge=1, le=5)          # AI depth L1–L5 (mig 104)
    grading_tier: Literal["standard", "deep"] = "standard"  # AI pass depth (W-L3)

    @field_validator("prompt_ids")
    @classmethod
    def _dedupe_prompts(cls, ids: list[UUID]) -> list[UUID]:
        # A repeated id would insert the same prompt twice per student.
        seen: set = set()
        return [p for p in ids if not (p in seen or seen.add(p))]


class AssignBody(BaseModel):
    """Single-student assign (one prompt → one of MY students)."""
    request_id: UUID                                    # INSTRUCTORGIVE-0044 idempotency key
    prompt_id: UUID
    student_id: UUID
    name: Optional[str] = Field(None, max_length=200)   # W-06: label the student sees
    deadline: Optional[Deadline] = None
    instructions: Optional[str] = Field(None, max_length=2000)   # same bounds as FanOutBody (PC-J115)
    analysis_level: int = Field(3, ge=1, le=5)          # AI depth L1–L5 (mig 104)
    grading_tier: Literal["standard", "deep"] = "standard"  # AI pass depth (W-L3)


@router.get("/assignments")
async def list_assignments(request: Request, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = await asyncio.to_thread(lambda: instructor_db(me).table("writing_assignments").select("*").order("created_at", desc=True).execute())
    # A-S3 — "Nộp trễ" comes from the same rule /my-class and the admin matrix use.
    now = datetime.now(timezone.utc)
    return [{**row, "is_late": writing_give_timing(row, now)[0]} for row in (r.data or [])]


@router.get("/assignments/{assignment_id}")
async def get_assignment(request: Request, assignment_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = await asyncio.to_thread(lambda: instructor_db(me).table("writing_assignments").select("*").eq("id", str(assignment_id)).limit(1).execute())
    if not r.data:
        raise HTTPException(404, "Không tìm thấy.")
    return r.data[0]


@router.patch("/assignments/{assignment_id}")
async def patch_assignment(request: Request, assignment_id: UUID, body: dict, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    payload = _whitelist(body, ("deadline", "instructions"))
    if not payload:
        raise HTTPException(422, "Không có trường hợp lệ để cập nhật.")
    if "deadline" in payload:
        try:
            deadline = normalize_deadline(payload["deadline"])
        except InvalidDueYearError as exc:
            raise HTTPException(422, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(422, "Hạn nộp không hợp lệ.") from exc
        payload["deadline"] = deadline.isoformat() if deadline else None
    r = await asyncio.to_thread(lambda: instructor_db(me).table("writing_assignments").update(payload).eq("id", str(assignment_id)).execute())
    if not r.data:
        raise HTTPException(404, "Không tìm thấy.")
    return r.data[0]


@router.delete("/assignments/{assignment_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_assignment(request: Request, assignment_id: UUID, authorization: str | None = Header(None)):
    """Delete only while the student has not started (A-08): pending, no
    started_at / essay_id / draft — else 409, the draft would cascade away."""
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: delete_unstarted_assignment(
        str(assignment_id),
        assignments=lambda: instructor_db(me).table("writing_assignments"),
        drafts=lambda: supabase_admin.table("writing_drafts"),
        not_found_detail="Không tìm thấy.",
    ))
    return None


@router.post("/assignments", status_code=status.HTTP_201_CREATED)
async def create_assignment(request: Request, body: AssignBody, authorization: str | None = Header(None)):
    """Assign ONE prompt to ONE of my students, with an optional deadline.
    Owner-guarded: both the prompt and the student must be mine (else 403).
    INSTRUCTORGIVE-0044: `request_id` is required; a retry with the same id
    and body returns the first row, another body → 409 (no new row)."""
    me = await _me(authorization, request)
    request_payload = body.model_dump(mode="json", exclude={"request_id"})
    replay = await asyncio.to_thread(lambda: instructor_give_service.replay_give(
        supabase_admin, body.request_id, owner=me, give_kind="individual",
        request_payload=request_payload))
    if replay is not None:
        return replay
    p = (await asyncio.to_thread(lambda: instructor_db(me).table("writing_prompts").select("id")
         .eq("id", str(body.prompt_id)).limit(1).execute()))
    if not p.data:
        raise HTTPException(403, "Đề bài không thuộc bạn.")
    s = (await asyncio.to_thread(lambda: instructor_db(me).table("students").select("id, archived_at")
         .eq("id", str(body.student_id)).limit(1).execute()))
    if not s.data:
        raise HTTPException(403, "Học viên không thuộc bạn.")
    if s.data[0].get("archived_at"):
        raise student_service.student_archived_error([str(body.student_id)])
    # The RPC re-checks ownership, stamps assigned_by=me and, as before, gives
    # a named give its own group so the learner dashboard shows the name.
    return await asyncio.to_thread(lambda: instructor_give_service.create_give(
        supabase_admin, body.request_id, owner=me, give_kind="individual",
        request_payload=request_payload,
        prompt_ids=[str(body.prompt_id)],
        candidate_student_ids=[str(body.student_id)],
        student_id=str(body.student_id),
        name=body.name,
        deadline=body.deadline.isoformat() if body.deadline else None,
        instructions=body.instructions,
        analysis_level=body.analysis_level,
        grading_tier=body.grading_tier,
    ))


@router.post("/assignments/fan-out", status_code=status.HTTP_201_CREATED)
async def fan_out(request: Request, body: FanOutBody, authorization: str | None = Header(None)):
    """N of my prompts → every active member of my class, as one group.
    INSTRUCTORGIVE-0044: `request_id` is required (same replay/409 contract
    as the individual give)."""
    me = await _me(authorization, request)
    request_payload = body.model_dump(mode="json", exclude={"request_id"})
    replay = await asyncio.to_thread(lambda: instructor_give_service.replay_give(
        supabase_admin, body.request_id, owner=me, give_kind="fan_out",
        request_payload=request_payload))
    if replay is not None:
        return replay
    # instructor_fan_out_roster enforces prompt/cohort/student ownership → PermissionError → 403.
    student_ids = await asyncio.to_thread(lambda: instructor_fan_out_roster(
        me, supabase_admin, prompt_ids=body.prompt_ids, cohort_id=body.cohort_id))
    # CLASSARCHIVE-0030 W9: an archived class takes no new give (409). After the
    # replay (a completed request keeps its receipt) and the ownership gate (a
    # class that is not mine stays a 403); a legacy inactive class still takes it.
    await asyncio.to_thread(
        class_archive_service.require_cohort_accepts_work,
        instructor_db(me), str(body.cohort_id))
    if not student_ids:
        raise HTTPException(400, instructor_give_service.EMPTY_ROSTER_MESSAGE)
    try:
        return await asyncio.to_thread(lambda: instructor_give_service.create_give(
            supabase_admin, body.request_id, owner=me, give_kind="fan_out",
            request_payload=request_payload,
            prompt_ids=[str(p) for p in body.prompt_ids],
            candidate_student_ids=student_ids,
            cohort_id=str(body.cohort_id),
            name=body.name,
            allow_soft_check=body.allow_soft_check,
            deadline=body.deadline.isoformat() if body.deadline else None,
            instructions=body.instructions,
            analysis_level=body.analysis_level,
            grading_tier=body.grading_tier,
        ))
    except Exception as exc:
        # create_give maps `student_archived` first; an archive that commits
        # after the pre-check is refused by the 337 give guard → the same 409.
        class_archive_service.raise_if_cohort_archived(exc)
        raise


class FanOutPreviewBody(BaseModel):
    prompt_ids: list[UUID] = Field(..., min_length=1, max_length=20)
    cohort_id: UUID


@router.post("/assignments/duplicates-preview", response_model=DuplicatesPreviewOut)
async def fan_out_duplicates_preview(request: Request, body: FanOutPreviewBody,
                                     authorization: str | None = Header(None)):
    """BL-18 — read-only. Class members who already hold any of these prompts,
    computed like the fan-out's own `duplicates_warning`, so the UI can confirm
    a re-give BEFORE writing. Same ownership gates as the fan-out (403)."""
    me = await _me(authorization, request)
    return await asyncio.to_thread(lambda: instructor_fan_out_preview(me, supabase_admin,
                                      prompt_ids=body.prompt_ids, cohort_id=body.cohort_id))


# ── Essays (DERIVED owner — assert_essay_owned per single-essay op) ───────────

@router.get("/essays")
async def list_essays(request: Request, 
    status_: Optional[str] = Query(default=None, alias="status", max_length=32),
    student_id: Optional[UUID] = Query(default=None),
    cohort_id: Optional[UUID] = Query(default=None),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(None),
):
    me = await _me(authorization, request)
    # instructor_list_essays scopes to owned essays (2-branch) + checks any
    # student_id/cohort_id filter belongs to me (PermissionError → 403).
    return await asyncio.to_thread(lambda: instructor_list_essays(
        me, status=status_,
        student_id=str(student_id) if student_id else None,
        cohort_id=str(cohort_id) if cohort_id else None,
        limit=limit, offset=offset,
    ))


@router.get("/essays/{essay_id}")
async def get_essay(request: Request, essay_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))               # → 403 if not owned
    return await asyncio.to_thread(lambda: essay_service.get_essay_with_feedback(str(essay_id)))


@router.get("/essays/{essay_id}/versions")
async def list_essay_versions(request: Request, essay_id: UUID, authorization: str | None = Header(None)):
    """F2 compare-data: all LIVE versions (current + ancestors) side-by-side, plus
    full feedback for a truthful learner preview and the budget so the picker
    can pre-disable mix when no slot is free."""
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))               # → 403 if not owned
    versions = await asyncio.to_thread(lambda: essay_service.get_live_versions(str(essay_id)))
    current = versions[0] if versions else None    # newest = current (linear chain)
    current_is_composed = bool(current and current.get("source") == "composed")
    # A new mix needs a slot UNLESS the current is already composed (re-mix = in-place).
    can_compose = current_is_composed or len(versions) < essay_service.MAX_VERSIONS
    return {
        "versions": versions,
        "budget": {
            "live_count":  len(versions),
            "max":         essay_service.MAX_VERSIONS,
            "can_compose": can_compose,
        },
    }


class ComposeBody(BaseModel):
    """F2 per-criterion mix picks — each criterion + the base version to take all
    non-criteria content from."""
    base_version:             int
    mainCriterion:            int
    coherenceCohesion:        int
    lexicalResource:          int
    grammaticalRange:         int
    expected_current_version: Optional[int] = Field(default=None, ge=1)


@router.post("/essays/{essay_id}/compose", status_code=status.HTTP_201_CREATED)
@observe_writing_partial_failure
async def compose_essay_version(request: Request, essay_id: UUID, body: ComposeBody,
                                authorization: str | None = Header(None)):
    """F2 mix ($0, NO AI): assemble a composed version from per-criterion picks.
    Selection only — instructors still cannot free-edit AI feedback (PATCH
    /feedback stays 403). Budget (Option A) inherited from upsert → 409 if full."""
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))               # → 403 if not owned
    picks = {
        "mainCriterion":     body.mainCriterion,
        "coherenceCohesion": body.coherenceCohesion,
        "lexicalResource":   body.lexicalResource,
        "grammaticalRange":  body.grammaticalRange,
    }
    compose_kwargs: dict = {
        "base_version": body.base_version,
        "picks": picks,
        "mixed_by": str(me),
    }
    if body.expected_current_version is not None:
        compose_kwargs["expected_current_version"] = body.expected_current_version
    version = await asyncio.to_thread(lambda: essay_service.compose_version(str(essay_id), **compose_kwargs))
    await observe_writing_batch([str(essay_id)])
    return {"essay_id": str(essay_id), "version": version, "source": "composed"}


class InstructorNoteBody(BaseModel):
    instructor_note: str = Field(
        default="", max_length=5000, description="teacher-comment (student-visible)",
    )


class InstructorDeliverBody(BaseModel):
    essay_id: UUID = Field(description="Essay identity bound to this review")
    instructor_note: str = Field(
        default="", max_length=5000,
        description="Teacher comment copied to the review audit row and student-visible essay",
    )


class RegradeBody(BaseModel):
    analysis_level: Optional[int] = Field(default=None, ge=1, le=5)


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


@router.patch("/essays/{essay_id}/feedback")
async def update_feedback(request: Request, essay_id: UUID, edits: dict, authorization: str | None = Header(None)):
    """AI-IMMUTABILITY enforce (W-6a): an instructor can NEVER mutate the AI
    feedback (admin_edits_json), even API-direct. The instructor's grading
    contribution is the SEPARATE teacher-comment via /instructor-note (which
    leaves the AI grade exactly as graded). Reject unconditionally → 403."""
    await _me(authorization, request)
    raise HTTPException(
        403, "Giảng viên không được sửa AI feedback (bất biến). Dùng teacher-comment "
             "qua PATCH /instructor/essays/{id}/instructor-note.",
    )


@router.patch("/essays/{essay_id}/instructor-note")
async def update_instructor_note(request: Request, essay_id: UUID, body: InstructorNoteBody,
                                 authorization: str | None = Header(None)):
    """Teacher-comment (W-6a): set writing_essays.instructor_note — a STUDENT-
    VISIBLE sibling column, SEPARATE from AI feedback (survives regrade). This is
    the instructor's review action; it transitions graded→reviewed WITHOUT
    touching admin_edits_json (AI immutable)."""
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))               # → 403 if not owned
    cur = ((await asyncio.to_thread(lambda: supabase_admin.table("writing_essays").select("status")
           .eq("id", str(essay_id)).limit(1).execute())).data or [None])[0]
    if not cur:
        raise HTTPException(404, "Không tìm thấy.")
    if cur.get("status") in ("pending", "grading", "failed"):
        raise HTTPException(409, f"Không thể ghi nhận xét khi status={cur.get('status')!r}.")
    # writing_essays = DERIVED-owner (no accessor); assert_essay_owned is the gate.
    # admin_edits_json/feedback_json intentionally UNTOUCHED → AI immutable.
    upd = {"instructor_note": body.instructor_note,
           "last_edited_by": me, "last_edited_at": _now_iso()}
    if cur.get("status") == "graded":
        upd["status"] = "reviewed"                 # instructor reviewed it
    saved = await asyncio.to_thread(lambda: supabase_admin.table("writing_essays").update(upd)
                                    .eq("id", str(essay_id)).eq("status", cur["status"]).execute())
    if not saved.data:   # a regrade started in between: never write "reviewed" over "grading"
        raise HTTPException(409, "Bài vừa đổi trạng thái. Vui lòng tải lại rồi lưu nhận xét.")
    return {"essay_id": str(essay_id), "instructor_note": body.instructor_note,
            "status": upd.get("status", cur.get("status"))}


@router.get("/essays/{essay_id}/status")
async def essay_status(request: Request, essay_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))
    return await asyncio.to_thread(lambda: essay_service.get_essay_status(str(essay_id)))


@router.get("/essays/{essay_id}/render")
async def render_essay(request: Request, essay_id: UUID, authorization: str | None = Header(None)):
    """Render feedback as self-contained HTML. The teacher note
    (instructor_note) is fetched with the essay in get_essay_render_context and
    rendered verbatim in its own block before the band score."""
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))
    ctx = await asyncio.to_thread(lambda: essay_service.get_essay_render_context(str(essay_id)))
    html_doc = render_feedback_html(
        feedback=ctx["feedback"], essay_text=ctx["essay_text"],
        prompt_text=ctx["prompt_text"], task_type=ctx["task_type"],
        student_name=ctx["student_name"],
        instructor_note=ctx.get("instructor_note"),
    )
    return {"html": html_doc, "plain_text": render_plain_text(html_doc)}


@router.get("/essays/{essay_id}/export.docx")
async def export_docx(request: Request, essay_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))
    ctx = await asyncio.to_thread(lambda: essay_service.get_essay_render_context(str(essay_id)))
    docx_bytes, filename = render_essay_to_docx(
        feedback=ctx["feedback"], essay_text=ctx["essay_text"],
        prompt_text=ctx["prompt_text"], task_type=ctx["task_type"],
        student_name=ctx["student_name"], student_code=ctx["student_code"],
        instructor_note=ctx.get("instructor_note"),
    )
    return StreamingResponse(
        io.BytesIO(docx_bytes),
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


async def _undo_regrade_claim(essay: dict, claimed_at: str) -> None:
    """No job was queued: put back what the claim overwrote (same rule as admin, B1-21).

    The insert may have failed AFTER committing, so an active job, or a failed
    lookup, leaves the essay "grading" for the reaper to finish or restore.
    """
    try:
        if await asyncio.to_thread(essay_service.active_writing_job_exists, essay["id"]):
            return
        await asyncio.to_thread(lambda: supabase_admin.table("writing_essays").update({
            **{key: essay.get(key) for key in ("status", "regrade_count", "last_regraded_at",
                                               "last_regraded_by", "analysis_level")},
            "is_manually_edited": bool(essay.get("is_manually_edited")),
        }).eq("id", essay["id"]).eq("status", "grading").eq("last_regraded_at", claimed_at).execute())
        note_writing_mutation(essay["id"])
    except Exception as exc:  # noqa: BLE001: the caller re-raises the scheduling error
        logger.error("[instructor] regrade claim not undone essay=%s: %s", essay["id"], exc, exc_info=True)


@router.post("/essays/{essay_id}/regrade", status_code=status.HTTP_202_ACCEPTED)
@observe_writing_partial_failure
async def regrade_essay(request: Request, essay_id: UUID, background_tasks: BackgroundTasks,
                        body: RegradeBody = RegradeBody(),
                        authorization: str | None = Header(None)):
    """Re-run AI grading on an OWNED essay (Bucket C). Retains prior feedback
    versions until the worker advances current_version; instructor_note (teacher-comment)
    is PRESERVED (survives regrade by design). analysis_level lever kept."""
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))
    essay = ((await asyncio.to_thread(lambda: supabase_admin.table("writing_essays")
             .select("id, status, is_flagged, task_type, analysis_level, "
                     "form_of_address, selected_model, grading_tier, regrade_count, "
                     "last_regraded_at, last_regraded_by, is_manually_edited")
             .eq("id", str(essay_id)).is_("deleted_at", "null").limit(1).execute())).data or [None])[0]
    if not essay:
        raise HTTPException(404, "Không tìm thấy.")
    if essay.get("is_flagged"):
        raise HTTPException(409, "Không thể chấm lại bài bị gắn cờ.")
    if essay.get("status") not in ("graded", "reviewed", "delivered", "failed"):
        raise HTTPException(409, f"Không thể chấm lại khi status={essay.get('status')!r}.")
    # GV-1b — cap at 3 live versions; reject the 4th (no evict, no DELETE — prior
    # versions are kept for compare/compose). status→'grading' below serializes a
    # concurrent regrade (2nd sees 'grading' → 409). BG grader INSERTs next version.
    if await asyncio.to_thread(lambda: essay_service.live_version_count(str(essay_id))) >= essay_service.MAX_VERSIONS:
        raise HTTPException(
            409,
            f"Đã đạt tối đa {essay_service.MAX_VERSIONS} version chấm cho bài này "
            f"(còn 0). Không thể chấm lại — hãy so sánh/ghép các bản hiện có.",
        )
    effective_level = body.analysis_level if body.analysis_level is not None else (essay.get("analysis_level") or 3)
    # Fix-3 (D1) — bump the regrade audit fields (mirrors admin_writing.py regrade)
    # so an instructor regrade is counted in the #regraded oversight metric and
    # attributed to the GV. AI feedback + instructor_note are NOT touched here.
    new_count = (essay.get("regrade_count") or 0) + 1
    claimed_at = _now_iso()
    claimed = await asyncio.to_thread(lambda: supabase_admin.table("writing_essays").update({
        "status": "grading", "analysis_level": effective_level,
        "regrade_count": new_count, "last_regraded_at": claimed_at, "last_regraded_by": me,
        "is_manually_edited": False,   # admin_edits_json DEAD post-GV-1c (not written)
    }).eq("id", str(essay_id)).eq("status", essay["status"]).execute())   # instructor_note preserved
    if not claimed.data:   # a concurrent regrade claimed it first: never queue a second paid job
        raise HTTPException(409, "Bài này đang được chấm lại.")
    note_writing_mutation(str(essay_id))
    try:
        job_info = await asyncio.to_thread(lambda: essay_service.schedule_grading_job(
            essay_id=str(essay_id), analysis_level=effective_level,
            selected_model=essay.get("selected_model") or "gemini-2.5-pro",
            grading_tier=essay.get("grading_tier") or "standard",
            # regrade-resilience (Sprint W-MM): persist the pre-regrade status on the
            # job so an out-of-process reaper takeover can restore it (the in-memory
            # restore_status_on_fail below only covers the live BG task).
            restore_status=essay.get("status"),
        ))
    except Exception:
        await _undo_regrade_claim(essay, claimed_at)
        raise
    # regrade-resilience: restore pre-regrade status on grader failure (essay's
    # status was read before the 'grading' write) — don't strand the prior version.
    background_tasks.add_task(essay_service._bg_grade_essay, str(essay_id), job_info["job_id"],
                              restore_status_on_fail=essay.get("status"))
    await observe_writing_batch([str(essay_id)])
    return {"essay_id": str(essay_id), "status": "grading",
            "analysis_level": effective_level, "eta_seconds": job_info.get("eta_seconds")}


@router.post("/essays/{essay_id}/revoke-delivery")
@observe_writing_partial_failure
async def revoke_delivery(request: Request, essay_id: UUID, authorization: str | None = Header(None)):
    """Pull an OWNED delivered essay back to 'reviewed' (Bucket C). No AI re-run,
    feedback + teacher-comment preserved; student stops seeing it. delivered→reviewed
    only (mirrors admin _revoke_essay)."""
    me = await _me(authorization, request)
    await asyncio.to_thread(lambda: assert_essay_owned(me, essay_id))
    cur = ((await asyncio.to_thread(lambda: supabase_admin.table("writing_essays").select("status")
           .eq("id", str(essay_id)).is_("deleted_at", "null").limit(1).execute())).data or [None])[0]
    if not cur:
        raise HTTPException(404, "Không tìm thấy.")
    if cur.get("status") != "delivered":
        raise HTTPException(409, f"Chỉ thu hồi được bài đã giao (status={cur.get('status')!r}).")
    updated = await asyncio.to_thread(lambda: supabase_admin.table("writing_essays").update(
        {"status": "reviewed", "delivered_at": None}
    ).eq("id", str(essay_id)).eq("status", "delivered").is_("deleted_at", "null").execute())
    if not (updated.data or []):
        raise HTTPException(409, "Bài không còn ở trạng thái đã giao — không thể thu hồi.")
    # Fix-1 (D2) — bring the review row back into the active queue so the
    # essay can be re-delivered (delivered→claimed; no-op if no review row).
    note_writing_mutation(str(essay_id))
    await asyncio.to_thread(lambda: instructor_workflow.sync_revoke_review(essay_id))
    await observe_writing_batch([str(essay_id)])
    return {"essay_id": str(essay_id), "status": "reviewed",
            "message": "Đã thu hồi bài. Feedback giữ nguyên; học viên không còn thấy bài."}


# ── Cohorts (owner = created_by) ─────────────────────────────────────────────

def _is_hidden_test_cohort(cohort: dict) -> bool:
    """The staging test-data hide rule for a class (applies only while hiding is on)."""
    return test_data_visibility.is_test_label(cohort.get("name"))


def _hidden_cohort_ids(me: str, hide: bool) -> set[str]:
    """My classes that /cohorts drops for me (empty when ``hide`` is off).

    Students and codes still carry those cohort_ids, so their rows are flagged
    ``cohort_hidden`` and the dashboard can say the class is hidden rather than
    unknown. One cohorts read per request, only while hiding is on.
    """
    if not hide:
        return set()
    r = instructor_db(me).table("cohorts").select("id, name").execute()
    return {str(c["id"]) for c in (r.data or []) if c.get("id") and _is_hidden_test_cohort(c)}


def _flag_hidden_cohorts(rows: list[dict], hidden: set[str]) -> list[dict]:
    for row in rows:
        row["cohort_hidden"] = bool(row.get("cohort_id")) and str(row["cohort_id"]) in hidden
    return rows


@router.get("/cohorts")
async def list_cohorts(request: Request, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = await asyncio.to_thread(lambda: instructor_db(me).table("cohorts").select("*").order("created_at", desc=True).execute())
    rows = r.data or []
    if await asyncio.to_thread(lambda: test_data_visibility.hide_for(user_id=me)):
        rows = [c for c in rows if not _is_hidden_test_cohort(c)]
    return rows


@router.post("/cohorts", status_code=status.HTTP_201_CREATED)
async def create_cohort(request: Request, body: dict, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    payload = _whitelist(body, ("name", "code_prefix", "description"))
    if not payload.get("name"):
        raise HTTPException(422, "name là bắt buộc.")
    from services.access_code_gen import insert_row_idempotent
    created = await asyncio.to_thread(
        lambda: insert_row_idempotent(lambda: instructor_db(me).table("cohorts"), payload),
    )  # stamps created_by
    return created or {}


@router.get("/cohorts/{cohort_id}")
async def get_cohort(request: Request, cohort_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = await asyncio.to_thread(lambda: instructor_db(me).table("cohorts").select("*").eq("id", str(cohort_id)).limit(1).execute())
    if not r.data:
        raise HTTPException(404, "Không tìm thấy.")
    return r.data[0]


# ── Students roster (owner = instructor_id) — READ ONLY (enroll = W-5) ────────

@router.get("/students")
async def list_students(request: Request, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    # Archived learners (STUDENTARCHIVE-0029) leave the roster.
    r = (await asyncio.to_thread(lambda: instructor_db(me).table("students").select("*").is_("archived_at", "null")
         .order("created_at", desc=True).execute()))
    rows = r.data or []
    hide = await asyncio.to_thread(lambda: test_data_visibility.hide_for(user_id=me))
    if hide:
        rows = await asyncio.to_thread(lambda: test_data_visibility.drop_test_students(rows))
    hidden = await asyncio.to_thread(_hidden_cohort_ids, me, hide)
    return _flag_hidden_cohorts(rows, hidden)


@router.get("/students/{student_id}")
async def get_student(request: Request, student_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = (await asyncio.to_thread(lambda: instructor_db(me).table("students").select("*").eq("id", str(student_id))
         .is_("archived_at", "null").limit(1).execute()))
    if not r.data:
        raise HTTPException(404, "Không tìm thấy.")
    return r.data[0]


@router.get("/students/{student_id}/summary")
async def student_summary(request: Request, student_id: UUID, authorization: str | None = Header(None)):
    """Roster-detail aggregate. Owner-gated: the student must be mine (accessor
    scope) BEFORE the shared aggregation runs → non-owned student → 404 (empty)."""
    me = await _me(authorization, request)
    owned = (await asyncio.to_thread(lambda: instructor_db(me).table("students").select("id")
             .eq("id", str(student_id)).is_("archived_at", "null").limit(1).execute()))
    if not owned.data:
        raise HTTPException(404, "Không tìm thấy.")     # not my student (uniform w/ non-existent)
    return await asyncio.to_thread(lambda: essay_service.get_student_summary(str(student_id)))


# ── Codes (owner = issued_by) — STUDENT-ENROLL ONLY (W-6b) ───────────────────
# An instructor mints student-enroll codes (grants_role NULL). On activation, W-5
# stamps students.instructor_id = issued_by = me. Instructors can NEVER mint an
# instructor-promote code (grants_role='instructor' = admin-only escalation path).

_STUDENT_ENROLL_PERMISSIONS = ["writing", "practice_single", "practice_part", "practice_full"]


class CodeMintBody(BaseModel):
    cohort_id: Optional[UUID] = None
    notes: Optional[str] = None
    count: int = Field(default=1, ge=1, le=50)
    # Captured ONLY to reject — instructors cannot set a role grant (anti-escalation).
    grants_role: Optional[str] = None


def _audit_code(actor: str, code_id, action: str, *, cohort_id=None) -> None:
    """Best-effort audit to access_code_audit (not an owner-scoped table). Never raises."""
    try:
        supabase_admin.table("access_code_audit").insert({
            "actor_user_id": actor, "action": action, "code_id": code_id,
            "target_user_id": None,
            "after": {"grants_role": None, "cohort_id": cohort_id} if action == "code_mint" else None,
        }).execute()
    except Exception as e:
        # C3: best-effort, but a lost governance audit-trail row must not be
        # invisible — log it so a persistent failure is detectable.
        logger.warning("[instructor] _audit_code insert failed action=%s code=%s: %s", action, code_id, e)


@router.get("/codes")
async def list_codes(request: Request, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    r = (await asyncio.to_thread(lambda: instructor_db(me).table("access_codes")
         .select("id, code, is_used, used_by, used_at, is_active, cohort_id, "
                 "notes, grants_role, permissions, created_at")
         .order("created_at", desc=True).execute()))
    hide = await asyncio.to_thread(test_data_visibility.hide_for, user_id=me)
    hidden = await asyncio.to_thread(_hidden_cohort_ids, me, hide)
    return _flag_hidden_cohorts(r.data or [], hidden)


@router.post("/codes", status_code=status.HTTP_201_CREATED)
async def mint_codes(request: Request, body: CodeMintBody, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    # ANTI-ESCALATION: an instructor mints STUDENT-ENROLL codes only. grants_role
    # is hard-NULL server-side; ANY caller attempt to set it → 403 + audit.
    if body.grants_role is not None:
        await asyncio.to_thread(lambda: _audit_code(me, None, "code_mint_escalation_rejected"))
        raise HTTPException(
            403, "Giảng viên chỉ tạo được mã ghi danh học viên — không tạo được mã "
                 "cấp quyền giảng viên (chỉ admin).",
        )
    # cohort_id (optional) must be MY cohort — cross-tenant attach guard.
    if body.cohort_id is not None:
        # select("*"): the 337 archive columns, tolerating a schema without them.
        owned = (await asyncio.to_thread(lambda: instructor_db(me).table("cohorts").select("*")
                 .eq("id", str(body.cohort_id)).limit(1).execute()))
        if not owned.data:
            raise HTTPException(403, "Lớp không thuộc bạn.")
        # CLASSARCHIVE-0030 W7: no new class code for an archived class. There is
        # no DB guard on access_codes; this check is the gate.
        if class_archive_service.is_cohort_archived(owned.data[0]):
            raise class_archive_service.cohort_archived_error()

    rows = [{
        "is_used":     False,
        "is_active":   True,
        "permissions": list(_STUDENT_ENROLL_PERMISSIONS),   # NO admin cap
        "code_type":   "direct" if body.cohort_id else "mass",
        # grants_role intentionally OMITTED → NULL (student-enroll). issued_by is
        # stamped to `me` by the accessor (never from the body).
        **({"cohort_id": str(body.cohort_id)} if body.cohort_id else {}),
        **({"notes": body.notes} if body.notes else {}),
    } for _ in range(body.count)]
    # F07 (CODEUNIQ-0028): unique batch, pre-check, retry on a 23505 for `code`.
    # Through the accessor: the pre-check sees only my codes; the retry is the
    # authoritative guard. The insert stamps issued_by=me.
    r, codes = await asyncio.to_thread(lambda: insert_with_unique_codes(lambda: instructor_db(me).table("access_codes"), rows))
    created = r.data or []
    for row in created:
        await asyncio.to_thread(lambda: _audit_code(me, row.get("id"), "code_mint",
                    cohort_id=str(body.cohort_id) if body.cohort_id else None))
    return {"created": len(created), "codes": codes}


# ── Reviews (queue scoped by essay-ownership; claim = essay-owner check) ──────

@router.get("/reviews/queue")
async def reviews_queue(request: Request, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    # essay-ownership scoped — NOT claimed_by (claimable rows have claimed_by NULL).
    return await asyncio.to_thread(lambda: instructor_workflow.get_instructor_queue(me))


@router.post("/reviews/{review_id}/claim")
async def claim_review(request: Request, review_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    try:
        # owner_id=me → claim-time essay-owner check BEFORE the lock (→ 403 if not owned).
        return await asyncio.to_thread(lambda: instructor_workflow.claim(review_id, me, owner_id=me))
    except NotFoundError:
        raise HTTPException(404, "Không tìm thấy.")
    except ConflictError as e:
        raise HTTPException(409, str(e))


@router.post("/reviews/{review_id}/release")
async def release_review(request: Request, review_id: UUID, authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    # release() only matches claimed_by=me → a non-owner release raises PermissionError → 403.
    try:
        return await asyncio.to_thread(lambda: instructor_workflow.release(review_id, me))
    except NotFoundError:
        raise HTTPException(404, "Không tìm thấy.")
    except ConflictError as e:
        raise HTTPException(409, str(e))


@router.post("/reviews/{review_id}/deliver")
@observe_writing_partial_failure
async def deliver_review(request: Request, review_id: UUID, body: InstructorDeliverBody,
                         authorization: str | None = Header(None)):
    me = await _me(authorization, request)
    # Bind the review mutation to the essay currently shown in the UI. This
    # prevents a stale/mixed URL from delivering review B while rendering essay A.
    await asyncio.to_thread(lambda: assert_essay_owned(me, body.essay_id))
    try:
        result = await asyncio.to_thread(lambda: instructor_workflow.deliver(
            review_id,
            me,
            instructor_note=body.instructor_note,
            expected_essay_id=body.essay_id,
        ))
    except NotFoundError:
        raise HTTPException(404, "Không tìm thấy.")
    except ConflictError as e:
        if getattr(e, "code", None) == "mock_sealed":
            raise HTTPException(
                409,
                detail={
                    "code": "mock_sealed",
                    "error_code": "mock_sealed",
                    "message": "Bài thi thử chưa công bố, giao qua nút Công bố kết quả.",
                },
            )
        raise HTTPException(409, str(e))
    await observe_writing_batch([str(body.essay_id)])
    return result
