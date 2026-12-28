from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin  # noqa: E402


class _Query:
    def __init__(self, db, table):
        self.db = db
        self.table = table
        self.action = "select"
        self.select_columns = None
        self.payload = None
        self.equals = []
        self.filters = []

    def select(self, columns="*", *_args, **_kwargs):
        self.action = "select"
        self.select_columns = columns
        return self
    def update(self, payload, *_args, **_kwargs): self.action = "update"; self.payload = payload; return self
    def eq(self, column, value, *_args, **_kwargs): self.equals.append((column, value)); return self
    def in_(self, *_args, **_kwargs): return self
    def ilike(self, *_args, **_kwargs): return self
    def range(self, *_args, **_kwargs): return self
    def filter(self, *_args, **_kwargs): return self
    def is_(self, *_args, **_kwargs): return self
    def order(self, *_args, **_kwargs): return self
    def gte(self, column, value, *_args, **_kwargs):
        self.filters.append(("gte", column, value))
        return self
    def lt(self, column, value, *_args, **_kwargs):
        self.filters.append(("lt", column, value))
        return self
    def lte(self, column, value, *_args, **_kwargs):
        self.filters.append(("lte", column, value))
        return self
    def limit(self, *_args, **_kwargs): return self
    def execute(self):
        self.db.calls.append((self.table, self.action, self.payload))
        self.db.query_filters.append((self.table, list(self.filters)))
        if self.action == "select":
            self.db.selects.append((self.table, self.select_columns))
        if self.action == "update": return SimpleNamespace(data=[self.payload])
        def matches(row): return all(row.get(column) == value for column, value in self.equals)
        if self.table == "sessions": return SimpleNamespace(data=[row for row in self.db.sessions if matches(row)])
        if self.table == "questions": return SimpleNamespace(data=[row for row in self.db.questions if matches(row)])
        if self.table == "responses": return SimpleNamespace(data=[row for row in self.db.responses if matches(row)])
        if self.table == "users":
            if self.db.fail_users: raise RuntimeError("user lookup unavailable")
            return SimpleNamespace(data=self.db.users)
        return SimpleNamespace(data=[])


class _DB:
    def __init__(self, *, sessions=None, questions=None, responses=None, users=None, fail_users=False):
        self.sessions = sessions or []
        self.questions = questions or []
        self.responses = responses or []
        self.users = users or []
        self.fail_users = fail_users
        self.calls = []
        self.query_filters = []
        self.selects = []

    def table(self, name): return _Query(self, name)


async def _admin(_authorization):
    return {"id": "admin-1", "email": "admin@example.test"}


def test_targeted_repair_with_remaining_failure_stays_degraded(monkeypatch):
    db = _DB(
        sessions=[{"id": "s1", "part": 1, "mode": "test_part", "user_id": "u1", "status": "grading_failed", "regrade_count": 0}],
        questions=[{"id": "q1", "session_id": "s1", "question_text": "Question"}],
        responses=[{"id": "r1", "session_id": "s1", "question_id": "q1", "transcript": "answer", "audio_storage_path": None, "grading_status": "failed", "overall_band": None, "regrade_count": 0}],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", lambda _sid: {"overall_band": 6.0, "band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_args: None)

    async def fail_regrade(*_args, **_kwargs):
        raise HTTPException(502, "grader unavailable")

    monkeypatch.setattr(admin, "_run_regrade_response", fail_regrade)
    result = asyncio.run(admin.admin_regrade_session("s1", force=False, authorization="Bearer test"))

    assert result["ok"] is False
    assert result["partial_failure"] is True
    assert result["failed"] == 1
    updates = [payload for table, action, payload in db.calls if table == "sessions" and action == "update"]
    assert updates[-1]["status"] == "grading_failed"
    assert updates[-1]["error_code"] == "grading_failed"
    assert updates[-1]["failed_step"] == "admin_regrade_session"


