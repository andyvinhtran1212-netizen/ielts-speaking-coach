"""K-G4-7 regression tests: canonical Vietnam study day (Asia/Ho_Chi_Minh)
for cross-skill streak + daily quota resets.

Covers all acceptance requirements:
1. Study at 06:30 ICT (23:30 UTC prev day) and 08:00 ICT (01:00 UTC same VN day):
   counts as ONE Vietnam calendar day (streak +1, not 2).
2. Yesterday grace: at 08:00 ICT before today's activity, yesterday's VN activity
   keeps streak alive; a 2-day gap drops streak to 0.
3. Cross-skill coverage (Speaking, Reading, Listening drill/test, Grammar, Vocab
   wallet/D1-D3/flashcard/vocab-units, Quick-Check quiz, Course lessons,
   Writing self-practice, Class assignments; excluding admin-submitted
   writing_essays).
4. Parity across student and staff/teacher surfaces:
   - student_home_aggregator.get_home_summary (`streak.current_days`)
   - dashboard_aggregator.get_dashboard_payload (`summary.current_streak`)
   - routers.sessions.get_session_stats (`summary.current_streak`)
   - admin_learner_profile.continuity (`streak_days`)
5. Daily quota boundary resets at 00:00 Asia/Ho_Chi_Minh (17:00 UTC) across:
   - services/rate_limit (D1/D3, flashcard, grading)
   - routers/tts (_count_tts_today, 429 reset_at)
   - routers/listening (_count_gist_gradings_today, 429 reset_at)
   - routers/sessions.create_session (p_day_start passed to atomic RPC)
   - services/sentence_lab_grader.enforce_daily_call_cap
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import uuid4

import pytest
from fastapi import HTTPException

from routers import dashboard as dashboard_router, listening, sessions as sessions_router, tts as tts_router
from routers.admin import users_stats
from services import (
    admin_learner_directory as directory,
    admin_learner_profile as profile,
    dashboard_aggregator,
    learner_attention,
    learner_care_notes,
    ops_thresholds,
    rate_limit,
    sentence_lab_grader,
    staff_scope,
    student_home_aggregator,
    study_day,
    study_day_restricted,
    test_data_visibility,
)
from test_admin_learners import DEFAULTS, U_ADMIN, _DB


class _FrozenDateTime(datetime):
    _fixed: datetime = datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)

    @classmethod
    def now(cls, tz=None):
        if tz is not None:
            return cls._fixed.astimezone(tz)
        return cls._fixed.replace(tzinfo=None)


def _freeze_clock(monkeypatch, instant_utc: datetime) -> None:
    class _Clock(_FrozenDateTime):
        _fixed = instant_utc

    for mod in (study_day, student_home_aggregator, dashboard_aggregator, sessions_router, users_stats):
        if hasattr(mod, "datetime"):
            monkeypatch.setattr(mod, "datetime", _Clock)


class _UnifiedFakeDB:
    """In-memory PostgREST fake supporting eq/neq/gte/lt/gt/lte/in_/is_/or_/order/range/limit."""

    def __init__(self):
        self.rows: dict[str, list[dict]] = {}
        self.writes: list[tuple[str, str]] = []
        self.last_gte: list[tuple[str, str, object]] = []

    def table(self, name: str):
        return _UnifiedQuery(self, name)


class _UnifiedQuery:
    def __init__(self, db: _UnifiedFakeDB, name: str):
        self.db = db
        self.name = name
        self._filters: list = []
        self._neg = False
        self._order = None
        self._range = None
        self._limit = None
        self._count = None

    def _add(self, fn):
        neg, self._neg = self._neg, False
        self._filters.append((lambda r: not fn(r)) if neg else fn)
        return self

    @property
    def not_(self):
        self._neg = True
        return self

    def select(self, *_a, count=None, **_k):
        self._count = count
        return self

    def eq(self, col, val):
        return self._add(lambda r: r.get(col) == val if isinstance(val, bool) else str(r.get(col)) == str(val))

    def neq(self, col, val):
        return self._add(lambda r: str(r.get(col)) != str(val))

    def in_(self, col, vals):
        allowed = {str(v) for v in (vals or [])}
        return self._add(lambda r: str(r.get(col)) in allowed)

    def is_(self, col, _val):
        return self._add(lambda r: r.get(col) is None)

    def or_(self, *_a, **_k):
        return self

    def gte(self, col, val):
        self.db.last_gte.append((self.name, col, val))
        return self._add(lambda r: r.get(col) is not None and str(r.get(col)) >= str(val)
                         if "T" not in str(val)
                         else r.get(col) is not None and study_day.parse_utc(r.get(col)) >= study_day.parse_utc(val))

    def lt(self, col, val):
        return self._add(lambda r: r.get(col) is not None and study_day.parse_utc(r.get(col)) < study_day.parse_utc(val))

    def gt(self, col, val):
        return self._add(lambda r: r.get(col) is not None and (r.get(col) or 0) > val)

    def lte(self, col, val):
        return self._add(lambda r: r.get(col) is not None and str(r.get(col)) <= str(val))

    def order(self, col, desc=False):
        self._order = (col, desc)
        return self

    def range(self, lo, hi):
        self._range = (lo, hi)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        matched = [dict(r) for r in self.db.rows.get(self.name, []) if all(fn(r) for fn in self._filters)]
        full = len(matched)
        if self._order:
            col, desc = self._order
            matched.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._range is not None:
            lo, hi = self._range
            matched = matched[lo:hi + 1]
        if self._limit is not None:
            matched = matched[:self._limit]
        return SimpleNamespace(data=matched, count=full if self._count == "exact" else None)


def test_0630_and_0800_ict_same_vn_day_and_yesterday_grace(monkeypatch):
    # 2026-06-27 08:00 ICT == 2026-06-27 01:00 UTC
    now = datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, now)
    uid = str(uuid4())
    db = _UnifiedFakeDB()
    # Both 06:30 ICT (23:30 UTC prev day) and 08:00 ICT (01:00 UTC) fall on 2026-06-27 VN.
    db.rows["sessions"] = [
        {"id": "s1", "user_id": uid, "started_at": "2026-06-26T23:30:00+00:00", "status": "completed"},
        {"id": "s2", "user_id": uid, "started_at": "2026-06-27T01:00:00+00:00", "status": "completed"},
    ]
    res = study_day.streak_for_user(db, uid)
    assert res == {"current_days": 1, "longest_days": 1}

    # Add yesterday (2026-06-26 20:00 ICT == 13:00 UTC): streak = 2
    db.rows["article_views"] = [{"id": "a1", "user_id": uid, "last_viewed_at": "2026-06-26T13:00:00+00:00"}]
    assert study_day.streak_for_user(db, uid) == {"current_days": 2, "longest_days": 2}

    # Yesterday grace at 08:00 ICT when today has NO activity yet:
    db.rows["sessions"] = []
    assert study_day.streak_for_user(db, uid) == {"current_days": 1, "longest_days": 1}

    # Two days ago only (gap yesterday & today): streak = 0, longest = 1
    db.rows["article_views"] = [{"id": "a1", "user_id": uid, "last_viewed_at": "2026-06-25T13:00:00+00:00"}]
    assert study_day.streak_for_user(db, uid) == {"current_days": 0, "longest_days": 1}


def test_cross_skill_sources_and_teacher_student_parity(monkeypatch):
    # 2026-06-27 08:00 ICT == 2026-06-27 01:00 UTC
    now = datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, now)
    uid = str(uuid4())
    sid = str(uuid4())

    db = _DB()
    db.rows["users"] = [
        {"id": uid, "email": "lan@example.test", "display_name": "Lan", "role": "user",
         "is_active": True, "last_seen_at": now.isoformat(), "created_at": "2026-01-01T00:00:00+00:00",
         "target_band": None, "exam_date": None},
    ]
    db.rows["students"] = [
        {"id": sid, "user_id": uid, "student_code": "S1", "full_name": "Lan",
         "target_band": None, "target_date": None, "archived_at": None, "created_at": "2026-01-01T00:00:00+00:00"},
    ]
    # 5 consecutive Vietnam days ending YESTERDAY (2026-06-26 .. 2026-06-22),
    # exercising yesterday grace + cross-skill sources (no activity yet at 08:00 ICT today):
    db.rows["writing_self_practice_sessions"] = [
        {"id": "wsp1", "user_id": uid, "submitted_at": "2026-06-26T16:30:00+00:00"},  # 23:30 ICT June 26
    ]
    db.rows["flashcard_review_log"] = [
        {"id": "fc1", "user_id": uid, "reviewed_at": "2026-06-24T23:30:00+00:00"},   # 06:30 ICT June 25
    ]
    db.rows["quiz_sessions"] = [
        {"id": "q1", "user_id": uid, "started_at": "2026-06-24T01:00:00+00:00", "duration_sec": 120},  # 08:00 ICT June 24
    ]
    db.rows["vocabulary_exercise_attempts"] = [
        {"id": "ve1", "user_id": uid, "attempted_at": "2026-06-23T01:00:00+00:00"},  # 08:00 ICT June 23
    ]
    db.rows["course_lesson_progress"] = [
        {"user_id": uid, "lesson_id": "clp1", "opened_at": "2026-06-22T01:00:00+00:00"},  # 08:00 ICT June 22 (no id column)
    ]
    orig_table = db.table

    def _schema_checked_table(name: str):
        q = orig_table(name)
        if name == "course_lesson_progress":
            orig_select = q.select
            orig_order = q.order

            def _checked_select(*cols, **kw):
                joined = ",".join(str(c) for c in cols)
                if "id" in [part.strip() for part in joined.split(",")] or joined.strip() == "id":
                    raise RuntimeError("42703: column course_lesson_progress.id does not exist")
                return orig_select(*cols, **kw)

            def _checked_order(col, desc=False):
                if col == "id":
                    raise RuntimeError("42703: column course_lesson_progress.id does not exist")
                return orig_order(col, desc=desc)

            q.select = _checked_select
            q.order = _checked_order
        return q

    db.table = _schema_checked_table
    # Admin-submitted writing essay on an unstudied day (2026-06-21) must NOT extend streak:
    db.rows["writing_essays"] = [
        {"id": "we1", "student_id": sid, "created_at": "2026-06-21T01:00:00+00:00", "status": "delivered"},
    ]

    # 1) Home aggregator (student)
    home = student_home_aggregator.get_home_summary(db, uid, name="Lan", email="lan@example.test")
    # 2) Speaking dashboard aggregator (student)
    dash = dashboard_aggregator.get_dashboard_payload(db, uid)
    # 3) /sessions/stats (student)
    monkeypatch.setattr(sessions_router, "supabase_admin", db)

    async def _auth(_authz):
        return {"id": uid}

    monkeypatch.setattr(sessions_router, "get_supabase_user", _auth)
    sess_stats = asyncio.run(sessions_router.get_session_stats(limit=10, authorization="Bearer x"))

    # 4) Admin/Teacher learner overview (continuity.streak_days)
    for mod in (directory, learner_attention, staff_scope, profile, learner_care_notes):
        monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    person = directory.Person(user=db.rows["users"][0], student=db.rows["students"][0])
    continuity = profile.continuity(person, now=now)

    assert home["streak"]["current_days"] == 5
    assert dash["summary"]["current_streak"] == 5
    assert sess_stats["summary"]["current_streak"] == 5
    assert continuity["streak_days"] == 5


def test_optional_missing_table_does_not_fail_continuity_or_streak():
    now = datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)
    uid = str(uuid4())
    db = _DB()
    db.rows["sessions"] = [{"id": "s1", "user_id": uid, "started_at": "2026-06-27T01:00:00+00:00", "status": "completed"}]

    orig_table = db.table

    def _table_with_missing_optional(name):
        q = orig_table(name)
        if name in {"vocab_unit_attempts", "course_lesson_progress", "writing_self_practice_sessions"}:
            def _boom():
                raise RuntimeError("PGRST205: Could not find the table in the schema cache")
            q.execute = _boom
        return q

    db.table = _table_with_missing_optional
    person = directory.Person(
        user={"id": uid, "email": "a@b.c", "display_name": "A", "role": "user",
              "is_active": True, "last_seen_at": now.isoformat(), "created_at": now.isoformat()},
        student=None,
    )
    orig_sa = profile.supabase_admin
    profile.supabase_admin = db
    try:
        c = profile.continuity(person, now=now)
    finally:
        profile.supabase_admin = orig_sa
    assert c["streak_days"] == 1
    assert study_day.current_streak_for_user(db, uid, now=now) == 1


def test_daily_quotas_reset_at_0000_vn_midnight(monkeypatch):
    # At 2026-06-27 06:30 ICT == 2026-06-26 23:30 UTC:
    # Today in Vietnam started at 2026-06-26 17:00:00+00:00 (00:00 ICT June 27).
    # Next Vietnam midnight is 2026-06-28 00:00:00+07:00.
    fixed_0630_ict = datetime(2026, 6, 26, 23, 30, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, fixed_0630_ict)

    assert study_day.vn_day_start_utc().isoformat() == "2026-06-26T17:00:00+00:00"
    assert study_day.vn_next_midnight().isoformat() == "2026-06-28T00:00:00+07:00"

    db = _UnifiedFakeDB()
    uid = "u-vn"
    # Attempt at 23:50 ICT June 26 (16:50 UTC June 26) -> yesterday in VN (excluded)
    # Attempt at 00:10 ICT June 27 (17:10 UTC June 26) -> today in VN (counted)
    db.rows["vocabulary_exercise_attempts"] = [
        {"id": "1", "user_id": uid, "exercise_type": "D3", "attempted_at": "2026-06-26T16:50:00+00:00"},
        {"id": "2", "user_id": uid, "exercise_type": "D3", "attempted_at": "2026-06-26T17:10:00+00:00"},
    ]
    db.rows["flashcard_review_log"] = [
        {"id": "f1", "user_id": uid, "reviewed_at": "2026-06-26T16:50:00+00:00"},
        {"id": "f2", "user_id": uid, "reviewed_at": "2026-06-26T17:10:00+00:00"},
    ]
    db.rows["grading_attempts"] = [
        {"id": "g1", "user_id": uid, "attempted_at": "2026-06-26T16:50:00+00:00"},
        {"id": "g2", "user_id": uid, "attempted_at": "2026-06-26T17:10:00+00:00"},
    ]
    db.rows["ai_usage_logs"] = [
        {"id": "t1", "user_id": uid, "feature": "question_tts", "created_at": "2026-06-26T16:50:00+00:00"},
        {"id": "t2", "user_id": uid, "feature": "question_tts", "created_at": "2026-06-26T17:10:00+00:00"},
        {"id": "l1", "user_id": uid, "feature": "listening_gist", "created_at": "2026-06-26T16:50:00+00:00"},
        {"id": "l2", "user_id": uid, "feature": "listening_gist", "created_at": "2026-06-26T17:10:00+00:00"},
    ]

    monkeypatch.setattr(rate_limit, "supabase_admin", db)
    monkeypatch.setattr(tts_router, "supabase_admin", db)
    monkeypatch.setattr(listening, "supabase_admin", db)

    assert rate_limit.count_attempts_today(uid, "D3") == 1
    assert rate_limit.count_flashcard_reviews_today(uid) == 1
    assert rate_limit.count_gradings_today(uid) == 1
    assert tts_router._count_tts_today(uid) == 1
    assert listening._count_gist_gradings_today(uid) == 1

    with pytest.raises(HTTPException) as exc:
        rate_limit.enforce_grading_rate_limit(uid, daily_limit=1)
    assert exc.value.status_code == 429
    assert exc.value.detail["reset_at"] == "2026-06-28T00:00:00+07:00"


def test_create_session_passes_vn_midnight_to_daily_cap_rpc(monkeypatch):
    fixed_0630_ict = datetime(2026, 6, 26, 23, 30, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, fixed_0630_ict)

    rpc_calls = []

    class _CreateDB:
        def table(self, _name):
            class _Q:
                def select(self, *_a, **_k): return self
                def eq(self, *_a, **_k): return self
                def limit(self, *_a, **_k): return self
                def execute(self): return SimpleNamespace(data=[{"is_active": True, "permissions": ["all"], "role": "student"}])
            return _Q()

        def rpc(self, name, params):
            rpc_calls.append((name, params))
            class _R:
                def execute(self):
                    return SimpleNamespace(data=[{
                        "id": str(uuid4()), "mode": "practice", "part": 1, "topic": "Home",
                        "started_at": fixed_0630_ict.isoformat(), "status": "in_progress",
                    }])
            return _R()

    monkeypatch.setattr(sessions_router, "supabase_admin", _CreateDB())
    monkeypatch.setattr(sessions_router, "_require_active", lambda _u: None)
    monkeypatch.setattr(sessions_router, "_require_permission", lambda _u, _m: None)
    monkeypatch.setattr(sessions_router.staff_guard, "holds_admin_privilege", lambda *_a, **_k: False)
    monkeypatch.setattr(sessions_router, "get_user_session_quota", lambda _u: {"unlimited": True, "used": 0, "limit": None})

    async def _auth(_authz):
        return {"id": str(uuid4()), "email": "s@example.test"}

    monkeypatch.setattr(sessions_router, "get_supabase_user", _auth)
    body = sessions_router.CreateSessionBody(mode="practice", part=1, topic="Home")
    asyncio.run(sessions_router.create_session(body, authorization="Bearer x"))
    assert rpc_calls
    assert rpc_calls[0][1]["p_day_start"] == "2026-06-26T17:00:00+00:00"


def test_sentence_lab_daily_cap_uses_vn_day(monkeypatch):
    fixed_0630_ict = datetime(2026, 6, 26, 23, 30, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, fixed_0630_ict)
    monkeypatch.setattr(sentence_lab_grader, "_STARTED", {})

    import database
    db = _UnifiedFakeDB()
    uid = "u-slab"
    db.rows["ai_usage_logs"] = [
        {"id": "1", "user_id": uid, "feature": sentence_lab_grader.FEATURE, "created_at": "2026-06-26T16:50:00+00:00"},
        {"id": "2", "user_id": uid, "feature": sentence_lab_grader.FEATURE, "created_at": "2026-06-26T17:10:00+00:00"},
    ]
    monkeypatch.setattr(database, "supabase_admin", db)
    monkeypatch.setattr(sentence_lab_grader.settings, "SENTENCE_LAB_MAX_CALLS_PER_USER_PER_DAY", 2)

    # Only the post-00:00 ICT call counts (1 remaining)
    assert sentence_lab_grader.enforce_daily_call_cap(uid, calls=1) == 1
    with pytest.raises(HTTPException) as exc:
        sentence_lab_grader.enforce_daily_call_cap(uid, calls=2)
    assert exc.value.status_code == 429
    assert exc.value.detail["reset_at"] == "2026-06-28T00:00:00+07:00"


def test_streak_pagination_exceeding_1000_rows_matches_admin_and_picks_recent_days(monkeypatch):
    # 2026-06-27 08:00 ICT == 2026-06-27 01:00 UTC
    now = datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, now)
    uid = str(uuid4())

    class _PostgrestCappedDB(_DB):
        """Simulates PostgREST's 1000-row response cap unless paginated via .range()."""

        def table(self, name: str):
            q = super().table(name)
            orig_execute = q.execute

            def _capped_execute():
                res = orig_execute()
                if len(res.data) > 1000:
                    res.data = res.data[:1000]
                return res

            q.execute = _capped_execute
            return q

    db = _PostgrestCappedDB()
    db.rows["users"] = [
        {"id": uid, "email": "pag@example.test", "display_name": "Page", "role": "user",
         "is_active": True, "last_seen_at": now.isoformat(), "created_at": "2026-01-01T00:00:00+00:00",
         "target_band": None, "exam_date": None},
    ]
    # Store oldest rows FIRST so an unordered or unpaginated 1000-row read would
    # drop the newest streak days (June 25, June 26, June 27).
    # 1,200 reviews on June 24 (day -3), plus reviews on June 25, June 26, June 27 -> 4-day streak!
    rows = [
        {"id": f"old-{i:04d}", "user_id": uid,
         "reviewed_at": (datetime(2026, 6, 24, 1, 0, tzinfo=timezone.utc) + timedelta(seconds=i)).isoformat()}
        for i in range(1200)
    ]
    rows.extend([
        {"id": "d-2", "user_id": uid, "reviewed_at": "2026-06-25T01:00:00+00:00"},
        {"id": "d-1", "user_id": uid, "reviewed_at": "2026-06-26T01:00:00+00:00"},
        {"id": "d-0", "user_id": uid, "reviewed_at": "2026-06-27T01:00:00+00:00"},
    ])
    db.rows["flashcard_review_log"] = rows

    home = student_home_aggregator.get_home_summary(db, uid, name="Page", email="pag@example.test")
    dash = dashboard_aggregator.get_dashboard_payload(db, uid)
    monkeypatch.setattr(sessions_router, "supabase_admin", db)

    async def _auth(_authz):
        return {"id": uid}

    monkeypatch.setattr(sessions_router, "get_supabase_user", _auth)
    sess_stats = asyncio.run(sessions_router.get_session_stats(limit=10, authorization="Bearer x"))

    for mod in (directory, learner_attention, staff_scope, profile, learner_care_notes):
        monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    person = directory.Person(user=db.rows["users"][0], student=None)
    continuity = profile.continuity(person, now=now)

    assert home["streak"]["current_days"] == 4
    assert dash["summary"]["current_streak"] == 4
    assert sess_stats["summary"]["current_streak"] == 4
    assert continuity["streak_days"] == 4


