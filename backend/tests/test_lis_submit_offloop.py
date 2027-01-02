"""Concurrency, LoopGate, and C1-C5 safety tests for LIS-SUBMIT-OFFLOOP-1 (#461 / D-523)."""

from __future__ import annotations

import asyncio
import json
import threading
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers.listening import attempts as mod
from tests.loop_gate import LoopGate, until

USER_ID = "user-461"
TEST_ID = str(uuid.UUID("46100000-0000-4000-8000-000000000001"))
ATTEMPT_ID = str(uuid.UUID("46100000-0000-4000-8000-000000000010"))
SECTION_ID = str(uuid.UUID("46100000-0000-4000-8000-000000000020"))
FUTURE_ISO = (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat()


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, table):
        self.db, self.table = db, table
        self.op = "select"
        self.payload = None
        self.filters = []

    def select(self, *_args, **_kwargs):
        self.op = "select"
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = dict(payload)
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = dict(payload)
        return self

    def eq(self, col, val):
        self.filters.append(("eq", col, val))
        return self

    def gt(self, col, val):
        self.filters.append(("gt", col, val))
        return self

    def is_(self, col, val):
        self.filters.append(("is", col, val))
        return self

    def in_(self, col, vals):
        self.filters.append(("in", col, set(vals)))
        return self

    def order(self, *_args, **_kwargs):
        return self

    def limit(self, _n):
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self.filters:
            rv = row.get(col)
            if kind == "eq":
                if col == "answers":
                    if json.dumps(rv or []) != val:
                        return False
                elif rv != val:
                    return False
            elif kind == "gt":
                if rv is None or rv <= val:
                    return False
            elif kind == "is":
                if val == "null" and rv is not None:
                    return False
            elif kind == "in":
                if rv not in val:
                    return False
        return True

    def execute(self):
        lock = self.db.lock
        if self.op == "select":
            with lock:
                rows = [dict(r) for r in self.db.tables.get(self.table, []) if self._matches(r)]
            return _Result(rows)
        if self.op == "insert":
            if self.db.on_insert is not None:
                self.db.on_insert(self.table, self.payload)
            with lock:
                self.db.tables.setdefault(self.table, []).append(dict(self.payload))
            return _Result([dict(self.payload)])
        # update
        if self.db.on_update is not None:
            self.db.on_update(self.table, self.payload)
        with lock:
            updated = []
            for row in self.db.tables.get(self.table, []):
                if self._matches(row):
                    row.update(self.payload)
                    updated.append(dict(row))
            return _Result(updated)


class _FakeDb:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.lock = threading.Lock()
        self.on_update = None
        self.on_insert = None

    def table(self, name):
        return _Query(self, name)


def _base_tables(*, scoring_policy: str = "diagnostic", attempt_status: str = "in_progress") -> dict:
    return {
        "listening_tests": [{
            "id": TEST_ID,
            "test_id": "T-461",
            "status": "published",
            "exam_only": False,
            "is_public": True,
            "public_practice_enabled": True,
            "full_audio_storage_path": "audio/t.mp3",
            "assembled_audio_storage_path": None,
            "scoring_policy": scoring_policy,
            "content_package_id": None,
            "test_type": "full",
            "programme_id": None,
            "metadata": {},
        }],
        "listening_content": [{"id": SECTION_ID, "test_id": TEST_ID}],
        "listening_exercises": [{"content_id": SECTION_ID, "payload": {"questions": []}}],
        "listening_test_attempts": [{
            "id": ATTEMPT_ID,
            "test_id": TEST_ID,
            "user_id": USER_ID,
            "status": attempt_status,
            "answers": [{"q_num": 1, "user_answer": "apple"}],
            "scoring_policy": scoring_policy,
            "resume_expires_at": FUTURE_ISO,
            "sitting_id": None,
            "class_assignment_item_id": None,
        }],
    }


