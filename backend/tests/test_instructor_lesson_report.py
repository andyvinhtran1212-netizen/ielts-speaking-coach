"""LESSONREPORT-0043 PR 4 (Mục 712 / D-841): instructor read-only lesson reports.

Covers:
  - GET /instructor/lesson-reports (FR-013)
  - GET /instructor/cohorts/{cohort_id}/assignments/{assignment_id}/lesson-report (FR-010)
  - Byte-identical 404 parity across non-owned, mixed, missing, and non-course targets (AC6)
  - 409 revision drift & 422 not-applicable passthrough
  - Admin ?as_instructor impersonation audit
  - Off-loop execution via tests/loop_gate.py
"""

from __future__ import annotations

import asyncio
import copy
import threading
from collections import defaultdict
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI, HTTPException

from models.course_lesson_report import (
    CourseLessonReport,
    CourseLessonReportAssignment,
    CourseLessonReportBank,
    CourseLessonReportClass,
    CourseLessonReportTagSources,
)
from routers import instructor as ins
from services import course_lesson_report as clr
from services import instructor_access as ia
from tests.loop_gate import WAIT, LoopGate, until

INS_A = "00000000-0000-0000-0000-0000000000a1"
INS_B = "00000000-0000-0000-0000-0000000000b2"
INS_EMPTY = "00000000-0000-0000-0000-0000000000c3"
ADMIN = "00000000-0000-0000-0000-000000000099"
LEARNER = "00000000-0000-0000-0000-0000000000d4"
COHORT_A = "11111111-1111-1111-1111-111111111111"
COHORT_B = "22222222-2222-2222-2222-222222222222"
ASSIGN_A = "aaaa1111-1111-1111-1111-111111111111"
ASSIGN_A_WRITING = "aaaa2222-2222-2222-2222-222222222222"
ASSIGN_A_ADV_VOCAB = "aaaa3333-3333-3333-3333-333333333333"
ASSIGN_A_DRAFT = "aaaa4444-4444-4444-4444-444444444444"
ASSIGN_B = "bbbb1111-1111-1111-1111-111111111111"
MISSING_COHORT = "99999999-9999-9999-9999-999999999999"
MISSING_ASSIGN = "88888888-8888-8888-8888-888888888888"

# Real columns on public.class_assignments (migrations 177, 183, 193).
_CLASS_ASSIGNMENTS_COLUMNS = frozenset({
    "id", "cohort_id", "lesson_id", "skill", "content_id", "content_config",
    "title", "instructions", "due_at", "publish_at", "status", "assigned_by",
    "created_at", "updated_at", "kind", "subgroup_id",
})


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, table):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters = []
        self.limit_n = None

    def select(self, columns="*", *_a, **_k):
        if self.table == "class_assignments" and isinstance(columns, str) and columns.strip() != "*":
            for raw_col in columns.split(","):
                col = raw_col.strip()
                if col and col not in _CLASS_ASSIGNMENTS_COLUMNS:
                    raise RuntimeError(f"Unknown column {col!r} on class_assignments")
        return self
    def order(self, *_a, **_k): return self
    def range(self, *_a, **_k): return self
    def limit(self, n): self.limit_n = n; return self
    def eq(self, col, val): self.filters.append(lambda r: str(r.get(col)) == str(val)); return self
    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self.filters.append(lambda r: str(r.get(col)) in allowed)
        return self
    def insert(self, payload): self.op = "insert"; self.payload = payload; return self

    def execute(self):
        with self.db.lock:
            hook = self.db.on_execute.get(self.table)
        if hook is not None:
            hook()
        with self.db.lock:
            rows = self.db.tables[self.table]
            if self.op == "insert":
                row = copy.deepcopy(self.payload)
                rows.append(row)
                return _Res([copy.deepcopy(row)])
            matched = [copy.deepcopy(r) for r in rows if all(f(r) for f in self.filters)]
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            return _Res(matched)


class _FakeDB:
    def __init__(self):
        self.tables = defaultdict(list)
        self.lock = threading.Lock()
        self.on_execute = {}

    def table(self, name):
        return _Query(self, name)


def _sample_report(assignment_id: str) -> CourseLessonReport:
    return CourseLessonReport(
        assignment=CourseLessonReportAssignment(
            id=assignment_id,
            title="C1 Final",
            completion_mode="single_attempt",
            due_at="2026-12-31T12:00:00Z",
            sealed=False,
        ),
        bank=CourseLessonReportBank(id="bank-1", code="C1-FINAL", title="Final", quiz_question_count=20),
        lesson_tags="complete",
        untagged_count=0,
        tag_sources=CourseLessonReportTagSources(meta=20, skill=0, item_key=0),
        tag_conflicts=0,
        excluded_sections=[],
        revision_state="verified",
        weak_pct=60,
        lessons=[],
        class_result=CourseLessonReportClass(counted=0, assigned=0, sample_low=True, lessons=[], weakest=[]),
        learners=[],
        unmatched_answers=0,
        stale=False,
        warnings=[],
    )


