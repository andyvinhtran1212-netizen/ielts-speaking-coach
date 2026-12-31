"""Unit tests for 1169 / D-1527: transient retry + SubmissionReplay recovery on response save."""
from __future__ import annotations

import json
import logging
from types import SimpleNamespace
from uuid import UUID

from fastapi import HTTPException
import httpx
import pytest

from routers import grading
from routers.grading import (
    _classify_persist_error,
    _persist_response_with_fallback,
    _recover_own_submission_replay,
)
from services.speaking_submission import SubmissionReplay, save_response
from test_grading_pron_sample_window import _entitled, _route  # noqa: F401  (fixture)


_CORE = {
    "session_id", "question_id", "audio_url", "audio_storage_path",
    "transcript", "feedback", "overall_band", "stt_status", "grading_status",
}
_FULL_ROW = {
    "session_id": "s1",
    "question_id": "q1",
    "audio_url": "https://example/a.wav",
    "audio_storage_path": "u/s1/q1.11111111-1111-4111-8111-111111111111." + "a" * 64 + ".wav",
    "transcript": "hello",
    "feedback": json.dumps({"summary": "good", "band": 7}),
    "overall_band": 7.0,
    "stt_status": "completed",
    "grading_status": "completed",
    "pronunciation_score": 88.5,
}


class _CodeError(Exception):
    def __init__(self, code: str, message: str = "err"):
        super().__init__(message)
        self.code = code
        self.message = message


@pytest.mark.parametrize("exc,expected", [
    (httpx.ReadTimeout("timeout"), "timeout"),
    (httpx.ConnectTimeout("timeout"), "timeout"),
    (httpx.ConnectError("reset"), "transient"),
    (httpx.RemoteProtocolError("dropped"), "transient"),
    (_CodeError("502"), "transient"),
    (_CodeError("503"), "transient"),
    (_CodeError("504"), "transient"),
    (_CodeError("PGRST000"), "transient"),
    (_CodeError("PGRST001"), "transient"),
    (_CodeError("PGRST002"), "transient"),
    (_CodeError("PGRST003"), "transient"),
    (_CodeError("08006"), "transient"),
    (_CodeError("53300"), "transient"),
    (_CodeError("57P01"), "transient"),
    (_CodeError("40001"), "transient"),
    (_CodeError("40P01"), "transient"),
    (_CodeError("42703", "undefined column"), "other"),
    (_CodeError("PGRST204", "column not found"), "other"),
    (_CodeError("23505", "duplicate key"), "other"),
    (_CodeError("22P02", "invalid input syntax"), "other"),
    (ValueError("empty"), "other"),
    (RuntimeError("unknown"), "other"),
])
def test_classify_persist_error(exc, expected):
    assert _classify_persist_error(exc) == expected


def test_connect_error_once_retries_full_row_and_keeps_pronunciation_score():
    calls = []

    def upsert(row):
        calls.append(dict(row))
        if len(calls) == 1:
            raise httpx.ConnectError("connection dropped")
        return "rid-1"

    rid, partial = _persist_response_with_fallback(
        _FULL_ROW, _CORE, upsert, session_id="s1", question_id="q1",
    )
    assert (rid, partial) == ("rid-1", False)
    assert len(calls) == 2
    assert calls[1]["pronunciation_score"] == 88.5


def test_connect_error_twice_falls_back_to_core_row_with_error_kind_log(caplog):
    calls = []

    def upsert(row):
        calls.append(dict(row))
        if len(calls) <= 2:
            raise httpx.ConnectError("still down")
        return "rid-core"

    with caplog.at_level(logging.WARNING):
        rid, partial = _persist_response_with_fallback(
            _FULL_ROW, _CORE, upsert, session_id="s1", question_id="q1",
        )
    assert (rid, partial) == ("rid-core", True)
    assert len(calls) == 3
    assert "pronunciation_score" in calls[1]
    assert "pronunciation_score" not in calls[2]
    assert "response_persist_partial=1" in caplog.text
    assert "error_kind=transient" in caplog.text


def test_timeout_once_retries_full_row_and_timeout_twice_stops_at_500():
    # Once -> succeeds full row
    calls = []

    def upsert_once(row):
        calls.append(row)
        if len(calls) == 1:
            raise httpx.ReadTimeout("slow")
        return "rid-1"

    assert _persist_response_with_fallback(
        _FULL_ROW, _CORE, upsert_once, session_id="s1", question_id="q1",
    ) == ("rid-1", False)
    assert len(calls) == 2

    # Twice -> stops with 500, NO core fallback (exactly 2 writes)
    calls2 = []

    def upsert_twice(row):
        calls2.append(row)
        raise httpx.ReadTimeout("still slow")

    with pytest.raises(HTTPException) as ei:
        _persist_response_with_fallback(
            _FULL_ROW, _CORE, upsert_twice, session_id="s1", question_id="q1",
        )
    assert ei.value.status_code == 500
    assert ei.value.detail["error_code"] == "response_persist_failed"
    assert len(calls2) == 2


