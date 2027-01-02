"""DICTATION-OFFLOOP-1 PR 2 (mục 652 · D-786 phần 2, Bản 1.1):
Verify start_dictation_attempt and submit_listening_dictation_session execute
blocking DB work off the event loop while enforcing Bản 1.1 ordering:
  - start: lexical-v2 snapshot/hash validation finishes BEFORE admit_start and
    BEFORE retiring an expired previous attempt; note_abandoned_dictation_attempt
    runs on the event loop even when retire loses acknowledgement or insert fails;
    concurrent double-start when previous expired yields one active attempt.
  - submit: split into lookup -> event-loop bind_owned_attempt -> finalize;
    early replay closes attempt BEFORE bind; unique-violation replay preserves
    existing no-bind behavior.
"""

from __future__ import annotations

import asyncio
import threading
import uuid
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from routers.listening import dictation

USER_ID = "u0000000-0000-4000-8000-000000000652"
TEST_ID = uuid.UUID("10000000-0000-4000-8000-000000000652")
PREV_ID = "p0000000-0000-4000-8000-000000000652"
ATT_ID = uuid.UUID("a0000000-0000-4000-8000-000000000652")
REQ_ID = uuid.UUID("c0000000-0000-4000-8000-000000000652")


def _expired_attempt() -> dict:
    return {
        "id": PREV_ID,
        "user_id": USER_ID,
        "test_id": str(TEST_ID),
        "section_num": 1,
        "status": "in_progress",
        "units_snapshot": [{"text": "Hello world.", "start": 0, "end": 2}],
        "started_at": "2020-01-01T00:00:00+00:00",
        "resume_expires_at": "2020-01-02T00:00:00+00:00",
        "created_at": "2020-01-01T00:00:00+00:00",
        "updated_at": "2020-01-01T00:00:00+00:00",
    }


def _active_attempt(**over) -> dict:
    row = {
        "id": str(ATT_ID),
        "user_id": USER_ID,
        "test_id": str(TEST_ID),
        "section_num": 1,
        "status": "in_progress",
        "units_snapshot": [{"text": "Hello world.", "start": 0, "end": 2}],
        "started_at": "2026-12-23T05:00:00+00:00",
        "resume_expires_at": "2099-01-01T00:00:00+00:00",
        "created_at": "2026-12-23T05:00:00+00:00",
        "updated_at": "2026-12-23T05:00:00+00:00",
    }
    row.update(over)
    return row


class _StartDB:
    def __init__(self, *, retire_exc=None, insert_exc=None, block_insert=None):
        self.retire_exc = retire_exc
        self.insert_exc = insert_exc
        self.block_insert = block_insert
        self.insert_entered = threading.Event()
        self.lock = threading.Lock()
        self.rows: list[dict] = []
        self.threads: list[tuple[str, int]] = []

    def table(self, name: str):
        return _StartQuery(self, name)


class _StartQuery:
    def __init__(self, db: _StartDB, name: str):
        self.db = db
        self.name = name
        self._op = None
        self._payload = None

    def update(self, data: dict):
        self._op = "update"
        self._payload = dict(data)
        return self

    def insert(self, data: dict):
        self._op = "insert"
        self._payload = dict(data)
        return self

    def eq(self, _col, _val):
        return self

    def execute(self):
        self.db.threads.append((self._op or "select", threading.get_ident()))
        if self._op == "update":
            if self.db.retire_exc is not None:
                raise self.db.retire_exc
            return type("Res", (), {"data": [{"id": PREV_ID, "status": "abandoned"}]})()
        if self._op == "insert":
            self.db.insert_entered.set()
            if self.db.block_insert is not None:
                self.db.block_insert.wait(timeout=2.0)
            if self.db.insert_exc is not None:
                raise self.db.insert_exc
            with self.db.lock:
                if self.db.rows:
                    raise RuntimeError("duplicate key value violates unique constraint (23505)")
                self.db.rows.append(self._payload)
            return type("Res", (), {"data": [self._payload]})()
        return type("Res", (), {"data": []})()


