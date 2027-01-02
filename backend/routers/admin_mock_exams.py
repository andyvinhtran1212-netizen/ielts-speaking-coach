"""routers/admin_mock_exams.py — admin CRUD for 4-skill mock exams (Phase 1).

Admin-gated (require_admin). Manages the exam DEFINITION, the SEQUENTIAL
section gate, and the per-exam sitting roster (list + void). The review
console lives in admin_mock_reviews.py.

  GET   /admin/mock-exams                       — all exams (incl. drafts)
  POST  /admin/mock-exams                        — create an exam definition
  PATCH /admin/mock-exams/{id}                   — edit / publish / archive
  POST  /admin/mock-exams/{id}/open              — live open/close toggle
  POST  /admin/mock-exams/{id}/advance           — open the NEXT seated section
  GET   /admin/mock-exams/{id}/section-progress  — active section + submitted/total
  GET   /admin/mock-exams/{id}/sittings          — sitting roster for an exam
  POST  /admin/mock-exams/sittings/{id}/void     — void a sitting (retake/tech)
  POST  /admin/mock-exams/sittings/{id}/retest   — early "cần test lại" toggle
  GET   /admin/mock-exams/reading-tests          — published reading tests for the
                                                    create-exam picker (a test may be
                                                    reused across several mock exams)
  GET   /admin/mock-exams/picker                 — bounded cross-skill create picker
  GET   /admin/mock-exams/{id}/retest-summary    — per-skill "cần test lại" counts
  GET   /admin/mock-exams/{id}/roster            — class roster grid (per-skill snapshot)
  POST  /admin/mock-exams/{id}/writing/bulk-grade — queue many sittings' Writing at once
  POST  /admin/mock-exams/{id}/bulk-claim        — nhận many reviews at once
  POST  /admin/mock-exams/{id}/bulk-final-bands  — chốt band from the pre-filled values
  POST  /admin/mock-exams/{id}/bulk-release      — công bố many sittings' results
  GET   /admin/mock-exams/{id}/assignments       — per-student retake assignments
  POST  /admin/mock-exams/{id}/assignments       — assign retake exam to students
  DELETE /admin/mock-exams/{id}/assignments/{sid}— un-assign one student
  MOCKORG-0086 G09-T33 (flag mock_exam_audiences; needs migrations 445–448):
  GET   /admin/mock-exams/{id}/events            — exam timeline (Nhật ký)
  POST  /admin/mock-exams/{id}/extra-time        — extra time for one person (self-paced)
  POST  /admin/mock-exams/{id}/room-message      — message to a live room
  POST  /admin/mock-exams/{id}/release           — release the whole exam (idempotent)
  POST  /admin/mock-exams/sittings/{id}/score-edit — band change after release, with reason
  GET   /admin/mock-exams/{id}/analysis          — band distribution, medians, pacing
"""
from __future__ import annotations

import asyncio
import inspect
import logging
import weakref
from contextlib import suppress
from datetime import timezone
from typing import Annotated, Literal

from fastapi import APIRouter, BackgroundTasks, Body, Header, HTTPException, Query
from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, model_validator
from typing_extensions import NotRequired, TypedDict

from routers.admin import require_admin
from services.cohort_assignment_service import normalize_deadline
from services.errors import safe_error
from services import essay_service
from services import mock_exam_assignment_service as assign_svc
from services import mock_exam_audience_service as audience_svc
from services import mock_exam_display_state as display_svc
from services import mock_exam_modes
from services import mock_exam_room_service as room_svc
from services import mock_exam_service as svc
from services import mock_review_workflow as wf
from services.errors import safe_error

router = APIRouter(prefix="/admin/mock-exams", tags=["admin-mock-exams"])
logger = logging.getLogger(__name__)


# Keep exam validation/publication and assignment batches/refreshes serial.
# Strong references in holders/waiters retain a lock only while it is in use.
_assignment_write_locks: weakref.WeakValueDictionary = weakref.WeakValueDictionary()


async def _assignment_write(exam_id, fn, *args, **kwargs):
    key = str(exam_id).lower()
    lock = _assignment_write_locks.get(key)
    if lock is None:
        lock = _assignment_write_locks[key] = asyncio.Lock()
    async with lock:
        work = asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs))
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            # Threads cannot be interrupted. A cancelled request must retain
            # the exam lock until its entire edit, write/refresh or remove finishes.
            while not work.done():
                with suppress(asyncio.CancelledError):
                    await asyncio.wait({work})
            if not work.cancelled():
                work.exception()
            raise


# Backfill reads missing links before creating essays. Keep same-exam promotes
# serial, including after cancellation while their worker is still writing.
_writing_promote_locks: weakref.WeakValueDictionary = weakref.WeakValueDictionary()


async def _writing_promote(exam_id):
    key = str(exam_id).lower()
    lock = _writing_promote_locks.get(key)
    if lock is None:
        lock = _writing_promote_locks[key] = asyncio.Lock()
    async with lock:
        work = asyncio.ensure_future(asyncio.to_thread(svc.backfill_promote_writing, exam_id))
        try:
            return await asyncio.shield(work)
        except asyncio.CancelledError:
            while not work.done():
                with suppress(asyncio.CancelledError):
                    await asyncio.wait({work})
            if not work.cancelled():
                work.exception()
            raise


# Strong references to dispatches of cancelled requests until they end.
_cancelled_dispatches: set = set()


def _dispatch_detached(fn, *args) -> None:
    """Run a BackgroundTasks-style job without a response to own it."""
    async def _run() -> None:
        try:
            if inspect.iscoroutinefunction(fn):
                await fn(*args)
            else:
                await asyncio.to_thread(fn, *args)
        except Exception:  # noqa: BLE001 — same as a crashed BackgroundTask
            logger.exception("[admin-mock] cancelled-request dispatch failed: %s", fn.__name__)

    task = asyncio.create_task(_run())
    _cancelled_dispatches.add(task)
    task.add_done_callback(_cancelled_dispatches.discard)


