"""PUBLICSITE-0059 FR-016 (G05-T15): maintenance_mode guard on learner write routers."""
from __future__ import annotations

import re
from pathlib import Path

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from services import maintenance_guard, runtime_flags

# The learner routers that stop on writes during maintenance. Adding or removing
# one is a decision; this list is the contract (plan 5.x "test liệt kê route bị chặn").
GUARDED = {
    "sessions_router", "questions_router", "grading_router", "writing_student_router",
    "reading_student_router", "exams_router", "mock_exams_router", "mock_corrections_router",
    "exercises_user_router", "flashcards_user_router", "listening_user_router",
    "listening_source_collection_router", "quiz_player_router", "vocabulary_bank_router",
    "vocab_units_router", "vocabulary_sets_router", "grammar_lesson_router", "class_student_router",
    "advanced_vocab_router", "pronunciation_router", "kp_router",
    "review_notes_router", "mock_attempt_flags_router",
}
# Must stay open in maintenance: sign-in, accounts, orders, catalogue, public reads, telemetry.
OPEN = {
    "auth_router", "account_session_router", "enrollment_router", "me_access_router",
    "courses_public_router", "account_data_router", "library_router", "analytics_router",
    "export_router", "health_router", "site_info_router", "grammar_router",
}


def _app(flag_on, monkeypatch, *, lookup_error=False):
    def fake(key, default=True, *, on_error=None):
        if lookup_error:
            return default if on_error is None else on_error
        assert key == "maintenance_mode" and default is False and on_error is False
        return flag_on

    monkeypatch.setattr(runtime_flags, "is_enabled", fake)
    app = FastAPI()

    @app.post("/work", dependencies=[Depends(maintenance_guard.require_not_in_maintenance)])
    def post_work():
        return {"ok": True}

    @app.get("/work", dependencies=[Depends(maintenance_guard.require_not_in_maintenance)])
    def get_work():
        return {"ok": True}

    @app.post("/auth/login-code/verify", dependencies=[Depends(maintenance_guard.require_not_in_maintenance)])
    def login_code():
        return {"ok": True}

    return TestClient(app)


def test_flag_on_writes_get_503_with_code_and_error_code(monkeypatch):
    client = _app(True, monkeypatch)
    res = client.post("/work")
    assert res.status_code == 503
    detail = res.json()["detail"]
    # `error_code` so services/errors.safe_detail lets it through; `code` for the frontend.
    assert detail["code"] == "maintenance" and detail["error_code"] == "maintenance"
    assert res.headers["retry-after"] == "300"


def test_flag_on_reads_and_login_code_stay_open(monkeypatch):
    client = _app(True, monkeypatch)
    assert client.get("/work").status_code == 200
    assert client.post("/auth/login-code/verify").status_code == 200


def test_flag_off_or_unreadable_lets_everything_through(monkeypatch):
    assert _app(False, monkeypatch).post("/work").status_code == 200
    assert _app(True, monkeypatch, lookup_error=True).post("/work").status_code == 200


def test_503_body_survives_the_central_5xx_sanitizer():
    from services.errors import safe_detail

    out = safe_detail(503, dict(maintenance_guard.MAINTENANCE_DETAIL))
    assert out["code"] == "maintenance"


def _include_lines():
    src = (Path(__file__).resolve().parent.parent / "main.py").read_text(encoding="utf-8")
    return re.findall(r"app\.include_router\((\w+)(?:, dependencies=(\w+))?\)", src)


def test_guarded_router_list_is_exactly_the_contract():
    lines = _include_lines()
    guarded = {name for name, deps in lines if deps == "_LEARNER_WRITE"}
    assert guarded == GUARDED
    included = {name for name, _ in lines}
    for name in OPEN:
        if name in included:
            assert name not in guarded, f"{name} must stay open in maintenance"
    # No staff router is guarded by accident.
    assert not any(n.startswith("admin_") or n.startswith("instructor") for n in guarded)


def test_default_flag_state_is_off_without_a_row(monkeypatch):
    runtime_flags.clear_cache()
    monkeypatch.setattr(runtime_flags, "_flag_query", lambda key: (lambda db: None))
    monkeypatch.setattr(runtime_flags, "_stored", lambda res: None)

    class _Q:
        def execute(self):
            return None

    monkeypatch.setattr(runtime_flags, "supabase_admin", object())
    monkeypatch.setattr(runtime_flags, "_flag_query", lambda key: (lambda db: _Q()))
    assert runtime_flags.is_enabled("maintenance_mode", default=False, on_error=False) is False
    runtime_flags.clear_cache()
