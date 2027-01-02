"""Behavioral tests for Mục 991 · D-1274 (COURSE-PRON-PROCESSING-STUCK-1).

Verifies stale 'processing' recovery (> 5 min), GET truth without DB writes,
server-returned `updated_at` compare-and-set fencing for claim/complete/failed,
concurrent retry deduplication, and idempotent `refresh_course_completion` on
every early completed return in `submit`.
"""

from __future__ import annotations

import asyncio
import copy
import threading
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from pydub import AudioSegment

from services import course_pronunciation as cp


def _ts(dt: datetime) -> str:
    return dt.isoformat()


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple[str, object]] = []
        self._op: str | None = None
        self._payload: dict | None = None

    def select(self, *_a, **_k):
        self._op = "select"
        return self

    def insert(self, payload: dict):
        self._op = "insert"
        self._payload = copy.deepcopy(payload)
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = copy.deepcopy(payload)
        return self

    def eq(self, col: str, val: object):
        self._filters.append((col, val))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def execute(self):
        self._db.ops.append((self._op, self._table, list(self._filters), copy.deepcopy(self._payload)))
        if self._op == "update" and self._payload and self._payload.get("status") == "failed" and self._db.fail_on_failed_write:
            raise RuntimeError("simulated failed-state DB write error")
        if self._op == "select":
            rows = [copy.deepcopy(r) for r in self._db.rows if self._matches(r)]
            return SimpleNamespace(data=rows)
        if self._op == "insert":
            row = copy.deepcopy(self._payload)
            row["id"] = row.get("id") or f"sub-{len(self._db.rows) + 1}"
            row["updated_at"] = self._db.next_server_ts()
            row["created_at"] = row["updated_at"]
            self._db.rows.append(row)
            return SimpleNamespace(data=[copy.deepcopy(row)])
        if self._op == "update":
            updated = []
            for r in self._db.rows:
                if self._matches(r):
                    r.update(copy.deepcopy(self._payload))
                    # Simulate server-normalized microsecond timestamp distinct from client _now().
                    r["updated_at"] = self._db.next_server_ts()
                    updated.append(copy.deepcopy(r))
            return SimpleNamespace(data=updated)
        raise AssertionError(f"unsupported op {self._op}")

    def _matches(self, row: dict) -> bool:
        return all(str(row.get(col)) == str(val) for col, val in self._filters)


class _FakeDB:
    def __init__(self, rows: list[dict]):
        self.rows = [copy.deepcopy(r) for r in rows]
        self.ops: list[tuple] = []
        self.fail_on_failed_write = False
        self._tick = 0
        self.server_timestamps: list[str] = []

    def table(self, name: str):
        return _FakeQuery(self, name)

    def next_server_ts(self) -> str:
        self._tick += 1
        ts = _ts(datetime.now(timezone.utc).replace(microsecond=(self._tick * 123456) % 1_000_000))
        self.server_timestamps.append(ts)
        return ts


def _setup(monkeypatch, db: _FakeDB, *, grade_fn=None, refresh_fn=None):
    sentence = {"id": "s1", "order": 1, "text": "Hello world"}
    exercise = {
        "id": "set-1",
        "bank_id": "b1",
        "title": "Set 1",
        "provider": "azure",
        "locale": "en-US",
        "voice": "en-US-JennyNeural",
        "sentences": [sentence],
    }
    item = {"id": "item-1", "attempt_no": 1}
    azure_calls = {"n": 0}
    refresh_calls = {"n": 0}

    monkeypatch.setattr(cp, "supabase_admin", db)
    monkeypatch.setattr(cp, "_assignment_item", lambda *_a, **_k: item)
    monkeypatch.setattr(cp, "_set_for_bank", lambda *_a, **_k: exercise)
    monkeypatch.setattr(cp, "_decode_all", lambda _recs, sents: [
        cp.DecodedRecording(sentence=sents[0], audio=AudioSegment.silent(duration=500, frame_rate=16_000))
    ])
    monkeypatch.setattr(cp.quiz_service, "course_section_attempt_no", lambda _item: 1)
    monkeypatch.setattr(cp.quiz_service, "_course_rows_for_attempt", lambda rows, _n: rows)
    monkeypatch.setattr(cp, "_require_detected_speech", lambda _providers: None)
    monkeypatch.setattr(cp, "_align_sentence_results", lambda _batch, _prov: [{"sentence_id": "s1", "score": 88.0}])

    async def _default_grade(*_a, **_k):
        azure_calls["n"] += 1
        if grade_fn is not None:
            return await grade_fn()
        return [{
            "pronunciation_score": 88.0,
            "accuracy_score": 88.0,
            "fluency_score": 88.0,
            "completeness_score": 88.0,
            "short_summary": [],
            "raw_payload": {},
        }]

    def _default_refresh(**_k):
        refresh_calls["n"] += 1
        if refresh_fn is not None:
            return refresh_fn()
        return {"completed": True}

    monkeypatch.setattr(cp, "_grade_batches", _default_grade)
    monkeypatch.setattr(cp.quiz_service, "refresh_course_completion", _default_refresh)
    rec = cp.Recording(sentence_id="s1", data=b"audio-bytes", content_type="audio/webm")
    return azure_calls, refresh_calls, rec