class _Env:
    def __init__(self, monkeypatch):
        self.db = _FakeDB()
        self.report_error: Exception | None = None
        self.build_calls: list[tuple[str, str]] = []
        self._seed()

        async def fake_require_instructor(authorization):
            mapping = {
                "Bearer a": {"id": INS_A, "role": "instructor", "is_active": True},
                "Bearer b": {"id": INS_B, "role": "instructor", "is_active": True},
                "Bearer empty": {"id": INS_EMPTY, "role": "instructor", "is_active": True},
                "Bearer admin": {"id": ADMIN, "role": "admin", "is_active": True},
            }
            if authorization == "Bearer learner":
                raise HTTPException(403, "Forbidden")
            if authorization not in mapping:
                raise HTTPException(401, "Unauthorized")
            return mapping[authorization]

        def fake_build(*, cohort_id, assignment_id, assignment, db):
            self.build_calls.append((cohort_id, assignment_id))
            if self.report_error:
                raise self.report_error
            return _sample_report(assignment_id)

        monkeypatch.setattr(ins, "supabase_admin", self.db)
        monkeypatch.setattr(ia, "supabase_admin", self.db)
        monkeypatch.setattr(ins, "require_instructor", fake_require_instructor)
        monkeypatch.setattr(clr, "build_lesson_report", fake_build)

    def _seed(self):
        self.db.tables["users"].extend([
            {"id": INS_A, "role": "instructor", "is_active": True},
            {"id": INS_B, "role": "instructor", "is_active": True},
            {"id": INS_EMPTY, "role": "instructor", "is_active": True},
            {"id": ADMIN, "role": "admin", "is_active": True},
            {"id": LEARNER, "role": "student", "is_active": True},
        ])
        self.db.tables["cohorts"].extend([
            {"id": COHORT_A, "name": "C1 Tue-Fri", "created_by": INS_A, "created_at": "2026-12-01T00:00:00Z"},
            {"id": COHORT_B, "name": "C1 Mon-Thu", "created_by": INS_B, "created_at": "2026-12-02T00:00:00Z"},
        ])
        self.db.tables["class_assignments"].extend([
            {
                "id": ASSIGN_A, "cohort_id": COHORT_A, "skill": "course", "status": "published",
                "title": "C1 Final A", "content_config": {"completion_mode": "single_attempt"},
                "due_at": "2026-12-31T12:00:00Z", "created_at": "2026-12-10T00:00:00Z",
            },
            {
                "id": ASSIGN_A_WRITING, "cohort_id": COHORT_A, "skill": "writing", "status": "published",
                "title": "Writing A", "content_config": {},
                "due_at": None, "created_at": "2026-12-09T00:00:00Z",
            },
            {
                "id": ASSIGN_A_ADV_VOCAB, "cohort_id": COHORT_A, "skill": "course", "status": "published",
                "title": "Adv Vocab A", "content_config": {"runtime": {"kind": "advanced_vocab"}},
                "due_at": None, "created_at": "2026-12-08T00:00:00Z",
            },
            {
                "id": ASSIGN_A_DRAFT, "cohort_id": COHORT_A, "skill": "course", "status": "draft",
                "title": "Draft Course A", "content_config": {},
                "due_at": None, "created_at": "2026-12-07T00:00:00Z",
            },
            {
                "id": ASSIGN_B, "cohort_id": COHORT_B, "skill": "course", "status": "published",
                "title": "C1 Final B", "content_config": {},
                "due_at": None, "created_at": "2026-12-11T00:00:00Z",
            },
        ])

    def app(self):
        app = FastAPI()
        app.include_router(ins.router)

        @app.get("/ping")
        async def ping():
            return {"ok": True}

        return app


@pytest.fixture
def env(monkeypatch):
    return _Env(monkeypatch)


def _run(env, scenario):
    async def main():
        transport = httpx.ASGITransport(app=env.app())
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
            return await scenario(client)

    return asyncio.run(main())


def test_404_byte_identical_across_idor_mixed_missing_and_non_course_bank(env):
    """AC6 + Phản biện: every unauthorized/missing/non-course case returns byte-identical 404."""
    async def scenario(client):
        h = {"Authorization": "Bearer a"}
        r_non_owned = await client.get(f"/instructor/cohorts/{COHORT_B}/assignments/{ASSIGN_B}/lesson-report", headers=h)
        r_mixed = await client.get(f"/instructor/cohorts/{COHORT_A}/assignments/{ASSIGN_B}/lesson-report", headers=h)
        r_missing_cohort = await client.get(f"/instructor/cohorts/{MISSING_COHORT}/assignments/{ASSIGN_A}/lesson-report", headers=h)
        r_missing_assign = await client.get(f"/instructor/cohorts/{COHORT_A}/assignments/{MISSING_ASSIGN}/lesson-report", headers=h)

        env.report_error = HTTPException(404, "Không tìm thấy bộ đề khoá học cho bài giao này.")
        r_bad_bank = await client.get(f"/instructor/cohorts/{COHORT_A}/assignments/{ASSIGN_A}/lesson-report", headers=h)
        env.report_error = None
        return [r_non_owned, r_mixed, r_missing_cohort, r_missing_assign, r_bad_bank]

    responses = _run(env, scenario)
    assert all(r.status_code == 404 for r in responses), [(r.status_code, r.text) for r in responses]
    bodies = {r.content for r in responses}
    assert len(bodies) == 1, f"404 bodies diverged: {bodies}"
    assert responses[0].json() == {"detail": "Không tìm thấy."}


