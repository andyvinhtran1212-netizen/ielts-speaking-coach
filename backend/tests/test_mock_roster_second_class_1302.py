"""Mục 1302 (MOCK-ROSTER-SECOND-CLASS-1 · D-1711) — backend roster tests.

Exercises ``mock_exam_service._legacy_roster`` and ``mock_exam_service.live_snapshot``
against a fake DB seeded with ``student_cohort_memberships`` (no Postgres).
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from services import class_membership_service, mock_exam_audience_service, mock_exam_service as svc, mock_review_workflow


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._filters: list = []
        self._limit: int | None = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self._filters.append(lambda r: r.get(col) == val)
        return self

    def neq(self, col, val):
        self._filters.append(lambda r: r.get(col) != val)
        return self

    def is_(self, col, val):
        if val == "null":
            self._filters.append(lambda r: r.get(col) is None)
        else:
            self._filters.append(lambda r: r.get(col) is val)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._filters.append(lambda r: r.get(col) in allowed)
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._db.fail_table == self._table:
            raise RuntimeError(f"boom reading {self._table}")
        rows = [
            dict(r)
            for r in self._db.tables.get(self._table, [])
            if all(f(r) for f in self._filters)
        ]
        if hasattr(self, "_range"):
            start, end = self._range
            rows = rows[start : end + 1]
        if self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_table: str | None = None):
        self.tables = tables
        self.fail_table = fail_table

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)


def _cohort_tables(*, extra_sittings: list[dict] | None = None) -> dict[str, list[dict]]:
    cohort_id = "cohort-A"
    return {
        "mock_exams": [
            {
                "id": "exam-1",
                "code": "M1302",
                "title": "Mock 1302",
                "cohort_id": cohort_id,
                "exam_mode": "sequential",
                "status": "published",
                "is_open": True,
                "active_section": "listening",
                "configured_sections": ["listening"],
                "listening_test_id": None,
                "reading_test_id": None,
                "writing_task1_prompt_id": None,
                "writing_task2_prompt_id": None,
                "speaking_topic_set": None,
            }
        ],
        "students": [
            # Primary active member
            {"id": "st-1", "user_id": "u-1", "full_name": "An Chính", "cohort_id": cohort_id},
            # Secondary active member (primary cohort is cohort-OTHER)
            {"id": "st-2", "user_id": "u-2", "full_name": "Bình Phụ", "cohort_id": "cohort-OTHER"},
            # Secondary active member WITHOUT user account (key must be student:<id>)
            {"id": "st-3", "user_id": None, "full_name": "Chi Chưa TK", "cohort_id": "cohort-OTHER"},
            # Departed member whose legacy students.cohort_id still points to cohort-A
            {"id": "st-4", "user_id": "u-4", "full_name": "Dũng Đã Rời", "cohort_id": cohort_id},
        ],
        "student_cohort_memberships": [
            {"id": "m-1", "student_id": "st-1", "cohort_id": cohort_id, "is_active": True, "joined_at": "2026-01-01"},
            {"id": "m-2", "student_id": "st-2", "cohort_id": cohort_id, "is_active": True, "joined_at": "2026-01-02"},
            {"id": "m-3", "student_id": "st-3", "cohort_id": cohort_id, "is_active": True, "joined_at": "2026-01-03"},
            {"id": "m-4", "student_id": "st-4", "cohort_id": cohort_id, "is_active": False, "joined_at": "2026-01-01"},
        ],
        "mock_exam_sittings": extra_sittings or [],
        "mock_exam_reviews": [],
        "mock_exam_audiences": [],
        "mock_exam_assignments": [],
        "listening_test_attempts": [],
        "reading_test_attempts": [],
        "writing_essays": [],
        "sessions": [],
        "users": [],
    }


def _patch_audience_off(monkeypatch):
    monkeypatch.setattr(
        mock_exam_audience_service,
        "expected_roster",
        lambda _exam: (None, "legacy"),
    )


def test_roster_counts_primary_secondary_unactivated_and_excludes_departed(monkeypatch):
    db = _FakeDB(_cohort_tables())
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)
    _patch_audience_off(monkeypatch)

    exam = db.tables["mock_exams"][0]
    roster = svc._legacy_roster(exam)
    assert roster == {
        "u-1": {"user_id": "u-1", "name": "An Chính", "skills": None},
        "u-2": {"user_id": "u-2", "name": "Bình Phụ", "skills": None},
        "student:st-3": {"user_id": None, "name": "Chi Chưa TK", "skills": None},
    }
    assert "u-4" not in roster

    snap = svc.admin_live_monitor("exam-1")
    assert snap["roster"]["expected"] == 3
    absent_names = set(snap["roster"]["not_started"])
    assert absent_names == {"An Chính", "Bình Phụ", "Chi Chưa TK"}
    assert "Dũng Đã Rời" not in absent_names
    assert snap["roster"]["off_roster"] == []


def test_secondary_class_student_entering_exam_is_not_off_roster(monkeypatch):
    sitting = {
        "id": "sit-2",
        "mock_exam_id": "exam-1",
        "user_id": "u-2",
        "status": "in_progress",
        "started_at": "2026-12-28T03:00:00Z",
        "listening_attempt_id": None,
        "reading_attempt_id": None,
        "essay_task1_id": None,
        "essay_task2_id": None,
        "speaking_session_ids": None,
        "sealed": True,
    }
    db = _FakeDB(_cohort_tables(extra_sittings=[sitting]))
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(mock_review_workflow, "supabase_admin", db)
    _patch_audience_off(monkeypatch)

    snap = svc.admin_live_monitor("exam-1")
    assert snap["roster"]["expected"] == 3
    assert snap["roster"]["off_roster"] == []
    absent_names = set(snap["roster"]["not_started"])
    assert absent_names == {"An Chính", "Chi Chưa TK"}
    assert [s["user_id"] for s in snap["students"] if s["sitting_id"] == "sit-2"] == ["u-2"]
    assert next(s for s in snap["students"] if s["user_id"] == "u-2")["in_roster"] is True


def test_retake_non_cohort_and_custom_audience_unchanged(monkeypatch):
    tables = _cohort_tables()
    tables["mock_exam_assignments"] = [
        {"exam_id": "exam-retake", "user_id": "u-9", "skills": ["reading"], "open_until": "2026-12-30T00:00:00Z"},
    ]
    db = _FakeDB(tables)
    monkeypatch.setattr(svc, "supabase_admin", db)

    # Retake exam keeps reading mock_exam_assignments.
    retake_roster = svc._legacy_roster({"id": "exam-retake", "exam_mode": "retake", "cohort_id": "cohort-A"})
    assert retake_roster == {
        "u-9": {"user_id": "u-9", "name": None, "skills": ["reading"], "open_until": "2026-12-30T00:00:00Z"},
    }

    # Non-cohort exam still returns None (unknowable, not empty).
    assert svc._legacy_roster({"id": "exam-none", "exam_mode": "sequential", "cohort_id": None}) is None

    # Custom audience roster wins without falling back to _legacy_roster.
    custom = {"u-custom": {"user_id": "u-custom", "name": "Custom", "skills": None}}
    monkeypatch.setattr(
        mock_exam_audience_service,
        "expected_roster",
        lambda _exam: (custom, "audiences"),
    )
    roster, source = svc._roster_with_source(tables["mock_exams"][0])
    assert source == "audiences"
    assert roster == custom


def test_membership_lookup_error_propagates_never_returns_empty(monkeypatch):
    db = _FakeDB(_cohort_tables(), fail_table="student_cohort_memberships")
    monkeypatch.setattr(svc, "supabase_admin", db)
    _patch_audience_off(monkeypatch)

    with pytest.raises(RuntimeError, match="boom reading student_cohort_memberships"):
        svc._legacy_roster(db.tables["mock_exams"][0])
