"""Mục 1002 · D-1286 (Điểm 1b / kho 219): /admin/stats uses Vietnam day instants."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from routers.admin import users_stats
from services import study_day


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _FakeQuery:
    def __init__(self, rows):
        self._rows = list(rows)

    def select(self, *_a, **_k):
        return self

    def eq(self, *_a, **_k):
        return self

    def execute(self):
        return SimpleNamespace(data=list(self._rows))


class _FakeDB:
    def __init__(self, sessions):
        self._tables = {"sessions": sessions, "users": []}

    def table(self, name):
        return _FakeQuery(self._tables.get(name, []))


@pytest.mark.parametrize(
    "label,now_utc,sessions,expected_today,expected_week,expected_month",
    [
        (
            "06:30_VN_saturday",
            # Saturday 2026-12-26 06:30 VN (2026-12-25 23:30 UTC)
            datetime(2026, 12, 25, 23, 30, 0, tzinfo=timezone.utc),
            [
                # 2026-12-25 23:30 VN -> yesterday (same week & month)
                {"started_at": "2026-12-25T16:30:00+00:00", "tokens_used": 10, "status": "completed"},
                # 2026-12-26 00:30 VN (inside 00:00-07:00 VN) -> today
                {"started_at": "2026-12-25T17:30:00+00:00", "tokens_used": 10, "status": "completed"},
                # 2026-12-26 06:15 VN (inside 00:00-07:00 VN) -> today
                {"started_at": "2026-12-25T23:15:00+00:00", "tokens_used": 10, "status": "completed"},
            ],
            2,
            3,
            3,
        ),
        (
            "07:30_VN_saturday",
            # Saturday 2026-12-26 07:30 VN (2026-12-26 00:30 UTC)
            datetime(2026, 12, 26, 0, 30, 0, tzinfo=timezone.utc),
            [
                # 2026-12-25 23:59 VN -> yesterday
                {"started_at": "2026-12-25T16:59:00+00:00", "tokens_used": 10, "status": "completed"},
                # 2026-12-26 01:00 VN (inside 00:00-07:00 VN) -> today
                {"started_at": "2026-12-25T18:00:00+00:00", "tokens_used": 10, "status": "completed"},
                # 2026-12-26 06:50 VN (inside 00:00-07:00 VN) -> today
                {"started_at": "2026-12-25T23:50:00+00:00", "tokens_used": 10, "status": "completed"},
                # 2026-12-26 07:10 VN -> today
                {"started_at": "2026-12-26T00:10:00+00:00", "tokens_used": 10, "status": "completed"},
            ],
            3,
            4,
            4,
        ),
        (
            "month_boundary_2027_01_01_06_30_VN_friday",
            # Friday 2027-01-01 06:30 VN (2026-12-31 23:30 UTC); week started Mon 2026-12-28 00:00 VN
            datetime(2026, 12, 31, 23, 30, 0, tzinfo=timezone.utc),
            [
                # 2026-12-27 23:30 VN -> previous week & previous month
                {"started_at": "2026-12-27T16:30:00+00:00", "tokens_used": 10, "status": "completed"},
                # 2026-12-28 00:30 VN (inside 00:00-07:00 VN) -> this week, previous month
                {"started_at": "2026-12-27T17:30:00+00:00", "tokens_used": 10, "status": "completed"},
                # 2026-12-31 23:59 VN -> this week, previous month (NOT today, NOT Jan 2027)
                {"started_at": "2026-12-31T16:59:00+00:00", "tokens_used": 10, "status": "completed"},
                # 2027-01-01 00:10 VN (inside 00:00-07:00 VN) -> today, this week, Jan 2027
                {"started_at": "2026-12-31T17:10:00+00:00", "tokens_used": 10, "status": "completed"},
            ],
            1,
            3,
            1,
        ),
    ],
)
def test_admin_stats_counts_vn_day_week_month_by_utc_instant(
    monkeypatch,
    label,
    now_utc,
    sessions,
    expected_today,
    expected_week,
    expected_month,
):
    monkeypatch.setattr(users_stats, "require_admin", AsyncMock(return_value={"id": "adm"}))
    monkeypatch.setattr(users_stats, "supabase_admin", _FakeDB(sessions))
    monkeypatch.setattr(study_day, "vn_now", lambda _now=None: now_utc.astimezone(study_day.VN_TZ))

    out = _run(users_stats.get_stats(authorization="Bearer x"))
    assert out["sessions_today"] == expected_today, label
    assert out["sessions_week"] == expected_week, label
    assert out["sessions_month"] == expected_month, label
    assert out["sessions_total"] == len(sessions), label
