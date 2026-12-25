"""Tests for learner_speaking_summary and cross-screen Speaking parity (D-518 / #456)."""

from __future__ import annotations

import logging
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

from services import mock_exam_service, speaking_session_links as ssl, student_home_aggregator as agg
from services.speaking_band_math import canonical_average


class _Resp:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _NotProxy:
    def __init__(self, q):
        self._q = q

    def is_(self, field, value):
        self._q.filters.append((field, "not_null", value))
        return self._q


class _Query:
    def __init__(self, db, table):
        self.db = db
        self.table = table
        self.filters: list[tuple[str, str, object]] = []
        self._order: tuple[str, bool] | None = None
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._count: str | None = None

    def select(self, *_a, count=None, **_kw):
        self._count = count
        return self

    def eq(self, col, val):
        self.filters.append((col, "eq", val))
        return self

    def gte(self, col, val):
        self.filters.append((col, "gte", val))
        return self

    def in_(self, col, vals):
        self.filters.append((col, "in", list(vals or [])))
        return self

    def is_(self, col, val):
        self.filters.append((col, "is_null", val))
        return self

    @property
    def not_(self):
        return _NotProxy(self)

    def order(self, col, desc=False):
        self._order = (col, desc)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def _matches(self, row):
        for col, op, val in self.filters:
            rv = row.get(col)
            if op == "eq" and rv != val:
                return False
            if op == "gte" and (rv is None or str(rv) < str(val)):
                return False
            if op == "in" and rv not in val:
                return False
            if op == "is_null" and val == "null" and rv is not None:
                return False
            if op == "not_null" and val == "null" and rv is None:
                return False
        return True

    def execute(self):
        self.db.queries.append({"table": self.table, "filters": list(self.filters), "range": self._range})
        rows = [r for r in self.db.tables.get(self.table, []) if self._matches(r)]
        full = len(rows)
        if self._order:
            col, desc = self._order
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._range is not None:
            start, end = self._range
            rows = rows[start:end + 1]
        if self._limit is not None:
            rows = rows[:self._limit]
        return _Resp(rows, count=full if self._count == "exact" else None)


class _FakeDB:
    def __init__(self, sessions=None, **extra_tables):
        self.tables = {"sessions": list(sessions or []), **extra_tables}
        self.queries: list[dict] = []

    def table(self, name):
        return _Query(self, name)


def _ts(minutes_ago: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(minutes=minutes_ago)).isoformat()


def _sess(
    user_id: str,
    *,
    sid: str | None = None,
    mode: str = "test_full",
    part: int = 1,
    status: str = "completed",
    overall_band: float | None = 6.0,
    started_at: str | None = None,
    attempt_id: str | None = None,
    sitting_id: str | None = None,
    topic: str = "Work",
) -> dict:
    return {
        "id": sid or str(uuid4()),
        "user_id": user_id,
        "mode": mode,
        "part": part,
        "topic": topic,
        "status": status,
        "overall_band": overall_band,
        "band_fc": overall_band,
        "band_lr": overall_band,
        "band_gra": overall_band,
        "band_p": overall_band,
        "started_at": started_at or _ts(10),
        "full_test_attempt_id": attempt_id,
        "sitting_id": sitting_id,
        "resume_expires_at": None,
    }


def _client() -> TestClient:
    from main import app
    return TestClient(app)


def test_full_test_65_60_50_matches_across_home_stats_and_canonical_average():
    uid = str(uuid4())
    att = str(uuid4())
    p1 = _sess(uid, part=1, overall_band=6.5, started_at=_ts(30), attempt_id=att)
    p2 = _sess(uid, part=2, overall_band=6.0, started_at=_ts(20), attempt_id=att)
    p3 = _sess(uid, part=3, overall_band=5.0, started_at=_ts(10), attempt_id=att)
    db = _FakeDB(sessions=[p1, p2, p3])

    expected_band = canonical_average([p1, p2, p3], "overall_band")
    assert expected_band == 6.0

    summary = ssl.learner_speaking_summary(db, uid)
    assert summary == {"attempts_count": 1, "latest_band": 6.0}

    home_card = agg._build_speaking(db, uid)
    assert home_card["sessions_count"] == 1
    assert home_card["last_band"] == 6.0
    assert home_card["primary_cta"] == "Luyện tiếp"

    full_home = agg.get_home_summary(db, uid, name="QA", email="qa@x.test")
    assert full_home["totals"]["speaking_sessions"] == 1
    assert full_home["skills"]["speaking"]["last_band"] == 6.0

    with patch("routers.sessions.get_supabase_user", new=AsyncMock(return_value={"id": uid})), \
         patch("routers.sessions.supabase_admin", db), \
         patch("services.study_day.streak_and_week_for_user", return_value=(1, 1)):
        res = _client().get("/sessions/stats?limit=1", headers={"Authorization": "Bearer fake"})
    assert res.status_code == 200, res.text
    stats_summary = res.json()["summary"]
    assert stats_summary["attempts_count"] == 1
    assert stats_summary["latest_band"] == 6.0
    assert stats_summary["attempts_count"] == home_card["sessions_count"]
    assert stats_summary["latest_band"] == home_card["last_band"]


def test_incomplete_full_test_falls_back_to_prior_band_for_failed_and_in_progress():
    for bad_status in ("analysis_failed", "in_progress"):
        uid = str(uuid4())
        att = str(uuid4())
        older = _sess(uid, mode="practice", part=1, overall_band=7.0, started_at=_ts(100))
        p1 = _sess(uid, part=1, status=bad_status, overall_band=None, started_at=_ts(30), attempt_id=att)
        p2 = _sess(uid, part=2, status="completed", overall_band=6.0, started_at=_ts(20), attempt_id=att)
        p3 = _sess(uid, part=3, status="completed", overall_band=5.0, started_at=_ts(10), attempt_id=att)
        db = _FakeDB(sessions=[older, p1, p2, p3])
        assert ssl.learner_speaking_summary(db, uid) == {"attempts_count": 2, "latest_band": 7.0}


