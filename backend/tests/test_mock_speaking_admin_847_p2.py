"""Behavioral tests for Mục 847 (D-1075) PR 2 — snapshotting & admin picker."""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import admin_mock_exams as admin_router  # noqa: E402
from services import mock_exam_service as svc  # noqa: E402


class _FakeQuery:
    def __init__(self, rows, *, exc=None):
        self._rows = list(rows)
        self._exc = exc
        self._eq = []
        self._in = []
        self._ilike = []
        self._orders = []
        self._limit = None
        self._update = None

    def select(self, *args, **kwargs):
        return self

    def update(self, payload):
        self._update = payload
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def in_(self, col, vals):
        self._in.append((col, {str(v) for v in vals}))
        return self

    def ilike(self, col, pattern):
        self._ilike.append((col, str(pattern).lower().replace("%", "")))
        return self

    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._exc is not None:
            raise self._exc
        out = []
        for row in self._rows:
            if any(str(row.get(c)) != str(v) for c, v in self._eq):
                continue
            if any(str(row.get(c)) not in vals for c, vals in self._in):
                continue
            if any(pat not in str(row.get(c) or "").lower() for c, pat in self._ilike):
                continue
            out.append(dict(row))
        if self._update is not None:
            return SimpleNamespace(data=[dict(r, **self._update) for r in out])
        for col, desc in reversed(self._orders):
            out.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
        if self._limit is not None:
            out = out[: self._limit]
        return SimpleNamespace(data=out)


class _FakeDB:
    def __init__(self, tables, *, errors=None):
        self._tables = tables
        self._errors = dict(errors or {})

    def table(self, name):
        return _FakeQuery(self._tables.get(name, []), exc=self._errors.get(name))


def _seed_library():
    topics = [
        {"id": "p1-a", "title": "Home", "part": 1, "is_active": True},
        {"id": "p1-b", "title": "Work", "part": 1, "is_active": True},
        {"id": "p1-c", "title": "Travel", "part": 1, "is_active": True},
        {"id": "p1-short", "title": "Hobby", "part": 1, "is_active": True},
        {"id": "p2-a", "title": "Memorable trip", "part": 2, "is_active": True},
        {"id": "p3-a", "title": "Memorable trip", "part": 3, "is_active": True},
    ]
    questions = []
    for tid in ("p1-a", "p1-b", "p1-c"):
        for i in range(1, 4):
            questions.append({
                "id": f"{tid}-q{i}",
                "topic_id": tid,
                "part": 1,
                "order_num": i,
                "question_text": f"{tid} Q{i}?",
                "question_type": "personal",
                "is_active": True,
            })
    for i in range(1, 3):  # only 2 of 3!
        questions.append({
            "id": f"p1-short-q{i}",
            "topic_id": "p1-short",
            "part": 1,
            "order_num": i,
            "question_text": f"Short Q{i}?",
            "question_type": "personal",
            "is_active": True,
        })
    questions.append({
        "id": "p2-a-q1",
        "topic_id": "p2-a",
        "part": 2,
        "order_num": 1,
        "question_text": "Describe a memorable trip",
        "question_type": "cuecard",
        "cue_card_bullets": ["where", "when"],
        "cue_card_reflection": "why",
        "is_active": True,
    })
    for i in range(1, 6):
        questions.append({
            "id": f"p3-a-q{i}",
            "topic_id": "p3-a",
            "part": 3,
            "order_num": i,
            "question_text": f"P3 Q{i}?",
            "question_type": "discussion",
            "is_active": True,
        })
    return {"topics": topics, "topic_questions": questions}


