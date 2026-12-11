"""Tests for GET /sessions/{id} previous_same_topic (SPK-RESULT-PREV-TOPIC-1 / D-116)."""

import asyncio
import sys
from pathlib import Path

from fastapi import BackgroundTasks

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import sessions as sessions_module  # noqa: E402


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _Exec:
    def __init__(self, data):
        self.data = data


class _SessionQueryBuilder:
    """In-memory PostgREST-faithful stub for sessions queries."""

    def __init__(self, table_name: str, rows: list[dict], queries: list[dict]):
        self._table = table_name
        self._rows = list(rows)
        self._queries = queries
        self._filters: list[tuple] = []
        self._negated = False
        self._order_col: str | None = None
        self._order_desc = False
        self._limit: int | None = None

    def select(self, cols: str):
        self._select = cols
        return self

    @property
    def not_(self):
        self._negated = True
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val):
        self._filters.append(("neq", col, val))
        return self

    def lt(self, col: str, val):
        self._filters.append(("lt", col, val))
        return self

    def is_(self, col: str, val):
        neg = self._negated
        self._negated = False
        self._filters.append(("not_is" if neg else "is", col, val))
        return self

    def order(self, col: str, desc: bool = False):
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        self._queries.append({
            "table": self._table,
            "filters": list(self._filters),
            "order": (self._order_col, self._order_desc),
            "limit": self._limit,
        })
        out = []
        for row in self._rows:
            matched = True
            for kind, col, val in self._filters:
                rv = row.get(col)
                if kind == "eq":
                    if rv != val:
                        matched = False
                        break
                elif kind == "neq":
                    if rv == val:
                        matched = False
                        break
                elif kind == "lt":
                    if rv is None or not (str(rv) < str(val)):
                        matched = False
                        break
                elif kind == "is":
                    if val == "null" and rv is not None:
                        matched = False
                        break
                elif kind == "not_is":
                    if val == "null" and rv is None:
                        matched = False
                        break
            if matched:
                out.append(dict(row))
        if self._order_col:
            out.sort(key=lambda r: r.get(self._order_col) or "", reverse=self._order_desc)
        if self._limit is not None:
            out = out[:self._limit]
        return _Exec(out)


class _StubClient:
    def __init__(self, tables: dict[str, list[dict]]):
        self._tables = tables
        self.queries: list[dict] = []

    def table(self, name: str):
        return _SessionQueryBuilder(name, self._tables.get(name, []), self.queries)


def _patch(monkeypatch, sessions_rows: list[dict], user_id: str = "u-1"):
    client = _StubClient({"sessions": sessions_rows, "questions": [], "responses": []})

    async def _fake_user(_authz):
        return {"id": user_id}

    async def _noop_playback(_sb, _responses):
        return None

    monkeypatch.setattr(sessions_module, "get_supabase_user", _fake_user)
    monkeypatch.setattr(sessions_module, "supabase_admin", client)
    monkeypatch.setattr(sessions_module, "attach_playback_urls", _noop_playback)
    monkeypatch.setattr(sessions_module.retention_policy, "content_window", lambda _uid: None)
    monkeypatch.setattr("services.mock_exam_service.is_sealed", lambda _sid: False)
    return client


def _row(**overrides):
    base = {
        "id": "s-curr",
        "user_id": "u-1",
        "mode": "practice",
        "part": 2,
        "topic": "Describe a place you like to relax",
        "status": "completed",
        "started_at": "2026-12-10T10:00:00+00:00",
        "completed_at": "2026-12-10T10:08:00+00:00",
        "overall_band": 6.0,
        "band_fc": 6.0,
        "band_lr": 5.5,
        "band_gra": 6.0,
        "band_p": 6.5,
        "sitting_id": None,
        "full_test_attempt_id": None,
        "last_accessed_at": None,
    }
    base.update(overrides)
    return base


