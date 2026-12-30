"""
Tests for GET /admin/flashcards/stats and its unified keyset-paged aggregator.

Pattern mirrors tests/test_health.py: the helper is pure given a stubbed
`supabase_admin`, so we monkeypatch `routers.admin.supabase_admin` to a
fake PostgREST-shaped client that supports `.gte`, `.lte`, `.gt`, `.or_`,
`.order`, `.in_`, and `.limit` for keyset pagination.

The route handler itself is tested by patching `require_admin` to either
let through or raise 403 — that decouples the auth path from the
aggregation logic.
"""

import asyncio
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest
from fastapi import HTTPException

from routers import admin as admin_module


def _run(coro):
    """Fresh loop per call — sibling tests using TestClient close the shared
    one and leave `asyncio.get_event_loop()` dangling."""
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


def _today_iso() -> str:
    return datetime.now(timezone.utc).date().isoformat()


def _recent_ts(hours_ago: int = 1) -> str:
    return (datetime.now(timezone.utc) - timedelta(hours=hours_ago)).isoformat()


def _parse_keyset_or(expr: str):
    """Parse `<col>.gt.<val>,and(<col>.eq.<val>,id.gt.<id>)`."""
    m = re.fullmatch(
        r"([a-z_]+)\.gt\.([^,]+),and\(\1\.eq\.([^,]+),id\.gt\.([^)]+)\)",
        expr,
    )
    if not m:
        raise AssertionError(f"Unexpected .or_() expression: {expr}")
    col, gt_val, eq_val, eq_id = m.groups()
    assert gt_val == eq_val
    return col, gt_val, eq_id


# ── Stub Supabase client ─────────────────────────────────────────────────────


class _StubBuilder:
    """Chainable PostgREST-shaped builder supporting keyset pagination."""

    def __init__(self, client: "_StubClient", table: str):
        self._client = client
        self._table = table
        self._filters = []
        self._orders: list[str] = []
        self._limit: int | None = None

    def select(self, *_a, **_k):
        return self

    def gte(self, col, val):
        self._filters.append(lambda r, c=col, v=val: str(r.get(c) or "") >= str(v))
        return self

    def lte(self, col, val):
        self._filters.append(lambda r, c=col, v=val: str(r.get(c) or "") <= str(v))
        return self

    def gt(self, col, val):
        self._filters.append(lambda r, c=col, v=val: str(r.get(c) or "") > str(v))
        return self

    def or_(self, expr: str):
        col, ts_val, id_val = _parse_keyset_or(expr)
        self._filters.append(
            lambda r, c=col, t=ts_val, i=id_val: (
                str(r.get(c) or "") > t
                or (str(r.get(c) or "") == t and str(r.get("id") or "") > i)
            )
        )
        return self

    def in_(self, col, values):
        allowed = set(values)
        self._filters.append(lambda r, c=col, a=allowed: r.get(c) in a)
        return self

    def order(self, col):
        self._orders.append(col)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        call_num = self._client.calls.get(self._table, 0) + 1
        self._client.calls[self._table] = call_num

        hook = self._client.errors.get(self._table)
        if callable(hook):
            exc = hook(call_num)
            if exc is not None:
                raise exc
        elif hook is not None and (hook is True or hook == call_num):
            raise RuntimeError(f"Simulated failure on {self._table} call {call_num}")

        data, count = self._client.responses.get(self._table, ([], 0))
        rows = [dict(r) for r in data] if data else []
        for pred in self._filters:
            rows = [r for r in rows if pred(r)]
        if self._orders:
            rows.sort(key=lambda r: tuple(str(r.get(c) or "") for c in self._orders))
        if self._limit == 0:
            rows = []
        elif self._limit is not None:
            rows = rows[: self._limit]

        class _R:
            pass
        r = _R()
        r.data = rows
        r.count = count
        return r


