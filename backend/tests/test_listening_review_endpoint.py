"""tests/test_listening_review_endpoint.py — listening-review-ui Phase B (backend).

GET /api/listening/tests/attempts/{id}/review — owner-only, submitted-gated
chữa-bài that joins grading_details with each question's audio replay window +
rich solution (from the imported exercise payloads), transcripts, and a signed
full-audio URL. Lesson 20 — assert the real joined VALUES.
"""

from __future__ import annotations

import asyncio
from copy import deepcopy
import json
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from models.listening_programmes import ListeningAttemptReviewResponse
from routers import listening as L


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


_ATTEMPT_SUBMITTED = {
    "id": "att-1", "test_id": "t-uuid", "user_id": "U1", "status": "submitted",
    "score": 32, "band_estimate": 7.0, "trap_analytics": {},
    "grading_details": [
        {"q_num": 1, "correct": True,  "user_answer": "Brighton", "expected": "Brighton"},
        {"q_num": 2, "correct": False, "user_answer": "x",        "expected": "BN1 6QR"},
    ],
}
_TEST_ROW = {
    "id": "t-uuid", "test_id": "ILR-LIS-001", "title": "Pilot 01", "band_target": 5.5,
    "cue_points": [{"type": "section", "section_num": 1, "timestamp_seconds": 31.22}],
    "full_audio_storage_path": "tests/t-uuid/full.mp3", "full_audio_duration_seconds": 1664,
    "metadata": {"section_offsets": {"S1": 31.22}, "band_conversion": [{"raw_min": 30, "raw_max": 31, "band": 7.0}]},
    "themes": {"s1": "Cookery"},
}
_CONTENT = [{"id": "c1", "section_num": 1, "title": "S1", "transcript": "…", "metadata": {"theme": "Cookery"}}]
_EXERCISES = [{"payload": {
    "variant": "form_completion",
    "questions": [{"q_num": 1, "prompt": "City:"}, {"q_num": 2, "prompt": "Postcode:"}],
    "audio_windows": {"1": {"start": 126.32, "end": 135.64, "section": "S1"},
                       "2": {"start": 135.82, "end": 151.34, "section": "S1"}},
    "solutions": {"1": {"answer": "Brighton", "translation_vi": "…", "skills": "K1, K2"},
                   "2": {"answer": "BN1 6QR"}},
    "transcript_anchors": {"1": 7, "2": 9},
}}]


class _Q:
    def __init__(self, db, table): self._db = db; self._t = table
    def select(self, *a, **k): return self
    def eq(self, *a, **k): return self
    def in_(self, *a, **k): return self
    def order(self, *a, **k): return self
    def limit(self, *a, **k): return self
    def execute(self): return type("R", (), {"data": self._db.get(self._t, [])})()


class _Signer:
    def from_(self, *a, **k): return self
    def create_signed_url(self, path, ttl): return {"signedURL": f"https://signed/{path}?t={ttl}"}


class _MissingSigner(_Signer):
    def create_signed_url(self, path, ttl): return {}


class _DB:
    def __init__(self, attempt):
        self._d = {
            "listening_test_attempts": [attempt],
            "listening_tests": [_TEST_ROW],
            "listening_content": _CONTENT,
            "listening_exercises": _EXERCISES,
        }
        self.storage = _Signer()
    def table(self, n): return _Q(self._d, n)


def _patch(monkeypatch, attempt):
    async def _ok(_a): return {"id": "U1", "email": "u@x"}
    monkeypatch.setattr(L, "_require_auth", _ok)
    monkeypatch.setattr(L, "supabase_admin", _DB(attempt))
    # _fetch_attempt_or_404 enforces owner internally; our stub returns the row.


