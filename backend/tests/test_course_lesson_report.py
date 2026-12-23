"""Backend tests for COURSE-LESSON-REPORT-1 (LESSONREPORT-0043 PR 2, AC1–AC7)."""

from __future__ import annotations

import copy
import unicodedata
from unittest.mock import AsyncMock, MagicMock

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from models.course_lesson_report import CourseLessonReport
from routers import admin_class_assignments as aca
from services import course_lesson_report as clr
from services import quiz_service


FORBIDDEN_FIELDS = {
    "prompt", "options", "answer", "explain", "why_wrong", "answer_given",
    "email", "phone", "user_id",
}


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, rpc_data=None, fail_tables: set[str] | None = None):
        self.tables = {k: list(v) for k, v in tables.items()}
        self.rpc_data = rpc_data
        self.fail_tables = set(fail_tables or ())
        self.writes: list[tuple[str, str]] = []

    def table(self, name: str):
        db = self

        class _Query:
            def __init__(self):
                self._filters: list = []
                self._limit: int | None = None
                self._range: tuple[int, int] | None = None
                self._order: str | None = None

            def select(self, *_a):
                return self

            def eq(self, col, val):
                self._filters.append(lambda r, c=col, v=val: str(r.get(c)) == str(v))
                return self

            def in_(self, col, vals):
                allowed = {str(v) for v in vals}
                self._filters.append(lambda r, c=col, a=allowed: str(r.get(c)) in a)
                return self

            def is_(self, col, val):
                if val == "null":
                    self._filters.append(lambda r, c=col: r.get(c) is None)
                return self

            def not_(self):
                return self

            def order(self, col, **_kw):
                self._order = col
                return self

            def limit(self, n):
                self._limit = n
                return self

            def range(self, start, end):
                self._range = (start, end)
                return self

            def insert(self, *_a):
                db.writes.append((name, "insert"))
                return self

            def update(self, *_a):
                db.writes.append((name, "update"))
                return self

            def upsert(self, *_a, **_kw):
                db.writes.append((name, "upsert"))
                return self

            def delete(self, *_a):
                db.writes.append((name, "delete"))
                return self

            def execute(self):
                if name in db.fail_tables:
                    raise RuntimeError(f"boom:{name}")
                rows = [r for r in db.tables.get(name, []) if all(f(r) for f in self._filters)]
                if self._order:
                    rows = sorted(rows, key=lambda r: str(r.get(self._order) or ""))
                if self._range is not None:
                    start, end = self._range
                    rows = rows[start:end + 1]
                if self._limit is not None:
                    rows = rows[:self._limit]
                return MagicMock(data=copy.deepcopy(rows))

        return _Query()

    def rpc(self, _name: str, _params: dict):
        db = self

        class _Rpc:
            def execute(self):
                return MagicMock(data=db.rpc_data)

        return _Rpc()


def _q(qid: str, *, answer: int = 0, skill: str = "KHUNG-CAU", item_key: str = "key",
       subtype: str = "A1", qtype: str = "mcq", counts: bool = True,
       bank_id: str = "bank-1") -> dict:
    return {
        "bank_id": bank_id,
        "qid": qid, "type": qtype, "subtype": subtype, "answer": answer,
        "skill": skill, "item_key": item_key, "counts_toward_mastery": counts,
    }


def _assignment(
    *, completion_mode: str = "single_attempt", bank_rev: str | None = "rev-1",
    bank_id: str = "bank-1", runtime: dict | None = None, due_at: str | None = "2026-12-01T00:00:00Z",
) -> dict:
    cfg: dict = {"completion_mode": completion_mode}
    if bank_rev is not None:
        cfg["bank_revision"] = bank_rev
    if runtime is not None:
        cfg["runtime"] = runtime
    return {
        "id": "asg-1", "cohort_id": "coh-1", "title": "Cuối khoá",
        "skill": "course", "content_id": bank_id, "due_at": due_at,
        "content_config": cfg,
    }


def _collect_keys(obj) -> set[str]:
    found: set[str] = set()
    if isinstance(obj, dict):
        for k, v in obj.items():
            found.add(k)
            found.update(_collect_keys(v))
    elif isinstance(obj, list):
        for item in obj:
            found.update(_collect_keys(item))
    return found


# ── FR-001 / AC4: lesson_tag_map ─────────────────────────────────────────────

