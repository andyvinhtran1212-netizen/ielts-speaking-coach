"""Tests for GET /api/speaking/pace-trend (SPK-PACE-TREND-1)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import logging
from unittest.mock import patch

import pytest

from main import app
from routers import speaking_insights as mod

_NOW = datetime(2026, 12, 15, 12, 0, 0, tzinfo=timezone.utc)
_CUR = (_NOW - timedelta(days=5)).isoformat()
_PREV = (_NOW - timedelta(days=40)).isoformat()


class _Resp:
    def __init__(self, data):
        self.data = data


class _FakeTable:
    def __init__(self, rows: list[dict]):
        self._rows = list(rows)
        self.eq_calls: list[tuple[str, object]] = []
        self.is_calls: list[tuple[str, object]] = []

    def select(self, *_cols):
        return self

    def eq(self, field: str, value):
        self.eq_calls.append((field, value))
        self._rows = [r for r in self._rows if str(r.get(field)) == str(value)]
        return self

    def is_(self, field: str, value):
        self.is_calls.append((field, value))
        if value == "null":
            self._rows = [r for r in self._rows if r.get(field) is None]
        return self

    def gte(self, field: str, value):
        self._rows = [r for r in self._rows if (r.get(field) or "") >= value]
        return self

    def in_(self, field: str, vals):
        allowed = set(vals)
        self._rows = [r for r in self._rows if r.get(field) in allowed]
        return self

    def order(self, field: str, desc: bool = False):
        self._rows.sort(key=lambda r: r.get(field) or "", reverse=desc)
        return self

    def range(self, start: int, end: int):
        self._rows = self._rows[start:end + 1]
        return self

    def execute(self):
        return _Resp(self._rows)


class _FakeDB:
    def __init__(self, marks: list[dict], sessions: list[dict]):
        self.marks = list(marks)
        self.sessions = list(sessions)
        self.tables_seen: list[_FakeTable] = []

    def table(self, name: str):
        if name == "speaking_progress_marks":
            t = _FakeTable(self.marks)
        elif name == "sessions":
            t = _FakeTable(self.sessions)
        else:
            t = _FakeTable([])
        self.tables_seen.append(t)
        return t


def _mark(
    session_id: str,
    part,
    wpm,
    *,
    user_id: str = "u-1",
    class_assignment_item_id: str | None = None,
    recorded_at: str | None = _CUR,
) -> dict:
    return {
        "user_id": user_id,
        "session_id": session_id,
        "part": part,
        "words_per_minute": wpm,
        "class_assignment_item_id": class_assignment_item_id,
        "recorded_at": recorded_at,
    }


def _session(
    session_id: str,
    *,
    sitting_id: str | None = None,
    class_assignment_item_id: str | None = None,
) -> dict:
    return {
        "id": session_id,
        "sitting_id": sitting_id,
        "class_assignment_item_id": class_assignment_item_id,
    }


async def _call(db: _FakeDB, user_id: str = "u-1", now: datetime = _NOW):
    from fastapi import Response

    async def _auth(_hdr):
        return {"id": user_id}

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return now if tz is not None else now.replace(tzinfo=None)

    resp = Response()
    with patch.object(mod, "supabase_admin", db), \
         patch.object(mod, "get_supabase_user", side_effect=_auth), \
         patch.object(mod, "datetime", _FixedDatetime):
        out = await mod.get_pace_trend(resp, authorization="Bearer test-token")
    return out, resp


@pytest.mark.asyncio
async def test_threshold_zero_four_and_five_per_part():
    # Part 1: 0 current, 4 previous -> both None
    # Part 2: 4 current, 5 previous -> current None, previous populated
    # Part 3: 5 current, 4 previous -> current populated, previous None
    marks = (
        [_mark(f"p1-prev-{i}", 1, 100 + i, recorded_at=_PREV) for i in range(4)]
        + [_mark(f"p2-cur-{i}", 2, 110 + i, recorded_at=_CUR) for i in range(4)]
        + [_mark(f"p2-prev-{i}", 2, 120 + i, recorded_at=_PREV) for i in range(5)]
        + [_mark(f"p3-cur-{i}", 3, 130 + i, recorded_at=_CUR) for i in range(5)]
        + [_mark(f"p3-prev-{i}", 3, 140 + i, recorded_at=_PREV) for i in range(4)]
    )
    sessions = [_session(m["session_id"]) for m in marks]

    out, resp = await _call(_FakeDB(marks, sessions))
    assert resp.headers["cache-control"] == "private, no-store"
    by_part = {p.part: p for p in out.parts}
    assert set(by_part.keys()) == {1, 2, 3}

    assert by_part[1].current is None and by_part[1].previous is None
    assert by_part[2].current is None
    assert by_part[2].previous is not None and by_part[2].previous.sample_count == 5 and by_part[2].previous.median_wpm == 122.0
    assert by_part[3].current is not None and by_part[3].current.sample_count == 5 and by_part[3].current.median_wpm == 132.0
    assert by_part[3].previous is None


@pytest.mark.asyncio
async def test_filters_user_class_sitting_null_wpm_and_invalid_parts():
    marks = (
        # 5 valid for u-1 Part 2
        [_mark(f"ok-{i}", 2, 120 + i * 2) for i in range(5)]
        # Other user -> excluded
        + [_mark(f"other-{i}", 1, 150, user_id="u-2") for i in range(5)]
        # Class assignment on mark or on session -> excluded
        + [_mark("asg-m", 2, 300, class_assignment_item_id="item-1")]
        + [_mark("asg-s", 2, 300)]
        # Mock sitting -> excluded
        + [_mark("mock-s", 2, 300)]
        # Null/bool/NaN/negative wpm -> excluded
        + [
            _mark("ok-0", 2, None),
            _mark("ok-0", 2, True),
            _mark("ok-0", 2, float("nan")),
            _mark("ok-0", 2, -5.0),
        ]
        # Out-of-range/invalid parts -> excluded
        + [
            _mark("ok-0", 0, 130),
            _mark("ok-0", 4, 130),
            _mark("ok-0", True, 130),
            _mark("ok-0", "2", 130),
            _mark("ok-0", None, 130),
        ]
    )
    sessions = (
        [_session(f"ok-{i}") for i in range(5)]
        + [_session(f"other-{i}") for i in range(5)]
        + [_session("asg-m", class_assignment_item_id="item-1")]
        + [_session("asg-s", class_assignment_item_id="item-2")]
        + [_session("mock-s", sitting_id="sit-1")]
    )
    db = _FakeDB(marks, sessions)
    out, _ = await _call(db, user_id="u-1")
    by_part = {p.part: p for p in out.parts}
    assert ("user_id", "u-1") in db.tables_seen[0].eq_calls
    assert by_part[1].current is None
    assert by_part[2].current is not None
    assert by_part[2].current.sample_count == 5
    # [120, 122, 124, 126, 128] -> median 124.0
    assert by_part[2].current.median_wpm == 124.0


@pytest.mark.asyncio
async def test_median_odd_and_even_and_window_boundaries():
    # Exact 30d boundary goes to current; 30d+1s .. 60d goes to previous; 60d+1s excluded.
    at_30 = (_NOW - timedelta(days=30)).isoformat()
    before_30 = (_NOW - timedelta(days=30, seconds=1)).isoformat()
    at_60 = (_NOW - timedelta(days=60)).isoformat()
    before_60 = (_NOW - timedelta(days=60, seconds=1)).isoformat()

    # Part 1 current: 5 odd values -> [100, 110, 117, 130, 140] -> median 117.0
    # Part 1 previous: 6 even values -> [90, 100, 110, 115, 130, 140] -> median (110+115)/2 = 112.5
    cur_wpms = [140, 100, 117, 130, 110]
    prev_wpms = [140, 90, 115, 100, 130, 110]
    marks = (
        [_mark(f"c-{i}", 1, cur_wpms[i], recorded_at=(at_30 if i == 0 else _CUR)) for i in range(5)]
        + [_mark(f"p-{i}", 1, prev_wpms[i], recorded_at=(at_60 if i == 0 else before_30 if i == 1 else _PREV)) for i in range(6)]
        + [_mark(f"stale-{i}", 2, 160, recorded_at=before_60) for i in range(5)]
    )
    sessions = [_session(m["session_id"]) for m in marks]

    out, _ = await _call(_FakeDB(marks, sessions))
    by_part = {p.part: p for p in out.parts}
    assert by_part[1].current is not None
    assert by_part[1].current.sample_count == 5
    assert by_part[1].current.median_wpm == 117.0
    assert by_part[1].previous is not None
    assert by_part[1].previous.sample_count == 6
    assert by_part[1].previous.median_wpm == 112.5
    assert by_part[2].previous is None


@pytest.mark.asyncio
async def test_page_five_full_sets_previous_none_and_logs(caplog):
    # Simulate _MAX_MARKS_PAGES (5) * _MARKS_PAGE_SIZE full rows using monkeypatched page size.
    marks = (
        [_mark(f"cur-{i}", 1, 125.0, recorded_at=_CUR) for i in range(5)]
        + [_mark(f"prev-{i}", 1, 105.0, recorded_at=_PREV) for i in range(5)]
    )
    sessions = [_session(m["session_id"]) for m in marks]

    with patch.object(mod, "_MARKS_PAGE_SIZE", 2), \
         caplog.at_level(logging.WARNING, logger=mod.logger.name):
        out, _ = await _call(_FakeDB(marks, sessions))

    by_part = {p.part: p for p in out.parts}
    assert by_part[1].current is not None
    assert by_part[1].current.sample_count == 5
    assert by_part[1].current.median_wpm == 125.0
    assert all(p.previous is None for p in out.parts)
    assert any("truncated" in rec.message for rec in caplog.records)


def test_fetch_marks_keeps_two_arg_default_signature_and_http_route_works():
    from fastapi.testclient import TestClient
    from services.activation_gate import require_active_learner

    # OpenAPI schema contains /api/speaking/pace-trend
    schema_paths = app.openapi()["paths"]
    assert "/api/speaking/pace-trend" in schema_paths
    assert "get" in schema_paths["/api/speaking/pace-trend"]

    # _fetch_marks still accepts 2 positional args cleanly
    db = _FakeDB([], [])
    with patch.object(mod, "supabase_admin", db):
        assert mod._fetch_marks("u-1", _CUR) == []

    client = TestClient(app)
    assert client.get("/api/speaking/pace-trend").status_code in (401, 403)

    marks = [_mark(f"s-{i}", 2, 130 + i) for i in range(5)]
    sessions = [_session(f"s-{i}") for i in range(5)]
    db2 = _FakeDB(marks, sessions)

    async def _auth(_hdr):
        return {"id": "u-1"}

    async def _active():
        return None

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return _NOW if tz is not None else _NOW.replace(tzinfo=None)

    app.dependency_overrides[require_active_learner] = _active
    try:
        with patch.object(mod, "supabase_admin", db2), \
             patch.object(mod, "get_supabase_user", side_effect=_auth), \
             patch.object(mod, "datetime", _FixedDatetime):
            res_ok = client.get(
                "/api/speaking/pace-trend",
                headers={"Authorization": "Bearer test-token"},
            )
    finally:
        app.dependency_overrides.pop(require_active_learner, None)

    assert res_ok.status_code == 200
    assert res_ok.headers["cache-control"] == "private, no-store"
    body = res_ok.json()
    p2 = next(p for p in body["parts"] if p["part"] == 2)
    assert p2["current"]["sample_count"] == 5
    assert p2["current"]["median_wpm"] == 132.0


# ── SPK-FLUENCY-DEGENERATE-1 (mục 282): mark cũ mang số vô lý bị loại ──────────


def test_valid_wpm_ceiling_is_330():
    assert mod._valid_wpm(330) == 330.0
    assert mod._valid_wpm(330.0) == 330.0
    assert mod._valid_wpm(331) is None
    assert mod._valid_wpm(float("nan")) is None


@pytest.mark.asyncio
async def test_an_old_mark_with_an_impossible_speed_is_left_out_of_the_trend():
    marks = [_mark(f"ok-{i}", 1, 120 + i) for i in range(5)] + [_mark("broken", 1, 3000.0)]
    sessions = [_session(m["session_id"]) for m in marks]
    out, _ = await _call(_FakeDB(marks, sessions))
    by_part = {p.part: p for p in out.parts}
    assert by_part[1].current is not None
    assert by_part[1].current.sample_count == 5
    assert by_part[1].current.median_wpm == 122.0
