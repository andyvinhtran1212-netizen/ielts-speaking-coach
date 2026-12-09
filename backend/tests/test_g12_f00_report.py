"""Unit tests for K-G12-F00R read-only weekly grading report script."""

from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from scripts import report_g12_f00_grading as rg  # noqa: E402


class _FakeQuery:
    def __init__(self, rows: list[dict], writes: list[tuple[str, str]]) -> None:
        self._rows = list(rows)
        self._writes = writes
        self._table = ""
        self._ranged = False

    def for_table(self, name: str) -> "_FakeQuery":
        self._table = name
        return self

    def select(self, cols: str) -> "_FakeQuery":
        # Verify no learner PII columns are requested in SELECT lists.
        forbidden = ("email", "full_name", "display_name", "student_id", "essay_text", "prompt_text")
        for col in forbidden:
            assert col not in cols, f"PII column {col!r} requested on {self._table}: {cols}"
        return self

    def eq(self, col: str, val: object) -> "_FakeQuery":
        self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    def in_(self, col: str, vals: list) -> "_FakeQuery":
        s = {str(v) for v in vals}
        self._rows = [r for r in self._rows if str(r.get(col)) in s]
        return self

    def gte(self, col: str, val: str) -> "_FakeQuery":
        self._rows = [r for r in self._rows if str(r.get(col) or "") >= val]
        return self

    def order(self, col: str) -> "_FakeQuery":
        self._rows = sorted(self._rows, key=lambda r: str(r.get(col) or ""))
        return self

    def range(self, start: int, end: int) -> "_FakeQuery":
        capped_end = min(end, start + 999)
        self._rows = self._rows[start:capped_end + 1]
        self._ranged = True
        return self

    def insert(self, *_a, **_kw):  # pragma: no cover - must never be called
        self._writes.append((self._table, "insert"))
        raise AssertionError("insert called in read-only script")

    def update(self, *_a, **_kw):  # pragma: no cover
        self._writes.append((self._table, "update"))
        raise AssertionError("update called in read-only script")

    def upsert(self, *_a, **_kw):  # pragma: no cover
        self._writes.append((self._table, "upsert"))
        raise AssertionError("upsert called in read-only script")

    def delete(self, *_a, **_kw):  # pragma: no cover
        self._writes.append((self._table, "delete"))
        raise AssertionError("delete called in read-only script")

    def execute(self):
        rows = self._rows if self._ranged else self._rows[:1000]
        return SimpleNamespace(data=list(rows))


class _FakeConn:
    def __init__(self, tables: dict[str, list[dict]]) -> None:
        self._tables = tables
        self.writes: list[tuple[str, str]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self._tables.get(name, []), self.writes).for_table(name)

    def rpc(self, *_a, **_kw):  # pragma: no cover
        self.writes.append(("rpc", "call"))
        raise AssertionError("rpc called in read-only script")