def test_lesson_tag_map_meta_skill_item_key_conflicts_and_none():
    # AC4a: meta.lesson_map wins over skill and item_key.
    qs = [_q("Q1", skill="KHUNG-CAU", item_key="other"), _q("Q2", skill="B02", item_key="Buổi 03")]
    tags, cov, src, conflicts = clr.lesson_tag_map(
        {"meta": {"lesson_map": {"Q1": "B01", "Q2": "B04"}}}, qs,
    )
    assert tags == {"Q1": "B01", "Q2": "B04"}
    assert cov == "complete"
    assert src == {"meta": 2, "skill": 0, "item_key": 0}
    assert conflicts == 1  # AC4d: Q2 meta=B04 vs skill=B02 / item_key=B03

    # AC4b: production final shape (skill B01..B20, no lesson_map, subtype A1 ignored).
    tags, cov, src, conflicts = clr.lesson_tag_map(
        {"meta": {}},
        [_q("Q1", skill="B01", item_key="Buổi 01", subtype="B99"),
         _q("Q2", skill="B20", item_key="Buổi 20", subtype="A1")],
    )
    assert tags == {"Q1": "B01", "Q2": "B20"}
    assert cov == "complete"
    assert src == {"meta": 0, "skill": 2, "item_key": 0}
    assert conflicts == 0

    # AC4c: item_key fallback with NFC/NFD and rejects.
    nfd_key = unicodedata.normalize("NFD", " Buổi  12 ")
    qs_c = [
        _q("Q1", item_key="Buổi 7"),
        _q("Q2", item_key="buổi 07"),
        _q("Q3", item_key=nfd_key),
        _q("Q4", item_key="Buổi 7a"),
        _q("Q5", item_key="Bài 07"),
        _q("Q6", item_key="B7"),
        _q("Q7", qtype="writing", item_key="Buổi 01"),
    ]
    tags, cov, src, conflicts = clr.lesson_tag_map({}, qs_c)
    assert tags == {"Q1": "B07", "Q2": "B07", "Q3": "B12", "Q4": None, "Q5": None, "Q6": None}
    assert cov == "partial"
    assert src == {"meta": 0, "skill": 0, "item_key": 3}
    assert conflicts == 0

    # AC4: none when no source matches.
    tags, cov, src, _ = clr.lesson_tag_map({}, [_q("Q1", skill="KHUNG-CAU", item_key="khung 1")])
    assert tags == {"Q1": None}
    assert cov == "none"
    assert src == {"meta": 0, "skill": 0, "item_key": 0}


# ── AC1, AC2, AC3, FR-004, FR-006, FR-007 ────────────────────────────────────

