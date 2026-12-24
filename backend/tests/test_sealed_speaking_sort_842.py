"""Behavioral RED-first tests for Mục 842 (D-1068 · SEALED-SPEAKING-SORT-LEAK-1).

Verifies on a PostgREST-faithful fake DB (including NULL handling in ``or()``,
``count="exact"``/``head=True``, and HTTP 416 on out-of-range ``range()``):
  1. Practice sessions (``sitting_id is None``) stay in the normal partition.
  2. Sealed mock sitting (band 6.5 among 5.0..8.0) lands at the END in BOTH
     ``score_desc`` and ``score_asc``, with NULL-band practice sessions staying
     below scored practice sessions.
  3. Changing the sealed sitting's real ``overall_band`` (4.0 / 6.5 / 8.5) leaves
     the returned session ID order and ``total_pages`` identical in both directions.
  4. Once released (``sealed=False``), the session returns to its true score slot.
  5. Pagination across the partition boundary has no duplicates, no omissions,
     accurate ``total``/``total_pages``, and never triggers PostgREST 416 on a
     sealed-only final page or beyond-end page.
  6. Filters (``part``, ``search``, ``date_from``/``date_to``) apply identically
     to both partitions.
  7. Date sorts (``newest``, ``oldest``) add zero extra DB queries.
  8. Seal-lookup failure fails closed (treats sittings as sealed).
  9. ``sealed_sitting_ids`` is queried ONCE per ``score_*`` request (shared for
     sorting and redaction).
"""

from __future__ import annotations

import asyncio
import re
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from routers import sessions as sessions_mod
from services import mock_exam_service, retention_policy
from services.retention import DEFAULT_WINDOW


_NOW = datetime(2026, 12, 24, 12, 0, 0, tzinfo=timezone.utc)


def _sess(
    sid: str,
    *,
    band: float | None,
    days_ago: int,
    sitting_id: str | None = None,
    part: int = 1,
    topic: str = "Daily Life",
    status: str = "completed",
) -> dict:
    ts = (_NOW - timedelta(days=days_ago)).isoformat()
    return {
        "id": sid,
        "user_id": "u-1",
        "status": status,
        "part": part,
        "topic": topic,
        "mode": "mock" if sitting_id else "practice",
        "sitting_id": sitting_id,
        "overall_band": band,
        "band_fc": band,
        "band_lr": band,
        "band_gra": band,
        "band_p": band,
        "started_at": ts,
        "completed_at": ts,
        "last_accessed_at": ts,
        "content_purged_at": None,
        "audio_purged_at": None,
    }


def _split_top_level_commas(expr: str) -> list[str]:
    parts, buf, depth = [], [], 0
    for ch in expr:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append("".join(buf))
            buf = []
            continue
        buf.append(ch)
    if buf:
        parts.append("".join(buf))
    return parts


def _eval_atom(row: dict, atom: str) -> bool:
    if atom.endswith(".is.null"):
        col = atom[: -len(".is.null")]
        return row.get(col) is None
    m = re.match(r"^([^.]+)\.not\.in\.\((.*)\)$", atom)
    if m:
        col, raw = m.group(1), m.group(2)
        vals = {v.strip().strip('"') for v in raw.split(",") if v.strip()}
        val = row.get(col)
        # Match SQL/PostgREST NULL semantics: NULL NOT IN (...) is UNKNOWN -> False!
        if val is None:
            return False
        return str(val) not in vals
    m = re.match(r"^([^.]+)\.gte\.(.+)$", atom)
    if m:
        col, rhs = m.group(1), m.group(2)
        val = row.get(col)
        return val is not None and str(val) >= rhs
    raise AssertionError(f"Unsupported fake or() atom: {atom!r}")


class _NotProxy:
    def __init__(self, q):
        self._q = q

    def is_(self, col, val):
        if val == "null":
            self._q._preds.append(lambda r, c=col: r.get(c) is not None)
        else:
            self._q._preds.append(lambda r, c=col, v=val: r.get(c) != v)
        return self._q