async def _claim_then_dispatch(claim, background_tasks: BackgroundTasks):
    """Run the sync ``claim`` in a worker thread; it returns ``(result, jobs)``
    with ``jobs`` as ``(fn, *args)`` tuples that its writes made this request
    responsible for. Normally they run as BackgroundTasks. A cancelled request
    never sends a response, so BackgroundTasks never run, while the thread's
    claim still commits: wait for the thread and give the jobs their own task."""
    work = asyncio.ensure_future(asyncio.to_thread(claim))
    try:
        result, jobs = await asyncio.shield(work)
    except asyncio.CancelledError:
        while not work.done():
            with suppress(asyncio.CancelledError):
                await asyncio.wait({work})
        if not work.cancelled() and work.exception() is None:
            for fn, *args in work.result()[1]:
                _dispatch_detached(fn, *args)
        raise
    for fn, *args in jobs:
        background_tasks.add_task(fn, *args)
    return result


def _window_instant(value) -> str | None:
    """open_from/open_until input → UTC ISO string, as Writing deadlines.

    A naive value is Vietnam wall time (not the server's or Postgres session
    zone), a date-only value gets the class default time, an aware value keeps
    its instant. Malformed/blank input is a 422 instead of reaching the
    timestamptz column as free text."""
    if value is None:
        return None
    try:
        return normalize_deadline(value).astimezone(timezone.utc).isoformat()
    except OverflowError as exc:
        raise ValueError("Thời điểm nằm ngoài khoảng hợp lệ") from exc


WindowInstant = Annotated[str | None, BeforeValidator(_window_instant)]


_EXAM_MODE_PATTERN = r"^(live|self_paced|sequential|retake)$"


def _stored_mode(payload: dict) -> dict:
    """Write the legacy name: before migration 446 the CHECK constraint on an
    unmigrated database and ``fn_set_exam_mode`` accept only those."""
    if payload.get("exam_mode") is not None:
        payload["exam_mode"] = mock_exam_modes.legacy_name(payload["exam_mode"])
    return payload


_SKILL = Literal["listening", "reading", "writing", "speaking"]
# Columns from migration 445 (MOCKORG-0086): accepted only with the flag on.
_FIELDS_445 = ("skills", "allow_early_advance", "starts_at", "draft_state")


def _audience_error(exc: "audience_svc.AudienceError") -> HTTPException:
    return HTTPException(exc.status, {"code": exc.code, "message": exc.message, **exc.extra})


async def _note(exam_id: str, kind: str, payload: dict, actor_id: str | None) -> None:
    """Timeline row for an action that has already committed (G09-T33). With
    the flag off it writes nothing; a failure is logged and never fails the
    request (mock_exam_room_service.record_event_quietly)."""
    await asyncio.to_thread(room_svc.record_event_quietly, exam_id, kind, payload,
                            actor_id=actor_id)


def _require_445_flag(payload: dict) -> None:
    if any(payload.get(f) is not None for f in _FIELDS_445) and not audience_svc.enabled():
        raise HTTPException(409, {"code": "audiences_disabled",
                                  "message": "Các trường kỳ thi mới chưa bật (cờ mock_exam_audiences)."})


class AdminMockExamListRow(BaseModel):
    # The admin list returns the full persisted exam definition for existing
    # consumers. Pin the operational fields while retaining additive columns.
    model_config = ConfigDict(extra="allow")

    id: str
    code: str
    title: str
    status: Literal["draft", "published", "archived"]
    # Legacy name for the current console; ``exam_mode_v2`` carries the new
    # name (MOCKORG-0086 plan 5.5) until G09-T32/T34 switch the admin UI.
    exam_mode: Literal["sequential", "retake"]
    exam_mode_v2: Literal["live", "self_paced"]
    is_open: bool

    @model_validator(mode="before")
    @classmethod
    def _both_mode_names(cls, data):
        # The stored value may carry either name (before or after mig 446).
        if isinstance(data, dict):
            stored = data.get("exam_mode") or "sequential"
            data = {**data, "exam_mode": mock_exam_modes.legacy_name(stored),
                    "exam_mode_v2": mock_exam_modes.normalize(stored)}
        return data
    active_section: Literal["not_started", "listening", "reading", "writing", "done"]
    created_at: str
    review_eligible: bool
    # MOCKORG-0086 FR-140 (services/mock_exam_display_state.py). ``None`` when
    # the sittings read failed; ``audience_count`` is ``None`` with the
    # mock_exam_audiences flag off or when the count failed.
    display_state: Literal["draft", "scheduled", "open", "running", "grading",
                           "released", "ended", "archived"] | None = None
    audience_count: int | None = None
    # FR-143: the Listening seat clock (audio + buffer); None without Listening.
    listening_seconds: int | None = None


class AdminMockExamListResponse(BaseModel):
    exams: list[AdminMockExamListRow]


class AdminExamPickerRow(BaseModel):
    id: str
    title: str
    test_id: str | None = None
    task_type: str | None = None
    test_type: str | None = None
    passage_count: int | None = None
    total_questions: int | None = None
    is_public: bool | None = None
    part: int | None = None
    active_question_count: int | None = None
    required_question_count: int | None = None
    eligible: bool | None = None


class AdminExamPickerPage(BaseModel):
    items: list[AdminExamPickerRow]
    total: int
    limit: int
    offset: int


class ExamCreate(BaseModel):
    code: str
    title: str
    private_content_copy: Literal[True] = True
    # Either naming is accepted (MOCKORG-0086 FR-143); stored under the
    # legacy name until migration 446.
    exam_mode: str = Field(default="live", pattern=_EXAM_MODE_PATTERN)
    listening_test_id: str | None = None
    reading_test_id: str | None = None
    listening_is_public: bool | None = None
    reading_is_public: bool | None = None
    writing_task1_prompt_id: str | None = None
    writing_task2_prompt_id: str | None = None
    speaking_topic_set: dict = Field(default_factory=dict)
    total_minutes: int | None = None
    reading_minutes: int | None = None
    writing_minutes: int | None = None
    open_from: WindowInstant = None
    open_until: WindowInstant = None
    cohort_id: str | None = None
    review_sla_days: int | None = None
    web_explanation_mode: str = Field(
        default="disabled", pattern=r"^(disabled|with_result|admin_release)$"
    )
    web_explanation_content_version: str | None = None
    post_test_capture_required: bool = True
    # MOCKORG-0086 FR-141 (migration 445; flag mock_exam_audiences). Written by
    # a PATCH right after create: the create RPC does not know these columns.
    skills: list[_SKILL] | None = Field(default=None, min_length=1)
    allow_early_advance: bool | None = None
    starts_at: WindowInstant = None
    draft_state: dict | None = None