def test_list_and_detail_scoped_to_owned_cohorts_and_impersonation_audited(env):
    async def scenario(client):
        list_a = await client.get("/instructor/lesson-reports", headers={"Authorization": "Bearer a"})
        list_empty = await client.get("/instructor/lesson-reports", headers={"Authorization": "Bearer empty"})
        detail_a = await client.get(
            f"/instructor/cohorts/{COHORT_A}/assignments/{ASSIGN_A}/lesson-report",
            headers={"Authorization": "Bearer a"},
        )
        learner_list = await client.get("/instructor/lesson-reports", headers={"Authorization": "Bearer learner"})
        learner_detail = await client.get(
            f"/instructor/cohorts/{COHORT_A}/assignments/{ASSIGN_A}/lesson-report",
            headers={"Authorization": "Bearer learner"},
        )
        impersonated = await client.get(
            f"/instructor/cohorts/{COHORT_B}/assignments/{ASSIGN_B}/lesson-report?as_instructor={INS_B}",
            headers={"Authorization": "Bearer admin"},
        )
        return list_a, list_empty, detail_a, learner_list, learner_detail, impersonated

    list_a, list_empty, detail_a, learner_list, learner_detail, impersonated = _run(env, scenario)
    assert list_a.status_code == 200
    assert [row["assignment_id"] for row in list_a.json()] == [ASSIGN_A]
    assert list_a.json()[0]["completion_mode"] == "single_attempt"
    assert list_empty.status_code == 200 and list_empty.json() == []
    # Admin listing for INS_B confirms default completion_mode='mastery' when absent from content_config.
    list_b = _run(env, lambda client: client.get(
        f"/instructor/lesson-reports?as_instructor={INS_B}",
        headers={"Authorization": "Bearer admin"},
    ))
    assert list_b.status_code == 200
    assert [row["assignment_id"] for row in list_b.json()] == [ASSIGN_B]
    assert list_b.json()[0]["completion_mode"] == "mastery"
    assert detail_a.status_code == 200
    assert detail_a.json()["assignment"]["id"] == ASSIGN_A
    assert "class" in detail_a.json()
    assert learner_list.status_code == 403
    assert learner_detail.status_code == 403
    assert impersonated.status_code == 200
    assert impersonated.json()["assignment"]["id"] == ASSIGN_B
    audits = env.db.tables["governance_audit"]
    assert len(audits) == 2
    assert all(a["action"] == "impersonate" and a["target_instructor"] == INS_B for a in audits)


def test_drift_409_and_not_applicable_422_passthrough(env):
    async def scenario(client):
        h = {"Authorization": "Bearer a"}
        env.report_error = HTTPException(409, {"code": "lesson_report_revision_drift", "detail": "Đề đã sửa."})
        r409 = await client.get(f"/instructor/cohorts/{COHORT_A}/assignments/{ASSIGN_A}/lesson-report", headers=h)
        env.report_error = HTTPException(422, {"code": "lesson_report_not_applicable", "detail": "Không áp dụng."})
        r422 = await client.get(f"/instructor/cohorts/{COHORT_A}/assignments/{ASSIGN_A}/lesson-report", headers=h)
        env.report_error = None
        return r409, r422

    r409, r422 = _run(env, scenario)
    assert r409.status_code == 409 and r409.json()["detail"]["code"] == "lesson_report_revision_drift"
    assert r422.status_code == 422 and r422.json()["detail"]["code"] == "lesson_report_not_applicable"


def test_instructor_lesson_report_runs_off_the_event_loop(env):
    gate = LoopGate()
    env.db.on_execute["cohorts"] = gate.park

    async def scenario(client):
        calls = asyncio.gather(
            client.get("/instructor/lesson-reports", headers={"Authorization": "Bearer a"}),
            client.get(
                f"/instructor/cohorts/{COHORT_A}/assignments/{ASSIGN_A}/lesson-report",
                headers={"Authorization": "Bearer a"},
            ),
        )
        try:
            overlapped = await until(lambda: gate.inside >= 2, stop=calls)
            ping = await asyncio.wait_for(client.get("/ping"), WAIT)
            parked = overlapped and not calls.done() and not gate.released
        finally:
            gate.release()
        return await asyncio.wait_for(calls, WAIT), ping, parked

    responses, ping, parked = _run(env, scenario)
    assert [r.status_code for r in responses] == [200, 200]
    assert ping.status_code == 200
    assert parked and not gate.timed_out
    assert threading.get_ident() not in gate.threads
