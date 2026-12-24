"""855 (D-1089 / MOCK-ROOM-EXAM-NAME-1): get_exam_content_for_sitting returns exam_title."""
from __future__ import annotations

from types import SimpleNamespace


def test_get_exam_content_returns_exam_title_full_no_reading_and_missing(monkeypatch):
    import services.mock_exam_service as svc

    exam_store: dict[str, dict] = {
        "full": {"id": "full", "title": "IELTS Mock Tháng 12", "reading_test_id": "rt-1"},
        "no-reading": {"id": "no-reading", "title": "Mock Writing & Speaking"},
        "no-title": {"id": "no-title", "title": None, "reading_test_id": "rt-1"},
    }

    monkeypatch.setattr(svc, "get_published_exam_by_id", lambda eid: exam_store.get(eid))

    class _Query:
        def select(self, *_a, **_kw):
            return self

        def eq(self, *_a, **_kw):
            return self

        def limit(self, *_a, **_kw):
            return self

        def execute(self):
            return SimpleNamespace(data=[{"test_id": "R-01", "title": "Reading Paper Title"}])

    monkeypatch.setattr(svc, "supabase_admin", SimpleNamespace(table=lambda _n: _Query()))

    full = svc.get_exam_content_for_sitting({"mock_exam_id": "full", "assigned_skills": ["reading", "writing"]})
    assert full["exam_title"] == "IELTS Mock Tháng 12"
    assert full["reading_title"] == "Reading Paper Title"

    no_reading = svc.get_exam_content_for_sitting({"mock_exam_id": "no-reading", "assigned_skills": ["writing", "speaking"]})
    assert no_reading["exam_title"] == "Mock Writing & Speaking"
    assert "reading_title" not in no_reading

    no_title = svc.get_exam_content_for_sitting({"mock_exam_id": "no-title", "assigned_skills": ["reading"]})
    assert no_title["exam_title"] is None
    assert no_title["reading_title"] == "Reading Paper Title"
