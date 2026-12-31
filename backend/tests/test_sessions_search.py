"""
Tests for the Phase 2.5 extension of GET /sessions.

The route still uses `supabase_admin` (with explicit `user_id` filter) so
RLS isn't tested here — the cross-user isolation is enforced by the
existing live RLS suite.  These tests pin the new query-building logic +
the dual-shape contract:

  - No new params  → bare list (legacy behaviour).
  - Any new param  → paginated dict.

The stubbed PostgREST builder records every chainable call so we can
assert the right columns / values were filtered + ordered.
"""

import asyncio
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))

import pytest

from routers import sessions as sessions_module


def _run(coro):
    """Fresh loop per call — TestClient closes the shared one mid-suite."""
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


# ── Recording stub Supabase client ───────────────────────────────────────────


class _RecordingBuilder:
    """Records every chainable call made by the route handler."""

    def __init__(self, recorder, data, count):
        self._rec = recorder
        self._data = data
        self._count = count

    def select(self, *args, **kwargs):
        self._rec["select"] = {"args": args, "kwargs": kwargs}
        return self

    def eq(self, col, val):
        self._rec.setdefault("eq", []).append((col, val))
        return self

    def neq(self, col, val):
        self._rec.setdefault("neq", []).append((col, val))
        return self

    def ilike(self, col, val):
        self._rec.setdefault("ilike", []).append((col, val))
        return self

    def gte(self, col, val):
        self._rec.setdefault("gte", []).append((col, val))
        return self

    def lt(self, col, val):
        self._rec.setdefault("lt", []).append((col, val))
        return self

    def lte(self, col, val):
        self._rec.setdefault("lte", []).append((col, val))
        return self

    def order(self, col, desc=False, nullsfirst=False, **_kw):
        self._rec.setdefault("order", []).append({
            "col": col, "desc": desc, "nullsfirst": nullsfirst,
        })
        return self

    def limit(self, n):
        self._rec["limit"] = n
        return self

    def range(self, start, end):
        self._rec["range"] = (start, end)
        return self

    def execute(self):
        class _R:
            pass
        r = _R()
        r.data = list(self._data) if self._data else []
        r.count = self._count
        return r


class _RecordingClient:
    def __init__(self, data, count, recorder):
        self._data = data
        self._count = count
        self._rec = recorder

    def table(self, _name):
        return _RecordingBuilder(self._rec, self._data, self._count)


def _patch(monkeypatch, *, data=None, count=None):
    rec: dict = {}

    async def _fake_user(_authz):
        return {"id": "user-uuid-test"}

    monkeypatch.setattr(sessions_module, "get_supabase_user", _fake_user)
    monkeypatch.setattr(
        sessions_module,
        "supabase_admin",
        _RecordingClient(data or [], count, rec),
    )
    return rec


def _call(authorization="Bearer x", **overrides):
    """Call list_sessions directly with explicit defaults for every Query
    parameter — calling the handler outside FastAPI bypasses default
    resolution, so we pass plain values here."""
    kwargs = dict(
        authorization=authorization,
        status=None, part=None, limit=20,
        search=None, sort="newest",
        date_from=None, date_to=None,
        page=None, page_size=20,
    )
    kwargs.update(overrides)
    return _run(sessions_module.list_sessions(**kwargs))


# ── Backwards-compatible (legacy) shape ──────────────────────────────────────


def test_legacy_no_params_returns_bare_list(monkeypatch):
    rec = _patch(monkeypatch, data=[{"id": "s1"}, {"id": "s2"}])
    out = _call()
    assert isinstance(out, list)
    assert len(out) == 2
    # No count="exact" — pagination wasn't requested.
    assert rec["select"]["kwargs"] == {}
    # Still sorted by started_at DESC.
    assert rec["order"][0] == {"col": "started_at", "desc": True, "nullsfirst": False}
    # Default limit=20.
    assert rec["limit"] == 20


def test_legacy_status_and_part_filters_still_work(monkeypatch):
    rec = _patch(monkeypatch, data=[])
    _call(status="completed", part=2)
    assert ("status", "completed") in rec["eq"]
    assert ("part", 2) in rec["eq"]


