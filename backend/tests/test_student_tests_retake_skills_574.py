"""Mục 574 (D-679): TESTS-V2-RETAKE-SKILLS-1 phần A.

Verifies `build_assigned_exams` and `mock_results` report the real skills for:
- writing-only retake exams across unentered, in-progress, and released states;
- audience-assigned exams (flag on, taking precedence over old assignments);
- writing-exempt sittings (`writing_not_applicable_at` set) in both lists;
- empty `skills` on assignment/audience rows returning `None` (never guessing);
- assignment/audience read errors degrading `assigned_exams`;
- sequential exams ignoring stray `mock_exam_assignments` rows;
- regular cohort exams staying unchanged;
- DB read count not increasing vs pre-574.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from services import student_tests as stt
from tests.test_mock_exam_learner_audience import _learner_flag
from tests.test_mock_exam_workflow import (  # noqa: F401 — fixtures
    _seed_exam,
    _seed_retake,
    fake_db,
    svc,
)

NOW = datetime.now(timezone.utc)
ALL_FOUR = ["listening", "reading", "writing", "speaking"]


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _seed_audience(fake, exam, user_id, *, skills, selected=True, purpose="main",
                   open_from=None, open_until=None, added_at=None):
    row = {
        "id": str(uuid4()),
        "exam_id": exam["id"],
        "user_id": str(user_id),
        "student_id": str(uuid4()),
        "source_kind": "learner",
        "skills": skills,
        "selected": selected,
        "open_from": open_from,
        "open_until": open_until,
        "purpose": purpose,
        "added_at": added_at or _iso(NOW - timedelta(days=1)),
    }
    fake.seed("mock_exam_audiences", row)
    return row


def _seed_assignment(fake, exam_id, user_id, skills):
    fake.seed("mock_exam_assignments", {
        "id": str(uuid4()),
        "exam_id": exam_id,
        "user_id": str(user_id),
        "skills": skills,
        "open_from": None,
        "open_until": None,
    })


def _seed_sitting(fake, exam_id, user_id, *, status, assigned_skills=None,
                  writing_not_applicable_at=None, minutes_ago=5, sitting_id=None):
    sid = sitting_id or str(uuid4())
    row = {
        "id": sid,
        "mock_exam_id": exam_id,
        "user_id": str(user_id),
        "status": status,
        "assigned_skills": assigned_skills,
        "writing_not_applicable_at": writing_not_applicable_at,
        "created_at": _iso(NOW - timedelta(minutes=minutes_ago + 60)),
        "listening_submitted_at": None,
        "reading_submitted_at": None,
        "writing_submitted_at": _iso(NOW - timedelta(minutes=minutes_ago)),
        "speaking_completed_at": None,
    }
    fake.seed("mock_exam_sittings", row)
    return row


class _CountingDB:
    """Wraps fake_db to count `.execute()` calls per table and enforce `.select()` projections."""

    def __init__(self, inner, *, project: bool = False):
        self._inner = inner
        self._project = project
        self.counts: dict[str, int] = {}

    def total(self) -> int:
        return sum(self.counts.values())

    def table(self, name):
        outer = self
        q = self._inner.table(name)
        selected_cols: list[str] | None = None

        class _Proxy:
            def __getattr__(self, attr):
                val = getattr(q, attr)
                if attr == "select":
                    def _select(cols="*", *a, **k):
                        nonlocal selected_cols
                        if outer._project and isinstance(cols, str) and cols.strip() != "*":
                            selected_cols = [c.strip() for c in cols.split(",") if c.strip()]
                        res = val(cols, *a, **k)
                        return self if res is q else res
                    return _select
                if attr == "execute":
                    def _exec(*a, **k):
                        outer.counts[name] = outer.counts.get(name, 0) + 1
                        res = val(*a, **k)
                        if selected_cols is not None and isinstance(getattr(res, "data", None), list):
                            res.data = [
                                {c: r[c] for c in selected_cols if c in r}
                                for r in res.data
                            ]
                        return res
                    return _exec
                if callable(val):
                    def _chain(*a, **k):
                        res = val(*a, **k)
                        return self if res is q else res
                    return _chain
                return val

        return _Proxy()


def _by_exam(rows):
    return {r["exam_id"]: r for r in rows}


def _add_writing_only_retake_base(fake, user_id):
    exam = _seed_retake(fake, user_id, ["writing"])
    exam["speaking_topic_set"] = {"part1": ["x"]}
    return exam


def test_writing_only_retake_unentered_in_progress_and_released(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, False)
    u = str(uuid4())
    exam = _add_writing_only_retake_base(fake_db, u)

    # 1) Unentered
    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["state"] == "open"
    assert rows[exam["id"]]["has_sitting_in_progress"] is False
    assert rows[exam["id"]]["skills"] == ["writing"]

    # 2) In progress
    s = _seed_sitting(fake_db, exam["id"], u, status="lrw_in_progress",
                      assigned_skills=["writing"])
    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["state"] == "open"
    assert rows[exam["id"]]["has_sitting_in_progress"] is True
    assert rows[exam["id"]]["skills"] == ["writing"]

    # 3) Released
    s["status"] = "released"
    fake_db.seed("mock_exam_reviews", {
        "id": str(uuid4()),
        "sitting_id": s["id"],
        "final_bands": {"writing": 6.5, "overall": 6.5},
        "released_at": _iso(NOW),
    })
    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["state"] == "released"
    assert rows[exam["id"]]["has_sitting_in_progress"] is False
    assert rows[exam["id"]]["skills"] == ["writing"]


def test_audience_exam_uses_picked_audience_skills_over_assignment(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, True)
    u = str(uuid4())
    exam = _seed_retake(fake_db, u, ["writing"])
    exam["speaking_topic_set"] = {"part1": ["x"]}
    # Selected makeup and selected main: main wins per _pick_audience.
    _seed_audience(fake_db, exam, u, skills=["speaking"], purpose="makeup")
    _seed_audience(fake_db, exam, u, skills=["reading", "listening"], purpose="main")

    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["state"] == "open"
    assert rows[exam["id"]]["skills"] == ["listening", "reading"]


def test_audience_exam_hides_unlisted_user_even_with_assignment_row(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, True)
    u_listed, u_other = str(uuid4()), str(uuid4())
    exam = _seed_retake(fake_db, u_other, ["writing"])
    _seed_audience(fake_db, exam, u_listed, skills=["listening"])

    assert stt.build_assigned_exams(fake_db, u_other) == []


def test_writing_exempt_sitting_excludes_writing_in_both_lists(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, False)
    u = str(uuid4())
    cohort_id = str(uuid4())
    monkeypatch.setattr(svc, "_active_cohort_ids_for_user", lambda uid: {cohort_id} if str(uid) == u else set())
    exam = _seed_exam(fake_db, cohort_id=cohort_id, speaking=True)
    exam["writing_task1_prompt_id"] = "wt1-1"

    # In-progress sitting exempt from writing
    s_live = _seed_sitting(
        fake_db, exam["id"], u, status="lrw_in_progress",
        assigned_skills=None, writing_not_applicable_at=_iso(NOW - timedelta(minutes=30)),
    )
    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["has_sitting_in_progress"] is True
    assert rows[exam["id"]]["skills"] == ["listening", "reading", "speaking"]

    # Released sitting exempt from writing: excluded in both assigned_exams and mock_results
    s_live["status"] = "released"
    fake_db.seed("mock_exam_reviews", {
        "id": str(uuid4()),
        "sitting_id": s_live["id"],
        "final_bands": {"listening": 7.0, "reading": 7.5},
        "released_at": _iso(NOW),
    })
    assigned = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert assigned[exam["id"]]["skills"] == ["listening", "reading", "speaking"]

    results = stt.mock_results(_CountingDB(fake_db, project=True), u, None)
    assert len(results) == 1
    assert results[0]["state"] == "released"
    assert results[0]["pending_skills"] == ["speaking"]


def test_mock_results_writing_exempt_selects_flag_column(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, False)
    u = str(uuid4())
    exam = _seed_exam(fake_db, speaking=True)
    exam["writing_task1_prompt_id"] = "wt1-1"
    s = _seed_sitting(
        fake_db, exam["id"], u, status="released",
        assigned_skills=None, writing_not_applicable_at=_iso(NOW - timedelta(minutes=30)),
    )
    fake_db.seed("mock_exam_reviews", {
        "id": str(uuid4()),
        "sitting_id": s["id"],
        "final_bands": {"listening": 7.0, "reading": 7.5},
        "released_at": _iso(NOW),
    })

    results = stt.mock_results(_CountingDB(fake_db, project=True), u, None)
    assert len(results) == 1
    assert results[0]["state"] == "released"
    assert results[0]["pending_skills"] == ["speaking"]


@pytest.mark.parametrize("empty_skills", [[], None])
def test_retake_assignment_with_empty_skills_returns_none(fake_db, svc, monkeypatch, empty_skills):
    _learner_flag(monkeypatch, False)
    u = str(uuid4())
    exam = _seed_retake(fake_db, u, empty_skills)
    exam["speaking_topic_set"] = {"part1": ["x"]}

    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["state"] == "open"
    assert rows[exam["id"]]["skills"] is None


@pytest.mark.parametrize("empty_skills", [[], None])
def test_audience_row_with_empty_skills_returns_none(fake_db, svc, monkeypatch, empty_skills):
    _learner_flag(monkeypatch, True)
    u = str(uuid4())
    exam = _seed_exam(fake_db, speaking=True)
    exam["writing_task1_prompt_id"] = "wt1-1"
    _seed_audience(fake_db, exam, u, skills=empty_skills)

    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["state"] == "open"
    assert rows[exam["id"]]["skills"] is None


def test_in_progress_sitting_without_assigned_skills_falls_back_to_exam(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, False)
    u = str(uuid4())
    cohort_id = str(uuid4())
    monkeypatch.setattr(svc, "_active_cohort_ids_for_user", lambda uid: {cohort_id} if str(uid) == u else set())
    exam = _seed_exam(fake_db, cohort_id=cohort_id, speaking=True)
    exam["writing_task1_prompt_id"] = "wt1-1"
    _seed_sitting(fake_db, exam["id"], u, status="lrw_in_progress", assigned_skills=None)

    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["skills"] == ALL_FOUR


def test_sequential_exam_with_stray_assignment_keeps_exam_skills(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, False)
    u = str(uuid4())
    cohort_id = str(uuid4())
    monkeypatch.setattr(svc, "_active_cohort_ids_for_user", lambda uid: {cohort_id} if str(uid) == u else set())
    exam = _seed_exam(fake_db, cohort_id=cohort_id, speaking=True)
    exam["writing_task1_prompt_id"] = "wt1-1"
    _seed_assignment(fake_db, exam["id"], u, ["writing"])

    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["skills"] == ALL_FOUR


def test_regular_cohort_exam_stays_unchanged(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, False)
    u = str(uuid4())
    cohort_id = str(uuid4())
    monkeypatch.setattr(svc, "_active_cohort_ids_for_user", lambda uid: {cohort_id} if str(uid) == u else set())
    exam = _seed_exam(fake_db, cohort_id=cohort_id, speaking=True)
    exam["writing_task1_prompt_id"] = "wt1-1"

    rows = _by_exam(stt.build_assigned_exams(fake_db, u))
    assert rows[exam["id"]]["state"] == "open"
    assert rows[exam["id"]]["skills"] == ALL_FOUR


def test_assignment_read_error_degrades_assigned_exams(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, False)
    u = str(uuid4())
    monkeypatch.setattr(stt, "_credits_for", lambda _u: None)
    real_table = fake_db.table

    def broken_table(name):
        if name == "mock_exam_assignments":
            raise RuntimeError("assignments table down")
        return real_table(name)

    monkeypatch.setattr(fake_db, "table", broken_table)
    body = asyncio.run(stt.get_tests_concurrent(lambda: fake_db, u))
    assert "assigned_exams" in body["degraded"]
    assert body["assigned_exams"] == []


def test_audience_read_error_degrades_assigned_exams(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, True)
    u = str(uuid4())
    _seed_exam(fake_db)
    monkeypatch.setattr(stt, "_credits_for", lambda _u: None)
    real_table = fake_db.table

    def broken_table(name):
        if name == "mock_exam_audiences":
            raise RuntimeError("audiences table down")
        return real_table(name)

    monkeypatch.setattr(fake_db, "table", broken_table)
    body = asyncio.run(stt.get_tests_concurrent(lambda: fake_db, u))
    assert "assigned_exams" in body["degraded"]
    assert body["assigned_exams"] == []


@pytest.mark.parametrize("flag_enabled", [False, True])
def test_build_assigned_exams_does_not_increase_db_reads(fake_db, svc, monkeypatch, flag_enabled):
    """Pre-574 issued duplicate reads on mock_exam_assignments (and
    mock_exam_audiences when flag on). Post-574 must reuse list_open_exams reads."""
    _learner_flag(monkeypatch, flag_enabled)
    u = str(uuid4())
    exam = _add_writing_only_retake_base(fake_db, u)
    if flag_enabled:
        _seed_audience(fake_db, exam, u, skills=["writing"])

    counter = _CountingDB(fake_db, project=True)
    monkeypatch.setattr(svc, "supabase_admin", counter)

    rows = _by_exam(stt.build_assigned_exams(counter, u))
    assert rows[exam["id"]]["skills"] == ["writing"]
    # Exactly one read of mock_exam_assignments (never duplicated by student_tests).
    assert counter.counts.get("mock_exam_assignments", 0) == 1
    if flag_enabled:
        # _exams_with_audience + _audience_rows_for_user = 2 reads max (no 3rd read).
        assert counter.counts.get("mock_exam_audiences", 0) <= 2
    else:
        assert counter.counts.get("mock_exam_audiences", 0) == 0


def test_list_my_sittings_public_keys_unchanged(fake_db, svc):
    u = str(uuid4())
    exam = _seed_exam(fake_db)
    _seed_sitting(
        fake_db, exam["id"], u, status="released",
        assigned_skills=["writing"],
        writing_not_applicable_at=_iso(NOW - timedelta(minutes=10)),
    )
    public = svc.list_my_sittings(u)
    context = svc.list_my_sittings_context(u)
    assert len(public) == 1 and len(context) == 1
    assert set(public[0].keys()) == {
        "sitting_id",
        "mock_exam_id",
        "code",
        "title",
        "status",
        "released",
        "overall",
        "released_at",
        "overall_min_skills",
        "banded_skill_count",
    }
    assert context[0]["assigned_skills"] == ["writing"]
    assert context[0]["writing_not_applicable_at"] is not None