def _sample_db() -> _FakeConn:
    return _FakeConn({
        "cohorts": [
            {"id": "c-f00", "name": "G12-F00 · Chấm thử"},
            {"id": "c-other", "name": "IELTS Class B"},
        ],
        "writing_assignments": [
            # Week 49 (2026-11-30..12-06 VN):
            # a1: delivered in 12h, provenance 600s (10 min), on time <= deadline & SLA
            {
                "id": "a1",
                "cohort_id": "c-f00",
                "essay_id": "e1111111-1111-1111-1111-111111111111",
                "status": "delivered",
                "deadline": "2026-12-04T16:59:00Z",
                "created_at": "2026-11-30T01:00:00Z",
                "submitted_at": "2026-12-01T00:00:00Z",
                "delivered_at": "2026-12-01T12:00:00Z",
            },
            # a2: delivered in 36h, timestamps 1800s (30 min), on time <= SLA (48h)
            {
                "id": "a2",
                "cohort_id": "c-f00",
                "essay_id": "e2222222-2222-2222-2222-222222222222",
                "status": "delivered",
                "deadline": "2026-12-04T16:59:00Z",
                "created_at": "2026-11-30T01:00:00Z",
                "submitted_at": "2026-12-01T00:00:00Z",
                "delivered_at": "2026-12-02T12:00:00Z",
            },
            # a3: Week 50 (2026-12-07..12-13 VN): delivered in 60h (> 48h SLA), score_pairs timing 900s (15 min)
            {
                "id": "a3",
                "cohort_id": "c-f00",
                "essay_id": "e3333333-3333-3333-3333-333333333333",
                "status": "delivered",
                "deadline": "2026-12-08T12:00:00Z",
                "created_at": "2026-12-06T01:00:00Z",
                "submitted_at": "2026-12-06T20:00:00Z",  # 2026-12-07 03:00 VN = W50
                "delivered_at": "2026-12-09T08:00:00Z",
            },
            # a4: Week 50 open/waiting essay (submitted 20h before now, not delivered)
            {
                "id": "a4",
                "cohort_id": "c-f00",
                "essay_id": "e4444444-4444-4444-4444-444444444444",
                "status": "graded",
                "deadline": "2026-12-12T12:00:00Z",
                "created_at": "2026-12-07T01:00:00Z",
                "submitted_at": "2026-12-08T16:00:00Z",
                "delivered_at": None,
            },
            # a5: pending draft (not submitted -> ignored)
            {
                "id": "a5",
                "cohort_id": "c-f00",
                "essay_id": None,
                "status": "pending",
                "deadline": "2026-12-14T12:00:00Z",
                "created_at": "2026-12-08T01:00:00Z",
                "submitted_at": None,
                "delivered_at": None,
            },
            # a6: soft-deleted essay -> excluded
            {
                "id": "a6",
                "cohort_id": "c-f00",
                "essay_id": "e6666666-6666-6666-6666-666666666666",
                "status": "delivered",
                "deadline": None,
                "created_at": "2026-12-01T00:00:00Z",
                "submitted_at": "2026-12-01T00:00:00Z",
                "delivered_at": "2026-12-01T05:00:00Z",
            },
            # a-other: different cohort -> excluded under G12-F00 filter
            {
                "id": "a-other",
                "cohort_id": "c-other",
                "essay_id": "e9999999-9999-9999-9999-999999999999",
                "status": "delivered",
                "deadline": None,
                "created_at": "2026-12-01T00:00:00Z",
                "submitted_at": "2026-12-01T00:00:00Z",
                "delivered_at": "2026-12-01T02:00:00Z",
            },
        ],
        "writing_essays": [
            {
                "id": "e1111111-1111-1111-1111-111111111111",
                "status": "delivered",
                "sitting_id": None,
                "current_version": 2,
                "admin_review_started_at": "2026-12-01T11:30:00Z",
                "admin_reviewed_at": "2026-12-01T11:55:00Z",
                "created_at": "2026-12-01T00:00:00Z",
                "delivered_at": "2026-12-01T12:00:00Z",
                "deleted_at": None,
                "full_name": "Nguyen Van An",
                "email": "an@secret.example.com",
                "essay_text": "SECRET ESSAY BODY",
            },
            {
                "id": "e2222222-2222-2222-2222-222222222222",
                "status": "delivered",
                "sitting_id": None,
                "current_version": 1,
                "admin_review_started_at": "2026-12-02T11:00:00Z",
                "admin_reviewed_at": "2026-12-02T11:30:00Z",
                "created_at": "2026-12-01T00:00:00Z",
                "delivered_at": "2026-12-02T12:00:00Z",
                "deleted_at": None,
            },
            {
                "id": "e3333333-3333-3333-3333-333333333333",
                "status": "delivered",
                "sitting_id": None,
                "current_version": 1,
                "admin_review_started_at": None,
                "admin_reviewed_at": None,
                "created_at": "2026-12-06T20:00:00Z",
                "delivered_at": "2026-12-09T08:00:00Z",
                "deleted_at": None,
            },
            {
                "id": "e4444444-4444-4444-4444-444444444444",
                "status": "graded",
                "sitting_id": None,
                "current_version": 1,
                "admin_review_started_at": None,
                "admin_reviewed_at": None,
                "created_at": "2026-12-08T16:00:00Z",
                "delivered_at": None,
                "deleted_at": None,
            },
            {
                "id": "e6666666-6666-6666-6666-666666666666",
                "status": "delivered",
                "sitting_id": None,
                "current_version": 1,
                "created_at": "2026-12-01T00:00:00Z",
                "delivered_at": "2026-12-01T05:00:00Z",
                "deleted_at": "2026-12-02T00:00:00Z",
            },
            {
                "id": "e9999999-9999-9999-9999-999999999999",
                "status": "delivered",
                "sitting_id": None,
                "current_version": 1,
                "created_at": "2026-12-01T00:00:00Z",
                "delivered_at": "2026-12-01T02:00:00Z",
                "deleted_at": None,
            },
        ],
        "writing_feedback": [
            {
                "essay_id": "e1111111-1111-1111-1111-111111111111",
                "version": 2,
                "provenance": {"review_active_seconds": 600},
                "source": "admin_composed",
            },
        ],
        "writing_score_pairs": [
            {
                "essay_id": "e3333333-3333-3333-3333-333333333333",
                "review_active_seconds": 900,
                "delivered_at": "2026-12-09T08:00:00Z",
            },
        ],
    })