def test_single_attempt_class_view_weak_boundary_and_states(monkeypatch):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {"st-1": {"left_at": "x"}})
    # 2 lessons: B01 has 5 questions (3/5 = 60.0% NOT weak!), B02 has 5 questions (2/5 = 40.0% weak!).
    questions = [
        *[_q(f"B01-{i}", answer=0, skill="B01") for i in range(5)],
        *[_q(f"B02-{i}", answer=0, skill="B02") for i in range(5)],
    ]
    key = {q["qid"]: q for q in questions}
    fp = quiz_service.course_bank_key_fingerprint(key)

    students = [
        {"id": "st-1", "full_name": "An", "student_code": "S1", "user_id": "u-1", "archived_at": None},
        {"id": "st-2", "full_name": "Bình", "student_code": "S2", "user_id": "u-2", "archived_at": None},
        {"id": "st-3", "full_name": "Chi", "student_code": "S3", "user_id": "u-3", "archived_at": None},
        {"id": "st-4", "full_name": "Dũng", "student_code": "S4", "user_id": None, "archived_at": None},
    ]
    items = [
        {
            "id": "it-1", "assignment_id": "asg-1", "student_id": "st-1", "score": 50.0, "passed_at": None, "submitted_at": "2026-12-01T00:00:00Z",
            "opened_at": "2026-11-30T00:00:00Z",
            "mastery": {"bank_rev": fp, "attempts": [{"phase": "run", "completed": True, "pct": 50.0, "sessions": ["ses-1"]}]},
        },
        {
            # AC2: timed out with only 2/10 answered (both correct) -> official score 20.0%, denom stays 5 per lesson!
            "id": "it-2", "assignment_id": "asg-1", "student_id": "st-2", "score": 20.0, "passed_at": None, "submitted_at": "2026-12-01T00:00:00Z",
            "opened_at": "2026-11-30T00:00:00Z",
            "mastery": {"bank_rev": fp, "attempts": [{"phase": "run", "completed": True, "timed_out": True, "pct": 20.0, "sessions": ["ses-2"]}]},
        },
        # AC3: in_progress
        {"id": "it-3", "assignment_id": "asg-1", "student_id": "st-3", "score": None, "passed_at": None, "submitted_at": None, "opened_at": "2026-11-30T00:00:00Z", "mastery": {}},
        # AC3: no_account
        {"id": "it-4", "assignment_id": "asg-1", "student_id": "st-4", "score": None, "passed_at": None, "submitted_at": None, "opened_at": None, "mastery": {}},
    ]
    sessions = [
        {"id": "ses-1", "class_assignment_item_id": "it-1", "kind": "run", "ended_by": "completed"},
        {"id": "ses-2", "class_assignment_item_id": "it-2", "kind": "run", "ended_by": "time_cap"},
        {"id": "ses-3", "class_assignment_item_id": "it-3", "kind": "run", "ended_by": None},
    ]
    attempts = [
        # st-1: 3/5 on B01 (60.0% NOT weak), 2/5 on B02 (40.0% weak)
        *[{"id": f"a1-1-{i}", "session_id": "ses-1", "qid": f"B01-{i}", "answer_given": 0 if i < 3 else 1, "created_at": f"2026-11-30T01:0{i}:00Z"} for i in range(5)],
        *[{"id": f"a1-2-{i}", "session_id": "ses-1", "qid": f"B02-{i}", "answer_given": 0 if i < 2 else 1, "created_at": f"2026-11-30T02:0{i}:00Z"} for i in range(5)],
        # st-2: timed out after answering 2 questions on B01 only (both correct) -> B01 2/5 = 40%, B02 0/5 = 0%
        {"id": "a2-1-0", "session_id": "ses-2", "qid": "B01-0", "answer_given": 0, "created_at": "2026-11-30T01:00:00Z"},
        {"id": "a2-1-1", "session_id": "ses-2", "qid": "B01-1", "answer_given": 0, "created_at": "2026-11-30T01:01:00Z"},
    ]
    db = _FakeDB(
        {
            "quiz_banks": [{"id": "bank-1", "code": "C1-FINAL", "title": "Final", "skill_area": "course", "meta": {}}],
            "quiz_questions": questions,
            "class_assignment_items": items,
            "students": students,
            "quiz_sessions": sessions,
            "quiz_attempts": attempts,
        },
        rpc_data="rev-1",
    )
    report = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1", assignment=_assignment(), db=db,
    )
    assert db.writes == []
    assert report.revision_state == "verified"
    assert report.lesson_tags == "complete"
    assert report.stale is False
    assert report.class_result.counted == 2
    assert report.class_result.assigned == 4
    assert report.class_result.sample_low is True
    assert report.class_result.weakest == ["B02", "B01"]

    by_sid = {r.student_id: r for r in report.learners}
    an = by_sid["st-1"]
    assert an.state == "graded"
    assert an.moved_or_archived is True
    assert an.reconciled is True
    assert an.score_mismatch is False
    b01_an = next(c for c in an.lessons if c.tag == "B01")
    b02_an = next(c for c in an.lessons if c.tag == "B02")
    assert (b01_an.correct, b01_an.total, b01_an.pct, b01_an.weak) == (3, 5, 60.0, False)
    assert (b02_an.correct, b02_an.total, b02_an.pct, b02_an.weak) == (2, 5, 40.0, True)
    assert an.weakest == ["B02"]

    binh = by_sid["st-2"]
    assert binh.state == "timed_out"
    assert binh.score_mismatch is False
    b01_b = next(c for c in binh.lessons if c.tag == "B01")
    b02_b = next(c for c in binh.lessons if c.tag == "B02")
    assert (b01_b.correct, b01_b.answered, b01_b.total, b01_b.pct) == (2, 2, 5, 40.0)
    assert (b02_b.correct, b02_b.answered, b02_b.total, b02_b.pct) == (0, 0, 5, 0.0)

    assert by_sid["st-3"].state == "in_progress" and by_sid["st-3"].lessons == []
    assert by_sid["st-4"].state == "no_account" and by_sid["st-4"].lessons == []

    # AC7: zero forbidden keys in serialized payload.
    dumped = report.model_dump(by_alias=True)
    assert _collect_keys(dumped).isdisjoint(FORBIDDEN_FIELDS)


