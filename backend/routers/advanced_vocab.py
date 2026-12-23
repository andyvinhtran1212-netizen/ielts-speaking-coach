"""Learner and admin routes for assignment-led Advanced Vocabulary lessons."""

from __future__ import annotations

import asyncio
from typing import Any, Literal
from uuid import UUID

from fastapi import APIRouter, Header, Query
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from routers.admin import require_admin
from routers.auth import get_supabase_user
from services import advanced_vocab_service
from services import content_read_monitor

router = APIRouter(prefix="/api/advanced-vocab", tags=["advanced-vocabulary"])
admin_router = APIRouter(prefix="/admin/advanced-vocab", tags=["admin-advanced-vocabulary"])


class VocabularyCompleteBody(BaseModel):
    bank_id: str
    item_id: str
    seen_lexeme_ids: list[str] = Field(default_factory=list, max_length=100)


class PracticeStartBody(BaseModel):
    bank_id: str
    item_id: str
    stage: str


class PracticeAnswerBody(PracticeStartBody):
    qid: str
    answer: Any
    response_time_ms: int | None = Field(default=None, ge=0, le=12 * 60 * 60 * 1000)


class AdvancedVocabSectionSubmitBody(BaseModel):
    bank_id: str
    item_id: str
    answers: dict[str, str] = Field(default_factory=dict, max_length=100)
    duration_sec: int = Field(default=0, ge=0, le=12 * 60 * 60)


class ControlledRewriteCompleteBody(BaseModel):
    bank_id: str
    item_id: str
    answers: dict[str, str] = Field(..., max_length=20)


class ControlledRewriteFeedbackItem(BaseModel):
    item_id: str
    corrected: str | None = None
    grammar_notes: list[str] = Field(default_factory=list)
    style_note: str = ""
    target_usage_note: str = ""
    ok: bool | None = None


class ControlledRewriteFeedbackOverall(BaseModel):
    strengths: list[str] = Field(default_factory=list)
    focus: list[str] = Field(default_factory=list)


class ControlledRewriteFeedback(BaseModel):
    results: list[ControlledRewriteFeedbackItem] = Field(default_factory=list)
    overall: ControlledRewriteFeedbackOverall


class ControlledRewriteSubmissionResponse(BaseModel):
    answers: dict[str, str] = Field(default_factory=dict)
    feedback: ControlledRewriteFeedback | None = None
    status: str | None = None
    model: str | None = None
    prompt_version: str | None = None
    error_code: str | None = None
    created_at: str | None = None
    completed_at: str | None = None


class AdvancedVocabProgressResponse(BaseModel):
    completed_stages: list[str] = Field(default_factory=list)
    stages: list[dict[str, Any]] = Field(default_factory=list)
    practice_selections: list[dict[str, Any]] = Field(default_factory=list)
    answers: list[dict[str, Any]] = Field(default_factory=list)
    sections: list[dict[str, Any]] = Field(default_factory=list)
    listening_submitted: bool = False
    controlled_rewrite_submission: ControlledRewriteSubmissionResponse | None = None
    required_completed: bool = False


class PracticeQuestionResponse(BaseModel):
    item_id: str
    prompt: str
    input: str | None = None
    options: list[Any] | None = None
    segments: list[str] | None = None
    skill: str | None = None
    subtype: str | None = None
    type: str | None = None
    question_type: str | None = None
    audio_url: str | None = None
    locked: bool | None = None


class PracticeStartResponse(BaseModel):
    stage: Literal["practice_1", "practice_2"]
    questions: list[PracticeQuestionResponse]
    progress: AdvancedVocabProgressResponse


class ControlledRewriteCompleteResponse(BaseModel):
    solutions: list[dict[str, Any]] = Field(default_factory=list)
    submission: ControlledRewriteSubmissionResponse | None = None
    progress: AdvancedVocabProgressResponse


class VocabHintItemResponse(BaseModel):
    headword: str
    meaning_vi: str
    part_of_speech: str | None = None
    pronunciation: str | None = None
    audio_headword: str | None = None


class VocabHintsResponse(BaseModel):
    code: str
    lesson_id: str
    title: str
    items: list[VocabHintItemResponse] = Field(default_factory=list)