def _stale_row(age: timedelta, status: str = "processing", **extra) -> dict:
    ts = _ts(datetime.now(timezone.utc) - age)
    row = {
        "id": "sub-1",
        "client_id": "cid-1",
        "user_id": "u1",
        "bank_id": "b1",
        "class_assignment_item_id": "item-1",
        "attempt_no": 1,
        "status": status,
        "updated_at": ts,
        "created_at": ts,
        "results": {},
        "pronunciation_score": None,
        "accuracy_score": None,
        "fluency_score": None,
        "completeness_score": None,
        "error_message": None,
    }
    row.update(extra)
    return row


def test_retry_at_4_min_409_and_6_min_completes_once(monkeypatch):
    # 4 minutes -> still 409, 0 Azure calls
    db4 = _FakeDB([_stale_row(timedelta(minutes=4))])
    azure4, refresh4, rec = _setup(monkeypatch, db4)
    with pytest.raises(cp.CoursePronunciationError) as exc:
        asyncio.run(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[rec]))
    assert exc.value.status_code == 409
    assert azure4["n"] == 0
    assert refresh4["n"] == 0

    # 6 minutes -> claims and grades, Azure called exactly once
    db6 = _FakeDB([_stale_row(timedelta(minutes=6))])
    azure6, refresh6, rec = _setup(monkeypatch, db6)
    out = asyncio.run(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[rec]))
    assert out["status"] == "completed"
    assert out["pronunciation_score"] == 88.0
    assert out["course"] == {"completed": True}
    assert azure6["n"] == 1
    assert refresh6["n"] == 1


def test_get_state_reports_abandoned_without_db_write(monkeypatch):
    row = _stale_row(timedelta(minutes=6))
    db = _FakeDB([row])
    _setup(monkeypatch, db)
    state = cp.get_state(user_id="u1", bank_id="b1")
    assert state["latest_attempt"]["status"] == "failed"
    assert state["latest_attempt"]["error_message"] == cp.ABANDONED_MESSAGE
    # No DB write on GET and stored row remains processing.
    assert all(op[0] == "select" for op in db.ops)
    assert db.rows[0]["status"] == "processing"


def test_azure_error_and_failed_write_error_still_raises_502(monkeypatch):
    db = _FakeDB([_stale_row(timedelta(minutes=6))])
    db.fail_on_failed_write = True

    async def _boom():
        raise RuntimeError("azure down")

    _setup(monkeypatch, db, grade_fn=_boom)
    with pytest.raises(cp.CoursePronunciationError) as exc:
        asyncio.run(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[
            cp.Recording(sentence_id="s1", data=b"x", content_type="audio/webm")
        ]))
    assert exc.value.status_code == 502