def test_mastery_mode_keeps_first_attempt_and_never_reconciles(monkeypatch):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})
    questions = [_q("B01-0", answer=0, skill="B01"), _q("B01-1", answer=0, skill="B01")]
    db = _FakeDB(
        {
            "quiz_banks": [{"id": "bank-1", "code": "C1-M", "title": "Mastery", "skill_area": "course", "meta": {}}],
            "quiz_questions": questions,
            "class_assignment_items": [{
                "id": "it-1", "assignment_id": "asg-1", "student_id": "st-1", "score": 100.0,
                "passed_at": "2026-12-01T00:00:00Z", "submitted_at": "2026-12-01T00:00:00Z",
                "mastery": {"attempts": [{"phase": "run", "pct": 100.0}]},
            }],
            "students": [{"id": "st-1", "full_name": "An", "student_code": "S1", "user_id": "u-1"}],
            "quiz_sessions": [
                {"id": "run-1", "class_assignment_item_id": "it-1", "kind": "run"},
                {"id": "run-2", "class_assignment_item_id": "it-1", "kind": "run"},
                {"id": "ret-1", "class_assignment_item_id": "it-1", "kind": "retake"},
            ],
            "quiz_attempts": [
                {"id": "a1", "session_id": "run-1", "qid": "B01-0", "answer_given": 1, "created_at": "2026-11-30T01:00:00Z"},
                {"id": "a2", "session_id": "run-2", "qid": "B01-0", "answer_given": 0, "created_at": "2026-11-30T02:00:00Z"},
                {"id": "a3", "session_id": "run-1", "qid": "B01-1", "answer_given": 0, "created_at": "2026-11-30T01:01:00Z"},
                {"id": "a4", "session_id": "ret-1", "qid": "B01-0", "answer_given": 0, "created_at": "2026-11-30T03:00:00Z"},
            ],
        },
        rpc_data="rev-1",
    )
    report = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1",
        assignment=_assignment(completion_mode="mastery"), db=db,
    )
    row = report.learners[0]
    assert row.baseline == "first_attempt"
    assert row.reconciled is False
    assert row.score_mismatch is False
    assert report.stale is False
    assert (row.lessons[0].correct, row.lessons[0].total, row.lessons[0].pct) == (1, 2, 50.0)


def test_unknown_qid_and_missing_session_do_not_422_whole_class(monkeypatch):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})
    questions = [_q("B01-0", answer=0, skill="B01")]
    db = _FakeDB(
        {
            "quiz_banks": [{"id": "bank-1", "code": "C1-F", "title": "Final", "skill_area": "course", "meta": {}}],
            "quiz_questions": questions,
            "class_assignment_items": [
                {
                    "id": "it-1", "assignment_id": "asg-1", "student_id": "st-1", "score": 100.0,
                    "submitted_at": "2026-12-01T00:00:00Z",
                    "mastery": {"attempts": [{"phase": "run", "completed": True, "pct": 100.0, "sessions": ["ses-1"]}]},
                },
                {
                    "id": "it-2", "assignment_id": "asg-1", "student_id": "st-2", "score": 100.0,
                    "submitted_at": "2026-12-01T00:00:00Z",
                    "mastery": {"attempts": [{"phase": "run", "completed": True, "pct": 100.0, "sessions": ["missing"]}]},
                },
            ],
            "students": [
                {"id": "st-1", "full_name": "An", "student_code": "S1", "user_id": "u-1"},
                {"id": "st-2", "full_name": "Bình", "student_code": "S2", "user_id": "u-2"},
            ],
            "quiz_sessions": [{"id": "ses-1", "class_assignment_item_id": "it-1", "kind": "run"}],
            "quiz_attempts": [
                {"id": "a1", "session_id": "ses-1", "qid": "B01-0", "answer_given": 0, "created_at": "2026-11-30T01:00:00Z"},
                {"id": "a2", "session_id": "ses-1", "qid": "FOREIGN-99", "answer_given": 0, "created_at": "2026-11-30T01:01:00Z"},
            ],
        },
        rpc_data="rev-1",
    )
    report = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1", assignment=_assignment(), db=db,
    )
    assert report.stale is True
    assert report.unmatched_answers == 1
    by_sid = {r.student_id: r for r in report.learners}
    assert by_sid["st-1"].state == "graded"
    assert by_sid["st-1"].lessons[0].correct == 1
    assert by_sid["st-2"].state == "unreadable"
    assert by_sid["st-2"].unreadable is True
    assert by_sid["st-2"].lessons == []