def test_rebuild_clears_stale_error_and_syncs_class_score(monkeypatch):
    db = _DB(sessions=[{"id": "s1", "mode": "test_part", "status": "grading_failed"}])
    synced = []
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", lambda _sid: {"overall_band": 6.5, "band_fc": 6.0, "band_lr": 6.5, "band_gra": 6.0, "band_p": 7.0})
    monkeypatch.setattr(admin, "sync_class_item_score", lambda _db, sid: synced.append(sid))

    result = asyncio.run(admin.admin_rebuild_summary("s1", p2_id=None, p3_id=None, authorization="Bearer test"))

    assert result["sessions"] == [{"session_id": "s1", "ok": True, "overall_band": 6.5, "band_fc": 6.0, "band_lr": 6.5, "band_gra": 6.0, "band_p": 7.0}]
    updates = [payload for table, action, payload in db.calls if table == "sessions" and action == "update"]
    assert updates[-1]["status"] == "completed"
    assert updates[-1]["error_code"] is None
    assert updates[-1]["error_message"] is None
    assert updates[-1]["failed_step"] is None
    assert updates[-1]["last_error_at"] is None
    assert synced == ["s1"]


def test_single_response_regrade_keeps_session_degraded_when_another_response_failed(monkeypatch):
    db = _DB(
        sessions=[{"id": "s1", "part": 1, "mode": "test_part", "user_id": "u1"}],
        questions=[
            {"id": "q1", "session_id": "s1", "question_text": "Question"},
            {"id": "q2", "session_id": "s1", "question_text": "Question 2"},
        ],
        responses=[
            {"id": "r1", "session_id": "s1", "question_id": "q1", "transcript": "a valid answer", "audio_storage_path": None, "grading_status": "completed", "overall_band": 6.5, "regrade_count": 0},
            {"id": "r2", "session_id": "s1", "question_id": "q2", "grading_status": "failed", "overall_band": None},
        ],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", lambda _sid: {"overall_band": 6.5, "band_fc": 6.5, "band_lr": 6.5, "band_gra": 6.5, "band_p": 6.5})
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_args: (_ for _ in ()).throw(AssertionError("partial score must not sync")))

    async def regrade_ok(*_args, **_kwargs):
        return {"overall_band": 6.5, "re_transcribed": False}

    monkeypatch.setattr(admin, "_run_regrade_response", regrade_ok)
    result = asyncio.run(admin.admin_regrade_response("r1", authorization="Bearer test"))

    assert result["session_updated"] is False
    assert result["remaining_failed"] == 1
    updates = [payload for table, action, payload in db.calls if table == "sessions" and action == "update"]
    assert updates[-1]["status"] == "grading_failed"
    assert updates[-1]["failed_step"] == "admin_regrade_response"


def test_rebuild_does_not_complete_or_sync_with_failed_response(monkeypatch):
    db = _DB(
        sessions=[{"id": "s1", "mode": "test_part", "status": "grading_failed"}],
        questions=[{"id": "q2", "session_id": "s1"}],
        responses=[{"id": "r2", "session_id": "s1", "question_id": "q2", "grading_status": "failed", "overall_band": None}],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", lambda _sid: {"overall_band": 6.0, "band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_args: (_ for _ in ()).throw(AssertionError("partial score must not sync")))

    result = asyncio.run(admin.admin_rebuild_summary(
        "s1", p2_id=None, p3_id=None, authorization="Bearer test",
    ))

    assert result["sessions"][0]["ok"] is False
    assert "1 response" in result["sessions"][0]["error"]
    updates = [payload for table, action, payload in db.calls if table == "sessions" and action == "update"]
    assert updates[-1]["status"] == "grading_failed"
    assert updates[-1]["failed_step"] == "admin_rebuild_summary"


def test_rebuild_does_not_complete_or_sync_when_question_has_no_response(monkeypatch):
    db = _DB(
        sessions=[{"id": "s1", "mode": "test_part", "status": "grading_failed"}],
        questions=[
            {"id": "q1", "session_id": "s1"},
            {"id": "q2", "session_id": "s1"},
        ],
        responses=[{
            "id": "r1", "session_id": "s1", "question_id": "q1",
            "grading_status": "completed", "overall_band": 6.0,
        }],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", lambda _sid: {"overall_band": 6.0, "band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_args: (_ for _ in ()).throw(AssertionError("partial score must not sync")))

    result = asyncio.run(admin.admin_rebuild_summary(
        "s1", p2_id=None, p3_id=None, authorization="Bearer test",
    ))

    assert result["sessions"][0]["ok"] is False
    assert "1 response" in result["sessions"][0]["error"]
    updates = [payload for table, action, payload in db.calls if table == "sessions" and action == "update"]
    assert updates[-1]["status"] == "grading_failed"
    assert updates[-1]["failed_step"] == "admin_rebuild_summary"