class _StubClient:
    def __init__(self, responses: dict, errors: dict | None = None):
        self.responses = responses
        self.errors = errors or {}
        self.calls: dict[str, int] = {}

    def table(self, name: str):
        return _StubBuilder(self, name)


def _install_stub(monkeypatch, responses: dict, errors: dict | None = None) -> _StubClient:
    client = _StubClient(responses, errors=errors)
    monkeypatch.setattr(admin_module, "supabase_admin", client)
    return client


# ── Auth: admin-only ─────────────────────────────────────────────────────────


def test_admin_only_access(monkeypatch):
    """require_admin raising 403 must propagate; the aggregator must not run."""
    async def _deny(_authz):
        raise HTTPException(403, "Bạn không có quyền truy cập trang này")

    monkeypatch.setattr(admin_module, "require_admin", _deny)
    client = _install_stub(monkeypatch, {})

    with pytest.raises(HTTPException) as exc_info:
        _run(admin_module.admin_flashcard_stats(days=30, authorization="Bearer x"))
    assert exc_info.value.status_code == 403
    assert client.calls == {}


def _allow_admin(monkeypatch):
    async def _ok(_authz):
        return {"id": "admin-uuid"}

    monkeypatch.setattr(admin_module, "require_admin", _ok)


# ── Full structure ───────────────────────────────────────────────────────────


def test_returns_full_stats_structure(monkeypatch):
    _allow_admin(monkeypatch)
    _install_stub(monkeypatch, {
        "flashcard_stacks":     ([], 5),
        "flashcard_cards":      ([], 42),
        "flashcard_reviews": (
            [
                {"id": "r1", "user_id": "u1", "review_count": 10, "ease_factor": 2.5, "interval_days": 35, "lapse_count": 0},
                {"id": "r2", "user_id": "u2", "review_count":  4, "ease_factor": 2.0, "interval_days":  3, "lapse_count": 1},
                {"id": "r3", "user_id": "u1", "review_count":  6, "ease_factor": 2.5, "interval_days":  1, "lapse_count": 0},
            ],
            None,
        ),
        "flashcard_review_log": (
            [
                {"id": "l1", "user_id": "u1", "vocabulary_id": "v1", "rating": "good",  "reviewed_at": _recent_ts(1)},
                {"id": "l2", "user_id": "u1", "vocabulary_id": "v1", "rating": "easy",  "reviewed_at": _recent_ts(2)},
                {"id": "l3", "user_id": "u2", "vocabulary_id": "v2", "rating": "again", "reviewed_at": _recent_ts(3)},
                {"id": "l4", "user_id": "u2", "vocabulary_id": "v3", "rating": "hard",  "reviewed_at": _recent_ts(4)},
            ],
            None,
        ),
        "user_vocabulary": (
            [{"id": "v1", "headword": "mitigate"}, {"id": "v2", "headword": "elucidate"}, {"id": "v3", "headword": "obfuscate"}],
            None,
        ),
    })

    out = _run(admin_module.admin_flashcard_stats(days=30, authorization="Bearer x"))

    assert set(out["stats"].keys()) == {"activity", "srs_health", "engagement", "timeseries"}
    assert out["period_days"] == 30
    assert out["computed_at"]
    assert out["partial"] == []

    activity = out["stats"]["activity"]
    assert activity["total_manual_stacks"] == 5
    assert activity["total_cards_in_manual_stacks"] == 42
    assert activity["total_active_users"] == 2  # u1 + u2
    assert activity["total_reviews_all_time"] == 20  # 10+4+6