# ── New paginated shape ──────────────────────────────────────────────────────


def test_pagination_returns_dict_when_page_set(monkeypatch):
    rec = _patch(
        monkeypatch,
        data=[{"id": "s%d" % i} for i in range(10)],
        count=42,
    )
    out = _call(page=1)

    assert isinstance(out, dict)
    assert set(out.keys()) == {"sessions", "total", "page", "page_size", "total_pages"}
    assert out["total"] == 42
    assert out["page"] == 1
    assert out["page_size"] == 20
    # 42 / 20 = 3 pages (ceil).
    assert out["total_pages"] == 3
    # count="exact" was requested.
    assert rec["select"]["kwargs"] == {"count": "exact"}
    # Range computed correctly: page 1 → [0..19].
    assert rec["range"] == (0, 19)


def test_pagination_page2_offset(monkeypatch):
    rec = _patch(monkeypatch, data=[], count=42)
    _call(page=2, page_size=10)
    # Page 2, size 10 → range (10, 19).
    assert rec["range"] == (10, 19)


def test_search_uses_ilike_on_topic(monkeypatch):
    rec = _patch(monkeypatch, data=[], count=0)
    out = _call(search="  journey  ")
    assert isinstance(out, dict)  # search alone triggers paginated mode
    # Whitespace is trimmed; substring is wrapped with %.
    assert ("topic", "%journey%") in rec["ilike"]


def test_date_range_uses_started_at(monkeypatch):
    """Filter columns must match the real schema: sessions.started_at, not
    a non-existent created_at.

    D-238 / TZ-DATE-FILTER-VN-1 (đổi contract có chủ ý): ngày thuần YYYY-MM-DD
    dùng biên nửa mở [00:00:00+07:00, ngày kế 00:00:00+07:00) theo giờ Việt Nam
    thay vì gte/lte chuỗi ngày trần (00:00 UTC).
    """
    rec = _patch(monkeypatch, data=[], count=0)
    _call(date_from="2026-04-01", date_to="2026-04-30")
    assert ("started_at", "2026-04-01T00:00:00+07:00") in rec["gte"]
    assert ("started_at", "2026-05-01T00:00:00+07:00") in rec["lt"]
    assert "lte" not in rec


def test_date_range_preserves_full_datetime_and_rejects_invalid_with_400(monkeypatch):
    from fastapi import HTTPException

    rec = _patch(monkeypatch, data=[], count=0)
    _call(date_from="2026-04-01T08:00:00+07:00", date_to="2026-04-30T17:30:00Z")
    assert ("started_at", "2026-04-01T08:00:00+07:00") in rec["gte"]
    assert ("started_at", "2026-04-30T17:30:00Z") in rec["lte"]
    assert "lt" not in rec

    rec_basic = _patch(monkeypatch, data=[], count=0)
    _call(date_from="20260401T120000Z", date_to="20260430T120000Z")
    assert ("started_at", "20260401T120000Z") in rec_basic["gte"]
    assert ("started_at", "20260430T120000Z") in rec_basic["lte"]
    assert "lt" not in rec_basic

    rec_frac = _patch(monkeypatch, data=[], count=0)
    _call(date_from="20260401T120000.123456789Z", date_to="2026-04-30T12:00:00.123456789+07:00")
    assert ("started_at", "20260401T120000.123456789Z") in rec_frac["gte"]
    assert ("started_at", "2026-04-30T12:00:00.123456789+07:00") in rec_frac["lte"]

    for bad_from_val in (
        "2026/04/01",
        "2026-04-01T12:00:00+16:00",
        "2026-04-01T12:00:00+00:60",
        "20260401T120000.123456٧Z",
        "2026-04-01T12:00:00.123456٧Z",
    ):
        rec_bad = _patch(monkeypatch, data=[], count=0)
        with pytest.raises(HTTPException) as bad_from:
            _call(date_from=bad_from_val)
        assert bad_from.value.status_code == 400
        assert "date_from" in str(bad_from.value.detail)
        assert rec_bad == {}

    for bad_to_val in (
        "2026-02-29",
        "2026-04-01T12:00:00-16:00",
        "2026-04-01T12:00:00+00:60",
        "20260401T120000.123456٧Z",
        "2026-04-01T12:00:00.123456٧Z",
    ):
        rec_bad = _patch(monkeypatch, data=[], count=0)
        with pytest.raises(HTTPException) as bad_to:
            _call(date_to=bad_to_val)
        assert bad_to.value.status_code == 400
        assert "date_to" in str(bad_to.value.detail)
        assert rec_bad == {}


