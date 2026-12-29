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


def test_track_article_view_concurrent_first_view_returns_ok_and_single_row(monkeypatch):
    """Mục 813 (kho 194): two concurrent first views on an unseen article both succeed with one row."""
    import asyncio
    from unittest.mock import AsyncMock

    rows: list[dict] = []
    lock = threading.Lock()
    barrier = threading.Barrier(2, timeout=5)

    class _Result:
        def __init__(self, data):
            self.data = data

    class _UniqueArticleViewsQuery:
        def __init__(self):
            self._op = "select"
            self._payload = None
            self._on_conflict = None
            self._ignore_duplicates = False
            self._filters: dict[str, object] = {}

        def select(self, *_a, **_k):
            self._op = "select"
            return self

        def eq(self, col, val):
            self._filters[col] = val
            return self

        def insert(self, payload):
            self._op = "insert"
            self._payload = dict(payload)
            return self

        def upsert(self, payload, *, on_conflict=None, ignore_duplicates=False):
            self._op = "upsert"
            self._payload = dict(payload)
            self._on_conflict = on_conflict
            self._ignore_duplicates = ignore_duplicates
            return self

        def execute(self):
            if self._op == "select":
                with lock:
                    found = [dict(r) for r in rows if all(r.get(k) == v for k, v in self._filters.items())]
                # Force both requests to observe "no existing row" before either writes.
                barrier.wait()
                return _Result(found)
            with lock:
                key = (self._payload["user_id"], self._payload["article_slug"])
                dup = any((r["user_id"], r["article_slug"]) == key for r in rows)
                if dup:
                    if self._op == "upsert" and self._on_conflict == "user_id,article_slug":
                        if self._ignore_duplicates:
                            return _Result([])
                        for r in rows:
                            if (r["user_id"], r["article_slug"]) == key:
                                r.update(self._payload)
                                return _Result([dict(r)])
                    raise RuntimeError("duplicate key value violates unique constraint article_views_user_id_article_slug_key")
                row = {"id": f"av-{len(rows) + 1}", **self._payload}
                rows.append(row)
                return _Result([dict(row)])

    class _UniqueArticleViewsDB:
        def table(self, name: str):
            assert name == "article_views"
            return _UniqueArticleViewsQuery()

    from contextlib import nullcontext
    monkeypatch.setattr(grammar, "get_supabase_user", AsyncMock(return_value=USER))
    monkeypatch.setattr(grammar, "supabase_admin", _UniqueArticleViewsDB())
    # Bypass the in-process lock (Mục 1144) so this test still exercises the DB
    # ignore_duplicates=True guard against two simultaneous first views across workers.
    monkeypatch.setattr(grammar, "learner_write_lock", lambda _k: nullcontext())

    async def _run():
        return await asyncio.gather(
            grammar.track_article_view(SLUG, grammar.ViewBody(viewed_from="wiki"), "Bearer x"),
            grammar.track_article_view(SLUG, grammar.ViewBody(viewed_from="wiki"), "Bearer x"),
        )

    r1, r2 = asyncio.run(_run())
    assert r1 == {"ok": True}
    assert r2 == {"ok": True}
    assert len(rows) == 1
