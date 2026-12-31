"""Tests for 1159 Commit 2 — retry responses.final_band_p write once off-loop.

Covers:
  - Normal run: 1 DB write, 1 Azure call, session re-aggregated.
  - Non-timeout failure once then success: 2 DB writes, 1 Azure call, session
    re-aggregated identically to clean run, write runs in worker thread.
  - Non-timeout failure twice: 2 DB writes, 1 Azure call, 1 warning logged,
    other responses continue, response shape unchanged.
  - httpx.TimeoutException: exactly 1 DB write (NO retry), 1 Azure call,
    1 warning logged.
"""
from __future__ import annotations

import asyncio
import json
import sys
import threading
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import pronunciation as pron  # noqa: E402


class _FakeQuery:
    def __init__(self, table: str, db: _FakeDB):
        self._table = table
        self._db = db
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def limit(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def execute(self):
        if self._table == "responses" and self._op == "update" and "final_band_p" in (self._payload or {}):
            self._db.band_p_write_threads.append(threading.get_ident())
            self._db.band_p_write_attempts += 1
            if self._db.band_p_failures:
                exc = self._db.band_p_failures.pop(0)
                raise exc
            rid = next((v for op, c, v in self._filters if op == "eq" and c == "id"), None)
            for row in self._db.tables["responses"]:
                if row["id"] == rid:
                    row["final_band_p"] = self._payload["final_band_p"]
            self._db.band_p_persisted[rid] = self._payload["final_band_p"]
            return SimpleNamespace(data=[])

        rows = list(self._db.tables.get(self._table, []))
        for op, col, val in self._filters:
            if op == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif op == "in":
                rows = [r for r in rows if r.get(col) in val]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, band_p_failures: list[Exception] | None = None):
        fb = json.dumps({"band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "band_p": 6.0})
        self.tables = {
            "sessions": [
                {
                    "id": "s1",
                    "user_id": "u1",
                    "mode": "full_test",
                    "part": 1,
                    "status": "completed",
                    "overall_band": 6.5,
                    "final_overall_band": None,
                    "final_band_p": None,
                    "full_test_group_id": None,
                    "created_at": "2026-12-01T00:00:00Z",
                }
            ],
            "responses": [
                {
                    "id": "r1",
                    "session_id": "s1",
                    "question_id": "q1",
                    "audio_url": "https://example.test/a.webm",
                    "transcript": "hello world",
                    "feedback": fb,
                    "overall_band": 6.5,
                    "final_overall_band": None,
                    "final_band_p": None,
                    "transcript_reliability": "high",
                    "duration_seconds": 30.0,
                    "created_at": "2026-12-01T00:00:00Z",
                    "pronunciation_score": None,
                    "fluency_score": None,
                    "completeness_score": None,
                    "prosody_score": None,
                    "accuracy_score": None,
                    "word_scores": None,
                }
            ],
            "questions": [{"id": "q1", "part": 1, "question_text": "Q1"}],
        }
        self.band_p_failures = list(band_p_failures or [])
        self.band_p_write_attempts = 0
        self.band_p_write_threads: list[int] = []
        self.band_p_persisted: dict[str, float] = {}

    def table(self, name: str):
        return _FakeQuery(name, self)


def _run_case(band_p_failures: list[Exception] | None = None):
    db = _FakeDB(band_p_failures=band_p_failures)
    azure_calls = {"count": 0}
    update_band_calls: list[str] = []
    main_tid = threading.get_ident()

    async def _auth(_a):
        return {"id": "u1"}

    def _entitlement(*_a, **_k):
        return None

    async def _download(*_a, **_k):
        return b"audio", "audio/webm"

    async def _assess(*_a, **_k):
        azure_calls["count"] += 1
        return {
            "pronunciation_score": 85.0,
            "fluency_score": 82.0,
            "completeness_score": 90.0,
            "prosody_score": 80.0,
            "accuracy_score": 88.0,
            "words": [],
        }

    def _select_p1(_rows):
        return pron.SelectedSample(
            response_id="r1",
            part=1,
            duration_seconds=30.0,
            selection_reason="single",
            audio_start_s=None,
            audio_end_s=None,
        )

    def _update_session_bands(sid):
        update_band_calls.append(sid)
        p_vals = [r["final_band_p"] for r in db.tables["responses"] if r.get("final_band_p") is not None]
        return SimpleNamespace(final_band_p=p_vals[0] if p_vals else None, final_overall_band=7.0 if p_vals else None)

    with patch.object(pron, "get_supabase_user", _auth), \
         patch.object(pron, "require_speaking_entitlement", _entitlement), \
         patch.object(pron, "supabase_admin", db), \
         patch.object(pron, "select_part1_sample", _select_p1), \
         patch.object(pron, "select_part2_sample", lambda _r: None), \
         patch.object(pron, "select_part3_sample", lambda _r: None), \
         patch.object(pron, "_download_audio_bytes", _download), \
         patch.object(pron.azure_pronunciation, "assess_pronunciation", _assess), \
         patch.object(pron, "_upsert_pronunciation", lambda *_a, **_k: None), \
         patch.object(pron, "update_session_bands", _update_session_bands):
        resp = asyncio.run(pron.assess_full_test_pronunciation("s1", authorization="Bearer ok"))

    return resp, db, azure_calls["count"], update_band_calls, main_tid


def test_final_band_p_normal_single_write_off_loop():
    resp, db, azure_count, update_band_calls, main_tid = _run_case()
    assert db.band_p_write_attempts == 1
    assert azure_count == 1
    assert db.band_p_persisted.get("r1") is not None
    assert update_band_calls == ["s1"]
    assert all(tid != main_tid for tid in db.band_p_write_threads)
    assert resp["final_band_p"] is not None


def test_final_band_p_retries_once_and_recovers_without_re_calling_azure():
    clean_resp, clean_db, _, _, _ = _run_case()
    resp, db, azure_count, update_band_calls, main_tid = _run_case(
        band_p_failures=[RuntimeError("transient db error")]
    )
    assert db.band_p_write_attempts == 2
    assert azure_count == 1
    assert db.band_p_persisted == clean_db.band_p_persisted
    assert update_band_calls == ["s1"]
    assert all(tid != main_tid for tid in db.band_p_write_threads)
    assert resp["final_band_p"] == clean_resp["final_band_p"]
    assert resp == clean_resp


def test_final_band_p_fails_twice_logs_once_and_keeps_response_shape(caplog):
    with caplog.at_level("WARNING", logger=pron.logger.name):
        resp, db, azure_count, _update_band_calls, _main_tid = _run_case(
            band_p_failures=[RuntimeError("err1"), RuntimeError("err2")]
        )
    assert db.band_p_write_attempts == 2
    assert azure_count == 1
    assert db.band_p_persisted == {}
    assert sum(1 for r in caplog.records if "write final_band_p failed response=r1" in r.message) == 1
    assert "final_band_p" in resp


def test_final_band_p_timeout_does_not_retry(caplog):
    with caplog.at_level("WARNING", logger=pron.logger.name):
        resp, db, azure_count, _update_band_calls, _main_tid = _run_case(
            band_p_failures=[httpx.ReadTimeout("timed out")]
        )
    assert db.band_p_write_attempts == 1
    assert azure_count == 1
    assert db.band_p_persisted == {}
    assert sum(1 for r in caplog.records if "write final_band_p failed response=r1" in r.message) == 1
    assert "final_band_p" in resp