def _patch_common(monkeypatch, db: _FakeDb):
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "_require_auth", AsyncMock(return_value={"id": USER_ID}))
    monkeypatch.setattr(mod.blackeye, "is_blackeye", lambda _r: False)
    monkeypatch.setattr(mod.blackeye, "attempt_is_blackeye", lambda _db, _a: False)
    monkeypatch.setattr(mod, "_assert_listening_exam_content_allowed",
                        lambda *_a, **_kw: {"attempt_purpose": "practice", "mock_sitting_id": None})
    monkeypatch.setattr(mod.cambridge_access_gate, "require_active_cohort_for_cambridge", lambda *_a, **_kw: None)
    monkeypatch.setattr(mod, "ablock_new_work_unless_resuming", AsyncMock(return_value=None))
    monkeypatch.setattr(mod, "require_class_attempt_accepts_work", lambda *_a, **_kw: None)
    monkeypatch.setattr(mod, "_source_required_for_test", lambda *_a, **_kw: False)
    monkeypatch.setattr(mod, "_mock_sealed", lambda *_a, **_kw: False)
    monkeypatch.setattr(mod, "bind_owned_attempt", lambda *_a, **_kw: None)
    monkeypatch.setattr(mod, "admit_start", lambda *_a, **_kw: None)
    monkeypatch.setattr(mod, "_open_guarded_attempts", lambda _scope: (True, False))

    from routers.listening import _common as lis_common
    from services import mock_attempt_flags, mock_correction_service, mock_paper_policy
    monkeypatch.setattr(lis_common, "supabase_admin", db)
    monkeypatch.setattr(mock_correction_service, "supabase_admin", db)
    monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", lambda *_a, **_kw: None)
    monkeypatch.setattr(mock_paper_policy, "load_marking_snapshot", lambda *_a, **_kw: None)
    monkeypatch.setattr(mock_paper_policy, "attempt_receipt", lambda *_a, **_kw: {})
    monkeypatch.setattr(mock_attempt_flags, "review_flag_state", lambda *_a, **_kw: {})
    monkeypatch.setattr(mock_correction_service, "finalize_item_observations", lambda *_a, **_kw: True)
    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", lambda *_a, **_kw: None)
    monkeypatch.setattr(mod, "_listening_answer_key_for_attempt", lambda *_a, **_kw: [{"q_num": 1, "expected": "apple", "alternatives": [], "section": 1}])


def test_start_keeps_event_loop_free(monkeypatch):
    db = _FakeDb(_base_tables())
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(mod, "note_abandoned_exam_attempts", lambda *_a, **_kw: None)
    gate = LoopGate()
    db.on_insert = lambda _t, _p: gate.park()

    async def _run():
        loop_ident = threading.get_ident()
        task = asyncio.create_task(mod.start_listening_test_attempt(uuid.UUID(TEST_ID), authorization="Bearer t"))
        assert await until(lambda: gate.inside == 1, stop=task)
        assert gate.threads[0] != loop_ident
        gate.release()
        res = await task
        assert res["status"] == "in_progress"
        assert not gate.timed_out

    asyncio.run(_run())


def test_submit_diagnostic_keeps_event_loop_free(monkeypatch):
    db = _FakeDb(_base_tables(scoring_policy="diagnostic"))
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(mod, "note_persisted_exam_result", lambda *_a, **_kw: None)
    gate = LoopGate()
    db.on_update = lambda _t, _p: gate.park()

    async def _run():
        loop_ident = threading.get_ident()
        task = asyncio.create_task(mod.submit_listening_test_attempt(uuid.UUID(ATTEMPT_ID), authorization="Bearer t"))
        assert await until(lambda: gate.inside == 1, stop=task)
        assert gate.threads[0] != loop_ident
        gate.release()
        res = await task
        assert res["attempt_id"] == ATTEMPT_ID
        assert not gate.timed_out

    asyncio.run(_run())


def test_submit_report_only_keeps_event_loop_free(monkeypatch):
    db = _FakeDb(_base_tables(scoring_policy="report_only"))
    _patch_common(monkeypatch, db)
    gate = LoopGate()
    db.on_update = lambda _t, _p: gate.park()

    async def _run():
        loop_ident = threading.get_ident()
        task = asyncio.create_task(mod.submit_listening_test_attempt(uuid.UUID(ATTEMPT_ID), authorization="Bearer t"))
        assert await until(lambda: gate.inside == 1, stop=task)
        assert gate.threads[0] != loop_ident
        gate.release()
        res = await task
        assert res["scoring_policy"] == "report_only"
        assert res["status"] == "submitted"
        assert not gate.timed_out

    asyncio.run(_run())


def test_concurrent_double_submit_one_succeeds_one_409(monkeypatch):
    db = _FakeDb(_base_tables(scoring_policy="diagnostic"))
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(mod, "note_persisted_exam_result", lambda *_a, **_kw: None)

    async def _run():
        results = await asyncio.gather(
            mod.submit_listening_test_attempt(uuid.UUID(ATTEMPT_ID), authorization="Bearer t"),
            mod.submit_listening_test_attempt(uuid.UUID(ATTEMPT_ID), authorization="Bearer t"),
            return_exceptions=True,
        )
        oks = [r for r in results if isinstance(r, dict)]
        errs = [r for r in results if isinstance(r, HTTPException)]
        assert len(oks) == 1
        assert len(errs) == 1
        assert errs[0].status_code == 409

    asyncio.run(_run())


