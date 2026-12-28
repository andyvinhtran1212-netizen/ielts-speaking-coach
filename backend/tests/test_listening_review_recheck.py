"""LIS-REVIEW-RETRY-FIRST-1 (D-178, backlog 140): "Thử lại câu sai trước".

POST /api/listening/tests/attempts/{id}/questions/{q}/recheck re-marks ONE
typed answer on the review page. It writes nothing, has no admin bypass, uses
the same gate as the review, marks against the key the submit graded with, and
returns only ``{q_num, correct}``.
"""

from __future__ import annotations

import asyncio
from copy import deepcopy
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import listening as L
from services import listening_test_grader as grader


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


ATTEMPT_ID = "00000000-0000-4000-8000-000000000001"

_ATTEMPT = {
    "id": ATTEMPT_ID, "test_id": "t-uuid", "user_id": "U1", "status": "submitted",
    "score": 1, "band_estimate": 4.0, "scoring_policy": "diagnostic",
    "answers": [{"q_num": 1, "user_answer": "Brighten"}, {"q_num": 2, "user_answer": "x"}],
    "grading_details": [
        {"q_num": 1, "correct": False, "user_answer": "Brighten", "expected": "Brighton"},
        {"q_num": 2, "correct": True, "user_answer": "x", "expected": "x"},
    ],
}


def _policy(kind, accepted, settings=None):
    return {"version": 1, "policy_id": "synthetic/v1", "kind": kind, "accepted_answers": accepted,
            "settings": settings or {},
            "provenance": {"source_item_id": "synthetic", "source_sha256": "a" * 64, "item_revision": "v1",
                           "reviewer": "synthetic-reviewer", "review_status": "ACCEPTED"}}


def _exercises(tk="form_completion", answers=None):
    return [{"payload": {
        "template_kind": tk,
        "questions": [{"q_num": 1, "prompt": "City:"}, {"q_num": 2, "prompt": "Postcode:"}],
        "answers": answers if answers is not None else [
            {"q_num": 1, "answer": "Brighton", "alternatives": []},
            {"q_num": 2, "answer": "BN1 6QR", "alternatives": []},
        ],
    }}]