def test_review_joins_window_and_solution_per_question(monkeypatch):
    _patch(monkeypatch, _ATTEMPT_SUBMITTED)
    out = _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert out["test_id"] == "ILR-LIS-001" and out["status"] == "submitted"
    assert out["form_id"] == "t-uuid" and out["form_id"] != out["attempt_id"]
    assert ListeningAttemptReviewResponse.model_validate(out).form_id == "t-uuid"
    assert out["max_score"] == 2 and out["score"] == 32 and out["band_estimate"] == 7.0
    assert out["audio_url"].startswith("https://signed/tests/t-uuid/full.mp3")
    assert out["section_offsets"] == {"S1": 31.22}
    assert out["band_conversion"][0]["band"] == 7.0
    by_q = {r["q_num"]: r for r in out["review"]}
    # Q1: correct + joined audio window (full_test-absolute) + solution
    assert by_q[1]["correct"] is True
    assert by_q[1]["audio_window"] == {"start": 126.32, "end": 135.64, "section": "S1"}
    assert by_q[1]["section"] == "S1"
    # FastAPI validates this response model after the handler returns. Imported
    # audio windows use labels like "S1", so a numeric-only field causes a 500.
    assert ListeningAttemptReviewResponse.model_validate(out).review[0].section == "S1"
    assert by_q[1]["solution"]["skills"] == "K1, K2"
    assert by_q[1]["prompt"] == "City:"
    # v1.2: per-question transcript paragraph anchor flows through to the review
    assert by_q[1]["transcript_anchor"] == 7
    # Q2: wrong, expected surfaced
    assert by_q[2]["correct"] is False and by_q[2]["expected"] == "BN1 6QR"
    # transcripts present
    assert out["sections"][0]["section_num"] == 1


@pytest.mark.parametrize("self_check", [False, True])
def test_keep_change_review_joins_printed_value_and_correction(monkeypatch, self_check):
    attempt = deepcopy(_ATTEMPT_SUBMITTED)
    if self_check:
        attempt["grading_details"][0].update(self_check=True, correct=None, alternatives=["Harbour"])
    _patch(monkeypatch, attempt)
    db = _DB(attempt)
    exercises = deepcopy(_EXERCISES)
    payload = exercises[0]["payload"]
    payload["variant"] = payload["template_kind"] = "keep_change"
    payload["questions"][0]["printed_value"] = "Cedar Avenue."
    db._d["listening_exercises"] = exercises
    monkeypatch.setattr(L, "supabase_admin", db)
    out = _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    item = ListeningAttemptReviewResponse.model_validate(out).review[0].model_dump()
    assert item["question_type"] == "keep_change"
    assert item["printed_value"] == "Cedar Avenue."
    assert item["user_answer"] == "Brighton"
    assert item["expected"] == "Brighton"
    if self_check:
        assert item["self_check"] is True and item["correct"] is None
        assert item["alternatives"] == ["Harbour"]
        assert out["max_score"] == 1


def test_review_409_when_not_submitted(monkeypatch):
    in_progress = dict(_ATTEMPT_SUBMITTED, status="in_progress")
    _patch(monkeypatch, in_progress)
    with pytest.raises(HTTPException) as e:
        _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert e.value.status_code == 409


@pytest.mark.parametrize("all_self_check", [False, True])
def test_self_check_review_keeps_reference_explanation_and_scored_maximum(monkeypatch, all_self_check):
    attempt = deepcopy(_ATTEMPT_SUBMITTED)
    attempt.update(score=0 if all_self_check else 1, band_estimate=None)
    attempt["grading_details"][0].update(self_check=True, correct=None, alternatives=["navy"])
    attempt["grading_details"][1]["correct"] = True
    if all_self_check:
        attempt["grading_details"][1].update(self_check=True, correct=None)
    _patch(monkeypatch, attempt)
    out = _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert out["max_score"] == (0 if all_self_check else 1)
    first = out["review"][0]
    assert first["self_check"] is True and first["correct"] is None
    assert first["user_answer"] == "Brighton" and first["expected"] == "Brighton"
    assert first["alternatives"] == ["navy"]
    assert first["solution"] == _EXERCISES[0]["payload"]["solutions"]["1"]
    wire = ListeningAttemptReviewResponse.model_validate(out)
    assert wire.review[0].self_check is True and wire.review[0].correct is None