def test_session_regrade_does_not_complete_or_sync_when_question_has_no_response(monkeypatch):
    db = _DB(
        sessions=[{"id": "s1", "part": 1, "mode": "test_part", "user_id": "u1", "status": "grading_failed", "regrade_count": 0}],
        questions=[
            {"id": "q1", "session_id": "s1", "question_text": "Question 1"},
            {"id": "q2", "session_id": "s1", "question_text": "Question 2"},
        ],
        responses=[{
            "id": "r1", "session_id": "s1", "question_id": "q1", "transcript": "complete answer",
            "audio_storage_path": None, "grading_status": "completed", "overall_band": 6.0,
            "regrade_count": 0,
        }],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", lambda _sid: {"overall_band": 6.0, "band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0})
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_args: (_ for _ in ()).throw(AssertionError("partial score must not sync")))

    result = asyncio.run(admin.admin_regrade_session(
        "s1", force=False, authorization="Bearer test",
    ))

    assert result["ok"] is False
    assert result["partial_failure"] is True
    assert result["failed"] == 1
    assert result["regraded"] == 0
    updates = [payload for table, action, payload in db.calls if table == "sessions" and action == "update"]
    assert updates[-1]["status"] == "grading_failed"
    assert updates[-1]["failed_step"] == "admin_regrade_session"


def test_rebuild_does_not_complete_with_orphan_response(monkeypatch):
    db = _DB(
        sessions=[{"id": "s1", "mode": "test_part", "status": "grading_failed"}],
        questions=[{"id": "q1", "session_id": "s1"}],
        responses=[
            {"id": "r1", "session_id": "s1", "question_id": "q1", "grading_status": "completed", "overall_band": 6.0},
            {"id": "orphan", "session_id": "s1", "question_id": "gone", "grading_status": "completed", "overall_band": 8.0},
        ],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", lambda _sid: {"overall_band": 7.0, "band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "band_p": 7.0})
    monkeypatch.setattr(admin, "sync_class_item_score", lambda *_args: (_ for _ in ()).throw(AssertionError("orphan score must not sync")))

    result = asyncio.run(admin.admin_rebuild_summary(
        "s1", p2_id=None, p3_id=None, authorization="Bearer test",
    ))

    assert result["sessions"][0]["ok"] is False
    updates = [payload for table, action, payload in db.calls if table == "sessions" and action == "update"]
    assert updates[-1]["status"] == "grading_failed"


def test_session_detail_resolves_full_test_siblings_from_canonical_attempt(monkeypatch):
    attempt_id = "attempt-1"
    db = _DB(
        sessions=[
            {"id": "s1", "user_id": "u1", "mode": "test_full", "part": 1, "full_test_attempt_id": attempt_id},
            {"id": "s2", "user_id": "u1", "mode": "test_full", "part": 2, "full_test_attempt_id": attempt_id},
            {"id": "s3", "user_id": "u1", "mode": "test_full", "part": 3, "full_test_attempt_id": attempt_id},
            {"id": "other", "user_id": "u2", "mode": "test_full", "part": 2, "full_test_attempt_id": attempt_id},
        ],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)

    detail = asyncio.run(admin.admin_get_session("s1", authorization="Bearer test"))

    assert detail["p1_session_id"] == "s1"
    assert detail["p2_session_id"] == "s2"
    assert detail["p3_session_id"] == "s3"
    assert detail["full_test_siblings_lookup_failed"] is False