# ── Sort directions ──────────────────────────────────────────────────────────


@pytest.mark.parametrize("sort_value, expected_col, expected_desc", [
    ("newest",     "started_at",  True),
    ("oldest",     "started_at",  False),
    ("score_desc", "overall_band", True),
    ("score_asc",  "overall_band", False),
])
def test_sort_resolves_to_correct_column_and_direction(
    monkeypatch, sort_value, expected_col, expected_desc,
):
    """score_* sorts MUST use sessions.overall_band, not a non-existent
    band_score column."""
    rec = _patch(monkeypatch, data=[], count=0)
    _call(sort=sort_value)
    # ``id`` is only a tie-breaker (mục 842 / 1160); the first other column is the real sort.
    primary_idx = next(i for i, o in enumerate(rec["order"]) if o["col"] != "id")
    primary = rec["order"][primary_idx]
    tie_breaker = rec["order"][primary_idx + 1]
    assert primary["col"] == expected_col
    assert primary["desc"] is expected_desc
    assert primary["nullsfirst"] is False
    # Rows sharing a band or a start time must keep one order across pages.
    assert tie_breaker["col"] == "id"
    if sort_value in ("score_desc", "score_asc"):
        assert tie_breaker["desc"] is False
    else:
        assert tie_breaker["desc"] is expected_desc


def test_sort_non_default_triggers_pagination_shape(monkeypatch):
    """Even without `page=`, a non-default sort opts in to the paginated
    response shape so the UI can render page controls if it wants to."""
    _patch(monkeypatch, data=[], count=0)
    out = _call(sort="score_desc")
    assert isinstance(out, dict)


# ── Total-pages math ─────────────────────────────────────────────────────────


@pytest.mark.parametrize("total, page_size, expected_pages", [
    (0,   20, 0),
    (1,   20, 1),
    (20,  20, 1),
    (21,  20, 2),
    (50,  20, 3),
    (100, 25, 4),
])
def test_total_pages_calculation(monkeypatch, total, page_size, expected_pages):
    _patch(monkeypatch, data=[], count=total)
    out = _call(page=1, page_size=page_size)
    assert out["total_pages"] == expected_pages


# ── Validation ───────────────────────────────────────────────────────────────


def test_invalid_sort_value_via_testclient():
    """Invalid sort is rejected at the FastAPI query-validation layer with 422
    before any DB call is made."""
    from fastapi.testclient import TestClient
    from main import app

    c = TestClient(app)
    r = c.get(
        "/sessions?sort=alphabetic",
        headers={"Authorization": "Bearer fake-jwt-shape-only"},
    )
    assert r.status_code == 422
    assert any(
        "sort" in (err.get("loc") or [])
        for err in r.json().get("detail", [])
    )


# ── A1 (audit) — default list excludes bare in_progress ──────────────────────

def test_default_list_excludes_in_progress(monkeypatch):
    rec = _patch(monkeypatch, data=[], count=0)
    _call()  # status defaults to None → unfiltered history
    assert ("status", "in_progress") in rec.get("neq", []), \
        "default (unfiltered) list must .neq('status','in_progress')"


def test_explicit_status_filter_honored_not_negated(monkeypatch):
    rec = _patch(monkeypatch, data=[], count=0)
    _call(status="in_progress")
    assert ("status", "in_progress") in rec.get("eq", [])
    assert ("status", "in_progress") not in rec.get("neq", [])