class _FakeQuery:
    def __init__(self, db, table: str):
        self._db = db
        self._table = table
        self._preds = []
        self._orders = []
        self._range = None
        self._limit = None
        self._count = None
        self._head = False

    @property
    def not_(self):
        return _NotProxy(self)

    def select(self, cols="*", count=None, head=False):
        self._count = count
        self._head = head
        return self

    def eq(self, col, val):
        self._preds.append(lambda r, c=col, v=val: r.get(c) == v)
        return self

    def neq(self, col, val):
        self._preds.append(lambda r, c=col, v=val: r.get(c) is not None and r.get(c) != v)
        return self

    def is_(self, col, val):
        if val == "null":
            self._preds.append(lambda r, c=col: r.get(c) is None)
        else:
            self._preds.append(lambda r, c=col, v=val: r.get(c) is v)
        return self

    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self._preds.append(lambda r, c=col, s=allowed: r.get(c) is not None and str(r.get(c)) in s)
        return self

    def ilike(self, col, pattern):
        needle = pattern.strip("%").lower()
        self._preds.append(lambda r, c=col, n=needle: n in str(r.get(c) or "").lower())
        return self

    def gte(self, col, val):
        self._preds.append(lambda r, c=col, v=val: r.get(c) is not None and str(r.get(c)) >= str(v))
        return self

    def lt(self, col, val):
        self._preds.append(lambda r, c=col, v=val: r.get(c) is not None and str(r.get(c)) < str(v))
        return self

    def lte(self, col, val):
        self._preds.append(lambda r, c=col, v=val: r.get(c) is not None and str(r.get(c)) <= str(v))
        return self

    def or_(self, expr: str):
        atoms = _split_top_level_commas(expr)
        self._preds.append(lambda r, ats=atoms: any(_eval_atom(r, a) for a in ats))
        return self

    def order(self, col, desc=False, nullsfirst=False):
        self._orders.append((col, desc, nullsfirst))
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        self._db.queries.append(self._table)
        rows = [dict(r) for r in self._db.tables.get(self._table, []) if all(p(r) for p in self._preds)]
        for col, desc, nullsfirst in reversed(self._orders):
            non_null = [r for r in rows if r.get(col) is not None]
            nulls = [r for r in rows if r.get(col) is None]
            non_null.sort(key=lambda r: r[col], reverse=desc)
            rows = (nulls + non_null) if nullsfirst else (non_null + nulls)
        total = len(rows)
        if self._head:
            return SimpleNamespace(data=[], count=total if self._count == "exact" else None)
        if self._range is not None:
            start, end = self._range
            if start > 0 and start >= total:
                raise RuntimeError(f"PGRST103 Requested range not satisfiable ({start}-{end}/{total})")
            rows = rows[start : end + 1]
        elif self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows, count=total if self._count == "exact" else None)


class _FakeDB:
    def __init__(self, sessions_rows, sittings_rows=None):
        self.tables = {
            "sessions": sessions_rows,
            "mock_exam_sittings": sittings_rows or [],
        }
        self.queries = []

    def table(self, name):
        return _FakeQuery(self, name)


def _setup(monkeypatch, db, *, seal_calls=None, fail_seal=False):
    async def _fake_user(_auth):
        return {"id": "u-1"}

    monkeypatch.setattr(sessions_mod, "get_supabase_user", _fake_user)
    monkeypatch.setattr(sessions_mod, "supabase_admin", db)
    monkeypatch.setattr(mock_exam_service, "supabase_admin", db)
    monkeypatch.setattr(retention_policy, "content_window", lambda _uid: DEFAULT_WINDOW)

    orig_sealed = mock_exam_service.sealed_sitting_ids

    def _wrapped_sealed(sids, *, db=None):
        if seal_calls is not None:
            seal_calls.append(list(sids))
        if fail_seal:
            raise RuntimeError("mock_exam_sittings outage")
        return orig_sealed(sids, db=db)

    monkeypatch.setattr(mock_exam_service, "sealed_sitting_ids", _wrapped_sealed)


def _call(**kwargs):
    defaults = dict(
        authorization="Bearer fake",
        status=None,
        part=None,
        limit=20,
        search=None,
        sort="newest",
        date_from=None,
        date_to=None,
        page=1,
        page_size=20,
        include_hidden=True,
    )
    defaults.update(kwargs)
    return asyncio.run(sessions_mod.list_sessions(**defaults))