def test_missing_column_skips_full_retry_and_uses_core_immediately(caplog):
    calls = []

    def upsert(row):
        calls.append(dict(row))
        if len(calls) == 1:
            raise _CodeError("42703", "column pronunciation_score does not exist")
        return "rid-core"

    with caplog.at_level(logging.WARNING):
        rid, partial = _persist_response_with_fallback(
            _FULL_ROW, _CORE, upsert, session_id="s1", question_id="q1",
        )
    assert (rid, partial) == ("rid-core", True)
    assert len(calls) == 2
    assert "pronunciation_score" not in calls[1]
    assert "error_kind=other" in caplog.text


class _ReplayDB:
    def __init__(self, row: dict | None, fail_select: bool = False):
        self.row = row
        self.fail_select = fail_select

    def table(self, name: str):
        assert name == "responses"
        db = self

        class _Q:
            def select(self, *_a): return self
            def eq(self, *_a): return self
            def limit(self, *_a): return self
            def execute(self):
                if db.fail_select:
                    raise RuntimeError("db read failed")
                return SimpleNamespace(data=[dict(db.row)] if db.row else [])

        return _Q()


PATH = _FULL_ROW["audio_storage_path"]


def _recovered(row, *, planned=None, write_id=None, fail_select=False):
    return _recover_own_submission_replay(
        _ReplayDB(row, fail_select=fail_select), replay=SubmissionReplay("resp-1"),
        planned_response_id=planned, write_id=write_id, storage_path=PATH,
    )


def test_recover_insert_needs_this_requests_id_and_recording():
    row = {"id": "resp-1", "feedback": "{}", "audio_storage_path": PATH}
    assert _recovered(row, planned="resp-1") is True
    assert _recovered(row, planned="resp-mine") is False
    assert _recovered({**row, "audio_storage_path": "u/s1/newer-take.wav"}, planned="resp-1") is False
    assert _recovered(row, planned="resp-1", fail_select=True) is False
    assert _recovered(None, planned="resp-1") is False


@pytest.mark.parametrize("encode", [json.dumps, lambda value: value], ids=["text", "jsonb"])
def test_recover_update_needs_this_requests_mark_and_recording(encode):
    row = {"id": "resp-1", "audio_storage_path": PATH,
           "feedback": encode({"band": 7, "_write_id": "mine"})}
    assert _recovered(row, write_id="mine") is True
    assert _recovered(row, write_id="other") is False
    # Same text, no mark at all: never proof.
    assert _recovered({**row, "feedback": encode({"band": 7})}, write_id="mine") is False
    assert _recovered({**row, "audio_storage_path": "u/s1/newer-take.wav"}, write_id="mine") is False


def test_recover_update_with_unreadable_feedback_stays_a_receipt():
    row = {"id": "resp-1", "audio_storage_path": PATH}
    assert _recovered({**row, "feedback": "not json"}, write_id="mine") is False
    assert _recovered({**row, "feedback": None}, write_id="mine") is False


def test_insert_lost_ack_raises_replay_with_matching_pre_generated_id():
    tok = "11111111-1111-4111-8111-111111111111"
    storage_path = f"u/s1/q1.{tok}." + "a" * 64 + ".wav"
    planned_id = "99999999-9999-4999-8999-999999999999"
    UUID(planned_id)

    class _LostAckDB:
        def __init__(self):
            self.row = None

        def table(self, name):
            assert name == "responses"
            db = self

            class _Q:
                def __init__(self):
                    self.action = "select"
                    self.data = None
                def select(self, *_a): return self
                def eq(self, *_a): return self
                def limit(self, *_a): return self
                def insert(self, data):
                    self.action = "insert"
                    self.data = dict(data)
                    return self
                def execute(self):
                    if self.action == "insert":
                        db.row = dict(self.data)
                        raise httpx.ConnectError("ack lost after commit")
                    return SimpleNamespace(data=[dict(db.row)] if db.row else [])

            return _Q()

    db = _LostAckDB()
    incoming = {**_FULL_ROW, "id": planned_id, "audio_storage_path": storage_path}
    with pytest.raises(SubmissionReplay) as ei:
        save_response(
            db, incoming, baseline=None, token=tok,
            storage_path=storage_path, expected_revision="absent",
        )
    assert ei.value.response_id == planned_id
    assert _recover_own_submission_replay(
        db,
        replay=ei.value,
        planned_response_id=planned_id,
        write_id=None,
        storage_path=storage_path,
    ) is True


# ── The whole route ─────────────────────────────────────────────────────────

