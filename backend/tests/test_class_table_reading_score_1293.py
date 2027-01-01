"""1293 · CLASS-TABLE-READING-NO-CORRECT-COUNT-1 (D-1700).

Verifies ``assignment_tally`` and ``student_work`` return ``raw_score`` /
``max_score`` for ``reading_attempt`` items via ``_listening_item_score_fields``
(without Listening-only ``score_mode`` / ``self_check_count`` keys), skip empty
``grading_details`` or ``score=None``, avoid reading the opposite skill's table,
and render ``"1/27 câu đúng"`` through the real web model helper.
"""

from __future__ import annotations

import asyncio
import json
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin_class_assignments as mod


_REPO = Path(__file__).resolve().parents[2]
_WEB_MODEL = _REPO / "frontend" / "lib" / "admin-class-submissions-model.mjs"


class _Resp:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters: list[tuple[str, str, object]] = []
        self.range_bounds: tuple[int, int] | None = None

    def select(self, *_args):
        return self

    def eq(self, col: str, val: object):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, values):
        self.filters.append(("in", col, set(values)))
        return self

    def is_(self, col: str, val: object):
        self.filters.append(("is", col, val))
        return self

    def or_(self, *_args):
        return self

    def order(self, *_args, **_kwargs):
        return self

    def range(self, start: int, end: int):
        self.range_bounds = (start, end)
        return self

    def limit(self, *_args):
        return self

    def execute(self):
        self.db.table_reads.append(self.table)
        if self.table in self.db.fail_tables:
            raise RuntimeError(f"{self.table} read failed")
        rows = [dict(r) for r in self.db.tables.get(self.table, [])]
        for op, col, val in self.filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "in":
                rows = [r for r in rows if r.get(col) in val]
            elif op == "is":
                rows = [r for r in rows if (r.get(col) is None if val == "null" else r.get(col) == val)]
        if self.range_bounds is not None:
            start, end = self.range_bounds
            rows = rows[start:end + 1]
        return _Resp(rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: set[str] | None = None):
        self.tables = tables
        self.fail_tables = fail_tables or set()
        self.table_reads: list[str] = []

    def table(self, name: str):
        return _Query(self, name)


def _wire(monkeypatch, db: _FakeDB):
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    monkeypatch.setattr(mod, "_require_cohort", lambda cid: {"id": cid, "is_active": True, "archived_at": None})
    monkeypatch.setattr(mod, "student_is_active_in_cohort", lambda *_a, **_k: True)
    monkeypatch.setattr(mod, "reconcile_ledger_from_sessions", lambda *_a, **_k: None)
    monkeypatch.setattr(mod, "reconcile_test_attempts", lambda *_a, **_k: None)
    monkeypatch.setattr(mod, "reconcile_course_items", lambda *_a, **_k: None)


def _details(count: int, *, self_check: bool = False) -> list[dict]:
    return [
        {"question_id": f"q{i}", "is_correct": i == 0, **({"self_check": True} if self_check else {})}
        for i in range(count)
    ]


def _tally_db(items, *, reading_attempts=None, listening_attempts=None, memberships=None, students=None, fail_tables=None):
    return _FakeDB({
        "class_assignments": [{
            "id": "a-1", "cohort_id": "c-1", "skill": "reading", "title": "Đề ngắn",
            "status": "published", "due_at": "2026-12-30T12:00:00+00:00", "content_config": {},
        }],
        "class_assignment_items": items,
        "students": students if students is not None else [
            {"id": f"s-{i}", "full_name": f"HV {i}", "student_code": f"C{i}", "user_id": f"u-{i}", "cohort_id": "c-1"}
            for i in range(1, len(items) + 1)
        ],
        "student_cohort_memberships": memberships if memberships is not None else [
            {"student_id": f"s-{i}", "cohort_id": "c-1", "is_active": True, "left_at": None}
            for i in range(1, len(items) + 1)
        ],
        "reading_test_attempts": reading_attempts or [],
        "listening_test_attempts": listening_attempts or [],
        "listening_tests": [],
        "course_writing_submissions": [],
    }, fail_tables=fail_tables)


