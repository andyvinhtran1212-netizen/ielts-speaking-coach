"""Behavioral tests for mục 859 Nhánh 2 (Gói J · READ-FAILS-MAP-2, A/B/C/D).

Each site covers BOTH:
  - a DB-failure case proving failure surfaces as null/flag (never fake 0 or locked copy), and
  - a genuinely-empty case proving real empty DB still returns 0 / closed / clean flags.
"""
from __future__ import annotations

import asyncio
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import Response

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import auth as auth_router  # noqa: E402
from routers import sessions as sessions_router  # noqa: E402
from routers import student_home  # noqa: E402
from routers import writing_student  # noqa: E402
from services import access_code_permissions as acp  # noqa: E402
from services import retention  # noqa: E402
from services import retention_policy as rp  # noqa: E402
from services import student_home_aggregator as agg  # noqa: E402


class _FakeQuery:
    def __init__(self, db: "_FakeDb", table: str):
        self._db = db
        self._table = table
        self._count = None
        self._filters: list[tuple] = []

    def select(self, *_a, count=None, **_k):
        self._count = count
        return self

    def update(self, *_a, **_k):
        return self

    def upsert(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, *_a, **_k):
        return self

    def is_(self, *_a, **_k):
        return self

    def in_(self, *_a, **_k):
        return self

    def or_(self, expr):
        self._filters.append(("or_", None, expr))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def range(self, *_a, **_k):
        return self

    def execute(self):
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"Injected failure on {self._table}")
        if self._db.fail_fn and self._db.fail_fn(self._table, self._filters):
            raise RuntimeError(f"Injected conditional failure on {self._table}")
        rows = list(self._db.tables.get(self._table, []))
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
        return SimpleNamespace(data=rows, count=len(rows) if self._count == "exact" else None)


class _FakeDb:
    def __init__(self, tables: dict, *, fail_tables=None, fail_fn=None):
        self.tables = tables
        self.fail_tables = set(fail_tables or ())
        self.fail_fn = fail_fn

    def table(self, name: str):
        return _FakeQuery(self, name)


# ── A: retention_policy.content_window -> UNKNOWN_WINDOW ─────────────────────

def test_a_content_window_failure_hides_warning_chip_keeps_60d_hide(monkeypatch):
    now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(rp, "enabled", lambda: True)

    def _boom(_uid):
        raise RuntimeError("entitlements down")

    monkeypatch.setattr(rp.ent, "list_access", _boom)
    win = rp.content_window("u1", now=now)
    assert win.mode == "unknown"

    recent_session = {"started_at": (now - timedelta(days=58)).isoformat(), "last_accessed_at": None}
    exp = retention.compute_expiry(recent_session, now=now, policy=retention.RetentionPolicy(window=win))
    assert exp["days_until_content_purge"] is None
    assert exp["is_hidden"] is False

    old_session = {"started_at": (now - timedelta(days=65)).isoformat(), "last_accessed_at": None}
    exp_old = retention.compute_expiry(old_session, now=now, policy=retention.RetentionPolicy(window=win))
    assert exp_old["days_until_content_purge"] is None
    assert exp_old["is_hidden"] is True

    # _apply_history_visibility_filter keeps the 60d cutoff under UNKNOWN_WINDOW.
    q = _FakeQuery(_FakeDb({}), "sessions")
    sessions_router._apply_history_visibility_filter(q, win, now=now)
    assert any(kind == "or_" and "started_at.gte." in str(val) for kind, _, val in q._filters)

    # Healthy default window still computes concrete days_until_content_purge.
    monkeypatch.setattr(rp, "enabled", lambda: False)
    default_win = rp.content_window("u1", now=now)
    assert default_win.mode == "default"
    exp_def = retention.compute_expiry(recent_session, now=now, policy=retention.RetentionPolicy(window=default_win))
    assert exp_def["days_until_content_purge"] == 2


# ── B: access_code_permissions gates stay closed, summary/me expose flag ─────

