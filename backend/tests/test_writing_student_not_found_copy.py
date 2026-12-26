"""A Writing give the learner cannot open answers 404 in learner Vietnamese
(WRITING-HUB-CLOSED-ASSIGNMENT-SUGGEST-1 part B, D-456): the frontend shows
the detail after "Không tải được bài: ". Fake Supabase client, no source read.
"""

from __future__ import annotations

from fastapi import HTTPException
import pytest

from routers import writing_student


class _Empty:
    data: list = []

    def __getattr__(self, _name):
        return lambda *a, **k: self

    def execute(self):
        return self


class _DB:
    def table(self, _name):
        return _Empty()


def test_missing_give_is_404_with_learner_copy(monkeypatch):
    monkeypatch.setattr(writing_student, "supabase_admin", _DB())
    with pytest.raises(HTTPException) as caught:
        writing_student._resolve_active_assignment("student-1", "missing-id")
    assert caught.value.status_code == 404
    assert caught.value.detail == "Không tìm thấy bài được giao."