class ExamPatch(BaseModel):
    title: str | None = None
    exam_mode: str | None = Field(default=None, pattern=_EXAM_MODE_PATTERN)
    listening_test_id: str | None = None
    reading_test_id: str | None = None
    writing_task1_prompt_id: str | None = None
    writing_task2_prompt_id: str | None = None
    speaking_topic_set: dict | None = None
    total_minutes: int | None = None
    reading_minutes: int | None = None
    writing_minutes: int | None = None
    open_from: WindowInstant = None
    open_until: WindowInstant = None
    cohort_id: str | None = None
    review_sla_days: int | None = None
    status: str | None = None      # draft | published | archived
    web_explanation_mode: str | None = Field(
        default=None, pattern=r"^(disabled|with_result|admin_release)$"
    )
    web_explanation_content_version: str | None = None
    post_test_capture_required: bool | None = None
    skills: list[_SKILL] | None = Field(default=None, min_length=1)
    allow_early_advance: bool | None = None
    starts_at: WindowInstant = None
    draft_state: dict | None = None


class AssignRow(BaseModel):
    user_id: str
    skills: list[str] = Field(default_factory=list)
    open_from: WindowInstant = None
    # Optional AT THE SCHEMA LEVEL, required by the service for any row that is
    # actually written. `assign()` documents that a row with no valid skill is
    # SKIPPED, and a skipped row has no window to validate — making this
    # unconditionally required let FastAPI 422 the whole batch before assign()
    # could skip it, so one skill-less row aborted every valid assignment
    # alongside it (Codex review, PR #839). Rows that do carry skills still get
    # a 400 from _validate_window when the deadline is missing.
    open_until: WindowInstant = Field(
        default=None,
        description=("Hạn đóng của bài test lại (ISO 8601). Bắt buộc với mọi "
                     "dòng CÓ kỹ năng; dòng không kỹ năng bị bỏ qua nên không cần."),
    )


class AssignBody(BaseModel):
    assignments: list[AssignRow] = Field(default_factory=list)
    source_exam_id: str | None = None


class VoidBody(BaseModel):
    reason: str = ""


class WritingNotApplicableBody(BaseModel):
    reason: str = Field(min_length=1, max_length=500)


class WritingNotApplicableResponse(BaseModel):
    sitting_id: str
    status: str | None = None
    writing_not_applicable: bool
    writing_not_applicable_at: str | None = None
    review_id: str | None = None
    already_marked: bool


class OpenBody(BaseModel):
    is_open: bool


class AdvanceBody(BaseModel):
    """The section the admin's screen was showing when they clicked.

    Sent so a duplicate click from a stale tab is REJECTED, not replayed: the
    optimistic compare-and-set alone only catches requests whose DB reads
    overlap, so two clicks where the first has already committed would both
    advance and the class would skip a section."""

    # REQUIRED, and validated. Accepting a missing/null/empty value let the
    # stale-screen check be bypassed entirely: a cached pre-deploy frontend or
    # any other caller sending {} would have TWO sequential requests each
    # compare against the freshly-read section and both succeed — advancing
    # not_started → listening → reading and skipping a section for the whole
    # class (Codex review, PR #842).
    from_section: str = Field(
        ..., pattern=r"^(not_started|listening|reading|writing)$",
        description="Phần mà màn hình của admin đang hiển thị lúc bấm.",
    )


class RetestBody(BaseModel):
    needs_retest: bool
    reason: str = ""


class BulkReleaseBody(BaseModel):
    sitting_ids: list[str] = Field(default_factory=list)


class BulkSittingsBody(BaseModel):
    """Selected roster rows for bulk-claim / bulk-final-bands. Neither carries
    bands or flags: the server derives them, so a stale tab cannot post a band."""

    sitting_ids: list[str] = Field(default_factory=list)


class RetestFlagsBody(BaseModel):
    # {skill: bool} — the skills the student must retake. Ticking a skill the
    # sitting does not carry is a 422 skill_not_in_sitting; an untick for one
    # is ignored (the console posts all four keys).
    retest_flags: dict[str, bool] = Field(default_factory=dict)


class BulkGradeBody(BaseModel):
    sitting_ids: list[str] = Field(default_factory=list)
    grading_tier: str = Field(default="standard", pattern=r"^(standard|instructor)$")
    analysis_level: int = Field(default=3, ge=1, le=5)
    selected_model: str = Field(
        default="gemini-2.5-pro",
        pattern=r"^(gemini-2\.5-pro|gemini-2\.5-flash|gemini-3\.5-flash|gemini-3\.8-flash)$",
    )


@router.get("", response_model=AdminMockExamListResponse)
async def list_exams(authorization: str | None = Header(default=None)):
    await require_admin(authorization)

    def _list():
        return display_svc.enrich_admin_list(svc.admin_list_exams(),
                                             audiences_enabled=audience_svc.enabled())
    return {"exams": await asyncio.to_thread(_list)}


@router.get("/reading-tests")
async def available_reading_tests(authorization: str | None = Header(default=None)):
    """Published reading tests for the "Tạo đề mới" picker. Deliberately does
    NOT hide tests already assigned to another mock exam — unlike the student
    practice list, a reading test may be reused across several mock exams."""
    await require_admin(authorization)
    return {"items": await asyncio.to_thread(svc.admin_available_reading_tests)}


@router.get("/picker", response_model=AdminExamPickerPage)
async def exam_picker_page(
    kind: Literal[
        "reading", "listening", "writing", "writing-task1", "writing-task2",
        "speaking-part1", "speaking-part2", "speaking-part3",
    ],
    q: str = Query(default="", max_length=100),
    limit: int = Query(default=25, ge=1, le=100),
    offset: int = Query(default=0, ge=0),
    authorization: str | None = Header(default=None),
):
    await require_admin(authorization)
    return await asyncio.to_thread(svc.admin_exam_picker_page, kind, q.strip(), limit, offset)


class ExamWriteResponse(BaseModel):
    """The persisted exam row, with additional columns from the database."""

    model_config = ConfigDict(extra="allow")

    id: str
    code: str
    title: str
    status: Literal["draft", "published", "archived"]


