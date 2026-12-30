"""routers/quiz.py — Quick-Check player (student-facing, Pha 2).

Auth: get_supabase_user (Bearer JWT). Self-study banks are served WITH answers
so the client grades instantly (QĐ-5); the Adaptive Mastery loop runs in the
browser and posts progress back here. Course banks are served WITHOUT keys: the
server grades every Course answer in /progress and, in mastery mode, returns
the verdict for the rows it has just recorded (SA-BANK-ANSWERS, J411R2).

  GET   /api/quiz/banks?skill_area=&topic_id=   — list published banks.
  GET   /api/quiz/progress?skill_area=           — own per-bank mastery + sessions.
  GET   /api/quiz/mistakes?skill_area=           — own wrong answers, by word.
  GET   /api/quiz/banks/{bank_id}               — bank META + questions (keys: self-study only).
  GET   /api/quiz/banks/{bank_id}/resume        — carry-over word_stats.
  GET   /api/quiz/banks/{bank_id}/course-timer — canonical post-payload timer.
  POST  /api/quiz/banks/{bank_id}/reset          — wipe mastery cache, restart the bank.
  POST  /api/quiz/sessions                       — start a session (+resume).
  POST  /api/quiz/sessions/{id}/progress         — batch log attempts + word_stats.
  PATCH /api/quiz/sessions/{id}                  — end a session (totals).
"""

from __future__ import annotations

import asyncio
import logging
from uuid import UUID
from typing import Literal

from fastapi import APIRouter, Header, Query, Response
from pydantic import BaseModel, Field

from routers.auth import get_supabase_user
from services import content_read_monitor, quiz_service
from services.maintenance_guard import MAINTENANCE_RESPONSES
from models.grammar_quiz_revisions import (Sha256,TextMatchPolicy,QuizBankPlayResponse,QuizCheckBody,
    QuizCheckResponse,QuizSessionStartResponse,QuizSessionProgressResponse,QuizSessionEndResponse)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/quiz", tags=["quiz-player"])


class StartSessionBody(BaseModel):
    bank_id: str
    class_item: str | None = None
    # 'retake' = phiên kiểm tra lại của cổng thuộc-bài (chỉ bank giáo trình).
    kind: str = "run"
    grammar_revision: Sha256 | None = None
    admission_kind: Literal['run','review'] | None = None
    text_match_policy: TextMatchPolicy | None = None
    course_lesson_id: str | None = None


class CourseVerdictBody(BaseModel):
    bank_id: str
    class_item: str | None = None
    # Các phiên của lượt vừa làm — server tự cộng điểm từ dòng nó giữ.
    session_ids: list[str]
    # Only honoured when the server-side assignment timer has actually expired.
    timed_out: bool = False


class CourseFullRetryBody(BaseModel):
    bank_id: str
    class_item: str | None = None


class ProgressBody(BaseModel):
    attempts: list[dict] = []
    word_stats: list[dict] = []


class EndSessionBody(BaseModel):
    duration_sec: int | None = None
    total_questions: int = 0
    total_correct: int = 0
    total_wrong: int = 0
    words_mastered: int = 0
    words_carried_over: int = 0
    ended_by: str | None = None
    # Only the timed Course time-cap path consumes this. Migration 273 writes
    # the final pending answers and closes the session in one transaction.
    attempts: list[dict] = []


@router.get("/banks")
async def list_banks(
    skill_area: str | None = Query(default=None),
    topic_id: str | None = Query(default=None),
    authorization: str | None = Header(None),
):
    await get_supabase_user(authorization)
    return await asyncio.to_thread(quiz_service.list_published_banks, skill_area=skill_area, topic_id=topic_id)


@router.get("/progress")
async def my_progress(
    skill_area: str | None = Query(default=None),
    authorization: str | None = Header(None),
):
    """The caller's own quiz progress — per-bank mastery + recent sessions.

    `skill_area` scopes it: the Vocabulary page's "📊 Tiến độ luyện tập" link
    must not list the learner's grammar banks (audit 2026-07-28 §C3).
    """
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(quiz_service.student_progress, user_id=user["id"], skill_area=skill_area)


@router.get("/mistakes")
async def my_mistakes(
    skill_area: str | None = Query(default=None),
    authorization: str | None = Header(None),
):
    """The caller's own wrong answers, grouped by word.

    The in-session "Xem lại bài làm" list only ever existed in the tab's memory,
    so leaving the result screen destroyed it (audit 2026-07-28 §C2). The attempts
    were persisted all along — this is the missing read path.
    """
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(quiz_service.student_mistakes, user["id"], skill_area=skill_area)


def _bank_play_json(bank_id: str, *, user_id: str, class_item: str | None) -> bytes:
    """Keep the service, response validation and large JSON encoding in one worker.

    Use the decorator's model and FastAPI's alias/unset policy so future model
    changes apply here as well. Returning bytes bypasses loop-side serialization.
    """
    data = quiz_service.get_bank_for_play(
        bank_id, user_id=user_id, assignment_item_id=class_item,
    )
    return QuizBankPlayResponse.model_validate(data).model_dump_json(
        by_alias=True, exclude_unset=True,
    ).encode("utf-8")


