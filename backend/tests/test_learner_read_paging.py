"""LEARNER-READ-PAGING-1 (D-212): unit and route tests for >1000-row PostgREST pagination."""

from __future__ import annotations

import asyncio
import logging
from types import SimpleNamespace

import pytest
from fastapi import Response

from routers import auth as auth_router
from routers import grammar as grammar_router
from routers import listening as listening_router
from services import grammar_weak_areas
from services.supabase_paging import fetch_all


class _PagedTable:
    """In-memory PostgREST table simulator that enforces a 1,000-row cap per query."""

    POSTGREST_CAP = 1000

    def __init__(self, rows: list[dict], *, recorded_orders: list[list[tuple[str, bool]]] | None = None):
        self._rows = list(rows)
        self._recorded_orders = recorded_orders
        self.range_calls: list[tuple[int, int]] = []
        self._reset_query()

    def _reset_query(self):
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._eq: list[tuple[str, object]] = []
        self._gte: list[tuple[str, str]] = []
        self._in: list[tuple[str, set]] = []
        self._is_null: list[str] = []

    def select(self, *_cols, **_kwargs):
        return _PagedQuery(self)


class _PagedQuery:
    def __init__(self, table: _PagedTable):
        self._table = table
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._eq: list[tuple[str, object]] = []
        self._gte: list[tuple[str, str]] = []
        self._in: list[tuple[str, set]] = []
        self._is_null: list[str] = []

    def eq(self, col: str, val: object):
        self._eq.append((col, val))
        return self

    def gte(self, col: str, val: str):
        self._gte.append((col, val))
        return self

    def in_(self, col: str, vals):
        self._in.append((col, set(vals)))
        return self

    def is_(self, col: str, val: str):
        if str(val).lower() == "null":
            self._is_null.append(col)
        return self

    def or_(self, *_args, **_kwargs):
        return self

    def order(self, col: str, *, desc: bool = False):
        self._orders.append((col, bool(desc)))
        return self

    def limit(self, n: int):
        self._limit = int(n)
        return self

    def range(self, start: int, end: int):
        self._range = (int(start), int(end))
        self._table.range_calls.append((int(start), int(end)))
        return self

    def execute(self):
        if self._table._recorded_orders is not None:
            self._table._recorded_orders.append(list(self._orders))
        rows = list(self._table._rows)
        for col, val in self._eq:
            rows = [r for r in rows if r.get(col) == val]
        for col, val in self._gte:
            rows = [r for r in rows if str(r.get(col) or "") >= val]
        for col, vals in self._in:
            rows = [r for r in rows if r.get(col) in vals]
        for col in self._is_null:
            rows = [r for r in rows if r.get(col) is None]
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r, c=col: str(r.get(c) or ""), reverse=desc)
        if self._range is not None:
            start, end = self._range
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        # PostgREST always caps a single response at 1,000 rows.
        rows = rows[: self._table.POSTGREST_CAP]
        return SimpleNamespace(data=rows, count=len(rows))


class _FakeDB:
    def __init__(self, tables: dict[str, _PagedTable]):
        self._tables = tables

    def table(self, name: str):
        return self._tables[name]


# ── Helper tests ──────────────────────────────────────────────────────────────


def test_fetch_all_pages_2500_rows_across_3_range_calls(caplog):
    orders: list[list[tuple[str, bool]]] = []
    tbl = _PagedTable(
        [{"id": f"r-{i:04d}", "created_at": "2026-12-01T00:00:00Z"} for i in range(2500)],
        recorded_orders=orders,
    )
    with caplog.at_level(logging.WARNING, logger="services.supabase_paging"):
        rows = fetch_all(lambda: tbl.select("id").order("created_at").order("id"))

    assert len(rows) == 2500
    assert rows[0]["id"] == "r-0000"
    assert rows[-1]["id"] == "r-2499"
    assert tbl.range_calls == [(0, 999), (1000, 1999), (2000, 2999)]
    assert all(("id", False) in o for o in orders)
    assert caplog.records == []


def test_fetch_all_exact_page_multiple_terminates_cleanly_without_warning(caplog):
    tbl = _PagedTable([{"id": f"r-{i:04d}"} for i in range(2000)])
    with caplog.at_level(logging.WARNING, logger="services.supabase_paging"):
        rows = fetch_all(lambda: tbl.select("id").order("id"), page=1000, max_pages=20)

    assert len(rows) == 2000
    assert tbl.range_calls == [(0, 999), (1000, 1999), (2000, 2999)]
    assert caplog.records == []


