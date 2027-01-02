"""COURSE-WRITING-LOST-REPLY-1: một mục bài, một lượt làm, một lượt chấm đang chạy."""
import asyncio
from unittest.mock import patch
import pytest
from fastapi import HTTPException
from services import quiz_service as qs
from services.quiz_service._common import WRITING_IN_FLIGHT
from tests.test_course_writing import _QS, _db

ANS = {"E1": "I am.", "E2": "She works."}


def _env(db, grade):
    return [patch.object(qs, "supabase_admin", db),
            patch.object(qs, "_bank_meta_or_404", lambda b, u=None, **_k: {"id": b}),
            patch.object(qs, "_bank_meta_for_review_or_404", lambda b, u=None, *a, **_k: {"id": b}),
            patch.object(qs, "_assignment_item_for", lambda b, u, **_k: {"id": "it1"}),
            patch.object(qs, "_assignment_item_for_review", lambda b, u, *a, **_k: {"id": "it1"}),
            patch.object(qs.course_writing_grader, "grade", grade)]


@pytest.mark.asyncio
async def test_parallel_submit_grades_once_and_state_says_in_flight():
    calls, go, entered = [], asyncio.Event(), asyncio.Event()
    async def grade(items, **_k):
        calls.append(1); entered.set(); await go.wait()
        return [{**i, "corrected": i["answer"], "issues": [], "ok": True} for i in items], "m"
    ps = _env(_db([], quiz_questions=_QS), grade)
    for p in ps: p.start()
    try:
        first = asyncio.create_task(qs.submit_course_writing(user_id="u1", bank_id="b1", answers=ANS))
        await asyncio.wait_for(entered.wait(), timeout=2.0)
        assert qs.course_writing_state(user_id="u1", bank_id="b1")["in_flight"] is True
        with pytest.raises(HTTPException) as e:
            await qs.submit_course_writing(user_id="u1", bank_id="b1", answers=ANS)
        assert e.value.status_code == 409 and e.value.detail["in_flight"] is True
        go.set(); await first
        assert len(calls) == 1
        assert qs.course_writing_state(user_id="u1", bank_id="b1")["in_flight"] is False
    finally:
        for p in ps: p.stop()


@pytest.mark.asyncio
async def test_failed_or_cancelled_grading_releases():
    async def bad(items, **_k):
        return [{**i, "ok": None} for i in items], "m"
    ps = _env(_db([], quiz_questions=_QS), bad)
    for p in ps: p.start()
    try:
        for _ in range(2):
            with pytest.raises(HTTPException) as e:
                await qs.submit_course_writing(user_id="u1", bank_id="b1", answers=ANS)
            assert e.value.status_code == 503
    finally:
        for p in ps: p.stop()


@pytest.mark.asyncio
async def test_parallel_revise_course_writing_grades_once_and_marks_in_flight():
    calls, entered, go = [], asyncio.Event(), asyncio.Event()
    sub = {"id": "sub1", "item_id": "it1", "attempt_no": 1, "items": [{"qid": "E1", "answer": "a", "ok": False}]}
    entries = [{"qid": "E1", "response": "better"}]

    async def grade(items, **_k):
        calls.append(1)
        entered.set()
        await go.wait()
        return [{**i, "answer": i["response"], "corrected": i["response"], "issues": [], "ok": True} for i in items], "m"

    with (
        patch.object(qs.sentence_lab_grader, "ensure_enabled", lambda: None),
        patch.object(qs.sentence_lab_grader, "enforce_daily_call_cap", lambda *_a, **_k: None),
        patch.object(qs.sentence_lab_grader, "grade", grade),
        patch("services.quiz_service.sentence_lab._lab_revise_prepare", lambda **_k: (dict(sub), list(sub["items"]), list(entries))),
        patch("services.quiz_service.sentence_lab._lab_revise_save", lambda *_a, **_k: None),
    ):
        first = asyncio.create_task(qs.revise_course_writing(user_id="u1", bank_id="b1", answers={"E1": "better"}))
        await asyncio.wait_for(entered.wait(), timeout=2)
        assert ("it1", 1) in WRITING_IN_FLIGHT
        with pytest.raises(HTTPException) as e:
            await qs.revise_course_writing(user_id="u1", bank_id="b1", answers={"E1": "better"})
        assert e.value.status_code == 409 and e.value.detail["in_flight"] is True
        go.set()
        await first
        assert len(calls) == 1
        assert ("it1", 1) not in WRITING_IN_FLIGHT


def test_state_read_while_the_grade_is_being_saved_still_says_in_flight():
    """The flag is read before the row: a grade that lands in between must not look unsent."""
    db = _db([], quiz_questions=_QS)
    ps = _env(db, None)
    real = db.table

    def table(name):
        if name == "course_writing_drafts":
            WRITING_IN_FLIGHT.discard(("it1", 1))
        return real(name)

    for p in ps: p.start()
    WRITING_IN_FLIGHT.add(("it1", 1))
    try:
        with patch.object(db, "table", table):
            state = qs.course_writing_state(user_id="u1", bank_id="b1")
        assert state["submitted"] is False and state["in_flight"] is True
    finally:
        WRITING_IN_FLIGHT.discard(("it1", 1))
        for p in ps: p.stop()


@pytest.mark.parametrize("item,row,want", [
    ({"mastery": {"attempts": [{"attempt_no": 1, "completed": True, "pct": 40, "next_action": "retry_full"}]}}, True, "retry_full"),
    ({"passed_at": "t", "mastery": {"attempts": [{"attempt_no": 1, "completed": True, "pct": 40, "next_action": "retry_full"}]}}, True, "passed"),
    ({"mastery": {"attempts": [{"attempt_no": 1, "completed": False, "pct": None}]}}, True, None),
    ({"mastery": {"active_section_attempt_no": 2, "attempts": [{"attempt_no": 1, "completed": True, "pct": 40, "next_action": "retry_full"}]}}, True, None),
    ({"mastery": {"attempts": [{"attempt_no": 1, "completed": True, "pct": 40, "next_action": "retry_full"}]}}, False, None),
    ({}, True, None),
    # Rows from before the decision was stored, or storing a quiz retake for a bank with no quiz:
    # the same answer POST gives.
    ({"content_config": {"pass_pct": 80}, "mastery": {"attempts": [{"attempt_no": 1, "completed": True, "pct": 40, "sections": {"writing": {"pct": 40}}}]}}, True, "retry_full"),
    ({"mastery": {"attempts": [{"attempt_no": 1, "completed": True, "pct": 75, "next_action": "retake", "sections": {"writing": {"pct": 75}}}]}}, True, "retry_full"),
])
def test_state_reports_the_recorded_next_step_without_writing(item, row, want):
    log = []
    n = 2 if "active_section_attempt_no" in (item.get("mastery") or {}) else 1
    rows = [{"id": "s", "class_assignment_item_id": "it1", "attempt_no": n,
             "items": [{"qid": "E1", "answer": "a", "ok": True}], "total": 1, "clean": 1}] if row else []
    db = _db(log, quiz_questions=_QS, course_writing_submissions=rows)
    ps = _env(db, None) + [patch.object(qs, "_assignment_item_for_review", lambda b, u, *a, **_k: {"id": "it1", **item})]
    for p in ps: p.start()
    try:
        state = qs.course_writing_state(user_id="u1", bank_id="b1")
    finally:
        for p in reversed(ps): p.stop()
    assert state["submitted"] is row and state["next_action"] == want
    assert not [e for e in log if e[1] in {"insert", "update", "upsert", "delete"}]