def test_two_concurrent_retries_call_azure_once(monkeypatch):
    db = _FakeDB([_stale_row(timedelta(minutes=6))])
    release = asyncio.Event()
    started = asyncio.Event()

    async def _slow_grade():
        started.set()
        await release.wait()
        return [{
            "pronunciation_score": 88.0,
            "accuracy_score": 88.0,
            "fluency_score": 88.0,
            "completeness_score": 88.0,
            "short_summary": [],
            "raw_payload": {},
        }]

    azure, _refresh, rec = _setup(monkeypatch, db, grade_fn=_slow_grade)

    async def _run():
        t1 = asyncio.create_task(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[rec]))
        await started.wait()
        t2 = asyncio.create_task(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[rec]))
        r2 = await asyncio.gather(t2, return_exceptions=True)
        release.set()
        r1 = await asyncio.gather(t1, return_exceptions=True)
        return r1[0], r2[0]

    r1, r2 = asyncio.run(asyncio.wait_for(_run(), 15))
    oks = [r for r in (r1, r2) if isinstance(r, dict)]
    errs = [r for r in (r1, r2) if isinstance(r, cp.CoursePronunciationError)]
    assert len(oks) == 1 and oks[0]["status"] == "completed"
    assert len(errs) == 1 and errs[0].status_code == 409
    assert azure["n"] == 1


def test_two_tabs_reading_the_same_abandoned_row_claim_it_once(monkeypatch):
    """Both tabs read the abandoned row before either claims it: only the
    ``updated_at`` compare-and-set can stop the second Azure run."""
    db = _FakeDB([_stale_row(timedelta(minutes=6))])

    async def _slow_grade():
        await asyncio.sleep(0.2)
        return [{
            "pronunciation_score": 88.0,
            "accuracy_score": 88.0,
            "fluency_score": 88.0,
            "completeness_score": 88.0,
            "short_summary": [],
            "raw_payload": {},
        }]

    azure, _refresh, rec = _setup(monkeypatch, db, grade_fn=_slow_grade)
    real_read = cp._existing_by_client
    both_read = threading.Barrier(2)
    reads = iter(range(100))

    def _read_together(client_id, user_id):
        row = real_read(client_id, user_id)
        if next(reads) < 2:
            both_read.wait(timeout=5)
        return row

    monkeypatch.setattr(cp, "_existing_by_client", _read_together)

    async def _run():
        return await asyncio.gather(
            *(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[rec]) for _ in range(2)),
            return_exceptions=True,
        )

    results = asyncio.run(asyncio.wait_for(_run(), 15))
    done = [r for r in results if isinstance(r, dict)]
    refused = [r for r in results if isinstance(r, cp.CoursePronunciationError)]
    assert len(done) == 1 and done[0]["status"] == "completed"
    assert [r.status_code for r in refused] == [409]
    assert azure["n"] == 1


def test_late_old_run_completion_does_not_overwrite_new_completed_and_refreshes_completion(monkeypatch):
    db = _FakeDB([_stale_row(timedelta(minutes=6))])
    old_started = asyncio.Event()
    release_old = asyncio.Event()
    call_idx = {"n": 0}

    async def _grade():
        call_idx["n"] += 1
        if call_idx["n"] == 1:
            old_started.set()
            await release_old.wait()
            return [{"pronunciation_score": 55.0, "accuracy_score": 55.0, "fluency_score": 55.0, "completeness_score": 55.0, "short_summary": [], "raw_payload": {}}]
        return [{"pronunciation_score": 91.0, "accuracy_score": 91.0, "fluency_score": 91.0, "completeness_score": 91.0, "short_summary": [], "raw_payload": {}}]

    _azure, refresh, rec = _setup(monkeypatch, db, grade_fn=_grade)

    async def _run():
        t_old = asyncio.create_task(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[rec]))
        await old_started.wait()
        # Simulate new run claiming and completing while old run was stalled.
        db.rows[0]["status"] = "completed"
        db.rows[0]["pronunciation_score"] = 91.0
        db.rows[0]["updated_at"] = "2026-12-25T10:09:00.999999+00:00"
        release_old.set()
        return await t_old

    out = asyncio.run(asyncio.wait_for(_run(), 15))
    assert out["status"] == "completed"
    assert out["pronunciation_score"] == 91.0
    assert db.rows[0]["pronunciation_score"] == 91.0
    assert out["course"] == {"completed": True}
    assert refresh["n"] == 1


