"""Mục 902 (D-1174, STUDENT-TODAY-MOCK-EXAMS-1): open mock exams on Today."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from services import student_tests as stt
from services import student_today as st

NOW = datetime(2026, 12, 25, 8, 0, tzinfo=timezone.utc)
USER_ID = "u-902"


class _Query:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple[str, str, object]] = []

    def select(self, *_a, **_k):
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, {str(v) for v in vals}))
        return self

    def execute(self):
        self._db.reads.append(self._table)
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "in":
                rows = [r for r in rows if str(r.get(col) or "") in val]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables
        self.reads: list[str] = []

    def table(self, name: str):
        return _Query(self, name)


class _FakeMockService:
    def __init__(self, ctx: dict, sittings: list[dict], *, cohort_member: bool = False):
        self._ctx = ctx
        self._sittings = sittings
        self._cohort_member = cohort_member
        self.skill_calls: list[str] = []
        self.context_reads = 0

    def list_open_exams_context(self, _user_id: str) -> dict:
        self.context_reads += 1
        return self._ctx

    def list_my_sittings_context(self, _user_id: str) -> list[dict]:
        self.context_reads += 1
        return self._sittings

    def _user_in_cohort(self, _user_id: str, _cohort_id: str) -> bool:
        return self._cohort_member

    def is_retake(self, row: dict) -> bool:
        return row.get("exam_mode") == "retake"

    def section_duration_seconds(self, _exam: dict, _skill: str) -> int:
        return 1800

    def sitting_skills(self, sitting: dict) -> list[str]:
        self.skill_calls.append(str(sitting.get("mock_exam_id")))
        return ["listening", "reading"]


def _scenario(finished_count: int):
    open_rows = [
        {"id": "e-inprog", "code": "M-INP", "title": "Đề đang làm dở", "my_sitting_id": "sit-live", "total_minutes": 60},
        {"id": "e-open", "code": "M-OPEN", "title": "Đề được giao mở", "my_sitting_id": None, "total_minutes": 60},
        {"id": "e-public", "code": "M-PUB", "title": "Đề mở cho mọi người", "my_sitting_id": None, "total_minutes": 60},
        {"id": "e-done-0", "code": "M-DONE-0", "title": "Đề đã nộp", "my_sitting_id": None, "total_minutes": 60},
    ]
    closes = (NOW + timedelta(days=2)).isoformat()
    opens_future = (NOW + timedelta(days=5)).isoformat()
    ctx = {
        "open_rows": open_rows,
        "assignments_by_exam": {"e-open": {"skills": ["listening", "reading"]}},
        "audience_enabled": True,
        "audience_exams": {"e-open", "e-up"},
        "audience_by_exam": {
            "e-open": {"skills": ["listening", "reading"], "open_from": (NOW - timedelta(hours=1)).isoformat(), "open_until": closes},
            "e-up": {"skills": ["listening", "reading"], "open_from": opens_future, "open_until": None},
        },
        "named_not_open": [
            {"id": "e-up", "code": "M-UP", "title": "Đề sắp mở", "exam_mode": "retake", "total_minutes": 60},
        ],
    }
    sittings = [
        {"sitting_id": "sit-live", "mock_exam_id": "e-inprog", "status": "in_progress", "title": "Đề đang làm dở"},
    ]
    meta_rows = [
        {"id": "e-inprog", "cohort_id": None, "total_minutes": 60, "exam_mode": "retake", "starts_at": None, "listening_test_id": None, "reading_minutes": 60, "writing_minutes": 60},
        {"id": "e-open", "cohort_id": None, "total_minutes": 60, "exam_mode": "retake", "starts_at": None, "listening_test_id": None, "reading_minutes": 60, "writing_minutes": 60},
        {"id": "e-public", "cohort_id": None, "total_minutes": 60, "exam_mode": "retake", "starts_at": None, "listening_test_id": None, "reading_minutes": 60, "writing_minutes": 60},
        {"id": "e-done-0", "cohort_id": None, "total_minutes": 60, "exam_mode": "retake", "starts_at": None, "listening_test_id": None, "reading_minutes": 60, "writing_minutes": 60},
        {"id": "e-up", "cohort_id": None, "total_minutes": 60, "exam_mode": "retake", "starts_at": None, "listening_test_id": None, "reading_minutes": 60, "writing_minutes": 60},
    ]
    for i in range(finished_count):
        eid = f"e-done-{i}"
        sittings.append({
            "sitting_id": f"sit-done-{i}",
            "mock_exam_id": eid,
            "status": "under_review" if i % 2 == 0 else "released",
            "title": f"Đề đã thi {i}",
        })
        if i > 0:
            meta_rows.append({"id": eid, "cohort_id": None, "total_minutes": 60, "exam_mode": "retake"})
    return ctx, sittings, _FakeDB({"mock_exams": meta_rows})


def test_open_only_filters_and_keeps_same_read_count_for_0_and_10_finished_sittings(monkeypatch):
    counts = {}
    rows_by_n = {}
    for n in (0, 10):
        ctx, sittings, db = _scenario(n)
        ms = _FakeMockService(ctx, sittings)
        monkeypatch.setattr(stt, "_mock", lambda ms=ms: ms)
        rows = st._mock_exams_for(USER_ID, db)
        rows_by_n[n] = rows
        counts[n] = (len(db.reads), ms.context_reads, len(ms.skill_calls))

    # Same DB reads, context reads, and skill calls whether learner finished 0 or 10 exams.
    assert counts[0] == counts[10] == (1, 2, 2)

    # With 0 finished sittings, e-done-0 has no assignment and no sitting -> not shown either.
    assert rows_by_n[0] == rows_by_n[10]
    by_title = {r["title"]: r for r in rows_by_n[10]}
    assert set(by_title) == {"Đề đang làm dở", "Đề được giao mở"}
    assert set(by_title["Đề đang làm dở"]) == {"title", "href", "state", "closes_at", "has_sitting_in_progress"}
    assert by_title["Đề đang làm dở"]["has_sitting_in_progress"] is True
    assert by_title["Đề đang làm dở"]["href"] == "/mock-exam?sitting=sit-live"
    assert by_title["Đề được giao mở"]["has_sitting_in_progress"] is False
    assert by_title["Đề được giao mở"]["href"] == "/mock-exam?code=M-OPEN"
    assert by_title["Đề được giao mở"]["state"] == "open"


def test_today_concurrent_runs_mock_exams_only_when_active_and_marks_degraded_on_error(monkeypatch):
    calls = []

    def _ok_exams(uid, _sb=None):
        calls.append(uid)
        return [{"title": "Thi thử", "href": "/mock-exam?code=M1", "state": "open", "closes_at": None, "has_sitting_in_progress": False}]

    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a, **_k: (False, [], False))
    monkeypatch.setattr(st, "build_resume", lambda *_a, **_k: [])
    monkeypatch.setattr(st, "build_new_results", lambda *_a, **_k: {"new_results": [], "new_results_cursor": None})
    monkeypatch.setattr(st, "build_goal", lambda *_a, **_k: None)
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: ([], None, [], False))
    monkeypatch.setattr(st, "_course_state_for", lambda *_a, **_k: (None, None))
    monkeypatch.setattr(st, "_safe_repeat_error", lambda *_a, **_k: None)
    monkeypatch.setattr(st, "build_returning", lambda *_a, **_k: None)
    monkeypatch.setattr(st, "_trial_today_left_for", lambda *_a, **_k: None)
    monkeypatch.setattr(st, "_open_surveys_for", lambda *_a, **_k: [])
    monkeypatch.setattr(st, "_mock_exams_for", _ok_exams)

    # Inactive account must NOT call _mock_exams_for.
    inactive = asyncio.run(st.get_today_concurrent(lambda: _FakeDB({}), USER_ID, name="An", now=NOW, active=False))
    assert calls == []
    assert inactive["mock_exams"] == []
    assert "mock_exams" not in inactive["degraded"]

    # Active account fetches mock_exams concurrently.
    active = asyncio.run(st.get_today_concurrent(lambda: _FakeDB({}), USER_ID, name="An", now=NOW, active=True))
    assert calls == [USER_ID]
    assert active["mock_exams"][0]["title"] == "Thi thử"
    assert "mock_exams" not in active["degraded"]

    # Failure lands in degraded without crashing assemble_today.
    def _boom(_uid, _sb=None):
        raise RuntimeError("mock down")

    monkeypatch.setattr(st, "_mock_exams_for", _boom)
    degraded = asyncio.run(st.get_today_concurrent(lambda: _FakeDB({}), USER_ID, name="An", now=NOW, active=True))
    assert degraded["mock_exams"] == []
    assert "mock_exams" in degraded["degraded"]

    # assemble_today alone does NOT call _mock_exams_for.
    monkeypatch.setattr(st, "_mock_exams_for", lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("called in assemble_today")))
    assembled = st.assemble_today({}, user_id=USER_ID, name="An", now=NOW, active=True)
    assert assembled["mock_exams"] == []