def test_sealed_sitting_stays_last_in_both_directions_and_hides_score(monkeypatch):
    rows = [
        _sess("s-80", band=8.0, days_ago=1),
        _sess("s-70", band=7.0, days_ago=2),
        _sess("s-50", band=5.0, days_ago=3),
        _sess("s-unscored", band=None, days_ago=4),
        _sess("s-sealed", band=6.5, days_ago=5, sitting_id="sit-sealed"),
    ]
    db = _FakeDB(rows, [{"id": "sit-sealed", "sealed": True}])
    seal_calls = []
    _setup(monkeypatch, db, seal_calls=seal_calls)

    desc = _call(sort="score_desc")
    assert [r["id"] for r in desc["sessions"]] == ["s-80", "s-70", "s-50", "s-unscored", "s-sealed"]
    assert desc["sessions"][-1]["overall_band"] is None
    assert desc["total"] == 5
    assert len(seal_calls) == 1

    seal_calls.clear()
    asc = _call(sort="score_asc")
    assert [r["id"] for r in asc["sessions"]] == ["s-50", "s-70", "s-80", "s-unscored", "s-sealed"]
    assert asc["sessions"][-1]["overall_band"] is None
    assert asc["total"] == 5
    assert len(seal_calls) == 1


def test_changing_sealed_band_never_changes_order_or_pages(monkeypatch):
    orders = {}
    for band in (4.0, 6.5, 8.5):
        rows = [
            _sess("s-80", band=8.0, days_ago=1),
            _sess("s-60", band=6.0, days_ago=2),
            _sess("s-50", band=5.0, days_ago=3),
            _sess("s-sealed", band=band, days_ago=10, sitting_id="sit-sealed"),
        ]
        db = _FakeDB(rows, [{"id": "sit-sealed", "sealed": True}])
        _setup(monkeypatch, db)
        orders[band] = (
            [r["id"] for r in _call(sort="score_desc")["sessions"]],
            [r["id"] for r in _call(sort="score_asc")["sessions"]],
            _call(sort="score_desc", page_size=5)["total_pages"],
        )
    assert orders[4.0] == orders[6.5] == orders[8.5]


def test_unsealed_sitting_returns_to_its_score_position(monkeypatch):
    rows = [
        _sess("s-80", band=8.0, days_ago=1),
        _sess("s-65", band=6.5, days_ago=5, sitting_id="sit-open"),
        _sess("s-50", band=5.0, days_ago=3),
    ]
    db = _FakeDB(rows, [{"id": "sit-open", "sealed": False}])
    _setup(monkeypatch, db)

    assert [r["id"] for r in _call(sort="score_desc")["sessions"]] == ["s-80", "s-65", "s-50"]
    assert [r["id"] for r in _call(sort="score_asc")["sessions"]] == ["s-50", "s-65", "s-80"]


def test_score_ties_without_sealed_sitting_use_id_as_tiebreaker(monkeypatch):
    # PostgreSQL may return equal bands in a different order for each page, so
    # without the id tie-breaker a session repeats on one page and vanishes from another.
    rows = [_sess(f"s-{i}", band=6.5, days_ago=i + 1) for i in (3, 0, 4, 1, 2)]
    _setup(monkeypatch, _FakeDB(rows, []))

    for sort in ("score_desc", "score_asc"):
        ids = [
            r["id"]
            for page in (1, 2, 3)
            for r in _call(sort=sort, page=page, page_size=2)["sessions"]
        ]
        assert ids == ["s-0", "s-1", "s-2", "s-3", "s-4"]