@router.post("", responses={200: {"model": ExamWriteResponse}})
async def create_exam(body: ExamCreate, authorization: str | None = Header(default=None)):
    admin = await require_admin(authorization)
    payload = _stored_mode(body.model_dump(exclude_none=True))
    await asyncio.to_thread(_require_445_flag, payload)
    extra = {f: payload.pop(f) for f in _FIELDS_445 if f in payload}
    if "skills" in extra:
        extra["skills"] = list(dict.fromkeys(extra["skills"]))
    try:
        created = await asyncio.to_thread(svc.admin_create_exam, payload, admin["id"])
        if extra and isinstance(created, dict) and created.get("id"):
            created = await _assignment_write(created["id"], svc.admin_update_exam,
                                              created["id"], extra, admin["id"])
        return created
    except svc.DuplicateExamCodeError as e:
        raise HTTPException(409, str(e))
    except svc.SpeakingLibraryUnavailableError as e:
        raise safe_error(
            e,
            status_code=503,
            error_code="speaking_library_unavailable",
            message=str(e),
            context="mock_exam_create_speaking_library",
        ) from e
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.patch("/{exam_id}", responses={200: {"model": ExamWriteResponse}})
async def update_exam(
    exam_id: str, body: ExamPatch, authorization: str | None = Header(default=None),
):
    admin = await require_admin(authorization)
    patch = _stored_mode(body.model_dump(exclude_none=True))
    await asyncio.to_thread(_require_445_flag, patch)
    if "skills" in patch:
        patch["skills"] = list(dict.fromkeys(patch["skills"]))
    if body.status is not None and body.status not in ("draft", "published", "archived"):
        raise HTTPException(400, "status không hợp lệ.")
    try:
        return await _assignment_write(exam_id, svc.admin_update_exam, exam_id, patch, admin["id"])
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))
    except svc.SittingConflictError as e:
        raise HTTPException(409, str(e))
    except svc.LiveEditCheckUnavailableError as e:
        # The central handler replaces a plain 5xx text with a generic line; only
        # the structured detail reaches the admin.
        raise safe_error(
            e, status_code=503, error_code="live_edit_check_unavailable",
            message="Chưa kiểm được kỳ có người đang thi không. Thử lại.",
        ) from e
    except svc.SpeakingLibraryUnavailableError as e:
        raise safe_error(
            e,
            status_code=503,
            error_code="speaking_library_unavailable",
            message=str(e),
            context="mock_exam_update_speaking_library",
        ) from e
    except svc.ExamContentNotSealedError as e:
        raise HTTPException(503, detail={"error_code": "exam_content_not_prepared", "message": str(e)})
    except ValueError as e:
        raise HTTPException(400, str(e))


@router.post("/{exam_id}/open")
async def set_open(
    exam_id: str, body: OpenBody, authorization: str | None = Header(default=None),
):
    """Live toggle — open the exam so students can start, or close it."""
    admin = await require_admin(authorization)
    try:
        out = mock_exam_modes.with_both_names(
            await asyncio.to_thread(svc.set_open, exam_id, body.is_open, admin["id"]))
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))
    except svc.SittingConflictError as e:
        raise HTTPException(409, str(e))
    await _note(exam_id, "room_opened" if body.is_open else "room_closed", {}, admin["id"])
    return out


@router.post("/{exam_id}/advance")
async def advance_section(
    exam_id: str,
    body: AdvanceBody,
    authorization: str | None = Header(default=None),
):
    """Open the NEXT seated section for every sitting under this exam —
    not_started → listening → reading → writing → done.

    The initial transition opens the first paper. Every later transition is
    accepted only after POST /collect has closed the current paper, waited for
    final-save ACKs, swept outstanding sittings, and published completion. This
    keeps direct API calls from bypassing the same coordination as the live UI.
    """
    admin = await require_admin(authorization)
    try:
        out = await asyncio.to_thread(svc.advance_section, exam_id, admin["id"], body.from_section)
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))
    except svc.SittingConflictError as e:
        raise HTTPException(409, str(e))
    except svc.MockExamError as e:
        raise safe_error(
            e, status_code=503, error_code="mock_advance_failed",
            message="Chưa chuyển được phần thi. Bạn tải lại trang để xem kỳ thi đang ở phần nào rồi thử lại.",
            context="admin_mock_exams.advance_section",
        )
    await _note(exam_id, "section_started",
                {"from_section": body.from_section,
                 "section": out.get("active_section") if isinstance(out, dict) else None},
                admin["id"])
    return out


@router.post("/{exam_id}/collect", status_code=202)
async def collect_section(
    exam_id: str,
    background_tasks: BackgroundTasks,
    # REQUIRED, and validated. Optional, it could simply be omitted — and the
    # stale-screen guard it exists for is skipped entirely: the service then
    # reads the CANONICAL active_section, so if another invigilator advanced
    # first this irreversibly collects the newly-opened paper the moment it
    # opened. That is precisely the race this parameter prevents (Codex review,
    # PR #843).
    from_section: str = Query(
        ...,
        # 'done' is a legitimate screen state for the RECOVERY path: re-sweeping
        # a section whose background sweep died is done from a monitor showing a
        # later section, and after the final advance that screen says 'done'.
        # Excluding it 422'd every recovery click after the exam finished — the
        # exact case the button exists for (Codex review, PR #844).
        pattern=r"^(listening|reading|writing|done)$",
        description="Phần mà màn hình của admin đang hiển thị lúc bấm Thu bài.",
    ),
    # The section to sweep. Defaults to the open one; an EARLIER one re-sweeps
    # it (recovery after a half-dead background sweep).
    section: str | None = Query(
        default=None, pattern=r"^(listening|reading|writing)$",
    ),
    authorization: str | None = Header(default=None),
):
    """THU BÀI for a section WITHOUT opening the next one.

    Lets the invigilator run the real sequence — take papers in, check everyone
    is accounted for, then hand out the next section — instead of the two being
    one irreversible button. Students drop into the waiting room with no clock
    running until /advance.

    Validated synchronously (so a rejected request is a real error, not a silent
    202) then swept in the background, same as /advance. `section` defaults to
    the open one; passing an earlier one re-sweeps it — the recovery path when a
    background sweep died half-way."""
    admin = await require_admin(authorization)

    def _collect():
        try:
            info = svc.collect_preflight(exam_id, section, from_section)
        except svc.NotFoundError as e:
            raise HTTPException(404, str(e))
        except svc.SittingConflictError as e:
            raise HTTPException(409, str(e))
        except svc.MockExamError as e:
            # A lookup failure is NOT "0 bài đã thu" — the preflight does the count
            # SYNCHRONOUSLY precisely so a dead database is a real error here rather
            # than a 202 followed by a background sweep that collects nothing
            # (Codex review, PR #844).
            raise safe_error(
                e, status_code=503, error_code="mock_collect_preflight_failed",
                message="Chưa thu được bài vì chưa đọc được danh sách bài. Bạn thử lại sau giây lát.",
                context="admin_mock_exams.collect_section",
            )
        # Close admissions synchronously — the pause must hold from the moment the
        # request is accepted, not from whenever the queued sweep happens to run.
        marked = svc.mark_section_collected(exam_id, info["section"])
        # For a fresh collection, a false compare-and-set means advance won the
        # race after preflight. Do not queue an uncoordinated sweep against the old
        # section. Recovery re-sweeps intentionally target an earlier section, so
        # their marker update is expected to be a no-op.
        if info["section"] == from_section and not marked:
            raise HTTPException(
                409,
                "Phần thi vừa được chuyển bởi thao tác khác; chưa xếp hàng thu bài. "
                "Tải lại trang để đối chiếu.",
            )
        # No from_section: the stale-screen check already ran, synchronously,
        # against the state at request time. Re-checking it inside the queued
        # task would fail the sweep whenever a legitimate advance happened in
        # between — losing the very papers this call accepted responsibility for.
        return info, [(svc.collect_section_after_flush_grace, exam_id, admin["id"], info["section"])]

    info = await _claim_then_dispatch(_collect, background_tasks)
    await _note(exam_id, "section_collected",
                # Queued, not done: the sweep runs after the flush grace (CR #2612).
                {"section": info.get("section"), "from_section": from_section, "queued": True},
                admin["id"])
    return {**info, "queued": True}