@router.get("/hints/{code}", response_model=VocabHintsResponse)
async def topic_hints(
    code: str,
    n: int = Query(default=6, ge=1),
    headwords: str | None = Query(default=None, max_length=300),
    authorization: str | None = Header(None),
) -> VocabHintsResponse:
    await get_supabase_user(authorization)
    preferred = (
        [part.strip() for part in headwords.split(",") if part.strip()]
        if headwords else None
    )
    result = await run_in_threadpool(
        advanced_vocab_service.topic_hints,
        code,
        n=n,
        headwords=preferred,
    )
    return VocabHintsResponse.model_validate(result)


@router.get("/lessons/{bank_id}")
async def lesson(bank_id: UUID, item: UUID, authorization: str | None = Header(None)):
    user = await get_supabase_user(authorization)
    payload = await asyncio.to_thread(
        advanced_vocab_service.learner_lesson,
        user_id=user["id"], bank_id=str(bank_id), item_id=str(item),
    )
    content_read_monitor.note_open(user["id"], "advanced_vocab_lesson", str(bank_id))
    return payload


@router.post("/vocabulary/complete")
async def complete_vocabulary(
    body: VocabularyCompleteBody, authorization: str | None = Header(None),
):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        advanced_vocab_service.complete_vocabulary,
        user_id=user["id"], bank_id=body.bank_id, item_id=body.item_id,
        seen_lexeme_ids=body.seen_lexeme_ids,
    )


@router.post("/practice/start", response_model=PracticeStartResponse)
async def start_practice(
    body: PracticeStartBody,
    authorization: str | None = Header(None),
) -> PracticeStartResponse:
    user = await get_supabase_user(authorization)
    result = await asyncio.to_thread(
        advanced_vocab_service.start_practice,
        user_id=user["id"], bank_id=body.bank_id,
        item_id=body.item_id, stage=body.stage,
    )
    return PracticeStartResponse.model_validate(result)


@router.post("/practice/answer")
async def answer_practice(body: PracticeAnswerBody, authorization: str | None = Header(None)):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        advanced_vocab_service.answer_practice,
        user_id=user["id"], bank_id=body.bank_id, item_id=body.item_id,
        stage=body.stage, qid=body.qid, answer=body.answer,
        response_time_ms=body.response_time_ms,
    )


@router.post("/reading")
async def submit_reading(body: AdvancedVocabSectionSubmitBody, authorization: str | None = Header(None)):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        advanced_vocab_service.submit_reading,
        user_id=user["id"], bank_id=body.bank_id, item_id=body.item_id,
        answers=body.answers, duration_sec=body.duration_sec,
    )


@router.post(
    "/controlled-rewrite/complete",
    response_model=ControlledRewriteCompleteResponse,
)
async def complete_controlled_rewrite(
    body: ControlledRewriteCompleteBody,
    authorization: str | None = Header(None),
) -> ControlledRewriteCompleteResponse:
    user = await get_supabase_user(authorization)
    result = await advanced_vocab_service.complete_controlled_rewrite(
        user_id=user["id"], bank_id=body.bank_id, item_id=body.item_id,
        answers=body.answers,
    )
    return ControlledRewriteCompleteResponse.model_validate(result)


@router.post("/listening")
async def submit_listening(body: AdvancedVocabSectionSubmitBody, authorization: str | None = Header(None)):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        advanced_vocab_service.submit_listening,
        user_id=user["id"], bank_id=body.bank_id, item_id=body.item_id,
        answers=body.answers, duration_sec=body.duration_sec,
    )


@router.post("/listening/guided-retry")
async def complete_listening_guided_retry(
    body: AdvancedVocabSectionSubmitBody, authorization: str | None = Header(None),
):
    user = await get_supabase_user(authorization)
    return await asyncio.to_thread(
        advanced_vocab_service.complete_listening_guided_retry,
        user_id=user["id"], bank_id=body.bank_id, item_id=body.item_id,
        answers=body.answers,
    )


@admin_router.get("/assignments/{assignment_id}/results")
async def assignment_results(
    assignment_id: UUID, authorization: str | None = Header(None),
):
    await require_admin(authorization)
    return await asyncio.to_thread(advanced_vocab_service.assignment_results, assignment_id=str(assignment_id))
