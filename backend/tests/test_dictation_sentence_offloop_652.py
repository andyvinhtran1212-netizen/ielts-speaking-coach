"""DICTATION-OFFLOOP-1 PR 1 (mục 652 · D-786):
Verify get_in_progress_dictation_attempt and grade_and_save_dictation_attempt_sentence
execute blocking DB reads/writes off the asyncio event loop while keeping
bind_owned_attempt on the event loop thread, exact HTTP status codes, and safe
concurrent sentence saves.
"""

from __future__ import annotations

import asyncio
import threading
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from routers.listening import dictation

USER_ID = "u0000000-0000-4000-8000-000000000652"
TEST_ID = uuid.UUID("t0000000-0000-4000-8000-000000000652".replace("t", "1"))
ATTEMPT_ID = uuid.UUID("a0000000-0000-4000-8000-000000000652")
CLASS_ITEM_ID = "c0000000-0000-4000-8000-000000000652"


def _attempt(**overrides) -> dict:
    base = {
        "id": str(ATTEMPT_ID),
        "user_id": USER_ID,
        "test_id": str(TEST_ID),
        "section_num": 1,
        "status": "in_progress",
        "class_assignment_item_id": CLASS_ITEM_ID,
        "units_snapshot": [{"text": "Hello world.", "start": 0, "end": 2}],
        "started_at": "2026-12-23T05:00:00+00:00",
        "resume_expires_at": "2099-01-01T00:00:00+00:00",
        "created_at": "2026-12-23T05:00:00+00:00",
        "updated_at": "2026-12-23T05:00:00+00:00",
    }
    base.update(overrides)
    return base


class _FakeDB:
    def __init__(self, *, raise_on_save: Exception | None = None, block_event: threading.Event | None = None):
        self.raise_on_save = raise_on_save
        self.block_event = block_event
        self.entered = threading.Event()
        self.lock = threading.Lock()
        self.threads: list[int] = []
        self.answers: dict[tuple[str, int], dict] = {}
        self.parent_updates: list[dict] = []

    def table(self, name: str):
        return _FakeQuery(self, name)


class _FakeQuery:
    def __init__(self, db: _FakeDB, name: str):
        self.db = db
        self.name = name
        self._op = None
        self._payload = None

    def insert(self, row: dict):
        self._op = ("insert", dict(row))
        return self

    def update(self, patch_row: dict):
        self._op = ("update", dict(patch_row))
        return self

    def eq(self, _col: str, _val):
        return self

    def lte(self, _col: str, value):
        self._not_after = value
        return self

    def execute(self):
        self.db.threads.append(threading.get_ident())
        self.db.entered.set()
        if self.db.block_event is not None:
            self.db.block_event.wait(timeout=2.0)
        op, row = self._op
        with self.db.lock:
            if self.name == "dictation_attempts":
                self.db.parent_updates.append(row)
                return SimpleNamespace(data=[row])
            if self.db.raise_on_save is not None:
                raise self.db.raise_on_save
            key = (row["attempt_id"], row["sentence_idx"])
            stored = self.db.answers.get(key)
            if op == "update" and (stored is None or stored["updated_at"] > self._not_after):
                return SimpleNamespace(data=[])
            if op == "insert" and stored is not None:
                raise RuntimeError({"code": "23505", "message": "duplicate key value"})
            self.db.answers[key] = row
            return SimpleNamespace(data=[row])


def test_get_in_progress_runs_all_db_work_off_event_loop_and_stays_responsive():
    loop_tid: list[int] = []
    call_tids: dict[str, int] = {}
    entered = threading.Event()
    release = threading.Event()

    def _pub(test_id, user_id, class_item):
        call_tids["published"] = threading.get_ident()
        entered.set()
        release.wait(timeout=2.0)

    def _validate(user_id, class_item, test_id, section_num):
        call_tids["validate"] = threading.get_ident()

    def _find(user_id, test_id, section_num, class_item):
        call_tids["find"] = threading.get_ident()
        return _attempt()

    def _resp(row):
        call_tids["response"] = threading.get_ident()
        return {"id": row["id"], "status": row["status"]}

    async def _run():
        loop_tid.append(threading.get_ident())
        task = asyncio.create_task(
            dictation.get_in_progress_dictation_attempt(
                TEST_ID, section_num=1, authorization="Bearer qa", class_item=CLASS_ITEM_ID,
            )
        )
        while not entered.is_set():
            await asyncio.sleep(0.005)
        # Event loop remains free while DB worker is blocked.
        other_tid = threading.get_ident()
        release.set()
        res = await task
        return res, other_tid

    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_published_test_for_dictation", side_effect=_pub),
        patch.object(dictation, "_validate_class_dictation_section", side_effect=_validate),
        patch.object(dictation, "_find_in_progress_dictation_attempt", side_effect=_find),
        patch.object(dictation, "_dictation_attempt_response", side_effect=_resp),
    ):
        res, other_tid = asyncio.run(_run())

    assert res == {"attempt": {"id": str(ATTEMPT_ID), "status": "in_progress"}}
    assert other_tid == loop_tid[0]
    assert set(call_tids.keys()) == {"published", "validate", "find", "response"}
    assert all(tid != loop_tid[0] for tid in call_tids.values())
    assert len(set(call_tids.values())) == 1


