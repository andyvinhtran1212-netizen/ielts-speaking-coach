"""routers/mock_exams.py — 4-skill mock exam, student-facing (Phase 1).

Auth: get_supabase_user (Bearer JWT). This router only ORCHESTRATES the sitting
(create, attach domain attempts, submit each section). The actual per-skill
work goes through the existing reading / listening / writing / speaking
endpoints — those persist canonically and (when attempt.sitting_id is set + the
sitting is sealed) withhold scores server-side.

SEQUENTIAL model: the three seated sections open ONE AT A TIME, admin-gated
(see services/mock_exam_service.py docstring). There is no per-student "start"
— a section opens for everyone under the exam the moment the admin advances to
it (POST /admin/mock-exams/{id}/advance), and the client picks that up on its
next GET /sittings/{id} poll.

Namespace note: distinct from /api/exams (the MCQ module). Prefix /api/mock-exams.

  POST /api/mock-exams/{code}/sittings                    — open/resume a sitting
  GET  /api/mock-exams/sittings/{id}                       — sitting + exam state, time left
  POST /api/mock-exams/sittings/{id}/sections/{section}/flush-ack — final autosave ACK
  POST /api/mock-exams/sittings/{id}/attach                — bind a domain attempt
  POST /api/mock-exams/sittings/{id}/sections/{section}/submit — collect one section
  POST /api/mock-exams/sittings/{id}/speaking               — attach speaking sessions
  GET  /api/mock-exams/sittings/{id}/result                 — 403 until released, then TRF
"""
from __future__ import annotations
import asyncio
from services.maintenance_guard import MAINTENANCE_RESPONSES
import contextlib
import logging
import weakref

import logging

from fastapi import APIRouter, BackgroundTasks, Header, HTTPException
from pydantic import BaseModel, Field

from routers.auth import get_supabase_user
from services import essay_service
from services import mock_exam_modes
from services import mock_exam_service as svc
from services import mock_review_workflow as review_wf
from services.errors import safe_error
from services.writing_image_access import attach_signed_image_urls

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/mock-exams", tags=["mock-exams"])
logger = logging.getLogger(__name__)

# PC-J423: the sync service calls now run in worker threads. Before that the
# single event loop serialised every write, and several service writes are
# read-check-write over a sitting snapshot (start_section checks the OTHER
# clocks, then compare-and-sets only its own). So one student's mock-exam
# writes stay serialised in this process; different students run in parallel.
_student_write_locks: weakref.WeakValueDictionary = weakref.WeakValueDictionary()


def _student_write_lock(user_id) -> asyncio.Lock:
    key = str(user_id)
    lock = _student_write_locks.get(key)
    if lock is None:
        lock = _student_write_locks[key] = asyncio.Lock()
    return lock


async def _student_write(user_id, fn, *args, **kwargs):
    """Run the sync write ``fn(*args, **kwargs)`` in a worker thread under the student's lock."""
    async with _student_write_lock(user_id):
        work = asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs))
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            # A thread cannot be interrupted: keep the lock until it ends, however
            # often this request is cancelled, so the student's next write still
            # sees this one's result. asyncio.wait never cancels ``work``.
            while not work.done():
                with contextlib.suppress(asyncio.CancelledError):
                    await asyncio.wait({work})
            if not work.cancelled():
                work.exception()  # retrieve it: no "exception never retrieved"
            raise


_UNEXPECTED_ERROR_MESSAGE = "Không xử lý được yêu cầu kỳ thi. Vui lòng tải lại trang và thử lại."


