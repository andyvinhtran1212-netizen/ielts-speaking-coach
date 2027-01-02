"""Mục 1298 (MOCK-RESULT-DAYS-ALWAYS-3-1, D-1707) — server review_sla_days tests."""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from services import mock_exam_service as mes


class _FakeQuery:
    def __init__(self, rows):
        self._rows = rows

    def select(self, *_a, **_kw):
        return self

    def eq(self, *_a, **_kw):
        return self

    def limit(self, *_a, **_kw):
        return self

    def execute(self):
        return SimpleNamespace(data=self._rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self._tables = tables

    def table(self, name: str):
        return _FakeQuery(self._tables.get(name, []))


@pytest.mark.parametrize(
    ("exam_extra", "expected"),
    [
        ({"review_sla_days": 14}, 14),
        ({"review_sla_days": 3}, 3),
        ({"review_sla_days": 1}, 1),
        ({}, None),
    ],
)
def test_get_exam_content_for_sitting_returns_review_sla_days(
    monkeypatch: pytest.MonkeyPatch, exam_extra: dict, expected,
):
    exam = {
        "id": "exam-1",
        "code": "MOCK-1",
        "title": "Mock SLA",
        "status": "published",
        "listening_test_id": None,
        "reading_test_id": None,
        "writing_task1_prompt_id": None,
        "writing_task2_prompt_id": None,
        "total_minutes": 150,
        "active_section": "not_started",
        "reading_minutes": 60,
        "writing_minutes": 60,
        **exam_extra,
    }
    sitting = {
        "id": "sit-1",
        "mock_exam_id": "exam-1",
        "user_id": "u-1",
        "status": "lrw_in_progress",
    }
    db = _FakeDB({"mock_exams": [exam]})
    monkeypatch.setattr(mes, "supabase_admin", db)

    out = mes.get_exam_content_for_sitting(sitting)
    assert out is not None
    assert "review_sla_days" in out
    assert out["review_sla_days"] == expected