def test_dashboard_init_jwt_rls_blocked_preserves_restricted_streak(monkeypatch):
    # 2026-06-27 08:00 ICT == 2026-06-27 01:00 UTC
    now = datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, now)
    uid = str(uuid4())
    sid = str(uuid4())

    admin_db = _DB()
    admin_db.rows["users"] = [
        {"id": uid, "email": "rls@example.test", "display_name": "RLS", "role": "user",
         "is_active": True, "last_seen_at": now.isoformat(), "created_at": "2026-01-01T00:00:00+00:00",
         "target_band": None, "exam_date": None},
    ]
    admin_db.rows["students"] = [
        {"id": sid, "user_id": uid, "student_code": "S2", "full_name": "RLS",
         "target_band": None, "target_date": None, "archived_at": None, "created_at": "2026-01-01T00:00:00+00:00"},
    ]
    # Restricted sources across 5 consecutive days (no learner-RLS tables):
    # day 0: class_assignment_items (mig 177)
    # day -1: writing_self_practice_sessions (mig 515)
    # day -2: vocab_unit_attempts (mig 235)
    # day -3: reading_test_attempts (mig 306 column grant)
    # day -4: listening_test_attempts (mig 306 column grant)
    admin_db.rows["class_assignment_items"] = [
        {"id": "ca1", "student_id": sid, "submitted_at": "2026-06-27T01:00:00+00:00"},
    ]
    admin_db.rows["writing_self_practice_sessions"] = [
        {"id": "wsp1", "user_id": uid, "submitted_at": "2026-06-26T16:30:00+00:00"},
    ]
    admin_db.rows["vocab_unit_attempts"] = [
        {"id": "vu1", "user_id": uid, "created_at": "2026-06-25T01:00:00+00:00"},
    ]
    admin_db.rows["reading_test_attempts"] = [
        {"id": "rt1", "user_id": uid, "submitted_at": "2026-06-24T01:00:00+00:00"},
    ]
    admin_db.rows["listening_test_attempts"] = [
        {"id": "lt1", "user_id": uid, "submitted_at": "2026-06-23T01:00:00+00:00"},
    ]

    class _RlsBlockedJwtDB(_DB):
        def table(self, name: str):
            q = super().table(name)
            if name in {
                "class_assignment_items",
                "writing_self_practice_sessions",
                "vocab_unit_attempts",
                "reading_test_attempts",
                "listening_test_attempts",
            }:
                def _deny():
                    raise RuntimeError(f"42501: permission denied for table {name}")
                q.execute = _deny
            return q

    jwt_db = _RlsBlockedJwtDB()

    async def _auth(_authz):
        return {"id": uid}

    monkeypatch.setattr(dashboard_router, "get_supabase_user", _auth)
    monkeypatch.setattr(dashboard_router, "_user_sb", lambda _tok: jwt_db)
    monkeypatch.setattr(study_day_restricted, "supabase_admin", admin_db)

    dash_init = asyncio.run(dashboard_router.get_dashboard_init(authorization="Bearer tok"))
    home = student_home_aggregator.get_home_summary(admin_db, uid, name="RLS", email="rls@example.test")

    monkeypatch.setattr(sessions_router, "supabase_admin", admin_db)
    monkeypatch.setattr(sessions_router, "get_supabase_user", _auth)
    sess_stats = asyncio.run(sessions_router.get_session_stats(limit=10, authorization="Bearer tok"))

    for mod in (directory, learner_attention, staff_scope, profile, learner_care_notes):
        monkeypatch.setattr(mod, "supabase_admin", admin_db)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    person = directory.Person(user=admin_db.rows["users"][0], student=admin_db.rows["students"][0])
    continuity = profile.continuity(person, now=now)

    assert dash_init["summary"]["current_streak"] == 5
    assert home["streak"]["current_days"] == 5
    assert sess_stats["summary"]["current_streak"] == 5
    assert continuity["streak_days"] == 5