def test_cross_user_sibling_never_completes_full_test():
    uid = str(uuid4())
    other = str(uuid4())
    att = str(uuid4())
    p1_other = _sess(other, part=1, status="completed", overall_band=8.0, started_at=_ts(30), attempt_id=att)
    p2 = _sess(uid, part=2, status="completed", overall_band=6.0, started_at=_ts(20), attempt_id=att)
    p3 = _sess(uid, part=3, status="completed", overall_band=5.0, started_at=_ts(10), attempt_id=att)
    db = _FakeDB(sessions=[p1_other, p2, p3])
    assert ssl.learner_speaking_summary(db, uid) == {"attempts_count": 1, "latest_band": None}


def test_sealed_mock_sitting_hides_band_until_released():
    uid = str(uuid4())
    att = str(uuid4())
    sit = "sit-mock-1"
    older = _sess(uid, mode="practice", part=1, overall_band=6.5, started_at=_ts(120))
    p1 = _sess(uid, part=1, overall_band=6.5, started_at=_ts(30), attempt_id=att, sitting_id=sit)
    p2 = _sess(uid, part=2, overall_band=6.0, started_at=_ts(20), attempt_id=att, sitting_id=sit)
    p3 = _sess(uid, part=3, overall_band=5.0, started_at=_ts(10), attempt_id=att, sitting_id=sit)
    db = _FakeDB(sessions=[older, p1, p2, p3])

    with patch.object(mock_exam_service, "sealed_sitting_ids", return_value={sit}):
        assert ssl.learner_speaking_summary(db, uid) == {"attempts_count": 2, "latest_band": 6.5}
    with patch.object(mock_exam_service, "sealed_sitting_ids", return_value=set()):
        assert ssl.learner_speaking_summary(db, uid) == {"attempts_count": 2, "latest_band": 6.0}


def test_newer_standalone_session_wins_over_full_test():
    uid = str(uuid4())
    att = str(uuid4())
    p1 = _sess(uid, part=1, overall_band=6.5, started_at=_ts(40), attempt_id=att)
    p2 = _sess(uid, part=2, overall_band=6.0, started_at=_ts(30), attempt_id=att)
    p3 = _sess(uid, part=3, overall_band=5.0, started_at=_ts(20), attempt_id=att)
    solo = _sess(uid, mode="practice", part=2, overall_band=7.5, started_at=_ts(5))
    db = _FakeDB(sessions=[p1, p2, p3, solo])
    assert ssl.learner_speaking_summary(db, uid) == {"attempts_count": 2, "latest_band": 7.5}


def test_only_in_progress_session_counts_zero_but_keeps_continue_cta():
    uid = str(uuid4())
    db = _FakeDB(sessions=[_sess(uid, mode="practice", part=1, status="in_progress", overall_band=None)])
    home_card = agg._build_speaking(db, uid)
    assert home_card["sessions_count"] == 0
    assert home_card["last_band"] is None
    assert home_card["primary_cta"] == "Luyện tiếp"


def test_legacy_single_part_full_test_rows_count_individually_with_null_band():
    # C1: mig 200/204 gave each legacy Part row its own unique full_test_attempt_id.
    uid = str(uuid4())
    rows = [
        _sess(uid, part=1, overall_band=6.0, started_at=_ts(30), attempt_id=str(uuid4())),
        _sess(uid, part=2, overall_band=6.5, started_at=_ts(20), attempt_id=str(uuid4())),
        _sess(uid, part=3, overall_band=5.5, started_at=_ts(10), attempt_id=str(uuid4())),
    ]
    db = _FakeDB(sessions=rows)
    assert ssl.learner_speaking_summary(db, uid) == {"attempts_count": 3, "latest_band": None}


def test_paginates_over_1000_completed_sessions():
    uid = str(uuid4())
    rows = [
        _sess(uid, mode="practice", part=1, overall_band=7.0 if i == 0 else 5.5, started_at=_ts(i + 1))
        for i in range(1205)
    ]
    db = _FakeDB(sessions=rows)
    assert ssl.learner_speaking_summary(db, uid) == {"attempts_count": 1205, "latest_band": 7.0}
    ranges = [q["range"] for q in db.queries if q["range"] is not None]
    assert ranges == [(0, 999), (1000, 1999)]


def test_stats_route_degrades_to_nulls_without_zero_on_summary_error(caplog):
    uid = str(uuid4())
    db = _FakeDB(sessions=[_sess(uid, mode="practice", part=1, overall_band=6.0, started_at=_ts(5))])
    with patch("routers.sessions.get_supabase_user", new=AsyncMock(return_value={"id": uid})), \
         patch("routers.sessions.supabase_admin", db), \
         patch("services.study_day.streak_and_week_for_user", return_value=(1, 1)), \
         patch("services.speaking_session_links.learner_speaking_summary", side_effect=RuntimeError("boom")), \
         caplog.at_level(logging.WARNING):
        res = _client().get("/sessions/stats?limit=1", headers={"Authorization": "Bearer fake"})
    assert res.status_code == 200, res.text
    summary = res.json()["summary"]
    assert summary["attempts_count"] is None
    assert summary["latest_band"] is None
    assert "speaking summary failed" in caplog.text