def test_assignment_tally_reading_counts_band_left_and_missing_details(monkeypatch):
    items = [
        {"id": "it-1", "assignment_id": "a-1", "student_id": "s-1", "submitted_at": "2026-12-28T10:00:00+00:00",
         "score": None, "state": "submitted", "artifact_kind": "reading_attempt", "artifact_id": "ra-1"},
        {"id": "it-2", "assignment_id": "a-1", "student_id": "s-2", "submitted_at": "2026-12-28T10:00:00+00:00",
         "score": None, "state": "submitted", "artifact_kind": "reading_attempt", "artifact_id": "ra-0"},
        {"id": "it-3", "assignment_id": "a-1", "student_id": "s-3", "submitted_at": "2026-12-28T10:00:00+00:00",
         "score": 7.0, "state": "submitted", "artifact_kind": "reading_attempt", "artifact_id": "ra-40"},
        {"id": "it-4", "assignment_id": "a-1", "student_id": "s-4", "submitted_at": "2026-12-28T10:00:00+00:00",
         "score": None, "state": "submitted", "artifact_kind": "reading_attempt", "artifact_id": "ra-empty"},
        {"id": "it-5", "assignment_id": "a-1", "student_id": "s-5", "submitted_at": "2026-12-28T10:00:00+00:00",
         "score": None, "state": "submitted", "artifact_kind": "reading_attempt", "artifact_id": "ra-null"},
        {"id": "it-6", "assignment_id": "a-1", "student_id": "s-6", "submitted_at": None,
         "score": None, "state": "returned", "artifact_kind": "reading_attempt", "artifact_id": "ra-ret"},
        {"id": "it-7", "assignment_id": "a-1", "student_id": "s-7", "submitted_at": "2026-12-28T10:00:00+00:00",
         "score": None, "state": "submitted", "artifact_kind": "reading_attempt", "artifact_id": "ra-left"},
    ]
    reading_attempts = [
        {"id": "ra-1", "score": 1, "grading_details": _details(27)},
        {"id": "ra-0", "score": 0, "grading_details": _details(27)},
        {"id": "ra-40", "score": 30, "grading_details": _details(40)},
        {"id": "ra-empty", "score": 0, "grading_details": []},
        {"id": "ra-null", "score": None, "grading_details": _details(27)},
        {"id": "ra-ret", "score": 5, "grading_details": _details(27)},
        {"id": "ra-left", "score": 1, "grading_details": _details(27)},
    ]
    memberships = [
        {"student_id": f"s-{i}", "cohort_id": "c-1", "is_active": i != 7,
         "left_at": "2026-12-29T00:00:00+00:00" if i == 7 else None}
        for i in range(1, 8)
    ]
    db = _tally_db(items, reading_attempts=reading_attempts, memberships=memberships)
    _wire(monkeypatch, db)

    out = asyncio.run(mod.assignment_tally("c-1", "a-1", authorization="Bearer x"))
    by_id = {row["student_id"]: row for row in out["students"]}

    assert by_id["s-1"]["raw_score"] == 1 and by_id["s-1"]["max_score"] == 27
    assert "score_mode" not in by_id["s-1"] and "self_check_count" not in by_id["s-1"]
    assert by_id["s-2"]["raw_score"] == 0 and by_id["s-2"]["max_score"] == 27
    assert by_id["s-3"]["score"] == 7.0 and by_id["s-3"]["raw_score"] == 30 and by_id["s-3"]["max_score"] == 40
    for sid in ("s-4", "s-5"):
        assert "raw_score" not in by_id[sid] and "max_score" not in by_id[sid]
        assert "score_mode" not in by_id[sid] and "self_check_count" not in by_id[sid]
    assert by_id["s-7"]["raw_score"] == 1 and by_id["s-7"]["max_score"] == 27
    # Reading-only assignment MUST NOT query listening_test_attempts.
    assert "reading_test_attempts" in db.table_reads
    assert "listening_test_attempts" not in db.table_reads

    # Verify real web model labels via Node.
    script = f"""
import {{ listeningRawScoreLabel }} from {json.dumps(_WEB_MODEL.as_uri())};
const rows = {json.dumps(by_id)};
console.log(JSON.stringify({{
  one: listeningRawScoreLabel(rows['s-1']),
  zero: listeningRawScoreLabel(rows['s-2']),
  fullBand: listeningRawScoreLabel(rows['s-3']),
  empty: listeningRawScoreLabel(rows['s-4']),
  nullScore: listeningRawScoreLabel(rows['s-5']),
  returned: listeningRawScoreLabel(rows['s-6']),
  left: listeningRawScoreLabel(rows['s-7']),
}}));
"""
    res = subprocess.run(["node", "--input-type=module", "-e", script], capture_output=True, text=True, check=True)
    labels = json.loads(res.stdout)
    assert labels == {
        "one": "1/27 câu đúng",
        "zero": "0/27 câu đúng",
        "fullBand": None,
        "empty": None,
        "nullScore": None,
        "returned": None,
        "left": "1/27 câu đúng",
    }