def test_cancel_after_finalize_still_writes_item_observations_c1(monkeypatch):
    db = _FakeDb(_base_tables(scoring_policy="diagnostic"))
    _patch_common(monkeypatch, db)
    monkeypatch.setattr(mod, "note_persisted_exam_result", lambda *_a, **_kw: None)
    gate = LoopGate()
    observed = threading.Event()

    from services import mock_correction_service

    def _finalize_obs(*_a, **_kw):
        gate.park()
        observed.set()
        return True

    monkeypatch.setattr(mock_correction_service, "finalize_item_observations", _finalize_obs)

    async def _run():
        task = asyncio.create_task(mod.submit_listening_test_attempt(uuid.UUID(ATTEMPT_ID), authorization="Bearer t"))
        assert await until(lambda: gate.inside == 1, stop=task)
        # Attempt is already persisted as submitted before finalize_item_observations runs.
        assert db.tables["listening_test_attempts"][0]["status"] == "submitted"
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        gate.release()
        assert observed.wait(timeout=5.0)

    asyncio.run(_run())


def test_note_persisted_exam_result_runs_on_loop_when_post_finalize_raises_c1(monkeypatch):
    db = _FakeDb(_base_tables(scoring_policy="diagnostic"))
    _patch_common(monkeypatch, db)
    noted = []
    loop_idents = []

    def _note(row, expected_questions=None):
        loop_idents.append(threading.get_ident())
        noted.append((row["id"], expected_questions))

    from services import mock_correction_service
    monkeypatch.setattr(mod, "note_persisted_exam_result", _note)
    monkeypatch.setattr(
        mock_correction_service,
        "capture_required_envelope",
        lambda *_a, **_kw: (_ for _ in ()).throw(RuntimeError("sealed boom")),
    )

    async def _run():
        main_ident = threading.get_ident()
        with pytest.raises(RuntimeError, match="sealed boom"):
            await mod.submit_listening_test_attempt(uuid.UUID(ATTEMPT_ID), authorization="Bearer t")
        assert len(noted) == 1
        assert noted[0][0] == ATTEMPT_ID
        assert loop_idents == [main_ident]

    asyncio.run(_run())


def test_start_insert_error_still_notes_abandoned_evidence_c3(monkeypatch):
    db = _FakeDb(_base_tables())
    _patch_common(monkeypatch, db)
    abandoned_notes = []
    loop_idents = []

    def _note(res, *, test_id, user_id):
        loop_idents.append(threading.get_ident())
        abandoned_notes.append((len(res.data), test_id, user_id))

    monkeypatch.setattr(mod, "note_abandoned_exam_attempts", _note)
    db.on_insert = lambda _t, _p: (_ for _ in ()).throw(RuntimeError("insert failed"))

    async def _run():
        main_ident = threading.get_ident()
        with pytest.raises(RuntimeError, match="insert failed"):
            await mod.start_listening_test_attempt(uuid.UUID(TEST_ID), authorization="Bearer t")
        assert abandoned_notes == [(1, TEST_ID, USER_ID)]
        assert loop_idents == [main_ident]

    asyncio.run(_run())


def test_start_second_lease_check_conflict_does_not_note_abandoned_c3(monkeypatch):
    db = _FakeDb(_base_tables())
    _patch_common(monkeypatch, db)
    abandoned_notes = []
    monkeypatch.setattr(mod, "note_abandoned_exam_attempts", lambda *a, **kw: abandoned_notes.append((a, kw)))
    calls = iter([(True, False), (True, True)])
    monkeypatch.setattr(mod, "_open_guarded_attempts", lambda _scope: next(calls))

    async def _run():
        with pytest.raises(HTTPException) as exc_info:
            await mod.start_listening_test_attempt(uuid.UUID(TEST_ID), authorization="Bearer t")
        assert exc_info.value.status_code == 409
        assert abandoned_notes == []

    asyncio.run(_run())


def test_start_review_flag_state_error_still_notes_and_binds_in_order_f1(monkeypatch):
    db = _FakeDb(_base_tables())
    _patch_common(monkeypatch, db)
    events = []

    def _note(res, *, test_id, user_id):
        events.append(("note_abandoned", threading.get_ident(), len(res.data), test_id, user_id))

    def _bind(payload, *, started=False):
        events.append(("bind_owned", threading.get_ident(), started))

    def _boom_flags(*_a, **_kw):
        raise RuntimeError("flag read failed")

    from services import mock_attempt_flags
    monkeypatch.setattr(mod, "note_abandoned_exam_attempts", _note)
    monkeypatch.setattr(mod, "bind_owned_attempt", _bind)
    monkeypatch.setattr(mock_attempt_flags, "review_flag_state", _boom_flags)

    async def _run():
        main_ident = threading.get_ident()
        with pytest.raises(RuntimeError, match="flag read failed"):
            await mod.start_listening_test_attempt(uuid.UUID(TEST_ID), authorization="Bearer t")
        assert events == [
            ("note_abandoned", main_ident, 1, TEST_ID, USER_ID),
            ("bind_owned", main_ident, True),
        ]

    asyncio.run(_run())
