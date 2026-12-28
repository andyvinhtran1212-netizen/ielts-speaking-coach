"""Tests for INCIDENT-FULLTEST-UNFINALIZED-1 (Mục 744 · D-892)."""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from routers import sessions as sessions_router
from services import error_log_grouping as grouping
from services import incident_inbox


class _FakeQuery:
    def __init__(self, rows: list[dict], *, fail: bool = False):
        self._rows = list(rows)
        self._fail = fail
        self._ops: list[tuple] = []
        self._update_payload = None

    def select(self, *_a, **_kw):
        return self

    def eq(self, col, val):
        self._rows = [r for r in self._rows if r.get(col) == val]
        self._ops.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._rows = [r for r in self._rows if r.get(col) in allowed]
        return self

    @property
    def not_(self):
        class _Not:
            def __init__(self, q):
                self._q = q

            def is_(self, col, val):
                if val == "null":
                    self._q._rows = [r for r in self._q._rows if r.get(col) is not None]
                self._q._ops.append(("not.is", col, val))
                return self._q

        return _Not(self)

    def order(self, *_a, **_kw):
        return self

    def range(self, start, end):
        self._rows = self._rows[start:end + 1]
        return self

    def limit(self, n):
        self._rows = self._rows[:n]
        return self

    def update(self, payload):
        self._update_payload = payload
        return self

    def execute(self):
        if self._fail:
            raise RuntimeError("db unavailable")
        if self._update_payload is not None:
            for r in self._rows:
                r.update(self._update_payload)
        return SimpleNamespace(data=list(self._rows))


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_status: str | None = None):
        self.tables = tables
        self.fail_status = fail_status
        self.updates: list[dict] = []

    def table(self, name: str):
        rows = self.tables.get(name, [])
        if name == "sessions" and self.fail_status is not None:
            q = _FakeQuery(rows)
            orig_eq = q.eq

            def tracked_eq(col, val):
                if col == "status" and val == self.fail_status:
                    q._fail = True
                return orig_eq(col, val)

            q.eq = tracked_eq
            return q
        return _FakeQuery(rows)


def _session(sid: str, **overrides) -> dict:
    base = {
        "id": sid,
        "user_id": "learner-1",
        "mode": "test_full",
        "part": 1,
        "status": "analysis_failed",
        "overall_band": None,
        "error_code": None,
        "failed_step": None,
        "last_error_at": None,
        "started_at": "2026-12-23T10:00:00+00:00",
    }
    base.update(overrides)
    return base


def test_four_cases_and_three_parts_share_one_finalize_group(monkeypatch):
    # 1) analysis_failed missing response -> finalize group
    # 2) analysis_failed all graded (not completed yet) -> finalize group
    # 3) analysis_failed WITH failed response -> response row ONLY, old fingerprint preserved
    # 4) grading_failed -> existing grading_failed group
    # 5) 3 parts of same learner all analysis_failed -> 1 group, count=3, 1 learner
    tables = {
        "sessions": [
            _session("s-p1", part=1, last_error_at="2026-12-23T10:05:00+00:00"),
            _session("s-p2", part=2, last_error_at="2026-12-23T10:06:00+00:00"),
            _session("s-p3", part=3, last_error_at="2026-12-23T10:07:00+00:00"),
            _session("s-with-failed-resp", part=1),
            _session("s-degraded", part=2, status="grading_failed"),
        ],
        "responses": [
            {
                "id": "r-fail-1",
                "session_id": "s-with-failed-resp",
                "grading_status": "failed",
                "stt_status": "completed",
                "recorded_at": "2026-12-23T10:08:00+00:00",
                "persisted_at": None,
                "last_regraded_at": None,
            }
        ],
    }
    monkeypatch.setattr(incident_inbox, "supabase_admin", _FakeDB(tables))
    monkeypatch.setattr(incident_inbox, "_recovered_session_ids", lambda _s: set())

    groups, truncated, _ = incident_inbox._read_grading()
    assert truncated is False

    fp_finalize = grouping.fingerprint("speaking", "finalize", "test_full")
    fp_resp = grouping.fingerprint("speaking", "grading", "test_full:part1")
    fp_degraded = grouping.fingerprint("speaking", "grading_failed", "test_full:part2")

    assert set(groups.keys()) == {fp_finalize, fp_resp, fp_degraded}

    fin = groups[fp_finalize]
    assert fin.title == "Full Test Speaking chưa chốt được điểm"
    assert fin.count == 3
    assert fin.learner_ids == {"learner-1"}
    assert set(fin.record_ids) == {"session:s-p1", "session:s-p2", "session:s-p3"}
    assert set(fin.open_record_ids) == {"session:s-p1", "session:s-p2", "session:s-p3"}
    assert fin.technical["step"] == "finalize"
    assert fin.technical["kind"] == "test_full"

    resp_g = groups[fp_resp]
    assert resp_g.count == 1
    assert resp_g.record_ids == ["response:r-fail-1"]

    deg_g = groups[fp_degraded]
    assert deg_g.count == 1
    assert deg_g.record_ids == ["session:s-degraded"]