def test_student_work_mixes_reading_and_listening_correctly(monkeypatch):
    db = _FakeDB({
        "students": [{"id": "s-1", "full_name": "HV 1", "student_code": "C1", "user_id": "u-1", "cohort_id": "c-1"}],
        "class_assignments": [
            {"id": "a-r", "cohort_id": "c-1", "skill": "reading", "title": "Đọc ngắn", "status": "published", "due_at": None, "content_config": {}},
            {"id": "a-l", "cohort_id": "c-1", "skill": "listening", "title": "Nghe ngắn", "status": "published", "due_at": None, "content_config": {}},
        ],
        "class_assignment_items": [
            {"id": "it-r", "assignment_id": "a-r", "student_id": "s-1", "submitted_at": "2026-12-28T10:00:00+00:00",
             "score": None, "state": "submitted", "artifact_kind": "reading_attempt", "artifact_id": "ra-1"},
            {"id": "it-l", "assignment_id": "a-l", "student_id": "s-1", "submitted_at": "2026-12-28T10:00:00+00:00",
             "score": None, "state": "submitted", "artifact_kind": "listening_attempt", "artifact_id": "la-1"},
        ],
        "reading_test_attempts": [{"id": "ra-1", "score": 1, "grading_details": _details(27)}],
        "listening_test_attempts": [{"id": "la-1", "score": 0, "grading_details": _details(20)}],
        "listening_tests": [],
        "course_writing_submissions": [],
    })
    _wire(monkeypatch, db)

    out = asyncio.run(mod.student_work("c-1", "s-1", authorization="Bearer x"))
    by_asg = {row["assignment_id"]: row for row in out["items"]}

    assert by_asg["a-r"]["raw_score"] == 1 and by_asg["a-r"]["max_score"] == 27
    assert "score_mode" not in by_asg["a-r"] and "self_check_count" not in by_asg["a-r"]
    assert by_asg["a-l"]["raw_score"] == 0 and by_asg["a-l"]["max_score"] == 20
    assert by_asg["a-l"]["score_mode"] == "scored" and by_asg["a-l"]["self_check_count"] == 0


def test_listening_only_never_reads_reading_table(monkeypatch):
    db = _tally_db(
        [{"id": "it-l", "assignment_id": "a-1", "student_id": "s-1", "submitted_at": "2026-12-28T10:00:00+00:00",
          "score": None, "state": "submitted", "artifact_kind": "listening_attempt", "artifact_id": "la-1"}],
        listening_attempts=[{"id": "la-1", "score": 0, "grading_details": _details(20)}],
    )
    _wire(monkeypatch, db)

    asyncio.run(mod.assignment_tally("c-1", "a-1", authorization="Bearer x"))
    assert "listening_test_attempts" in db.table_reads
    assert "reading_test_attempts" not in db.table_reads


def test_reading_attempt_read_error_is_not_swallowed(monkeypatch):
    db = _tally_db(
        [{"id": "it-r", "assignment_id": "a-1", "student_id": "s-1", "submitted_at": "2026-12-28T10:00:00+00:00",
          "score": None, "state": "submitted", "artifact_kind": "reading_attempt", "artifact_id": "ra-1"}],
        fail_tables={"reading_test_attempts"},
    )
    _wire(monkeypatch, db)

    with pytest.raises(RuntimeError, match="reading_test_attempts read failed"):
        asyncio.run(mod.assignment_tally("c-1", "a-1", authorization="Bearer x"))