def test_fetch_all_caps_at_max_pages_and_logs_warning(caplog):
    tbl = _PagedTable([{"id": f"r-{i:04d}"} for i in range(3500)])
    with caplog.at_level(logging.WARNING, logger="services.supabase_paging"):
        rows = fetch_all(
            lambda: tbl.select("id").order("id"),
            page=1000,
            max_pages=2,
            label="unit_cap_test",
        )

    assert len(rows) == 2000
    assert tbl.range_calls == [(0, 999), (1000, 1999)]
    assert len(caplog.records) == 1
    msg = caplog.records[0].getMessage()
    assert "max_pages=2" in msg
    assert "rows=2000" in msg
    assert "label=unit_cap_test" in msg


def test_fetch_all_rejects_invalid_limits():
    with pytest.raises(ValueError):
        fetch_all(lambda: None, page=0)
    with pytest.raises(ValueError):
        fetch_all(lambda: None, max_pages=0)


# ── 1. Listening analytics (range=all, >1000 attempts) ────────────────────────


def test_listening_analytics_all_returns_over_1000_attempts_with_id_order(monkeypatch):
    orders: list[list[tuple[str, bool]]] = []
    attempts = [
        {
            "id": f"att-{i:04d}",
            "user_id": "u-1",
            "test_id": "t-1",
            "status": "submitted",
            "score": 8,
            "grading_details": [{"q_num": q, "is_correct": q <= 8} for q in range(1, 11)],
            "created_at": f"2026-11-{(i % 28) + 1:02d}T10:00:00+00:00",
            "submitted_at": f"2026-11-{(i % 28) + 1:02d}T10:30:00+00:00",
            "scoring_policy": "diagnostic",
            "result_summary": {},
        }
        for i in range(1250)
    ]
    att_tbl = _PagedTable(attempts, recorded_orders=orders)
    fake_db = _FakeDB({"listening_test_attempts": att_tbl})

    async def fake_auth(_authorization):
        return {"id": "u-1"}

    monkeypatch.setattr(listening_router, "_require_auth", fake_auth)
    monkeypatch.setattr(listening_router, "supabase_admin", fake_db)
    monkeypatch.setattr(listening_router, "_assisted_programme_attempt_ids", lambda _ids: set())
    monkeypatch.setattr(
        listening_router,
        "_rows_by_id",
        lambda *_args, **_kwargs: {"t-1": {"id": "t-1", "test_id": "LIS-1", "title": "T1", "test_type": "full"}},
    )

    out = asyncio.run(listening_router.get_listening_analytics(time_range="all", authorization="Bearer tok"))

    assert out["total_attempts"] == 1250
    assert out["by_mode"]["full"]["attempts_count"] == 1250
    assert att_tbl.range_calls == [(0, 999), (1000, 1999)]
    assert orders and orders[0] == [("created_at", True), ("id", True)]


# ── 2. Listening published tests list (user_count >1000) ──────────────────────


def test_list_published_listening_tests_counts_over_1000_user_attempts(monkeypatch):
    orders: list[list[tuple[str, bool]]] = []
    tests_tbl = _PagedTable([
        {
            "id": "t-1",
            "test_id": "LIS-1",
            "title": "Full Test 1",
            "test_type": "full",
            "status": "published",
            "is_public": True,
            "scoring_policy": "diagnostic",
            "exam_only": False,
            "full_audio_storage_path": "audio/full.mp3",
            "assembled_audio_storage_path": None,
            "section_count": 4,
            "question_count": 40,
            "band_target": 7.0,
            "accent_profile": [],
            "duration_seconds": 1800,
            "created_at": "2026-10-01T00:00:00+00:00",
            "metadata": {},
        }
    ])
    attempts = [
        {
            "id": f"att-{i:04d}",
            "user_id": "u-1",
            "test_id": "t-1",
            "status": "submitted",
            "score": 30,
            "grading_details": [],
            "submitted_at": "2026-12-01T10:00:00+00:00",
            "created_at": "2026-12-01T09:00:00+00:00",
            "resume_expires_at": None,
            "sitting_id": None,
            "class_assignment_item_id": None,
        }
        for i in range(1250)
    ]
    att_tbl = _PagedTable(attempts, recorded_orders=orders)
    fake_db = _FakeDB({
        "listening_public_practice_catalog": tests_tbl,
        "listening_test_attempts": att_tbl,
    })

    async def fake_auth(_authorization):
        return {"id": "u-1"}

    monkeypatch.setattr(listening_router, "_require_auth", fake_auth)
    monkeypatch.setattr(listening_router, "supabase_admin", fake_db)
    monkeypatch.setattr(listening_router, "_hidden_listening_ids", lambda _user: (set(), set()))
    monkeypatch.setattr(listening_router.cambridge_access_gate, "hidden_cambridge_ids", lambda *_a, **_kw: set())
    monkeypatch.setattr(listening_router, "select_reviewable_attempt_ids", lambda *_a, **_kw: set())
    monkeypatch.setattr(listening_router.test_data_visibility, "hide_for", lambda *_a, **_kw: False)

    out = asyncio.run(
        listening_router.list_published_listening_tests(
            test_type="full",
            limit=20,
            offset=0,
            authorization="Bearer tok",
        )
    )

    assert len(out["items"]) == 1
    assert out["items"][0]["user_attempt_count"] == 1250
    assert out["items"][0]["user_submitted_attempt_count"] == 1250
    assert att_tbl.range_calls == [(0, 999), (1000, 1999)]
    assert orders and orders[0] == [("created_at", False), ("id", False)]


