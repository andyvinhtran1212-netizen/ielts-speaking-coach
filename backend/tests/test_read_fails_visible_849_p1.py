"""Behavioral tests for Mục 849 (D-1079) Nhánh 1 — read failures stay visible."""

from __future__ import annotations

import asyncio
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import exercises as exercises_router  # noqa: E402
from routers import flashcards as fc_router  # noqa: E402
from routers import kp as kp_router  # noqa: E402
from services import class_repeat_errors as cre  # noqa: E402
from services import grammar_weak_areas as gwa  # noqa: E402
from services import kp_evidence  # noqa: E402
from services import kp_roadmap  # noqa: E402
from services import student_today as today  # noqa: E402


NOW = datetime(2026, 12, 24, 12, 0, 0, tzinfo=timezone.utc)


class _FakeQuery:
    def __init__(self, name, rows=None, *, count=None, exc=None, log=None):
        self._name = name
        self._rows = list(rows or [])
        self._count = count
        self._exc = exc
        self._log = log

    def select(self, *args, **kwargs):
        return self

    def eq(self, *args, **kwargs):
        return self

    def neq(self, *args, **kwargs):
        return self

    def gt(self, *args, **kwargs):
        return self

    def gte(self, *args, **kwargs):
        return self

    def in_(self, *args, **kwargs):
        return self

    def order(self, *args, **kwargs):
        return self

    def range(self, *args, **kwargs):
        return self

    def limit(self, *args, **kwargs):
        return self

    def execute(self):
        if self._log is not None:
            self._log.append(self._name)
        if self._exc is not None:
            raise self._exc
        c = self._count if self._count is not None else len(self._rows)
        return SimpleNamespace(data=list(self._rows), count=c)


class _FakeDB:
    def __init__(self, tables=None, *, errors=None):
        self._tables = dict(tables or {})
        self._errors = dict(errors or {})
        self.log = []

    def table(self, name):
        rows = self._tables.get(name, [])
        return _FakeQuery(name, rows, exc=self._errors.get(name), log=self.log)


# ── Flashcards ────────────────────────────────────────────────────────────────