def test_snapshot_speaking_topic_set_roundtrips_with_pr1_and_never_leaks():
    db = _FakeDB({
        **_seed_library(),
        "mock_exams": [{"id": "exam-1", "status": "published", "speaking_topic_set": {}}],
    })
    raw = {
        "part1": [{"topic_id": "p1-a"}, {"topic_id": "p1-b"}, {"topic_id": "p1-c"}],
        "part2": {"topic_id": "p2-a"},
        "part3": {"topic_id": "p3-a"},
    }
    with patch.object(svc, "supabase_admin", db):
        snapped = svc.snapshot_speaking_topic_set(raw)

    assert snapped["version"] == 1
    exam = {"id": "exam-1", "speaking_topic_set": snapped}
    p1 = svc.extract_mock_snapshot_questions(exam, 1, "s1")
    p2 = svc.extract_mock_snapshot_questions(exam, 2, "s2")
    p3 = svc.extract_mock_snapshot_questions(exam, 3, "s3")
    assert len(p1) == 9 and p1[0]["subtopic"] == "Home" and p1[8]["subtopic"] == "Travel"
    assert len(p2) == 1 and p2[0]["cue_card_bullets"] == ["where", "when"]
    assert len(p3) == 5

    # Learner payload MUST still hide the snapshotted questions & titles
    db_leak = _FakeDB({"mock_exams": [exam]})
    with patch.object(svc, "supabase_admin", db_leak):
        content = svc.get_exam_content_for_sitting({"mock_exam_id": "exam-1", "assigned_skills": ["speaking"]})
    assert content["speaking_topic_set"] == {}
    assert content["has_speaking"] is True
    assert "Memorable trip" not in str(content)
    assert "p1-a Q1" not in str(content)


def test_snapshot_rejects_duplicate_and_insufficient_topics():
    db = _FakeDB(_seed_library())
    with patch.object(svc, "supabase_admin", db):
        with pytest.raises(ValueError, match="khác nhau"):
            svc.snapshot_speaking_topic_set({
                "part1": [{"topic_id": "p1-a"}, {"topic_id": "p1-a"}, {"topic_id": "p1-b"}],
                "part2": {"topic_id": "p2-a"},
                "part3": {"topic_id": "p3-a"},
            })
        with pytest.raises(ValueError, match="2 trên 3"):
            svc.snapshot_speaking_topic_set({
                "part1": [{"topic_id": "p1-a"}, {"topic_id": "p1-b"}, {"topic_id": "p1-short"}],
                "part2": {"topic_id": "p2-a"},
                "part3": {"topic_id": "p3-a"},
            })


def test_update_exam_blocks_speaking_change_when_sittings_exist():
    db = _FakeDB({
        **_seed_library(),
        "mock_exam_sittings": [{"id": "sit-1", "mock_exam_id": "exam-1"}],
    })
    with patch.object(svc, "supabase_admin", db):
        with pytest.raises(ValueError, match="đã có người thi"):
            svc.admin_update_exam(
                "exam-1",
                {"speaking_topic_set": {"part1": [{"topic_id": "p1-a"}, {"topic_id": "p1-b"}, {"topic_id": "p1-c"}], "part2": {"topic_id": "p2-a"}, "part3": {"topic_id": "p3-a"}}},
            )


def test_admin_speaking_picker_keeps_short_topics_visible_with_counts():
    db = _FakeDB(_seed_library())
    with patch.object(svc, "supabase_admin", db):
        page = svc.admin_exam_picker_page("speaking-part1", "", 25, 0)
    by_id = {row["id"]: row for row in page["items"]}
    assert set(by_id.keys()) == {"p1-a", "p1-b", "p1-c", "p1-short"}
    assert by_id["p1-short"]["active_question_count"] == 2
    assert by_id["p1-short"]["required_question_count"] == 3
    assert by_id["p1-short"]["eligible"] is False
    assert page["items"][-1]["id"] == "p1-short"  # eligible sorted first


def test_update_exam_maps_speaking_library_db_error_to_503():
    db = _FakeDB({"mock_exam_sittings": []}, errors={"topics": RuntimeError("db down")})
    body = admin_router.ExamPatch(
        speaking_topic_set={
            "part1": [{"topic_id": "p1-a"}, {"topic_id": "p1-b"}, {"topic_id": "p1-c"}],
            "part2": {"topic_id": "p2-a"},
            "part3": {"topic_id": "p3-a"},
        }
    )
    with (
        patch.object(svc, "supabase_admin", db),
        patch.object(admin_router, "require_admin", AsyncMock(return_value={"id": "adm-1"})),
        patch.object(admin_router, "_require_445_flag"),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(admin_router.update_exam("exam-1", body, authorization="Bearer t"))
    assert exc.value.status_code == 503