def test_handles_empty_data(monkeypatch):
    """No flashcard data anywhere → every aggregator returns zeros without raising."""
    _allow_admin(monkeypatch)
    _install_stub(monkeypatch, {
        "flashcard_stacks":     ([], 0),
        "flashcard_cards":      ([], 0),
        "flashcard_reviews":    ([], None),
        "flashcard_review_log": ([], None),
        "user_vocabulary":      ([], None),
    })

    out = _run(admin_module.admin_flashcard_stats(days=30, authorization="Bearer x"))

    assert out["partial"] == []
    assert out["stats"]["activity"]["total_active_users"] == 0
    assert out["stats"]["activity"]["total_reviews_all_time"] == 0
    assert out["stats"]["srs_health"]["rating_total_count"] == 0
    assert out["stats"]["srs_health"]["avg_ease_factor"] == 0.0
    assert out["stats"]["srs_health"]["cards_mastered_30plus_days"] == 0
    assert out["stats"]["srs_health"]["cards_with_lapses"] == 0
    assert out["stats"]["engagement"]["top_reviewed_words"] == []
    # All four buckets present and zero.
    assert out["stats"]["srs_health"]["rating_distribution_percent"] == {
        "again": 0.0, "hard": 0.0, "good": 0.0, "easy": 0.0,
    }


# ── Rating distribution ──────────────────────────────────────────────────────


def test_rating_distribution_sums_to_100(monkeypatch):
    """Even when individual rounding causes drift (e.g. 3 evenly-split items
    each rounding to 33.3%), the helper must absorb the residual into the
    largest bucket so the four percentages sum to exactly 100.0."""
    _allow_admin(monkeypatch)
    # 3 ratings — each individually = 33.333%, sum of round-to-1dp = 99.9.
    _install_stub(monkeypatch, {
        "flashcard_stacks":     ([], 0),
        "flashcard_cards":      ([], 0),
        "flashcard_reviews":    ([], None),
        "flashcard_review_log": (
            [
                {"id": "l1", "rating": "again", "reviewed_at": _recent_ts(1)},
                {"id": "l2", "rating": "good",  "reviewed_at": _recent_ts(2)},
                {"id": "l3", "rating": "easy",  "reviewed_at": _recent_ts(3)},
            ],
            None,
        ),
    })
    out = admin_module._fc_compute_all(
        (datetime.now(timezone.utc) - timedelta(days=7)).isoformat(),
        days=7,
    )
    assert out["partial"] == []
    rd = out["stats"]["srs_health"]["rating_distribution_percent"]
    assert set(rd.keys()) == {"again", "hard", "good", "easy"}
    total = round(sum(rd.values()), 1)
    assert total == 100.0, f"distribution sums to {total}, not 100.0: {rd}"


# ── Timeseries: missing-day fill ─────────────────────────────────────────────


def test_timeseries_fills_missing_days(monkeypatch):
    """A 7-day window with reviews only on today and 3 days ago must still
    return 8 entries (today + previous 7), with `reviews=0` on quiet days."""
    _allow_admin(monkeypatch)
    now_utc = datetime.now(timezone.utc)
    from services.study_day import VN_TZ, vn_now
    vn_today_start = vn_now(now_utc).astimezone(VN_TZ).replace(hour=0, minute=0, second=0, microsecond=0)
    today = vn_today_start.date()
    three_days_ago = (today - timedelta(days=3)).isoformat()
    today_str = today.isoformat()

    _install_stub(monkeypatch, {
        "flashcard_stacks":     ([], 0),
        "flashcard_cards":      ([], 0),
        "flashcard_reviews":    ([], None),
        "flashcard_review_log": (
            [
                {"id": "l1", "reviewed_at": vn_today_start.astimezone(timezone.utc).isoformat()},
                {"id": "l2", "reviewed_at": now_utc.isoformat()},
                {"id": "l3", "reviewed_at": three_days_ago + "T08:00:00+00:00"},
            ],
            None,
        ),
    })

    out = admin_module._fc_compute_all(
        (datetime.now(timezone.utc) - timedelta(days=7)).isoformat(),
        days=7,
    )
    assert out["partial"] == []
    series = out["stats"]["timeseries"]
    # `range(days, -1, -1)` yields days+1 entries (inclusive of both ends).
    assert len(series) == 8
    by_date = {d["date"]: d["reviews"] for d in series}
    assert by_date[today_str] == 2
    assert by_date[three_days_ago] == 1
    # At least one of the other days must be 0 (proves missing-day fill).
    quiet_days = [d for d, n in by_date.items()
                  if d not in (today_str, three_days_ago)]
    assert quiet_days, "expected quiet days in the window"
    assert all(by_date[d] == 0 for d in quiet_days)