@router.get("/{exam_id}/section-progress")
async def section_progress(
    exam_id: str, authorization: str | None = Header(default=None),
):
    """Live "đã nộp X/Y" counts per section — informs when to advance."""
    await require_admin(authorization)
    try:
        return await asyncio.to_thread(svc.admin_section_progress, exam_id)
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))


class AudienceSetRow(BaseModel):
    user_id: str | None = None
    student_id: str | None = None
    selected: bool | None = None
    skills: list[_SKILL] | None = None


class AudienceWindow(BaseModel):
    open_from: WindowInstant = None
    open_until: WindowInstant = None


class AudiencePatch(BaseModel):
    add_cohort_ids: list[str] = Field(default_factory=list, max_length=50)
    add_student_ids: list[str] = Field(default_factory=list, max_length=500)
    add_group_ids: list[str] = Field(default_factory=list, max_length=50)
    # "Cập nhật theo lớp" (Q12 button, approved 23/11 11:14Z): re-read the
    # classes already on the list and add only learners who joined since.
    refresh_cohorts: bool = False
    set: list[AudienceSetRow] = Field(default_factory=list, max_length=1000)
    window: AudienceWindow | None = None


class ExamAudienceSource(TypedDict):
    kind: Literal["cohort", "learner", "group"]
    label: str | None


class ExamAudienceRow(TypedDict):
    user_id: str | None
    student_id: str
    name: str
    cohort: str | None
    source: ExamAudienceSource
    skills: list[_SKILL]
    selected: bool
    excluded_reason: str | None
    open_from: str | None
    open_until: str | None


class ExamAudienceResponse(TypedDict):
    items: list[ExamAudienceRow]
    practice_overlap: None


class ExamAudiencePatchResponse(ExamAudienceResponse):
    mirror_failed: NotRequired[bool]
    mirror_locked: NotRequired[list[str]]
    mirror_refresh_failed: NotRequired[list[str]]


class ExamScheduleResponse(TypedDict):
    status: Literal["published"]
    selected: int
    mirror_locked: NotRequired[list[str]]
    mirror_refresh_failed: NotRequired[list[str]]


# Document the service responses without enabling FastAPI response filtering.
@router.get("/{exam_id}/audience", responses={200: {"model": ExamAudienceResponse}})
async def get_audience(exam_id: str, authorization: str | None = Header(default=None)):
    """MOCKORG-0086 FR-142: who sits this exam (flag mock_exam_audiences)."""
    await require_admin(authorization)
    try:
        return await asyncio.to_thread(audience_svc.get_audience, exam_id)
    except audience_svc.AudienceError as e:
        raise _audience_error(e)


@router.patch("/{exam_id}/audience", responses={200: {"model": ExamAudiencePatchResponse}})
async def update_audience(
    exam_id: str, body: AudiencePatch, authorization: str | None = Header(default=None),
):
    """Add classes / learners, refresh classes, edit rows, set the window."""
    admin = await require_admin(authorization)
    try:
        out = await _assignment_write(exam_id, audience_svc.update_audience, exam_id,
                                      body.model_dump(exclude_none=True), admin["id"])
    except audience_svc.AudienceError as e:
        raise _audience_error(e)
    added = {k: len(v) for k, v in (("cohorts", body.add_cohort_ids),
                                     ("students", body.add_student_ids),
                                     ("groups", body.add_group_ids)) if v}
    if added or body.refresh_cohorts:
        await _note(exam_id, "audience_added", {**added, "refresh_cohorts": body.refresh_cohorts},
                    admin["id"])
    if body.window is not None:
        await _note(exam_id, "window_changed", body.window.model_dump(mode="json"), admin["id"])
    return out


@router.post("/{exam_id}/schedule", responses={200: {"model": ExamScheduleResponse}})
async def schedule_exam(exam_id: str, authorization: str | None = Header(default=None)):
    """MOCKORG-0086 FR-144: check what is missing, then publish."""
    admin = await require_admin(authorization)
    try:
        return await _assignment_write(exam_id, audience_svc.schedule, exam_id, admin["id"])
    except audience_svc.AudienceError as e:
        raise _audience_error(e)
    except svc.ExamContentNotSealedError as e:
        raise HTTPException(503, detail={"error_code": "exam_content_not_prepared", "message": str(e)})
    except ValueError as e:
        raise HTTPException(422, {"code": "not_ready", "message": str(e), "missing": ["paper_not_ready"]})


@router.get("/{exam_id}/live")
async def live_monitor(exam_id: str, authorization: str | None = Header(default=None)):
    """Per-student live state for the invigilator console — the shared section
    clock, the expected roster vs who actually showed up, and each student's
    per-section progress (submitted / working / waiting, answers the server
    holds, last activity). One poll, batched lookups, persisted state only."""
    await require_admin(authorization)
    try:
        out = await asyncio.to_thread(svc.admin_live_monitor, exam_id)
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))
    if isinstance(out, dict):
        # G09-T33: the live tab marks a learner idle after this many minutes
        # (ops threshold exam_idle_minutes, migration 440; null = unknown).
        out["idle_threshold_minutes"] = await asyncio.to_thread(room_svc.idle_threshold_minutes)
    return out