def test_weekly_aggregation_turnaround_waiting_sla_and_timing():
    db = _sample_db()
    now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    summary = rg.build_report(
        conn=db,
        cohort_name="g12-f00",
        since="28d",
        sla_hours=48.0,
        now=now,
    )

    assert db.writes == []
    assert summary.cohorts_matched == 1
    assert [w.week for w in summary.weeks] == ["2026-W49", "2026-W50"]

    w49, w50 = summary.weeks
    assert (w49.delivered_count, w49.submitted_count, w49.pending_count) == (2, 2, 0)
    assert w49.median_turnaround_hours == 24.0  # median(12h, 36h)
    assert w49.max_turnaround_hours == 36.0
    assert w49.longest_turnaround_essay_id == "e2222222-2222-2222-2222-222222222222"
    assert w49.sla_on_time_count == 2 and w49.sla_on_time_rate == 100.0
    assert w49.deadline_on_time_count == 2 and w49.deadline_total == 2
    assert w49.timed_essays == 2
    assert w49.total_grading_minutes == 40.0  # 10m provenance + 30m timestamps
    assert w49.median_grading_minutes == 20.0

    assert (w50.delivered_count, w50.submitted_count, w50.pending_count) == (1, 2, 1)
    assert w50.median_turnaround_hours == 60.0
    assert w50.sla_on_time_count == 0 and w50.sla_on_time_rate == 0.0
    assert w50.deadline_on_time_count == 2 and w50.deadline_total == 2  # a3 & a4 submitted before deadline
    assert w50.longest_open_wait_hours == 20.0
    assert w50.longest_open_wait_essay_id == "e4444444-4444-4444-4444-444444444444"
    assert w50.total_grading_minutes == 15.0  # score-pairs fallback 900s

    tot = summary.total
    assert (tot.delivered_count, tot.submitted_count, tot.pending_count) == (3, 4, 1)
    assert tot.median_turnaround_hours == 36.0  # median(12h, 36h, 60h)
    assert tot.max_turnaround_hours == 60.0
    assert tot.sla_on_time_count == 2 and tot.sla_on_time_rate == 66.7
    assert tot.total_grading_minutes == 55.0
    assert tot.median_grading_minutes == 15.0  # median(10m, 15m, 30m)


def test_zero_matching_cohorts_and_no_pii_in_outputs(monkeypatch, capsys):
    db = _sample_db()
    monkeypatch.setattr(rg, "supabase_admin", db)

    rc_empty = rg.main(["--cohort-name", "nonexistent-cohort", "--since", "7d"])
    assert rc_empty == 0
    out_empty = capsys.readouterr().out
    assert "cohorts=0" in out_empty

    rc_text = rg.main(["--cohort-name", "G12-F00", "--since", "all"])
    assert rc_text == 0
    text_out = capsys.readouterr().out
    assert "2026-W49" in text_out and "2026-W50" in text_out and "ALL" in text_out
    assert "Nguyen Van An" not in text_out
    assert "an@secret.example.com" not in text_out
    assert "SECRET ESSAY BODY" not in text_out

    rc_json = rg.main(["--cohort-id", "c-f00", "--since", "all", "--json"])
    assert rc_json == 0
    parsed = json.loads(capsys.readouterr().out)
    assert parsed["total"]["delivered_count"] == 3
    assert parsed["total"]["submitted_count"] == 4
    dumped = json.dumps(parsed)
    assert "Nguyen Van An" not in dumped and "an@secret.example.com" not in dumped