def test_start_off_event_loop_and_keeps_hooks_on_loop_thread():
    loop_tid: list[int] = []
    hook_events: list[tuple[str, int]] = []
    release = threading.Event()
    db = _StartDB(block_insert=release)

    async def _run():
        loop_tid.append(threading.get_ident())
        task = asyncio.create_task(
            dictation.start_dictation_attempt(TEST_ID, section_num=1, authorization="Bearer qa")
        )
        while not db.insert_entered.is_set():
            await asyncio.sleep(0.005)
        loop_ok = threading.get_ident() == loop_tid[0]
        release.set()
        res = await task
        return res, loop_ok

    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_published_test_for_dictation", return_value={"id": str(TEST_ID)}),
        patch.object(dictation, "_find_latest_in_progress_dictation_attempt", return_value=_expired_attempt()),
        patch.object(dictation, "_dictation_section_units_snapshot", return_value=[{"text": "Hello world."}]),
        patch.object(dictation, "_dictation_attempt_response", side_effect=lambda r: {"id": r["id"]}),
        patch.object(dictation, "ablock_new_work", AsyncMock(side_effect=lambda: hook_events.append(("block", threading.get_ident())))),
        patch.object(dictation, "admit_start", side_effect=lambda: hook_events.append(("admit", threading.get_ident()))),
        patch.object(dictation, "note_abandoned_dictation_attempt", side_effect=lambda *a, **kw: hook_events.append(("note_abandoned", threading.get_ident()))),
        patch.object(dictation, "bind_owned_attempt", side_effect=lambda *a, **kw: hook_events.append(("bind", threading.get_ident()))),
        patch.object(dictation, "supabase_admin", db),
    ):
        res, loop_ok = asyncio.run(_run())

    assert loop_ok is True
    assert res["created"] is True
    assert [name for name, _ in hook_events] == ["block", "admit", "note_abandoned", "bind"]
    assert all(tid == loop_tid[0] for _, tid in hook_events)
    assert all(tid != loop_tid[0] for _, tid in db.threads)
    assert len({tid for _, tid in db.threads}) == 1


def test_start_lexical_v2_validates_snapshot_before_admit_and_retire():
    order: list[str] = []
    db = _StartDB()
    body = dictation.DictationAttemptStartRequest(grading_version=dictation.LEXICAL_POLICY_VERSION)

    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_published_test_for_dictation", return_value={"id": str(TEST_ID)}),
        patch.object(dictation, "_find_latest_in_progress_dictation_attempt", return_value=_expired_attempt()),
        patch.object(dictation, "settings", type("S", (), {"DICTATION_LEXICAL_V2_ENABLED": True})()),
        patch.object(dictation, "ablock_new_work", AsyncMock(side_effect=lambda: order.append("block"))),
        patch.object(dictation, "_dictation_section_units_snapshot", side_effect=lambda *a: (order.append("snapshot"), [{"text": "Hello world."}])[1]),
        patch.object(dictation, "_dictation_policy", side_effect=lambda fn, u: (order.append("validate_v2"), "sha256-v2")[1]),
        patch.object(dictation, "admit_start", side_effect=lambda: order.append("admit")),
        patch.object(dictation, "note_abandoned_dictation_attempt", side_effect=lambda *a, **kw: order.append("note_abandoned")),
        patch.object(dictation, "bind_owned_attempt", side_effect=lambda *a, **kw: order.append("bind")),
        patch.object(dictation, "_dictation_attempt_response", side_effect=lambda r: {"id": r["id"]}),
        patch.object(dictation, "supabase_admin", db),
    ):
        res = asyncio.run(
            dictation.start_dictation_attempt(TEST_ID, section_num=1, body=body, authorization="Bearer qa")
        )

    assert res["created"] is True
    assert order == ["block", "snapshot", "validate_v2", "admit", "note_abandoned", "bind"]


