"""TODAY-RETURNING-1 (#228, D-235): GET /api/student/today returning block."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from services import student_today as st

NOW = datetime(2026, 11, 23, 3, 0, tzinfo=timezone.utc)  # 10:00 VN on 2026-11-23


def _iso(dt: datetime) -> str:
    return dt.isoformat()


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, table: str):
        self.db = db
        self.table = table
        self.filters = []
        self.order_by = None
        self.limit_n = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: str(r.get(col)) == str(val))
        return self

    def gte(self, col, val):
        cutoff = st._parse_ts(val)
        self.filters.append(lambda r: r.get(col) is not None and st._parse_ts(r[col]) >= cutoff)
        return self

    def order(self, col, desc=False):
        self.order_by = (col, desc)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        self.db.queries.append(self.table)
        if self.table in self.db.missing:
            raise RuntimeError(f"Could not find the table 'public.{self.table}' in the schema cache (PGRST205)")
        if self.table in self.db.fail:
            raise RuntimeError(f"{self.table} down")
        rows = [r for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
        if self.order_by:
            col, desc = self.order_by
            rows.sort(key=lambda r: st._parse_ts(r.get(col)) or datetime.min.replace(tzinfo=timezone.utc), reverse=desc)
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        return _Res(rows)


class _DB:
    def __init__(self, tables=None, *, fail=(), missing=()):
        self.tables = tables or {}
        self.fail = set(fail)
        self.missing = set(missing)
        self.queries: list[str] = []

    def table(self, name: str):
        return _Query(self, name)


def test_regular_learner_6_days_ago_returns_none_in_at_most_3_queries(monkeypatch):
    from services import mock_correction_service

    called = False

    def _boom(*_a, **_k):
        nonlocal called
        called = True
        raise AssertionError("regular learner must not trigger capture check")

    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", _boom)
    # 2026-11-16T23:30Z = 06:30 VN on 2026-11-17 (6 VN days ago; 7 UTC days ago!)
    db = _DB({"sessions": [{"id": "s1", "user_id": "u1", "started_at": "2026-11-16T23:30:00+00:00", "sitting_id": None, "status": "completed"}]})
    assert st.build_returning(db, "u1", NOW) is None
    assert len(db.queries) <= 3
    assert called is False


def test_7_days_and_30_days_away_respect_vn_boundary_2330z(monkeypatch):
    from services import mock_correction_service

    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", lambda *_a, **_k: None)
    # 2026-11-15T23:30Z = 06:30 VN on 2026-11-16 -> 7 VN days before 2026-11-23.
    db7 = _DB({
        "sessions": [{"id": "s7", "user_id": "u1", "started_at": "2026-11-15T23:30:00+00:00", "sitting_id": None, "part": 2, "status": "completed"}],
    })
    assert st.build_returning(db7, "u1", NOW) == {
        "days_away": 7,
        "last_day": "2026-11-16",
        "last": {"skill": "speaking", "title": "Speaking Part 2", "review_href": "/result?id=s7"},
    }

    db30 = _DB({
        "reading_test_attempts": [{"id": "r30", "user_id": "u1", "test_id": "rt-1", "submitted_at": _iso(NOW - timedelta(days=30)), "sitting_id": None, "status": "submitted"}],
    })
    res30 = st.build_returning(db30, "u1", NOW)
    assert res30 is not None
    assert res30["days_away"] == 30
    assert res30["last"] == {
        "skill": "reading",
        "title": "Bài Reading",
        "review_href": "/reading/review?attempt_id=r30&from=full",
    }


def test_returning_last_hides_review_link_when_capture_required_or_incomplete(monkeypatch):
    from services import mock_correction_service

    # Reading: submitted + capture NOT required -> keeps review link.
    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", lambda *_a, **_k: None)
    db_r_ok = _DB({
        "reading_test_attempts": [{"id": "r-ok", "user_id": "u1", "test_id": "rt-1", "submitted_at": _iso(NOW - timedelta(days=10)), "sitting_id": None, "status": "submitted"}],
    })
    assert st.build_returning(db_r_ok, "u1", NOW)["last"]["review_href"] == "/reading/review?attempt_id=r-ok&from=full"

    # Reading: submitted + capture required -> label kept, review_href omitted (no 409 link).
    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", lambda *_a, **_k: {"post_test_capture_required": True})
    db_r_cap = _DB({
        "reading_test_attempts": [{"id": "r-cap", "user_id": "u1", "test_id": "rt-1", "submitted_at": _iso(NOW - timedelta(days=10)), "sitting_id": None, "status": "submitted"}],
    })
    assert st.build_returning(db_r_cap, "u1", NOW)["last"] == {
        "skill": "reading",
        "title": "Bài Reading",
        "review_href": None,
    }

    # Reading: capture check raises -> fails closed (review_href is None).
    def _fail(*_a, **_k):
        raise RuntimeError("boom")

    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", _fail)
    assert st.build_returning(db_r_ok, "u1", NOW)["last"]["review_href"] is None

    # Listening: submitted + capture required -> review_href omitted; capture clear -> link kept.
    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", lambda *_a, **_k: {"post_test_capture_required": True})
    db_l_cap = _DB({
        "listening_test_attempts": [{"id": "l-cap", "user_id": "u1", "test_id": "lt-1", "submitted_at": _iso(NOW - timedelta(days=10)), "sitting_id": None, "status": "submitted"}],
    })
    assert st.build_returning(db_l_cap, "u1", NOW)["last"] == {
        "skill": "listening",
        "title": "Bài Listening",
        "review_href": None,
    }
    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", lambda *_a, **_k: None)
    assert st.build_returning(db_l_cap, "u1", NOW)["last"]["review_href"] == "/listening/review?attempt_id=l-cap"

    # Reading/Listening not submitted -> no link.
    db_r_ip = _DB({
        "reading_test_attempts": [{"id": "r-ip", "user_id": "u1", "test_id": "rt-1", "submitted_at": _iso(NOW - timedelta(days=10)), "sitting_id": None, "status": "in_progress"}],
    })
    assert st.build_returning(db_r_ip, "u1", NOW)["last"]["review_href"] is None

    # Speaking abandoned (in_progress) -> no /result link.
    db_s_ip = _DB({
        "sessions": [{"id": "s-ip", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=10)), "sitting_id": None, "part": 1, "status": "in_progress"}],
    })
    assert st.build_returning(db_s_ip, "u1", NOW)["last"] == {
        "skill": "speaking",
        "title": "Speaking Part 1",
        "review_href": None,
    }


def test_mock_sitting_attempt_counts_days_away_with_null_last_and_no_extra_queries():
    db = _DB({
        "listening_test_attempts": [{
            "id": "lt-mock", "user_id": "u1",
            "submitted_at": _iso(NOW - timedelta(days=10)),
            "sitting_id": "sit-1",
        }],
    })
    res = st.build_returning(db, "u1", NOW)
    assert res == {"days_away": 10, "last_day": "2026-11-13", "last": None}
    # No extra query for sitting or students.
    assert "mock_exam_sittings" in db.queries
    assert "students" not in db.queries
    assert db.queries.count("listening_test_attempts") == 1


def test_writing_self_practice_uses_essay_id_only_when_present():
    db_with = _DB({
        "writing_self_practice_sessions": [{
            "id": "w1", "user_id": "u1",
            "submitted_at": _iso(NOW - timedelta(days=12)),
            "essay_id": "essay-99",
        }],
    })
    assert st.build_returning(db_with, "u1", NOW)["last"] == {
        "skill": "writing",
        "title": "Bài viết tự luyện",
        "review_href": "/writing/result?essay_id=essay-99",
    }

    db_without = _DB({
        "writing_self_practice_sessions": [{
            "id": "w2", "user_id": "u1",
            "submitted_at": _iso(NOW - timedelta(days=12)),
            "essay_id": None,
        }],
    })
    assert st.build_returning(db_without, "u1", NOW)["last"] is None


def test_missing_table_is_skipped_without_degrading_and_180d_empty_returns_none():
    db = _DB(
        {"quiz_sessions": [{"id": "q1", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=14))}]},
        missing=("vocab_unit_attempts", "writing_self_practice_sessions"),
    )
    res = st.build_returning(db, "u1", NOW)
    assert res == {"days_away": 14, "last_day": "2026-11-09", "last": None}

    empty_db = _DB({"sessions": [{"id": "old", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=185))}]})
    assert st.build_returning(empty_db, "u1", NOW) is None


def test_source_error_lands_in_degraded_and_inactive_reads_zero_tables(monkeypatch):
    bad_db = _DB(fail=("sessions",))
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (False, [], False))
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: ([], None, [], False))
    monkeypatch.setattr(st, "_course_state_for", lambda *_a: (None, None))
    monkeypatch.setattr(st, "_safe_repeat_error", lambda *_a: None)
    monkeypatch.setattr(st, "build_goal", lambda *_a: None)
    monkeypatch.setattr(st, "build_resume", lambda *_a: [])
    monkeypatch.setattr(st, "build_new_results", lambda *_a: {"new_results": [], "new_results_cursor": None})

    out = asyncio.run(st.get_today_concurrent(lambda: bad_db, "u1", name="An", now=NOW, active=True))
    assert out["returning"] is None
    assert "returning" in out["degraded"]

    inactive_db = _DB()
    out_inactive = asyncio.run(st.get_today_concurrent(lambda: inactive_db, "u1", name="An", now=NOW, active=False))
    assert out_inactive["returning"] is None
    assert inactive_db.queries == []


def test_route_includes_returning_and_resume_view_omits_it(monkeypatch):
    from fastapi.testclient import TestClient
    import main
    from routers import student_home
    from services import activation_gate

    async def _user(_authorization):
        return {"id": "u1", "email": "a@x.test", "user_metadata": {}}

    async def _active(_uid):
        return activation_gate.OPEN_ACTIVE

    monkeypatch.setattr(student_home, "get_supabase_user", _user)
    monkeypatch.setattr(activation_gate, "aopen_learner_status", _active)
    monkeypatch.setattr(student_home, "is_learner_v2_enabled", lambda _uid: True)
    from services import session_gate

    async def _ok_session(*_a, **_k):
        return None

    monkeypatch.setattr(session_gate, "ensure_current", _ok_session)

    db = _DB({
        "sessions": [{"id": "s1", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=9)), "sitting_id": None, "part": 1, "status": "completed"}],
    })
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (False, [], False))
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: ([], None, [], False))
    monkeypatch.setattr(st, "_course_state_for", lambda *_a: (None, None))
    monkeypatch.setattr(st, "_safe_repeat_error", lambda *_a: None)
    monkeypatch.setattr(st, "build_goal", lambda *_a: None)
    monkeypatch.setattr(st, "build_resume", lambda *_a: [])
    monkeypatch.setattr(st, "build_new_results", lambda *_a: {"new_results": [], "new_results_cursor": None})

    client = TestClient(main.app, raise_server_exceptions=False)
    full_res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert full_res.status_code == 200, full_res.text
    assert full_res.json()["returning"] is not None
    assert full_res.json()["returning"]["last"]["skill"] == "speaking"

    resume_res = client.get("/api/student/today?view=resume", headers={"Authorization": "Bearer x"})
    assert resume_res.status_code == 200, resume_res.text
    assert "returning" not in resume_res.json()


def test_returning_speaking_link_respects_retention_policy(monkeypatch):
    from services import retention_policy

    def _run(session_row: dict, window):
        monkeypatch.setattr(retention_policy, "content_window", lambda _uid, _now=None: window)
        db = _DB({"sessions": [session_row]})
        return st.build_returning(db, "u1", NOW)

    # 1. Still within retention window -> keeps /result?id=... link.
    r1 = _run(
        {"id": "s-ok", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=10)), "sitting_id": None, "part": 1, "status": "completed"},
        retention_policy.DEFAULT_WINDOW,
    )
    assert r1["last"] == {"skill": "speaking", "title": "Speaking Part 1", "review_href": "/result?id=s-ok"}

    # 2. Audio purged only -> still visible in history -> keeps link.
    r2 = _run(
        {
            "id": "s-audio", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=20)),
            "audio_purged_at": _iso(NOW - timedelta(days=5)), "content_purged_at": None,
            "sitting_id": None, "part": 2, "status": "completed",
        },
        retention_policy.DEFAULT_WINDOW,
    )
    assert r2["last"]["review_href"] == "/result?id=s-audio"

    # 3. content_purged_at set -> hidden -> omits link, keeps title & days_away.
    r3 = _run(
        {
            "id": "s-purged", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=10)),
            "content_purged_at": _iso(NOW - timedelta(days=1)),
            "sitting_id": None, "part": 1, "status": "completed",
        },
        retention_policy.DEFAULT_WINDOW,
    )
    assert r3["days_away"] == 10
    assert r3["last"] == {"skill": "speaking", "title": "Speaking Part 1", "review_href": None}

    # 4. Past default content retention age (60+ days) -> hidden -> omits link.
    r4 = _run(
        {
            "id": "s-old", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=75)),
            "last_accessed_at": _iso(NOW - timedelta(days=70)),
            "sitting_id": None, "part": 3, "status": "completed",
        },
        retention_policy.DEFAULT_WINDOW,
    )
    assert r4["days_away"] == 75
    assert r4["last"] == {"skill": "speaking", "title": "Speaking Part 3", "review_href": None}

    # 5. Course expired & visibility cut-off passed ("until") -> hidden -> omits link.
    expired_window = retention_policy.ContentWindow(mode="until", visible_until=NOW - timedelta(days=2))
    r5 = _run(
        {
            "id": "s-until", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=12)),
            "sitting_id": None, "part": 1, "status": "completed",
        },
        expired_window,
    )
    assert r5["days_away"] == 12
    assert r5["last"] == {"skill": "speaking", "title": "Speaking Part 1", "review_href": None}


def test_returning_speaking_link_fails_closed_when_retention_check_raises(monkeypatch):
    from services import retention_policy

    def _boom(_uid, _now=None):
        raise RuntimeError("retention lookup failed")

    monkeypatch.setattr(retention_policy, "content_window", _boom)
    db = _DB({
        "sessions": [{
            "id": "s-err", "user_id": "u1", "started_at": _iso(NOW - timedelta(days=10)),
            "sitting_id": None, "part": 1, "status": "completed",
        }],
    })
    res = st.build_returning(db, "u1", NOW)
    assert res["days_away"] == 10
    assert res["last"] == {"skill": "speaking", "title": "Speaking Part 1", "review_href": None}
