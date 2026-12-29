"""Tests for mục 647 (D-778) — instructor regrade parity & review reopen."""

from __future__ import annotations

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch
from uuid import uuid4

import pytest
from fastapi import BackgroundTasks, HTTPException

from models.writing_feedback import GradingTier
from routers import admin_writing, instructor
from services import essay_service, instructor_workflow, writing_assignment_status_sync
from services.gemini_writing_grader import AISafetyBlockError
from test_core_writing_admin_observation import world  # noqa: F401  (shared fake-DB fixture)
from test_essay_service import _valid_feedback_obj


_EXACT_409_MSG = "Bài đang được chấm lại bởi một yêu cầu khác. Đợi lượt đó xong rồi thử lại."


def _fake_grader(*, error: Exception | None = None):
    grader = MagicMock()

    async def fake_grade(_config):
        if error is not None:
            raise error
        return MagicMock(
            feedback=_valid_feedback_obj(),
            model_used="gemini-2.5-pro",
            tokens_input=10,
            tokens_output=20,
            cost_usd=0.002,
            grading_duration_ms=15,
            prompt_version="v1.0",
            grading_tier=GradingTier.INSTRUCTOR,
            tier_metadata={},
        )

    grader.grade_essay = fake_grade
    return grader


class _MiniQuery:
    def __init__(self, db: "_MiniDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload: dict | None = None
        self._filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self._filters:
            rv = row.get(col)
            if kind == "eq":
                if rv != val:
                    return False
            elif kind == "in":
                if rv not in val:
                    return False
            elif kind == "is":
                if val == "null" and rv is not None:
                    return False
                if val != "null" and rv is not val:
                    return False
        return True

    def execute(self):
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "insert":
            row = dict(self._payload or {})
            row.setdefault("id", str(uuid4()))
            if self._table == "instructor_reviews":
                now_iso = datetime.now(timezone.utc).isoformat()
                row.setdefault("created_at", now_iso)
                row.setdefault("updated_at", now_iso)
            rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        matched = [r for r in rows if self._matches(r)]
        if self._op == "update":
            updated = []
            for r in matched:
                r.update(self._payload or {})
                updated.append(dict(r))
            return SimpleNamespace(data=updated)
        if self._limit is not None:
            matched = matched[: self._limit]
        return SimpleNamespace(data=[dict(r) for r in matched])


class _MiniDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = tables

    def table(self, name: str) -> _MiniQuery:
        return _MiniQuery(self, name)


def _bg_world(
    *,
    job_payload: dict | None,
    review_status: str | None = "delivered",
    assignment_status: str = "delivered",
    essay_status: str = "grading",
):
    essay_id = str(uuid4())
    job_id = str(uuid4())
    review_id = str(uuid4())
    instructor_id = str(uuid4())
    student_id = str(uuid4())
    now = datetime.now(timezone.utc).isoformat()
    tables: dict[str, list[dict]] = {
        "writing_essays": [
            {
                "id": essay_id,
                "student_id": student_id,
                "task_type": "task2",
                "prompt_text": "Some people think technology helps education.",
                "prompt_image_url": None,
                "prompt_image_analysis": None,
                "essay_text": "Technology clearly improves education when used wisely.",
                "analysis_level": 3,
                "form_of_address": "bạn",
                "selected_model": "gemini-2.5-pro",
                "grading_tier": "instructor",
                "instructor_ai_tier": None,
                "status": essay_status,
                "is_self_practice": False,
                "current_version": 1,
                "delivered_at": now,
            }
        ],
        "writing_jobs": [
            {
                "id": job_id,
                "essay_id": essay_id,
                "status": "queued",
                "attempt_count": 0,
                "max_attempts": 3,
                "started_at": None,
                "job_payload": job_payload,
            }
        ],
        "writing_feedback": [
            {
                "id": str(uuid4()),
                "essay_id": essay_id,
                "version": 1,
                "parent_version": None,
                "provenance": {"job_id": "old-job"},
                "overall_band_score": 6.0,
            }
        ],
        "writing_assignments": [
            {
                "id": str(uuid4()),
                "essay_id": essay_id,
                "status": assignment_status,
                "delivered_at": now,
            }
        ],
        "instructor_reviews": [],
    }
    if review_status is not None:
        tables["instructor_reviews"].append(
            {
                "id": review_id,
                "essay_id": essay_id,
                "status": review_status,
                "claimed_by": instructor_id,
                "claimed_at": now,
                "delivered_at": now if review_status == "delivered" else None,
                "edited_feedback_json": None,
                "instructor_notes": "Good essay",
                "created_at": now,
                "updated_at": now,
            }
        )
    return _MiniDB(tables), essay_id, job_id, review_id, instructor_id


# ── 1. schedule_grading_job merges job_payload keys without overwriting ──────


@pytest.mark.parametrize(
    "restore_status,reopen_review,expected_payload",
    [
        (None, False, None),
        ("delivered", False, {"restore_status": "delivered"}),
        (None, True, {"reopen_review": True}),
        ("reviewed", True, {"restore_status": "reviewed", "reopen_review": True}),
    ],
)
def test_schedule_grading_job_merges_job_payload(monkeypatch, restore_status, reopen_review, expected_payload):
    db = _MiniDB({"writing_jobs": []})
    monkeypatch.setattr(essay_service, "supabase_admin", db)
    monkeypatch.setattr(essay_service, "estimate_eta_seconds", lambda **_k: 15)
    essay_service.schedule_grading_job(
        essay_id="essay-1",
        analysis_level=3,
        restore_status=restore_status,
        reopen_review=reopen_review,
    )
    job = db.tables["writing_jobs"][0]
    if expected_payload is None:
        assert "job_payload" not in job
    else:
        assert job["job_payload"] == expected_payload


# ── 2. Instructor route CAS + 3 rollback branches + reopen_review flag ───────


def _wire_instructor(world, monkeypatch, db):
    world.essay["status"] = "graded"
    for mod in (instructor, admin_writing, essay_service):
        monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(essay_service, "live_version_count", lambda _: 1)
    monkeypatch.setattr(essay_service, "estimate_eta_seconds", lambda **_k: 12)


def _db_from_world(world, *, lose_claim=False, job_fails=False):
    def table(name):
        query = world.fake.table(name)
        execute = query.execute

        def run():
            if lose_claim and name == "writing_essays" and query.op == "update":
                world.essay["status"] = "grading"
            if job_fails and name == "writing_jobs" and query.op == "insert":
                raise RuntimeError("jobs table down")
            if name == "writing_jobs" and query.op == "insert":
                query.payload.update(id="job-1", created_at="2026-12-23T00:00:00Z")
            return execute()

        query.execute = run
        return query

    return SimpleNamespace(table=table)


@pytest.mark.asyncio
async def test_instructor_concurrent_regrade_one_202_one_409_one_job(world, monkeypatch):
    first_claim_seen = False

    def table(name):
        query = world.fake.table(name)
        execute = query.execute

        def run():
            nonlocal first_claim_seen
            if name == "writing_essays" and query.op == "update":
                if not first_claim_seen:
                    first_claim_seen = True
                else:
                    # Simulate the second concurrent request losing the CAS race
                    # after both read 'graded'.
                    world.essay["status"] = "grading"
            if name == "writing_jobs" and query.op == "insert":
                query.payload.update(id="job-1", created_at="2026-12-23T00:00:00Z")
            return execute()

        query.execute = run
        return query

    _wire_instructor(world, monkeypatch, SimpleNamespace(table=table))
    t1 = BackgroundTasks()
    res = await instructor.regrade_essay(None, world.id, t1, instructor.RegradeBody(), "auth")
    assert res["status"] == "grading"
    assert len(t1.tasks) == 1

    # Second concurrent request that had already read 'graded' loses CAS → 409.
    t2 = BackgroundTasks()
    # Re-create the race explicitly using lose_claim db against a fresh 'graded' row.
    _wire_instructor(world, monkeypatch, _db_from_world(world, lose_claim=True))
    world.essay["status"] = "graded"
    with pytest.raises(HTTPException) as exc:
        await instructor.regrade_essay(None, world.id, t2, instructor.RegradeBody(), "auth")
    assert exc.value.status_code == 409
    assert exc.value.detail == _EXACT_409_MSG
    assert not t2.tasks
    jobs = world.fake.store["writing_jobs"]
    assert len(jobs) == 1
    assert jobs[0]["job_payload"] == {"restore_status": "graded", "reopen_review": True}


@pytest.mark.asyncio
async def test_instructor_job_error_no_job_restores_all_claim_fields(world, monkeypatch):
    world.essay.update(
        status="delivered",
        analysis_level=3,
        selected_model="gemini-3.5-flash",
        is_manually_edited=True,
        regrade_count=2,
        last_regraded_at="2026-12-01T00:00:00+00:00",
        last_regraded_by="old-instructor",
    )
    _wire_instructor(world, monkeypatch, _db_from_world(world, job_fails=True))
    world.essay["status"] = "delivered"

    tasks = BackgroundTasks()
    with pytest.raises(HTTPException) as exc:
        await instructor.regrade_essay(
            None, world.id, tasks, instructor.RegradeBody(analysis_level=5), "auth"
        )
    assert exc.value.status_code == 500
    assert not tasks.tasks
    e = world.essay
    assert e["status"] == "delivered"
    assert (e["analysis_level"], e["selected_model"], e["is_manually_edited"]) == (
        3,
        "gemini-3.5-flash",
        True,
    )
    assert (e["regrade_count"], e["last_regraded_at"], e["last_regraded_by"]) == (
        2,
        "2026-12-01T00:00:00+00:00",
        "old-instructor",
    )


@pytest.mark.asyncio
async def test_instructor_job_error_after_job_insert_keeps_grading(world, monkeypatch):
    _wire_instructor(world, monkeypatch, _db_from_world(world))

    def eta_boom(**_k):
        raise RuntimeError("eta failed")

    monkeypatch.setattr(essay_service, "estimate_eta_seconds", eta_boom)
    tasks = BackgroundTasks()
    with pytest.raises(RuntimeError):
        await instructor.regrade_essay(None, world.id, tasks, instructor.RegradeBody(), "auth")
    assert len(world.fake.store["writing_jobs"]) == 1
    assert world.essay["status"] == "grading"
    assert not tasks.tasks


@pytest.mark.asyncio
async def test_instructor_job_error_lookup_failure_keeps_grading(world, monkeypatch):
    _wire_instructor(world, monkeypatch, _db_from_world(world, job_fails=True))

    def lookup_boom(_essay_id):
        raise RuntimeError("jobs read down")

    monkeypatch.setattr(essay_service, "active_writing_job_exists", lookup_boom)
    with pytest.raises(HTTPException) as exc:
        await instructor.regrade_essay(None, world.id, BackgroundTasks(), instructor.RegradeBody(), "auth")
    assert exc.value.status_code == 500
    assert world.essay["status"] == "grading"


@pytest.mark.asyncio
async def test_admin_regrade_does_not_set_reopen_review(world, monkeypatch):
    _wire_instructor(world, monkeypatch, _db_from_world(world))
    tasks = BackgroundTasks()
    out = await admin_writing.trigger_regrade(world.id, tasks, admin_writing.RegradeRequest(), "auth")
    assert out["job_id"] == "job-1"
    job = world.fake.store["writing_jobs"][0]
    assert job["job_payload"] == {"restore_status": "graded"}
    assert "reopen_review" not in job["job_payload"]


# ── 3. _bg_grade_essay reopen_review behavior ────────────────────────────────


async def _run_bg(
    db: _MiniDB,
    essay_id: str,
    job_id: str,
    *,
    restore_status_on_fail: str | None = "delivered",
    error: Exception | None = None,
    settle_hook=None,
    reopen_hook=None,
):
    call_order: list[str] = []
    real_reopen = instructor_workflow.reopen_review_after_regrade

    def tracked_settle(*args, **kwargs):
        call_order.append("settle_credit")
        if settle_hook is not None:
            return settle_hook(*args, **kwargs)
        return True

    def tracked_reopen(eid):
        call_order.append("reopen_review")
        if reopen_hook is not None:
            return reopen_hook(eid)
        return real_reopen(eid)

    with (
        patch.object(essay_service, "supabase_admin", db),
        patch.object(instructor_workflow, "supabase_admin", db),
        patch.object(writing_assignment_status_sync, "supabase_admin", db),
        patch.object(essay_service, "get_grader", return_value=_fake_grader(error=error)),
        patch.object(essay_service, "get_recurring_patterns", return_value=None),
        patch.object(essay_service, "get_band_trajectory", return_value=None),
        patch.object(essay_service, "get_sentence_structure_history", return_value=None),
        patch.object(essay_service, "observe_writing_background", new=AsyncMock()),
        patch.object(essay_service, "_settle_writing_credit_after_grade", side_effect=tracked_settle),
        patch.object(essay_service, "_owns_job", return_value=True),
        patch.object(instructor_workflow, "reopen_review_after_regrade", side_effect=tracked_reopen),
        patch.object(writing_assignment_status_sync, "revert_assignment_delivery") as revert_mock,
    ):
        await essay_service._bg_grade_essay(
            essay_id, job_id, restore_status_on_fail=restore_status_on_fail
        )
    return call_order, revert_mock


@pytest.mark.asyncio
async def test_bg_regrade_from_delivered_reopens_review_preserves_assignment_and_owner():
    db, essay_id, job_id, review_id, instructor_id = _bg_world(
        job_payload={"restore_status": "delivered", "reopen_review": True},
        review_status="delivered",
        assignment_status="delivered",
    )
    order, revert_mock = await _run_bg(db, essay_id, job_id, restore_status_on_fail="delivered")

    assert order == ["settle_credit", "reopen_review"]
    review = db.tables["instructor_reviews"][0]
    assert review["id"] == review_id
    assert review["status"] == "claimed"
    assert review["delivered_at"] is None
    assert review["claimed_by"] == instructor_id
    # Assignment stays 'delivered'; sync_revoke_review / revert_assignment_delivery never called.
    assert db.tables["writing_assignments"][0]["status"] == "delivered"
    revert_mock.assert_not_called()
    assert db.tables["writing_essays"][0]["status"] == "graded"


@pytest.mark.asyncio
async def test_bg_regrade_started_from_reviewed_delivered_mid_flight_still_reopens():
    db, essay_id, job_id, _review_id, instructor_id = _bg_world(
        job_payload={"restore_status": "reviewed", "reopen_review": True},
        # Teacher delivered while AI was regrading from 'reviewed'
        review_status="delivered",
    )
    order, revert_mock = await _run_bg(db, essay_id, job_id, restore_status_on_fail="reviewed")

    assert order == ["settle_credit", "reopen_review"]
    review = db.tables["instructor_reviews"][0]
    assert review["status"] == "claimed"
    assert review["delivered_at"] is None
    assert review["claimed_by"] == instructor_id
    assert db.tables["writing_assignments"][0]["status"] == "delivered"
    revert_mock.assert_not_called()


@pytest.mark.asyncio
async def test_bg_regrade_reaper_retry_reads_reopen_review_from_job_payload():
    db, essay_id, job_id, _review_id, instructor_id = _bg_world(
        job_payload={"restore_status": "delivered", "reopen_review": True},
        review_status="delivered",
    )
    # Reaper invokes _bg_grade_essay with restore_status_on_fail=None.
    order, _ = await _run_bg(db, essay_id, job_id, restore_status_on_fail=None)

    assert order == ["settle_credit", "reopen_review"]
    review = db.tables["instructor_reviews"][0]
    assert review["status"] == "claimed"
    assert review["delivered_at"] is None
    assert review["claimed_by"] == instructor_id


@pytest.mark.asyncio
async def test_bg_regrade_admin_without_reopen_flag_leaves_review_delivered():
    db, essay_id, job_id, _review_id, _instructor_id = _bg_world(
        job_payload={"restore_status": "delivered"},
        review_status="delivered",
    )
    order, _ = await _run_bg(db, essay_id, job_id, restore_status_on_fail="delivered")

    assert order == ["settle_credit"]
    assert db.tables["instructor_reviews"][0]["status"] == "delivered"
    assert db.tables["instructor_reviews"][0]["delivered_at"] is not None


@pytest.mark.asyncio
async def test_bg_regrade_auto_delivered_essay_does_not_reopen_review():
    db, essay_id, job_id, _review_id, _instructor_id = _bg_world(
        job_payload={"restore_status": "delivered", "reopen_review": True},
        review_status="delivered",
    )

    def auto_deliver(*_a, **_k):
        db.tables["writing_essays"][0]["status"] = "delivered"

    order, _ = await _run_bg(
        db, essay_id, job_id, restore_status_on_fail="delivered", settle_hook=auto_deliver
    )

    assert order == ["settle_credit"]
    assert db.tables["instructor_reviews"][0]["status"] == "delivered"


@pytest.mark.asyncio
async def test_bg_regrade_failure_does_not_reopen_review():
    db, essay_id, job_id, _review_id, _instructor_id = _bg_world(
        job_payload={"restore_status": "delivered", "reopen_review": True},
        review_status="delivered",
    )
    order, _ = await _run_bg(
        db,
        essay_id,
        job_id,
        restore_status_on_fail="delivered",
        error=AISafetyBlockError("blocked"),
    )

    assert order == []
    assert db.tables["instructor_reviews"][0]["status"] == "delivered"
    assert db.tables["writing_essays"][0]["status"] == "delivered"


@pytest.mark.asyncio
async def test_bg_regrade_without_review_row_does_not_raise():
    db, essay_id, job_id, _review_id, _instructor_id = _bg_world(
        job_payload={"restore_status": "delivered", "reopen_review": True},
        review_status=None,
    )
    order, _ = await _run_bg(db, essay_id, job_id, restore_status_on_fail="delivered")

    assert order == ["settle_credit", "reopen_review"]
    assert db.tables["writing_essays"][0]["status"] == "graded"


@pytest.mark.asyncio
async def test_bg_regrade_reopen_error_does_not_fail_the_job_and_leaves_it_for_the_sweep():
    db, essay_id, job_id, _review_id, _instructor_id = _bg_world(
        job_payload={"restore_status": "delivered", "reopen_review": True},
        review_status="delivered",
    )

    def boom(_eid):
        raise RuntimeError("review table hiccup")

    await _run_bg(db, essay_id, job_id, restore_status_on_fail="delivered", reopen_hook=boom)

    assert db.tables["writing_jobs"][0]["status"] == "running"
    assert db.tables["writing_essays"][0]["status"] == "graded"
    assert db.tables["instructor_reviews"][0]["status"] == "delivered"


def test_reopen_review_after_regrade_is_noop_when_not_delivered():
    db, essay_id, _job_id, _review_id, instructor_id = _bg_world(
        job_payload=None,
        review_status="claimed",
    )
    with patch.object(instructor_workflow, "supabase_admin", db):
        from uuid import UUID

        out = instructor_workflow.reopen_review_after_regrade(UUID(essay_id))
    assert out is None
    assert db.tables["instructor_reviews"][0]["claimed_by"] == instructor_id
