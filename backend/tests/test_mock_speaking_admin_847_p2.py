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


P1_A = "00000000-0000-4000-8000-000000000101"
P1_B = "00000000-0000-4000-8000-000000000102"
P1_C = "00000000-0000-4000-8000-000000000103"
P1_SHORT = "00000000-0000-4000-8000-000000000104"
P2_A = "00000000-0000-4000-8000-000000000201"
P3_A = "00000000-0000-4000-8000-000000000301"


class _FakeQuery:
    def __init__(self, rows, *, exc=None, log=None, table_name=""):
        self._rows = list(rows)
        self._exc = exc
        self._log = log
        self._table = table_name
        self._eq = []
        self._in = []
        self._ilike = []
        self._orders = []
        self._limit = None
        self._range = None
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
        self._ilike.append((col, str(pattern)))
        return self

    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        if self._log is not None:
            self._log.append((self._table, list(self._ilike), self._range))
        if self._exc is not None:
            raise self._exc
        out = []
        for row in self._rows:
            if any(str(row.get(c)) != str(v) for c, v in self._eq):
                continue
            if any(str(row.get(c)) not in vals for c, vals in self._in):
                continue
            if any(
                pat.strip("%").replace("\\%", "%").replace("\\_", "_").replace("\\\\", "\\").lower()
                not in str(row.get(c) or "").lower()
                for c, pat in self._ilike
            ):
                continue
            out.append(dict(row))
        if self._update is not None:
            return SimpleNamespace(data=[dict(r, **self._update) for r in out])
        for col, desc in reversed(self._orders):
            out.sort(key=lambda r: (r.get(col) is None, str(r.get(col) or "")), reverse=desc)
        if self._range is not None:
            start, end = self._range
            out = out[start:end + 1]
        elif self._limit is not None:
            out = out[: self._limit]
        return SimpleNamespace(data=out)


class _FakeDB:
    def __init__(self, tables, *, errors=None):
        self._tables = tables
        self._errors = dict(errors or {})
        self.log = []

    def table(self, name):
        return _FakeQuery(
            self._tables.get(name, []),
            exc=self._errors.get(name),
            log=self.log,
            table_name=name,
        )