def test_full_test_rebuild_rejects_sessions_from_different_attempt(monkeypatch):
    db = _DB(sessions=[
        {"id": "s1", "user_id": "u1", "mode": "test_full", "part": 1, "status": "completed", "full_test_attempt_id": "attempt-1"},
        {"id": "s2", "user_id": "u1", "mode": "test_full", "part": 2, "status": "completed", "full_test_attempt_id": "attempt-2"},
        {"id": "s3", "user_id": "u1", "mode": "test_full", "part": 3, "status": "completed", "full_test_attempt_id": "attempt-1"},
    ])
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)

    try:
        asyncio.run(admin.admin_rebuild_summary(
            "s1", p2_id="s2", p3_id="s3", authorization="Bearer test",
        ))
    except HTTPException as exc:
        assert exc.status_code == 409
        assert "canonical" in str(exc.detail)
    else:
        raise AssertionError("cross-attempt sessions must never be rebuilt together")


def test_full_test_rebuild_accepts_exact_canonical_part_set(monkeypatch):
    sessions = [
        {"id": f"s{part}", "user_id": "u1", "mode": "test_full", "part": part, "status": "completed", "full_test_attempt_id": "attempt-1"}
        for part in (1, 2, 3)
    ]
    db = _DB(sessions=sessions)
    synced = []
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)
    monkeypatch.setattr(admin, "_regrade_compute_session_bands", lambda _sid: {"overall_band": 6.5, "band_fc": 6.0, "band_lr": 6.5, "band_gra": 6.0, "band_p": 7.0})
    monkeypatch.setattr(admin, "sync_class_item_score", lambda _db, sid: synced.append(sid))

    result = asyncio.run(admin.admin_rebuild_summary(
        "s1", p2_id="s2", p3_id="s3", authorization="Bearer test",
    ))

    assert [row["session_id"] for row in result["sessions"]] == ["s1", "s2", "s3"]
    assert all(row["ok"] for row in result["sessions"])
    assert synced == ["s1", "s2", "s3"]


def test_session_list_exposes_user_lookup_failure(monkeypatch):
    db = _DB(sessions=[{"id": "s1", "user_id": "u1"}], fail_users=True)
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)

    rows = asyncio.run(admin.admin_list_sessions(authorization="Bearer test", limit=50, offset=0))

    assert rows[0]["user_email"] == ""
    assert rows[0]["user_lookup_failed"] is True


def test_session_list_resolves_exact_email_before_session_query(monkeypatch):
    db = _DB(
        sessions=[{"id": "s1", "user_id": "u1"}],
        users=[{"id": "u1", "email": "student@example.test"}],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)

    rows = asyncio.run(admin.admin_list_sessions(
        authorization="Bearer test", user_email="Student@Example.Test", limit=50, offset=0,
    ))

    assert rows[0]["id"] == "s1"
    assert [table for table, action, _payload in db.calls if action == "select"][:2] == ["users", "sessions"]


def test_session_list_email_lookup_failure_is_not_empty_truth(monkeypatch):
    db = _DB(fail_users=True)
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)

    try:
        asyncio.run(admin.admin_list_sessions(
            authorization="Bearer test", user_email="student@example.test", limit=50, offset=0,
        ))
    except HTTPException as exc:
        assert exc.status_code == 500
        assert "tra email" in str(exc.detail)
    else:
        raise AssertionError("lookup failure must not masquerade as an empty session list")