def _raise_for(e: Exception):
    """Translate a service error into the right HTTP status."""
    if isinstance(e, HTTPException) and e.status_code == 503 and isinstance(e.detail, dict) \
            and e.detail.get("code") == "maintenance":
        raise e  # FR-016: the maintenance answer keeps its 503 body and Retry-After, never a 400
    if isinstance(e, svc.AudienceUnavailableError):
        raise safe_error(
            e, status_code=503, error_code="audience_unavailable",
            message=svc._AUDIENCE_UNAVAILABLE_MESSAGE, context="mock_exams",
        )
    if isinstance(e, svc.SittingLookupUnavailableError):
        raise HTTPException(503, str(e))
    if isinstance(e, svc.NotFoundError):
        raise HTTPException(404, str(e))
    if isinstance(e, (svc.WindowClosedError, svc.NotEligibleError, PermissionError)):
        raise HTTPException(403, str(e))
    if isinstance(e, svc.WritingDraftMovedError):
        raise HTTPException(409, e.to_detail())
    if isinstance(e, svc.SittingConflictError):
        raise HTTPException(409, str(e))
    if isinstance(e, (svc.MockExamError, HTTPException)):
        raise HTTPException(400, str(e))
    # PC-J225: any other exception (a driver error quoting the path value, a
    # ValueError from parsing) is not a message written for the student.
    logger.warning("[mock-exams] unexpected %s mapped to 400", e.__class__.__name__)
    raise HTTPException(400, _UNEXPECTED_ERROR_MESSAGE)


class AttachBody(BaseModel):
    section: str                       # listening | reading | writing_task1 | writing_task2
    attempt_id: str


class SpeakingBody(BaseModel):
    session_ids: list[str] = Field(default_factory=list)


class WritingBody(BaseModel):
    task1_text: str = ""
    task2_text: str = ""
    base_saved_at: str | None = None


class SectionSubmitBody(BaseModel):
    task1_text: str = ""
    task2_text: str = ""
    base_saved_at: str | None = None


class IntegrityBody(BaseModel):
    """Absolute running totals from the runner, not deltas — the client keeps
    them in localStorage so they survive a reload, and the server takes the max,
    which makes retries idempotent and makes the value un-decreasable.

    DELIBERATELY UNCONSTRAINED at this boundary. record_integrity() sanitises
    field by field — junk is dropped, never raised, because a SOFT signal must
    never be able to break an exam. Constrained `int = Field(ge=0)` fields
    undid that: a mixed payload like {"blur_count": "bad", "offline_events": 2}
    was rejected wholesale with a 422 before the service ever saw it, so the
    VALID counter was lost too (Codex review, PR #849).
    """

    blur_count:     object | None = None
    blur_seconds:   object | None = None
    resumes:        object | None = None
    offline_events: object | None = None


@router.get("")
async def list_open(authorization: str | None = Header(default=None)):
    """Open exams the student can start (published + is_open + cohort-eligible)."""
    user = await get_supabase_user(authorization)
    try:
        return {"exams": await asyncio.to_thread(svc.list_open_exams, user["id"])}
    except svc.AudienceUnavailableError as e:
        raise safe_error(
            e, status_code=503, error_code="audience_unavailable",
            message=svc._AUDIENCE_UNAVAILABLE_MESSAGE, context="mock_exams",
        )


@router.get("/my-sittings")
async def my_sittings(authorization: str | None = Header(default=None)):
    """The caller's own sittings (resume targets + released results) — powers the
    student home's mock section + result tile."""
    user = await get_supabase_user(authorization)
    return {"sittings": await asyncio.to_thread(svc.list_my_sittings, user["id"])}


@router.post("/{code}/sittings", responses=MAINTENANCE_RESPONSES)
async def open_sitting(code: str, authorization: str | None = Header(default=None)):
    user = await get_supabase_user(authorization)
    try:
        return await _student_write(user["id"], svc.create_sitting, user["id"], code)
    except Exception as e:  # noqa: BLE001 — mapped to HTTP below
        _raise_for(e)


@router.get("/sittings/{sitting_id}")
async def get_sitting_state(
    sitting_id: str, authorization: str | None = Header(default=None),
):
    user = await get_supabase_user(authorization)
    try:
        return await asyncio.to_thread(_sitting_state_sync, sitting_id, user["id"])
    except svc.AudienceUnavailableError as e:
        raise safe_error(
            e, status_code=503, error_code="audience_unavailable",
            message=svc._AUDIENCE_UNAVAILABLE_MESSAGE, context="mock_exams",
        )