def test_in_progress_mock_and_full_test_skip_extra_query(monkeypatch):
    past = _row(id="s-prev", started_at="2026-12-04T09:00:00+00:00", overall_band=5.5)
    cases = [
        _row(id="s-prog", status="in_progress", overall_band=None),
        _row(id="s-mock", sitting_id="sit-1"),
        _row(id="s-ft-id", full_test_attempt_id="ft-1"),
        _row(id="s-ft-mode", mode="test_full"),
    ]
    for curr in cases:
        client = _patch(monkeypatch, [curr, past])
        out = _run(sessions_module.get_session(curr["id"], BackgroundTasks(), authorization="Bearer x"))
        assert out["previous_same_topic"] is None
        session_queries = [q for q in client.queries if q["table"] == "sessions"]
        assert len(session_queries) == 1  # only the primary session lookup


def test_selects_latest_earlier_eligible_session_and_excludes_disallowed_rows(monkeypatch):
    current = _row(id="s-curr", started_at="2026-12-10T10:00:00+00:00", overall_band=6.5)
    rows = [
        current,
        # Eligible older sessions (including a class-assigned session) -> should pick s-prev-new
        _row(
            id="s-prev-old",
            started_at="2026-12-01T10:00:00+00:00",
            completed_at="2026-12-01T10:05:00+00:00",
            overall_band=5.0,
        ),
        _row(
            id="s-prev-new",
            started_at="2026-12-04T10:00:00+00:00",
            completed_at="2026-12-04T10:06:00+00:00",
            overall_band=5.5,
            band_fc=5.5,
            band_lr=5.5,
            band_gra=5.5,
            band_p=6.5,
            class_assignment_item_id="item-1",
        ),
        # Disqualified candidates even if newer than s-prev-new:
        _row(id="s-future", started_at="2026-12-11T10:00:00+00:00", overall_band=7.5),
        _row(id="s-mock-prev", started_at="2026-12-09T10:00:00+00:00", sitting_id="sit-2", overall_band=8.0),
        _row(id="s-ft-prev", started_at="2026-12-09T09:00:00+00:00", full_test_attempt_id="ft-2", overall_band=8.0),
        _row(id="s-diff-mode", started_at="2026-12-09T08:00:00+00:00", mode="test_part", overall_band=8.0),
        _row(id="s-diff-part", started_at="2026-12-09T07:00:00+00:00", part=3, overall_band=8.0),
        _row(id="s-diff-topic", started_at="2026-12-09T06:00:00+00:00", topic="A park", overall_band=8.0),
        _row(
            id="s-case-topic",
            started_at="2026-12-09T05:00:00+00:00",
            topic="describe a place you like to relax",
            overall_band=8.0,
        ),
        _row(id="s-incomplete", started_at="2026-12-09T04:00:00+00:00", status="in_progress", overall_band=8.0),
        _row(id="s-null-band", started_at="2026-12-09T03:00:00+00:00", overall_band=None),
        _row(id="s-other-user", started_at="2026-12-09T02:00:00+00:00", user_id="u-other", overall_band=8.0),
    ]
    client = _patch(monkeypatch, rows)
    used_threadpool = []
    orig_threadpool = sessions_module.run_in_threadpool

    async def _spy_threadpool(fn, *args, **kwargs):
        used_threadpool.append(fn)
        return await orig_threadpool(fn, *args, **kwargs)

    monkeypatch.setattr(sessions_module, "run_in_threadpool", _spy_threadpool)

    out = _run(sessions_module.get_session("s-curr", BackgroundTasks(), authorization="Bearer x"))
    assert sessions_module._previous_same_topic in used_threadpool
    prev = out["previous_same_topic"]
    assert prev == {
        "session_id": "s-prev-new",
        "completed_at": "2026-12-04T10:06:00+00:00",
        "started_at": "2026-12-04T10:00:00+00:00",
        "overall_band": 5.5,
        "band_fc": 5.5,
        "band_lr": 5.5,
        "band_gra": 5.5,
        "band_p": 6.5,
    }
    session_queries = [q for q in client.queries if q["table"] == "sessions"]
    assert len(session_queries) == 2
    assert session_queries[1]["order"] == ("started_at", True)
    assert session_queries[1]["limit"] == 1