@router.get("/{exam_id}/sittings")
async def list_sittings(exam_id: str, authorization: str | None = Header(default=None)):
    await require_admin(authorization)
    return {"sittings": await asyncio.to_thread(svc.admin_list_sittings, exam_id)}


@router.get("/{exam_id}/retest-summary")
async def retest_summary(exam_id: str, authorization: str | None = Header(default=None)):
    """Per-skill "cần test lại" counts for this exam's class — how many
    sittings an admin flagged, broken out per skill, plus the roster."""
    await require_admin(authorization)
    return await asyncio.to_thread(wf.retest_summary, exam_id)


@router.get("/{exam_id}/roster")
async def roster(exam_id: str, authorization: str | None = Header(default=None)):
    """Class roster grid for the review console — one row per sitting with a
    per-skill preliminary snapshot (L/R correct count, Writing word counts,
    Speaking session count) + claim status. Replaces the flat review queue."""
    await require_admin(authorization)
    return await asyncio.to_thread(wf.roster_response, exam_id)


@router.get("/{exam_id}/assignments")
async def list_assignments(exam_id: str, authorization: str | None = Header(default=None)):
    """Per-student retake assignments for this exam (with student names)."""
    await require_admin(authorization)
    return {"assignments": await asyncio.to_thread(assign_svc.list_assignments, exam_id)}


@router.post("/{exam_id}/assignments")
async def create_assignments(
    exam_id: str, body: AssignBody, authorization: str | None = Header(default=None),
):
    """Assign a retake exam to specific students (each with a skill subset +
    time window). Idempotent per student — re-posting refreshes the row. The
    admin UI builds `assignments` from the source exam's retest_summary."""
    admin = await require_admin(authorization)
    rows = [r.model_dump() for r in body.assignments]
    try:
        return await _assignment_write(
            exam_id,
            assign_svc.assign,
            exam_id, rows, created_by=admin["id"], source_exam_id=body.source_exam_id,
        )
    except (assign_svc.InvalidWindowError, assign_svc.UnservableSkillError) as e:
        raise HTTPException(400, str(e))
    except assign_svc.ServableCheckError as e:
        raise HTTPException(503, detail={"error_code": "exam_check_unavailable", "message": str(e)})


@router.delete("/{exam_id}/assignments/{student_id}")
async def delete_assignment(
    exam_id: str, student_id: str, authorization: str | None = Header(default=None),
):
    """Un-assign one student from a retake exam.

    Also VOIDS any sitting they already opened for it — deleting the assignment
    alone did not revoke access, because create_sitting resumes an existing
    sitting before the eligibility gates. Reports the voided ids rather than
    doing two things silently under one verb."""
    admin = await require_admin(authorization)
    try:
        out = await _assignment_write(
            exam_id, assign_svc.remove, exam_id, student_id, admin_id=admin["id"],
        )
    except assign_svc.RevocationError as e:
        # The assignment is gone but an open sitting survived, so access was
        # NOT revoked. Answering ok:true here would show the admin a revocation
        # that did not happen.
        raise HTTPException(409, str(e))
    return {"ok": True, **out}


@router.post("/{exam_id}/writing/bulk-grade", status_code=202)
async def bulk_grade_writing(
    exam_id: str,
    body: BulkGradeBody,
    background_tasks: BackgroundTasks,
    authorization: str | None = Header(default=None),
):
    """Send the promoted Writing essays of several sittings into the grading
    queue in one action (2026-07-12) — the roster-grid bulk version of the
    per-essay start-grading button. For each requested sitting (validated to
    belong to THIS exam), each task's essay that is still 'pending' is claimed
    atomically and queued; anything already grading/graded is skipped and
    reported. A sitting the admin flagged for retest (needs_retest) is skipped
    entirely — no point grading a retaker's Writing (server-side guard; the
    roster UI already excludes it). Reuses the same claim + background task as
    the single endpoint, so the downstream pipeline is unchanged."""
    await require_admin(authorization)

    def _claim_writing():
        jobs: list[tuple] = []
        queued: list[str] = []
        skipped: list[str] = []
        short: list[str] = []
        failed: list[str] = []
        retest_skipped: list[str] = []
        for sitting_id in body.sitting_ids:
            sitting = svc.get_sitting(sitting_id)
            # Only grade essays for a sitting that actually belongs to this exam —
            # never let a stray id reach into another exam's work.
            if not sitting or str(sitting.get("mock_exam_id")) != str(exam_id):
                continue
            # Early retest flag → this student is retaking; don't grade their Writing.
            if sitting.get("needs_retest"):
                retest_skipped.append(str(sitting_id))
                continue
            # Word-count-gated claim: too-short essays are reported in `short` (held
            # for the admin's grade-anyway / skip decision), not auto-queued.
            res = svc.claim_mock_writing_grading(
                [sitting.get("essay_task1_id"), sitting.get("essay_task2_id")],
                grading_tier=body.grading_tier,
                analysis_level=body.analysis_level,
                selected_model=body.selected_model,
            )
            for essay_id, job_id in res["queued"]:
                jobs.append((essay_service._bg_grade_essay, essay_id, job_id))
                queued.append(essay_id)
            short.extend(res["short"])
            skipped.extend(res["skipped"])
            failed.extend(res.get("failed") or [])

        return {
            "queued":         queued,
            "skipped":        skipped,
            "short":          short,
            "failed":         failed,
            "retest_skipped": retest_skipped,
            "grading_tier":   body.grading_tier,
        }, jobs

    return await _claim_then_dispatch(_claim_writing, background_tasks)


@router.post("/writing/essays/{essay_id}/skip-grading")
async def skip_writing_grading(
    essay_id: str, authorization: str | None = Header(default=None),
):
    """Admin decides NOT to grade a too-short mock Writing essay — stamp
    grading_skipped_at so the mock release gate stops blocking on it (the student
    gets the manual Writing band with no per-task feedback). Mock-scoped: rejects
    a non-mock essay (sitting_id null) so this can't silently drop a normal
    self-submit essay out of its own queue."""
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(svc.skip_mock_writing_grading, essay_id, admin_id=admin["id"])
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))
    except svc.SittingConflictError as e:
        raise HTTPException(409, str(e))