def test_dashboard_init_jwt_vocab_unit_attempts_only_matches_other_surfaces(monkeypatch):
    # Dedicated Vocabulary-only parity check (mig 235: vocab_unit_attempts RLS enabled,
    # no authenticated SELECT policy — JWT client returns 0 rows under RLS).
    now = datetime(2026, 6, 27, 1, 0, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, now)
    uid = str(uuid4())

    admin_db = _DB()
    admin_db.rows["users"] = [
        {"id": uid, "email": "vocab@example.test", "display_name": "Vocab", "role": "user",
         "is_active": True, "last_seen_at": now.isoformat(), "created_at": "2026-01-01T00:00:00+00:00",
         "target_band": None, "exam_date": None},
    ]
    admin_db.rows["vocab_unit_attempts"] = [
        {"id": "vu-y", "user_id": uid, "created_at": "2026-06-26T01:00:00+00:00"},
        {"id": "vu-t", "user_id": uid, "created_at": "2026-06-27T01:00:00+00:00"},
    ]

    class _VocabRlsJwtDB(_DB):
        def table(self, name: str):
            q = super().table(name)
            if name == "vocab_unit_attempts":
                # RLS with no SELECT policy returns 0 rows to authenticated JWT.
                q.execute = lambda: SimpleNamespace(data=[])
            return q

    async def _auth(_authz):
        return {"id": uid}

    monkeypatch.setattr(dashboard_router, "get_supabase_user", _auth)
    monkeypatch.setattr(dashboard_router, "_user_sb", lambda _tok: _VocabRlsJwtDB())
    monkeypatch.setattr(study_day_restricted, "supabase_admin", admin_db)

    dash_init = asyncio.run(dashboard_router.get_dashboard_init(authorization="Bearer tok"))
    home = student_home_aggregator.get_home_summary(admin_db, uid, name="Vocab", email="vocab@example.test")

    monkeypatch.setattr(sessions_router, "supabase_admin", admin_db)
    monkeypatch.setattr(sessions_router, "get_supabase_user", _auth)
    sess_stats = asyncio.run(sessions_router.get_session_stats(limit=10, authorization="Bearer tok"))

    for mod in (directory, learner_attention, staff_scope, profile, learner_care_notes):
        monkeypatch.setattr(mod, "supabase_admin", admin_db)
    monkeypatch.setattr(ops_thresholds, "get", AsyncMock(return_value=dict(DEFAULTS)))
    monkeypatch.setattr(test_data_visibility, "hide_for", lambda **_k: False)
    person = directory.Person(user=admin_db.rows["users"][0], student=None)
    continuity = profile.continuity(person, now=now)

    assert dash_init["summary"]["current_streak"] == 2
    assert home["streak"]["current_days"] == 2
    assert sess_stats["summary"]["current_streak"] == 2
    assert continuity["streak_days"] == 2