def test_start_records_abandoned_evidence_when_retire_loses_ack_or_insert_fails():
    # Case 1: retire raises (lost response)
    notes: list[tuple] = []
    retire_err = TimeoutError("retire ack lost")
    db1 = _StartDB(retire_exc=retire_err)
    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_published_test_for_dictation", return_value={"id": str(TEST_ID)}),
        patch.object(dictation, "_find_latest_in_progress_dictation_attempt", return_value=_expired_attempt()),
        patch.object(dictation, "ablock_new_work", AsyncMock()),
        patch.object(dictation, "admit_start"),
        patch.object(dictation, "note_abandoned_dictation_attempt", side_effect=lambda res, **kw: notes.append((res, kw["attempt_id"]))),
        patch.object(dictation, "supabase_admin", db1),
    ):
        with pytest.raises(TimeoutError, match="retire ack lost"):
            asyncio.run(dictation.start_dictation_attempt(TEST_ID, section_num=1, authorization="Bearer qa"))
    assert notes == [(None, PREV_ID)]

    # Case 2: retire succeeded, insert fails -> note_abandoned called with result BEFORE 500 raised
    notes.clear()
    db2 = _StartDB(insert_exc=RuntimeError("db down"))
    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_published_test_for_dictation", return_value={"id": str(TEST_ID)}),
        patch.object(dictation, "_find_latest_in_progress_dictation_attempt", return_value=_expired_attempt()),
        patch.object(dictation, "ablock_new_work", AsyncMock()),
        patch.object(dictation, "admit_start"),
        patch.object(dictation, "_dictation_section_units_snapshot", return_value=[{"text": "Hello world."}]),
        patch.object(dictation, "note_abandoned_dictation_attempt", side_effect=lambda res, **kw: notes.append((res, kw["attempt_id"]))),
        patch.object(dictation, "supabase_admin", db2),
    ):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(dictation.start_dictation_attempt(TEST_ID, section_num=1, authorization="Bearer qa"))
    assert exc.value.status_code == 500
    assert len(notes) == 1
    assert notes[0][1] == PREV_ID
    assert notes[0][0] is not None


def test_start_concurrent_double_start_when_previous_expired_creates_one_attempt():
    db = _StartDB()
    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_published_test_for_dictation", return_value={"id": str(TEST_ID)}),
        patch.object(dictation, "_find_latest_in_progress_dictation_attempt", return_value=_expired_attempt()),
        patch.object(dictation, "_find_in_progress_dictation_attempt", side_effect=lambda *a: db.rows[0]),
        patch.object(dictation, "_dictation_section_units_snapshot", return_value=[{"text": "Hello world."}]),
        patch.object(dictation, "_dictation_attempt_response", side_effect=lambda r: {"id": r["id"]}),
        patch.object(dictation, "ablock_new_work", AsyncMock()),
        patch.object(dictation, "admit_start"),
        patch.object(dictation, "note_abandoned_dictation_attempt"),
        patch.object(dictation, "bind_owned_attempt"),
        patch.object(dictation, "_is_unique_violation", side_effect=lambda e: "23505" in str(e)),
        patch.object(dictation, "supabase_admin", db),
    ):
        async def _run():
            return await asyncio.gather(
                dictation.start_dictation_attempt(TEST_ID, section_num=1, authorization="Bearer qa"),
                dictation.start_dictation_attempt(TEST_ID, section_num=1, authorization="Bearer qa"),
            )
        r1, r2 = asyncio.run(_run())

    assert len(db.rows) == 1
    assert sorted([r1["created"], r2["created"]]) == [False, True]
    assert r1["id"] == r2["id"] == db.rows[0]["id"]