def test_session_with_error_code_keeps_existing_group(monkeypatch):
    tables = {
        "sessions": [
            _session("s-err", part=2, error_code="stt_failed", failed_step="stt"),
        ],
        "responses": [],
    }
    monkeypatch.setattr(incident_inbox, "supabase_admin", _FakeDB(tables))
    monkeypatch.setattr(incident_inbox, "_recovered_session_ids", lambda _s: set())

    groups, _, _ = incident_inbox._read_grading()
    fp_old = grouping.fingerprint("speaking", "stt", "test_full:part2")
    assert set(groups.keys()) == {fp_old}


def test_rescued_session_leaves_or_moves_to_grading_failed(monkeypatch):
    # After "Tổng hợp lại" succeeds -> status='completed' -> leaves group.
    tables = {
        "sessions": [_session("s1", status="completed", overall_band=6.5)],
        "responses": [],
    }
    monkeypatch.setattr(incident_inbox, "supabase_admin", _FakeDB(tables))
    monkeypatch.setattr(incident_inbox, "_recovered_session_ids", lambda _s: set())
    groups, _, _ = incident_inbox._read_grading()
    assert groups == {}

    # Partial rescue -> status='grading_failed' -> moves to existing grading_failed group.
    tables["sessions"] = [_session("s1", part=1, status="grading_failed")]
    monkeypatch.setattr(incident_inbox, "supabase_admin", _FakeDB(tables))
    groups, _, _ = incident_inbox._read_grading()
    fp_degraded = grouping.fingerprint("speaking", "grading_failed", "test_full:part1")
    assert set(groups.keys()) == {fp_degraded}


def test_bg_finalize_sets_last_error_at_without_error_code_and_reopens_closed_group(monkeypatch):
    session_a = _session("s-a", status="submitted", started_at="2026-12-23T10:00:00+00:00", last_error_at=None)
    session_b = _session("s-b", status="submitted", started_at="2026-12-23T10:20:00+00:00", last_error_at="2026-12-23T10:25:00+00:00")
    db = _FakeDB({"sessions": [session_a, session_b], "responses": []})

    monkeypatch.setattr(sessions_router, "supabase_admin", db)
    monkeypatch.setattr(sessions_router, "_check_all_responses_graded", lambda _ids: False)
    monkeypatch.setattr(sessions_router, "observe_speaking_background", lambda _ids: asyncio.sleep(0))
    # Skip grace polling sleeps
    async def _fast_sleep(_sec):
        return None
    monkeypatch.setattr(sessions_router.asyncio, "sleep", _fast_sleep)

    asyncio.run(sessions_router._bg_finalize_full_test(["s-a"]))
    assert session_a["status"] == "analysis_failed"
    assert session_a["error_code"] is None
    assert session_a["last_error_at"] is not None

    # Exception branch also writes last_error_at without error_code
    session_c = _session("s-c", status="submitted", started_at="2026-12-23T10:05:00+00:00", last_error_at=None)
    db_exc = _FakeDB({"sessions": [session_c], "responses": []})
    monkeypatch.setattr(sessions_router, "supabase_admin", db_exc)
    monkeypatch.setattr(sessions_router, "_check_all_responses_graded", lambda _ids: True)

    def _boom(_sid):
        raise RuntimeError("complete boom")

    monkeypatch.setattr(sessions_router, "_complete_session_internal", _boom)
    asyncio.run(sessions_router._bg_finalize_full_test(["s-c"]))
    assert session_c["status"] == "analysis_failed"
    assert session_c["error_code"] is None
    assert session_c["last_error_at"] is not None

    # Reopen check (Bản 1.1 DoD): B started 10:20, failed 10:25, closed at 10:25;
    # A started 10:00, failed at 10:40 -> group last_at is 10:40 > 10:25 -> reopens!
    a_later = _session("s-a", started_at="2026-12-23T10:00:00+00:00", last_error_at="2026-12-23T10:40:00+00:00")
    b_earlier = _session("s-b", started_at="2026-12-23T10:20:00+00:00", last_error_at="2026-12-23T10:25:00+00:00")
    groups = grouping.group_grading([b_earlier, a_later], [])
    fp = grouping.fingerprint("speaking", "finalize", "test_full")
    g = groups[fp]
    assert g.last_at == "2026-12-23T10:40:00+00:00"
    assert incident_inbox.watermark({"last_seen_at": "2026-12-23T10:25:00+00:00"}) < incident_inbox._parse(g.last_at)


def test_analysis_failed_query_failure_marks_grading_source_failed(monkeypatch):
    monkeypatch.setattr(
        incident_inbox,
        "supabase_admin",
        _FakeDB({"sessions": [], "responses": []}, fail_status="analysis_failed"),
    )
    monkeypatch.setattr(incident_inbox, "staff_ids", lambda: set())
    snap = incident_inbox.snapshot(("grading",))
    assert "grading" in snap.sources_failed
    assert snap.groups == {}