def test_pagination_across_boundary_and_sealed_only_last_page(monkeypatch):
    # 6 normal + 4 sealed = 10 total, page_size=5 ->
    #   page 1: 5 normal
    #   page 2: 1 normal + 4 sealed (boundary inside page 2)
    rows = [
        _sess("n-80", band=8.0, days_ago=1),
        _sess("n-75", band=7.5, days_ago=2),
        _sess("n-70", band=7.0, days_ago=3),
        _sess("n-60", band=6.0, days_ago=4),
        _sess("n-55", band=5.5, days_ago=5),
        _sess("n-50", band=5.0, days_ago=6),
        _sess("z-old", band=9.0, days_ago=20, sitting_id="sit-4"),
        _sess("z-new", band=4.0, days_ago=1, sitting_id="sit-1"),
        _sess("z-mid2", band=7.0, days_ago=10, sitting_id="sit-3"),
        _sess("z-mid1", band=6.5, days_ago=5, sitting_id="sit-2"),
    ]
    sittings = [{"id": f"sit-{i}", "sealed": True} for i in (1, 2, 3, 4)]
    db = _FakeDB(rows, sittings)
    _setup(monkeypatch, db)

    p1 = _call(sort="score_desc", page=1, page_size=5)
    p2 = _call(sort="score_desc", page=2, page_size=5)
    assert p1["total"] == p2["total"] == 10
    assert p1["total_pages"] == p2["total_pages"] == 2
    ids = [r["id"] for r in p1["sessions"]] + [r["id"] for r in p2["sessions"]]
    assert ids == [
        "n-80", "n-75", "n-70", "n-60", "n-55",
        "n-50", "z-new", "z-mid1", "z-mid2", "z-old",
    ]
    # Sealed-only last page (page_size=5 with 5 normal + 5 sealed -> page 2 is 100% sealed)
    rows2 = list(rows)
    rows2[5] = _sess("z-extra", band=8.5, days_ago=30, sitting_id="sit-5")
    sittings2 = sittings + [{"id": "sit-5", "sealed": True}]
    db2 = _FakeDB(rows2, sittings2)
    _setup(monkeypatch, db2)
    last = _call(sort="score_desc", page=2, page_size=5)
    assert [r["id"] for r in last["sessions"]] == ["z-new", "z-mid1", "z-mid2", "z-old", "z-extra"]
    assert last["total"] == 10
    # Beyond-end page must NOT raise 416 -> 500
    empty = _call(sort="score_desc", page=3, page_size=5)
    assert empty["sessions"] == [] and empty["total"] == 10


def test_filters_apply_to_both_partitions(monkeypatch):
    date_from = (_NOW - timedelta(days=5)).date().isoformat()
    date_to = (_NOW - timedelta(days=1)).date().isoformat()
    rows = [
        _sess("s-match-n", band=5.5, days_ago=2, part=2, topic="Travel Plans"),
        _sess("s-other-part", band=8.0, days_ago=2, part=1, topic="Travel Plans"),
        _sess("s-too-old-n", band=9.0, days_ago=10, part=2, topic="Travel Old"),
        _sess("s-too-new-n", band=9.5, days_ago=0, part=2, topic="Travel New"),
        _sess("s-match-sealed", band=7.5, days_ago=3, part=2, topic="Travel Abroad", sitting_id="sit-s"),
        _sess("s-other-topic", band=6.5, days_ago=3, part=2, topic="Work", sitting_id="sit-w"),
        _sess("s-too-old-sealed", band=8.5, days_ago=10, part=2, topic="Travel Old Sealed", sitting_id="sit-old"),
        _sess("s-too-new-sealed", band=8.5, days_ago=0, part=2, topic="Travel New Sealed", sitting_id="sit-new"),
    ]
    db = _FakeDB(
        rows,
        [
            {"id": "sit-s", "sealed": True},
            {"id": "sit-w", "sealed": True},
            {"id": "sit-old", "sealed": True},
            {"id": "sit-new", "sealed": True},
        ],
    )
    _setup(monkeypatch, db)

    out = _call(sort="score_desc", part=2, search="travel", date_from=date_from, date_to=date_to)
    assert [r["id"] for r in out["sessions"]] == ["s-match-n", "s-match-sealed"]
    assert out["total"] == 2