def test_score_pairs_table_missing_falls_back_cleanly():
    db = _sample_db()

    def _missing_pairs(name: str):
        if name == "writing_score_pairs":
            raise RuntimeError("relation does not exist")
        return _FakeQuery(db._tables.get(name, []), db.writes).for_table(name)

    db.table = _missing_pairs  # type: ignore[method-assign]
    summary = rg.build_report(
        conn=db,
        cohort_ids=["c-f00"],
        since="all",
        now=datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc),
    )
    assert summary.total.delivered_count == 3
    assert summary.total.timed_essays == 2
    assert summary.total.total_grading_minutes == 40.0


def test_score_pairs_real_db_error_is_raised():
    import pytest

    db = _sample_db()

    def _auth_error(name: str):
        if name == "writing_score_pairs":
            raise RuntimeError("connection refused")
        return _FakeQuery(db._tables.get(name, []), db.writes).for_table(name)

    db.table = _auth_error  # type: ignore[method-assign]
    with pytest.raises(RuntimeError, match="connection refused"):
        rg.build_report(
            conn=db,
            cohort_ids=["c-f00"],
            since="all",
            now=datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc),
        )


def test_open_pre_window_backlog_all_cohorts_45d_and_vn_date_until():
    db = _sample_db()
    # Assignment created 45d before --since=7d and delivered inside the 7d window
    db._tables["writing_assignments"].append({
        "id": "a-old-created",
        "cohort_id": "c-f00",
        "essay_id": "e7777777-7777-7777-7777-777777777777",
        "status": "delivered",
        "deadline": "2026-12-08T12:00:00Z",
        "created_at": "2026-10-15T00:00:00Z",
        "submitted_at": "2026-12-08T00:00:00Z",  # submitted before deadline
        "delivered_at": "2026-12-09T08:00:00Z",  # 2026-12-09 15:00 VN
    })
    # Open essay submitted 40d ago (outside --since 28d), still waiting
    db._tables["writing_assignments"].append({
        "id": "a-old-open",
        "cohort_id": "c-f00",
        "essay_id": "e8888888-8888-8888-8888-888888888888",
        "status": "graded",
        "deadline": None,
        "created_at": "2026-10-30T00:00:00Z",
        "submitted_at": "2026-10-30T12:00:00Z",
        "delivered_at": None,
    })
    db._tables["writing_essays"].extend([
        {
            "id": "e7777777-7777-7777-7777-777777777777",
            "status": "delivered",
            "sitting_id": None,
            "current_version": 1,
            "created_at": "2026-12-08T00:00:00Z",
            "delivered_at": "2026-12-09T08:00:00Z",
            "deleted_at": None,
        },
        {
            "id": "e8888888-8888-8888-8888-888888888888",
            "status": "graded",
            "sitting_id": None,
            "current_version": 1,
            "created_at": "2026-10-30T12:00:00Z",
            "delivered_at": None,
            "deleted_at": None,
        },
    ])

    now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    # 1) Pre-window open essay (40d = 960h) surfaces in total.pending_count & longest_open_wait_*
    # and date-only `--until 2026-12-09` includes 2026-12-09T08:00:00Z (15:00 VN).
    r_f00 = rg.build_report(
        conn=db,
        cohort_ids=["c-f00"],
        since="28d",
        until="2026-12-09",
        now=now,
    )
    assert r_f00.total.pending_count == 2  # a4 (20h) + a-old-open (960h)
    assert r_f00.total.longest_open_wait_hours == 960.0
    assert r_f00.total.longest_open_wait_essay_id == "e8888888-8888-8888-8888-888888888888"
    assert r_f00.total.delivered_count == 4  # includes a-old-created delivered 2026-12-09T08:00Z
    # Student deadline_on_time checks submitted_dt <= deadline_dt (a1, a2, a3, a4, a-old-created)
    assert r_f00.total.deadline_total == 5
    assert r_f00.total.deadline_on_time_count == 5
    assert "until=" in rg.format_report(r_f00)

    # 2) All-cohorts query with --since 7d must still include a-old-created (created 45d before --since)
    r_all_7d = rg.build_report(conn=db, since="7d", until="2026-12-09", now=now)
    r_f00_7d = rg.build_report(conn=db, cohort_ids=["c-f00"], since="7d", until="2026-12-09", now=now)
    assert r_all_7d.total.delivered_count == r_f00_7d.total.delivered_count
    assert r_all_7d.total.longest_open_wait_hours == 960.0


