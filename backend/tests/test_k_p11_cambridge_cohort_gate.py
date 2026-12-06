"""K-P11 (D-047 + D-055): Cambridge cohort membership + approved-only access gates."""

from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import listening as listening_router
from routers import reading_student
from services import cambridge_access_gate as gate
from services import mock_correction_service as correction


class _Query:
    def __init__(self, fake_db, table: str):
        self._db = fake_db
        self._table = table
        self._eq: list[tuple[str, object]] = []
        self._in: list[tuple[str, set[str]]] = []
        self._limit: int | None = None
        self._op = "select"
        self._payload = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col: str, val):
        self._eq.append((col, val))
        return self

    def in_(self, col: str, vals):
        self._in.append((col, {str(v) for v in vals}))
        return self

    def not_(self):
        return self

    def is_(self, *_a, **_k):
        return self

    def gt(self, *_a, **_k):
        return self

    def or_(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, *_a, **_k):
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def execute(self):
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"boom:{self._table}")
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "insert":
            payloads = self._payload if isinstance(self._payload, list) else [self._payload]
            rows.extend(deepcopy(payloads))
            return SimpleNamespace(data=deepcopy(payloads), count=len(payloads))
        matched = []
        for row in rows:
            if any(str(row.get(c)) != str(v) for c, v in self._eq):
                continue
            if any(str(row.get(c)) not in vals for c, vals in self._in):
                continue
            matched.append(deepcopy(row))
        if self._op == "update":
            for orig in rows:
                if all(str(orig.get(c)) == str(v) for c, v in self._eq):
                    orig.update(self._payload or {})
            return SimpleNamespace(data=matched, count=len(matched))
        count = len(matched)
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=matched, count=count)


class _StorageBucket:
    def create_signed_url(self, path, ttl):
        return {"signedURL": f"https://signed/{path}?ttl={ttl}"}


class _Storage:
    def from_(self, _name):
        return _StorageBucket()


class _DB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: set[str] | None = None):
        self.tables = deepcopy(tables)
        self.fail_tables = set(fail_tables or ())
        self.storage = _Storage()

    def table(self, name: str):
        return _Query(self, name)

    def rpc(self, name: str, params: dict):
        if name == "fn_resolve_mock_paper_access":
            return SimpleNamespace(
                execute=lambda: SimpleNamespace(
                    data={
                        "allowed": True,
                        "attempt_purpose": "practice",
                        "paper_revision": None,
                        "policy_revision": 1,
                    }
                )
            )
        if name == "fn_guard_owned_mock_attempt":
            return SimpleNamespace(execute=lambda: SimpleNamespace(data={"allowed": True}))
        raise AssertionError(f"unexpected rpc {name} ({params})")


def _cohort_tables(mode: str, *, user_id: str = "u-1") -> dict[str, list[dict]]:
    if mode == "active":
        return {
            "students": [{"id": "stu-1", "user_id": user_id, "cohort_id": "coh-1", "is_active": True, "archived_at": None}],
            "student_cohort_memberships": [{"id": "m-1", "student_id": "stu-1", "cohort_id": "coh-1", "is_active": True}],
            "cohorts": [{"id": "coh-1", "is_active": True, "archived_at": None}],
        }
    if mode == "ended_removed":
        return {
            "students": [{"id": "stu-1", "user_id": user_id, "cohort_id": None, "is_active": True, "archived_at": None}],
            "student_cohort_memberships": [{"id": "m-1", "student_id": "stu-1", "cohort_id": "coh-1", "is_active": False}],
            "cohorts": [{"id": "coh-1", "is_active": True, "archived_at": None}],
        }
    if mode == "ended_archived":
        return {
            "students": [{"id": "stu-1", "user_id": user_id, "cohort_id": "coh-1", "is_active": True, "archived_at": None}],
            "student_cohort_memberships": [{"id": "m-1", "student_id": "stu-1", "cohort_id": "coh-1", "is_active": True}],
            "cohorts": [{"id": "coh-1", "is_active": False, "archived_at": "2026-10-01T00:00:00Z"}],
        }
    return {"students": [], "student_cohort_memberships": [], "cohorts": []}