def test_admin_preview_propagates_partial_multi_select_self_check_marker(monkeypatch):
    _patch(monkeypatch, deepcopy(_ATTEMPT_SUBMITTED))
    db = _DB(deepcopy(_ATTEMPT_SUBMITTED))
    row = deepcopy(_EXERCISES[0])
    row["payload"].update(template_kind="mcq_multi", answers=[
        {"q_num": 1, "answer": "A", "scoring": "self_check"}, {"q_num": 2, "answer": "B"},
    ])
    db._d["listening_exercises"] = [row]
    monkeypatch.setattr(L, "supabase_admin", db)
    monkeypatch.setattr(L, "require_admin", AsyncMock(return_value={"id": "admin"}))
    out = _run(L.admin_preview_listening_test("t-uuid", authorization="x"))
    assert out["preview"] is True and out["max_score"] == 0 and out["score"] is None
    assert all(item["self_check"] is True and item["correct"] is None for item in out["review"])


def test_report_only_review_503_when_required_audio_cannot_be_signed(monkeypatch):
    attempt = dict(_ATTEMPT_SUBMITTED, scoring_policy="report_only")
    _patch(monkeypatch, attempt)
    db = _DB(attempt)
    db._d["listening_tests"] = [dict(
        _TEST_ROW,
        scoring_policy="report_only",
        programme_id="general-listening-practice",
    )]
    db.storage = _MissingSigner()
    monkeypatch.setattr(L, "supabase_admin", db)

    with pytest.raises(HTTPException) as exc:
        _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert exc.value.status_code == 503
    assert "audio" in str(exc.value.detail).lower()


def test_review_admin_bypasses_ownership(monkeypatch):
    """2026-07-12: an admin may open ANOTHER user's (U1's) submitted attempt —
    the mock-review console reuses this endpoint while deciding the band."""
    async def _caller(_a): return {"id": "ADMIN1", "email": "admin@x"}
    async def _admin_true(_a): return True
    monkeypatch.setattr(L, "_require_auth", _caller)
    monkeypatch.setattr(L, "_is_admin", _admin_true)
    monkeypatch.setattr(L, "supabase_admin", _DB(_ATTEMPT_SUBMITTED))
    out = _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert out["score"] == 32


def test_review_admin_bypasses_seal(monkeypatch):
    """2026-07-12: an admin may open a still-sealed 4-skill mock attempt —
    everyone else stays blocked by _mock_sealed until the sitting releases."""
    async def _caller(_a): return {"id": "ADMIN1", "email": "admin@x"}
    async def _admin_true(_a): return True
    monkeypatch.setattr(L, "_require_auth", _caller)
    monkeypatch.setattr(L, "_is_admin", _admin_true)
    monkeypatch.setattr(L, "_mock_sealed", lambda attempt: True)
    monkeypatch.setattr(L, "supabase_admin", _DB(_ATTEMPT_SUBMITTED))
    out = _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert out["score"] == 32


# ── Mini-test replay rebase (audio_window absolute → section-relative) ─────────
# A mini's premixed audio is its SINGLE section alone (mp3 starts ~0), but the
# stored window is full-test-absolute (= section-relative + section_offset).
# Seeking absolute lands `section_offset` seconds too late. Rebase fixes it.

def test_rebase_audio_window_pure():
    offs = {"S3": 30.12}
    # mini: subtract the section offset → section-relative
    assert L._rebase_audio_window(
        {"start": 95.68, "end": 108.23, "section": "S3"}, True, offs) == \
        {"start": 65.56, "end": 78.11, "section": "S3"}
    # full test (is_mini=False): pass through UNCHANGED — regression guard
    assert L._rebase_audio_window(
        {"start": 95.68, "end": 108.23, "section": "S3"}, False, offs) == \
        {"start": 95.68, "end": 108.23, "section": "S3"}
    # missing offset / unknown section / None → pass through (never crash)
    assert L._rebase_audio_window(
        {"start": 10.0, "end": 20.0, "section": "S9"}, True, offs) == \
        {"start": 10.0, "end": 20.0, "section": "S9"}
    assert L._rebase_audio_window(None, True, offs) is None