def test_grade_and_save_binds_on_event_loop_and_runs_work_in_single_worker():
    loop_tid: list[int] = []
    events: list[tuple[str, int]] = []
    release = threading.Event()
    db = _FakeDB(block_event=release)
    att = _attempt()

    def _load(aid, uid, require_in_progress=True):
        events.append(("load", threading.get_ident()))
        return att

    def _bind(row):
        events.append(("bind", threading.get_ident()))

    def _validate(uid, cid, tid, sec):
        events.append(("validate", threading.get_ident()))

    def _pub(tid, uid, cid):
        events.append(("published", threading.get_ident()))

    body = dictation.DictationAttemptAnswerRequest(
        user_transcript="Hello world.", listen_count=1, time_seconds=4.0,
    )

    async def _run():
        loop_tid.append(threading.get_ident())
        task = asyncio.create_task(
            dictation.grade_and_save_dictation_attempt_sentence(
                ATTEMPT_ID, 0, body, authorization="Bearer qa",
            )
        )
        while not db.entered.is_set():
            await asyncio.sleep(0.005)
        # Event loop is unblocked while the save waits on DB.
        loop_still_responsive = True
        release.set()
        res = await task
        return res, loop_still_responsive

    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_dictation_attempt_or_404", side_effect=_load),
        patch.object(dictation, "bind_owned_attempt", side_effect=_bind),
        patch.object(dictation, "_validate_class_dictation_section", side_effect=_validate),
        patch.object(dictation, "_published_test_for_dictation", side_effect=_pub),
        patch.object(dictation, "supabase_admin", db),
    ):
        res, responsive = asyncio.run(_run())

    assert responsive is True
    assert res["sentence_idx"] == 0
    assert res["user_transcript"] == "Hello world."
    assert [name for name, _ in events] == ["load", "bind", "validate", "published"]
    tid_map = dict(events)
    assert tid_map["load"] != loop_tid[0]
    assert tid_map["bind"] == loop_tid[0]
    assert tid_map["validate"] != loop_tid[0]
    assert tid_map["published"] == tid_map["validate"]
    assert all(tid == tid_map["validate"] for tid in db.threads)
    assert (str(ATTEMPT_ID), 0) in db.answers
    assert len(db.parent_updates) == 1


def test_concurrent_saves_same_sentence_idx_keep_the_answer_received_last():
    db = _FakeDB()
    att = _attempt()
    body_a = dictation.DictationAttemptAnswerRequest(
        user_transcript="Hello there.", listen_count=1, time_seconds=3.0,
    )
    body_b = dictation.DictationAttemptAnswerRequest(
        user_transcript="Hello world.", listen_count=2, time_seconds=5.0,
    )

    async def _run():
        return await asyncio.gather(
            dictation.grade_and_save_dictation_attempt_sentence(ATTEMPT_ID, 0, body_a, authorization="Bearer qa"),
            dictation.grade_and_save_dictation_attempt_sentence(ATTEMPT_ID, 0, body_b, authorization="Bearer qa"),
            return_exceptions=True,
        )

    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_dictation_attempt_or_404", return_value=att),
        patch.object(dictation, "bind_owned_attempt"),
        patch.object(dictation, "_validate_class_dictation_section"),
        patch.object(dictation, "_published_test_for_dictation"),
        patch.object(dictation, "supabase_admin", db),
    ):
        res_a, res_b = asyncio.run(_run())

    # The first request is refused only when it reaches the table after the second.
    if isinstance(res_a, HTTPException):
        assert res_a.status_code == 409
    else:
        assert res_a["sentence_idx"] == 0
    assert res_b["user_transcript"] == "Hello world."
    assert [(key, row["user_transcript"]) for key, row in db.answers.items()] == [((str(ATTEMPT_ID), 0), "Hello world.")]


@pytest.mark.parametrize(
    ("sentence_idx", "attempt_override", "save_exc", "expected_status"),
    [
        (-1, {}, None, 422),
        (5, {}, None, 422),
        (0, {"units_snapshot": []}, None, 409),
        (0, {}, RuntimeError("boom"), 500),
    ],
)
def test_grade_and_save_preserves_http_error_codes(sentence_idx, attempt_override, save_exc, expected_status):
    db = _FakeDB(raise_on_save=save_exc)
    body = dictation.DictationAttemptAnswerRequest(
        user_transcript="Hello world.", listen_count=1, time_seconds=2.0,
    )
    with (
        patch.object(dictation, "_require_auth", AsyncMock(return_value={"id": USER_ID})),
        patch.object(dictation, "_dictation_attempt_or_404", return_value=_attempt(**attempt_override)),
        patch.object(dictation, "bind_owned_attempt"),
        patch.object(dictation, "_validate_class_dictation_section"),
        patch.object(dictation, "_published_test_for_dictation"),
        patch.object(dictation, "supabase_admin", db),
    ):
        with pytest.raises(HTTPException) as exc_info:
            asyncio.run(
                dictation.grade_and_save_dictation_attempt_sentence(
                    ATTEMPT_ID, sentence_idx, body, authorization="Bearer qa",
                )
            )
    assert exc_info.value.status_code == expected_status