def test_cli_help_succeeds_without_supabase_url():
    import os
    import subprocess

    env = {k: v for k, v in os.environ.items() if not k.startswith("SUPABASE")}
    env["PYTHONPATH"] = str(Path(__file__).resolve().parent.parent)
    proc = subprocess.run(
        [sys.executable, str(Path(__file__).resolve().parent.parent / "scripts" / "report_g12_f00_grading.py"), "--help"],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    assert "G12-F00" in proc.stdout


def test_build_report_loads_env_before_importing_database(monkeypatch):
    import builtins
    import types

    events: list[str] = []
    fake_db = _FakeConn({})
    _missing = object()
    tracked_mods = ("database", "services.essay_service", "services.writing_score_pairs")
    services_pkg_before = sys.modules.get("services")
    prev_mods = {name: sys.modules.pop(name, _missing) for name in tracked_mods}
    prev_service_attrs = {
        attr: (
            services_pkg_before.__dict__.pop(attr, _missing)
            if services_pkg_before is not None
            else _missing
        )
        for attr in ("essay_service", "writing_score_pairs")
    }

    monkeypatch.setattr(rg, "supabase_admin", None)
    monkeypatch.setattr(rg._script_env, "load_env", lambda: events.append("load_env"))

    real_import = builtins.__import__

    def tracking_import(name, globals=None, locals=None, fromlist=(), level=0):
        if name == "database" and "database" not in sys.modules:
            events.append("database_import")
            mod = types.ModuleType("database")
            mod.supabase_admin = fake_db
            sys.modules["database"] = mod
            return mod
        return real_import(name, globals, locals, fromlist, level)

    monkeypatch.setattr(builtins, "__import__", tracking_import)

    try:
        summary = rg.build_report(cohort_ids=["c-empty"], now=datetime(2026, 12, 9, 12, 0, tzinfo=timezone.utc))
    finally:
        for name, mod in prev_mods.items():
            if mod is _missing:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod
        services_pkg_after = sys.modules.get("services")
        if services_pkg_after is not None:
            for attr, val in prev_service_attrs.items():
                if val is _missing:
                    services_pkg_after.__dict__.pop(attr, None)
                else:
                    setattr(services_pkg_after, attr, val)
    assert summary.cohorts_matched == 1
    assert summary.total.submitted_count == 0
    assert events.index("load_env") < events.index("database_import")
    assert "Asia/Ho_Chi_Minh next-day 00:00" in summary.notes
    assert "pre-window open essays" in summary.notes
    assert "Note:" in rg.format_report(summary)


def test_fetch_by_in_paginates_cohort_exceeding_1000_rows():
    total_rows = 1205
    assignments = []
    essays = []
    for idx in range(total_rows):
        eid = f"e{idx:07d}-0000-0000-0000-000000000000"
        assignments.append({
            "id": f"a-{idx:04d}",
            "cohort_id": "c-big",
            "essay_id": eid,
            "status": "delivered",
            "deadline": None,
            "created_at": "2026-12-01T00:00:00Z",
            "submitted_at": "2026-12-01T00:00:00Z",
            "delivered_at": "2026-12-01T06:00:00Z",
        })
        essays.append({
            "id": eid,
            "status": "delivered",
            "sitting_id": None,
            "current_version": 1,
            "created_at": "2026-12-01T00:00:00Z",
            "delivered_at": "2026-12-01T06:00:00Z",
            "deleted_at": None,
        })
    db = _FakeConn({
        "cohorts": [{"id": "c-big", "name": "G12-F00 Big"}],
        "writing_assignments": assignments,
        "writing_essays": essays,
        "writing_feedback": [],
        "writing_score_pairs": [],
    })
    summary = rg.build_report(
        conn=db,
        cohort_ids=["c-big"],
        since="all",
        now=datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc),
    )
    assert summary.total.submitted_count == total_rows
    assert summary.total.delivered_count == total_rows
    assert summary.total.turnaround_sample_count == total_rows


