"""Tests for 1160 / D-1518 PR 1 Commit 1: deterministic tie-breakers on learner paging.

Every test uses a tie-shuffling fake PostgREST DB with a fixed seed: on EVERY
query execution, rows are shuffled BEFORE applying the requested `.order(...)`
clauses using Python's stable Timsort. Any query lacking a unique tie-breaker
at the end therefore returns non-deterministic order across pages, reproducing
the exact duplicate/missing-row bug Postgres exhibits on tied sorts.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import random
from types import SimpleNamespace

import pytest

from routers import sessions as sessions_router
from routers import speaking_insights
from routers.listening import student_fulltest
from services import speaking_progress_4w
from services import speaking_session_links
from services import vocab_units


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _ShuffleQuery:
    """PostgREST-like query builder that shuffles input rows before sorting."""

    def __init__(self, table_name: str, db: _TieShuffleDB):
        self._table = table_name
        self._db = db
        self._eqs: list[tuple[str, object]] = []
        self._neqs: list[tuple[str, object]] = []
        self._ins: list[tuple[str, set[object], bool]] = []
        self._iss: list[tuple[str, object]] = []
        self._gtes: list[tuple[str, object]] = []
        self._ltes: list[tuple[str, object]] = []
        self._orders: list[tuple[str, bool, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._count_exact = False
        self._negate = False

    @property
    def not_(self):
        self._negate = True
        return self

    def select(self, *_args, **kwargs):
        self._count_exact = kwargs.get("count") == "exact"
        return self

    def eq(self, col, val):
        self._eqs.append((col, val))
        return self

    def neq(self, col, val):
        self._neqs.append((col, val))
        return self

    def in_(self, col, vals):
        self._ins.append((col, set(vals), self._negate))
        self._negate = False
        return self

    def is_(self, col, val):
        self._iss.append((col, val))
        return self

    def gte(self, col, val):
        self._gtes.append((col, val))
        return self

    def lte(self, col, val):
        self._ltes.append((col, val))
        return self

    def lt(self, col, val):
        return self

    def or_(self, *_args, **_kwargs):
        return self

    def order(self, col, *, desc: bool = False, nullsfirst: bool = False):
        self._orders.append((col, bool(desc), bool(nullsfirst)))
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for col, val in self._eqs:
            rows = [r for r in rows if r.get(col) == val]
        for col, val in self._neqs:
            rows = [r for r in rows if r.get(col) != val]
        for col, vals, negate in self._ins:
            if negate:
                rows = [r for r in rows if r.get(col) not in vals]
            else:
                rows = [r for r in rows if r.get(col) in vals]
        for col, val in self._iss:
            if val == "null":
                rows = [r for r in rows if r.get(col) is None]
        for col, val in self._gtes:
            rows = [r for r in rows if r.get(col) is not None and r.get(col) >= val]
        for col, val in self._ltes:
            rows = [r for r in rows if r.get(col) is not None and r.get(col) <= val]

        total = len(rows)

        # Simulate Postgres nondeterminism on tied ORDER BY keys on EVERY query.
        self._db.rng.shuffle(rows)
        for col, desc, nullsfirst in reversed(self._orders):
            non_null = [r for r in rows if r.get(col) is not None]
            nulls = [r for r in rows if r.get(col) is None]
            non_null.sort(key=lambda r: r.get(col), reverse=desc)
            rows = (nulls + non_null) if nullsfirst else (non_null + nulls)

        self._db.calls.append((self._table, list(self._orders), self._range))

        if self._range is not None:
            lo, hi = self._range
            rows = rows[lo:hi + 1]
        elif self._limit is not None:
            rows = rows[:self._limit]
        return SimpleNamespace(data=rows, count=total if self._count_exact else None)


class _TieShuffleDB:
    def __init__(self, tables: dict[str, list[dict]], seed: int = 1160):
        self.tables = tables
        self.rng = random.Random(seed)
        self.calls: list[tuple[str, list[tuple[str, bool, bool]], tuple[int, int] | None]] = []

    def table(self, name: str) -> _ShuffleQuery:
        return _ShuffleQuery(name, self)


@pytest.mark.parametrize("sort_mode", ["newest", "oldest", "score_desc", "score_asc"])
def test_sessions_list_all_four_sorts_no_duplicates_or_missing_and_nulls_last(monkeypatch, sort_mode):
    now_iso = "2026-12-26T10:00:00+00:00"
    rows = []
    # 54 scored rows sharing just 3 timestamps and 3 band scores + 6 NULL-band rows = 60 rows.
    for i in range(60):
        is_null = i >= 54
        rows.append({
            "id": f"sess-{i:03d}",
            "user_id": "u-1",
            "status": "completed",
            "mode": "practice",
            "part": 1,
            "topic": "Hometown",
            "started_at": now_iso if i % 3 == 0 else "2026-12-25T10:00:00+00:00",
            "overall_band": None if is_null else (6.0 + (i % 3) * 0.5),
            "audio_deleted_at": None,
            "content_deleted_at": None,
        })
    db = _TieShuffleDB({"sessions": rows}, seed=1160)

    async def _fake_user(_auth):
        return {"id": "u-1"}

    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(sessions_router, "compute_expiry", lambda *_a, **_k: {})
    monkeypatch.setattr(sessions_router, "_apply_history_visibility_filter", lambda q, *_a, **_k: q)
    monkeypatch.setattr(sessions_router.retention_policy, "content_window", lambda *_a, **_k: None)

    seen: list[dict] = []
    totals = set()
    total_pages = set()
    for page in (1, 2, 3):
        resp = _run(sessions_router.list_sessions(
            authorization="Bearer tok",
            status="completed",
            part=None,
            search=None,
            date_from=None,
            date_to=None,
            sort=sort_mode,
            page=page,
            page_size=20,
            include_hidden=True,
        ))
        assert set(resp.keys()) == {"sessions", "total", "page", "page_size", "total_pages"}
        totals.add(resp["total"])
        total_pages.add(resp["total_pages"])
        seen.extend(resp["sessions"])

    assert totals == {60}
    assert total_pages == {3}
    ids = [r["id"] for r in seen]
    assert len(ids) == 60
    assert len(set(ids)) == 60

    if sort_mode.startswith("score_"):
        # NULL bands must remain at the very end in BOTH directions.
        assert all(r["overall_band"] is None for r in seen[-6:])
        assert all(r["overall_band"] is not None for r in seen[:-6])
        # Score sorts first scan by id (mục 842), so the first query is not the sorted one.
        return

    # Tie-breaker direction matches primary sort direction.
    order_clause = db.calls[0][1]
    assert len(order_clause) == 2
    assert order_clause[1][0] == "id"
    assert order_clause[1][1] == order_clause[0][1]


def test_speaking_session_links_summary_pages_tied_started_at(monkeypatch):
    ts = "2026-12-20T08:00:00+00:00"
    rows = [
        {
            "id": f"s-{i:04d}",
            "user_id": "u-1",
            "status": "completed",
            "mode": "practice",
            "part": 1,
            "started_at": ts,
            "overall_band": 6.5,
            "sitting_id": None,
            "full_test_attempt_id": None,
        }
        for i in range(12)
    ]
    db = _TieShuffleDB({"sessions": rows}, seed=1160)
    monkeypatch.setattr(speaking_session_links, "_SUMMARY_PAGE_SIZE", 4)
    from services import mock_exam_service as mes

    monkeypatch.setattr(mes, "sealed_sitting_ids", lambda *_a, **_k: set())
    summary = speaking_session_links.learner_speaking_summary(db, "u-1")
    assert summary["attempts_count"] == 12
    assert db.calls[0][1][-1] == ("id", False, False)


def test_speaking_insights_fetch_marks_pages_tied_recorded_at(monkeypatch):
    ts = "2026-12-20T08:00:00+00:00"
    rows = [
        {
            "id": f"m-{i:04d}",
            "user_id": "u-1",
            "class_assignment_item_id": None,
            "recorded_at": ts,
        }
        for i in range(12)
    ]
    db = _TieShuffleDB({"speaking_progress_marks": rows}, seed=1160)
    monkeypatch.setattr(speaking_insights, "supabase_admin", db)
    monkeypatch.setattr(speaking_insights, "_MARKS_PAGE_SIZE", 4)
    got = speaking_insights._fetch_marks("u-1", "2026-12-01T00:00:00+00:00")
    assert len(got) == 12
    assert len({r["id"] for r in got}) == 12
    assert db.calls[0][1][-1] == ("id", True, False)


def test_speaking_progress_4w_fetch_marks_pages_tied_recorded_at(monkeypatch):
    ts = "2026-12-20T08:00:00+00:00"
    rows = [
        {
            "id": f"m-{i:04d}",
            "user_id": "u-1",
            "class_assignment_item_id": None,
            "recorded_at": ts,
        }
        for i in range(12)
    ]
    db = _TieShuffleDB({"speaking_progress_marks": rows}, seed=1160)
    monkeypatch.setattr(speaking_progress_4w, "MARKS_PAGE_SIZE", 4)
    got = speaking_progress_4w.fetch_progress_marks(db, "u-1", "2026-12-01T00:00:00+00:00")
    assert len(got) == 12
    assert len({r["id"] for r in got}) == 12
    assert db.calls[0][1][-1] == ("id", True, False)


def test_student_fulltest_catalog_pages_tied_created_at(monkeypatch):
    ts = "2026-12-20T08:00:00+00:00"
    catalog = [
        {
            "id": f"lt-{i:03d}",
            "title": f"Test {i}",
            "slug": f"test-{i}",
            "status": "published",
            "is_public": True,
            "test_type": "full",
            "programme_id": "ielts",
            "scoring_policy": "diagnostic",
            "full_audio_storage_path": f"audio/{i}.mp3",
            "assembled_audio_storage_path": None,
            "created_at": ts,
            "metadata": {},
            "question_count": 40,
            "duration_minutes": 30,
        }
        for i in range(12)
    ]
    db = _TieShuffleDB(
        {"listening_public_practice_catalog": catalog, "listening_test_attempts": []},
        seed=1160,
    )

    async def _auth(_h):
        return {"id": "u-1", "email": "s@local"}

    monkeypatch.setattr(student_fulltest, "supabase_admin", db)
    monkeypatch.setattr(student_fulltest, "_require_auth", _auth)
    monkeypatch.setattr(student_fulltest, "_hidden_listening_ids", lambda _u: (set(), set()))
    monkeypatch.setattr(student_fulltest.cambridge_access_gate, "hidden_cambridge_ids", lambda *_a, **_k: set())

    seen_ids: list[str] = []
    for offset in (0, 4, 8):
        resp = _run(student_fulltest.list_published_listening_tests(
            authorization="Bearer tok",
            limit=4,
            offset=offset,
        ))
        seen_ids.extend(t["id"] for t in resp["items"])
    assert len(seen_ids) == 12
    assert len(set(seen_ids)) == 12
    cat_call = next(c for c in db.calls if c[0] == "listening_public_practice_catalog")
    assert cat_call[1][-1] == ("id", True, False)


def test_vocab_units_all_helpers_stable_tie_breakers(monkeypatch):
    # Use small page size to force multi-page reads across tied keys.
    ts = "2026-12-20T08:00:00+00:00"
    orig_paged = vocab_units._paged_rows
    monkeypatch.setattr(vocab_units, "_paged_rows", lambda q, *, max_rows=None: orig_paged(q, page_size=4, max_rows=max_rows))

    versions = [
        {"id": f"v-{i:02d}", "unit_id": f"u-{i:02d}", "version_number": 1, "status": "published", "content": {}, "published_at": ts}
        for i in range(10)
    ]
    units = [
        {"id": f"u-{i:02d}", "kp_id": f"kp-{i:02d}", "unit_slug": f"s-{i:02d}", "display_headword": "same", "target_level": "B2", "unit_type": "word", "status": "published", "current_published_version_id": f"v-{i:02d}"}
        for i in range(10)
    ]
    pathway_links = [
        {"pathway_id": "pw-1", "unit_id": f"u-{i:02d}", "sequence": i + 1, "rationale_vi": "r"}
        for i in range(10)
    ]
    mastery = [
        {"user_id": "u-1", "kp_id": f"kp-{i:02d}", "dimension": dim, "state": "needs_refresh", "next_review_at": ts}
        for i in range(5)
        for dim in ("meaning_recall", "usage_control")
    ]
    db = _TieShuffleDB({
        "vocab_unit_versions": versions,
        "vocab_learning_units": units,
        "vocab_pathways": [{"id": "pw-1", "pathway_slug": "pw", "title_vi": "T", "description_vi": "D", "target_level": "B2", "learner_tags": [], "status": "published"}],
        "vocab_pathway_units": pathway_links,
        "user_kp_dimension_mastery": mastery,
        "vocab_unit_recommendations": [],
    }, seed=1160)
    monkeypatch.setattr(vocab_units, "supabase_admin", db)

    # 1. _rows_for_ids
    got_versions = vocab_units._rows_for_ids("vocab_unit_versions", "id,unit_id", "unit_id", [f"u-{i:02d}" for i in range(10)])
    assert len(got_versions) == 10
    assert len({r["id"] for r in got_versions}) == 10

    # 2. list_pathways (composite PK pathway_id, unit_id — no id column!)
    pathways = vocab_units.list_pathways()
    link_unit_ids = [item["unit"]["id"] for item in pathways[0]["units"]]
    assert len(link_unit_ids) == 10
    assert len(set(link_unit_ids)) == 10

    # 3. get_today (user_kp_dimension_mastery composite PK kp_id, dimension — no id column!)
    today = vocab_units.get_today("u-1", include_recommendations=False)
    assert len(today["due"]) == 5

    # Verify tie-breaker order clauses explicitly recorded on the DB calls.
    orders_by_table = {}
    for table, orders, _rng in db.calls:
        orders_by_table.setdefault(table, []).append(orders)
    assert any(o[-1][0] == "id" for o in orders_by_table["vocab_unit_versions"])
    assert any([c[0] for c in o[-2:]] == ["pathway_id", "unit_id"] for o in orders_by_table["vocab_pathway_units"])
    assert all([c[0] for c in o[-2:]] == ["kp_id", "dimension"] for o in orders_by_table["user_kp_dimension_mastery"])
