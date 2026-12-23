"""READING-REVIEW-RETRY-FIRST-1 (D-751): "Thử lại câu sai trước" on Reading.

POST /api/reading/test/attempts/{id}/questions/{q}/recheck re-marks ONE answer
on the review page. It writes nothing, answers only the signed-in owner, uses
the review's gate and the submit's key, refuses a key edited after the submit,
and returns only ``{q_num, correct}``.
"""

from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from routers import reading_student as rs
from services import reading_test_grader as grader

ATTEMPT_ID = "11111111-1111-4111-8111-111111111101"
OWNER = "00000000-0000-0000-0000-00000000bbbb"
OTHER = "00000000-0000-0000-0000-00000000cccc"
AUTH = {"Authorization": "Bearer fake.user.jwt"}
_AB = [{"label": "A", "text": "a river"}, {"label": "B", "text": "a lake"}, {"label": "C", "text": "a sea"}]
OWED = {"attempt_id": ATTEMPT_ID, "post_test_capture_required": True,
        "question_states": [{"question_number": 1, "blank": True}]}
_TWO = "Which TWO places are named?"


def _q(q_num, kind, answer, *, alternatives=(), options=None, prompt="Prompt"):
    return {"id": f"q{q_num}", "q_num": q_num, "question_type": kind, "prompt": prompt, "passage_id": "p1",
            "payload": {"options": options} if options else {}, "skill_tag": "detail", "explanation": "Why.",
            "answer": {"answer": answer, "alternatives": list(alternatives)}}


QUESTIONS = [
    _q(1, "sentence_completion", "colour", alternatives=["the hue"]),
    _q(2, "true_false_not_given", "NOT GIVEN"),
    _q(3, "yes_no_not_given", "NO"),
    _q(4, "mcq_single", "B", options=_AB),
    _q(5, "mcq_single", "a lake", options=["a river", "a lake"]),
    _q(6, "matching_information", "C"),
    _q(7, "mcq_multi", ["A", "C"], options=_AB),
    _q(8, "mcq_single", "A", options=_AB, prompt=_TWO),
    _q(9, "mcq_single", "C", options=_AB, prompt=_TWO),
]


def _graded(questions):
    """grading_details exactly as the submit stores them for a blank paper."""
    return grader.grade_attempt([], grader.collect_answer_key(deepcopy(questions), {"p1": 1}))["per_question"]


class _Query:
    def __init__(self, db, table):
        self.db, self.table_name = db, table

    def _self(self, *_a, **_k):
        return self

    select = eq = in_ = order = limit = is_ = _self

    def _write(self, *_a, **_k):
        raise AssertionError("recheck must not write")

    insert = update = upsert = delete = _write

    def execute(self):
        return SimpleNamespace(data=deepcopy(self.db.rows.get(self.table_name, [])))


class _DB:
    def __init__(self, attempt, questions):
        self.rows = {
            "reading_test_attempts": [attempt],
            "reading_tests": [{"id": "t-uuid", "test_id": "T1", "title": "T", "module": "academic"}],
            "reading_passages": [{"id": "p1", "slug": "p1", "title": "P", "body_markdown": "Body",
                                  "passage_order": 1, "metadata": {}}],
            "reading_questions": questions,
        }

    def table(self, name):
        return _Query(self, name)

    def rpc(self, *_a, **_k):
        raise AssertionError("recheck must not call RPCs")


@pytest.fixture
def world(monkeypatch):
    """One submitted attempt; flip the caller, the seal and the key per test."""
    attempt = {"id": ATTEMPT_ID, "user_id": OWNER, "anon_id": None, "test_id": "t-uuid",
               "status": "submitted", "sitting_id": None, "score": 0, "band_estimate": None,
               "skill_breakdown": {}, "answers": [], "grading_details": _graded(QUESTIONS)}
    state = SimpleNamespace(db=_DB(attempt, deepcopy(QUESTIONS)), attempt=attempt, caller=OWNER,
                            admin=False, sealed=False, confidence=None)

    async def user(_authorization):
        return {"id": state.caller, "email": "u@x"}

    async def is_admin(_authorization):
        return state.admin

    monkeypatch.setattr(rs, "supabase_admin", state.db)
    monkeypatch.setattr(rs, "get_supabase_user", user)
    monkeypatch.setattr(rs, "_is_admin", is_admin)
    monkeypatch.setattr("services.mock_paper_policy.load_marking_snapshot", lambda *_a: None)
    monkeypatch.setattr("services.mock_exam_service.is_sealed", lambda _sid: state.sealed)
    monkeypatch.setattr("services.mock_correction_service.capture_required_envelope",
                        lambda *_a: state.confidence)
    monkeypatch.setattr("services.mock_correction_service._current_explanation_rows", lambda *_a: [])
    monkeypatch.setattr("services.review_notes.my_flagged_q_nums", lambda *_a, **_k: [])
    from main import app
    client = TestClient(app, raise_server_exceptions=False)
    state.recheck = lambda q, answer, headers=AUTH, **extra: client.post(
        f"/api/reading/test/attempts/{ATTEMPT_ID}/questions/{q}/recheck",
        json={"user_answer": answer, **extra}, headers=headers)
    state.review = lambda headers=AUTH: client.get(
        f"/api/reading/test/attempts/{ATTEMPT_ID}/review", headers=headers)
    return state


