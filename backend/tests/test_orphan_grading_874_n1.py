"""Mục 874 (D-1111 · WORK-LEFT-HALF-DONE-2 · Nhánh 1) tests.

Covers claim_pending_for_grading rollback, instructor.regrade_essay CAS + rollback,
claim_mock_writing_grading failed[] reporting, and _reap_orphan_grading_essays_sync
(including Phản biện Conditions 1 & 2). Zero network, zero AI.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID

import pytest
from fastapi import BackgroundTasks, HTTPException

from services import essay_service, mock_exam_service
from routers import instructor as instructor_router


NOW = datetime(2026, 12, 24, 12, 0, 0, tzinfo=timezone.utc)
OLD_TS = (NOW - timedelta(minutes=20)).isoformat()
FRESH_TS = (NOW - timedelta(minutes=2)).isoformat()


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str) -> None:
        self.db = db
        self.table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._limit = None

    def select(self, *a, **kw):
        self._op = "select"
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def lt(self, col, val):
        self._filters.append(("lt", col, val))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col)
            if op == "eq" and rv != val:
                return False
            if op == "is" and val == "null" and rv is not None:
                return False
            if op == "in" and rv not in val:
                return False
            if op == "lt" and (rv is None or str(rv) >= str(val)):
                return False
        return True

    def execute(self):
        if self.table in self.db.fail_reads and self._op == "select":
            raise RuntimeError(f"read failed on {self.table}")
        if self.db.on_query:
            self.db.on_query(self.table, self._op, self._filters, self._payload)
        rows = self.db.tables.setdefault(self.table, [])
        if self._op == "select":
            matched = [dict(r) for r in rows if self._matches(r)]
            if self._limit is not None:
                matched = matched[: self._limit]
            return SimpleNamespace(data=matched)
        if self._op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self._payload)
                    updated.append(dict(r))
            return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_reads: set[str] | None = None, on_query=None) -> None:
        self.tables = tables
        self.fail_reads = fail_reads or set()
        self.on_query = on_query

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)


def test_claim_pending_rollback_restores_status_and_metadata_when_no_job():
    db = _FakeDB({
        "writing_essays": [{
            "id": "e1",
            "status": "pending",
            "grading_skipped_at": None,
            "grading_tier": "standard",
            "analysis_level": 2,
            "selected_model": "gemini-3.5-flash",
        }],
        "writing_jobs": [],
    })
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service, "note_writing_mutation", lambda *_: None), \
         patch.object(essay_service, "schedule_grading_job", side_effect=RuntimeError("db timeout")):
        with pytest.raises(RuntimeError, match="db timeout"):
            essay_service.claim_pending_for_grading(
                "e1", grading_tier="deep", analysis_level=5, selected_model="gemini-2.5-pro",
            )
    row = db.tables["writing_essays"][0]
    assert row["status"] == "pending"
    assert row["grading_tier"] == "standard"
    assert row["analysis_level"] == 2
    assert row["selected_model"] == "gemini-3.5-flash"


def test_claim_pending_keeps_grading_when_job_exists_or_lookup_fails():
    # Case A: job actually committed despite timeout
    db_job = _FakeDB({
        "writing_essays": [{"id": "e1", "status": "pending", "grading_skipped_at": None, "grading_tier": "standard", "analysis_level": 2, "selected_model": "m1"}],
        "writing_jobs": [{"id": "j1", "essay_id": "e1", "status": "queued"}],
    })
    with patch.object(essay_service, "supabase_admin", db_job), \
         patch.object(essay_service, "note_writing_mutation", lambda *_: None), \
         patch.object(essay_service, "schedule_grading_job", side_effect=RuntimeError("timeout after commit")):
        with pytest.raises(RuntimeError):
            essay_service.claim_pending_for_grading("e1", grading_tier="deep", analysis_level=4, selected_model="m2")
    assert db_job.tables["writing_essays"][0]["status"] == "grading"

    # Case B: writing_jobs lookup fails -> conservative keep 'grading'
    db_fail = _FakeDB({
        "writing_essays": [{"id": "e1", "status": "pending", "grading_skipped_at": None, "grading_tier": "standard", "analysis_level": 2, "selected_model": "m1"}],
        "writing_jobs": [],
    }, fail_reads={"writing_jobs"})
    with patch.object(essay_service, "supabase_admin", db_fail), \
         patch.object(essay_service, "note_writing_mutation", lambda *_: None), \
         patch.object(essay_service, "schedule_grading_job", side_effect=RuntimeError("insert error")):
        with pytest.raises(RuntimeError):
            essay_service.claim_pending_for_grading("e1", grading_tier="deep", analysis_level=4, selected_model="m2")
    assert db_fail.tables["writing_essays"][0]["status"] == "grading"


def test_instructor_regrade_cas_409_and_rollback():
    eid = UUID("00000000-0000-4000-8000-000000000874")
    # Rollback when schedule_grading_job fails and no job exists
    db = _FakeDB({
        "writing_essays": [{
            "id": str(eid), "status": "reviewed", "deleted_at": None, "is_flagged": False,
            "task_type": "task2", "analysis_level": 3, "form_of_address": "bạn",
            "selected_model": "gemini-2.5-pro", "grading_tier": "standard",
            "regrade_count": 1, "last_regraded_at": "2026-12-20T00:00:00+00:00",
            "last_regraded_by": "gv-old", "is_manually_edited": True,
        }],
        "writing_jobs": [],
    })
    with patch.object(instructor_router, "supabase_admin", db), \
         patch.object(instructor_router, "_me", AsyncMock(return_value="gv-1")), \
         patch.object(instructor_router, "assert_essay_owned", lambda *_: None), \
         patch.object(instructor_router, "note_writing_mutation", lambda *_: None), \
         patch.object(instructor_router, "observe_writing_batch", AsyncMock()), \
         patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service, "live_version_count", lambda *_: 1), \
         patch.object(essay_service, "schedule_grading_job", side_effect=RuntimeError("job insert failed")):
        with pytest.raises(RuntimeError, match="job insert failed"):
            asyncio.run(instructor_router.regrade_essay(
                request=SimpleNamespace(), essay_id=eid, background_tasks=BackgroundTasks(),
                body=instructor_router.RegradeBody(analysis_level=4), authorization="Bearer x",
            ))
    row = db.tables["writing_essays"][0]
    assert row["status"] == "reviewed"
    assert row["analysis_level"] == 3
    assert row["regrade_count"] == 1
    assert row["last_regraded_at"] == "2026-12-20T00:00:00+00:00"
    assert row["last_regraded_by"] == "gv-old"
    assert row["is_manually_edited"] is True

    # CAS race: status flips to 'grading' between read and update -> 409
    def _flip_midflight(table, op, filters, payload):
        if table == "writing_essays" and op == "update":
            db.tables["writing_essays"][0]["status"] = "grading"

    db_race = _FakeDB({
        "writing_essays": [{
            "id": str(eid), "status": "graded", "deleted_at": None, "is_flagged": False,
            "task_type": "task2", "analysis_level": 3, "regrade_count": 0,
            "last_regraded_at": None, "last_regraded_by": None, "is_manually_edited": False,
        }],
        "writing_jobs": [],
    }, on_query=_flip_midflight)
    # Use separate db reference inside callback
    def _flip_race(table, op, filters, payload):
        if table == "writing_essays" and op == "update":
            db_race.tables["writing_essays"][0]["status"] = "grading"
    db_race.on_query = _flip_race

    with patch.object(instructor_router, "supabase_admin", db_race), \
         patch.object(instructor_router, "_me", AsyncMock(return_value="gv-2")), \
         patch.object(instructor_router, "assert_essay_owned", lambda *_: None), \
         patch.object(essay_service, "live_version_count", lambda *_: 1):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(instructor_router.regrade_essay(
                request=SimpleNamespace(), essay_id=eid, background_tasks=BackgroundTasks(),
                body=instructor_router.RegradeBody(), authorization="Bearer x",
            ))
    assert exc.value.status_code == 409


def test_claim_mock_writing_grading_reports_failed_list():
    db = _FakeDB({
        "writing_essays": [
            {"id": "e-ok", "task_type": "task2", "essay_text": "word " * 260, "word_count": 260, "status": "pending"},
            {"id": "e-fail", "task_type": "task2", "essay_text": "word " * 260, "word_count": 260, "status": "pending"},
        ],
    })
    def _claim(eid, **kw):
        if eid == "e-fail":
            raise RuntimeError("boom")
        return {"job_id": f"job-{eid}"}

    with patch.object(mock_exam_service, "supabase_admin", db), \
         patch.object(essay_service, "claim_pending_for_grading", _claim):
        res = mock_exam_service.claim_mock_writing_grading(["e-ok", "e-fail"])
    assert res["queued"] == [("e-ok", "job-e-ok")]
    assert res["failed"] == ["e-fail"]

    db.fail_reads = {"writing_essays"}
    with patch.object(mock_exam_service, "supabase_admin", db):
        res = mock_exam_service.claim_mock_writing_grading(["e-ok", None, "e-fail"])
    assert res["queued"] == [] and res["failed"] == ["e-ok", "e-fail"]


def test_orphan_grading_reaper_conditions_1_and_2():
    delivered_earlier = (NOW - timedelta(hours=3)).isoformat()
    fb_before_deliver = (NOW - timedelta(hours=4)).isoformat()
    fb_after_deliver = (NOW - timedelta(hours=2)).isoformat()
    db = _FakeDB({
        "writing_essays": [
            {"id": "no-fb-std", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": None, "grading_tier": "standard", "is_self_practice": False},
            {"id": "no-fb-sp", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": None, "grading_tier": "standard", "is_self_practice": True},
            {"id": "no-fb-inst", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": None, "grading_tier": "standard", "review_mode": "ai_instant", "is_self_practice": False},
            {"id": "fb-delivered-ok", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": delivered_earlier, "grading_tier": "standard", "is_self_practice": False},
            {"id": "fb-regraded-stale-deliv", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": delivered_earlier, "grading_tier": "standard", "is_self_practice": False},
            {"id": "has-active-job", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": None, "grading_tier": "standard", "is_self_practice": False},
            {"id": "fresh-row", "status": "grading", "deleted_at": None, "updated_at": FRESH_TS, "delivered_at": None, "grading_tier": "standard", "is_self_practice": False},
        ],
        "writing_jobs": [
            {"id": "j-active", "essay_id": "has-active-job", "status": "queued"},
        ],
        "writing_feedback_current": [
            {"essay_id": "fb-delivered-ok", "created_at": fb_before_deliver},
            {"essay_id": "fb-regraded-stale-deliv", "created_at": fb_after_deliver},
        ],
    })
    released = []
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service, "note_writing_mutation", lambda *_: None), \
         patch.object(essay_service, "_release_failed_essay_resources", lambda eid: released.append(eid)):
        res = essay_service._reap_orphan_grading_essays_sync(NOW)

    by_id = {r["id"]: r["status"] for r in db.tables["writing_essays"]}
    assert by_id["no-fb-std"] == "pending"
    assert by_id["no-fb-sp"] == "failed"
    assert by_id["no-fb-inst"] == "failed"
    assert by_id["fb-delivered-ok"] == "delivered"
    assert by_id["fb-regraded-stale-deliv"] == "graded"  # Condition 1: never expose unreviewed regrade
    assert by_id["has-active-job"] == "grading"
    assert by_id["fresh-row"] == "grading"
    assert sorted(released) == ["no-fb-inst", "no-fb-sp"]
    errors = {r["id"]: r.get("error_message") for r in db.tables["writing_essays"]}
    assert errors["no-fb-inst"] and errors["no-fb-sp"] and not errors["no-fb-std"]
    assert res["restored"] == 3 and res["failed"] == 2


def test_orphan_grading_reaper_updated_at_cas_and_read_failed():
    # Condition 2: updated_at changed mid-flight -> do NOT pull back to 'pending'
    db_cas = _FakeDB({
        "writing_essays": [
            {"id": "e-cas", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": None, "grading_tier": "standard", "is_self_practice": False},
        ],
        "writing_jobs": [],
        "writing_feedback_current": [],
    })
    def _bump_ts(table, op, filters, payload):
        if table == "writing_essays" and op == "update":
            db_cas.tables["writing_essays"][0]["updated_at"] = FRESH_TS
    db_cas.on_query = _bump_ts

    with patch.object(essay_service, "supabase_admin", db_cas), \
         patch.object(essay_service, "note_writing_mutation", lambda *_: None):
        res = essay_service._reap_orphan_grading_essays_sync(NOW)
    assert db_cas.tables["writing_essays"][0]["status"] == "grading"
    assert res["restored"] == 0 and res["skipped"] == 1

    # Read error on writing_feedback_current -> touch NOTHING, report read_failed=True
    db_err = _FakeDB({
        "writing_essays": [
            {"id": "e-err", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": None, "grading_tier": "standard", "is_self_practice": False},
        ],
        "writing_jobs": [],
    }, fail_reads={"writing_feedback_current"})
    with patch.object(essay_service, "supabase_admin", db_err):
        res_err = essay_service._reap_orphan_grading_essays_sync(NOW)
    assert res_err.get("read_failed") is True
    assert db_err.tables["writing_essays"][0]["status"] == "grading"


def test_orphan_grading_reaper_works_before_optional_columns_exist():
    """Migrations 384 and 515 are applied per environment: a missing column must
    not switch the sweep off."""
    essay = {"id": "e-old", "status": "grading", "deleted_at": None, "updated_at": OLD_TS, "delivered_at": None}
    db = _FakeDB({"writing_essays": [essay], "writing_jobs": [], "writing_feedback_current": []})
    real_table = db.table

    def _table(name):
        query = real_table(name)
        real_select = query.select

        def _select(cols, *a, **kw):
            for col in ("is_self_practice", "review_mode"):
                if name == "writing_essays" and col in cols:
                    raise RuntimeError(f"42703: column writing_essays.{col} does not exist")
            return real_select(cols, *a, **kw)

        query.select = _select
        return query

    db.table = _table
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service, "note_writing_mutation", lambda *_: None):
        res = essay_service._reap_orphan_grading_essays_sync(NOW)
    assert not res.get("read_failed") and res["restored"] == 1
    assert db.tables["writing_essays"][0]["status"] == "pending"


def test_orphan_grading_reaper_checks_every_essay_in_a_long_list():
    n = essay_service._ORPHAN_GRADING_ID_CHUNK + 5
    db = _FakeDB({
        "writing_essays": [
            {"id": f"e{i}", "status": "grading", "deleted_at": None, "updated_at": OLD_TS,
             "delivered_at": None, "is_self_practice": False} for i in range(n)
        ],
        "writing_jobs": [{"id": "j", "essay_id": f"e{n - 1}", "status": "running"}],
        "writing_feedback_current": [{"essay_id": f"e{n - 2}", "created_at": OLD_TS}],
    })
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service, "note_writing_mutation", lambda *_: None):
        essay_service._reap_orphan_grading_essays_sync(NOW)
    status = {r["id"]: r["status"] for r in db.tables["writing_essays"]}
    assert status[f"e{n - 1}"] == "grading"
    assert status[f"e{n - 2}"] == "graded"
    assert status["e0"] == "pending"


def test_orphan_failed_credit_release_is_retried_and_released_once():
    """No job row marks an orphan essay for a retry. When the credit cannot be
    returned the essay goes back to 'grading' so the next sweep returns it."""
    essay = {"id": "e-inst", "status": "grading", "deleted_at": None, "updated_at": OLD_TS,
             "delivered_at": None, "review_mode": "ai_instant", "is_self_practice": False}
    db = _FakeDB({"writing_essays": [essay], "writing_jobs": [], "writing_feedback_current": []})
    released: list[str] = []
    calls: list[str] = []

    def rpc(name, params):
        def execute():
            assert name == "fn_credit_release_for_resource"
            calls.append(name)
            if len(calls) == 1:
                raise RuntimeError("connection reset")
            released.append(params["p_resource_id"])
            return SimpleNamespace(data={"status": "released"})
        return SimpleNamespace(execute=execute)

    db.rpc = rpc
    with patch.object(essay_service, "supabase_admin", db), \
         patch.object(essay_service.credits, "supabase_admin", db), \
         patch.object(essay_service.credits, "_metering_on", lambda: True), \
         patch.object(essay_service.writing_assignment_status_sync, "supabase_admin", db), \
         patch.object(essay_service, "note_writing_mutation", lambda *_: None):
        first = essay_service._reap_orphan_grading_essays_sync(NOW)
        assert (essay["status"], essay["error_message"], released) == ("grading", None, [])
        assert first["failed"] == 0 and first["skipped"] == 1
        second = essay_service._reap_orphan_grading_essays_sync(NOW)
        third = essay_service._reap_orphan_grading_essays_sync(NOW)
    assert essay["status"] == "failed" and essay["error_message"]
    assert second["failed"] == 1 and third["checked"] == 0
    assert released == ["e-inst"]