# ── Period-days param ────────────────────────────────────────────────────────


def test_period_days_flows_into_cutoff(monkeypatch):
    """?days=7 must produce a cutoff_iso roughly 7 days before now and feed
    it together with a single frozen snapshot_to into flashcard_review_log.

    This pins a regression where the route handler computed `days=30`
    statically regardless of the query param.
    """
    _allow_admin(monkeypatch)

    captured = {"cutoff_iso": None, "snapshot_to": None}

    class _CapturingBuilder(_StubBuilder):
        def gte(self, col, value):
            if self._table == "flashcard_review_log":
                captured["cutoff_iso"] = value
            return super().gte(col, value)

        def lte(self, col, value):
            if self._table == "flashcard_review_log":
                captured["snapshot_to"] = value
            return super().lte(col, value)

    class _CapturingClient(_StubClient):
        def table(self, name):
            return _CapturingBuilder(self, name)

    monkeypatch.setattr(admin_module, "supabase_admin", _CapturingClient({
        "flashcard_stacks":     ([], 0),
        "flashcard_cards":      ([], 0),
        "flashcard_reviews":    ([], None),
        "flashcard_review_log": ([], None),
        "user_vocabulary":      ([], None),
    }))

    out = _run(admin_module.admin_flashcard_stats(days=7, authorization="Bearer x"))
    assert out["period_days"] == 7
    assert captured["snapshot_to"] == out["computed_at"]

    from datetime import time as _time
    from services.study_day import VN_TZ, vn_today

    assert captured["cutoff_iso"] is not None, "expected a gte('reviewed_at', cutoff) call"
    cutoff_dt = datetime.fromisoformat(captured["cutoff_iso"])
    assert cutoff_dt.utcoffset() == timedelta(0)
    expected_cutoff_utc = datetime.combine(
        vn_today() - timedelta(days=7), _time.min, tzinfo=VN_TZ
    ).astimezone(timezone.utc)
    assert cutoff_dt == expected_cutoff_utc, (
        f"cutoff was {cutoff_dt.isoformat()}, expected VN midnight {expected_cutoff_utc.isoformat()}"
    )


# ── Keyset pagination & per-source partial failures (155) ────────────────────