def test_is_cambridge_paper_classification():
    assert gate.is_cambridge_paper({"test_id": "ILR-RDG-CAM-B13-T1"}) is True
    assert gate.is_cambridge_paper({"test_id": "ILR-LIS-CAM-B21-T4"}) is True
    assert gate.is_cambridge_paper({"test_id": "MOCK0016-PROD-20261006-ILR-RDG-CAM-B19-T1-REV01"}) is True
    assert gate.is_cambridge_paper({"test_id": "CAM19-T3"}) is True
    assert gate.is_cambridge_paper({"metadata": {"source_package_id": "cambridge-18-test-1"}}) is True
    assert gate.is_cambridge_paper({"test_id": "CUSTOM-1"}, has_web_explanations=True) is True

    # Self-authored / default listening_convert format must NOT be misclassified.
    assert gate.is_cambridge_paper({"test_id": "AVR-READ-001"}) is False
    assert gate.is_cambridge_paper({"test_id": "ILR-LIS-001", "metadata": {"source_format": "cambridge_ielts_markdown"}}) is False
    assert gate.is_cambridge_paper({"test_id": "ILR-LIS-DRL-MCQ-L2-T1"}) is False
    assert gate.is_cambridge_paper({"test_id": "CAMPUS-01"}) is False


@pytest.mark.parametrize("mode,expected", [
    ("active", "active"),
    ("ended_removed", "ended"),
    ("ended_archived", "ended"),
    ("outside", "outside"),
])
def test_learner_cambridge_cohort_status_matrix(mode, expected):
    db = _DB(_cohort_tables(mode))
    assert gate.learner_cambridge_cohort_status(db, "u-1") == expected
    assert gate.learner_cambridge_cohort_status(db, None) == "outside"


def test_learner_cambridge_cohort_status_fails_closed_503_on_db_error():
    db = _DB({}, fail_tables={"students"})
    with pytest.raises(HTTPException) as exc:
        gate.learner_cambridge_cohort_status(db, "u-1")
    assert exc.value.status_code == 503