# ── AC5 & FR-008: revision states and 409 drift ──────────────────────────────

def test_revision_keys_verified_unknown_and_drift(monkeypatch):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})
    questions = [_q("B01-0", answer=0, skill="B01")]
    fp = quiz_service.course_bank_key_fingerprint({"B01-0": questions[0]})

    base_tables = {
        "quiz_banks": [{"id": "bank-1", "code": "C1-F", "title": "Final", "skill_area": "course", "meta": {}}],
        "quiz_questions": questions,
        "class_assignment_items": [{
            "id": "it-1", "assignment_id": "asg-1", "student_id": "st-1", "score": 100.0,
            "submitted_at": "2026-12-01T00:00:00Z",
            "mastery": {"bank_rev": fp, "attempts": [{"phase": "run", "completed": True, "pct": 100.0, "sessions": ["ses-1"]}]},
        }],
        "students": [{"id": "st-1", "full_name": "An", "student_code": "S1", "user_id": "u-1"}],
        "quiz_sessions": [{"id": "ses-1", "class_assignment_item_id": "it-1", "kind": "run"}],
        "quiz_attempts": [{"id": "a1", "session_id": "ses-1", "qid": "B01-0", "answer_given": 0, "created_at": "2026-11-30T01:00:00Z"}],
    }

    # keys_verified when frozen != live, but bank_rev matches live fingerprint.
    rep = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1",
        assignment=_assignment(bank_rev="old-rev"), db=_FakeDB(base_tables, rpc_data="new-rev"),
    )
    assert rep.revision_state == "keys_verified"
    assert rep.warnings

    # unknown when no frozen revision.
    rep_unk = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1",
        assignment=_assignment(bank_rev=None), db=_FakeDB(base_tables, rpc_data="new-rev"),
    )
    assert rep_unk.revision_state == "unknown"
    assert rep_unk.warnings

    # AC5: 409 with zero numbers when bank_rev drifts.
    drift_tables = copy.deepcopy(base_tables)
    drift_tables["class_assignment_items"][0]["mastery"]["bank_rev"] = "000000000000"
    with pytest.raises(HTTPException) as caught:
        clr.build_lesson_report(
            cohort_id="coh-1", assignment_id="asg-1",
            assignment=_assignment(bank_rev="old-rev"), db=_FakeDB(drift_tables, rpc_data="new-rev"),
        )
    assert caught.value.status_code == 409
    assert caught.value.detail["code"] == "lesson_report_revision_drift"
    assert "lessons" not in caught.value.detail
    assert "learners" not in caught.value.detail


# ── FR-009 / Router contract ─────────────────────────────────────────────────

def test_admin_route_auth_404_422_and_200(monkeypatch):
    app = FastAPI()
    app.include_router(aca.router)
    client = TestClient(app)

    questions = [_q("B01-0", answer=0, skill="B01")]
    db = _FakeDB(
        {
            "cohorts": [{"id": "coh-1", "name": "C1"}],
            "class_assignments": [_assignment()],
            "quiz_banks": [{"id": "bank-1", "code": "C1-F", "title": "Final", "skill_area": "course", "meta": {}}],
            "quiz_questions": questions,
            "class_assignment_items": [],
        },
        rpc_data="rev-1",
    )
    monkeypatch.setattr(aca, "supabase_admin", db)
    monkeypatch.setattr(aca, "require_admin", AsyncMock(return_value={"id": "admin-1", "role": "admin"}))
    monkeypatch.setattr(aca.blackeye, "guard_generic_assignment", lambda *_a, **_kw: None)
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})

    # 200 valid
    res = client.get("/admin/cohorts/coh-1/assignments/asg-1/lesson-report")
    assert res.status_code == 200
    body = res.json()
    CourseLessonReport.model_validate(body)
    assert body["lesson_tags"] == "complete"
    assert _collect_keys(body).isdisjoint(FORBIDDEN_FIELDS)

    # 404 wrong cohort
    assert client.get("/admin/cohorts/coh-2/assignments/asg-1/lesson-report").status_code == 404

    # 422 advanced_vocab
    db.tables["class_assignments"] = [_assignment(runtime={"kind": "advanced_vocab"})]
    res_av = client.get("/admin/cohorts/coh-1/assignments/asg-1/lesson-report")
    assert res_av.status_code == 422
    assert res_av.json()["detail"]["code"] == "lesson_report_not_applicable"

    # 403 non-admin
    monkeypatch.setattr(aca, "require_admin", AsyncMock(side_effect=HTTPException(403, "Admin only")))
    assert client.get("/admin/cohorts/coh-1/assignments/asg-1/lesson-report").status_code == 403