def test_due_count_returns_503_on_db_error_and_0_when_truly_empty():
    with (
        patch.object(fc_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
        patch.object(fc_router, "_require_flashcards_enabled"),
        patch.object(fc_router, "_user_sb", return_value=_FakeDB()),
        patch.object(fc_router, "_service_count_due_vocab", side_effect=RuntimeError("db down")),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(fc_router.get_due_count(authorization="Bearer t"))
    assert exc.value.status_code == 503

    with (
        patch.object(fc_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
        patch.object(fc_router, "_require_flashcards_enabled"),
        patch.object(fc_router, "_user_sb", return_value=_FakeDB()),
        patch.object(fc_router, "_service_count_due_vocab", return_value=0),
    ):
        out = asyncio.run(fc_router.get_due_count(authorization="Bearer t"))
    assert out == {"count": 0}


def test_flashcards_stats_f2_marks_only_failed_count_as_null():
    db = _FakeDB(
        {
            "user_vocabulary": [{"id": "v1"}, {"id": "v2"}],
            "flashcard_reviews": [{"id": "r1"}],
            "flashcard_stacks": [],
        }
    )
    with (
        patch.object(fc_router, "_require_flashcards_enabled"),
        patch.object(fc_router, "_user_sb", return_value=db),
        patch.object(fc_router, "_service_count_due_vocab", side_effect=RuntimeError("due failed")),
    ):
        out = fc_router._get_stats_sync("u-1", "tok")
    assert out["total_vocab"] == 2
    assert out["total_reviewed"] == 1
    assert out["manual_stacks"] == 0
    assert out["due_now"] is None
    assert out["failures"] == ["due_now"]

    # Truly empty -> all 0, zero failures
    with (
        patch.object(fc_router, "_require_flashcards_enabled"),
        patch.object(fc_router, "_user_sb", return_value=_FakeDB()),
        patch.object(fc_router, "_service_count_due_vocab", return_value=0),
    ):
        empty_out = fc_router._get_stats_sync("u-1", "tok")
    assert empty_out == {
        "total_vocab": 0,
        "total_reviewed": 0,
        "due_now": 0,
        "manual_stacks": 0,
        "failures": [],
    }


def test_list_stacks_and_get_stack_report_count_failed_per_stack():
    db = _FakeDB(
        {
            "flashcard_stacks": [{"id": "st-1", "name": "Work", "type": "manual", "created_at": "2026-12-01"}],
        },
        errors={
            "user_vocabulary": RuntimeError("vocab down"),
            "flashcard_reviews": RuntimeError("reviews down"),
            "flashcard_cards": RuntimeError("cards down"),
        },
    )
    with (
        patch.object(fc_router, "_require_flashcards_enabled"),
        patch.object(fc_router, "_user_sb", return_value=db),
        patch.object(fc_router, "_service_count_due_vocab", side_effect=RuntimeError("due down")),
    ):
        listed = fc_router._list_stacks_sync("u-1", "tok")
    by_id = {s["id"]: s for s in listed["stacks"]}
    for sid in ("auto:due", "auto:all_vocab", "auto:recent", "auto:needs_review", "st-1"):
        assert by_id[sid]["card_count"] is None
        assert by_id[sid]["count_failed"] is True

    with (
        patch.object(fc_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
        patch.object(fc_router, "_require_flashcards_enabled"),
        patch.object(fc_router, "_user_sb", return_value=db),
    ):
        detail = asyncio.run(fc_router.get_stack("st-1", authorization="Bearer t"))
    assert detail["card_count"] is None
    assert detail["count_failed"] is True


# ── Exercises (personalized DB error -> 503, never fall through to admin pool) ─

def test_exercise_submit_returns_503_on_personalized_lookup_error():
    db = _FakeDB(errors={"user_d1_questions": RuntimeError("db down")})
    body = exercises_router.D1AttemptRequest(user_answer="hello")
    with (
        patch.object(exercises_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
        patch.object(exercises_router, "_require_d1_enabled"),
        patch.object(exercises_router, "_user_sb", return_value=db),
        patch.object(exercises_router.rate_limit, "enforce_exercise_rate_limit"),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(
                exercises_router.submit_d1_attempt("ex-1", body, authorization="Bearer t")
            )
    assert exc.value.status_code == 503
    assert "vocabulary_exercises" not in db.log


# ── KP mastery & roadmap ──────────────────────────────────────────────────────

def test_kp_mastery_raises_typed_error_and_route_503_and_roadmap_unavailable():
    err_db = _FakeDB(errors={"user_kp_mastery": RuntimeError("db down")})
    with patch.object(kp_evidence, "supabase_admin", err_db):
        with pytest.raises(kp_evidence.KPEvidenceReadError):
            kp_evidence.get_user_mastery("u-1")

    with (
        patch.object(kp_router, "get_supabase_user", AsyncMock(return_value={"id": "u-1"})),
        patch.object(kp_evidence, "supabase_admin", err_db),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(kp_router.get_my_kp_mastery(status=None, kp_type=None, authorization="Bearer t"))
    assert exc.value.status_code == 503

    with patch.object(kp_evidence, "supabase_admin", err_db):
        rm = kp_roadmap.build_roadmap("u-1")
    assert rm == {"mode": "static", "nodes": [], "unavailable": True}

    # Truly empty -> [] and no unavailable flag
    with patch.object(kp_evidence, "supabase_admin", _FakeDB()):
        assert kp_evidence.get_user_mastery("u-1") == []


# ── F-3: Grammar practice events unavailable flags ────────────────────────────

def test_grammar_practice_events_f3_sets_unavailable_in_class_weak_areas_and_today():
    article = {"title": "Articles", "category": "foundations"}
    rec_rows = [
        {"id": "rec-1", "recommended_slug": "articles", "session_id": "s-1", "created_at": NOW.isoformat()},
        {"id": "rec-2", "recommended_slug": "articles", "session_id": "s-2", "created_at": NOW.isoformat()},
    ]
    err_db = _FakeDB(errors={"kp_evidence": RuntimeError("db down")})

    # Direct helper raises typed error
    with pytest.raises(kp_evidence.KPEvidenceReadError):
        kp_evidence.get_recent_grammar_practice_events_for_users(["u-1"], NOW.isoformat(), db=err_db)

    # Weak areas catches and flags
    areas, _rows, unavailable = gwa.load_weak_areas_for_user_with_status(
        err_db,
        "u-1",
        now=NOW,
        fetch_rows=lambda _since: rec_rows,
        get_article=lambda slug: article if slug == "articles" else None,
        practice_db=err_db,
    )
    assert unavailable is True
    assert len(areas) == 1

    # Class repeat errors catches and flags
    class_db = _FakeDB(
        {
            "students": [{"id": "stu-1", "user_id": "u-1", "full_name": "Lan"}],
            "enrollments": [{"student_id": "stu-1", "cohort_id": "c-1", "status": "active"}],
            "grammar_recommendations": [dict(r, user_id="u-1") for r in rec_rows],
            "sessions": [],
        },
        errors={"kp_evidence": RuntimeError("db down")},
    )
    with patch("services.grammar_content.grammar_service.get_article_by_slug", return_value=article):
        class_out = cre.build_class_repeat_errors(class_db, "c-1", now=NOW)
    assert class_out["practice_events_unavailable"] is True

    # Today _repeat_error_for does NOT crash and carries flag
    today._today_thread.db = class_db
    today._today_thread.now = NOW
    try:
        with patch("services.grammar_content.grammar_service.get_article_by_slug", return_value=article):
            rep = today._repeat_error_for("u-1")
    finally:
        today._today_thread.db = None
        today._today_thread.now = None
    assert rep is not None
    assert rep["practice_events_unavailable"] is True
    # The response model must not drop the flag on the way out.
    from models.student_today import TodayRepeatError
    assert TodayRepeatError(**rep).model_dump()["practice_events_unavailable"] is True

    # Truly empty kp_evidence -> unavailable is False
    ok_db = _FakeDB({"kp_evidence": []})
    _a, _r, unavail_ok = gwa.load_weak_areas_for_user_with_status(
        ok_db,
        "u-1",
        now=NOW,
        fetch_rows=lambda _since: rec_rows,
        get_article=lambda slug: article if slug == "articles" else None,
        practice_db=ok_db,
    )
    assert unavail_ok is False