@router.get("/banks/{bank_id}",response_model=QuizBankPlayResponse,response_model_exclude_unset=True)
async def get_bank(
    bank_id: UUID, class_item: str | None = None, quiz_contract: str | None = None,
    authorization: str | None = Header(None),
):
    del quiz_contract  # Accepted in step A (T001); enforced on self-study in step B (T006).
    user = await get_supabase_user(authorization)
    content = await asyncio.to_thread(
        _bank_play_json, str(bank_id), user_id=user["id"], class_item=class_item,
    )
    content_read_monitor.note_open(user["id"], "quiz_bank", str(bank_id))
    return Response(content=content, media_type="application/json")


@router.get("/banks/{bank_id}/resume")
async def resume(bank_id: UUID, authorization: str | None = Header(None)):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(quiz_service.get_resume, user_id=user["id"], bank_id=str(bank_id))


@router.get("/banks/{bank_id}/course-timer")
async def course_timer(
    bank_id: UUID, class_item: str | None = None,
    authorization: str | None = Header(None),
):
    """Authoritative post-payload timer sample; never adopts session state."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.get_course_timer,
        user_id=user["id"], bank_id=str(bank_id),
        assignment_item_id=class_item,
    )


@router.get("/banks/{bank_id}/course-resume")
async def course_resume(
    bank_id: UUID, class_item: str | None = None,
    authorization: str | None = Header(None),
):
    """Chỗ đang làm dở của bài tập theo buổi. Chỉ ĐỌC — không chốt gì cả."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.get_course_resume,
        user_id=user["id"], bank_id=str(bank_id),
        assignment_item_id=class_item,
    )


@router.post("/course/full-retry")
async def begin_course_full_retry(
    body: CourseFullRetryBody, authorization: str | None = Header(None),
):
    """Mở một full attempt mới cho cả quiz và mọi section bắt buộc."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.begin_course_full_retry,
        user_id=user["id"], bank_id=body.bank_id,
        assignment_item_id=body.class_item,
    )


@router.post("/banks/{bank_id}/reset")
async def reset_progress(bank_id: UUID, authorization: str | None = Header(None)):
    """Wipe the caller's mastery cache for one bank so the adaptive test starts
    over from scratch. Session/attempt history is untouched (append-only log)."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(quiz_service.reset_progress, user_id=user["id"], bank_id=str(bank_id))


@router.post("/sessions", status_code=201,response_model=QuizSessionStartResponse,response_model_exclude_unset=True, responses=MAINTENANCE_RESPONSES)
async def start_session(body: StartSessionBody, authorization: str | None = Header(None)):
    user = await get_supabase_user(authorization)
    extra = {"course_lesson_id": body.course_lesson_id} if body.course_lesson_id is not None else {}
    return await asyncio.to_thread(
        quiz_service.start_session,
        user_id=user["id"], bank_id=body.bank_id, kind=body.kind,
        assignment_item_id=body.class_item,
        grammar_revision=body.grammar_revision, admission_kind=body.admission_kind,
        text_match_policy=body.text_match_policy, **extra,
    )


class CourseWritingBody(BaseModel):
    bank_id: str
    class_item: str | None = None
    # {qid: câu học viên viết}
    answers: dict[str, str] = Field(default_factory=dict, max_length=2000)
    duration_sec: int = Field(default=0, ge=0, le=12 * 60 * 60)
    attempt_no: int | None = Field(default=None, ge=1)


class CourseReadingBody(BaseModel):
    bank_id: str
    class_item: str | None = None
    # Nộp đủ một lần; server tự chấm từ đáp án canonical và lưu theo bài giao.
    answers: dict[str, str] = Field(default_factory=dict, max_length=2000)
    duration_sec: int = Field(default=0, ge=0, le=12 * 60 * 60)


class CourseListeningBody(BaseModel):
    bank_id: str
    class_item: str | None = None
    # Nộp đủ một lần; server tự chấm từ đáp án canonical và lưu theo bài giao.
    answers: dict[str, str] = Field(default_factory=dict, max_length=2000)
    duration_sec: int = Field(default=0, ge=0, le=12 * 60 * 60)


class CourseListeningAudioBody(BaseModel):
    bank_id: str
    class_item: str | None = None