# ── 3. Grammar dashboard & grammar_weak_areas (>1000 recommendations) ─────────


def test_grammar_dashboard_and_weak_areas_read_over_1000_recommendations(monkeypatch):
    orders: list[list[tuple[str, bool]]] = []
    # Use a real article slug from grammar_service so eligibility filtering keeps it.
    slug = next(iter(grammar_router.grammar_service.articles_by_slug))
    recent_ts = "2099-01-01T00:00:00+00:00"
    recs = [
        {
            "id": f"rec-{i:04d}",
            "user_id": "u-1",
            "session_id": f"s-{i:04d}",
            "response_id": f"resp-{i:04d}",
            "recommended_slug": slug,
            "recommended_title": "Test Article",
            "created_at": recent_ts,
        }
        for i in range(1250)
    ]
    rec_tbl = _PagedTable(recs, recorded_orders=orders)
    views_tbl = _PagedTable([])
    saved_tbl = _PagedTable([])
    fake_db = _FakeDB({
        "grammar_recommendations": rec_tbl,
        "article_views": views_tbl,
        "saved_articles": saved_tbl,
    })

    async def fake_user(_authorization):
        return {"id": "u-1"}

    monkeypatch.setattr(grammar_router, "get_supabase_user", fake_user)
    monkeypatch.setattr(grammar_router, "supabase_admin", fake_db)
    monkeypatch.setattr(grammar_weak_areas.kp_evidence, "get_recent_grammar_practice_events", lambda *_a, **_kw: [])

    out = asyncio.run(grammar_router.get_dashboard_data(authorization="Bearer tok"))

    assert out["grammar_focus_this_week"][0]["tag"] == slug
    assert out["grammar_focus_this_week"][0]["article_count"] == 1250
    assert out["weak_areas"][0]["tag"] == slug
    assert out["weak_areas"][0]["occurrence_count"] == 1250
    # Both recs_14 and recs_30 paged cleanly across 2 pages each with (created_at, id) ordering.
    assert rec_tbl.range_calls == [(0, 999), (1000, 1999), (0, 999), (1000, 1999)]
    assert all(o == [("created_at", False), ("id", False)] for o in orders)

    # Direct DB `else` branch of load_weak_areas_for_user (used by /home Today) also pages >1000 rows.
    direct_orders: list[list[tuple[str, bool]]] = []
    direct_tbl = _PagedTable(recs, recorded_orders=direct_orders)
    direct_db = _FakeDB({"grammar_recommendations": direct_tbl})
    areas, filtered = grammar_weak_areas.load_weak_areas_for_user(
        direct_db,
        "u-1",
        eligible_slugs=[slug],
    )
    assert len(filtered) == 1250
    assert areas[0]["tag"] == slug
    assert areas[0]["occurrence_count"] == 1250
    assert direct_tbl.range_calls == [(0, 999), (1000, 1999)]
    assert direct_orders and direct_orders[0] == [("created_at", False), ("id", False)]


# ── 4. Auth /profile (>1000 completed sessions) ───────────────────────────────


def test_auth_get_profile_reads_over_1000_sessions_for_total_and_avg_band(monkeypatch):
    orders: list[list[tuple[str, bool]]] = []
    users_tbl = _PagedTable([
        {
            "id": "u-1",
            "email": "learner@example.com",
            "display_name": "Learner",
            "role": "user",
            "is_active": True,
            "onboarding_completed": True,
            "created_at": "2026-01-01T00:00:00+00:00",
        }
    ])
    # First 1000 sessions have band 6.0; next 250 have band 8.0.
    # Truncated avg = 6.0; full avg = (6000 + 2000) / 1250 = 6.4 -> ielts_round(6.4) = 6.5.
    sessions = [
        {
            "id": f"sess-{i:04d}",
            "user_id": "u-1",
            "status": "completed",
            "overall_band": 6.0 if i < 1000 else 8.0,
            "started_at": f"2026-11-{(i % 28) + 1:02d}T10:00:00+00:00",
        }
        for i in range(1250)
    ]
    sess_tbl = _PagedTable(sessions, recorded_orders=orders)
    fake_db = _FakeDB({"users": users_tbl, "sessions": sess_tbl})

    async def fake_user(_authorization):
        return {"id": "u-1"}

    monkeypatch.setattr(auth_router, "get_supabase_user", fake_user)
    monkeypatch.setattr(auth_router, "supabase_admin", fake_db)

    out = asyncio.run(auth_router.get_profile(Response(), authorization="Bearer tok"))

    assert out["stats"]["total_sessions"] == 1250
    assert out["stats"]["avg_band"] == 6.5
    # Two independent paged passes: learner_speaking_summary (desc) + avg_band (asc).
    assert sess_tbl.range_calls == [(0, 999), (1000, 1999), (0, 999), (1000, 1999)]
    assert [("started_at", True), ("id", False)] in orders
    assert [("started_at", False), ("id", False)] in orders