def test_b_permission_helpers_stay_fail_closed_while_endpoints_flag_unavailable(monkeypatch):
    monkeypatch.setattr(acp.settings, "USE_ASYNC_DB", False)
    monkeypatch.setattr(auth_router.settings, "USE_ASYNC_DB", False)
    monkeypatch.setattr(acp, "_perm_memo", acp._perm_memo)

    # Genuine empty DB -> [] / False, permissions_unavailable=False.
    empty_db = _FakeDb({"user_code_assignments": [], "access_codes": [], "writing_assignments": [], "students": []})
    monkeypatch.setattr(acp, "supabase_admin", empty_db)
    from services import activation_gate
    monkeypatch.setattr(activation_gate, "account_is_active", lambda _uid: True)
    summary_empty = acp.get_account_permissions_summary("u1", "An")
    assert summary_empty["writing"] is False
    assert summary_empty["permissions_unavailable"] is False

    # DB failure on access codes -> gate helpers STILL return [] / False, summary exposes flag!
    fail_codes_db = _FakeDb(
        {"user_code_assignments": [], "access_codes": [], "writing_assignments": [], "students": []},
        fail_tables={"user_code_assignments", "access_codes"},
    )
    monkeypatch.setattr(acp, "supabase_admin", fail_codes_db)
    assert acp._active_code_rows("u1") == []
    assert asyncio.run(acp._aactive_code_rows("u1")) == []
    assert acp.get_user_access_code_permissions("u1") == []

    summary_fail = acp.get_account_permissions_summary("u1", "An")
    assert summary_fail["writing"] is False
    assert summary_fail["permissions_unavailable"] is True

    # DB failure on writing_assignments bridge only -> student_has_writing_assignment stays False,
    # while summary flags permissions_unavailable=True.
    fail_bridge_db = _FakeDb(
        {
            "user_code_assignments": [],
            "access_codes": [],
            "writing_assignments": [],
            "students": [{"id": "st1", "user_id": "u1"}],
        },
        fail_tables={"writing_assignments"},
    )
    monkeypatch.setattr(acp, "supabase_admin", fail_bridge_db)
    assert acp.student_has_writing_assignment("st1") is False
    assert asyncio.run(acp.astudent_has_writing_assignment("st1")) is False
    summary_bridge_fail = acp.get_account_permissions_summary("u1", "An")
    assert summary_bridge_fail["writing"] is False
    assert summary_bridge_fail["permissions_unavailable"] is True

    # The students lookup before the bridge can fail too: still closed, still flagged.
    monkeypatch.setattr(acp, "supabase_admin", _FakeDb(
        {"user_code_assignments": [], "access_codes": [], "writing_assignments": []}, fail_tables={"students"}))
    assert acp.student_id_for_user("u1") is None
    summary_student_fail = acp.get_account_permissions_summary("u1", "An")
    assert summary_student_fail["writing"] is False
    assert summary_student_fail["permissions_unavailable"] is True
    monkeypatch.setattr(acp, "supabase_admin", fail_bridge_db)

    # /api/student/permissions exposes the flag cleanly.
    async def _fake_user(_auth=None):
        return {"id": "u1", "user_metadata": {"full_name": "An"}}

    monkeypatch.setattr(student_home, "get_supabase_user", _fake_user)
    api_perms = asyncio.run(student_home.my_permissions(authorization="Bearer t"))
    assert api_perms["writing"] is False
    assert api_perms["permissions_unavailable"] is True

    # /auth/me exposes permissions_unavailable=True when code lookup fails.
    me_db = _FakeDb(
        {"users": [{"id": "u1", "email": "u1@example.com", "role": "user", "is_active": True, "feature_flags": {}}]},
        fail_tables={"user_code_assignments", "access_codes"},
    )
    monkeypatch.setattr(auth_router, "supabase_admin", me_db)
    monkeypatch.setattr(auth_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(acp, "supabase_admin", fail_codes_db)

    async def _fake_me_db(builder):
        return builder(me_db).execute()

    monkeypatch.setattr(auth_router, "_me_db", _fake_me_db)
    monkeypatch.setattr(auth_router, "_me_sync_flags", lambda *_a: (False, False))
    monkeypatch.setattr(auth_router, "_me_sync_learner_v2", lambda *_a: False)
    me_resp = asyncio.run(auth_router.get_me(Response(), authorization="Bearer t"))
    assert me_resp["permissions"] == []
    assert me_resp["permissions_unavailable"] is True


# ── C: student_home_aggregator vocabulary null + unavailable ─────────────────

def test_c_home_vocabulary_returns_null_and_unavailable_on_failures(monkeypatch):
    db_empty = _FakeDb({"user_vocabulary": []})
    monkeypatch.setattr(agg, "_vocab_quiz_progress", lambda *_a: {"mastered": set(), "missed": set(), "sessions": 0})
    monkeypatch.setattr(agg, "count_due_vocab", lambda *_a: 0)
    ok = agg._build_vocabulary(db_empty, "u1")
    assert ok["flashcards_due"] == 0
    assert ok["quiz_sessions"] == 0
    assert ok["unavailable"] == []

    def _boom_quiz(*_a):
        raise RuntimeError("quiz down")

    def _boom_due(*_a):
        raise RuntimeError("due down")

    monkeypatch.setattr(agg, "_vocab_quiz_progress", _boom_quiz)
    monkeypatch.setattr(agg, "count_due_vocab", _boom_due)
    failed = agg._build_vocabulary(db_empty, "u1")
    assert failed["flashcards_due"] is None
    assert failed["quiz_sessions"] is None
    assert failed["quiz_words_mastered"] is None
    assert failed["quiz_words_missed"] is None
    assert set(failed["unavailable"]) == {"quiz_sessions", "flashcards_due"}


# ── D: /auth/profile, /api/writing/my-assignments, /api/writing/my-essays/{id} ─

def test_d_auth_profile_stats_unavailable_vs_real_zero(monkeypatch):
    async def _fake_user(_auth=None):
        return {"id": "u1", "email": "u1@example.com"}

    monkeypatch.setattr(auth_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(
        auth_router,
        "supabase_admin",
        _FakeDb({"users": [{"id": "u1", "email": "u1@example.com", "role": "user", "is_active": True}]}),
    )

    monkeypatch.setattr(auth_router, "fetch_all", lambda *_a, **_k: [])
    res_empty = asyncio.run(auth_router.get_profile(Response(), authorization="Bearer t"))
    assert res_empty["stats"]["total_sessions"] == 0
    assert res_empty["stats"]["stats_unavailable"] is False

    def _boom_fetch(*_a, **_k):
        raise RuntimeError("sessions down")

    monkeypatch.setattr(auth_router, "fetch_all", _boom_fetch)
    monkeypatch.setattr("services.speaking_session_links.learner_speaking_summary", _boom_fetch)
    res_fail = asyncio.run(auth_router.get_profile(Response(), authorization="Bearer t"))
    assert res_fail["stats"]["total_sessions"] is None
    assert res_fail["stats"]["avg_band"] is None
    assert res_fail["stats"]["stats_unavailable"] is True


def test_d_my_assignments_drafts_lookup_failed_vs_real_empty(monkeypatch):
    monkeypatch.setattr(writing_student, "attach_signed_image_urls", lambda *_a: None)
    monkeypatch.setattr(writing_student, "_class_rows_by_id", lambda *_a: {})
    monkeypatch.setattr(writing_student, "_effective_writing_renderer", lambda a: a)

    base_tables = {
        "writing_assignments": [{"id": "a1", "student_id": "st1", "cohort_id": None, "status": "assigned"}],
        "writing_drafts": [],
    }
    student = {"id": "st1", "user_id": "u1", "full_name": "An"}

    monkeypatch.setattr(writing_student, "supabase_admin", _FakeDb(base_tables))
    ok = asyncio.run(writing_student.list_my_assignments(student=student))
    assert ok["drafts_unavailable"] is False
    assert ok["assignments"][0]["has_draft"] is False
    assert ok["assignments"][0]["draft_word_count"] == 0

    monkeypatch.setattr(writing_student, "supabase_admin", _FakeDb(base_tables, fail_tables={"writing_drafts"}))
    failed = asyncio.run(writing_student.list_my_assignments(student=student))
    assert failed["drafts_unavailable"] is True
    assert failed["assignments"][0]["has_draft"] is None
    assert failed["assignments"][0]["draft_word_count"] is None
    assert failed["assignments"][0]["draft_updated_at"] is None
    assert failed["assignments"][0]["drafts_unavailable"] is True


def test_d_my_essay_feedback_and_note_unavailable_vs_real_empty(monkeypatch):
    monkeypatch.setattr(writing_student, "attach_signed_image_urls", lambda *_a: None)
    monkeypatch.setattr(writing_student, "_essay_review_meta", lambda *_a: ("standard", "code"))
    monkeypatch.setattr(writing_student.writing_self_practice, "resolve_essay_retry_metadata_sync", lambda *_a, **_k: {})

    student = {"id": "st1", "user_id": "u1", "email": "u1@example.com"}
    essay_row = {"id": "e1", "student_id": "st1", "status": "delivered"}

    monkeypatch.setattr(
        writing_student,
        "supabase_admin",
        _FakeDb({"writing_essays": [essay_row], "writing_feedback_current": []}),
    )
    ok = asyncio.run(writing_student.get_my_essay("e1", student=student))
    assert ok["feedback"] is None
    assert ok["feedback_unavailable"] is False
    assert ok["instructor_note"] is None
    assert ok["instructor_note_unavailable"] is False

    # Fail both feedback and second note lookup (select instructor_note).
    fail_db = _FakeDb(
        {"writing_essays": [essay_row], "writing_feedback_current": []},
        fail_tables={"writing_feedback_current"},
        fail_fn=lambda table, filters: table == "writing_essays" and any(k == "eq" and c == "id" for k, c, _ in filters) and False,
    )
    # Fail on second writing_essays query cleanly using call counter.
    calls = {"writing_essays": 0}

    def _fail_note(table, _filters):
        if table == "writing_essays":
            calls["writing_essays"] += 1
            return calls["writing_essays"] >= 2
        return False

    fail_db.fail_fn = _fail_note
    monkeypatch.setattr(writing_student, "supabase_admin", fail_db)
    failed = asyncio.run(writing_student.get_my_essay("e1", student=student))
    assert failed["feedback"] is None
    assert failed["feedback_unavailable"] is True
    assert failed["instructor_note"] is None
    assert failed["instructor_note_unavailable"] is True