def test_until_snapshot_keeps_post_cutoff_returns_and_caps_open_wait():
    now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    # 1) Returned AFTER `--until 2026-12-05T12:00:00Z` -> open at cutoff, wait capped at 30h.
    db_after_return = _FakeConn({
        "cohorts": [{"id": "c-f00", "name": "G12-F00"}],
        "writing_assignments": [{
            "id": "a-post",
            "cohort_id": "c-f00",
            "essay_id": "e-post-1111-1111-1111-111111111111",
            "status": "delivered",
            "deadline": None,
            "created_at": "2026-12-04T06:00:00Z",
            "submitted_at": "2026-12-04T06:00:00Z",
            "delivered_at": "2026-12-07T06:00:00Z",
        }],
        "writing_essays": [{
            "id": "e-post-1111-1111-1111-111111111111",
            "status": "delivered",
            "sitting_id": None,
            "current_version": 1,
            "admin_review_started_at": "2026-12-07T05:00:00Z",
            "admin_reviewed_at": "2026-12-07T05:30:00Z",
            "created_at": "2026-12-04T06:00:00Z",
            "delivered_at": "2026-12-07T06:00:00Z",
            "deleted_at": None,
        }],
        "writing_feedback": [],
        "writing_score_pairs": [],
    })
    snap_returned_after = rg.build_report(
        conn=db_after_return,
        cohort_ids=["c-f00"],
        since="all",
        until="2026-12-05T12:00:00Z",
        now=now,
    )
    assert snap_returned_after.total.submitted_count == 1
    assert snap_returned_after.total.delivered_count == 0
    assert snap_returned_after.total.pending_count == 1
    assert snap_returned_after.total.longest_open_wait_hours == 30.0
    assert snap_returned_after.total.timed_essays == 0

    # 2) Still unreturned at report time `now`, wait STILL capped at `--until` (30h, not 126h).
    db_still_open = _FakeConn({
        "cohorts": [{"id": "c-f00", "name": "G12-F00"}],
        "writing_assignments": [{
            "id": "a-open",
            "cohort_id": "c-f00",
            "essay_id": "e-open-2222-2222-2222-222222222222",
            "status": "graded",
            "deadline": None,
            "created_at": "2026-12-04T06:00:00Z",
            "submitted_at": "2026-12-04T06:00:00Z",
            "delivered_at": None,
        }],
        "writing_essays": [{
            "id": "e-open-2222-2222-2222-222222222222",
            "status": "graded",
            "sitting_id": None,
            "current_version": 1,
            "created_at": "2026-12-04T06:00:00Z",
            "delivered_at": None,
            "deleted_at": None,
        }],
        "writing_feedback": [],
        "writing_score_pairs": [],
    })
    snap_still_open = rg.build_report(
        conn=db_still_open,
        cohort_ids=["c-f00"],
        since="all",
        until="2026-12-05T12:00:00Z",
        now=now,
    )
    assert snap_still_open.total.submitted_count == 1
    assert snap_still_open.total.delivered_count == 0
    assert snap_still_open.total.pending_count == 1
    assert snap_still_open.total.longest_open_wait_hours == 30.0


