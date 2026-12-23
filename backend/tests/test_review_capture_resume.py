"""REVIEW-CAPTURE-RESUME-1 (D-757): a submitted attempt that still owes its
confidence step says so on GET review, with the question list the form needs.

Runs the real ``capture_required_envelope`` behind both review routes; only its
three reads (explanations, policy, stored capture) are supplied.
"""

from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient

from routers import listening as L
from routers import reading_student as R
from services import mock_correction_service as svc

ATTEMPT_ID = "11111111-1111-4111-8111-111111111101"
OWNER = "00000000-0000-0000-0000-00000000bbbb"
AUTH = {"Authorization": "Bearer fake.user.jwt"}


class _Query:
    def __init__(self, rows):
        self.rows = rows

    def __getattr__(self, name):
        if name in {"insert", "update", "upsert", "delete"}:
            raise AssertionError("the review must not write")
        return lambda *_a, **_k: self

    def execute(self):
        return SimpleNamespace(data=deepcopy(self.rows))


@pytest.fixture(params=["reading", "listening"])
def world(request, monkeypatch):
    skill = request.param
    attempt = {"id": ATTEMPT_ID, "user_id": OWNER, "test_id": "t-uuid", "status": "submitted", "sitting_id": None,
               "score": 1, "band_estimate": 6.5, "scoring_policy": "diagnostic", "paper_revision": None,
               "grading_details": [
                   {"q_num": 1, "correct": True, "user_answer": "SECRET-MINE", "expected": "SECRET-KEY"},
                   {"q_num": 2, "correct": False, "user_answer": " ", "expected": "SECRET-KEY-2"}]}
    state = SimpleNamespace(skill=skill, attempt=attempt, admin=False, sealed=False, captured=None, envelopes=0)

    async def user(_authorization):
        return {"id": OWNER, "email": "u@x"}

    async def is_admin(_authorization):
        return state.admin

    def table(name):
        return _Query([attempt] if name == f"{skill}_test_attempts" else [])

    router = L if skill == "listening" else R
    monkeypatch.setattr(router, "supabase_admin", SimpleNamespace(table=table))
    monkeypatch.setattr(router, "_is_admin", is_admin)
    if skill == "listening":
        monkeypatch.setattr(L, "_require_auth", user)
        monkeypatch.setattr(L, "_fetch_attempt_or_404", lambda *_a: deepcopy(attempt))
        monkeypatch.setattr(L, "_assemble_listening_review", lambda *_a, **_k: {"opened": True})
        monkeypatch.setattr(L.blackeye, "attempt_is_blackeye", lambda *_a: False)
        path = f"/api/listening/tests/attempts/{ATTEMPT_ID}/review"
    else:
        monkeypatch.setattr(R, "get_supabase_user", user)
        monkeypatch.setattr(R, "_assemble_reading_review", lambda *_a, **_k: {"opened": True})
        path = f"/api/reading/test/attempts/{ATTEMPT_ID}/review"
    monkeypatch.setattr("services.mock_exam_service.is_sealed", lambda _sid: state.sealed)
    monkeypatch.setattr("services.review_notes.my_flagged_q_nums", lambda *_a, **_k: [])
    monkeypatch.setattr(svc, "_current_explanation_rows", lambda *_a: [{"object_id": "x"}])
    monkeypatch.setattr(svc, "_effective_policy", lambda *_a: {
        "mode": "immediate_after_capture", "capture_required": True})
    monkeypatch.setattr(svc, "_capture_row", lambda *_a: state.captured)
    real = svc.capture_required_envelope

    def counted(*args):
        state.envelopes += 1
        return real(*args)

    monkeypatch.setattr(svc, "capture_required_envelope", counted)
    from main import app
    client = TestClient(app, raise_server_exceptions=False)
    state.get = lambda: client.get(path, headers=AUTH)
    return state


def _assert_form(response):
    assert response.status_code == 409
    assert response.json()["detail"] == {
        "code": "capture_required",
        "message": "Hãy hoàn tất confidence trước khi xem đáp án và chữa bài.",
        "attempt_id": ATTEMPT_ID,
        "question_states": [{"question_number": 1, "blank": False}, {"question_number": 2, "blank": True}],
    }
    assert "SECRET" not in response.text
    assert response.headers["cache-control"] == "private, no-store"


def test_submitted_without_the_confidence_step_sends_the_form_and_no_answer(world):
    _assert_form(world.get())
    assert world.envelopes == 1


def test_not_submitted_keeps_its_plain_409(world):
    world.attempt["status"] = "in_progress"
    response = world.get()
    assert response.status_code == 409
    assert response.json()["detail"] == "Chưa có chữa bài — attempt chưa submit."


def test_the_review_opens_once_the_step_is_done(world, monkeypatch):
    world.captured = {"id": "capture-1"}
    if world.skill == "listening":
        # The route's response model needs the full payload; what matters here is that the gate let it through.
        opened = []
        monkeypatch.setattr(L, "_assemble_listening_review", lambda *_a, **_k: opened.append(1) or {})
        world.get()
        assert opened
    else:
        assert world.get().status_code == 200


def test_a_mock_sitting_is_403_until_released_then_sends_the_form(world):
    world.attempt["sitting_id"], world.sealed = "s-1", True
    assert world.get().status_code == 403
    assert world.envelopes == 0
    world.sealed = False
    _assert_form(world.get())


def test_an_admin_reading_a_learners_review_is_not_asked(world, monkeypatch):
    monkeypatch.setattr(L.blackeye, "test_identity", lambda *_a, **_k: {})
    monkeypatch.setattr(L.blackeye, "is_blackeye", lambda *_a: False)
    world.attempt["user_id"], world.admin = "00000000-0000-0000-0000-00000000cccc", True
    assert world.get().status_code != 409
    assert world.envelopes == 0
