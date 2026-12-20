"""K-P11 (D-047 + D-055): Cambridge cohort membership + approved-only access gates."""

from __future__ import annotations

import asyncio
from copy import deepcopy
from functools import lru_cache
from pathlib import Path
import re
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import listening as listening_router
from routers import reading_student
from services import cambridge_access_gate as gate
from services import mock_correction_service as correction
from services import student_skill_hub as skill_hub
from tests.loop_gate import WAIT, LoopGate, until


@lru_cache(maxsize=1)
def _students_migration_columns() -> frozenset[str]:
    """Parse real `public.students` columns from `backend/migrations/*.sql`."""
    mig_dir = Path(__file__).resolve().parents[1] / "migrations"
    cols: set[str] = set()
    sql_keywords = {"constraint", "primary", "foreign", "unique", "check"}
    for path in sorted(mig_dir.glob("*.sql")):
        clean = re.sub(r"/\*.*?\*/", "", path.read_text(encoding="utf-8"), flags=re.DOTALL)
        clean = re.sub(r"--[^\n]*", "", clean)
        for match in re.finditer(
            r"CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?students\s*\((.*?)\)\s*;",
            clean,
            re.IGNORECASE | re.DOTALL,
        ):
            for raw_line in match.group(1).splitlines():
                line = raw_line.strip().rstrip(",")
                if not line:
                    continue
                col_match = re.match(r'^"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s+[A-Za-z]', line)
                if col_match and col_match.group(1).lower() not in sql_keywords:
                    cols.add(col_match.group(1).lower())
        for match in re.finditer(
            r"ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(?:public\.)?students\b(.*?);",
            clean,
            re.IGNORECASE | re.DOTALL,
        ):
            stmt = match.group(1)
            for add_match in re.finditer(
                r"ADD\s+(?!CONSTRAINT\b)(?:COLUMN\s+)?(?:IF\s+NOT\s+EXISTS\s+)?\"?([a-zA-Z_][a-zA-Z0-9_]*)\"?\s+[A-Za-z]",
                stmt,
                re.IGNORECASE,
            ):
                col = add_match.group(1).lower()
                if col not in sql_keywords:
                    cols.add(col)
            for drop_match in re.finditer(
                r"DROP\s+(?!CONSTRAINT\b)COLUMN\s+(?:IF\s+EXISTS\s+)?\"?([a-zA-Z_][a-zA-Z0-9_]*)\"?\b",
                stmt,
                re.IGNORECASE,
            ):
                cols.discard(drop_match.group(1).lower())
    assert cols, "Failed to parse public.students columns from migrations"
    return frozenset(cols)


def _extract_top_level_select_columns(spec: str) -> list[str]:
    stripped = spec
    while "(" in stripped:
        next_stripped = re.sub(r"[a-zA-Z0-9_!]+(?::[a-zA-Z0-9_!]+)?\s*\([^()]*\)", "", stripped)
        if next_stripped == stripped:
            break
        stripped = next_stripped
    out: list[str] = []
    for raw_part in stripped.split(","):
        part = raw_part.strip()
        if not part or part == "*":
            continue
        if ":" in part and "::" not in part:
            part = part.split(":", 1)[1].strip()
        part = part.split("::", 1)[0].strip()
        if part:
            out.append(part)
    return out


class _NotQuery:
    def __init__(self, query: "_Query"):
        self._q = query

    def in_(self, col: str, vals):
        self._q._filter_cols.append(col)
        self._q._not_in.append((col, {str(v) for v in vals}))
        return self._q