def test_keyset_pagination_2500_rows_across_3_pages(monkeypatch):
    """2,500 rows on both tables span 3 pages (1000+1000+500) with exact sums."""
    _allow_admin(monkeypatch)
    now_utc = datetime.now(timezone.utc)
    ts_shared = (now_utc - timedelta(hours=1)).isoformat()
    ts_prev = (now_utc - timedelta(days=1, hours=1)).isoformat()

    review_rows = [
        {
            "id": f"rev-{i:04d}",
            "user_id": f"u-{i % 10}",
            "review_count": 2,
            "ease_factor": 2.5 if i % 2 == 0 else 1.5,
            "interval_days": 35 if i % 5 == 0 else 10,
            "lapse_count": 1 if i % 4 == 0 else 0,
        }
        for i in range(2500)
    ]
    # Deliberately share identical reviewed_at timestamps to exercise tie-breaking on id.
    log_rows = [
        {
            "id": f"log-{i:04d}",
            "user_id": f"u-{i % 25}",
            "vocabulary_id": "v1" if i < 1500 else "v2",
            "rating": ("again", "hard", "good", "easy")[i % 4],
            "reviewed_at": ts_shared if i < 1500 else ts_prev,
        }
        for i in range(2500)
    ]

    client = _install_stub(monkeypatch, {
        "flashcard_stacks":     ([], 7),
        "flashcard_cards":      ([], 99),
        "flashcard_reviews":    (review_rows, None),
        "flashcard_review_log": (log_rows, None),
        "user_vocabulary":      ([{"id": "v1", "headword": "mitigate"}, {"id": "v2", "headword": "elucidate"}], None),
    })

    out = _run(admin_module.admin_flashcard_stats(days=7, authorization="Bearer x"))

    assert out["partial"] == []
    assert client.calls["flashcard_reviews"] == 3
    assert client.calls["flashcard_review_log"] == 3
    assert out["stats"]["activity"] == {
        "total_manual_stacks": 7,
        "total_cards_in_manual_stacks": 99,
        "total_active_users": 10,
        "total_reviews_all_time": 5000,
    }
    assert out["stats"]["srs_health"] == {
        "rating_distribution_percent": {"again": 25.0, "hard": 25.0, "good": 25.0, "easy": 25.0},
        "rating_total_count": 2500,
        "avg_ease_factor": 2.0,
        "cards_mastered_30plus_days": 500,
        "cards_with_lapses": 625,
    }
    assert sum(point["reviews"] for point in out["stats"]["timeseries"]) == 2500
    assert out["stats"]["engagement"]["top_reviewed_words"] == [
        {"headword": "mitigate", "headword_lookup_failed": False, "review_count": 1500},
        {"headword": "elucidate", "headword_lookup_failed": False, "review_count": 1000},
    ]


def test_review_log_page_error_marks_partial_and_nulls_only_review_log_fields(monkeypatch):
    """If page 2 of flashcard_review_log fails, discard partial rows and null only review_log fields."""
    _allow_admin(monkeypatch)
    ts = _recent_ts(1)
    log_rows = [
        {"id": f"log-{i:04d}", "user_id": "u1", "vocabulary_id": "v1", "rating": "good", "reviewed_at": ts}
        for i in range(1500)
    ]

    _install_stub(
        monkeypatch,
        {
            "flashcard_stacks":     ([], 5),
            "flashcard_cards":      ([], 42),
            "flashcard_reviews":    ([{"id": "r1", "user_id": "u1", "review_count": 8, "ease_factor": 2.5, "interval_days": 40, "lapse_count": 1}], None),
            "flashcard_review_log": (log_rows, None),
            "user_vocabulary":      ([{"id": "v1", "headword": "mitigate"}], None),
        },
        errors={"flashcard_review_log": 2},
    )

    out = _run(admin_module.admin_flashcard_stats(days=30, authorization="Bearer x"))

    assert out["partial"] == ["review_log"]
    assert out["stats"]["activity"] == {
        "total_manual_stacks": 5,
        "total_cards_in_manual_stacks": 42,
        "total_active_users": 1,
        "total_reviews_all_time": 8,
    }
    assert out["stats"]["srs_health"] == {
        "rating_distribution_percent": None,
        "rating_total_count": None,
        "avg_ease_factor": 2.5,
        "cards_mastered_30plus_days": 1,
        "cards_with_lapses": 1,
    }
    assert out["stats"]["engagement"] == {
        "avg_reviews_per_user_last_7_days": None,
        "avg_dau_last_30_days": None,
        "top_reviewed_words": None,
        "headword_lookup_failed": False,
    }
    assert out["stats"]["timeseries"] is None