# ── marking ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize(("q_num", "answer", "correct"), [
    (1, "Colour", True), (1, "the hue", True), (1, "shape", False),
    (2, "NOT GIVEN", True), (2, "FALSE", False),
    (3, "NO", True), (3, "YES", False),
    (4, "B", True), (4, "A", False),
    (5, "a lake", True), (5, "a river", False),
])
def test_marks_each_kind_with_the_submit_rules_and_writes_nothing(world, q_num, answer, correct):
    before = deepcopy(world.db.rows)
    response = world.recheck(q_num, answer)
    assert response.status_code == 200
    assert response.json() == {"q_num": q_num, "correct": correct}
    assert response.headers["cache-control"] == "private, no-store"
    assert world.db.rows == before


@pytest.mark.parametrize("q_num", [6, 7, 8, 9])
def test_matching_multi_answer_and_grouped_rows_are_422(world, q_num):
    assert world.recheck(q_num, "A").status_code == 422


def test_unknown_question_is_404_and_extra_fields_are_422(world):
    assert world.recheck(40, "x").status_code == 404
    assert world.recheck(1, "colour", force=True).status_code == 422


@pytest.mark.parametrize("edited", [
    {"answer": "color wheel", "alternatives": ["the hue"]},
    {"answer": "colour", "alternatives": ["the hue", "shade"]},
])
def test_a_key_edited_after_the_submit_is_422(world, edited):
    world.db.rows["reading_questions"][0]["answer"] = edited
    for answer in ("colour", "color wheel", "shade"):
        assert world.recheck(1, answer).status_code == 422
    assert world.recheck(2, "NOT GIVEN").status_code == 200  # the other keys did not move


def test_a_question_without_a_stored_grade_is_422(world):
    world.attempt["grading_details"] = [g for g in world.attempt["grading_details"] if g["q_num"] != 1]
    assert world.recheck(1, "colour").status_code == 422


def test_marks_on_the_frozen_mock_key_not_the_current_rows(world, monkeypatch):
    frozen = grader.collect_answer_key(deepcopy(QUESTIONS), {"p1": 1})
    monkeypatch.setattr("services.mock_paper_policy.frozen_answer_key", lambda *_a: frozen)
    world.db.rows["reading_questions"][0]["answer"] = {"answer": "changed", "alternatives": []}
    assert world.recheck(1, "colour").json() == {"q_num": 1, "correct": True}


def test_scoring_overrides_apply_as_they_did_at_submit(world, monkeypatch):
    rows = [{"question_number": 1, "payload": {
        "audit": {"release_adjudication": {"override_version": "cambridge-release-overrides/1.0"}},
        "item": {"answer": {"canonical": "tint", "accepted_forms": ["tint", "tone"]}}}}]
    monkeypatch.setattr("services.mock_correction_service._current_explanation_rows", lambda *_a: rows)
    world.attempt["grading_details"][0].update(expected="tint", alternatives=["tint", "tone"])
    assert world.recheck(1, "tone").json()["correct"] is True
    assert world.recheck(1, "colour").json()["correct"] is False


# ── who may ask ────────────────────────────────────────────────────────────


def test_only_the_signed_in_owner_and_no_admin_bypass(world):
    world.caller = OTHER
    assert world.recheck(1, "colour").status_code == 403
    world.admin = True
    assert world.recheck(1, "colour").status_code == 403


def test_a_guest_attempt_is_refused_even_with_its_own_token(world, monkeypatch):
    world.attempt.update(user_id=None, anon_id="anon-token")
    assert world.recheck(1, "colour", headers={**AUTH, "X-Reading-Anon": "anon-token"}).status_code == 403

    from fastapi import HTTPException
    monkeypatch.setattr(rs, "get_supabase_user", AsyncMock(side_effect=HTTPException(401, "no")))
    assert world.recheck(1, "colour", headers={"X-Reading-Anon": "anon-token"}).status_code == 401


def test_same_gate_as_the_review_for_admins_too(world):
    for admin in (False, True):
        world.admin = admin
        world.attempt["status"] = "in_progress"
        assert world.recheck(1, "colour").status_code == 409
        world.attempt["status"] = "submitted"
        world.confidence = OWED
        assert world.recheck(1, "colour").status_code == 409
        world.confidence = None
        world.attempt["sitting_id"], world.sealed = "s1", True
        assert world.recheck(1, "colour").status_code == 403
        world.attempt["sitting_id"], world.sealed = None, False


def test_the_review_keeps_its_own_gate_and_its_admin_bypass(world):
    """The gate moved into a shared helper; the review must still stand behind it."""
    world.caller = OTHER
    assert world.review().status_code == 403
    world.caller = OWNER
    world.confidence = OWED
    assert world.review().status_code == 409
    world.confidence = None
    world.attempt["sitting_id"], world.sealed = "s1", True
    assert world.review().status_code == 403
    world.admin = True
    assert world.review().status_code == 200
    world.attempt["status"] = "in_progress"
    assert world.review().status_code == 409


# ── retry_allowed on the review ────────────────────────────────────────────


def test_retry_allowed_follows_the_recheck_gate(world):
    assert world.review().json()["retry_allowed"] is True
    world.admin = True
    assert world.review().json()["retry_allowed"] is True  # an admin's own open attempt
    world.confidence = OWED
    assert world.review().json()["retry_allowed"] is False
    world.confidence = None
    world.attempt["sitting_id"], world.sealed = "s1", True
    assert world.review().json()["retry_allowed"] is False
    world.sealed = False
    world.caller = OTHER
    assert world.review().json()["retry_allowed"] is False


def test_retry_is_not_offered_to_a_guest(world, monkeypatch):
    world.attempt.update(user_id=None, anon_id="anon-token")
    monkeypatch.setattr(rs, "_optional_auth", AsyncMock(return_value=None))
    response = world.review(headers={"X-Reading-Anon": "anon-token"})
    assert response.status_code == 200
    assert response.json()["retry_allowed"] is False