def test_reading_catalog_boot_start_and_share_gate():
    cam_test = {
        "id": "t-cam",
        "test_id": "ILR-RDG-CAM-B19-T1",
        "title": "Cambridge 19 T1",
        "module": "academic",
        "test_type": "full",
        "status": "published",
        "is_public": True,
        "public_practice_enabled": True,
        "exam_only": False,
        "time_limit_minutes": 60,
        "passage_count": 3,
        "total_questions": 40,
        "metadata": {"source_package_id": "cambridge-19-test-1"},
    }
    own_test = {
        **cam_test,
        "id": "t-own",
        "test_id": "AVR-READ-001",
        "title": "Aver Reading 1",
        "metadata": {},
    }

    app = FastAPI()
    app.include_router(reading_student.router)
    client = TestClient(app)

    for mode in ("outside", "ended_removed", "ended_archived"):
        db = _DB({
            **_cohort_tables(mode),
            "reading_tests": [cam_test, own_test],
            "reading_public_practice_catalog": [cam_test, own_test],
            "reading_passages": [],
            "reading_test_attempts": [],
        })
        with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
             patch.object(reading_student, "supabase_admin", db):
            res_list = client.get("/api/reading/test", headers={"Authorization": "Bearer x"})
            assert res_list.status_code == 200
            assert [r["test_id"] for r in res_list.json()["items"]] == ["AVR-READ-001"]

            assert client.get("/api/reading/test/ILR-RDG-CAM-B19-T1/boot", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.post("/api/reading/test/ILR-RDG-CAM-B19-T1/attempts", headers={"Authorization": "Bearer x"}).status_code == 403
            # Self-authored test stays open for outside / ended learners.
            assert client.get("/api/reading/test/AVR-READ-001/boot", headers={"Authorization": "Bearer x"}).status_code == 200

    # Active cohort CAN list, boot, and start Cambridge tests.
    active_db = _DB({
        **_cohort_tables("active"),
        "reading_tests": [cam_test, own_test],
        "reading_public_practice_catalog": [cam_test, own_test],
        "reading_passages": [],
        "reading_test_attempts": [],
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "supabase_admin", active_db), \
         patch.object(reading_student, "admit_start", lambda: None), \
         patch.object(reading_student, "bind_owned_attempt", lambda *_a, **_k: None):
        res_list = client.get("/api/reading/test", headers={"Authorization": "Bearer x"})
        assert [r["test_id"] for r in res_list.json()["items"]] == ["ILR-RDG-CAM-B19-T1", "AVR-READ-001"]
        assert client.get("/api/reading/test/ILR-RDG-CAM-B19-T1/boot", headers={"Authorization": "Bearer x"}).status_code == 200
        assert client.post("/api/reading/test/ILR-RDG-CAM-B19-T1/attempts", headers={"Authorization": "Bearer x"}).status_code == 200

    # Anonymous share link NEVER opens a Cambridge test.
    with patch.object(reading_student, "_resolve_share", return_value=cam_test):
        assert client.get("/api/reading/test/share/tok-1/boot").status_code == 403
        assert client.post("/api/reading/test/share/tok-1/attempts").status_code == 403


def test_listening_catalog_detail_start_and_dictation_gate():
    cam_lis = {
        "id": "11111111-1111-4111-8111-111111111111",
        "test_id": "ILR-LIS-CAM-B19-T1",
        "title": "Cambridge 19 Listening 1",
        "test_type": "full",
        "status": "published",
        "is_public": True,
        "public_practice_enabled": True,
        "exam_only": False,
        "scoring_policy": "diagnostic",
        "programme_id": "ielts",
        "full_audio_storage_path": "tests/cam/full.mp3",
        "full_audio_duration_seconds": 1800,
        "metadata": {"source_package_id": "cambridge-19-test-1"},
        "themes": {},
    }
    own_lis = {
        **cam_lis,
        "id": "22222222-2222-4222-8222-222222222222",
        "test_id": "ILR-LIS-001",
        "title": "Self-authored Listening 1",
        "metadata": {"source_format": "cambridge_ielts_markdown"},
    }
    app = FastAPI()
    app.include_router(listening_router.user_router)
    client = TestClient(app)

    for mode in ("outside", "ended_removed"):
        db = _DB({
            **_cohort_tables(mode),
            "listening_tests": [cam_lis, own_lis],
            "listening_public_practice_catalog": [cam_lis, own_lis],
            "listening_content": [],
            "listening_exercises": [],
            "listening_test_attempts": [],
        })
        with patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
             patch.object(listening_router, "supabase_admin", db):
            res_list = client.get("/api/listening/tests", headers={"Authorization": "Bearer x"})
            assert res_list.status_code == 200
            assert [r["test_id"] for r in res_list.json()["items"]] == ["ILR-LIS-001"]

            assert client.get(f"/api/listening/tests/{cam_lis['id']}", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.post(f"/api/listening/tests/{cam_lis['id']}/attempts", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.get(f"/api/listening/tests/{cam_lis['id']}/dictation", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.get(f"/api/listening/tests/{own_lis['id']}", headers={"Authorization": "Bearer x"}).status_code == 200

    active_db = _DB({
        **_cohort_tables("active"),
        "listening_tests": [cam_lis],
        "listening_public_practice_catalog": [cam_lis],
        "listening_content": [{"id": "c1", "test_id": cam_lis["id"], "section_num": 1, "title": "S1", "transcript": "Hello world.", "metadata": {}}],
        "listening_exercises": [],
        "listening_test_attempts": [],
    })
    with patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(listening_router, "supabase_admin", active_db):
        res_list = client.get("/api/listening/tests", headers={"Authorization": "Bearer x"})
        assert [r["test_id"] for r in res_list.json()["items"]] == ["ILR-LIS-CAM-B19-T1"]
        assert client.get(f"/api/listening/tests/{cam_lis['id']}", headers={"Authorization": "Bearer x"}).status_code == 200
        assert client.get(f"/api/listening/tests/{cam_lis['id']}/dictation", headers={"Authorization": "Bearer x"}).status_code == 200


def _web_objects(*, approved: bool) -> list[dict]:
    return [{
        "object_id": f"cambridge-19-test-1-reading-q{q:02d}",
        "reading_test_id": "t-cam",
        "listening_test_id": "t-cam-lis",
        "question_number": q,
        "content_version": "v1",
        "rights_status": "APPROVED" if approved else "BLOCKED_PENDING_RIGHTS_REVIEW",
        "editorial_status": "APPROVED" if approved else "GENERATED_REQUIRES_EDITORIAL_REVIEW",
        "serving_status": "ELIGIBLE_AFTER_GLOBAL_RELEASE_GATES",
        "is_current": True,
        "payload": {"object_id": f"cambridge-19-test-1-reading-q{q:02d}", "answer_summary": "A", "why_correct": "Approved rationale"},
    } for q in range(1, 41)]


@pytest.mark.parametrize("mode,approved,expect_solution,expect_trans", [
    ("active", True, True, True),
    ("active", False, False, True),
    ("ended_removed", True, True, True),
    ("ended_archived", True, True, True),
    ("ended_removed", False, False, True),
    ("outside", True, False, False),
    ("outside", False, False, False),
])
def test_reading_review_cohort_and_approved_only_matrix(mode, approved, expect_solution, expect_trans):
    att_id = "11111111-1111-4111-8111-111111111901"
    attempt = {
        "id": att_id,
        "user_id": "u-1",
        "test_id": "t-cam",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "skill_breakdown": {},
        "grading_details": [
            {"q_num": 1, "correct": True, "user_answer": "A", "expected": "A", "passage_order": 1, "explanation": "Fallback exp"},
        ],
    }
    test_row = {
        "id": "t-cam",
        "test_id": "ILR-RDG-CAM-B19-T1",
        "title": "Cambridge 19 T1",
        "module": "academic",
        "status": "published",
        "is_public": True,
        "public_practice_enabled": True,
        "web_explanation_mode": "admin_release",
        "web_explanations_released_at": "2026-11-01T00:00:00Z",
        "web_explanation_content_version": "v1",
        "metadata": {},
    }
    passages = [{
        "id": "p1",
        "test_id": "t-cam",
        "library": "l3_test",
        "slug": "cambridge-19-test-1-p1",
        "title": "Passage 1",
        "body_markdown": "English passage.",
        "passage_order": 1,
        "metadata": {"translation_vi": "Bản dịch tiếng Việt."},
    }]
    questions = [{
        "id": "q1",
        "q_num": 1,
        "question_type": "mcq_single",
        "prompt": "Prompt 1",
        "explanation": "Fallback exp",
        "payload": {"solution": {"steps": "Legacy step"}},
        "passage_id": "p1",
    }]
    db = _DB({
        **_cohort_tables(mode),
        "reading_test_attempts": [attempt],
        "reading_tests": [test_row],
        "reading_passages": passages,
        "reading_questions": questions,
        "web_explanation_objects": _web_objects(approved=approved),
        "mock_post_test_captures": [{"reading_attempt_id": att_id, "id": "cap-1"}],
    })
    app = FastAPI()
    app.include_router(reading_student.router)
    client = TestClient(app)

    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(reading_student, "supabase_admin", db), \
         patch.object(correction, "supabase_admin", db):
        res = client.get(f"/api/reading/test/attempts/{att_id}/review", headers={"Authorization": "Bearer x"})

    assert res.status_code == 200
    body = res.json()
    if expect_trans:
        assert body["passages"][0]["translation_vi"] == "Bản dịch tiếng Việt."
    else:
        assert body["passages"][0]["translation_vi"] is None
        assert body["web_explanation_access"]["reason"] == (
            "cohort_membership_required" if approved else "content_release_gates_blocked"
        )

    item = body["review"][0]
    if expect_solution:
        assert body["web_explanation_access"]["allowed"] is True
        assert item["web_explanation_object"]["why_correct"] == "Approved rationale"
    else:
        assert body["web_explanation_access"]["allowed"] is False
        assert "web_explanation_object" not in item
        assert item["solution"] is None
        assert item["explanation"] is None
        assert item["stepper"] is None

    if mode != "active":
        assert body["self_practice_eligible"] is False


def test_listening_review_strips_fallback_solution_when_unapproved_or_outside():
    att_id = "33333333-3333-4333-8333-333333333901"
    attempt = {
        "id": att_id,
        "user_id": "u-1",
        "test_id": "t-cam-lis",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "grading_details": [{"q_num": 1, "correct": True, "user_answer": "dog", "expected": "dog"}],
    }
    test_row = {
        "id": "t-cam-lis",
        "test_id": "ILR-LIS-CAM-B19-T1",
        "title": "Cambridge 19 L1",
        "test_type": "full",
        "full_audio_storage_path": "tests/cam/full.mp3",
        "full_audio_duration_seconds": 1800,
        "web_explanation_mode": "admin_release",
        "web_explanations_released_at": "2026-11-01T00:00:00Z",
        "web_explanation_content_version": "v1",
        "metadata": {},
        "themes": {},
    }
    exercises = [{
        "id": "ex1",
        "payload": {
            "variant": "form_completion",
            "questions": [{"q_num": 1, "prompt": "Pet:"}],
            "solutions": {"1": {"why_correct": "Machine draft", "translation_vi": "Bản dịch câu 1"}},
            "audio_windows": {"1": {"start": 10.0, "end": 15.0, "section": "S1"}},
        },
    }]

    for mode, approved in (("outside", True), ("active", False), ("ended_removed", True)):
        db = _DB({
            **_cohort_tables(mode),
            "listening_test_attempts": [attempt],
            "listening_tests": [test_row],
            "listening_content": [{"id": "c1", "section_num": 1, "title": "S1", "transcript": "Transcript", "metadata": {}}],
            "listening_exercises": exercises,
            "web_explanation_objects": _web_objects(approved=approved),
            "mock_post_test_captures": [{"listening_attempt_id": att_id, "id": "cap-1"}],
        })
        app = FastAPI()
        app.include_router(listening_router.user_router)
        client = TestClient(app)

        with patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
             patch.object(listening_router, "_is_admin", AsyncMock(return_value=False)), \
             patch.object(listening_router, "supabase_admin", db), \
             patch.object(correction, "supabase_admin", db):
            res = client.get(f"/api/listening/tests/attempts/{att_id}/review", headers={"Authorization": "Bearer x"})

        assert res.status_code == 200
        out = res.json()
        item = out["review"][0]
        if mode == "ended_removed" and approved:
            assert out["web_explanation_access"]["allowed"] is True
            assert item["web_explanation_object"]["why_correct"] == "Approved rationale"
        else:
            assert out["web_explanation_access"]["allowed"] is False
            assert "web_explanation_object" not in item
            assert item["solution"] == {}
            if mode == "outside":
                assert out["web_explanation_access"]["reason"] == "cohort_membership_required"
            else:
                assert out["web_explanation_access"]["reason"] == "content_release_gates_blocked"


def test_l1_vocab_cambridge_passage_requires_active_cohort_and_admin_review_bypasses():
    cam_passage = {
        "id": "p-cam",
        "slug": "cambridge-18-test-1-passage-1",
        "title": "Cambridge Passage",
        "body_markdown": "Passage text.",
        "library": "l1_vocab",
        "status": "published",
        "difficulty_level": "B2",
        "topic_tags": [],
        "glossary": [],
        "metadata": {"translation_vi": "Dịch", "grammar_focus": []},
    }
    own_passage = {
        **cam_passage,
        "id": "p-own",
        "slug": "aver-passage-1",
        "title": "Aver Passage",
    }
    app = FastAPI()
    app.include_router(reading_student.router)
    client = TestClient(app)

    outside_db = _DB({
        **_cohort_tables("outside"),
        "reading_passages": [cam_passage, own_passage],
        "reading_questions": [],
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "supabase_admin", outside_db):
        res_list = client.get("/api/reading/vocab", headers={"Authorization": "Bearer x"})
        assert [r["slug"] for r in res_list.json()["items"]] == ["aver-passage-1"]
        assert client.get("/api/reading/vocab/cambridge-18-test-1-passage-1", headers={"Authorization": "Bearer x"}).status_code == 403
        assert client.get("/api/reading/vocab/aver-passage-1", headers={"Authorization": "Bearer x"}).status_code == 200

    # Admin bypasses learner cohort gate when reviewing a Cambridge attempt.
    att_id = "11111111-1111-4111-8111-111111111902"
    admin_db = _DB({
        **_cohort_tables("outside"),
        "reading_test_attempts": [{
            "id": att_id,
            "user_id": "u-outside",
            "test_id": "t-cam",
            "status": "submitted",
            "score": 1,
            "band_estimate": 6.0,
            "skill_breakdown": {},
            "grading_details": [{"q_num": 1, "correct": True, "user_answer": "A", "expected": "A", "passage_order": 1}],
        }],
        "reading_tests": [{"id": "t-cam", "test_id": "ILR-RDG-CAM-B19-T1", "title": "Cam 19 T1", "module": "academic", "metadata": {}}],
        "reading_passages": [{
            "id": "p1", "test_id": "t-cam", "library": "l3_test",
            "slug": "cam-p1", "title": "P1", "body_markdown": "Body", "passage_order": 1,
            "metadata": {"translation_vi": "Bản dịch admin."},
        }],
        "reading_questions": [{"id": "q1", "q_num": 1, "question_type": "mcq_single", "prompt": "P", "explanation": "Exp", "payload": {"solution": {"steps": "Admin step"}}, "passage_id": "p1"}],
        "web_explanation_objects": _web_objects(approved=False),
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "admin-1", "email": "a@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=True)), \
         patch.object(reading_student, "supabase_admin", admin_db), \
         patch.object(correction, "supabase_admin", admin_db):
        res_admin = client.get(f"/api/reading/test/attempts/{att_id}/review", headers={"Authorization": "Bearer x"})
    assert res_admin.status_code == 200
    assert res_admin.json()["passages"][0]["translation_vi"] == "Bản dịch admin."
    assert res_admin.json()["review"][0]["solution"]["steps"] == "Admin step"