# A 1-section "Section 3" mini, modelled on the real LIS_L01 pack: Q1's answer
# turn sits at ~67–77 s in the section-only mp3, but the stored window is the
# absolute 95.68–108.23 (= 65.56–78.11 + 30.12). The endpoint must serve the
# rebased 65.56–78.11 so the player seeks the answer, not 30 s past it.
_MINI_ATTEMPT = dict(_ATTEMPT_SUBMITTED, grading_details=[
    {"q_num": 1, "correct": True, "user_answer": "Brennan", "expected": "Brennan"},
])
_MINI_TEST_ROW = {
    "id": "t-uuid", "test_id": "ILR-LIS-L01", "title": "L01 mini", "band_target": 5.5,
    "cue_points": [], "full_audio_storage_path": "tests/t-uuid/full.mp3",
    "full_audio_duration_seconds": 302,
    "test_type": "mini",   # mig 157 — cột thật
    "metadata": {"section_offsets": {"S3": 30.12}},
    "themes": {},
}
_MINI_CONTENT = [{"id": "c3", "section_num": 3, "title": "S3", "transcript": "…",
                  "metadata": {"theme": "Family", "section_offset": 30.12}}]
_MINI_EXERCISES = [{"payload": {
    "variant": "sentence_completion",
    "questions": [{"q_num": 1, "prompt": "The student's surname is ___"}],
    "audio_windows": {"1": {"start": 95.68, "end": 108.23, "section": "S3"}},
    "solutions": {"1": {"answer": "Brennan"}},
    "transcript_anchors": {"1": 1},
}}]


def test_review_mini_rebases_window_to_section_relative(monkeypatch):
    async def _ok(_a): return {"id": "U1", "email": "u@x"}
    monkeypatch.setattr(L, "_require_auth", _ok)
    db = _DB(_MINI_ATTEMPT)
    db._d["listening_tests"] = [_MINI_TEST_ROW]
    db._d["listening_content"] = _MINI_CONTENT
    db._d["listening_exercises"] = _MINI_EXERCISES
    monkeypatch.setattr(L, "supabase_admin", db)

    out = _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    win = {r["q_num"]: r for r in out["review"]}[1]["audio_window"]
    # rebased to section-relative (absolute 95.68 − offset 30.12)
    assert win == {"start": 65.56, "end": 78.11, "section": "S3"}
    # lands ON the answer turn (~67–77 s in the section mp3), NOT 30 s late
    # (the wrong turn at this pack starts at 95.22 s)
    assert win["start"] < 95.22, "must seek before the next (wrong) turn"
    assert win["start"] <= 77.11 and win["end"] >= 67.06, "window must overlap the answer turn"


def test_review_test_projection_selects_test_type():
    """Mig 157 — is_mini đọc test_row['test_type'] (cột thật). Projection của
    fetch listening_tests trong review PHẢI select cột này; thiếu nó thì mọi
    mini mới (metadata không còn test_type) mất rebase audio window. Fake ở
    trên bỏ qua projection nên pin thẳng vào source (Codex P1, PR #798)."""
    import inspect, re
    # Đợt 2 — thân hàm tách sang _assemble_listening_review để bản xem trước của
    # admin dùng LẠI đúng payload này (dựng lại lần hai là cách hai bên trôi khỏi
    # nhau). Projection vẫn phải select test_type; chỉ đổi chỗ.
    src = inspect.getsource(L._assemble_listening_review)
    m = re.search(r'table\("listening_tests"\)[\s\S]{0,200}?select\("([^"]+)"', src)
    assert m, "listening_tests fetch not found in review route"
    assert "test_type" in m.group(1)