# ── K-D52-S016: full_test_p1_id enrichment & sealed sitting guard ────────────


def test_list_sessions_enriches_full_test_p1_id_and_redacts_sealed_sittings(monkeypatch):
    from services import mock_exam_service

    class _MultiQueryBuilder:
        def __init__(self, db, table_name, rows):
            self._db = db
            self._table = table_name
            self._rows = rows
            self._eq = []
            self._in = []

        def select(self, *_args, **_kwargs):
            return self

        def eq(self, col, val):
            self._eq.append((col, val))
            return self

        def neq(self, *_args, **_kwargs):
            return self

        def in_(self, col, vals):
            self._in.append((col, set(vals)))
            return self

        def order(self, *_args, **_kwargs):
            return self

        def limit(self, *_args, **_kwargs):
            return self

        def range(self, *_args, **_kwargs):
            return self

        def execute(self):
            self._db.queries.append({"table": self._table, "eq": list(self._eq), "in": list(self._in)})
            if self._table == "mock_exam_sittings":
                rows = [dict(r) for r in self._db.sitting_rows]
                for col, vals in self._in:
                    rows = [r for r in rows if r.get(col) in vals]
                count = len(rows)
            elif self._table == "questions":
                if self._db.fail_questions:
                    raise RuntimeError("questions unavailable")
                rows = [dict(r) for r in self._db.question_rows]
                for col, vals in self._in:
                    rows = [r for r in rows if r.get(col) in vals]
                count = len(rows)
            elif self._db.calls == 0:
                self._db.calls += 1
                rows = [dict(r) for r in self._rows]
                count = len(rows)
            else:
                self._db.calls += 1
                rows = [dict(r) for r in self._db.extra_rows]
                for col, val in self._eq:
                    rows = [r for r in rows if r.get(col) == val]
                for col, vals in self._in:
                    rows = [r for r in rows if r.get(col) in vals]
                count = len(rows)

            class _R:
                pass

            r = _R()
            r.data = rows
            r.count = count
            return r

    class _MultiClient:
        def __init__(self, page_rows, extra_rows, sitting_rows, question_rows, *, fail_questions=False):
            self.page_rows = page_rows
            self.extra_rows = extra_rows
            self.sitting_rows = sitting_rows
            self.question_rows = question_rows
            self.fail_questions = fail_questions
            self.calls = 0
            self.queries = []

        def table(self, name):
            return _MultiQueryBuilder(self, name, self.page_rows)

    def _q_rows(p1, p2, p3, counts=(9, 1, 5)):
        return (
            [{"session_id": p1} for _ in range(counts[0])]
            + [{"session_id": p2} for _ in range(counts[1])]
            + [{"session_id": p3} for _ in range(counts[2])]
        )

    page_rows = [
        {
            "id": "p1-same", "user_id": "user-uuid-test", "mode": "test_full", "part": 1,
            "sitting_id": None, "full_test_attempt_id": "att-same", "status": "completed", "overall_band": 6.0,
        },
        {
            "id": "p2-same", "user_id": "user-uuid-test", "mode": "test_full", "part": 2,
            "sitting_id": None, "full_test_attempt_id": "att-same", "status": "completed", "overall_band": 6.5,
        },
        {
            "id": "p3-same", "user_id": "user-uuid-test", "mode": "test_full", "part": 3,
            "sitting_id": None, "full_test_attempt_id": "att-same", "status": "completed", "overall_band": 6.5,
        },
        {
            "id": "p3-other-page", "user_id": "user-uuid-test", "mode": "test_full", "part": 3,
            "sitting_id": None, "full_test_attempt_id": "att-other", "status": "completed", "overall_band": 7.5,
        },
        {
            "id": "p3-incomplete-q", "user_id": "user-uuid-test", "mode": "test_full", "part": 3,
            "sitting_id": None, "full_test_attempt_id": "att-incomplete-q", "status": "completed", "overall_band": 7.0,
        },
        {
            "id": "p3-mismatch-sit", "user_id": "user-uuid-test", "mode": "test_full", "part": 3,
            "sitting_id": None, "full_test_attempt_id": "att-mismatch-sit", "status": "completed", "overall_band": 7.0,
        },
        {
            "id": "legacy-p1", "user_id": "user-uuid-test", "mode": "test_full", "part": 1,
            "sitting_id": None, "full_test_attempt_id": None, "status": "completed", "overall_band": 6.0,
        },
        {
            "id": "partial-p1", "user_id": "user-uuid-test", "mode": "test_full", "part": 1,
            "sitting_id": None, "full_test_attempt_id": "att-single", "status": "completed", "overall_band": 6.5,
        },
        {
            "id": "mock-sealed-p1", "user_id": "user-uuid-test", "mode": "test_full", "part": 1,
            "full_test_attempt_id": "att-mock", "sitting_id": "sit-sealed",
            "status": "completed", "overall_band": 7.0, "band_fc": 7.0,
        },
        {
            "id": "mock-missing-p1", "user_id": "user-uuid-test", "mode": "test_full", "part": 1,
            "full_test_attempt_id": "att-mock-missing", "sitting_id": "sit-missing",
            "status": "completed", "overall_band": 7.5, "band_fc": 7.5,
        },
        {
            "id": "mock-open-p1", "user_id": "user-uuid-test", "mode": "test_full", "part": 1,
            "full_test_attempt_id": "att-mock-open", "sitting_id": "sit-open",
            "status": "completed", "overall_band": 6.5, "band_fc": 6.5,
        },
    ]
    extra_rows = [
        {"id": "p1-other-page", "user_id": "user-uuid-test", "mode": "test_full", "part": 1, "sitting_id": None, "full_test_attempt_id": "att-other"},
        {"id": "p2-other-page", "user_id": "user-uuid-test", "mode": "test_full", "part": 2, "sitting_id": None, "full_test_attempt_id": "att-other"},
        {"id": "p3-other-page", "user_id": "user-uuid-test", "mode": "test_full", "part": 3, "sitting_id": None, "full_test_attempt_id": "att-other"},
        {"id": "p1-incomplete-q", "user_id": "user-uuid-test", "mode": "test_full", "part": 1, "sitting_id": None, "full_test_attempt_id": "att-incomplete-q"},
        {"id": "p2-incomplete-q", "user_id": "user-uuid-test", "mode": "test_full", "part": 2, "sitting_id": None, "full_test_attempt_id": "att-incomplete-q"},
        {"id": "p3-incomplete-q", "user_id": "user-uuid-test", "mode": "test_full", "part": 3, "sitting_id": None, "full_test_attempt_id": "att-incomplete-q"},
        {"id": "p1-mismatch-sit", "user_id": "user-uuid-test", "mode": "test_full", "part": 1, "sitting_id": "sit-diff", "full_test_attempt_id": "att-mismatch-sit"},
        {"id": "p2-mismatch-sit", "user_id": "user-uuid-test", "mode": "test_full", "part": 2, "sitting_id": None, "full_test_attempt_id": "att-mismatch-sit"},
        {"id": "p3-mismatch-sit", "user_id": "user-uuid-test", "mode": "test_full", "part": 3, "sitting_id": None, "full_test_attempt_id": "att-mismatch-sit"},
        {"id": "partial-p1", "user_id": "user-uuid-test", "mode": "test_full", "part": 1, "sitting_id": None, "full_test_attempt_id": "att-single"},
    ]
    sitting_rows = [
        {"id": "sit-sealed", "sealed": True},
        {"id": "sit-open", "sealed": False},
    ]
    question_rows = (
        _q_rows("p1-same", "p2-same", "p3-same", (9, 1, 5))
        + _q_rows("p1-other-page", "p2-other-page", "p3-other-page", (9, 1, 5))
        + _q_rows("p1-incomplete-q", "p2-incomplete-q", "p3-incomplete-q", (9, 1, 4))
        + _q_rows("p1-mismatch-sit", "p2-mismatch-sit", "p3-mismatch-sit", (9, 1, 5))
    )

    async def _fake_user(_authz):
        return {"id": "user-uuid-test"}

    client = _MultiClient(page_rows, extra_rows, sitting_rows, question_rows)
    monkeypatch.setattr(sessions_module, "get_supabase_user", _fake_user)
    monkeypatch.setattr(sessions_module, "supabase_admin", client)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", client)

    out = _call(page=1)
    by_id = {row["id"]: row for row in out["sessions"]}

    # Same-page complete 3-part attempt resolves Part 1 without extra lookup
    assert by_id["p1-same"]["full_test_p1_id"] == "p1-same"
    assert by_id["p2-same"]["full_test_p1_id"] == "p1-same"
    assert by_id["p3-same"]["full_test_p1_id"] == "p1-same"
    # Cross-page complete 3-part attempt resolves Part 1 via batch lookup
    assert by_id["p3-other-page"]["full_test_p1_id"] == "p1-other-page"
    assert by_id["p3-other-page"]["full_test_complete"] is True
    # 3 session rows with incomplete (9/1/4) questions or mismatched sitting_id stay incomplete -> /result?id=
    assert by_id["p3-incomplete-q"]["full_test_complete"] is False
    assert "full_test_p1_id" not in by_id["p3-incomplete-q"]
    assert by_id["p3-mismatch-sit"]["full_test_complete"] is False
    assert "full_test_p1_id" not in by_id["p3-mismatch-sit"]
    # Batched questions query: 1 query total (no N+1)
    q_queries = [q for q in client.queries if q["table"] == "questions"]
    assert len(q_queries) == 1
    # Legacy Part 1 (no full_test_attempt_id) and partial backfill (only Part 1) stay incomplete
    assert by_id["legacy-p1"]["full_test_complete"] is False
    assert "full_test_p1_id" not in by_id["legacy-p1"]
    assert by_id["partial-p1"]["full_test_complete"] is False
    assert "full_test_p1_id" not in by_id["partial-p1"]

    # Fail-closed when questions lookup raises
    err_client = _MultiClient(page_rows, extra_rows, sitting_rows, question_rows, fail_questions=True)
    monkeypatch.setattr(sessions_module, "supabase_admin", err_client)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", err_client)
    err_out = _call(page=1)
    err_by_id = {row["id"]: row for row in err_out["sessions"]}
    assert err_by_id["p1-same"]["full_test_complete"] is False
    assert "full_test_p1_id" not in err_by_id["p1-same"]

    # Batched seal check: exactly 1 query to mock_exam_sittings for all 3 sitting IDs
    sitting_queries = [q for q in client.queries if q["table"] == "mock_exam_sittings"]
    assert len(sitting_queries) == 1
    assert ("id", {"sit-sealed", "sit-missing", "sit-open"}) in sitting_queries[0]["in"]

    # Sealed AND fail-closed missing sittings redact bands
    assert by_id["mock-sealed-p1"]["results_sealed"] is True
    assert by_id["mock-sealed-p1"]["overall_band"] is None
    assert by_id["mock-sealed-p1"]["band_fc"] is None

    assert by_id["mock-missing-p1"]["results_sealed"] is True
    assert by_id["mock-missing-p1"]["overall_band"] is None
    assert by_id["mock-missing-p1"]["band_fc"] is None

    assert by_id["mock-open-p1"].get("results_sealed") is None
    assert by_id["mock-open-p1"]["overall_band"] == 6.5