# ── Review fixes (Xưởng 2026-12-23) ──────────────────────────────────────────

def test_students_read_failure_marks_rows_unreadable_not_no_account(monkeypatch):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})
    questions = [_q("B01-0", answer=0, skill="B01")]
    db = _FakeDB(
        {
            "quiz_banks": [{"id": "bank-1", "code": "C1-F", "title": "Final", "skill_area": "course", "meta": {}}],
            "quiz_questions": questions,
            "class_assignment_items": [{
                "id": "it-1", "assignment_id": "asg-1", "student_id": "st-1", "score": 100.0,
                "submitted_at": "2026-12-01T00:00:00Z",
                "mastery": {"attempts": [{"phase": "run", "completed": True, "pct": 100.0, "sessions": ["ses-1"]}]},
            }],
            "students": [{"id": "st-1", "full_name": "An", "student_code": "S1", "user_id": "u-1"}],
            "quiz_sessions": [{"id": "ses-1", "class_assignment_item_id": "it-1", "kind": "run"}],
            "quiz_attempts": [
                {"id": "a1", "session_id": "ses-1", "qid": "B01-0", "answer_given": 0, "created_at": "2026-11-30T01:00:00Z"},
            ],
        },
        rpc_data="rev-1",
        fail_tables={"students"},
    )
    report = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1", assignment=_assignment(), db=db,
    )
    assert report.stale is True
    assert report.class_result.counted == 0
    row = report.learners[0]
    assert row.state == "unreadable"
    assert row.unreadable is True
    assert row.lessons == []


@pytest.mark.parametrize("correct,official_score,expect_mismatch", [
    (3, 18.8, False),   # 3/16 = 18.75 vs rounded 18.8 (diff 0.05000000000000071)
    (5, 31.3, False),   # 5/16 = 31.25 vs rounded 31.3
    (3, 25.0, True),    # genuine mismatch must still flag
])
def test_reconcile_rounding_tolerance_on_16_questions(monkeypatch, correct, official_score, expect_mismatch):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})
    questions = [_q(f"B01-{i}", answer=0, skill="B01") for i in range(16)]
    attempts = [
        {
            "id": f"a{i}", "session_id": "ses-1", "qid": f"B01-{i}",
            "answer_given": (0 if i < correct else 1),
            "created_at": f"2026-11-30T01:{i:02d}:00Z",
        }
        for i in range(16)
    ]
    db = _FakeDB(
        {
            "quiz_banks": [{"id": "bank-1", "code": "C1-16", "title": "16Q", "skill_area": "course", "meta": {}}],
            "quiz_questions": questions,
            "class_assignment_items": [{
                "id": "it-1", "assignment_id": "asg-1", "student_id": "st-1", "score": official_score,
                "submitted_at": "2026-12-01T00:00:00Z",
                "mastery": {"attempts": [{"phase": "run", "completed": True, "pct": official_score, "sessions": ["ses-1"]}]},
            }],
            "students": [{"id": "st-1", "full_name": "An", "student_code": "S1", "user_id": "u-1"}],
            "quiz_sessions": [{"id": "ses-1", "class_assignment_item_id": "it-1", "kind": "run"}],
            "quiz_attempts": attempts,
        },
        rpc_data="rev-1",
    )
    report = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1", assignment=_assignment(), db=db,
    )
    row = report.learners[0]
    assert row.reconciled is True
    assert row.score_mismatch is expect_mismatch
    assert report.stale is expect_mismatch