def test_score_sort_with_include_hidden_false_keeps_both_or_filters(monkeypatch):
    # M2: when include_hidden=False (production default), _apply_history_visibility_filter
    # calls .or_(started_at.gte...,last_accessed_at.gte...) and the normal partition also
    # calls .or_(sitting_id.is.null,sitting_id.not.in.(...)). postgrest-py 2.28.3 uses
    # params.add("or", ...) so both OR params are AND'd together by PostgREST.
    cutoff = (_NOW - timedelta(days=30)).isoformat()
    monkeypatch.setattr(sessions_mod, "content_purge_cutoff", lambda now=None: cutoff)

    old_normal = _sess("n-old", band=9.0, days_ago=45)
    purged_normal = _sess("n-purged", band=8.5, days_ago=2)
    purged_normal["content_purged_at"] = (_NOW - timedelta(days=1)).isoformat()
    old_sealed = _sess("z-old", band=8.0, days_ago=45, sitting_id="sit-old")
    rows = [
        _sess("n-80", band=8.0, days_ago=1),
        _sess("n-50", band=5.0, days_ago=2),
        old_normal,
        purged_normal,
        _sess("z-visible", band=6.5, days_ago=3, sitting_id="sit-vis"),
        old_sealed,
    ]
    db = _FakeDB(rows, [{"id": "sit-vis", "sealed": True}, {"id": "sit-old", "sealed": True}])
    _setup(monkeypatch, db)

    desc = _call(sort="score_desc", include_hidden=False)
    assert [r["id"] for r in desc["sessions"]] == ["n-80", "n-50", "z-visible"]
    assert desc["sessions"][-1]["overall_band"] is None
    assert desc["total"] == 3

    asc = _call(sort="score_asc", include_hidden=False)
    assert [r["id"] for r in asc["sessions"]] == ["n-50", "n-80", "z-visible"]
    assert asc["sessions"][-1]["overall_band"] is None
    assert asc["total"] == 3


def test_date_sort_adds_zero_extra_queries(monkeypatch):
    rows = [
        _sess("s-1", band=8.0, days_ago=1),
        _sess("s-2", band=6.5, days_ago=2, sitting_id="sit-s"),
    ]
    db = _FakeDB(rows, [{"id": "sit-s", "sealed": True}])
    _setup(monkeypatch, db)

    _call(sort="newest")
    assert db.queries.count("sessions") == 1
    db.queries.clear()
    _call(sort="oldest")
    assert db.queries.count("sessions") == 1


def test_seal_lookup_error_fails_closed(monkeypatch):
    rows = [
        _sess("s-80", band=8.0, days_ago=1),
        _sess("s-65", band=6.5, days_ago=2, sitting_id="sit-err"),
        _sess("s-50", band=5.0, days_ago=3),
    ]
    db = _FakeDB(rows, [{"id": "sit-err", "sealed": False}])
    _setup(monkeypatch, db, fail_seal=True)

    out = _call(sort="score_desc")
    assert [r["id"] for r in out["sessions"]] == ["s-80", "s-50", "s-65"]
    assert out["sessions"][-1]["overall_band"] is None


def test_race_new_sealed_sitting_between_scan_and_page_read_is_redacted(monkeypatch):
    # M-1: simulate a sealed sitting transitioning into the result set after the
    # initial sitting_id scan step (so it is absent from seen_sittings).
    rows = [
        _sess("n-80", band=8.0, days_ago=1),
        _sess("n-50", band=5.0, days_ago=2),
        _sess("z-race", band=7.5, days_ago=3, sitting_id="sit-race", status="in_progress"),
    ]
    db = _FakeDB(rows, [{"id": "sit-race", "sealed": True}])
    seal_calls = []
    _setup(monkeypatch, db, seal_calls=seal_calls)

    orig_table = db.table
    scan_done = {"done": False}

    def _racing_table(name):
        q = orig_table(name)
        if name == "sessions":
            orig_exec = q.execute

            def _exec():
                res = orig_exec()
                # Right after the initial sitting_id scan finishes, mark z-race completed.
                if not scan_done["done"]:
                    scan_done["done"] = True
                    rows[2]["status"] = "completed"
                return res

            q.execute = _exec
        return q

    db.table = _racing_table
    out = _call(sort="score_desc")
    by_id = {r["id"]: r for r in out["sessions"]}
    assert by_id["z-race"]["overall_band"] is None
    assert seal_calls == [["sit-race"]]