class _Store:
    """`responses` that really keeps writes; the first write loses its reply."""

    def __init__(self, db, state, before_insert=None):
        self.db, self.state, self.before_insert = db, state, before_insert

    def table(self, _name):
        store = self

        class _Q:
            def __init__(self): self.action, self.payload, self.where = "select", None, {}
            def select(self, *_a): return self
            def limit(self, *_a): return self
            def is_(self, column, _null): return self.eq(column, None)
            def eq(self, column, value): self.where[column] = value; return self
            def insert(self, row): self.action, self.payload = "insert", dict(row); return self
            def update(self, row): self.action, self.payload = "update", dict(row); return self

            def execute(self):
                rows = store.db.responses
                if self.action == "insert":
                    store.state["writes"] += 1
                    if store.before_insert:
                        rows.append(store.before_insert(self.payload))
                    if any(r["question_id"] == self.payload["question_id"] for r in rows):
                        raise _CodeError("23505", "duplicate key")
                    rows.append(self.payload)
                    raise httpx.RemoteProtocolError("reply lost")
                hit = [r for r in rows if all(r.get(c) == v for c, v in self.where.items())]
                if self.action == "update":
                    store.state["writes"] += 1
                    for r in hit:
                        r.update(self.payload)
                    raise httpx.RemoteProtocolError("reply lost")
                return SimpleNamespace(data=[dict(r) for r in hit])

        return _Q()


def _run_route(monkeypatch, *, responses=(), before_insert=None, before_save=None):
    seen = {"writes": 0, "marks": [], "settled": [], "tokens": 0}

    def count_tokens(*_a):
        seen["tokens"] += 1
    monkeypatch.setattr(grading, "_increment_tokens", count_tokens)

    async def settle(_hold, outcome, _reason=None):
        seen["settled"].append(outcome)

    def save(db, row, **kwargs):
        monkeypatch.setattr(grading, "_record_progress_mark", lambda rid, *_a: seen["marks"].append(rid))
        if before_save:
            before_save(db, row)
        return save_response(_Store(db, seen, before_insert), row, **kwargs)

    monkeypatch.setattr(grading, "_settle_speaking_attempt", settle)
    # #4080 checks the Azure credentials before the (stubbed) assessment runs.
    monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_KEY", "k-test")
    monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_REGION", "eastasia")
    r = _route(monkeypatch, part=2, duration=120.0, flag=False, responses=responses, save=save)
    return r, seen


def test_route_insert_with_a_lost_reply_finishes_as_a_normal_grade(monkeypatch):
    r, seen = _run_route(monkeypatch)
    [row] = r.db.responses
    assert "_replayed" not in r.result
    assert r.result["response_id"] == row["id"] and r.result["partial"] is False
    assert row["pronunciation_score"] == 80.0
    assert (seen["writes"], seen["marks"], seen["settled"][0]) == (1, [row["id"]], "graded")


def test_route_rerecord_with_a_lost_reply_finishes_as_a_normal_grade(monkeypatch):
    old = {"id": "resp-old", "question_id": "this", "audio_storage_path": "u/s/old.webm",
           "feedback": None, "pronunciation_score": 50.0}
    r, seen = _run_route(monkeypatch, responses=[old])
    [row] = r.db.responses
    assert "_replayed" not in r.result
    assert r.result["response_id"] == "resp-old" and r.result["partial"] is False
    assert row["pronunciation_score"] == 80.0
    assert (seen["writes"], seen["marks"], seen["settled"][0]) == (1, ["resp-old"], "graded")
    assert seen["tokens"] == 1


def test_route_duplicate_submission_with_identical_feedback_stays_a_receipt(monkeypatch):
    # The other request of the same recording inserted first, with the same text.
    r, seen = _run_route(monkeypatch, before_insert=lambda row: {**row, "id": "resp-other"})
    assert r.result == {"response_id": "resp-other", "_replayed": True,
                        "backend_release_sha": r.result["backend_release_sha"]}
    assert seen["marks"] == [] and "graded" not in seen["settled"]


_OLD_TAKE = {"id": "resp-old", "question_id": "this", "audio_storage_path": "u/s/old.webm",
             "feedback": None, "pronunciation_score": 50.0}


def _assert_receipt_only(r, seen, response_id="resp-old"):
    assert r.result == {"response_id": response_id, "_replayed": True,
                        "backend_release_sha": r.result["backend_release_sha"]}
    assert seen["marks"] == [] and seen["tokens"] == 0 and "graded" not in seen["settled"]


def test_route_two_rerecords_with_identical_feedback_count_once(monkeypatch):
    """The other request of the same recording updated the row first, same text."""
    def other_request_won(db, row):
        text = {k: v for k, v in json.loads(row["feedback"]).items() if k != "_write_id"}
        db.responses[0].update({**row, "feedback": json.dumps({**text, "_write_id": "other-request"})})

    r, seen = _run_route(monkeypatch, responses=[_OLD_TAKE], before_save=other_request_won)
    _assert_receipt_only(r, seen)
    assert seen["writes"] == 0


def test_route_newer_take_before_the_read_back_stays_a_receipt(monkeypatch):
    """Our update landed and its reply was lost; a newer take replaces the row
    after the replay is raised and before the row is read back."""
    recover = grading._recover_own_submission_replay

    def newer_take_first(db, **kwargs):
        db.responses[0]["audio_storage_path"] = "u/s/newer-take.webm"
        return recover(db, **kwargs)

    monkeypatch.setattr(grading, "_recover_own_submission_replay", newer_take_first)
    r, seen = _run_route(monkeypatch, responses=[_OLD_TAKE])
    _assert_receipt_only(r, seen)
    assert seen["writes"] == 1