def test_reviews_source_error_keeps_review_log_and_counts_intact(monkeypatch):
    """If flashcard_reviews fails, review_log + stack/card counts stay real."""
    _allow_admin(monkeypatch)
    ts = _recent_ts(1)
    _install_stub(
        monkeypatch,
        {
            "flashcard_stacks":     ([], 3),
            "flashcard_cards":      ([], 19),
            "flashcard_reviews":    ([{"id": "r1", "user_id": "u1", "review_count": 99, "ease_factor": 2.8, "interval_days": 60, "lapse_count": 2}], None),
            "flashcard_review_log": (
                [
                    {"id": "l1", "user_id": "u1", "vocabulary_id": "v1", "rating": "good", "reviewed_at": ts},
                    {"id": "l2", "user_id": "u2", "vocabulary_id": "v1", "rating": "easy", "reviewed_at": ts},
                ],
                None,
            ),
            "user_vocabulary": ([{"id": "v1", "headword": "sustain"}], None),
        },
        errors={"flashcard_reviews": True},
    )

    out = _run(admin_module.admin_flashcard_stats(days=30, authorization="Bearer x"))

    assert out["partial"] == ["reviews"]
    assert out["stats"]["activity"] == {
        "total_manual_stacks": 3,
        "total_cards_in_manual_stacks": 19,
        "total_active_users": None,
        "total_reviews_all_time": None,
    }
    assert out["stats"]["srs_health"] == {
        "rating_distribution_percent": {"again": 0.0, "hard": 0.0, "good": 50.0, "easy": 50.0},
        "rating_total_count": 2,
        "avg_ease_factor": None,
        "cards_mastered_30plus_days": None,
        "cards_with_lapses": None,
    }
    assert out["stats"]["engagement"]["top_reviewed_words"] == [
        {"headword": "sustain", "headword_lookup_failed": False, "review_count": 2},
    ]
    assert sum(p["reviews"] for p in out["stats"]["timeseries"]) == 2


def test_stalled_cursor_marks_source_partial(monkeypatch):
    """A page returning rows without advancing the cursor must fail as partial, never loop."""
    _allow_admin(monkeypatch)
    same_row = {"id": "rev-dup", "user_id": "u1", "review_count": 1, "ease_factor": 2.5, "interval_days": 5, "lapse_count": 0}

    class _StallingBuilder(_StubBuilder):
        def execute(self):
            if self._table == "flashcard_reviews":
                class _R:
                    data = [dict(same_row) for _ in range(admin_module._FC_PAGE_SIZE)]
                    count = None
                return _R()
            return super().execute()

    class _StallingClient(_StubClient):
        def table(self, name):
            return _StallingBuilder(self, name)

    monkeypatch.setattr(admin_module, "supabase_admin", _StallingClient({
        "flashcard_stacks":     ([], 2),
        "flashcard_cards":      ([], 10),
        "flashcard_reviews":    ([], None),
        "flashcard_review_log": ([], None),
        "user_vocabulary":      ([], None),
    }))

    out = _run(admin_module.admin_flashcard_stats(days=30, authorization="Bearer x"))

    assert out["partial"] == ["reviews"]
    assert out["stats"]["activity"]["total_active_users"] is None
    assert out["stats"]["activity"]["total_manual_stacks"] == 2
    assert out["stats"]["activity"]["total_cards_in_manual_stacks"] == 10
    assert out["stats"]["srs_health"]["avg_ease_factor"] is None
    assert out["stats"]["srs_health"]["rating_total_count"] == 0


def test_stacks_count_error_isolated(monkeypatch):
    _allow_admin(monkeypatch)
    _install_stub(
        monkeypatch,
        {
            "flashcard_stacks":     ([], 5),
            "flashcard_cards":      ([], 42),
            "flashcard_reviews":    ([{"id": "r1", "user_id": "u1", "review_count": 3, "ease_factor": 2.5, "interval_days": 10, "lapse_count": 0}], None),
            "flashcard_review_log": ([], None),
            "user_vocabulary":      ([], None),
        },
        errors={"flashcard_stacks": True},
    )

    out = _run(admin_module.admin_flashcard_stats(days=30, authorization="Bearer x"))

    assert out["partial"] == ["stacks_count"]
    assert out["stats"]["activity"] == {
        "total_manual_stacks": None,
        "total_cards_in_manual_stacks": 42,
        "total_active_users": 1,
        "total_reviews_all_time": 3,
    }