class _Query:
    def __init__(self, fake_db, table: str):
        self._db = fake_db
        self._table = table
        self._select_spec: str | None = None
        self._filter_cols: list[str] = []
        self._eq: list[tuple[str, object]] = []
        self._neq: list[tuple[str, object]] = []
        self._in: list[tuple[str, set[str]]] = []
        self._not_in: list[tuple[str, set[str]]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._op = "select"
        self._payload = None

    def select(self, columns: str = "*", *_a, **_k):
        if isinstance(columns, str):
            self._select_spec = columns
        return self

    def eq(self, col: str, val):
        self._filter_cols.append(col)
        self._eq.append((col, val))
        return self

    def neq(self, col: str, val):
        self._filter_cols.append(col)
        self._neq.append((col, val))
        return self

    def in_(self, col: str, vals):
        self._filter_cols.append(col)
        self._in.append((col, {str(v) for v in vals}))
        return self

    @property
    def not_(self):
        return _NotQuery(self)

    def is_(self, col: str = "", *_a, **_k):
        if col:
            self._filter_cols.append(col)
        return self

    def gt(self, col: str = "", *_a, **_k):
        if col:
            self._filter_cols.append(col)
        return self

    def or_(self, *_a, **_k):
        return self

    def order(self, col: str = "", *_a, **_k):
        if col:
            self._filter_cols.append(col)
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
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

    def _validate_schema(self) -> None:
        allowed = self._db.schema_columns.get(self._table)
        if allowed is None:
            return
        referenced: list[str] = []
        if self._select_spec:
            referenced.extend(_extract_top_level_select_columns(self._select_spec))
        referenced.extend(self._filter_cols)
        if self._op in ("insert", "update") and self._payload is not None:
            payloads = self._payload if isinstance(self._payload, list) else [self._payload]
            for item in payloads:
                if isinstance(item, dict):
                    referenced.extend(str(k) for k in item.keys())
        for col in referenced:
            base_col = col.split("->>", 1)[0].split("->", 1)[0].strip().lower()
            if base_col and base_col not in allowed:
                raise RuntimeError(
                    f"postgrest.exceptions.APIError: {{'code': '42703', "
                    f"'message': 'column {self._table}.{base_col} does not exist'}}"
                )

    def execute(self):
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"boom:{self._table}")
        self._validate_schema()
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "insert":
            payloads = self._payload if isinstance(self._payload, list) else [self._payload]
            rows.extend(deepcopy(payloads))
            return SimpleNamespace(data=deepcopy(payloads), count=len(payloads))
        matched = []
        for row in rows:
            if any(str(row.get(c)) != str(v) for c, v in self._eq):
                continue
            if any(str(row.get(c)) == str(v) for c, v in self._neq):
                continue
            if any(str(row.get(c)) not in vals for c, vals in self._in):
                continue
            if any(str(row.get(c)) in vals for c, vals in self._not_in):
                continue
            matched.append(deepcopy(row))
        if self._op == "update":
            for orig in rows:
                if all(str(orig.get(c)) == str(v) for c, v in self._eq):
                    orig.update(self._payload or {})
            return SimpleNamespace(data=matched, count=len(matched))
        count = len(matched)
        if self._range is not None:
            start, end = self._range
            matched = matched[start : end + 1]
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
    def __init__(
        self,
        tables: dict[str, list[dict]],
        *,
        fail_tables: set[str] | None = None,
        schema_columns: dict[str, frozenset[str]] | None = None,
    ):
        self.tables = deepcopy(tables)
        self.fail_tables = set(fail_tables or ())
        self.schema_columns = (
            dict(schema_columns)
            if schema_columns is not None
            else {"students": _students_migration_columns()}
        )
        for tbl_name, allowed in self.schema_columns.items():
            for row in self.tables.get(tbl_name, ()):
                unknown = {k.lower() for k in row.keys()} - allowed
                if unknown:
                    raise AssertionError(
                        f"Fixture row for {tbl_name!r} has columns absent from migrations: {sorted(unknown)}"
                    )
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
            "students": [{"id": "stu-1", "user_id": user_id, "cohort_id": "coh-1", "archived_at": None}],
            "student_cohort_memberships": [{"id": "m-1", "student_id": "stu-1", "cohort_id": "coh-1", "is_active": True}],
            "cohorts": [{"id": "coh-1", "is_active": True, "archived_at": None}],
        }
    if mode == "ended_removed":
        return {
            "students": [{"id": "stu-1", "user_id": user_id, "cohort_id": None, "archived_at": None}],
            "student_cohort_memberships": [{"id": "m-1", "student_id": "stu-1", "cohort_id": "coh-1", "is_active": False}],
            "cohorts": [{"id": "coh-1", "is_active": True, "archived_at": None}],
        }
    if mode == "ended_archived":
        return {
            "students": [{"id": "stu-1", "user_id": user_id, "cohort_id": "coh-1", "archived_at": None}],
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
    ("active", False, False, False),
    ("ended_removed", True, True, True),
    ("ended_archived", True, True, True),
    ("ended_removed", False, False, False),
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
        # Approved web explanation must not leak untagged legacy fallback fields.
        assert item["solution"] is None
        assert item["explanation"] is None
        assert item["stepper"] is None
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
        "content_id": "c1",
        "payload": {
            "variant": "form_completion",
            "questions": [{"q_num": 1, "prompt": "Pet:"}],
            "solutions": {"1": {"why_correct": "Machine draft", "translation_vi": "Bản dịch câu 1"}},
            "self_review": {"1": {"hint": "Machine hint"}},
            "audio_windows": {"1": {"start": 10.0, "end": 15.0, "section": "S1"}},
        },
    }]

    for mode, approved in (("outside", True), ("active", False), ("ended_removed", True)):
        db = _DB({
            **_cohort_tables(mode),
            "listening_test_attempts": [attempt],
            "listening_tests": [test_row],
            "listening_content": [{"id": "c1", "test_id": "t-cam-lis", "section_num": 1, "title": "S1", "transcript": "Transcript", "metadata": {}}],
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
            assert item["self_review"] == {}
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


def test_l1_l2_metadata_cambridge_without_slug_hint_blocked_for_non_active_and_allowed_for_active():
    cam_l1 = {
        "id": "p-cam-l1",
        "slug": "generic-passage-1",
        "title": "Hidden Cam L1",
        "body_markdown": "Passage text.",
        "library": "l1_vocab",
        "status": "published",
        "difficulty_level": "foundation",
        "topic_tags": [],
        "glossary": [],
        "metadata": {"source_package_id": "cambridge-18-test-1", "translation_vi": "Dịch"},
    }
    cam_l2 = {
        **cam_l1,
        "id": "p-cam-l2",
        "slug": "generic-skill-1",
        "title": "Hidden Cam L2",
        "library": "l2_skill",
        "skill_focus": "detail",
    }
    own_l1 = {**cam_l1, "id": "p-own-l1", "slug": "aver-vocab-1", "title": "Aver L1", "metadata": {}}
    own_l2 = {**cam_l2, "id": "p-own-l2", "slug": "aver-skill-1", "title": "Aver L2", "metadata": {}}
    questions = [
        {"passage_id": "p-cam-l1", "q_num": 1, "question_type": "mcq_single", "prompt": "Q1", "payload": {}, "answer": {"answer": "A"}, "explanation": None, "skill_tag": None, "order_num": 1},
        {"passage_id": "p-cam-l2", "q_num": 1, "question_type": "mcq_single", "prompt": "Q1", "payload": {}, "answer": {"answer": "A"}, "explanation": None, "skill_tag": "detail", "order_num": 1},
    ]

    app = FastAPI()
    app.include_router(reading_student.router)
    client = TestClient(app)

    for mode in ("outside", "ended_removed"):
        db = _DB({
            **_cohort_tables(mode),
            "reading_passages": [cam_l1, own_l1, cam_l2, own_l2],
            "reading_questions": questions,
        })
        with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
             patch.object(reading_student, "supabase_admin", db):
            l1_list = client.get("/api/reading/vocab", headers={"Authorization": "Bearer x"})
            assert [r["slug"] for r in l1_list.json()["items"]] == ["aver-vocab-1"]
            assert l1_list.json()["total"] == 1
            l2_list = client.get("/api/reading/skill", headers={"Authorization": "Bearer x"})
            assert [r["slug"] for r in l2_list.json()["items"]] == ["aver-skill-1"]
            assert l2_list.json()["total"] == 1

            assert client.get("/api/reading/vocab/generic-passage-1", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.post("/api/reading/vocab/generic-passage-1/check", json={"answers": [{"q_num": 1, "user_answer": "A"}]}, headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.get("/api/reading/skill/generic-skill-1", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.post("/api/reading/skill/generic-skill-1/check", json={"answers": [{"q_num": 1, "user_answer": "A"}]}, headers={"Authorization": "Bearer x"}).status_code == 403

    active_db = _DB({
        **_cohort_tables("active"),
        "reading_passages": [cam_l1, own_l1, cam_l2, own_l2],
        "reading_questions": questions,
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "supabase_admin", active_db):
        assert client.get("/api/reading/vocab/generic-passage-1", headers={"Authorization": "Bearer x"}).status_code == 200
        assert client.post("/api/reading/vocab/generic-passage-1/check", json={"answers": [{"q_num": 1, "user_answer": "A"}]}, headers={"Authorization": "Bearer x"}).status_code == 200
        assert client.get("/api/reading/skill/generic-skill-1", headers={"Authorization": "Bearer x"}).status_code == 200
        assert client.post("/api/reading/skill/generic-skill-1/check", json={"answers": [{"q_num": 1, "user_answer": "A"}]}, headers={"Authorization": "Bearer x"}).status_code == 200


def test_default_deny_legacy_unapproved_fallback_solutions_when_no_web_objects():
    # Reading: zero web_explanation_objects + untagged legacy fallback solution/explanation
    att_r = "11111111-1111-4111-8111-111111111903"
    r_attempt = {
        "id": att_r,
        "user_id": "u-1",
        "test_id": "t-cam-no-web",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "skill_breakdown": {},
        "grading_details": [
            {"q_num": 1, "correct": True, "user_answer": "A", "expected": "A", "passage_order": 1, "explanation": "Untagged exp"},
        ],
    }
    r_test = {
        "id": "t-cam-no-web",
        "test_id": "ILR-RDG-CAM-B18-T1",
        "title": "Cam 18 T1",
        "module": "academic",
        "status": "published",
        "metadata": {},
    }
    r_passages = [{
        "id": "p1",
        "test_id": "t-cam-no-web",
        "library": "l3_test",
        "slug": "cam-18-p1",
        "title": "P1",
        "body_markdown": "English body.",
        "passage_order": 1,
        "metadata": {"translation_vi": "Bản dịch bài đọc."},
    }]
    r_questions = [{
        "id": "q1",
        "q_num": 1,
        "question_type": "mcq_single",
        "prompt": "Q1",
        "explanation": "Untagged Q exp",
        "payload": {"solution": {"steps": "Untagged legacy step"}},
        "passage_id": "p1",
    }]

    app = FastAPI()
    app.include_router(reading_student.router)
    app.include_router(listening_router.user_router)
    client = TestClient(app)

    for mode in ("active", "ended_removed"):
        db = _DB({
            **_cohort_tables(mode),
            "reading_test_attempts": [r_attempt],
            "reading_tests": [r_test],
            "reading_passages": r_passages,
            "reading_questions": r_questions,
            "web_explanation_objects": [],
            "mock_post_test_captures": [{"reading_attempt_id": att_r, "id": "cap-r"}],
        })
        with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
             patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
             patch.object(reading_student, "supabase_admin", db), \
             patch.object(correction, "supabase_admin", db):
            res = client.get(f"/api/reading/test/attempts/{att_r}/review", headers={"Authorization": "Bearer x"})
        assert res.status_code == 200
        body = res.json()
        assert body["passages"][0]["translation_vi"] is None
        assert body["web_explanation_access"]["allowed"] is False
        assert body["web_explanation_access"]["reason"] == "content_release_gates_blocked"
        item = body["review"][0]
        assert item["solution"] is None
        assert item["explanation"] is None
        assert item["stepper"] is None
        assert item["correct"] is True
        assert item["user_answer"] == "A"
        assert item["expected"] == "A"

    # Explicit approval proof on fallback solution stays visible for active cohort, stripped for outside.
    approved_fallback_q = [{
        **r_questions[0],
        "payload": {"solution": {"steps": "Verified step", "editorial_status": "APPROVED", "rights_status": "APPROVED"}},
    }]
    db_approved_active = _DB({
        **_cohort_tables("active"),
        "reading_test_attempts": [r_attempt],
        "reading_tests": [r_test],
        "reading_passages": r_passages,
        "reading_questions": approved_fallback_q,
        "web_explanation_objects": [],
        "mock_post_test_captures": [{"reading_attempt_id": att_r, "id": "cap-r"}],
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(reading_student, "supabase_admin", db_approved_active), \
         patch.object(correction, "supabase_admin", db_approved_active):
        res_ok = client.get(f"/api/reading/test/attempts/{att_r}/review", headers={"Authorization": "Bearer x"})
    assert res_ok.status_code == 200
    body_ok = res_ok.json()
    assert body_ok["review"][0]["solution"]["steps"] == "Verified step"
    # D-061: single-item fallback approval never exposes passage translation without paper/passage approval.
    assert body_ok["passages"][0]["translation_vi"] is None

    # Configured content_version missing from web_explanation_objects -> content_version_unavailable strips translations.
    r_test_missing_ver = {
        **r_test,
        "web_explanation_mode": "admin_release",
        "web_explanations_released_at": "2026-11-01T00:00:00Z",
        "web_explanation_content_version": "v99",
    }
    db_missing_ver = _DB({
        **_cohort_tables("active"),
        "reading_test_attempts": [r_attempt],
        "reading_tests": [r_test_missing_ver],
        "reading_passages": r_passages,
        "reading_questions": approved_fallback_q,
        "web_explanation_objects": [{**obj, "reading_test_id": r_test["id"]} for obj in _web_objects(approved=True)],
        "mock_post_test_captures": [{"reading_attempt_id": att_r, "id": "cap-r"}],
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(reading_student, "supabase_admin", db_missing_ver), \
         patch.object(correction, "supabase_admin", db_missing_ver):
        res_ver = client.get(f"/api/reading/test/attempts/{att_r}/review", headers={"Authorization": "Bearer x"})
    assert res_ver.status_code == 200
    body_ver = res_ver.json()
    assert body_ver["web_explanation_access"]["reason"] == "content_version_unavailable"
    assert body_ver["passages"][0]["translation_vi"] is None
    assert body_ver["review"][0]["solution"] is None

    # Explicit passage-level approval proof exposes translation_vi cleanly.
    approved_passages = [{
        **r_passages[0],
        "metadata": {**r_passages[0]["metadata"], "editorial_status": "APPROVED", "rights_status": "APPROVED"},
    }]
    db_approved_passage = _DB({
        **_cohort_tables("active"),
        "reading_test_attempts": [r_attempt],
        "reading_tests": [r_test],
        "reading_passages": approved_passages,
        "reading_questions": approved_fallback_q,
        "web_explanation_objects": [],
        "mock_post_test_captures": [{"reading_attempt_id": att_r, "id": "cap-r"}],
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(reading_student, "supabase_admin", db_approved_passage), \
         patch.object(correction, "supabase_admin", db_approved_passage):
        res_pass_ok = client.get(f"/api/reading/test/attempts/{att_r}/review", headers={"Authorization": "Bearer x"})
    assert res_pass_ok.status_code == 200
    assert res_pass_ok.json()["passages"][0]["translation_vi"] == "Bản dịch bài đọc."

    # Listening: zero web_explanation_objects + untagged fallback solution & self_review
    att_l = "33333333-3333-4333-8333-333333333902"
    l_attempt = {
        "id": att_l,
        "user_id": "u-1",
        "test_id": "t-cam-lis-no-web",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "grading_details": [{"q_num": 1, "correct": True, "user_answer": "cat", "expected": "cat", "alternatives": ["cats"]}],
    }
    l_test = {
        "id": "t-cam-lis-no-web",
        "test_id": "ILR-LIS-CAM-B18-T1",
        "title": "Cam 18 L1",
        "test_type": "full",
        "full_audio_storage_path": "tests/cam/full.mp3",
        "full_audio_duration_seconds": 1800,
        "metadata": {},
        "themes": {},
    }
    l_exercises = [{
        "id": "ex1",
        "content_id": "c1",
        "payload": {
            "variant": "form_completion",
            "questions": [{"q_num": 1, "prompt": "Animal:"}],
            "solutions": {"1": {"why_correct": "Untagged draft", "translation_vi": "Dịch câu"}},
            "self_review": {"1": {"hint": "Draft hint"}},
            "audio_windows": {"1": {"start": 5.0, "end": 12.0, "section": "S1"}},
        },
    }]
    db_l = _DB({
        **_cohort_tables("active"),
        "listening_test_attempts": [l_attempt],
        "listening_tests": [l_test],
        "listening_content": [{"id": "c1", "test_id": "t-cam-lis-no-web", "section_num": 1, "title": "S1", "transcript": "Transcript", "metadata": {}}],
        "listening_exercises": l_exercises,
        "web_explanation_objects": [],
        "mock_post_test_captures": [{"listening_attempt_id": att_l, "id": "cap-l"}],
    })
    with patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(listening_router, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(listening_router, "supabase_admin", db_l), \
         patch.object(correction, "supabase_admin", db_l):
        res_l = client.get(f"/api/listening/tests/attempts/{att_l}/review", headers={"Authorization": "Bearer x"})
    assert res_l.status_code == 200
    out_l = res_l.json()
    assert out_l["web_explanation_access"]["allowed"] is False
    assert out_l["web_explanation_access"]["reason"] == "content_release_gates_blocked"
    item_l = out_l["review"][0]
    assert item_l["solution"] == {}
    assert item_l["self_review"] == {}
    assert item_l["correct"] is True
    assert item_l["user_answer"] == "cat"
    assert item_l["expected"] == "cat"
    assert item_l["audio_window"]["start"] == 5.0

    # Unit check on apply_cambridge_review_gate stripping Listening self_review & preserving non-solution fields
    direct_item = {
        "q_num": 1,
        "correct": True,
        "user_answer": "cat",
        "expected": "cat",
        "alternatives": ["cats"],
        "audio_window": {"start": 5.0, "end": 12.0},
        "question_context": {"prompt": "Animal:"},
        "solution": {"why_correct": "Untagged draft"},
        "self_review": {"steps": ["Untagged"]},
        "context_provenance": {"solution": "question_payload", "self_review": "question_payload"},
    }
    out_access = gate.apply_cambridge_review_gate(
        db_l,
        skill="listening",
        paper_row=l_test,
        attempt=l_attempt,
        review=[direct_item],
        web_access=None,
        viewer_user_id="u-1",
        enforce_gate=True,
    )
    assert out_access == {
        "has_content": False,
        "allowed": False,
        "reason": "content_release_gates_blocked",
        "content_version": None,
    }
    assert direct_item["solution"] == {}
    assert direct_item["self_review"] == {}
    assert direct_item["context_provenance"] == {"solution": "unavailable", "self_review": "unavailable"}
    assert direct_item["expected"] == "cat"
    assert direct_item["alternatives"] == ["cats"]
    assert direct_item["audio_window"] == {"start": 5.0, "end": 12.0}
    assert direct_item["question_context"] == {"prompt": "Animal:"}


def test_catalog_pre_pagination_exclusion_preserves_total_and_pages():
    cam_r1 = {
        "id": "r-cam-1", "test_id": "ILR-RDG-CAM-B19-T1", "title": "Cam R1",
        "module": "academic", "test_type": "full", "status": "published",
        "is_public": True, "time_limit_minutes": 60, "passage_count": 3, "total_questions": 40, "metadata": {},
    }
    cam_r2 = {**cam_r1, "id": "r-cam-2", "test_id": "ILR-RDG-CAM-B19-T2", "title": "Cam R2"}
    own_r1 = {**cam_r1, "id": "r-own-1", "test_id": "AVR-READ-001", "title": "Own R1"}
    own_r2 = {**cam_r1, "id": "r-own-2", "test_id": "AVR-READ-002", "title": "Own R2"}

    cam_l1 = {
        "id": "11111111-1111-4111-8111-111111111101", "test_id": "ILR-LIS-CAM-B19-T1",
        "title": "Cam L1", "test_type": "full", "status": "published", "is_public": True,
        "scoring_policy": "diagnostic", "programme_id": "ielts",
        "full_audio_storage_path": "tests/cam/1.mp3", "full_audio_duration_seconds": 1800,
        "metadata": {}, "themes": {},
    }
    cam_l2 = {**cam_l1, "id": "11111111-1111-4111-8111-111111111102", "test_id": "ILR-LIS-CAM-B19-T2", "title": "Cam L2"}
    own_l1 = {**cam_l1, "id": "22222222-2222-4222-8222-222222222201", "test_id": "ILR-LIS-001", "title": "Own L1"}
    own_l2 = {**cam_l1, "id": "22222222-2222-4222-8222-222222222202", "test_id": "ILR-LIS-002", "title": "Own L2"}

    cam_v1 = {"id": "v-cam-1", "slug": "cam-v1", "title": "Cam V1", "body_markdown": "Body", "library": "l1_vocab", "status": "published", "metadata": {}}
    cam_v2 = {**cam_v1, "id": "v-cam-2", "slug": "cam-v2", "title": "Cam V2"}
    own_v1 = {**cam_v1, "id": "v-own-1", "slug": "own-v1", "title": "Own V1"}
    own_v2 = {**cam_v1, "id": "v-own-2", "slug": "own-v2", "title": "Own V2"}

    db = _DB({
        **_cohort_tables("outside"),
        "reading_public_practice_catalog": [cam_r1, cam_r2, own_r1, own_r2],
        "listening_public_practice_catalog": [cam_l1, cam_l2, own_l1, own_l2],
        "listening_test_attempts": [],
        "reading_passages": [cam_v1, cam_v2, own_v1, own_v2],
    })
    app = FastAPI()
    app.include_router(reading_student.router)
    app.include_router(listening_router.user_router)
    client = TestClient(app)

    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "supabase_admin", db), \
         patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(listening_router, "supabase_admin", db):
        # Page 1 of Reading L3 (limit=2, offset=0) returns BOTH self-authored tests even though Cam rows precede them.
        r_p1 = client.get("/api/reading/test?limit=2&offset=0", headers={"Authorization": "Bearer x"}).json()
        assert [x["test_id"] for x in r_p1["items"]] == ["AVR-READ-001", "AVR-READ-002"]
        assert r_p1["total"] == 2
        r_p2 = client.get("/api/reading/test?limit=1&offset=1", headers={"Authorization": "Bearer x"}).json()
        assert [x["test_id"] for x in r_p2["items"]] == ["AVR-READ-002"]
        assert r_p2["total"] == 2

        # Reading L1 Vocab pre-pagination exclusion preserves total & full first page.
        v_p1 = client.get("/api/reading/vocab?limit=2&offset=0", headers={"Authorization": "Bearer x"}).json()
        assert [x["slug"] for x in v_p1["items"]] == ["own-v1", "own-v2"]
        assert v_p1["total"] == 2

        # Listening catalog pre-pagination exclusion preserves total & pages.
        l_p1 = client.get("/api/listening/tests?limit=2&offset=0", headers={"Authorization": "Bearer x"}).json()
        assert [x["test_id"] for x in l_p1["items"]] == ["ILR-LIS-001", "ILR-LIS-002"]
        assert l_p1["total"] == 2
        l_p2 = client.get("/api/listening/tests?limit=1&offset=1", headers={"Authorization": "Bearer x"}).json()
        assert [x["test_id"] for x in l_p2["items"]] == ["ILR-LIS-002"]
        assert l_p2["total"] == 2


def test_approved_opened_web_keeps_web_object_and_strips_untagged_fallback():
    att_r = "11111111-1111-4111-8111-111111111904"
    att_l = "33333333-3333-4333-8333-333333333904"
    r_attempt = {
        "id": att_r,
        "user_id": "u-1",
        "test_id": "t-cam",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "skill_breakdown": {},
        "grading_details": [
            {"q_num": 1, "correct": True, "user_answer": "A", "expected": "A", "passage_order": 1, "explanation": "Untagged exp"},
        ],
    }
    r_test = {
        "id": "t-cam",
        "test_id": "ILR-RDG-CAM-B19-T1",
        "title": "Cam 19 T1",
        "module": "academic",
        "status": "published",
        "web_explanation_mode": "admin_release",
        "web_explanations_released_at": "2026-11-01T00:00:00Z",
        "web_explanation_content_version": "v1",
        "metadata": {},
    }
    r_passages = [{
        "id": "p1", "test_id": "t-cam", "library": "l3_test", "slug": "cam-19-p1",
        "title": "P1", "body_markdown": "Body.", "passage_order": 1, "metadata": {"translation_vi": "Dịch"},
    }]
    r_questions = [{
        "id": "q1", "q_num": 1, "question_type": "mcq_single", "prompt": "Q1",
        "explanation": "Untagged fallback exp",
        "payload": {"solution": {"steps": "Untagged fallback step"}},
        "passage_id": "p1",
    }]

    l_attempt = {
        "id": att_l,
        "user_id": "u-1",
        "test_id": "t-cam-lis",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "grading_details": [{"q_num": 1, "correct": True, "user_answer": "dog", "expected": "dog"}],
    }
    l_test = {
        "id": "t-cam-lis",
        "test_id": "ILR-LIS-CAM-B19-T1",
        "title": "Cam 19 L1",
        "test_type": "full",
        "full_audio_storage_path": "tests/cam/full.mp3",
        "full_audio_duration_seconds": 1800,
        "web_explanation_mode": "admin_release",
        "web_explanations_released_at": "2026-11-01T00:00:00Z",
        "web_explanation_content_version": "v1",
        "metadata": {},
        "themes": {},
    }
    l_exercises = [{
        "id": "ex1",
        "content_id": "c1",
        "payload": {
            "variant": "form_completion",
            "questions": [{"q_num": 1, "prompt": "Pet:"}],
            "solutions": {"1": {"why_correct": "Untagged machine draft"}},
            "self_review": {"1": {"hint": "Untagged self review"}},
            "audio_windows": {"1": {"start": 10.0, "end": 15.0, "section": "S1"}},
        },
    }]

    db = _DB({
        **_cohort_tables("active"),
        "reading_test_attempts": [r_attempt],
        "reading_tests": [r_test],
        "reading_passages": r_passages,
        "reading_questions": r_questions,
        "listening_test_attempts": [l_attempt],
        "listening_tests": [l_test],
        "listening_content": [{"id": "c1", "test_id": "t-cam-lis", "section_num": 1, "title": "S1", "transcript": "Transcript", "metadata": {}}],
        "listening_exercises": l_exercises,
        "web_explanation_objects": _web_objects(approved=True),
        "mock_post_test_captures": [{"reading_attempt_id": att_r, "id": "cap-r"}, {"listening_attempt_id": att_l, "id": "cap-l"}],
    })
    app = FastAPI()
    app.include_router(reading_student.router)
    app.include_router(listening_router.user_router)
    client = TestClient(app)

    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(reading_student, "supabase_admin", db), \
         patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(listening_router, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(listening_router, "supabase_admin", db), \
         patch.object(correction, "supabase_admin", db):
        r_res = client.get(f"/api/reading/test/attempts/{att_r}/review", headers={"Authorization": "Bearer x"})
        l_res = client.get(f"/api/listening/tests/attempts/{att_l}/review", headers={"Authorization": "Bearer x"})

    assert r_res.status_code == 200
    r_body = r_res.json()
    assert r_body["web_explanation_access"]["allowed"] is True
    r_item = r_body["review"][0]
    assert r_item["web_explanation_object"]["why_correct"] == "Approved rationale"
    assert r_item["solution"] is None
    assert r_item["explanation"] is None
    assert r_item["stepper"] is None

    assert l_res.status_code == 200
    l_body = l_res.json()
    assert l_body["web_explanation_access"]["allowed"] is True
    l_item = l_body["review"][0]
    assert l_item["web_explanation_object"]["why_correct"] == "Approved rationale"
    assert l_item["solution"] == {}
    assert l_item["self_review"] == {}
    assert l_item["context_provenance"]["solution"] == "unavailable"
    assert l_item["context_provenance"]["self_review"] == "unavailable"


def test_web_release_policy_blocked_strips_even_approved_fallback():
    att_r = "11111111-1111-4111-8111-111111111905"
    att_l = "33333333-3333-4333-8333-333333333905"
    r_attempt = {
        "id": att_r,
        "user_id": "u-1",
        "test_id": "t-cam",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "skill_breakdown": {},
        "grading_details": [
            {"q_num": 1, "correct": True, "user_answer": "A", "expected": "A", "passage_order": 1, "explanation": "Approved fallback exp"},
        ],
    }
    r_test_disabled = {
        "id": "t-cam",
        "test_id": "ILR-RDG-CAM-B19-T1",
        "title": "Cam 19 T1",
        "module": "academic",
        "status": "published",
        "web_explanation_mode": "disabled",
        "web_explanations_released_at": None,
        "web_explanation_content_version": "v1",
        "metadata": {},
    }
    r_passages = [{
        "id": "p1", "test_id": "t-cam", "library": "l3_test", "slug": "cam-19-p1",
        "title": "P1", "body_markdown": "Body.", "passage_order": 1, "metadata": {"translation_vi": "Dịch"},
    }]
    r_questions = [{
        "id": "q1", "q_num": 1, "question_type": "mcq_single", "prompt": "Q1",
        "explanation": "Approved fallback exp",
        "payload": {"solution": {"steps": "Approved fallback", "editorial_status": "APPROVED", "rights_status": "APPROVED"}},
        "passage_id": "p1",
    }]

    l_attempt = {
        "id": att_l,
        "user_id": "u-1",
        "test_id": "t-cam-lis",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "grading_details": [{"q_num": 1, "correct": True, "user_answer": "dog", "expected": "dog"}],
    }
    l_test_waiting = {
        "id": "t-cam-lis",
        "test_id": "ILR-LIS-CAM-B19-T1",
        "title": "Cam 19 L1",
        "test_type": "full",
        "full_audio_storage_path": "tests/cam/full.mp3",
        "full_audio_duration_seconds": 1800,
        "web_explanation_mode": "admin_release",
        "web_explanations_released_at": None,
        "web_explanation_content_version": "v1",
        "metadata": {},
        "themes": {},
    }
    l_exercises = [{
        "id": "ex1",
        "content_id": "c1",
        "payload": {
            "variant": "form_completion",
            "questions": [{"q_num": 1, "prompt": "Pet:"}],
            "solutions": {"1": {"why_correct": "Approved fallback", "editorial_status": "APPROVED", "rights_status": "APPROVED"}},
            "self_review": {"1": {"hint": "Approved self review"}},
            "audio_windows": {"1": {"start": 10.0, "end": 15.0, "section": "S1"}},
        },
    }]

    db = _DB({
        **_cohort_tables("active"),
        "reading_test_attempts": [r_attempt],
        "reading_tests": [r_test_disabled],
        "reading_passages": r_passages,
        "reading_questions": r_questions,
        "listening_test_attempts": [l_attempt],
        "listening_tests": [l_test_waiting],
        "listening_content": [{"id": "c1", "test_id": "t-cam-lis", "section_num": 1, "title": "S1", "transcript": "Transcript", "metadata": {}}],
        "listening_exercises": l_exercises,
        "web_explanation_objects": _web_objects(approved=True),
        "mock_post_test_captures": [{"reading_attempt_id": att_r, "id": "cap-r"}, {"listening_attempt_id": att_l, "id": "cap-l"}],
    })
    app = FastAPI()
    app.include_router(reading_student.router)
    app.include_router(listening_router.user_router)
    client = TestClient(app)

    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(reading_student, "supabase_admin", db), \
         patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(listening_router, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(listening_router, "supabase_admin", db), \
         patch.object(correction, "supabase_admin", db):
        r_res = client.get(f"/api/reading/test/attempts/{att_r}/review", headers={"Authorization": "Bearer x"})
        l_res = client.get(f"/api/listening/tests/attempts/{att_l}/review", headers={"Authorization": "Bearer x"})

    assert r_res.status_code == 200
    r_body = r_res.json()
    assert r_body["web_explanation_access"]["allowed"] is False
    assert r_body["web_explanation_access"]["reason"] == "disabled_by_admin"
    assert r_body["passages"][0]["translation_vi"] == "Dịch"
    r_item = r_body["review"][0]
    assert "web_explanation_object" not in r_item
    assert r_item["solution"] is None
    assert r_item["explanation"] is None
    assert r_item["stepper"] is None

    assert l_res.status_code == 200
    l_body = l_res.json()
    assert l_body["web_explanation_access"]["allowed"] is False
    assert l_body["web_explanation_access"]["reason"] == "waiting_for_admin_explanation_release"
    l_item = l_body["review"][0]
    assert "web_explanation_object" not in l_item
    assert l_item["solution"] == {}
    assert l_item["self_review"] == {}


def test_listening_section_browse_audio_dictation_exercises_attempts_and_overview_gate():
    cam_lis = {
        "id": "11111111-1111-4111-8111-111111111111",
        "test_id": "ILR-LIS-CAM-B19-T1",
        "title": "Cam 19 Listening",
        "test_type": "full",
        "status": "published",
        "is_public": True,
        "scoring_policy": "diagnostic",
        "programme_id": "ielts",
        "full_audio_storage_path": "tests/cam/full.mp3",
        "metadata": {},
    }
    own_lis = {
        **cam_lis,
        "id": "22222222-2222-4222-8222-222222222222",
        "test_id": "ILR-LIS-001",
        "title": "Self Listening",
    }
    cam_c = {
        "id": "c-cam-1",
        "test_id": cam_lis["id"],
        "title": "Cam Section 1",
        "status": "published",
        "audio_storage_path": "sections/cam1.mp3",
        "audio_duration_seconds": 120,
        "transcript": "Hello Cambridge",
        "source_type": "test_section",
    }
    own_c = {
        "id": "c-own-1",
        "test_id": own_lis["id"],
        "title": "Own Section 1",
        "status": "published",
        "audio_storage_path": "sections/own1.mp3",
        "audio_duration_seconds": 120,
        "transcript": "Hello Aver",
        "source_type": "test_section",
    }
    exercises = [
        {
            "id": "ex-cam-1",
            "content_id": "c-cam-1",
            "exercise_type": "dictation",
            "status": "published",
            "order_num": 1,
            "segments": [{"idx": 0, "start_sec": 0.0, "end_sec": 3.0, "transcript": "Hello Cambridge"}],
            "payload": {},
        },
        {
            "id": "ex-own-1",
            "content_id": "c-own-1",
            "exercise_type": "dictation",
            "status": "published",
            "order_num": 1,
            "segments": [{"idx": 0, "start_sec": 0.0, "end_sec": 3.0, "transcript": "Hello Aver"}],
            "payload": {},
        },
    ]

    app = FastAPI()
    app.include_router(listening_router.user_router)
    client = TestClient(app)

    for mode in ("outside", "ended_removed"):
        db = _DB({
            **_cohort_tables(mode),
            "listening_tests": [cam_lis, own_lis],
            "listening_public_practice_catalog": [cam_lis, own_lis],
            "listening_content": [cam_c, own_c],
            "listening_exercises": exercises,
            "listening_attempts": [],
            "listening_test_attempts": [],
        })
        with patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
             patch.object(listening_router, "supabase_admin", db):
            res_browse = client.get("/api/listening/content", headers={"Authorization": "Bearer x"})
            assert res_browse.status_code == 200
            assert [r["id"] for r in res_browse.json()["items"]] == ["c-own-1"]
            assert res_browse.json()["total"] == 1

            res_over = client.get("/api/listening/overview", headers={"Authorization": "Bearer x"})
            assert res_over.status_code == 200
            assert res_over.json()["tests"]["full"] == 1
            assert res_over.json()["content"] == 1
            assert res_over.json()["playable_content"] == 1
            assert res_over.json()["exercise_modes"]["dictation"] == 1

            assert client.get("/api/listening/content/c-cam-1", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.get("/api/listening/dictation/c-cam-1/boot", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.get("/api/listening/exercises?content_id=c-cam-1", headers={"Authorization": "Bearer x"}).status_code == 403
            assert client.post(
                "/api/listening/attempts",
                json={"content_id": "c-cam-1", "mode": "dictation", "segment_idx": 0, "user_transcript": "Hello Cambridge"},
                headers={"Authorization": "Bearer x"},
            ).status_code == 403

            assert client.get("/api/listening/content/c-own-1", headers={"Authorization": "Bearer x"}).status_code == 200
            assert client.get("/api/listening/dictation/c-own-1/boot", headers={"Authorization": "Bearer x"}).status_code == 200
            assert client.get("/api/listening/exercises?content_id=c-own-1", headers={"Authorization": "Bearer x"}).status_code == 200
            assert client.post(
                "/api/listening/attempts",
                json={"content_id": "c-own-1", "mode": "dictation", "segment_idx": 0, "user_transcript": "Hello Aver"},
                headers={"Authorization": "Bearer x"},
            ).status_code == 200

    active_db = _DB({
        **_cohort_tables("active"),
        "listening_tests": [cam_lis, own_lis],
        "listening_public_practice_catalog": [cam_lis, own_lis],
        "listening_content": [cam_c, own_c],
        "listening_exercises": exercises,
        "listening_attempts": [],
        "listening_test_attempts": [],
    })
    with patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(listening_router, "supabase_admin", active_db):
        assert client.get("/api/listening/content", headers={"Authorization": "Bearer x"}).json()["total"] == 2
        res_over_active = client.get("/api/listening/overview", headers={"Authorization": "Bearer x"}).json()
        assert res_over_active["tests"]["full"] == 2
        assert res_over_active["content"] == 2
        assert res_over_active["playable_content"] == 2
        assert res_over_active["exercise_modes"]["dictation"] == 2
        assert client.get("/api/listening/content/c-cam-1", headers={"Authorization": "Bearer x"}).status_code == 200
        assert client.get("/api/listening/dictation/c-cam-1/boot", headers={"Authorization": "Bearer x"}).status_code == 200
        assert client.get("/api/listening/exercises?content_id=c-cam-1", headers={"Authorization": "Bearer x"}).status_code == 200
        assert client.post(
            "/api/listening/attempts",
            json={"content_id": "c-cam-1", "mode": "dictation", "segment_idx": 0, "user_transcript": "Hello Cambridge"},
            headers={"Authorization": "Bearer x"},
        ).status_code == 200


def test_skill_hub_catalog_groups_exclude_cambridge_for_non_active_learners():
    cam_r = {"id": "r-cam", "test_id": "ILR-RDG-CAM-B19-T1", "test_type": "full", "status": "published", "is_public": True, "metadata": {}}
    own_r = {"id": "r-own", "test_id": "AVR-READ-001", "test_type": "full", "status": "published", "is_public": True, "metadata": {}}
    cam_l = {
        "id": "l-cam", "test_id": "ILR-LIS-CAM-B19-T1", "test_type": "full",
        "status": "published", "is_public": True, "scoring_policy": "diagnostic",
        "full_audio_storage_path": "cam.mp3", "metadata": {},
    }
    own_l = {
        "id": "l-own", "test_id": "ILR-LIS-001", "test_type": "full",
        "status": "published", "is_public": True, "scoring_policy": "diagnostic",
        "full_audio_storage_path": "own.mp3", "metadata": {},
    }

    for mode, expected_r, expected_l in (
        ("outside", {"r-own"}, {"l-own"}),
        ("ended_removed", {"r-own"}, {"l-own"}),
        ("active", {"r-cam", "r-own"}, {"l-cam", "l-own"}),
    ):
        db = _DB({
            **_cohort_tables(mode),
            "reading_public_practice_catalog": [cam_r, own_r],
            "listening_public_practice_catalog": [cam_l, own_l],
        })
        r_groups = {g["group"]: g for g in skill_hub._catalog_groups(db, "reading", "u-1")}
        l_groups = {g["group"]: g for g in skill_hub._catalog_groups(db, "listening", "u-1")}
        assert r_groups["full"]["count"] == len(expected_r)
        assert r_groups["full"]["keys"] == expected_r
        assert l_groups["full"]["count"] == len(expected_l)
        assert l_groups["full"]["keys"] == expected_l


def test_reading_review_detects_cambridge_via_passage_metadata_only():
    att_id = "11111111-1111-4111-8111-111111111906"
    attempt = {
        "id": att_id,
        "user_id": "u-1",
        "test_id": "t-neutral",
        "status": "submitted",
        "attempt_purpose": "practice",
        "score": 1,
        "band_estimate": 6.0,
        "skill_breakdown": {},
        "grading_details": [
            {"q_num": 1, "correct": True, "user_answer": "A", "expected": "A", "passage_order": 1, "explanation": "Untagged exp"},
        ],
    }
    neutral_test = {
        "id": "t-neutral",
        "test_id": "CUSTOM-NEUTRAL-1",
        "title": "Neutral Wrapper",
        "module": "academic",
        "status": "published",
        "web_explanation_mode": "admin_release",
        "web_explanations_released_at": "2026-11-01T00:00:00Z",
        "web_explanation_content_version": "v1",
        "metadata": {},
    }
    passages = [{
        "id": "p1",
        "test_id": "t-neutral",
        "library": "l3_test",
        "slug": "neutral-passage-1",
        "title": "Neutral Passage",
        "body_markdown": "Body.",
        "passage_order": 1,
        "metadata": {"source_package_id": "cambridge-19-test-1", "translation_vi": "Bản dịch Cambridge."},
    }]
    questions = [{
        "id": "q1",
        "q_num": 1,
        "question_type": "mcq_single",
        "prompt": "Q1",
        "explanation": "Untagged exp",
        "payload": {"solution": {"steps": "Untagged fallback step"}},
        "passage_id": "p1",
    }]

    app = FastAPI()
    app.include_router(reading_student.router)
    client = TestClient(app)

    outside_db = _DB({
        **_cohort_tables("outside"),
        "reading_test_attempts": [attempt],
        "reading_tests": [neutral_test],
        "reading_passages": passages,
        "reading_questions": questions,
        "web_explanation_objects": [],
        "mock_post_test_captures": [{"reading_attempt_id": att_id, "id": "cap-r"}],
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(reading_student, "supabase_admin", outside_db), \
         patch.object(correction, "supabase_admin", outside_db):
        res_out = client.get(f"/api/reading/test/attempts/{att_id}/review", headers={"Authorization": "Bearer x"})
    assert res_out.status_code == 200
    body_out = res_out.json()
    assert body_out["passages"][0]["translation_vi"] is None
    assert "metadata" not in body_out["passages"][0]
    assert body_out["web_explanation_access"]["reason"] == "cohort_membership_required"
    assert body_out["review"][0]["solution"] is None
    assert body_out["review"][0]["explanation"] is None
    assert body_out["review"][0]["stepper"] is None

    active_db = _DB({
        **_cohort_tables("active"),
        "reading_test_attempts": [attempt],
        "reading_tests": [neutral_test],
        "reading_passages": passages,
        "reading_questions": questions,
        "web_explanation_objects": [],
        "mock_post_test_captures": [{"reading_attempt_id": att_id, "id": "cap-r"}],
    })
    with patch.object(reading_student, "get_supabase_user", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(reading_student, "_is_admin", AsyncMock(return_value=False)), \
         patch.object(reading_student, "supabase_admin", active_db), \
         patch.object(correction, "supabase_admin", active_db):
        res_act = client.get(f"/api/reading/test/attempts/{att_id}/review", headers={"Authorization": "Bearer x"})
    assert res_act.status_code == 200
    body_act = res_act.json()
    assert body_act["passages"][0]["translation_vi"] is None
    assert "metadata" not in body_act["passages"][0]
    assert body_act["web_explanation_access"]["reason"] == "content_release_gates_blocked"
    assert body_act["review"][0]["solution"] is None
    assert body_act["review"][0]["explanation"] is None
    assert body_act["review"][0]["stepper"] is None


def test_listening_content_boot_exercises_nonblocking_and_single_boot_cohort_check():
    cam_lis = {
        "id": "11111111-1111-4111-8111-111111111111",
        "test_id": "ILR-LIS-CAM-B19-T1",
        "title": "Cam 19 Listening",
        "status": "published",
        "metadata": {},
    }
    own_lis = {
        "id": "22222222-2222-4222-8222-222222222222",
        "test_id": "ILR-LIS-001",
        "title": "Self Listening",
        "status": "published",
        "metadata": {},
    }
    cam_c = {
        "id": "c-cam-1",
        "test_id": cam_lis["id"],
        "title": "Cam Section 1",
        "status": "published",
        "audio_storage_path": "sections/cam1.mp3",
        "audio_duration_seconds": 120,
    }
    own_c = {
        "id": "c-own-1",
        "test_id": own_lis["id"],
        "title": "Own Section 1",
        "status": "published",
        "audio_storage_path": "sections/own1.mp3",
        "audio_duration_seconds": 120,
    }
    exercises = [
        {
            "id": "ex-cam-1",
            "content_id": "c-cam-1",
            "exercise_type": "dictation",
            "status": "published",
            "order_num": 1,
            "segments": [{"idx": 0, "start_sec": 0.0, "end_sec": 3.0}],
            "payload": {},
        },
        {
            "id": "ex-own-1",
            "content_id": "c-own-1",
            "exercise_type": "dictation",
            "status": "published",
            "order_num": 1,
            "segments": [{"idx": 0, "start_sec": 0.0, "end_sec": 3.0}],
            "payload": {},
        },
    ]
    db = _DB({
        **_cohort_tables("active"),
        "listening_tests": [cam_lis, own_lis],
        "listening_content": [cam_c, own_c],
        "listening_exercises": exercises,
    })
    app = FastAPI()
    app.include_router(listening_router.user_router)

    # 1. Dictation boot verifies parent Cambridge cohort membership ONCE (not twice).
    cohort_calls = 0
    real_require = gate.require_active_cohort_for_cambridge

    def counted_require(*args, **kwargs):
        nonlocal cohort_calls
        cohort_calls += 1
        return real_require(*args, **kwargs)

    with patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(listening_router, "supabase_admin", db), \
         patch.object(gate, "require_active_cohort_for_cambridge", side_effect=counted_require):
        client = TestClient(app)
        res_boot = client.get("/api/listening/dictation/c-cam-1/boot", headers={"Authorization": "Bearer x"})
        assert res_boot.status_code == 200
        assert cohort_calls == 1

    # 2. A held Cambridge lookup on /content/{id} does not block independent async requests.
    pause = LoopGate()

    def paused_require(db_arg, paper_row, user_id, **kwargs):
        if gate.is_cambridge_paper(paper_row):
            pause.park()
        return real_require(db_arg, paper_row, user_id, **kwargs)

    async def exercise_concurrency():
        loop_tid = threading.get_ident()
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as aclient:
            cam_task = asyncio.create_task(
                aclient.get("/api/listening/content/c-cam-1", headers={"Authorization": "Bearer x"})
            )
            try:
                assert await until(lambda: pause.inside == 1, stop=cam_task)
                assert loop_tid not in pause.threads
                r_own_content, r_own_ex = await asyncio.wait_for(
                    asyncio.gather(
                        aclient.get("/api/listening/content/c-own-1", headers={"Authorization": "Bearer x"}),
                        aclient.get("/api/listening/exercises?content_id=c-own-1", headers={"Authorization": "Bearer x"}),
                    ),
                    timeout=WAIT,
                )
                assert r_own_content.status_code == 200
                assert r_own_ex.status_code == 200
                assert not pause.timed_out
            finally:
                pause.release()
            r_cam = await asyncio.wait_for(cam_task, timeout=WAIT)
            assert r_cam.status_code == 200

    with patch.object(listening_router, "_require_auth", AsyncMock(return_value={"id": "u-1", "email": "u@x"})), \
         patch.object(listening_router, "supabase_admin", db), \
         patch.object(gate, "require_active_cohort_for_cambridge", side_effect=paused_require):
        asyncio.run(exercise_concurrency())


def test_students_schema_strict_statuses_and_archived_student_handling():
    cols = _students_migration_columns()
    assert {"id", "user_id", "cohort_id", "archived_at"}.issubset(cols)
    assert "is_active" not in cols

    for mode, expected in (
        ("active", "active"),
        ("ended_removed", "ended"),
        ("ended_archived", "ended"),
        ("outside", "outside"),
    ):
        assert gate.learner_cambridge_cohort_status(_DB(_cohort_tables(mode)), "u-1") == expected

    # Archived student profile (`archived_at != None`) with cohort history resolves
    # to "ended" (never "active"), while an archived profile with zero cohort
    # history resolves to "outside".
    archived_with_cohort = _DB({
        "students": [{
            "id": "stu-arch",
            "user_id": "u-1",
            "cohort_id": "coh-1",
            "archived_at": "2026-11-15T00:00:00Z",
        }],
        "student_cohort_memberships": [{
            "id": "m-1",
            "student_id": "stu-arch",
            "cohort_id": "coh-1",
            "is_active": True,
        }],
        "cohorts": [{"id": "coh-1", "is_active": True, "archived_at": None}],
    })
    assert gate.learner_cambridge_cohort_status(archived_with_cohort, "u-1") == "ended"

    archived_no_history = _DB({
        "students": [{
            "id": "stu-arch-only",
            "user_id": "u-1",
            "cohort_id": None,
            "archived_at": "2026-11-15T00:00:00Z",
        }],
        "student_cohort_memberships": [],
        "cohorts": [],
    })
    assert gate.learner_cambridge_cohort_status(archived_no_history, "u-1") == "outside"


def test_schema_strict_students_rejects_nonexistent_is_active_column_and_fails_closed_503():
    db = _DB(_cohort_tables("active"))

    with pytest.raises(RuntimeError, match=r"42703.*students\.is_active"):
        db.table("students").select("id,cohort_id,is_active,archived_at").eq("user_id", "u-1").execute()

    with pytest.raises(RuntimeError, match=r"42703.*students\.is_active"):
        db.table("students").select("id").eq("is_active", True).execute()

    # If a caller selects a column absent from `students` schema, the gate must
    # catch the PostgREST 42703 failure and fail closed with HTTP 503.
    real_table = db.table

    def _inject_bad_select(name: str):
        q = real_table(name)
        if name == "students":
            orig_select = q.select
            q.select = lambda _cols="*", *a, **kw: orig_select("id,cohort_id,is_active,archived_at", *a, **kw)
        return q

    with patch.object(db, "table", side_effect=_inject_bad_select):
        with pytest.raises(HTTPException) as exc:
            gate.learner_cambridge_cohort_status(db, "u-1")
        assert exc.value.status_code == 503