class _Q:
    def __init__(self, db, table):
        self._db, self._t = db, table
        db.calls.append(table)

    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def order(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def update(self, *a, **k): raise AssertionError("recheck must not write")
    def insert(self, *a, **k): raise AssertionError("recheck must not write")
    def upsert(self, *a, **k): raise AssertionError("recheck must not write")
    def delete(self, *a, **k): raise AssertionError("recheck must not write")
    def execute(self): return type("R", (), {"data": deepcopy(self._db.d.get(self._t, []))})()


class _DB:
    def __init__(self, attempt, exercises):
        self.calls: list[str] = []
        self.d = {
            "listening_test_attempts": [attempt],
            "listening_tests": [{"id": "t-uuid", "test_id": "ILR-LIS-001"}],
            "listening_content": [{"id": "c1"}],
            "listening_exercises": exercises,
        }

    def table(self, name): return _Q(self, name)
    def rpc(self, *a, **k): raise AssertionError("recheck must not call RPCs")


@pytest.fixture
def env(monkeypatch):
    def setup(attempt=None, exercises=None):
        attempt = deepcopy(attempt or _ATTEMPT)
        db = _DB(attempt, exercises if exercises is not None else _exercises())
        monkeypatch.setattr(L, "supabase_admin", db)
        monkeypatch.setattr(L, "_require_auth", AsyncMock(return_value={"id": "U1", "email": "u@x"}))
        monkeypatch.setattr(L, "_is_admin", AsyncMock(return_value=False))
        monkeypatch.setattr(L, "_fetch_attempt_or_404", lambda _id, _uid: deepcopy(attempt))
        monkeypatch.setattr(L, "_mock_sealed", lambda _a: False)
        monkeypatch.setattr("services.mock_correction_service.capture_required_envelope", lambda *_: None)
        monkeypatch.setattr("services.mock_correction_service._current_explanation_rows", lambda *_: [])
        monkeypatch.setattr(L.blackeye, "test_identity", lambda *_a, **_k: {"id": "t-uuid"})
        monkeypatch.setattr(L.blackeye, "attempt_is_blackeye", lambda *_: False)
        return db
    return setup


def _recheck(q_num, answer):
    from fastapi import Response
    return _run(L.recheck_listening_review_answer(
        ATTEMPT_ID, L.ListeningRecheckRequest(user_answer=answer), Response(),
        q_num=q_num, authorization="Bearer t"))


def _status(q_num, answer):
    with pytest.raises(HTTPException) as exc:
        _recheck(q_num, answer)
    return exc.value.status_code


# ── marking ────────────────────────────────────────────────────────────────


def test_recheck_marks_right_and_wrong_and_writes_nothing(env):
    db = env()
    before = deepcopy(db.d)
    assert _recheck(1, "brighton") == {"q_num": 1, "correct": True}
    assert _recheck(1, "Brighten") == {"q_num": 1, "correct": False}
    assert db.d == before
    assert "listening_test_attempts" not in db.calls  # the owner fetch is the gate's, not a re-read


def test_recheck_uses_the_edited_key_and_keeps_the_old_score(env):
    """An answer edited after submit (audit editor or drill sync) re-marks on the
    new key; the stored score and grading_details stay as submitted."""
    db = env()
    db.d["listening_exercises"] = _exercises(answers=[
        {"q_num": 1, "answer": "Brighten", "alternatives": []},
        {"q_num": 2, "answer": "BN1 6QR", "alternatives": []},
    ])
    assert _recheck(1, "Brighten") == {"q_num": 1, "correct": True}
    stored = db.d["listening_test_attempts"][0]
    assert stored["score"] == 1 and stored["grading_details"] == _ATTEMPT["grading_details"]


def test_recheck_uses_scoring_overrides_like_submit(env, monkeypatch):
    env()
    monkeypatch.setattr(
        "services.mock_correction_service._current_explanation_rows",
        lambda *_: [{"question_number": 1, "payload": {
            "audit": {"release_adjudication": {"override_version": "cambridge-release-overrides/1.0"}},
            "item": {"answer": {"canonical": "Brighton", "accepted_forms": ["Brighton", "Brighten"]}}}}])
    assert _recheck(1, "Brighten") == {"q_num": 1, "correct": True}


def test_recheck_prefers_the_frozen_snapshot_key(env, monkeypatch):
    env()
    frozen = [{"q_num": 1, "answer": "Hove", "alternatives": [], "template_kind": "form_completion"}]
    monkeypatch.setattr("services.mock_paper_policy.frozen_answer_key", lambda *_: deepcopy(frozen))
    assert _recheck(1, "Hove") == {"q_num": 1, "correct": True}
    assert _recheck(1, "Brighton") == {"q_num": 1, "correct": False}


def test_unknown_question_is_404(env):
    env()
    assert _status(9, "x") == 404


# ── gate: same order as the review, no admin bypass ────────────────────────


def test_other_users_attempt_is_404(env, monkeypatch):
    env()
    monkeypatch.setattr(L, "_fetch_attempt_or_404", Mock(side_effect=HTTPException(404, "Attempt not found")))
    assert _status(1, "brighton") == 404


def test_admin_gets_no_bypass(env, monkeypatch):
    """Admin may open any review, but recheck is owner-only: the owner fetch runs
    even for an admin, and a sealed mock stays 403."""
    env()
    monkeypatch.setattr(L, "_is_admin", AsyncMock(return_value=True))
    monkeypatch.setattr(L, "_fetch_attempt_or_404", Mock(side_effect=HTTPException(404, "Attempt not found")))
    assert _status(1, "brighton") == 404


def test_not_submitted_is_409(env):
    env(dict(_ATTEMPT, status="in_progress"))
    assert _status(1, "brighton") == 409


def test_sealed_mock_is_403(env, monkeypatch):
    env(dict(_ATTEMPT, sitting_id="s-1"))
    monkeypatch.setattr(L, "_mock_sealed", lambda _a: True)
    assert _status(1, "brighton") == 403


def test_confidence_capture_pending_is_409(env, monkeypatch):
    env()
    monkeypatch.setattr("services.mock_correction_service.capture_required_envelope",
                        lambda *_: {"attempt_id": ATTEMPT_ID, "post_test_capture_required": True,
                                    "question_states": [{"question_number": 1, "blank": False}]})
    assert _status(1, "brighton") == 409


def test_black_eye_owner_is_422_and_non_owner_404(env, monkeypatch):
    env()
    monkeypatch.setattr(L.blackeye, "attempt_is_blackeye", lambda *_: True)
    assert _status(1, "brighton") == 422
    monkeypatch.setattr(L, "_fetch_attempt_or_404", lambda *_: dict(_ATTEMPT, user_id="U2"))
    assert _status(1, "brighton") == 404


def test_report_only_is_422(env):
    env(dict(_ATTEMPT, scoring_policy="report_only"))
    assert _status(1, "brighton") == 422


# ── only ungrouped typed questions ─────────────────────────────────────────


@pytest.mark.parametrize("tk", ["form_completion", "table_completion", "notes_completion",
                                "sentence_completion", "summary_completion",
                                "flow_chart_completion", "short_answer"])
def test_every_typed_kind_is_accepted(env, tk):
    env(exercises=_exercises(tk))
    assert _recheck(1, "Brighton") == {"q_num": 1, "correct": True}


@pytest.mark.parametrize("tk", ["mcq_3option", "mcq_letter_label", "plan_label", "matching",
                                "keep_change", "unknown", "future_type", None])
def test_non_typed_or_unknown_kinds_are_422(env, tk):
    exercises = _exercises(tk)
    if tk is None:
        del exercises[0]["payload"]["template_kind"]
    env(exercises=exercises)
    assert _status(1, "A") == 422


def test_mcq_multi_group_is_422(env):
    env(exercises=_exercises("mcq_multi", [{"q_num": 1, "answer": "A"}, {"q_num": 2, "answer": "C"}]))
    assert _status(1, "A") == 422


def test_self_check_is_422_including_a_partially_marked_mcq_multi_group(env, monkeypatch):
    env(exercises=_exercises(answers=[{"q_num": 1, "answer": "Brighton", "scoring": "self_check"},
                                      {"q_num": 2, "answer": "BN1 6QR"}]))
    assert _status(1, "Brighton") == 422
    assert _recheck(2, "bn1 6qr") == {"q_num": 2, "correct": True}
    # A selection group with one self-check slot is wholly self-check (grade_attempt :402-404).
    group = [{"q_num": 1, "answer": "A", "template_kind": "mcq_multi", "group_key": "mm-1", "scoring": "self_check"},
             {"q_num": 2, "answer": "C", "template_kind": "mcq_multi", "group_key": "mm-1"}]
    monkeypatch.setattr("services.mock_paper_policy.frozen_answer_key", lambda *_: deepcopy(group))
    assert _status(2, "C") == 422


def test_option_id_policy_is_422_even_on_a_typed_kind(env, monkeypatch):
    env()
    key = [{"q_num": 1, "answer": "A", "alternatives": [], "template_kind": "form_completion",
            "response_policy": _policy("option_id", ["A"])}]
    monkeypatch.setattr("services.mock_paper_policy.frozen_answer_key", lambda *_: deepcopy(key))
    assert _status(1, "A") == 422


def test_literal_policy_question_is_marked_by_its_policy(env, monkeypatch):
    env()
    key = [{"q_num": 1, "answer": "9QP", "alternatives": [], "template_kind": "form_completion",
            "response_policy": _policy("literal", ["9QP", "ZX4 9QP"])}]
    monkeypatch.setattr("services.mock_paper_policy.frozen_answer_key", lambda *_: deepcopy(key))
    assert _recheck(1, "zx4 9qp") == {"q_num": 1, "correct": True}
    assert _recheck(1, "ZX4") == {"q_num": 1, "correct": False}


# ── wire shape ─────────────────────────────────────────────────────────────


def test_wire_body_is_only_q_num_and_correct_with_no_store(env):
    env()
    app = FastAPI()
    app.include_router(L.user_router)
    client = TestClient(app)
    url = f"/api/listening/tests/attempts/{ATTEMPT_ID}/questions/1/recheck"
    res = client.post(url, json={"user_answer": "brighton"}, headers={"Authorization": "Bearer t"})
    assert res.status_code == 200
    assert res.json() == {"q_num": 1, "correct": True}
    assert res.headers["cache-control"] == "private, no-store"
    assert client.post(url, json={"user_answer": "x", "expected": "y"}).status_code == 422
    assert client.post(url, json={"user_answer": "x" * 201}).status_code == 422


# ── the shared single-question matcher ─────────────────────────────────────


def test_grade_attempt_output_is_unchanged_by_the_check_answer_split():
    """Golden: the same key + answers as before the split (compared against the
    pre-split grader on staging e9ed88203) give these per-question rows."""
    key = [
        {"q_num": 1, "answer": "Brighton", "alternatives": [], "template_kind": "form_completion"},
        {"q_num": 2, "answer": "car park", "alternatives": ["parking"], "template_kind": "notes_completion"},
        {"q_num": 3, "answer": "9QP", "alternatives": [], "template_kind": "form_completion",
         "response_policy": _policy("literal", ["9QP", "ZX4 9QP"])},
        {"q_num": 4, "answer": "", "template_kind": "keep_change", "keep_change_action": "KEEP", "printed_value": "red"},
        {"q_num": 5, "answer": "blue", "alternatives": [], "template_kind": "keep_change",
         "keep_change_action": "CHANGE", "printed_value": "red"},
        {"q_num": 6, "answer": "B", "template_kind": "mcq_multi", "group_key": "mm-6"},
        {"q_num": 7, "answer": "D", "template_kind": "mcq_multi", "group_key": "mm-6"},
        {"q_num": 8, "answer": "sketch", "template_kind": "short_answer", "scoring": "self_check"},
        {"q_num": 9, "answer": "42", "template_kind": "short_answer",
         "response_policy": _policy("number", ["42", "forty-two"], {"locale": "en"})},
    ]
    answers = [{"q_num": 1, "user_answer": "brighton"}, {"q_num": 2, "user_answer": "Parking"},
               {"q_num": 3, "user_answer": "zx4 9qp"}, {"q_num": 4, "user_answer": "keep"},
               {"q_num": 5, "user_answer": "CHANGE: blue"}, {"q_num": 6, "user_answer": "D"},
               {"q_num": 7, "user_answer": "A"}, {"q_num": 8, "user_answer": "x"},
               {"q_num": 9, "user_answer": "forty-two"}]
    out = grader.grade_attempt(answers, key)
    assert [(r["q_num"], r["correct"], r["alternatives"]) for r in out["per_question"]] == [
        (1, True, []), (2, True, ["parking"]), (3, True, ["ZX4 9QP"]), (4, True, []), (5, True, []),
        (6, True, []), (7, False, []), (8, None, []), (9, True, ["forty-two"])]
    assert out["score"] == 7


@pytest.mark.parametrize("answer,ok", [("KEEP", False), ("CHANGE: blue", True), ("CHANGE: red", False),
                                       ("CHANGE:", False), ("blue", False)])
def test_check_answer_covers_the_keep_change_branch(answer, ok):
    row = {"q_num": 5, "answer": "blue", "alternatives": [], "template_kind": "keep_change",
           "keep_change_action": "CHANGE", "printed_value": "red"}
    assert grader.check_answer(row, answer) == (ok, [])


# ── who is offered the retry toggle (review payload) ─────────────────────────

def _review_as(monkeypatch, *, caller, admin, attempt=None, sealed=False):
    """GET the review as ``caller``. The review body is stubbed: only the
    gate and the server-derived ``retry_allowed`` are under test."""
    attempt = deepcopy(attempt or _ATTEMPT)
    db = _DB(attempt, _exercises())
    monkeypatch.setattr(L, "supabase_admin", db)
    monkeypatch.setattr(L, "_require_auth", AsyncMock(return_value={"id": caller, "email": "c@x"}))
    monkeypatch.setattr(L, "_is_admin", AsyncMock(return_value=admin))
    monkeypatch.setattr(L, "_fetch_attempt_or_404", lambda _id, uid: (
        deepcopy(attempt) if uid == attempt["user_id"] else (_ for _ in ()).throw(HTTPException(404, "Attempt not found"))))
    monkeypatch.setattr(L, "_mock_sealed", lambda _a: sealed)
    monkeypatch.setattr("services.mock_correction_service.capture_required_envelope", lambda *_: None)
    monkeypatch.setattr(L.blackeye, "test_identity", lambda *_a, **_k: {"id": "t-uuid"})
    monkeypatch.setattr(L.blackeye, "is_blackeye", lambda *_a, **_k: False)
    monkeypatch.setattr(L.blackeye, "attempt_is_blackeye", lambda *_: False)
    monkeypatch.setattr(L, "_assemble_listening_review", lambda a, *_x, **_k: {
        "attempt_id": a["id"], "scoring_policy": a.get("scoring_policy") or "diagnostic", "review": []})
    monkeypatch.setattr("services.review_notes.my_flagged_q_nums", lambda *_a, **_k: [])
    return _run(L.get_listening_test_attempt_review(ATTEMPT_ID, authorization="Bearer t"))


def test_learner_viewing_their_own_attempt_is_offered_the_retry(monkeypatch):
    assert _review_as(monkeypatch, caller="U1", admin=False)["retry_allowed"] is True


def test_admin_viewing_a_learner_attempt_is_not_offered_the_retry(monkeypatch):
    """Whatever link the admin used (class console ``from=admin`` or a bare
    bookmarked URL), the server answers for the attempt, not the URL."""
    body = _review_as(monkeypatch, caller="ADMIN", admin=True)
    assert body["attempt_id"] == ATTEMPT_ID
    assert body["retry_allowed"] is False


def test_report_only_and_an_admins_own_sealed_mock_are_not_offered(monkeypatch):
    report_only = {**_ATTEMPT, "scoring_policy": "report_only"}
    assert _review_as(monkeypatch, caller="U1", admin=False, attempt=report_only)["retry_allowed"] is False
    assert _review_as(monkeypatch, caller="U1", admin=True, sealed=True)["retry_allowed"] is False
    assert _review_as(monkeypatch, caller="U1", admin=True, sealed=False)["retry_allowed"] is True


def test_retry_allowed_defaults_closed_in_the_contract():
    from models.listening_programmes import ListeningAttemptReviewResponse
    assert ListeningAttemptReviewResponse().retry_allowed is False