def test_mastery_incomplete_attempt_stays_in_progress(monkeypatch):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})
    questions = [_q("B01-0", answer=0, skill="B01")]
    db = _FakeDB(
        {
            "quiz_banks": [{"id": "bank-1", "code": "C1-M", "title": "Mastery", "skill_area": "course", "meta": {"sections": ["quiz", "writing"]}}],
            "quiz_questions": questions,
            "class_assignment_items": [{
                "id": "it-1", "assignment_id": "asg-1", "student_id": "st-1", "score": None,
                "opened_at": "2026-11-30T00:00:00Z",
                "passed_at": None, "submitted_at": None,
                "mastery": {"attempts": [{"phase": "run", "completed": False, "pct": None}]},
            }],
            "students": [{"id": "st-1", "full_name": "An", "student_code": "S1", "user_id": "u-1"}],
            "quiz_sessions": [{"id": "run-1", "class_assignment_item_id": "it-1", "kind": "run"}],
            "quiz_attempts": [
                {"id": "a1", "session_id": "run-1", "qid": "B01-0", "answer_given": 0, "created_at": "2026-11-30T01:00:00Z"},
            ],
        },
        rpc_data="rev-1",
    )
    report = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1",
        assignment=_assignment(completion_mode="mastery"), db=db,
    )
    assert report.class_result.counted == 0
    row = report.learners[0]
    assert row.state == "in_progress"
    assert row.lessons == []


def test_required_sections_error_sets_stale_and_logs(monkeypatch, caplog):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})

    def _boom(_assignment, **_kw):
        raise RuntimeError("bad section config")

    monkeypatch.setattr(clr, "course_required_sections", _boom)
    questions = [_q("B01-0", answer=0, skill="B01")]
    db = _FakeDB(
        {
            "quiz_banks": [{"id": "bank-1", "code": "C1-F", "title": "Final", "skill_area": "course", "meta": {}}],
            "quiz_questions": questions,
            "class_assignment_items": [],
        },
        rpc_data="rev-1",
    )
    with caplog.at_level("WARNING"):
        report = clr.build_lesson_report(
            cohort_id="coh-1", assignment_id="asg-1", assignment=_assignment(), db=db,
        )
    assert report.stale is True
    assert any("required_sections read failed" in rec.message for rec in caplog.records)


def test_timed_cutoff_excludes_answers_after_expiry(monkeypatch):
    monkeypatch.setattr(clr, "left_memberships_for_cohort", lambda *_a: {})
    questions = [_q("B01-0", answer=0, skill="B01"), _q("B01-1", answer=0, skill="B01")]
    asg = _assignment()
    asg["content_config"]["time_limit_minutes"] = 30
    db = _FakeDB(
        {
            "quiz_banks": [{"id": "bank-1", "code": "C1-T", "title": "Timed", "skill_area": "course", "meta": {}}],
            "quiz_questions": questions,
            "class_assignment_items": [{
                "id": "it-1", "assignment_id": "asg-1", "student_id": "st-1", "score": 50.0,
                "opened_at": "2026-11-30T01:00:00Z",
                "submitted_at": "2026-11-30T01:35:00Z",
                "timed_limit_minutes": 30,
                "timed_expires_at": "2026-11-30T01:30:00Z",
                "mastery": {"attempts": [{"phase": "run", "completed": True, "next_action": "timed_out", "pct": 50.0, "sessions": ["ses-1"]}]},
            }],
            "students": [{"id": "st-1", "full_name": "An", "student_code": "S1", "user_id": "u-1"}],
            "quiz_sessions": [{"id": "ses-1", "class_assignment_item_id": "it-1", "kind": "run"}],
            "quiz_attempts": [
                {"id": "a1", "session_id": "ses-1", "qid": "B01-0", "answer_given": 0, "created_at": "2026-11-30T01:10:00Z"},
                {"id": "a2", "session_id": "ses-1", "qid": "B01-1", "answer_given": 0, "created_at": "2026-11-30T01:31:00Z"},
            ],
        },
        rpc_data="rev-1",
    )
    report = clr.build_lesson_report(
        cohort_id="coh-1", assignment_id="asg-1", assignment=asg, db=db,
    )
    row = report.learners[0]
    assert row.state == "timed_out"
    assert row.score_mismatch is False
    assert (row.lessons[0].correct, row.lessons[0].answered, row.lessons[0].total, row.lessons[0].pct) == (1, 1, 2, 50.0)