@pytest.mark.parametrize("admin_preview", [False, True])
@pytest.mark.parametrize("inline_svg", [False, True])
def test_storage_map_review_and_admin_preview_sign_only_runtime_payload(monkeypatch, admin_preview, inline_svg):
    fixture = json.loads((Path(__file__).resolve().parents[2] /
        "frontend/tests/fixtures/listening-review-l025-map.json").read_text())
    payload = deepcopy(fixture["authored_question"]["payload"])
    if not inline_svg:
        payload.pop("map_svg")
    path = "maps/l025/original.png"
    payload["map_image_storage_path"] = path
    attempt = dict(_ATTEMPT_SUBMITTED, grading_details=[
        {"q_num": 16, "correct": True, "user_answer": "A", "expected": "A"}])
    _patch(monkeypatch, attempt)
    db = _DB(attempt)
    db._d["listening_exercises"] = [{"id": "map-block", "payload": payload}]
    before = deepcopy(db._d)
    monkeypatch.setattr(L, "supabase_admin", db)
    monkeypatch.setattr(L, "_is_admin", AsyncMock(return_value=False))
    monkeypatch.setattr(L, "require_admin", AsyncMock(return_value={"id": "admin"}))
    signer = Mock(wraps=L._sign_map_image_url)
    monkeypatch.setattr(L, "_sign_map_image_url", signer)
    monkeypatch.setattr("services.mock_review_context.attach_review_web_explanations", lambda *_: {})
    out = _run(L.admin_preview_listening_test("t-uuid", authorization="x") if admin_preview
        else L.get_listening_test_attempt_review("att-1", authorization="x"))
    context = next(row for row in out["review"] if row["q_num"] == 16)["question_context"]
    assert context["options"] == fixture["expected_context"]["options"]
    if inline_svg:
        assert context["map_svg"] == payload["map_svg"]
        assert context["map_image_url"] is None
        signer.assert_not_called()
    else:
        assert context["map_image_url"] == f"https://signed/{path}?t=7200"
        assert context["context_provenance"]["map_image_url"] == "current_content_fallback"
        signer.assert_called_once_with(path, expires_in=7200)
    assert db._d == before
    assert "map_image_storage_path" not in context
    assert "map_description" not in str(context)


@pytest.mark.parametrize("guard,status", [("auth", 401), ("owner", 404),
    ("status", 409), ("sealed", 403), ("confidence", 409)])
def test_map_signing_runs_only_after_existing_review_guards(monkeypatch, guard, status):
    attempt = dict(_ATTEMPT_SUBMITTED, status="in_progress" if guard == "status" else "submitted")
    _patch(monkeypatch, attempt)
    L.supabase_admin._d["listening_exercises"] = deepcopy(_EXERCISES)
    L.supabase_admin._d["listening_exercises"][0]["payload"]["map_image_storage_path"] = "maps/private.png"
    monkeypatch.setattr(L, "_is_admin", AsyncMock(return_value=False))
    signer = Mock(return_value="https://signed/private-map")
    monkeypatch.setattr(L, "_sign_map_image_url", signer)
    if guard == "auth":
        monkeypatch.setattr(L, "_require_auth", AsyncMock(side_effect=HTTPException(401, "unauthorized")))
    elif guard == "owner":
        monkeypatch.setattr(L, "_fetch_attempt_or_404", Mock(side_effect=HTTPException(404, "not owned")))
    elif guard == "sealed":
        monkeypatch.setattr(L, "_mock_sealed", lambda _: True)
    elif guard == "confidence":
        monkeypatch.setattr("services.mock_correction_service.capture_required_envelope", lambda *_: {
            "attempt_id": "att-1", "post_test_capture_required": True, "result_withheld": True,
            "question_states": [{"question_number": 1, "blank": False}]})
    with pytest.raises(HTTPException) as exc:
        _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert exc.value.status_code == status
    signer.assert_not_called()