def test_get_session_stats_redacts_sealed_mock_and_fails_closed_on_lookup_error(monkeypatch):
    from services import mock_exam_service, study_day

    class _StatsQueryBuilder:
        def __init__(self, db, table_name):
            self._db = db
            self._table = table_name
            self._cols = ""
            self._in = []
            self._gte = []
            self._count = None

        def select(self, cols="*", count=None, **_kwargs):
            self._cols = cols
            self._count = count
            return self

        def eq(self, *_args, **_kwargs):
            return self

        def gte(self, col, val):
            self._gte.append((col, val))
            return self

        def in_(self, col, vals):
            self._in.append((col, set(vals)))
            return self

        def order(self, *_args, **_kwargs):
            return self

        def limit(self, *_args, **_kwargs):
            return self

        def execute(self):
            if self._table == "mock_exam_sittings":
                if self._db.fail_sittings:
                    raise RuntimeError("mock_exam_sittings unavailable")
                rows = [
                    r for r in self._db.sitting_rows
                    if all(r.get(col) in vals for col, vals in self._in)
                ]
            else:
                rows = [dict(r) for r in self._db.session_rows]
            class _R:
                pass
            r = _R()
            r.data = rows
            r.count = len(rows)
            return r

    class _StatsClient:
        def __init__(self, session_rows, sitting_rows, *, fail_sittings=False):
            self.session_rows = session_rows
            self.sitting_rows = sitting_rows
            self.fail_sittings = fail_sittings

        def table(self, name):
            return _StatsQueryBuilder(self, name)

    session_rows = [
        {
            "id": "s-regular", "user_id": "user-uuid-test", "started_at": "2026-12-05T10:00:00Z",
            "mode": "practice", "part": 1, "topic": "Hometown", "sitting_id": None,
            "band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0, "overall_band": 6.0,
            "status": "completed",
        },
        {
            "id": "s-mock-sealed", "user_id": "user-uuid-test", "started_at": "2026-12-06T10:00:00Z",
            "mode": "test_full", "part": 1, "topic": "Mock", "sitting_id": "sit-sealed",
            "band_fc": 8.0, "band_lr": 8.0, "band_gra": 8.0, "band_p": 8.0, "overall_band": 8.0,
            "status": "completed",
        },
    ]

    async def _fake_user(_authz):
        return {"id": "user-uuid-test"}

    monkeypatch.setattr(sessions_module, "get_supabase_user", _fake_user)
    monkeypatch.setattr(study_day, "current_streak_for_user", lambda *_a, **_k: 2)

    # Case 1: Sealed sitting -> redacts all bands + flags results_sealed + excludes from avg_band_30d
    client_sealed = _StatsClient(session_rows, [{"id": "sit-sealed", "sealed": True}])
    monkeypatch.setattr(sessions_module, "supabase_admin", client_sealed)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", client_sealed)
    out_sealed = _run(sessions_module.get_session_stats(limit=10, authorization="Bearer x"))
    by_id = {s["id"]: s for s in out_sealed["sessions"]}
    assert out_sealed["summary"]["avg_band_30d"] == 6.0
    assert by_id["s-regular"]["overall_band"] == 6.0
    assert by_id["s-mock-sealed"]["results_sealed"] is True
    for col in ("overall_band", "band_fc", "band_lr", "band_gra", "band_p"):
        assert by_id["s-mock-sealed"][col] is None

    # Case 2: Lookup failure -> fail-closed (keeps sitting sealed, never leaks 8.0)
    client_err = _StatsClient(session_rows, [], fail_sittings=True)
    monkeypatch.setattr(sessions_module, "supabase_admin", client_err)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", client_err)
    out_err = _run(sessions_module.get_session_stats(limit=10, authorization="Bearer x"))
    by_id_err = {s["id"]: s for s in out_err["sessions"]}
    assert out_err["summary"]["avg_band_30d"] == 6.0
    assert by_id_err["s-mock-sealed"]["results_sealed"] is True
    assert by_id_err["s-mock-sealed"]["overall_band"] is None

    # Case 3: Released sitting (sealed=False) -> surfaces 8.0 and includes in avg_band_30d
    client_open = _StatsClient(session_rows, [{"id": "sit-sealed", "sealed": False}])
    monkeypatch.setattr(sessions_module, "supabase_admin", client_open)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", client_open)
    out_open = _run(sessions_module.get_session_stats(limit=10, authorization="Bearer x"))
    by_id_open = {s["id"]: s for s in out_open["sessions"]}
    assert out_open["summary"]["avg_band_30d"] == 7.0
    assert by_id_open["s-mock-sealed"].get("results_sealed") is None
    assert by_id_open["s-mock-sealed"]["overall_band"] == 8.0
