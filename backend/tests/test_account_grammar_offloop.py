"""Kích hoạt mã, hồ sơ, Ngữ pháp, góp ý và báo lỗi không đọc ghi DB trên vòng sự kiện."""

from __future__ import annotations

import threading
from types import SimpleNamespace

import pytest
from fastapi import HTTPException, Response

from offloop_harness import USER, FakeDB, recorder, run_route
from routers import auth, error_logs, feedback, grammar

SLUG = next(iter(grammar.grammar_service.articles_by_slug))


async def _status(call):
    try:
        return await call
    except HTTPException as exc:
        return exc.status_code


def test_profile_read_and_write(monkeypatch):
    db = FakeDB({"users": [{"id": USER["id"], "email": "u@example.test", "is_active": True}]})
    out, _ = run_route(monkeypatch, auth, db, lambda: auth.get_profile(Response(), "x"))
    assert out["id"] == USER["id"]

    async def allowed(*_a, **_k):
        return None
    monkeypatch.setattr(auth.activation_gate, "aopen_learner_status", allowed)
    monkeypatch.setattr(auth.session_gate, "ensure_current", allowed)
    _, calls = run_route(monkeypatch, auth, db, lambda: auth.update_profile(
        request=SimpleNamespace(headers={}), payload=auth.ProfileUpdate(display_name="An"), response=Response(), authorization="x"))
    assert ("update", "users") in calls


def test_activation_checks_run_off_the_loop_and_a_used_code_is_never_claimed(monkeypatch):
    db = FakeDB({"access_codes": [{"id": "c1", "code": "ABCD1234", "is_used": True, "used_by": "other"}]})
    seen = []
    monkeypatch.setattr(auth, "_rate_limit_activate", recorder(seen))
    out, calls = run_route(monkeypatch, auth, db, lambda: _status(
        auth.activate_account(auth.ActivateRequest(access_code="ABCD1234"), "x")))
    assert out == 400 and calls == [("select", "access_codes")]
    assert len(seen) == 1 and seen != [threading.get_ident()]


@pytest.mark.parametrize("call, table", [
    (lambda: grammar.track_article_view(SLUG, grammar.ViewBody(), "x"), ("select", "article_views")),
    (lambda: grammar.save_article(SLUG, "x"), ("select", "saved_articles")),
    (lambda: grammar.unsave_article(SLUG, "x"), ("select", "saved_articles")),
    (lambda: grammar.get_dashboard_data("x"), ("select", "saved_articles")),
    (lambda: _status(grammar.mark_recommendation_clicked("r1", "x")), ("update", "grammar_recommendations")),
    (lambda: grammar.list_exercises(), ("select", "quiz_banks")),
    (lambda: grammar.get_article_exercise("tenses", "x"), ("select", "quiz_banks")),
])
def test_grammar(monkeypatch, call, table):
    _, calls = run_route(monkeypatch, grammar, FakeDB(), call)
    assert table in calls


def test_feedback_keeps_ownership_before_the_insert(monkeypatch):
    body = feedback.FeedbackIn(type="rating", skill="reading", attempt_id="a1", rating_de=4)
    db = FakeDB()
    out, calls = run_route(monkeypatch, feedback, db, lambda: _status(feedback.submit_feedback(body, "Bearer x", None)))
    assert out in (403, 404) and not [c for c in calls if c[0] == "insert"]
    seen = []
    monkeypatch.setattr(feedback, "_fetch_owned_attempt", recorder(seen, {"test_id": None}))
    monkeypatch.setattr(feedback, "_resolve_test_id", recorder(seen, "T1"))
    out, calls = run_route(monkeypatch, feedback, FakeDB(), lambda: feedback.submit_feedback(body, "Bearer x", None))
    assert out["status"] == "new" and calls[-1] == ("insert", "user_feedback") and len(seen) == 2


def test_frontend_error_report(monkeypatch):
    body = error_logs.ErrorReportRequest(level="error", source="frontend", message="m")
    out, calls = run_route(monkeypatch, error_logs, FakeDB(), lambda: error_logs.report_frontend_error(body, "x"),
                           auth="_get_user_optional")
    assert out == {"received": True} and calls == [("insert", "error_logs")]