def test_commitment_sla_2_of_2_vs_2_of_3_and_before_after_late_return():
    now = datetime(2026, 12, 9, 12, 0, 0, tzinfo=timezone.utc)
    # 2 returned <=48h (10h, 40h), 1 overdue unreturned (72h > 48h), 1 not yet due (12h <= 48h)
    db = _FakeConn({
        "cohorts": [{"id": "c-f00", "name": "G12-F00"}],
        "writing_assignments": [
            {
                "id": "a-on1", "cohort_id": "c-f00",
                "essay_id": "e-on1-0000-0000-0000-000000000001",
                "status": "delivered", "deadline": None,
                "created_at": "2026-12-07T00:00:00Z",
                "submitted_at": "2026-12-07T00:00:00Z",
                "delivered_at": "2026-12-07T10:00:00Z",  # 10h
            },
            {
                "id": "a-on2", "cohort_id": "c-f00",
                "essay_id": "e-on2-0000-0000-0000-000000000002",
                "status": "delivered", "deadline": None,
                "created_at": "2026-12-07T00:00:00Z",
                "submitted_at": "2026-12-07T00:00:00Z",
                "delivered_at": "2026-12-08T16:00:00Z",  # 40h
            },
            {
                "id": "a-ovd", "cohort_id": "c-f00",
                "essay_id": "e-ovd-0000-0000-0000-000000000003",
                "status": "graded", "deadline": None,
                "created_at": "2026-12-06T12:00:00Z",
                "submitted_at": "2026-12-06T12:00:00Z",  # 72h open before now
                "delivered_at": None,
            },
            {
                "id": "a-nyd", "cohort_id": "c-f00",
                "essay_id": "e-nyd-0000-0000-0000-000000000004",
                "status": "graded", "deadline": None,
                "created_at": "2026-12-09T00:00:00Z",
                "submitted_at": "2026-12-09T00:00:00Z",  # 12h open before now
                "delivered_at": None,
            },
        ],
        "writing_essays": [
            {
                "id": "e-on1-0000-0000-0000-000000000001", "status": "delivered",
                "sitting_id": None, "current_version": 1,
                "created_at": "2026-12-07T00:00:00Z", "delivered_at": "2026-12-07T10:00:00Z", "deleted_at": None,
            },
            {
                "id": "e-on2-0000-0000-0000-000000000002", "status": "delivered",
                "sitting_id": None, "current_version": 1,
                "created_at": "2026-12-07T00:00:00Z", "delivered_at": "2026-12-08T16:00:00Z", "deleted_at": None,
            },
            {
                "id": "e-ovd-0000-0000-0000-000000000003", "status": "graded",
                "sitting_id": None, "current_version": 1,
                "created_at": "2026-12-06T12:00:00Z", "delivered_at": None, "deleted_at": None,
            },
            {
                "id": "e-nyd-0000-0000-0000-000000000004", "status": "graded",
                "sitting_id": None, "current_version": 1,
                "created_at": "2026-12-09T00:00:00Z", "delivered_at": None, "deleted_at": None,
            },
        ],
        "writing_feedback": [],
        "writing_score_pairs": [],
    })

    before = rg.build_report(conn=db, cohort_ids=["c-f00"], since="all", sla_hours=48.0, now=now)
    tot_b = before.total
    assert tot_b.delivered_count == 2
    assert tot_b.turnaround_sample_count == 2
    assert tot_b.sla_on_time_count == 2
    assert tot_b.sla_on_time_rate == 100.0        # returned-only 2/2
    assert tot_b.due_by_cutoff_count == 3
    assert tot_b.commitment_sla_rate == 66.7       # commitment 2/3
    assert tot_b.overdue_unreturned_count == 1
    assert tot_b.not_yet_due_count == 1

    rendered_before = rg.format_report(before)
    assert "not approved commitment" in rendered_before
    assert "not an approved G12-F00 commitment" in rendered_before
    assert "(2/2)" in rendered_before
    assert "2/2 (100.0%)" in rendered_before
    assert "2/3 (66.7%) [ovd=1,nyd=1]" in rendered_before

    # Now return the overdue essay late (73h > 48h): returned-only rate drops to 2/3,
    # while commitment denominator stays invariant at 3 (2/3 = 66.7%).
    later = datetime(2026, 12, 9, 13, 0, 0, tzinfo=timezone.utc)
    db._tables["writing_assignments"][2]["status"] = "delivered"
    db._tables["writing_assignments"][2]["delivered_at"] = "2026-12-09T13:00:00Z"
    db._tables["writing_essays"][2]["status"] = "delivered"
    db._tables["writing_essays"][2]["delivered_at"] = "2026-12-09T13:00:00Z"

    after = rg.build_report(conn=db, cohort_ids=["c-f00"], since="all", sla_hours=48.0, now=later)
    tot_a = after.total
    assert tot_a.delivered_count == 3
    assert tot_a.turnaround_sample_count == 3
    assert tot_a.sla_on_time_count == 2
    assert tot_a.sla_on_time_rate == 66.7
    assert tot_a.due_by_cutoff_count == 3
    assert tot_a.commitment_sla_rate == 66.7
    assert tot_a.overdue_unreturned_count == 0
    assert tot_a.not_yet_due_count == 1