@router.post("/{exam_id}/writing/promote")
async def promote_writing(
    exam_id: str, authorization: str | None = Header(default=None),
):
    """Backfill: create the writing_essays for this exam's sittings whose Writing
    was collected but never promoted (a cohort that sat the exam before the
    promotion feature shipped → text captured, no essay rows, nothing to grade).
    Idempotent; does NOT grade (use bulk-grade next). Returns per-sitting counts."""
    await require_admin(authorization)
    return await _writing_promote(exam_id)


@router.post("/sittings/{sitting_id}/retest")
async def set_sitting_retest(
    sitting_id: str, body: RetestBody, authorization: str | None = Header(default=None),
):
    """Toggle the EARLY 'cần test lại' flag on a sitting (mig 153) — set from the
    roster off the auto-graded L/R results so Writing bulk-grade skips a retaker
    before any grading budget is spent."""
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(
            svc.set_sitting_retest,
            sitting_id, admin["id"], body.needs_retest, body.reason,
        )
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))


def _scope_to_exam(exam_id: str, sitting_ids: list[str]) -> tuple[list[str], list[dict]]:
    """Split posted ids into this exam's and the strays, the latter as `skipped`
    rows. The path's exam_id is the admin's stated scope: a sitting outside it
    came from a stale tab or a hand-made call, never from this roster. Reported
    rather than dropped silently — a bulk action that ignores an id it was given
    must say so (Codex review, PR #787)."""
    mine = svc.sittings_in_exam(exam_id, sitting_ids)
    ids = [str(s) for s in sitting_ids]
    return (
        [s for s in ids if s in mine],
        [{"sitting_id": s, "reason": "Không thuộc đề này."} for s in ids if s not in mine],
    )


@router.post("/{exam_id}/bulk-claim")
async def bulk_claim(
    exam_id: str, body: BulkSittingsBody, authorization: str | None = Header(default=None),
):
    """Nhận many reviews at once. Only a 'queued' row is taken — claim()'s atomic
    WHERE clause is still the lock, so this cannot lift another admin's review.
    A row it could not take is skipped with a reason, never raised. Scoped to
    THIS exam, like writing/bulk-grade."""
    admin = await require_admin(authorization)
    if not body.sitting_ids:
        return {"claimed": [], "skipped": []}

    def _apply():
        ids, foreign = _scope_to_exam(exam_id, body.sitting_ids)
        out = wf.bulk_claim_sittings(ids, admin["id"])
        out["skipped"] = out["skipped"] + foreign
        return out

    return await asyncio.to_thread(_apply)


@router.post("/{exam_id}/bulk-final-bands")
async def bulk_final_bands(
    exam_id: str, body: BulkSittingsBody, authorization: str | None = Header(default=None),
):
    """Chốt band for many claimed reviews from the bands the console pre-fills
    (L/R off the Cambridge table, Writing off the two admin-reviewed essays).

    The client posts NO bands — the server derives them, and save_final_bands
    still validates each one and recomputes the overall. A sitting whose required
    band cannot be derived (e.g. Speaking) is skipped with a reason rather than
    signed off with a number nobody chose. Does not publish; use bulk-release.

    Scoped to THIS exam: without it a stray id could mark another exam's review
    'reviewed' — and 'reviewed' is exactly what bulk-release then publishes."""
    admin = await require_admin(authorization)
    if not body.sitting_ids:
        return {"saved": [], "skipped": []}

    def _apply():
        ids, foreign = _scope_to_exam(exam_id, body.sitting_ids)
        out = wf.bulk_save_final_bands(ids, admin["id"])
        out["skipped"] = out["skipped"] + foreign
        return out

    return await asyncio.to_thread(_apply)


@router.post("/{exam_id}/bulk-release")
async def bulk_release(
    exam_id: str, body: BulkReleaseBody, authorization: str | None = Header(default=None),
):
    """Công bố many sittings at once — PUBLISHES results to real students.

    Gates are per sitting and unchanged (reviewed + claimed by this admin +
    Writing resolved); a sitting failing any of them is skipped with a reason
    rather than sinking the batch. The response's `skipped` list is not optional
    detail — the caller must show it, or the admin cannot tell who was published.

    Scoped to THIS exam (2026-07-16). Codex flagged the gap on the two new bulk
    routes; this one has had it since #778 and is the one that PUBLISHES to real
    students, so it is closed with the same helper rather than left as the only
    unscoped bulk action in the file.
    """
    admin = await require_admin(authorization)
    if not body.sitting_ids:
        return {"released": [], "skipped": []}

    def _apply():
        ids, foreign = _scope_to_exam(exam_id, body.sitting_ids)
        out = wf.bulk_release_sittings(ids, admin["id"])
        out["skipped"] = out["skipped"] + foreign
        return out

    return await asyncio.to_thread(_apply)


@router.post("/sittings/{sitting_id}/retest-flags")
async def set_sitting_retest_flags(
    sitting_id: str, body: RetestFlagsBody, authorization: str | None = Header(default=None),
):
    """Record WHICH skills the student must retake, straight from the roster.

    Distinct from /retest above: that one flips the sitting's needs_retest gate
    (Writing bulk-grade skips the sitting — an early cost gate). This one only
    records the per-skill decision and never blocks grading (product decision
    2026-07-15). PATCH-shaped semantics, POST verb to match the sibling route.
    """
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(
            wf.set_retest_flags_for_sitting,
            sitting_id, admin["id"], body.retest_flags,
        )
    except wf.SkillNotInSittingError as e:
        # Nothing was written; the console shows `message` verbatim (PC-J146).
        raise HTTPException(422, detail={
            "error": "skill_not_in_sitting", "skills": e.skills, "message": str(e),
        })
    except wf.NotFoundError as e:
        raise HTTPException(404, str(e))
    except wf.ConflictError as e:
        raise HTTPException(409, str(e))


@router.get("/sittings/{sitting_id}/pacing")
async def sitting_pacing(
    sitting_id: str, authorization: str | None = Header(default=None),
):
    """How the student SPENT the exam — reconstructed from `answered_at` stamps
    that every answer write has always made and nobody has ever read.

    Order answers actually landed in, pauses between them, rushed finishes, and
    where the work stopped. The response carries its own caveats: answered_at is
    the LAST touch of a question, so gaps bracket think-time rather than being
    it."""
    await require_admin(authorization)
    try:
        return await asyncio.to_thread(svc.sitting_pacing, sitting_id)
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))


class AdminRecordSpeakingBody(BaseModel):
    allow_partial: bool = False


