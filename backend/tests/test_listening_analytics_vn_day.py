"""Regression tests for D-250 / TZ-LISTENING-ANALYTICS-VN-DAY-1 (#227):
`GET /api/listening/analytics` buckets `by_day` into the last 14 calendar days
in Asia/Ho_Chi_Minh (`study_day.vn_today` / `study_day.vn_day`) instead of UTC,
while preserving query cutoff, `by_mode`, `weakest_mode`, `completion`, and
response shape.

TESTPOLICY-0057: Behavioral tests using an in-memory `supabase_admin` fake and
exercising both `get_listening_analytics` and the HTTP `/analytics` route.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from typing import Any

from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import listening as listening_router
from services import study_day


class _FrozenDateTime(datetime):
    _fixed: datetime = datetime(2026, 12, 15, 23, 30, tzinfo=timezone.utc)

    @classmethod
    def now(cls, tz=None):
        if tz is not None:
            return cls._fixed.astimezone(tz)
        return cls._fixed.replace(tzinfo=None)


def _freeze_clock(monkeypatch, instant_utc: datetime) -> None:
    class _Clock(_FrozenDateTime):
        _fixed = instant_utc

    monkeypatch.setattr(listening_router, "datetime", _Clock)
    monkeypatch.setattr(study_day, "datetime", _Clock)


class _FakeRes:
    def __init__(self, data: list[dict[str, Any]], count: int | None = None):
        self.data = data
        self.count = len(data) if count is None else count


def _safe_parse_utc(value: Any) -> datetime | None:
    try:
        return study_day.parse_utc(value)
    except (ValueError, OverflowError):
        return None


class _FakeQuery:
    def __init__(self, canned: dict[str, list[dict[str, Any]]], table: str):
        self._canned = canned
        self._table = table
        self._filters: list[tuple[str, str, Any]] = []
        self._order_by: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self.columns: str | None = None

    def select(self, *args, **_kwargs):
        self.columns = args[0] if args else None
        return self

    def _project(self, rows: list[dict[str, Any]]) -> list[dict[str, Any]]:
        """PostgREST JSON-path columns (``alias:col->key``) return only that
        key, so a query that narrows a JSON column sees just what it asked for.
        Plain column lists keep the whole canned row, as before."""
        if not self.columns or "->" not in self.columns:
            return rows
        out = []
        for row in rows:
            projected: dict[str, Any] = {}
            for spec in (part.strip() for part in self.columns.split(",")):
                alias, _, path = spec.rpartition(":") if ":" in spec else ("", "", spec)
                column, *keys = path.split("->")
                value: Any = row.get(column)
                for key in keys:
                    value = value.get(key) if isinstance(value, dict) else None
                projected[alias or (keys[-1] if keys else column)] = value
            out.append(projected)
        return out

    def eq(self, col: str, val: Any):
        self._filters.append(("eq", col, val))
        return self

    def gte(self, col: str, val: Any):
        self._filters.append(("gte", col, val))
        return self

    def is_(self, col: str, val: Any):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col: str, vals: Any):
        self._filters.append(("in", col, set(vals)))
        return self

    def order(self, col: str, *, desc: bool = False):
        self._order_by.append((col, desc))
        return self

    def range(self, lo: int, hi: int):
        self._range = (lo, hi)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        rows = [dict(r) for r in self._canned.get(self._table, [])]
        for op, col, val in self._filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "in":
                rows = [r for r in rows if r.get(col) in val]
            elif op == "is":
                assert val == "null", val
                rows = [r for r in rows if r.get(col) is None]
            elif op == "gte":
                cutoff_dt = _safe_parse_utc(val)
                filtered: list[dict[str, Any]] = []
                for r in rows:
                    row_dt = _safe_parse_utc(r.get(col))
                    if cutoff_dt is not None and row_dt is not None:
                        if row_dt >= cutoff_dt:
                            filtered.append(r)
                rows = filtered

        for col, desc in reversed(self._order_by):
            rows.sort(
                key=lambda r: (
                    _safe_parse_utc(r.get(col))
                    or datetime.min.replace(tzinfo=timezone.utc)
                    if col == "created_at"
                    else str(r.get(col) or "")
                ),
                reverse=desc,
            )

        total = len(rows)
        if self._range is not None:
            lo, hi = self._range
            rows = rows[lo : hi + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        return _FakeRes(self._project(rows), count=total)


class _FakeSupabaseAdmin:
    def __init__(self, canned: dict[str, list[dict[str, Any]]]):
        self.canned = canned
        self.queries: list[_FakeQuery] = []

    def table(self, name: str) -> _FakeQuery:
        q = _FakeQuery(self.canned, name)
        self.queries.append(q)
        return q


def _tests_fixture() -> list[dict[str, Any]]:
    return [
        {"id": "t-mini", "test_id": "ILR-LIS-LSN-L01", "title": "Mini 01", "test_type": "mini"},
        {"id": "t-drill", "test_id": "ILR-LIS-DRL-01", "title": "Drill 01", "test_type": "drill"},
    ]


def _attempt(
    idx: int,
    created_at: Any,
    *,
    test_id: str = "t-mini",
    status: str = "submitted",
    score: int | None = 8,
    total: int = 10,
    user_id: str = "user-1",
) -> dict[str, Any]:
    return {
        "id": f"att-{idx}",
        "user_id": user_id,
        "test_id": test_id,
        "status": status,
        "score": score if status == "submitted" else None,
        "grading_details": [{"q_num": q + 1} for q in range(total)] if status == "submitted" else [],
        "created_at": created_at,
        "submitted_at": created_at if status == "submitted" else None,
    }


def _patch_env(monkeypatch, canned: dict[str, list[dict[str, Any]]], user_id: str = "user-1") -> _FakeSupabaseAdmin:
    fake_db = _FakeSupabaseAdmin(canned)
    monkeypatch.setattr(listening_router, "supabase_admin", fake_db)

    async def _fake_user(_authz):
        return {"id": user_id}

    monkeypatch.setattr(listening_router, "get_supabase_user", _fake_user)
    return fake_db


def test_by_day_early_morning_vn_splits_00_to_07_ict_correctly(monkeypatch):
    """now = 2026-12-15T23:30Z (06:30 16/12 VN):
    - last bucket is 2026-12-16 (`today` in VN, 14 buckets 2026-12-03..2026-12-16)
    - 2026-12-15T22:10Z (05:10 16/12 VN) -> 2026-12-16
    - 2026-12-15T16:30Z (23:30 15/12 VN) -> 2026-12-15
    - exact midnight VN boundary 16:59:59.999999Z vs 17:00:00Z splits cleanly.
    """
    _freeze_clock(monkeypatch, datetime(2026, 12, 15, 23, 30, tzinfo=timezone.utc))
    canned = {
        "listening_tests": _tests_fixture(),
        "listening_test_attempts": [
            _attempt(1, "2026-12-15T22:10:00Z", score=9, total=10),           # 05:10 16/12 VN -> 16/12
            _attempt(2, "2026-12-15T17:00:00Z", score=7, total=10),           # 00:00 16/12 VN -> 16/12
            _attempt(3, "2026-12-15T16:59:59.999999Z", score=6, total=10),    # 23:59:59.999999 15/12 VN -> 15/12
            _attempt(4, "2026-12-15T16:30:00Z", score=4, total=10),           # 23:30 15/12 VN -> 15/12
        ],
    }
    _patch_env(monkeypatch, canned)

    out = asyncio.run(
        listening_router.get_listening_analytics(time_range="30d", authorization="Bearer u1")
    )

    by_day = out["by_day"]
    assert len(by_day) == 14
    assert by_day[0]["date"] == "2026-12-03"
    assert by_day[-2] == {"date": "2026-12-15", "count": 2, "avg_score": 0.5}
    assert by_day[-1] == {"date": "2026-12-16", "count": 2, "avg_score": 0.8}
    assert sum(b["count"] for b in by_day[:-2]) == 0


def test_by_day_midday_vn_matches_same_calendar_date(monkeypatch):
    """Midday (now = 2026-12-15T08:00Z = 15:00 15/12 VN) keeps 2026-12-15 as today."""
    _freeze_clock(monkeypatch, datetime(2026, 12, 15, 8, 0, tzinfo=timezone.utc))
    canned = {
        "listening_tests": _tests_fixture(),
        "listening_test_attempts": [
            _attempt(1, "2026-12-15T06:00:00Z", score=8, total=10),
            _attempt(2, "2026-12-14T05:30:00+00:00", score=5, total=10),
        ],
    }
    _patch_env(monkeypatch, canned)

    out = asyncio.run(
        listening_router.get_listening_analytics(time_range="30d", authorization="Bearer u1")
    )

    by_day = out["by_day"]
    assert len(by_day) == 14
    assert by_day[0]["date"] == "2026-12-02"
    assert by_day[-2] == {"date": "2026-12-14", "count": 1, "avg_score": 0.5}
    assert by_day[-1] == {"date": "2026-12-15", "count": 1, "avg_score": 0.8}


def test_by_day_accepts_z_offset_and_microsecond_variants(monkeypatch):
    """created_at formatted with Z, +00:00, +07:00, and with/without microseconds
    all map into the exact Vietnam calendar day bucket.
    """
    _freeze_clock(monkeypatch, datetime(2026, 12, 15, 23, 30, tzinfo=timezone.utc))
    canned = {
        "listening_tests": _tests_fixture(),
        "listening_test_attempts": [
            _attempt(1, "2026-12-15T22:10:00Z", score=10, total=10),
            _attempt(2, "2026-12-15T22:15:00.123456Z", score=8, total=10),
            _attempt(3, "2026-12-15T22:20:00+00:00", score=6, total=10),
            _attempt(4, "2026-12-15T22:25:00.654321+00:00", score=8, total=10),
            _attempt(5, "2026-12-16T06:05:00+07:00", status="abandoned", score=None),
        ],
    }
    _patch_env(monkeypatch, canned)

    out = asyncio.run(
        listening_router.get_listening_analytics(time_range="all", authorization="Bearer u1")
    )

    by_day = out["by_day"]
    assert len(by_day) == 14
    # 5 attempts on 2026-12-16 VN (4 scored: 1.0, 0.8, 0.6, 0.8 -> avg 0.8; 1 abandoned counted in count)
    assert by_day[-1] == {"date": "2026-12-16", "count": 5, "avg_score": 0.8}


def test_by_day_skips_malformed_created_at_and_keeps_14_buckets(monkeypatch):
    """Malformed or missing created_at values are skipped safely without breaking
    the 14-bucket chart or valid rows.
    """
    _freeze_clock(monkeypatch, datetime(2026, 12, 15, 23, 30, tzinfo=timezone.utc))
    missing_key_row = _attempt(7, "2026-12-15T22:00:00Z", score=5, total=10)
    del missing_key_row["created_at"]

    canned = {
        "listening_tests": _tests_fixture(),
        "listening_test_attempts": [
            _attempt(1, "2026-12-15T22:10:00Z", score=9, total=10),
            _attempt(2, "not-a-timestamp", score=2, total=10),
            _attempt(3, "", score=2, total=10),
            _attempt(4, "   ", score=2, total=10),
            _attempt(5, None, score=2, total=10),
            _attempt(6, "2026-13-45T99:00:00Z", score=2, total=10),
            missing_key_row,
            _attempt(8, "0001-01-01T00:00:00+14:00", score=2, total=10),
        ],
    }
    _patch_env(monkeypatch, canned)

    out = asyncio.run(
        listening_router.get_listening_analytics(time_range="all", authorization="Bearer u1")
    )

    by_day = out["by_day"]
    assert len(by_day) == 14
    assert by_day[-1] == {"date": "2026-12-16", "count": 1, "avg_score": 0.9}
    assert sum(b["count"] for b in by_day[:-1]) == 0


def test_http_route_preserves_cutoff_and_response_shape(monkeypatch):
    """HTTP GET /api/listening/analytics?range=7d preserves rolling 7d instant
    cutoff (`now - 7d`) and full response shape while returning 14 VN-day buckets.
    """
    now = datetime(2026, 12, 15, 23, 30, tzinfo=timezone.utc)
    _freeze_clock(monkeypatch, now)
    canned = {
        "listening_tests": _tests_fixture(),
        "listening_test_attempts": [
            _attempt(1, "2026-12-15T22:10:00Z", test_id="t-mini", score=8, total=10),
            # Inside 7d rolling cutoff (2026-12-08T23:30Z): 2026-12-09T00:10Z -> 09/12 VN
            _attempt(2, "2026-12-09T00:10:00Z", test_id="t-drill", score=6, total=10),
            # Outside 7d rolling cutoff: 2026-12-08T20:00Z (< 2026-12-08T23:30Z) -> filtered by query gte
            _attempt(3, "2026-12-08T20:00:00Z", test_id="t-drill", score=1, total=10),
        ],
    }
    fake_db = _patch_env(monkeypatch, canned)

    app = FastAPI()
    app.include_router(listening_router.user_router)
    client = TestClient(app)

    resp = client.get(
        "/api/listening/analytics?range=7d",
        headers={"Authorization": "Bearer u1"},
    )
    assert resp.status_code == 200
    body = resp.json()

    assert set(body.keys()) == {
        "range",
        "total_attempts",
        "by_mode",
        "by_day",
        "recent_attempts",
        "weakest_mode",
        "by_question_type",
        "report_only",
    }
    assert body["range"] == "7d"
    assert body["total_attempts"] == 2
    assert len(body["by_day"]) == 14
    by_date = {row["date"]: row for row in body["by_day"]}
    assert by_date["2026-12-16"] == {"date": "2026-12-16", "count": 1, "avg_score": 0.8}
    assert by_date["2026-12-09"] == {"date": "2026-12-09", "count": 1, "avg_score": 0.6}
    assert by_date["2026-12-08"] == {"date": "2026-12-08", "count": 0, "avg_score": None}

    # Confirm exact cutoff filter sent to listening_test_attempts query is untouched (now - 7 days).
    attempt_queries = [q for q in fake_db.queries if q._table == "listening_test_attempts"]
    assert attempt_queries
    assert ("gte", "created_at", "2026-12-08T23:30:00+00:00") in attempt_queries[0]._filters