def test_fetch_all_deduplicates_id_on_concurrent_insert_between_pages():
    table = _PagedTable([{"id": f"r-{i:04d}"} for i in range(1001)])
    builds = 0

    def build():
        nonlocal builds
        if builds == 1:
            # Simulate a newer row inserted before page 2 shifts descending offsets by +1.
            table._rows.append({"id": "r-9999"})
        builds += 1
        return table.select("id").order("id", desc=True)

    rows = fetch_all(build)
    ids = [r["id"] for r in rows]
    assert len(ids) == len(set(ids)) == 1001


def test_select_reviewable_latest_attempt_ids_batches_over_1000_captures(monkeypatch):
    from routers.listening import student_fulltest

    ids = [f"a-{i:04d}" for i in range(1001)]
    fake_db = _FakeDB({
        "web_explanation_objects": _PagedTable([{"listening_test_id": "t-1", "is_current": True}]),
        "mock_post_test_captures": _PagedTable([{"listening_attempt_id": aid} for aid in ids]),
        "listening_tests": _PagedTable([{"id": "t-1", "web_explanation_mode": "required"}]),
    })
    monkeypatch.setattr(listening_router, "supabase_admin", fake_db)
    candidates = [((i, i, i), {"id": aid}) for i, aid in enumerate(ids)]

    selected = student_fulltest._select_reviewable_latest_attempt_ids({"t-1": candidates})
    assert selected == {"t-1": ids[-1]}


def test_select_reviewable_latest_attempt_ids_pages_explanation_objects_past_1000_rows(monkeypatch):
    """Mục 1314 (D-1741): 28 tests x 40 explanation rows exceeds PostgREST's 1,000-row cap."""
    from routers.listening import student_fulltest

    tids = [f"t-{i:02d}" for i in range(28)]
    exp_orders: list[list[tuple[str, bool]]] = []
    exp_tbl = _PagedTable(
        [
            {"id": f"{tid}-{q:02d}", "listening_test_id": tid, "is_current": True}
            for tid in tids
            for q in range(1, 41)
        ],
        recorded_orders=exp_orders,
    )
    fake_db = _FakeDB({
        "web_explanation_objects": exp_tbl,
        "mock_post_test_captures": _PagedTable([]),
        "listening_tests": _PagedTable([{"id": tid, "web_explanation_mode": "required"} for tid in tids]),
    })
    monkeypatch.setattr(student_fulltest, "supabase_admin", fake_db)
    candidates = {tid: [((1.0, 1.0, i), {"id": f"a-{tid}"})] for i, tid in enumerate(tids)}

    selected = student_fulltest._select_reviewable_latest_attempt_ids(candidates)

    assert selected == {}
    assert exp_tbl.range_calls == [(0, 999), (1000, 1999)]
    assert exp_orders == [[("id", False)], [("id", False)]]


def test_select_reviewable_latest_attempt_ids_keeps_tests_without_explanations_reviewable(monkeypatch):
    """Mục 1314: tests without web_explanation_objects stay reviewable unchanged."""
    from routers.listening import student_fulltest

    fake_db = _FakeDB({
        "web_explanation_objects": _PagedTable([
            {"id": "t-exp-01", "listening_test_id": "t-exp", "is_current": True},
        ]),
        "mock_post_test_captures": _PagedTable([]),
        "listening_tests": _PagedTable([
            {"id": "t-exp", "web_explanation_mode": "required"},
            {"id": "t-no-exp", "web_explanation_mode": "required"},
        ]),
    })
    monkeypatch.setattr(student_fulltest, "supabase_admin", fake_db)
    candidates = {
        "t-exp": [((1.0, 1.0, 0), {"id": "a-exp"})],
        "t-no-exp": [((1.0, 1.0, 1), {"id": "a-no-exp"})],
    }

    selected = student_fulltest._select_reviewable_latest_attempt_ids(candidates)

    assert selected == {"t-no-exp": "a-no-exp"}