@router.post("/sittings/{sitting_id}/record-speaking")
async def admin_record_speaking(
    sitting_id: str,
    body: AdminRecordSpeakingBody | None = Body(default=None),
    authorization: str | None = Header(default=None),
):
    """Unstick a sitting whose Speaking never got reported.

    The student's report call is fire-and-forget; if it failed the sitting stays
    `speaking_pending` forever — no review, never released — and nobody could
    fix it. Ratifies only the sessions ALREADY bound to this sitting, so it can
    never attach work the student didn't do."""
    admin = await require_admin(authorization)
    allow_partial = bool(body.allow_partial) if body is not None else False
    try:
        return await asyncio.to_thread(
            svc.admin_record_speaking, sitting_id, admin["id"], allow_partial=allow_partial,
        )
    except svc.SpeakingIncompleteError as e:
        raise HTTPException(409, e.to_detail())
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))
    except svc.SittingConflictError as e:
        raise HTTPException(409, str(e))


@router.post(
    "/sittings/{sitting_id}/writing-not-applicable",
    response_model=WritingNotApplicableResponse,
)
async def writing_not_applicable(
    sitting_id: str,
    body: WritingNotApplicableBody,
    authorization: str | None = Header(default=None),
):
    """MOCKLRONLY-0104: record that Writing does not apply to ONE closed
    sequential sitting whose configured Listening/Reading are submitted, then
    queue its review. Admin only; never releases results."""
    admin = await require_admin(authorization)
    if not body.reason.strip():
        raise HTTPException(422, "Cần ghi lý do.")
    try:
        return await asyncio.to_thread(
            svc.mark_writing_not_applicable, sitting_id, admin["id"], body.reason,
        )
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))
    except svc.SittingConflictError as e:
        raise HTTPException(409, str(e))
    except ValueError as e:
        raise HTTPException(422, str(e))


@router.post("/sittings/{sitting_id}/void")
async def void_sitting(
    sitting_id: str, body: VoidBody, authorization: str | None = Header(default=None),
):
    admin = await require_admin(authorization)
    try:
        return await asyncio.to_thread(svc.void_sitting, sitting_id, admin["id"], body.reason)
    except svc.NotFoundError as e:
        raise HTTPException(404, str(e))
    except svc.SittingConflictError as e:
        raise HTTPException(409, str(e))


# --- MOCKORG-0086 G09-T33: timeline, extra time, room messages, release, ------
# score edits, analysis. Except score-edit (independent of mock_exam_audiences,
# 503 until migration 448), routes sit behind mock_exam_audiences (445–448).

class ExtraTimeBody(BaseModel):
    sitting_id: str
    section: Literal["listening", "reading", "writing"]
    seconds: int = Field(ge=1, le=room_svc.EXTRA_MAX_SECONDS)
    reason: str = Field(min_length=3, max_length=500)


class ExtraTimeResult(BaseModel):
    sitting_id: str
    extra_seconds: dict[str, int]
    event_logged: bool


class RoomMessageBody(BaseModel):
    body: str = Field(min_length=1, max_length=500)


class ExamReleaseBody(BaseModel):
    mode: Literal["complete_only", "include_partial"]
    # The admin types the exam title again before results go out (FR-148).
    confirm_title: str = Field(min_length=1, max_length=300)
    # One release per key (unique index, 448): a double click or a retried
    # request returns the first result instead of releasing twice.
    request_key: str = Field(min_length=8, max_length=80)


class ScoreEditBody(BaseModel):
    skill: _SKILL
    new_band: float = Field(ge=0, le=9)
    reason: str = Field(min_length=3, max_length=500)


async def _room(fn, *args, **kwargs):
    try:
        return await asyncio.to_thread(fn, *args, **kwargs)
    except room_svc.AudienceError as e:
        raise _audience_error(e)


@router.get("/{exam_id}/events")
async def exam_events(
    exam_id: str,
    kind: Annotated[list[str] | None, Query(max_length=20)] = None,
    limit: int = Query(default=200, ge=1, le=500),
    authorization: str | None = Header(default=None),
):
    """Nhật ký tab: the exam timeline, newest first, optionally by kind."""
    await require_admin(authorization)
    return await _room(room_svc.list_events, exam_id, kind, limit)


@router.post("/{exam_id}/extra-time", response_model=ExtraTimeResult)
async def add_extra_time(
    exam_id: str, body: ExtraTimeBody, authorization: str | None = Header(default=None),
):
    """FR-146: extra time on the section one person is running (self-paced).
    A live room returns 409 live_extra_time_unsupported: collect takes the whole
    room at once (awaiting the owner's decision, see the PR)."""
    admin = await require_admin(authorization)
    return await _room(room_svc.add_extra_time, exam_id, body.sitting_id, body.section,
                       body.seconds, body.reason, admin["id"])


@router.post("/{exam_id}/room-message")
async def send_room_message(
    exam_id: str, body: RoomMessageBody, authorization: str | None = Header(default=None),
):
    """FR-146: a message to everyone in an open live room."""
    admin = await require_admin(authorization)
    return await _room(room_svc.send_room_message, exam_id, body.body, admin["id"])


@router.post("/{exam_id}/release")
async def release_exam(
    exam_id: str, body: ExamReleaseBody, authorization: str | None = Header(default=None),
):
    """FR-148: hand results back for the whole exam. PUBLISHES to learners.
    The per-sitting gates are those of bulk-release; the response lists every
    skipped sitting with its reason, and the caller must show it."""
    admin = await require_admin(authorization)
    return await _room(room_svc.release, exam_id, body.mode, body.confirm_title,
                       body.request_key, admin["id"])


@router.post("/sittings/{sitting_id}/score-edit")
async def score_edit(
    sitting_id: str, body: ScoreEditBody, authorization: str | None = Header(default=None),
):
    """FR-148: change one band after release, with the reason logged.
    Independent of mock_exam_audiences; uses the same require_admin gate as
    bulk-release and answers 503 until migration 448 is applied."""
    admin = await require_admin(authorization)
    return await _room(room_svc.score_edit, sitting_id, body.skill, body.new_band,
                       body.reason, admin["id"])


@router.get("/{exam_id}/analysis")
async def exam_analysis(exam_id: str, authorization: str | None = Header(default=None)):
    """FR-147: band distribution (from band_dist_min_papers papers), medians,
    pacing. Fields this PR does not compute are null, not empty."""
    await require_admin(authorization)
    return await _room(room_svc.analysis, exam_id)
