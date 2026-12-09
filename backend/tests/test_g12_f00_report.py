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
        self._rows = self._rows[start:end + 1]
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
        return SimpleNamespace(data=list(self._rows))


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
    assert w50.deadline_on_time_count == 0 and w50.deadline_total == 1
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