def _seed_library():
    topics = [
        {"id": P1_A, "title": "Home", "part": 1, "is_active": True},
        {"id": P1_B, "title": "Work", "part": 1, "is_active": True},
        {"id": P1_C, "title": "Travel", "part": 1, "is_active": True},
        {"id": P1_SHORT, "title": "Hobby", "part": 1, "is_active": True},
        {"id": P2_A, "title": "Memorable trip", "part": 2, "is_active": True},
        {"id": P3_A, "title": "Memorable trip", "part": 3, "is_active": True},
    ]
    questions = []
    for tid in (P1_A, P1_B, P1_C):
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
    # Add 2 real questions + 1 BLANK question: both picker and snapshot must count 2/3!
    for i in range(1, 3):
        questions.append({
            "id": f"{P1_SHORT}-q{i}",
            "topic_id": P1_SHORT,
            "part": 1,
            "order_num": i,
            "question_text": f"Short Q{i}?",
            "question_type": "personal",
            "is_active": True,
        })
    questions.append({
        "id": f"{P1_SHORT}-q3-blank",
        "topic_id": P1_SHORT,
        "part": 1,
        "order_num": 3,
        "question_text": "   ",
        "question_type": "personal",
        "is_active": True,
    })
    questions.append({
        "id": f"{P2_A}-q1",
        "topic_id": P2_A,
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
            "id": f"{P3_A}-q{i}",
            "topic_id": P3_A,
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
        "part1": [{"topic_id": P1_A}, {"topic_id": P1_B}, {"topic_id": P1_C}],
        "part2": {"topic_id": P2_A},
        "part3": {"topic_id": P3_A},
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
    assert f"{P1_A} Q1" not in str(content)


def test_snapshot_rejects_invalid_uuid_missing_part3_duplicate_and_blank_shortfall():
    db = _FakeDB(_seed_library())
    with patch.object(svc, "supabase_admin", db):
        # Audit #1: invalid UUID -> ValueError (400), never 503
        with pytest.raises(ValueError, match="không hợp lệ"):
            svc.snapshot_speaking_topic_set({
                "part1": [{"topic_id": "not-a-uuid"}, {"topic_id": P1_B}, {"topic_id": P1_C}],
                "part2": {"topic_id": P2_A},
                "part3": {"topic_id": P3_A},
            })
        # Audit #5: missing part3 is rejected explicitly (no silent backend fallback)
        with pytest.raises(ValueError, match="Part 3"):
            svc.snapshot_speaking_topic_set({
                "part1": [{"topic_id": P1_A}, {"topic_id": P1_B}, {"topic_id": P1_C}],
                "part2": {"topic_id": P2_A},
            })
        # Duplicate Part 1 rejected
        with pytest.raises(ValueError, match="khác nhau"):
            svc.snapshot_speaking_topic_set({
                "part1": [{"topic_id": P1_A}, {"topic_id": P1_A}, {"topic_id": P1_B}],
                "part2": {"topic_id": P2_A},
                "part3": {"topic_id": P3_A},
            })
        # Audit #2: blank question excluded -> counts 2 trên 3
        with pytest.raises(ValueError, match="2 trên 3"):
            svc.snapshot_speaking_topic_set({
                "part1": [{"topic_id": P1_A}, {"topic_id": P1_B}, {"topic_id": P1_SHORT}],
                "part2": {"topic_id": P2_A},
                "part3": {"topic_id": P3_A},
            })


def test_update_exam_allows_unchanged_speaking_set_and_blocks_real_change_when_sittings_exist():
    existing_set = {
        "version": 1,
        "part1": [
            {"topic_id": P1_A, "title": "Home", "questions": []},
            {"topic_id": P1_B, "title": "Work", "questions": []},
            {"topic_id": P1_C, "title": "Travel", "questions": []},
        ],
        "part2": {"topic_id": P2_A, "title": "Memorable trip", "questions": []},
        "part3": {"topic_id": P3_A, "title": "Memorable trip", "questions": []},
    }
    db = _FakeDB({
        **_seed_library(),
        "mock_exams": [{"id": "exam-1", "title": "Old", "status": "draft", "speaking_topic_set": existing_set}],
        "mock_exam_sittings": [{"id": "sit-1", "mock_exam_id": "exam-1"}],
    })
    with patch.object(svc, "supabase_admin", db):
        # Audit #3: resending same topic_ids while changing title MUST succeed
        res = svc.admin_update_exam(
            "exam-1",
            {
                "title": "New Title",
                "speaking_topic_set": {
                    "part1": [{"topic_id": P1_A}, {"topic_id": P1_B}, {"topic_id": P1_C}],
                    "part2": {"topic_id": P2_A},
                    "part3": {"topic_id": P3_A},
                },
            },
        )
        assert res["title"] == "New Title"

        # Changing a topic when sittings exist MUST fail with ValueError
        with pytest.raises(ValueError, match="đã có người thi"):
            svc.admin_update_exam(
                "exam-1",
                {
                    "speaking_topic_set": {
                        "part1": [{"topic_id": P1_A}, {"topic_id": P1_B}, {"topic_id": P1_SHORT}],
                        "part2": {"topic_id": P2_A},
                        "part3": {"topic_id": P3_A},
                    }
                },
            )


def test_admin_speaking_picker_counts_exclude_blank_escapes_search_and_pages():
    db = _FakeDB(_seed_library())
    with patch.object(svc, "supabase_admin", db):
        page = svc.admin_exam_picker_page("speaking-part1", "", 25, 0)
    by_id = {row["id"]: row for row in page["items"]}
    assert set(by_id.keys()) == {P1_A, P1_B, P1_C, P1_SHORT}
    # Blank row excluded so picker and snapshot agree on 2/3!
    assert by_id[P1_SHORT]["active_question_count"] == 2
    assert by_id[P1_SHORT]["required_question_count"] == 3
    assert by_id[P1_SHORT]["eligible"] is False
    assert page["items"][-1]["id"] == P1_SHORT
    # Audit #4: explicit .range() used
    assert any(entry[0] == "topics" and entry[2] == (0, 499) for entry in db.log)

    # Search escapes %, _, \
    db_esc = _FakeDB(_seed_library())
    with patch.object(svc, "supabase_admin", db_esc):
        svc.admin_exam_picker_page("speaking-part1", r"100%_a\b", 25, 0)
    topic_ilikes = [entry[1] for entry in db_esc.log if entry[0] == "topics"]
    assert topic_ilikes[0] == [("title", r"%100\%\_a\\b%")]


def test_update_exam_maps_library_and_sitting_check_db_errors_to_503():
    # Library DB error -> 503
    db_lib = _FakeDB(
        {
            "mock_exams": [{"id": "exam-1", "status": "draft", "speaking_topic_set": {}}],
            "mock_exam_sittings": [],
        },
        errors={"topics": RuntimeError("db down")},
    )
    body = admin_router.ExamPatch(
        speaking_topic_set={
            "part1": [{"topic_id": P1_A}, {"topic_id": P1_B}, {"topic_id": P1_C}],
            "part2": {"topic_id": P2_A},
            "part3": {"topic_id": P3_A},
        }
    )
    with (
        patch.object(svc, "supabase_admin", db_lib),
        patch.object(admin_router, "require_admin", AsyncMock(return_value={"id": "adm-1"})),
        patch.object(admin_router, "_require_445_flag"),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(admin_router.update_exam("exam-1", body, authorization="Bearer t"))
    assert exc.value.status_code == 503
    assert exc.value.detail["error_code"] == "speaking_library_unavailable"
    assert "Không đọc được kho chủ đề Speaking" in exc.value.detail["message"]
    assert exc.value.detail.get("ref")

    # Audit #3: _exam_has_sittings DB error -> 503 (not 500)
    db_sit = _FakeDB(
        {"mock_exams": [{"id": "exam-1", "status": "draft", "speaking_topic_set": {}}]},
        errors={"mock_exam_sittings": RuntimeError("db down")},
    )
    with (
        patch.object(svc, "supabase_admin", db_sit),
        patch.object(admin_router, "require_admin", AsyncMock(return_value={"id": "adm-1"})),
        patch.object(admin_router, "_require_445_flag"),
    ):
        with pytest.raises(HTTPException) as exc2:
            asyncio.run(admin_router.update_exam("exam-1", body, authorization="Bearer t"))
    assert exc2.value.status_code == 503
    assert exc2.value.detail["error_code"] == "speaking_library_unavailable"
    assert "Không kiểm tra được trạng thái lượt thi" in exc2.value.detail["message"]
    assert exc2.value.detail.get("ref")


def test_speaking_library_503_preserves_vietnamese_message_through_main_app():
    from fastapi.testclient import TestClient
    import main as app_main

    db_create = _FakeDB({}, errors={"topics": RuntimeError("db down")})
    db_update = _FakeDB(
        {
            "mock_exams": [{"id": "exam-1", "status": "draft", "speaking_topic_set": {}}],
            "mock_exam_sittings": [],
        },
        errors={"topics": RuntimeError("db down")},
    )
    topic_set = {
        "part1": [{"topic_id": P1_A}, {"topic_id": P1_B}, {"topic_id": P1_C}],
        "part2": {"topic_id": P2_A},
        "part3": {"topic_id": P3_A},
    }
    client = TestClient(app_main.app)
    with (
        patch.object(admin_router, "require_admin", AsyncMock(return_value={"id": "adm-1"})),
        patch.object(admin_router, "_require_445_flag"),
    ):
        with patch.object(svc, "supabase_admin", db_create):
            r_create = client.post(
                "/admin/mock-exams",
                json={"code": "KT-503", "title": "Mock 503", "speaking_topic_set": topic_set},
                headers={"Authorization": "Bearer t"},
            )
        with patch.object(svc, "supabase_admin", db_update):
            r_update = client.patch(
                "/admin/mock-exams/exam-1",
                json={"speaking_topic_set": topic_set},
                headers={"Authorization": "Bearer t"},
            )
    for resp in (r_create, r_update):
        assert resp.status_code == 503, resp.text
        detail = resp.json()["detail"]
        assert detail["error_code"] == "speaking_library_unavailable"
        assert "Không đọc được kho chủ đề Speaking" in detail["message"]
        assert "Đã xảy ra lỗi nội bộ" not in detail["message"]
        assert detail.get("ref")


def test_update_exam_resnapshot_rules_1327():
    """Mục 1327 (D-1758): resnapshot only when the selected topic IDs actually change."""
    p2_b = "00000000-0000-4000-8000-000000000202"
    seed = _seed_library()
    seed["topics"].append({"id": p2_b, "title": "Favorite book", "part": 2, "is_active": True})
    seed["topic_questions"].append({
        "id": f"{p2_b}-q1",
        "topic_id": p2_b,
        "part": 2,
        "order_num": 1,
        "question_text": "Describe a book you enjoyed",
        "question_type": "cuecard",
        "cue_card_bullets": ["title", "author"],
        "cue_card_reflection": "lesson",
        "is_active": True,
    })

    class _PersistingQuery(_FakeQuery):
        def execute(self):
            resp = super().execute()
            if self._update is not None:
                for row in self._rows:
                    if any(str(row.get(c)) != str(v) for c, v in self._eq):
                        continue
                    row.update(self._update)
            return resp

    class _PersistingDB(_FakeDB):
        def table(self, name):
            return _PersistingQuery(
                self._tables.get(name, []),
                exc=self._errors.get(name),
                log=self.log,
                table_name=name,
            )

    def _selection(p2_id: str) -> dict:
        return {
            "part1": [{"topic_id": P1_A}, {"topic_id": P1_B}, {"topic_id": P1_C}],
            "part2": {"topic_id": p2_id},
            "part3": {"topic_id": P3_A},
        }

    with patch.object(svc, "supabase_admin", _PersistingDB(seed)):
        initial_snap = svc.snapshot_speaking_topic_set(_selection(P2_A))

    exam_row = {"id": "exam-1327", "title": "Mock 1327", "status": "draft", "speaking_topic_set": initial_snap}
    db = _PersistingDB({**seed, "mock_exams": [exam_row], "mock_exam_sittings": []})

    # Edit Part 1 Q1 text in the topic bank.
    for q in db._tables["topic_questions"]:
        if q["id"] == f"{P1_A}-q1":
            q["question_text"] = "Updated P1 Q1 v2?"

    with patch.object(svc, "supabase_admin", db):
        # 1. Re-saving the exact same topic set keeps the old snapshotted question.
        same = svc.admin_update_exam("exam-1327", {"speaking_topic_set": _selection(P2_A)})
        assert same["speaking_topic_set"]["part1"][0]["questions"][0]["question_text"] == f"{P1_A} Q1?"

        # 2. Changing only Part 2 re-snapshots all three parts so Part 1 gets v2.
        swapped = svc.admin_update_exam("exam-1327", {"speaking_topic_set": _selection(p2_b)})
        assert swapped["speaking_topic_set"]["part2"]["topic_id"] == p2_b
        assert swapped["speaking_topic_set"]["part1"][0]["questions"][0]["question_text"] == "Updated P1 Q1 v2?"

        # 3. Edit Part 1 Q1 again, swap away and back -> gets v3 while keeping original topic IDs.
        for q in db._tables["topic_questions"]:
            if q["id"] == f"{P1_A}-q1":
                q["question_text"] = "Updated P1 Q1 v3?"

        svc.admin_update_exam("exam-1327", {"speaking_topic_set": _selection(P2_A)})
        assert db._tables["mock_exams"][0]["speaking_topic_set"]["part2"]["topic_id"] == P2_A
        assert db._tables["mock_exams"][0]["speaking_topic_set"]["part1"][0]["questions"][0]["question_text"] == "Updated P1 Q1 v3?"

        # 4. Edit to v4 and save exact same topic set again -> keeps v3.
        for q in db._tables["topic_questions"]:
            if q["id"] == f"{P1_A}-q1":
                q["question_text"] = "Updated P1 Q1 v4?"

        again = svc.admin_update_exam("exam-1327", {"speaking_topic_set": _selection(P2_A)})
        assert again["speaking_topic_set"]["part1"][0]["questions"][0]["question_text"] == "Updated P1 Q1 v3?"