def test_submit_split_binds_on_event_loop_before_finalize_and_keeps_loop_free():
    loop_tid: list[int] = []
    events: list[tuple[str, int]] = []
    entered = threading.Event()
    release = threading.Event()
    att = _active_attempt()

    class _SecDB:
        def table(self, name: str):
            return self

        def select(self, *_a):
            return self

        def eq(self, *_a):
            return self

        def in_(self, *_a):
            return self

        def limit(self, *_a):
            return self

        def insert(self, row: dict):
            self._row = row
            return self

        def execute(self):
            events.append(("db", threading.get_ident()))
            if hasattr(self, "_row"):
                entered.set()
                release.wait(timeout=2.0)
                return type("Res", (), {"data": [self._row]})()
            return type("Res", (), {"data": [{"id": "sec-1", "title": "S1", "transcript": "Hello world.", "metadata": {}}]})()

    body = dictation.DictationSessionRequest(
        test_id=str(TEST_ID),
        section_num=1,
        attempt_id=ATT_ID,
        total_time_seconds=10,
        sentences=[{"sentence_idx": 0, "user_transcript": "Hello world.", "listen_count": 1, "time_seconds": 3.0}],
    )

    async def _run():
        loop_tid.append(threading.get_ident())
        task = asyncio.create_task(
            dictation.submit_listening_dictation_session(body, authorization="Bearer qa")
        )
        while not entered.is_set():
            if task.done():
                task.result()
            await asyncio.sleep(0.005)
        loop_ok = threading.get_ident() == loop_tid[0]
        release.set()
        res = await task
        return res, loop_ok

    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_dictation_session_by_attempt", return_value=None),
        patch.object(dictation, "_dictation_attempt_or_404", side_effect=lambda *a, **kw: (events.append(("load", threading.get_ident())), att)[1]),
        patch.object(dictation, "bind_owned_attempt", side_effect=lambda row: events.append(("bind", threading.get_ident()))),
        patch.object(dictation, "_assert_dictation_attempt_submission", side_effect=lambda *a: events.append(("assert_sub", threading.get_ident()))),
        patch.object(dictation, "_published_test_for_dictation", return_value={"id": str(TEST_ID), "test_id": "T1", "title": "Test"}),
        patch.object(dictation, "_mark_dictation_attempt_completed"),
        patch.object(dictation, "_dictation_session_response", side_effect=lambda r, t=None: {"id": r["id"], "total_sentences": r["total_sentences"]}),
        patch.object(dictation, "supabase_admin", _SecDB()),
    ):
        res, loop_ok = asyncio.run(_run())

    assert loop_ok is True
    assert res["total_sentences"] == 1
    names = [n for n, _ in events]
    assert names[:3] == ["load", "bind", "assert_sub"]
    tids = {n: t for n, t in events}
    assert tids["load"] != loop_tid[0]
    assert tids["bind"] == loop_tid[0]
    assert tids["assert_sub"] != loop_tid[0]


def test_submit_early_replays_close_attempt_before_bind_on_event_loop():
    order: list[tuple[str, int]] = []
    loop_tid: list[int] = []
    existing = {"id": "ses-1", "attempt_id": str(ATT_ID), "user_id": USER_ID, "test_id": str(TEST_ID), "section_num": 1}
    body = dictation.DictationSessionRequest(
        test_id=str(TEST_ID),
        section_num=1,
        client_request_id=REQ_ID,
        total_time_seconds=10,
        sentences=[{"sentence_idx": 0, "user_transcript": "Hello world.", "listen_count": 1, "time_seconds": 3.0}],
    )

    async def _run():
        loop_tid.append(threading.get_ident())
        return await dictation.submit_listening_dictation_session(body, authorization="Bearer qa")

    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_dictation_session_by_request", return_value=existing),
        patch.object(dictation, "_assert_class_dictation_report_allowed"),
        patch.object(dictation, "_assert_dictation_request_replay"),
        patch.object(dictation, "_mark_dictation_attempt_completed", side_effect=lambda *a: order.append(("mark_completed", threading.get_ident()))),
        patch.object(dictation, "bind_owned_attempt", side_effect=lambda *a: order.append(("bind", threading.get_ident()))),
        patch.object(dictation, "_dictation_session_response", return_value={"id": "ses-1"}),
    ):
        res = asyncio.run(_run())

    assert res == {"id": "ses-1"}
    assert [n for n, _ in order] == ["mark_completed", "bind"]
    assert order[0][1] != loop_tid[0]
    assert order[1][1] == loop_tid[0]