def test_late_old_run_completion_while_new_run_processing_returns_409_no_failed_write(monkeypatch):
    db = _FakeDB([_stale_row(timedelta(minutes=6))])
    old_started = asyncio.Event()
    release_old = asyncio.Event()

    async def _grade():
        old_started.set()
        await release_old.wait()
        return [{"pronunciation_score": 55.0, "accuracy_score": 55.0, "fluency_score": 55.0, "completeness_score": 55.0, "short_summary": [], "raw_payload": {}}]

    _setup(monkeypatch, db, grade_fn=_grade)

    async def _run():
        t_old = asyncio.create_task(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[
            cp.Recording(sentence_id="s1", data=b"x", content_type="audio/webm")
        ]))
        await old_started.wait()
        # New run has claimed the row and is still processing with a newer server updated_at.
        new_ts = "2026-12-25T10:09:00.777777+00:00"
        db.rows[0]["status"] = "processing"
        db.rows[0]["updated_at"] = new_ts
        release_old.set()
        with pytest.raises(cp.CoursePronunciationError) as exc:
            await t_old
        assert exc.value.status_code == 409
        assert db.rows[0]["status"] == "processing"
        assert db.rows[0]["updated_at"] == new_ts

    asyncio.run(asyncio.wait_for(_run(), 15))


def test_late_old_run_failure_does_not_overwrite_new_processing_or_completed(monkeypatch):
    for new_status in ("processing", "completed"):
        db = _FakeDB([_stale_row(timedelta(minutes=6))])
        old_started = asyncio.Event()
        release_old = asyncio.Event()

        async def _grade():
            old_started.set()
            await release_old.wait()
            raise RuntimeError("azure timed out late")

        _setup(monkeypatch, db, grade_fn=_grade)

        async def _run():
            t_old = asyncio.create_task(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[
                cp.Recording(sentence_id="s1", data=b"x", content_type="audio/webm")
            ]))
            await old_started.wait()
            new_ts = "2026-12-25T10:09:59.555555+00:00"
            db.rows[0]["status"] = new_status
            db.rows[0]["pronunciation_score"] = 95.0 if new_status == "completed" else None
            db.rows[0]["updated_at"] = new_ts
            release_old.set()
            with pytest.raises(cp.CoursePronunciationError) as exc:
                await t_old
            assert exc.value.status_code == 502
            assert db.rows[0]["status"] == new_status
            assert db.rows[0]["updated_at"] == new_ts

        asyncio.run(asyncio.wait_for(_run(), 15))


def test_retry_after_completed_refreshes_course_completion_with_zero_azure_calls(monkeypatch):
    # Success refresh
    db = _FakeDB([_stale_row(timedelta(minutes=1), status="completed", pronunciation_score=87.0)])
    azure, refresh, rec = _setup(monkeypatch, db)
    out = asyncio.run(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[rec]))
    assert out["status"] == "completed"
    assert out["course"] == {"completed": True}
    assert azure["n"] == 0
    assert refresh["n"] == 1

    # Failed refresh -> completion_pending=True, still returns completed
    def _fail_refresh():
        raise RuntimeError("completion DB down")

    db2 = _FakeDB([_stale_row(timedelta(minutes=1), status="completed", pronunciation_score=87.0)])
    azure2, refresh2, rec2 = _setup(monkeypatch, db2, refresh_fn=_fail_refresh)
    out2 = asyncio.run(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[rec2]))
    assert out2["status"] == "completed"
    assert out2["completion_pending"] is True
    assert azure2["n"] == 0
    assert refresh2["n"] == 1


def test_completed_and_failed_cas_use_server_returned_updated_at(monkeypatch):
    # Capture exact eq("updated_at", ...) used in final update.
    db = _FakeDB([_stale_row(timedelta(minutes=6))])
    _setup(monkeypatch, db)
    out = asyncio.run(cp.submit(user_id="u1", bank_id="b1", client_id="cid-1", recordings=[
        cp.Recording(sentence_id="s1", data=b"x", content_type="audio/webm")
    ]))
    assert out["status"] == "completed"
    updates = [op for op in db.ops if op[0] == "update"]
    assert len(updates) == 2
    claim_op, finish_op = updates
    claimed_server_ts = db.server_timestamps[0]
    assert claim_op[3]["updated_at"] != claimed_server_ts
    finish_filters = dict(finish_op[2])
    assert finish_filters["status"] == "processing"
    assert finish_filters["updated_at"] == claimed_server_ts