@router.get("/course/writing")
async def course_writing_state(
    bank_id: str, class_item: str | None = None,
    authorization: str | None = Header(None),
):
    """Đề tự luận của bank + bản chấm nếu đã nộp."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.course_writing_state,
        user_id=user["id"], bank_id=bank_id, assignment_item_id=class_item,
    )


@router.post("/course/writing")
async def submit_course_writing(body: CourseWritingBody,
                                authorization: str | None = Header(None)):
    """Nộp CẢ CỤM tự luận — một lần trong full attempt hiện hành."""
    user = await get_supabase_user(authorization)
    return await quiz_service.submit_course_writing(
        user_id=user["id"], bank_id=body.bank_id, answers=body.answers,
        duration_sec=body.duration_sec, assignment_item_id=body.class_item,
        expected_attempt_no=body.attempt_no,
    )


@router.post("/course/writing/revise")
async def revise_course_writing(body: CourseWritingBody,
                                authorization: str | None = Header(None)):
    """Kho viết câu Course 5: gửi lượt TỰ VIẾT LẠI (tối đa 6 câu, một lần).

    Không đổi điểm của lượt nộp; chấm chế độ review và mở đáp án tham khảo.
    """
    user = await get_supabase_user(authorization)
    return await quiz_service.revise_course_writing(
        user_id=user["id"], bank_id=body.bank_id, answers=body.answers,
        assignment_item_id=body.class_item,
        expected_attempt_no=body.attempt_no,
    )


@router.post("/course/writing/draft")
async def save_course_writing_draft(
    body: CourseWritingBody, authorization: str | None = Header(None),
):
    """Lưu bản NHÁP phần tự luận. Không chấm, không chốt, gọi lại vô hại.

    Có đường này thì bản nháp sống qua đổi máy và xoá bộ nhớ trình duyệt —
    trước đó nó chỉ nằm trong `localStorage` của đúng một trình duyệt.
    """
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.save_course_writing_draft,
        user_id=user["id"], bank_id=body.bank_id, answers=body.answers,
        assignment_item_id=body.class_item,
        expected_attempt_no=body.attempt_no,
    )


@router.post("/course/reading-solution")
async def course_reading_solution(body: CourseReadingBody,
                                  authorization: str | None = Header(None)):
    """Bản dịch + lời giải bài đọc thêm; đề ban đầu không mang hai phần này."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.course_reading_solution,
        user_id=user["id"], bank_id=body.bank_id, submitted_answers=body.answers,
        duration_sec=body.duration_sec, assignment_item_id=body.class_item,
    )


@router.post("/course/listening-solution")
async def course_listening_solution(body: CourseListeningBody,
                                    authorization: str | None = Header(None)):
    """Đáp án + transcript bài nghe; đề ban đầu không mang những phần này."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.course_listening_solution,
        user_id=user["id"], bank_id=body.bank_id, submitted_answers=body.answers,
        duration_sec=body.duration_sec, assignment_item_id=body.class_item,
    )


@router.post("/course/listening-audio")
async def course_listening_audio(body: CourseListeningAudioBody,
                                 authorization: str | None = Header(None)):
    """Cấp URL audio mới ngay khi học viên mở phần nghe."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.course_listening_audio,
        user_id=user["id"], bank_id=body.bank_id,
        assignment_item_id=body.class_item,
    )


@router.get("/course/report")
async def course_answer_report(
    bank_id: str, class_item: str | None = None,
    authorization: str | None = Header(None),
):
    """Bài làm chi tiết của CHÍNH học viên: câu nào sai, em chọn gì, đáp án gì.

    Cùng một bộ dựng với mặt đọc của giáo viên — hai bộ dựng cho cùng một nội
    dung là hai chỗ để trôi khỏi nhau.
    """
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.course_answer_report,
        user_id=user["id"], bank_id=bank_id, assignment_item_id=class_item,
    )


@router.post("/course/verdict")
async def course_verdict(body: CourseVerdictBody, authorization: str | None = Header(None)):
    """Xét đạt/chưa đạt bài tập buổi sau một lượt (10 chặng hoặc 1 kiểm tra lại)."""
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.course_verdict,
        user_id=user["id"], bank_id=body.bank_id, session_ids=body.session_ids,
        assignment_item_id=body.class_item, timed_out=body.timed_out,
    )


@router.post("/sessions/{session_id}/check",response_model=QuizCheckResponse)
async def check_quiz_answer(
    session_id: UUID, body: QuizCheckBody, authorization: str | None = Header(None)
):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.check_answer,
        user_id=user["id"],
        session_id=str(session_id),
        client_id=str(body.client_id),
        qid=body.qid,
        answer_given=body.answer_given,
        response_time_ms=body.response_time_ms,
        attempt_no=body.attempt_no,
        review=body.review,
    )


@router.post("/sessions/{session_id}/progress",response_model=QuizSessionProgressResponse,response_model_exclude_unset=True)
async def log_progress(
    session_id: UUID, body: ProgressBody, authorization: str | None = Header(None)
):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.log_progress,
        user_id=user["id"], session_id=str(session_id),
        attempts=body.attempts, word_stats=body.word_stats,
    )


@router.patch("/sessions/{session_id}",response_model=QuizSessionEndResponse,response_model_exclude_unset=True)
async def end_session(
    session_id: UUID, body: EndSessionBody, authorization: str | None = Header(None)
):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        quiz_service.end_session,
        user_id=user["id"], session_id=str(session_id), data=body.model_dump(),
    )