def test_session_list_date_filter_uses_vn_bounds_and_validates_inputs(monkeypatch):
    db = _DB(sessions=[{"id": "s1", "user_id": "u1"}], users=[{"id": "u1", "email": "a@example.test"}])
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)

    asyncio.run(admin.admin_list_sessions(
        authorization="Bearer test",
        date_from="2026-12-31",
        date_to="2026-12-31",
        limit=50,
        offset=0,
    ))
    session_filters = [f for table, f in db.query_filters if table == "sessions"][-1]
    assert ("gte", "started_at", "2026-12-31T00:00:00+07:00") in session_filters
    assert ("lt", "started_at", "2027-01-01T00:00:00+07:00") in session_filters
    assert not any(op == "lte" for op, _col, _val in session_filters)

    # Full datetime strings (extended & basic ISO-8601) preserve inclusive lte on date_to.
    asyncio.run(admin.admin_list_sessions(
        authorization="Bearer test",
        date_from="2026-04-01T08:30:00+07:00",
        date_to="2026-04-30T17:00:00Z",
        limit=50,
        offset=0,
    ))
    dt_filters = [f for table, f in db.query_filters if table == "sessions"][-1]
    assert ("gte", "started_at", "2026-04-01T08:30:00+07:00") in dt_filters
    assert ("lte", "started_at", "2026-04-30T17:00:00Z") in dt_filters
    assert not any(op == "lt" for op, _col, _val in dt_filters)

    asyncio.run(admin.admin_list_sessions(
        authorization="Bearer test",
        date_from="20260401T120000Z",
        date_to="20260430T120000Z",
        limit=50,
        offset=0,
    ))
    basic_filters = [f for table, f in db.query_filters if table == "sessions"][-1]
    assert ("gte", "started_at", "20260401T120000Z") in basic_filters
    assert ("lte", "started_at", "20260430T120000Z") in basic_filters
    assert not any(op == "lt" for op, _col, _val in basic_filters)

    # Invalid date_from or date_to (including out-of-range offsets) fails fast with HTTP 400 before DB query.
    calls_before_invalid = len(db.calls)
    for bad_kwargs, expected_param in (
        ({"date_from": "bad-date"}, "date_from"),
        ({"date_from": "2026-04-01T12:00:00+16:00"}, "date_from"),
        ({"date_from": "2026-04-01T12:00:00+00:60"}, "date_from"),
        ({"date_from": "20260401T120000.123456٧Z"}, "date_from"),
        ({"date_from": "2026-04-01T12:00:00.123456٧Z"}, "date_from"),
        ({"date_to": "2026-02-29"}, "date_to"),
        ({"date_to": "2026-04-01T12:00:00-16:00"}, "date_to"),
        ({"date_to": "2026-04-01T12:00:00+00:60"}, "date_to"),
        ({"date_to": "20260401T120000.123456٧Z"}, "date_to"),
        ({"date_to": "2026-04-01T12:00:00.123456٧Z"}, "date_to"),
    ):
        try:
            asyncio.run(admin.admin_list_sessions(
                authorization="Bearer test",
                limit=50,
                offset=0,
                **bad_kwargs,
            ))
        except HTTPException as exc:
            assert exc.status_code == 400
            assert expected_param in str(exc.detail)
        else:
            raise AssertionError(f"Expected 400 for {bad_kwargs}")
    assert len(db.calls) == calls_before_invalid


def test_session_list_and_detail_compute_resume_active_fail_closed(monkeypatch):
    from datetime import datetime, timedelta, timezone

    now = datetime.now(timezone.utc)
    expired = (now - timedelta(hours=2)).isoformat()
    active = (now + timedelta(hours=2)).isoformat()
    db = _DB(
        sessions=[
            {"id": "s-expired", "user_id": "u1", "status": "in_progress", "resume_expires_at": expired},
            {"id": "s-active", "user_id": "u1", "status": "in_progress", "resume_expires_at": active},
            {"id": "s-missing", "user_id": "u1", "status": "in_progress"},
            {"id": "s-done", "user_id": "u1", "status": "completed", "resume_expires_at": active},
        ],
        users=[{"id": "u1", "email": "a@example.test"}],
    )
    monkeypatch.setattr(admin, "supabase_admin", db)
    monkeypatch.setattr(admin, "require_admin", _admin)

    rows = asyncio.run(admin.admin_list_sessions(authorization="Bearer test", limit=50, offset=0))
    by_id = {row["id"]: row for row in rows}
    assert by_id["s-expired"]["resume_active"] is False
    assert by_id["s-active"]["resume_active"] is True
    assert by_id["s-missing"]["resume_active"] is False
    assert by_id["s-done"]["resume_active"] is False

    session_selects = [cols for table, cols in db.selects if table == "sessions"]
    assert session_selects and "resume_expires_at" in str(session_selects[0])

    # Detail endpoint computes resume_active identically and keeps total list DB calls at 3.
    assert len(db.calls) == 2  # sessions + users (require_admin is stubbed)
    detail_expired = asyncio.run(admin.admin_get_session("s-expired", authorization="Bearer test"))
    detail_active = asyncio.run(admin.admin_get_session("s-active", authorization="Bearer test"))
    assert detail_expired["resume_active"] is False
    assert detail_expired["resume_expires_at"] == expired
    assert detail_active["resume_active"] is True