def _sitting_state_sync(sitting_id: str, user_id) -> dict:
    """Body of GET /sittings/{id} after auth. Every step is a sync PostgREST /
    Storage call, so it runs in ONE worker thread (PC-J423) — the runner polls
    this during a live exam and must not hold the event loop."""
    sitting = svc.get_sitting(sitting_id)
    if not sitting:
        raise HTTPException(404, "Sitting không tồn tại.")
    if str(sitting.get("user_id")) != str(user_id):
        raise HTTPException(403, "Sitting không thuộc về bạn.")
    exam = svc.get_published_exam_by_id(sitting["mock_exam_id"])
    self_paced = None
    if svc.is_retake(exam) and svc.is_self_paced_chain(sitting, exam):
        # EXAMMOCK-0071 FR-014 / plan 5.5: back to back. The server stamps
        # each due start first, so the sitting's own clocks below already
        # hold the next section and there is no "between sections" answer.
        sitting, timeline = svc.advance_self_paced(sitting, exam)
        if timeline.current_section:
            # The shared timeline decides, never the per-section stamps: a
            # section past its deadline that the reaper has not collected yet
            # is still started and unsubmitted, but the chain has moved on
            # (CR #2581, Codex P1). With a gap > 0 this is the next section,
            # with its future start.
            active, time_left = timeline.current_section, timeline.section_time_left_seconds
        else:
            # Every section has ended: "done", or the last one with 0 s while
            # the reaper collects it.
            active, time_left = svc.retake_active_section(sitting, exam)
        assigned = sitting.get("assigned_skills") or []
        self_paced = svc.self_paced_state(sitting, exam, timeline)
    elif svc.is_retake(exam):
        # Per-student: active section + countdown come from THIS sitting's own
        # clocks, and the runner shows only the assigned skills.
        active, time_left = svc.retake_active_section(sitting, exam)
        assigned = sitting.get("assigned_skills") or []
    else:
        active = (exam or {}).get("active_section") or "not_started"
        time_left = svc.section_time_remaining_seconds(exam, active) if exam else None
        assigned = sitting.get("assigned_skills")
        if assigned is not None and active in svc._LRW_ORDER and active not in assigned:
            active, time_left = "not_started", None
        # THE PAUSE APPLIES TO THE STUDENT TOO. `/collect` sets
        # collected_section synchronously and sweeps the sittings in the
        # BACKGROUND, and it deliberately leaves active_section alone — so
        # between the two, a student whose row has not been swept yet still saw
        # an open section with a running clock, while the invigilator had just
        # been told the class was in a clock-free break. The live console was
        # fixed for this; the student endpoint was not (Codex adversarial
        # review, 2026-07-26).
        if (exam or {}).get("collected_section") == active:
            time_left = None
    content = svc.get_exam_content_for_sitting(sitting)
    # Owner checked above; Task 1 chart refs become short-lived signed URLs.
    attach_signed_image_urls([content.get("writing_task1"), content.get("writing_task2")])
    speaking_resume = None
    if content.get("has_speaking") and not sitting.get("speaking_completed_at"):
        try:
            speaking_resume = svc.sitting_speaking_resume_summary(sitting_id, user_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("[mock-exams] speaking_resume lookup failed sitting=%s: %s", sitting_id, exc)
        if (speaking_resume or {}).get("already_submitted"):
            # The summary just recorded the submitted Speaking on this sitting.
            # Return the row as it is now, not the copy read above, or the room
            # keeps offering Start Speaking.
            try:
                sitting = svc.get_sitting(sitting_id) or sitting
            except Exception as exc:  # noqa: BLE001
                logger.warning("[mock-exams] sitting re-read failed sitting=%s: %s", sitting_id, exc)
    return {
        "sitting": sitting,
        "exam": content,
        # The learner API keeps the legacy name until G08 switches; the new
        # name is additive (MOCKORG-0086 plan 5.5 point 2).
        "exam_mode": mock_exam_modes.legacy_name((exam or {}).get("exam_mode") or "sequential"),
        "exam_mode_v2": mock_exam_modes.normalize((exam or {}).get("exam_mode") or "sequential"),
        "assigned_skills": assigned,
        "active_section": active,
        # The canonical pause marker, so the runner can close the paper without
        # waiting for its own sitting to be swept. None for retake (no shared
        # collect step exists in that mode).
        "collected_section": (
            None if svc.is_retake(exam) else (exam or {}).get("collected_section")
        ),
        "section_time_left_seconds": time_left,
        # Full length of the open section. With time_left it gives ELAPSED,
        # which is what a resuming Listening runner needs to seek the audio to
        # the point the rest of the room is already at (the shared clock is on
        # the exam, not on the student's own start click).
        "section_duration_seconds": (
            svc.section_duration_seconds(exam, active) if exam else None
        ),
        # FR-014: per-section state of a back-to-back self-paced sitting
        # (null for every other sitting, and always while the flag is off).
        "self_paced": self_paced,
        "speaking_resume": speaking_resume,
    }


@router.post("/sittings/{sitting_id}/sections/{section}/flush-ack")
async def acknowledge_collection_flush(
    sitting_id: str,
    section: str,
    authorization: str | None = Header(default=None),
):
    """ACK that this student's final autosave completed after admin collect.

    The admin sweep waits for this canonical per-sitting signal for a bounded
    grace window.  Auth ownership and the shared collected-section marker are
    both enforced in the service; a client cannot ACK another sitting or a
    section that is still open.
    """
    user = await get_supabase_user(authorization)
    try:
        return await _student_write(
            user["id"], svc.acknowledge_collection_flush, sitting_id, user["id"], section)
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/sittings/{sitting_id}/sections/{section}/start")
async def start_section(
    sitting_id: str, section: str,
    authorization: str | None = Header(default=None),
):
    """Retake only: the student begins a section — stamps its per-sitting clock
    so the countdown + auto-submit start. Sequential opens sections via the
    admin's advance instead."""
    user = await get_supabase_user(authorization)
    try:
        return await _student_write(user["id"], svc.start_section, sitting_id, user["id"], section)
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/sittings/{sitting_id}/attach")
async def attach_attempt(
    sitting_id: str, body: AttachBody,
    authorization: str | None = Header(default=None),
):
    user = await get_supabase_user(authorization)
    try:
        return await _student_write(
            user["id"], svc.attach_attempt, sitting_id, user["id"], body.section, body.attempt_id)
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/sittings/{sitting_id}/writing")
async def submit_writing(
    sitting_id: str, body: WritingBody,
    authorization: str | None = Header(default=None),
):
    user = await get_supabase_user(authorization)
    try:
        kwargs = {"base_saved_at": body.base_saved_at} if "base_saved_at" in body.model_fields_set else {}
        return await _student_write(
            user["id"], svc.submit_writing, sitting_id, user["id"], body.task1_text, body.task2_text,
            **kwargs)
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/sittings/{sitting_id}/sections/{section}/submit")
async def submit_section(
    sitting_id: str, section: str, body: SectionSubmitBody,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(default=None),
):
    """Collect ONE section (listening/reading/writing). No early manual
    submit exists client-side — this fires when that section's shared clock
    hits 0. Finalises the sitting once every configured section is in.

    On a Writing submit, auto-start AI grading for the essays this promoted so
    they land 'graded' + ready for admin review without a manual "Bắt đầu chấm"
    click (the review + release still gate on the admin approving each)."""
    user = await get_supabase_user(authorization)
    queued: list = []
    try:
        result = await _student_write(
            user["id"], _submit_section_sync, sitting_id, user["id"], section, body, queued,
        )
    except asyncio.CancelledError:
        # PC-J468: _student_write re-raises only once the thread has ended, so
        # the claim may already have moved the essays pending→grading, and a
        # resubmit cannot claim them again. No response will run BackgroundTasks.
        for essay_id, job_id in queued:
            _dispatch_cancelled_submit_grading(essay_id, job_id)
        raise
    for essay_id, job_id in queued:
        background_tasks.add_task(essay_service._bg_grade_essay, essay_id, job_id)
    return result


# Strong references to the grading tasks of cancelled submits until they end.
_cancelled_submit_gradings: set = set()


def _dispatch_cancelled_submit_grading(essay_id: str, job_id: str) -> None:
    async def _run() -> None:
        try:
            await essay_service._bg_grade_essay(essay_id, job_id)
        except Exception:  # noqa: BLE001 — same as a crashed BackgroundTask
            logger.exception("[grade %s] cancelled-submit dispatch failed", essay_id)

    task = asyncio.create_task(_run())
    _cancelled_submit_gradings.add(task)
    task.add_done_callback(_cancelled_submit_gradings.discard)


def _submit_section_sync(sitting_id: str, user_id, section: str,
                         body: SectionSubmitBody, queued: list):
    """Sync body of the section submit, run in ONE worker thread (PC-J423).
    Returns the result and appends the claimed grading jobs to ``queued`` as
    soon as the claim returns, so a cancelled request still sees them (PC-J468).
    Same order of writes as before."""
    try:
        kwargs = {"base_saved_at": body.base_saved_at} if "base_saved_at" in body.model_fields_set else {}
        result = svc.submit_section(
            sitting_id, user_id, section, body.task1_text, body.task2_text,
            **kwargs,
        )
    except Exception as e:  # noqa: BLE001
        _raise_for(e)

    if section == "writing":
        # Re-read the sitting: submit_section's returned dict may predate the
        # promote update, but the persisted row carries the stamped essay ids.
        # Only essays meeting the IELTS word minimum are auto-graded; a too-short
        # task is left 'pending' for the admin to decide in the Mock queue tab.
        sitting = svc.get_sitting(sitting_id) or {}
        graded = svc.claim_mock_writing_grading(
            [sitting.get("essay_task1_id"), sitting.get("essay_task2_id")]
        )
        queued.extend(graded["queued"])
    return result


@router.post("/sittings/{sitting_id}/integrity")
async def record_integrity(
    sitting_id: str, body: IntegrityBody,
    authorization: str | None = Header(default=None),
):
    """Soft integrity counters from the runner (tab hidden, resumes, drops).

    INFORMATIONAL ONLY — never auto-penalises, never feeds a band. Lets an
    examiner looking at a surprising result see whether the tab was hidden for
    ten minutes or the connection died six times, instead of guessing.
    Monotonic + idempotent, so a retry cannot inflate or erase anything."""
    user = await get_supabase_user(authorization)
    try:
        return await _student_write(
            user["id"], svc.record_integrity, sitting_id, user["id"], body.model_dump())
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.post("/sittings/{sitting_id}/speaking")
async def record_speaking(
    sitting_id: str, body: SpeakingBody,
    authorization: str | None = Header(default=None),
):
    user = await get_supabase_user(authorization)
    try:
        return await _student_write(
            user["id"], svc.record_speaking, sitting_id, user["id"], body.session_ids)
    except Exception as e:  # noqa: BLE001
        _raise_for(e)


@router.get("/sittings/{sitting_id}/result")
async def get_result(
    sitting_id: str, authorization: str | None = Header(default=None),
):
    """The TRF result — 403 until the sitting is released (server-side seal)."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(_result_sync, sitting_id, user["id"])


def _sitting_skills(
    sitting: dict,
    final_bands: dict,
    *,
    exam: dict | None = None,
    exam_loaded: bool = False,
):
    """svc.sitting_skills, or None when the lookup fails: the TRF then names no
    missing skill rather than guess one the student was never set."""
    try:
        return svc.sitting_skills(sitting, final_bands, exam=exam, exam_loaded=exam_loaded)
    except Exception:
        logger.warning("[mock-result] sitting_skills lookup failed sitting=%s",
                       sitting.get("id"), exc_info=True)
        return None


def _assignment_fields(
    sitting: dict,
    sitting_skills,
    user_id,
    *,
    exam: dict | None = None,
    exam_loaded: bool = False,
) -> dict:
    """RESULTSHEET-0065 plan 5.1 / FR-054, read-only. `is_assigned` is True when
    the exam is set for a class (`mock_exams.cohort_id`) OR THIS learner is a
    selected entry on its audience list (G09-T31: a learner added on their own
    has no cohort). An exam that has an audience list the learner is not
    selected on, and an open exam, give False. None when the state cannot be
    read: the sheet then draws no Overall line rather than guess.
    `assigned_skills` is the skills this sitting ran, so a partial sitting never
    earns an Overall. There is no stored test kind to report, so none is
    invented."""
    try:
        exam_row = exam if exam_loaded else svc.get_published_exam_by_id(sitting.get("mock_exam_id"))
        if not exam_row or sitting_skills is None:
            # Without the skills this sitting ran, `assigned_skills` is null, which
            # the sheet reads as "all four": say "unknown" instead of guessing.
            assigned = None
        elif exam_row.get("cohort_id"):
            assigned = True
        else:
            assigned = bool(svc._audience_row(exam_row.get("id") or sitting.get("mock_exam_id"), user_id))
    except Exception:
        logger.warning("[mock-result] assignment lookup failed sitting=%s",
                       sitting.get("id"), exc_info=True)
        assigned = None
    return {
        "is_assigned":     assigned,
        "assigned_skills": list(sitting_skills) if sitting_skills is not None else None,
    }


def _is_missing_score_edits_table(exc: Exception) -> bool:
    low = str(exc).lower()
    if "pgrst205" in low or "42p01" in low:
        return "mock_exam_score_edits" in low or "could not find the table" in low
    return "mock_exam_score_edits" in low and (
        "does not exist" in low or "could not find the table" in low
    )


def _score_edit_metadata(sitting_id: str) -> dict:
    """Learner-safe metadata for post-release band edits (MOCKORG-0086 FR-148).

    Returns ONLY ``skill`` and ``edited_at`` (latest edit per skill, newest
    first) — NEVER ``reason``, ``actor_id``, or staff names — plus a flag when
    a Writing/Speaking band was edited so the UI can warn that the linked
    essay/speaking feedback still shows the previous band.
    """
    try:
        from database import supabase_admin
        rows = (supabase_admin.table("mock_exam_score_edits")
                .select("skill, created_at")
                .eq("sitting_id", str(sitting_id))
                .order("created_at", desc=True)
                .execute()).data or []
    except Exception as exc:
        if _is_missing_score_edits_table(exc):
            return {
                "score_edits": [],
                "stale_feedback_skills": [],
                "feedback_predates_score_edit": False,
            }
        logger.warning("[mock-result] score edit lookup failed sitting=%s",
                       sitting_id, exc_info=True)
        return {
            "score_edits": None,
            "stale_feedback_skills": None,
            "feedback_predates_score_edit": None,
        }
    latest_by_skill: dict[str, dict] = {}
    for row in sorted(rows, key=lambda r: str(r.get("created_at") or ""), reverse=True):
        skill = row.get("skill")
        if skill and skill not in latest_by_skill:
            latest_by_skill[skill] = {
                "skill": skill,
                "edited_at": row.get("created_at"),
            }
    edits = list(latest_by_skill.values())
    stale = [e["skill"] for e in edits if e["skill"] in ("writing", "speaking")]
    return {
        "score_edits": edits,
        "stale_feedback_skills": stale,
        "feedback_predates_score_edit": bool(stale),
    }


def _result_sync(sitting_id: str, user_id) -> dict:
    """Sync body of GET /sittings/{id}/result after auth, run in ONE worker
    thread (PC-J423) so the reads never hold the event loop."""
    sitting = svc.get_sitting(sitting_id)
    if not sitting:
        raise HTTPException(404, "Sitting không tồn tại.")
    if str(sitting.get("user_id")) != str(user_id):
        raise HTTPException(403, "Sitting không thuộc về bạn.")
    if sitting.get("status") != "released":
        raise HTTPException(403, "Kết quả đang chờ giám khảo duyệt.")

    review = review_wf.get_review_for_sitting(sitting_id)
    if not review:
        raise HTTPException(404, "Chưa có hồ sơ kết quả.")

    # Only surface a Writing-feedback link for an essay that was actually
    # DELIVERED — release leaves a still-'graded' essay untouched, and
    # writing-result.html only shows feedback for 'delivered', so an
    # undelivered id would be a dead-end link (2026-07-12).
    e1, e2 = sitting.get("essay_task1_id"), sitting.get("essay_task2_id")
    delivered = essay_service.delivered_essay_ids([e1, e2])
    final_bands = review.get("final_bands") or {}
    # Mục 1214 (D-1580): read the mock_exams row ONCE and pass it down to
    # _sitting_skills, _assignment_fields, and writing_task_states.
    exam = None
    exam_load_failed = False
    try:
        exam = svc.get_published_exam_by_id(sitting.get("mock_exam_id"))
    except Exception:
        exam_load_failed = True
        logger.warning("[mock-result] exam lookup failed sitting=%s",
                       sitting.get("id"), exc_info=True)
    sitting_skills = _sitting_skills(sitting, final_bands, exam=exam, exam_loaded=True)
    tasks_set = svc.writing_tasks_set(exam) if not exam_load_failed else []
    writing_tasks_arg = tasks_set or None
    if writing_tasks_arg is None and not exam_load_failed and (
        sitting_skills is None or "writing" in sitting_skills
    ):
        logger.warning(
            "[mock-result] writing_tasks_set empty; keeping both tasks sitting=%s exam=%s",
            sitting.get("id"),
            sitting.get("mock_exam_id"),
        )
    writing_tasks = svc.writing_task_states(
        sitting, delivered, tasks_set=writing_tasks_arg,
        task_types=svc.exam_writing_task_types(exam),
    )
    if sitting_skills is not None and "writing" not in sitting_skills:
        # An exam without Writing prompts has nothing to report per task; two
        # "Bạn chưa nộp bài" cards would blame the student for an empty step.
        writing_tasks = []
    return {
        "sitting_id":           sitting_id,
        "final_bands":          final_bands,
        # G02-T05: the TRF draws an Overall only once enough skills are banded.
        **svc.overall_readiness(final_bands),
        # The skills THIS sitting ran, so the TRF names only those as missing:
        # an L/R-only retake must not be told Writing/Speaking are "còn thiếu".
        "sitting_skills":       sitting_skills,
        # RESULTSHEET-0065 T22: inputs of the shared Overall rule (read-only).
        **_assignment_fields(sitting, sitting_skills, user_id, exam=exam, exam_loaded=True),
        "examiner_comment_vi":  review.get("examiner_comment_vi"),
        # Only the notes meant for the learner; staff telemetry is stored beside them.
        "per_skill_notes":      {k: v for k, v in (review.get("per_skill_notes") or {}).items()
                                 if k in ("listening", "reading", "writing", "speaking")},
        "released_at":          review.get("released_at"),
        # so the TRF page can link to the detailed chữa bài / Writing feedback
        # for each skill — only reachable once release_results() has flipped
        # sealed=False (L/R) and delivered the essays (Writing), the same gates
        # the review / my-essays endpoints themselves enforce (2026-07-12).
        "listening_attempt_id": sitting.get("listening_attempt_id"),
        "reading_attempt_id":   sitting.get("reading_attempt_id"),
        "essay_task1_id":       e1 if str(e1) in delivered else None,
        "essay_task2_id":       e2 if str(e2) in delivered else None,
        # Per-task Writing outcome. The two ids above only ever surfaced a link
        # for a readable essay and said NOTHING about a task that never got
        # graded — the student saw one link, one silent gap, no explanation.
        # This lets the TRF show the graded task AND state why the other is
        # absent (2026-07-15).
        #
        # Empty when the sitting has no Writing at all (an L/R-only retake) —
        # writing_task_states decides that off the sitting's own assigned_skills.
        "writing_tasks":        writing_tasks,
        # Why a Listening/Reading skill carries no band. The grid lists only
        # banded skills, so a bandless one vanished with no explanation — the
        # same silent gap the Writing cards fixed (2026-07-15).
        "lr_skills":            svc.lr_skill_states(sitting),
        # The admin's retest decision per skill, so the TRF can tell the student
        # which skills to redo. Absent/false = not flagged.
        "retest_flags":         {k: bool(v) for k, v in (review.get("retest_flags") or {}).items() if v},
        # Post-release band edits (skill + edited_at only, never reason/actor).
        **_score_edit_metadata(sitting_id),
    }