@pytest.fixture
def preview_explanation_db(monkeypatch):
    from services import mock_correction_service

    attempt = deepcopy(_ATTEMPT_SUBMITTED)
    attempt["id"] = "00000000-0000-4000-8000-000000000001"
    # Arbitrary persisted JSON must never become a top-level preview capability.
    attempt["result_summary"] = {"_admin_preview": True}
    _patch(monkeypatch, attempt)
    db = _DB(attempt)
    db._d = deepcopy(db._d)
    db._d["listening_tests"][0].update(
        public_practice_enabled=True, web_explanation_mode="disabled",
    )
    db._d["listening_exercises"][0]["payload"]["answers"] = [
        {"q_num": 1, "answer": "Brighton"},
        {"q_num": 2, "answer": "BN1 6QR"},
    ]
    db._d["web_explanation_objects"] = [{
        "question_number": q, "content_version": "v1", "object_id": f"listening-q{q}",
        "rights_status": "PENDING", "editorial_status": "APPROVED",
        "serving_status": "BLOCKED_PENDING_RIGHTS_REVIEW",
        "payload": {"object_id": f"listening-q{q}", "rationale": f"Explanation {q}"},
    } for q in range(1, 41)]
    monkeypatch.setattr(L, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(L, "_is_admin", AsyncMock(return_value=False))
    return db


def _set_explanation_rights(db, blocked):
    if not blocked:
        for row in db._d["web_explanation_objects"]:
            row.update(rights_status="APPROVED", serving_status="ELIGIBLE_AFTER_GLOBAL_RELEASE_GATES")


@pytest.mark.parametrize("blocked_rights", [False, True])
def test_admin_preview_attaches_disabled_web_explanations(monkeypatch, preview_explanation_db, blocked_rights):
    db = preview_explanation_db
    _set_explanation_rights(db, blocked_rights)
    before = deepcopy(db._d)
    guard = AsyncMock(return_value={"id": "admin"})
    monkeypatch.setattr(L, "require_admin", guard)
    app = FastAPI()
    app.include_router(L.admin_router)

    with TestClient(app) as client:
        # The initial response and a full reload both read the same canonical objects.
        for _ in range(2):
            response = client.get("/admin/listening/tests/t-uuid/preview", headers={"Authorization": "Bearer fixture"})
            assert response.status_code == 200
            out = response.json()
            assert out["preview"] is True and out["attempt_id"] is None
            assert out["score"] is None and out["band_estimate"] is None
            assert out["web_explanation_access"] == {
                "has_content": True, "allowed": True, "reason": "admin_preview", "content_version": "v1",
            }
            assert [item["web_explanation_object"] for item in out["review"]] == [
                row["payload"] for row in db._d["web_explanation_objects"][:2]
            ]
            assert "_admin_preview" not in out
    assert guard.await_count == 2
    assert db._d == before


@pytest.mark.parametrize("blocked_rights", [False, True])
def test_learner_cannot_enable_preview_on_same_disabled_paper(preview_explanation_db, blocked_rights):
    db = preview_explanation_db
    _set_explanation_rights(db, blocked_rights)
    before = deepcopy(db._d)
    attempt = db._d["listening_test_attempts"][0]
    app = FastAPI()
    app.include_router(L.user_router)

    with TestClient(app) as client:
        response = client.get(
            f'/api/listening/tests/attempts/{attempt["id"]}/review?_admin_preview=true&admin_preview=1',
            headers={"Authorization": "Bearer fixture"},
        )
    assert response.status_code == 200
    out = response.json()
    assert out["web_explanation_access"]["allowed"] is False
    assert out["web_explanation_access"]["reason"] == (
        "content_release_gates_blocked" if blocked_rights else "disabled_by_admin"
    )
    assert all("web_explanation_object" not in item for item in out["review"])
    assert "_admin_preview" not in attempt
    assert db._d == before


@pytest.mark.parametrize("role", [None, "student", "instructor"])
def test_listening_preview_enforces_real_admin_guard_before_content(monkeypatch, role):
    from types import SimpleNamespace
    from routers import admin

    if role is not None:
        monkeypatch.setattr(admin, "get_supabase_user", AsyncMock(return_value={"id": "non-admin"}))
        monkeypatch.setattr(admin, "_staff_role_row", AsyncMock(return_value=SimpleNamespace(data=[{"role": role}])))
    db = Mock()
    builder = Mock()
    monkeypatch.setattr(L, "supabase_admin", db)
    monkeypatch.setattr(L, "_assemble_listening_review", builder)
    app = FastAPI()
    app.include_router(L.admin_router)

    with TestClient(app) as client:
        response = client.get("/admin/listening/tests/t-uuid/preview", headers={"Authorization": "Bearer fixture"} if role else {})
    assert response.status_code == (403 if role else 401)
    db.table.assert_not_called()
    builder.assert_not_called()


@pytest.mark.parametrize("mixed", [False, True])
def test_review_self_check_display_fields_do_not_regrade_history(monkeypatch, mixed):
    import copy
    attempt = copy.deepcopy(_ATTEMPT_SUBMITTED)
    attempt["score"] = 1 if mixed else 0
    attempt["grading_details"][0].update(self_check=True, correct=None)
    if not mixed:
        for row in attempt["grading_details"]:
            row.update(self_check=True, correct=None)
    before = copy.deepcopy(attempt)
    _patch(monkeypatch, attempt)
    out = _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert out["score"] == (1 if mixed else None)
    assert out["max_score"] == (1 if mixed else 0)
    assert out["score_mode"] == ("mixed" if mixed else "self_check_only")
    assert out["self_check_count"] == (1 if mixed else 2)
    # H1 retains stored historical fields/proofs, only the display mode is derived.
    assert attempt == before


def test_admin_preview_sets_form_id_and_validates_review_contract(monkeypatch):
    async def _admin_ok(_a):
        return {"id": "admin-1", "email": "admin@x"}

    monkeypatch.setattr(L, "require_admin", _admin_ok)
    monkeypatch.setattr(L, "supabase_admin", _DB(_ATTEMPT_SUBMITTED))
    out = _run(L.admin_preview_listening_test("t-uuid", authorization="x"))
    assert out["preview"] is True
    assert out["attempt_id"] is None
    assert out["test_id"] == "ILR-LIS-001"
    assert out["form_id"] == "t-uuid"
    assert ListeningAttemptReviewResponse.model_validate(out).form_id == "t-uuid"


def test_graded_review_includes_accepted_alternatives_for_near_miss(monkeypatch):
    attempt = deepcopy(_ATTEMPT_SUBMITTED)
    attempt["id"] = "11111111-1111-1111-1111-111111111111"
    attempt["score"] = 0
    attempt["grading_details"] = [
        {
            "q_num": 1,
            "correct": False,
            "user_answer": "ocurred",
            "expected": "happened",
            "alternatives": ["occurred"],
        },
        {
            "q_num": 2,
            "correct": False,
            "user_answer": "x",
            "expected": "BN1 6QR",
        },
    ]
    _patch(monkeypatch, attempt)
    app = FastAPI()
    app.include_router(L.user_router)

    with TestClient(app) as client:
        response = client.get(
            f"/api/listening/tests/attempts/{attempt['id']}/review",
            headers={"Authorization": "Bearer fixture"},
        )
    assert response.status_code == 200
    out = response.json()
    ListeningAttemptReviewResponse.model_validate(out)
    by_q = {item["q_num"]: item for item in out["review"]}
    assert by_q[1]["self_check"] is False
    assert by_q[1]["correct"] is False
    assert by_q[1]["expected"] == "happened"
    assert by_q[1]["alternatives"] == ["occurred"]
    assert by_q[1]["user_answer"] == "ocurred"
    assert by_q[2]["alternatives"] == []


# ── LIS-REVIEW-ACCEPTED-FORM-1: why a differently written answer counted ────

_BOTH_RULES = ["number_forms", "answer_forms"]


@pytest.mark.parametrize("row,flagged", [
    ({"correct": True, "user_answer": "fifteen", "expected": "15", "rules": _BOTH_RULES}, True),
    ({"correct": True, "user_answer": "15", "expected": "15", "rules": _BOTH_RULES}, False),
    # A listed alternative is part of the key, not an extra form.
    ({"correct": True, "user_answer": "fifteen", "expected": "15", "alternatives": ["fifteen"],
      "rules": _BOTH_RULES}, False),
    # Marked with the old rules (e.g. credited by hand): nothing to explain.
    ({"correct": True, "user_answer": "fifteen", "expected": "15"}, False),
    ({"correct": False, "user_answer": "fifty", "expected": "15", "rules": _BOTH_RULES}, False),
    ({"correct": True, "user_answer": "D", "expected": "A", "group": "mcq_multi",
      "rules": _BOTH_RULES}, False),
    ({"correct": None, "self_check": True, "user_answer": "x", "expected": "15",
      "rules": _BOTH_RULES}, False),
])
def test_review_flags_answers_right_only_through_extra_forms(monkeypatch, row, flagged):
    attempt = {**_ATTEMPT_SUBMITTED, "grading_details": [{"q_num": 1, **row}]}
    _patch(monkeypatch, attempt)
    out = _run(L.get_listening_test_attempt_review("att-1", authorization="x"))
    assert out["review"][0]["accepted_form"] is flagged
