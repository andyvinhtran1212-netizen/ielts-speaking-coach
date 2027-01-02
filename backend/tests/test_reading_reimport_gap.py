"""D-208 / RD-REIMPORT-GAP-1: Safe Reading re-import & submit guards (step 1)."""

from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, UploadFile

from routers import admin_reading as ar
from routers import reading_student as rs
from services import mock_correction_service, mock_exam_service, mock_paper_policy
from explanation_rows_fake import paper_without_explanations  # noqa: F401


def _iso(dt: datetime) -> str:
    return dt.isoformat()


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.filters: list[tuple[str, str, object]] = []
        self.payload = None
        self.select_cols: list[str] | None = None
        self.order_col: str | None = None
        self.order_desc = False
        self.range_bounds: tuple[int, int] | None = None
        self.limit_val: int | None = None
        self.conflict_cols: list[str] = []

    def select(self, cols: str = "*", **_kwargs):
        self.op = "select"
        raw = str(cols or "*").strip()
        self.select_cols = (
            [c.strip() for c in raw.split(",") if c.strip()]
            if raw and raw != "*"
            else None
        )
        return self

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self.filters.append(("in", col, list(vals)))
        return self

    def is_(self, col: str, val):
        self.filters.append(("eq", col, None if val == "null" else val))
        return self

    def gt(self, col: str, val):
        self.filters.append(("gt", col, val))
        return self

    def limit(self, n: int):
        self.limit_val = n
        return self

    def order(self, col: str, desc: bool = False, **_kwargs):
        self.order_col = col
        self.order_desc = desc
        return self

    def range(self, start: int, end: int):
        self.range_bounds = (start, end)
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def upsert(self, payload, on_conflict: str = ""):
        self.op = "upsert"
        self.payload = payload
        self.conflict_cols = [c.strip() for c in on_conflict.split(",") if c.strip()]
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def delete(self):
        self.op = "delete"
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self.filters:
            cur = row.get(col)
            if op == "eq" and cur != val:
                return False
            if op == "in" and cur not in val:
                return False
            if op == "gt" and (cur is None or str(cur) <= str(val)):
                return False
        return True

    def execute(self):
        rows = self.db.rows.setdefault(self.table, [])
        self.db.ops.append((self.table, self.op))
        if self.op == "select":
            matched = [r for r in rows if self._matches(r)]
            if self.order_col:
                matched.sort(key=lambda r: str(r.get(self.order_col) or ""), reverse=self.order_desc)
            if self.range_bounds is not None:
                start, end = self.range_bounds
                matched = matched[start:end + 1]
            if self.limit_val is not None:
                matched = matched[:self.limit_val]
            if self.select_cols is not None:
                hit = [{c: r[c] for c in self.select_cols if c in r} for r in matched]
            else:
                hit = [dict(r) for r in matched]
            return SimpleNamespace(data=hit, count=len(hit))
        if self.op == "upsert":
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            upserted = []
            for item in items:
                row = dict(item)
                if self.table == "reading_attempt_answers":
                    qn = row.get("q_num")
                    if not isinstance(qn, int) or qn < 1 or qn > 40:
                        raise RuntimeError(f"23514 reading_attempt_answers q_num check failed: {qn!r}")
                existing = next(
                    (
                        r
                        for r in rows
                        if self.conflict_cols and all(r.get(c) == row.get(c) for c in self.conflict_cols)
                    ),
                    None,
                )
                if existing is not None:
                    existing.update(row)
                    upserted.append(dict(existing))
                else:
                    rows.append(row)
                    upserted.append(dict(row))
            return SimpleNamespace(data=upserted, count=len(upserted))
        if self.op == "insert":
            self.db.insert_calls[self.table] = self.db.insert_calls.get(self.table, 0) + 1
            call_num = self.db.insert_calls[self.table]
            if call_num in self.db.fail_insert_calls.get(self.table, set()):
                raise RuntimeError(f"simulated insert failure on {self.table} call #{call_num}")
            items = self.payload if isinstance(self.payload, list) else [self.payload]
            inserted = []
            for item in items:
                row = dict(item)
                row.setdefault("id", f"{self.table}-{len(rows) + 1}")
                rows.append(row)
                inserted.append(dict(row))
            return SimpleNamespace(data=inserted, count=len(inserted))
        if self.op == "update":
            updated = []
            for row in rows:
                if self._matches(row):
                    row.update(self.payload)
                    updated.append(dict(row))
            return SimpleNamespace(data=updated, count=len(updated))
        if self.op == "delete":
            self.db.rows[self.table] = [r for r in rows if not self._matches(r)]
            return SimpleNamespace(data=[], count=None)
        return SimpleNamespace(data=[], count=None)


class _FakeDB:
    def __init__(self, rows=None, fail_insert_calls=None):
        self.rows = {k: [dict(r) for r in v] for k, v in (rows or {}).items()}
        self.ops: list[tuple[str, str]] = []
        self.insert_calls: dict[str, int] = {}
        self.fail_insert_calls = {
            k: set(v) for k, v in (fail_insert_calls or {}).items()
        }

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def writes(self, table: str) -> list[str]:
        return [op for t, op in self.ops if t == table and op != "select"]


def _wire_submit(monkeypatch, db: _FakeDB, attempt: dict, test_row: dict, *, frozen_key=None):
    monkeypatch.setattr(rs, "supabase_admin", db)
    monkeypatch.setattr(rs, "_fetch_attempt_owned", lambda *_a: dict(attempt))
    monkeypatch.setattr(rs, "bind_owned_attempt", lambda *_a: None)
    monkeypatch.setattr(rs, "require_resume_active", lambda *_a: None)
    monkeypatch.setattr(
        "services.class_archive_service.require_class_attempt_accepts_work",
        lambda *_a, **_k: None,
    )
    monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", lambda *_a, **_k: None)
    monkeypatch.setattr(mock_paper_policy, "load_marking_snapshot", lambda *_a, **_k: None)
    monkeypatch.setattr(mock_paper_policy, "frozen_answer_key", lambda *_a, **_k: frozen_key)
    monkeypatch.setattr(
        mock_correction_service,
        "apply_scoring_overrides",
        lambda _skill, _tid, key, **_k: key,
    )
    monkeypatch.setattr(mock_correction_service, "capture_required_envelope", lambda *_a, **_k: None)
    monkeypatch.setattr(mock_correction_service, "finalize_item_observations", lambda *_a, **_k: True)
    monkeypatch.setattr(mock_exam_service, "is_sealed", lambda *_a, **_k: False)
    monkeypatch.setitem(db.rows, "reading_tests", [dict(test_row)])


def _q_row(passage_id: str, q_num: int, answer: str = "TRUE", q_id: str | None = None) -> dict:
    row = {
        "q_num": q_num,
        "question_type": "true_false_not_given",
        "prompt": f"Prompt {q_num}",
        "payload": {},
        "answer": {"answer": answer},
        "skill_tag": "detail",
        "explanation": None,
        "passage_id": passage_id,
    }
    if q_id is not None:
        row["id"] = q_id
    return row


# ── 1. Submit 503 guard ───────────────────────────────────────────────────────


def test_submit_grades_normally_when_all_passages_have_questions(monkeypatch):
    now = datetime.now(timezone.utc)
    attempt = {
        "id": "att-1",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=5)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
        "sitting_id": None,
    }
    test_row = {"id": "test-uuid-1", "test_id": "CAM-1", "time_limit_minutes": 60, "module": "academic"}
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [
            {"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1},
            {"id": "p2", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 2},
        ],
        "reading_questions": [_q_row("p1", 1, "TRUE"), _q_row("p2", 2, "FALSE")],
        "reading_attempt_answers": [
            {"attempt_id": "att-1", "q_num": 1, "user_answer": "TRUE"},
            {"attempt_id": "att-1", "q_num": 2, "user_answer": "FALSE"},
        ],
    })
    _wire_submit(monkeypatch, db, attempt, test_row)

    out = rs._submit_reading_test_attempt_sync("att-1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["score"] == 2
    assert db.rows["reading_test_attempts"][0]["status"] == "submitted"


def test_submit_returns_503_and_keeps_in_progress_when_any_l3_passage_has_zero_questions(monkeypatch):
    now = datetime.now(timezone.utc)
    attempt = {
        "id": "att-1",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=5)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
        "sitting_id": None,
    }
    test_row = {"id": "test-uuid-1", "test_id": "CAM-1", "time_limit_minutes": 60, "module": "academic"}
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [
            {"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1},
            {"id": "p2", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 2},
        ],
        "reading_questions": [_q_row("p1", 1, "TRUE")],
    })
    _wire_submit(monkeypatch, db, attempt, test_row)

    with pytest.raises(HTTPException) as exc:
        rs._submit_reading_test_attempt_sync("att-1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert exc.value.status_code == 503
    assert exc.value.detail == {
        "error_code": "reading_reimport_in_progress",
        "message": (
            "Đề đang được cập nhật nên chưa thể chấm bài lúc này. "
            "Các đáp án đã đồng bộ trước đó vẫn được giữ nguyên; "
            "nếu bạn vừa sửa đáp án chưa kịp lưu, hãy giữ nguyên trang và nộp lại sau ít phút."
        ),
    }
    assert db.rows["reading_test_attempts"][0]["status"] == "in_progress"
    assert db.writes("reading_test_attempts") == []
    assert db.writes("reading_attempt_answers") == []


def test_submit_returns_503_when_answer_key_is_empty(monkeypatch):
    now = datetime.now(timezone.utc)
    attempt = {
        "id": "att-1",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=5)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
        "sitting_id": None,
    }
    test_row = {"id": "test-uuid-1", "test_id": "CAM-1", "time_limit_minutes": 60, "module": "academic"}
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [{"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1}],
        "reading_questions": [_q_row("p1", 1, "TRUE")],
    })
    _wire_submit(monkeypatch, db, attempt, test_row)
    monkeypatch.setattr(mock_correction_service, "apply_scoring_overrides", lambda *_a, **_k: [])

    with pytest.raises(HTTPException) as exc:
        rs._submit_reading_test_attempt_sync("att-1", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert exc.value.status_code == 503
    assert db.rows["reading_test_attempts"][0]["status"] == "in_progress"


def test_submit_skips_live_key_checks_when_frozen_answer_key_present(monkeypatch):
    now = datetime.now(timezone.utc)
    attempt = {
        "id": "att-frozen",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=5)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
        "sitting_id": "sit-1",
    }
    test_row = {"id": "test-uuid-1", "test_id": "CAM-1", "time_limit_minutes": 60, "module": "academic"}
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [{"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1}],
        "reading_questions": [],
        "reading_attempt_answers": [{"attempt_id": "att-frozen", "q_num": 1, "user_answer": "TRUE"}],
    })
    frozen = [{
        "q_num": 1,
        "question_type": "true_false_not_given",
        "answer": "TRUE",
        "alternatives": [],
        "skill_tag": "detail",
        "explanation": None,
        "passage_order": 1,
    }]
    _wire_submit(monkeypatch, db, attempt, test_row, frozen_key=frozen)

    out = rs._submit_reading_test_attempt_sync("att-frozen", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["score"] == 1
    assert db.rows["reading_test_attempts"][0]["status"] == "submitted"


def test_submit_allows_non_empty_key_even_when_len_differs_from_total_questions(monkeypatch):
    now = datetime.now(timezone.utc)
    attempt = {
        "id": "att-mismatch",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=5)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
        "sitting_id": None,
    }
    test_row = {
        "id": "test-uuid-1",
        "test_id": "CAM-1",
        "time_limit_minutes": 60,
        "total_questions": 40,
        "module": "academic",
    }
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [{"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1}],
        "reading_questions": [_q_row("p1", 1, "TRUE")],
        "reading_attempt_answers": [{"attempt_id": "att-mismatch", "q_num": 1, "user_answer": "TRUE"}],
    })
    _wire_submit(monkeypatch, db, attempt, test_row)

    out = rs._submit_reading_test_attempt_sync("att-mismatch", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["score"] == 1
    assert out["max_score"] == 1
    assert db.rows["reading_test_attempts"][0]["status"] == "submitted"


def test_submit_retry_after_503_succeeds_within_hard_deadline(monkeypatch):
    now = datetime.now(timezone.utc)
    # Within time_limit + _SUBMIT_GRACE_SECONDS (60m + 5m): 62m elapsed.
    attempt = {
        "id": "att-retry",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=62)),
        "resume_expires_at": _iso(now + timedelta(hours=22)),
        "sitting_id": None,
    }
    test_row = {"id": "test-uuid-1", "test_id": "CAM-1", "time_limit_minutes": 60, "module": "academic"}
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [{"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1}],
        "reading_questions": [],
        "reading_attempt_answers": [{"attempt_id": "att-retry", "q_num": 1, "user_answer": "TRUE"}],
    })
    _wire_submit(monkeypatch, db, attempt, test_row)

    with pytest.raises(HTTPException) as exc:
        rs._submit_reading_test_attempt_sync("att-retry", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert exc.value.status_code == 503
    assert db.rows["reading_test_attempts"][0]["status"] == "in_progress"

    # Re-import finishes inserting questions; retry submit now grades fully.
    db.rows["reading_questions"].append(_q_row("p1", 1, "TRUE"))
    out = rs._submit_reading_test_attempt_sync("att-retry", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["score"] == 1
    assert db.rows["reading_test_attempts"][0]["status"] == "submitted"


def test_submit_503_does_not_overwrite_newer_saved_answer(monkeypatch):
    now = datetime.now(timezone.utc)
    attempt = {
        "id": "att-newer",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=10)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
        "sitting_id": None,
        "submitted_at": None,
    }
    test_row = {"id": "test-uuid-1", "test_id": "CAM-1", "time_limit_minutes": 60, "module": "academic"}
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [{"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1}],
        "reading_questions": [],
        "reading_attempt_answers": [
            {"attempt_id": "att-newer", "q_num": 1, "user_answer": "TRUE"},
        ],
    })
    _wire_submit(monkeypatch, db, attempt, test_row)

    # Stale submit body carries an older value for q_num=1 plus extra/out-of-range answers.
    with pytest.raises(HTTPException) as exc:
        rs._submit_reading_test_attempt_sync(
            "att-newer",
            rs._SubmitRequest(answers=[
                rs._SubmitAnswerItem(q_num=1, user_answer="FALSE"),
                rs._SubmitAnswerItem(q_num=2, user_answer="NOT GIVEN"),
                rs._SubmitAnswerItem(q_num=41, user_answer="EXTRA"),
            ]),
            {"id": "u1"},
            None,
        )
    assert exc.value.status_code == 503
    assert exc.value.detail == {
        "error_code": rs._REIMPORT_IN_PROGRESS_CODE,
        "message": rs._REIMPORT_IN_PROGRESS_DETAIL,
    }
    assert db.rows["reading_test_attempts"][0]["status"] == "in_progress"
    assert db.rows["reading_test_attempts"][0]["submitted_at"] is None
    assert db.writes("reading_attempt_answers") == []
    assert db.writes("reading_test_attempts") == []
    assert [
        (r["q_num"], r["user_answer"]) for r in db.rows["reading_attempt_answers"]
    ] == [(1, "TRUE")]

    # After re-import completes and page reloads (empty submit body), retry grades newer saved "TRUE".
    db.rows["reading_questions"].append(_q_row("p1", 1, "TRUE"))
    out = rs._submit_reading_test_attempt_sync("att-newer", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["score"] == 1
    assert out["max_score"] == 1
    assert db.rows["reading_test_attempts"][0]["status"] == "submitted"


def test_submit_503_does_not_resurrect_explicitly_cleared_answer(monkeypatch):
    now = datetime.now(timezone.utc)
    attempt = {
        "id": "att-cleared",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=10)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
        "sitting_id": None,
        "submitted_at": None,
    }
    test_row = {"id": "test-uuid-1", "test_id": "CAM-1", "time_limit_minutes": 60, "module": "academic"}
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [{"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1}],
        "reading_questions": [],
        "reading_attempt_answers": [
            {"attempt_id": "att-cleared", "q_num": 1, "user_answer": "TRUE"},
            {"attempt_id": "att-cleared", "q_num": 2, "user_answer": ""},
        ],
    })
    _wire_submit(monkeypatch, db, attempt, test_row)

    # Stale submit body sends an old non-empty value for explicitly cleared q_num=2.
    with pytest.raises(HTTPException) as exc:
        rs._submit_reading_test_attempt_sync(
            "att-cleared",
            rs._SubmitRequest(answers=[
                rs._SubmitAnswerItem(q_num=2, user_answer="OLD_VAL"),
            ]),
            {"id": "u1"},
            None,
        )
    assert exc.value.status_code == 503
    assert exc.value.detail == {
        "error_code": rs._REIMPORT_IN_PROGRESS_CODE,
        "message": rs._REIMPORT_IN_PROGRESS_DETAIL,
    }
    assert db.rows["reading_test_attempts"][0]["status"] == "in_progress"
    assert db.writes("reading_attempt_answers") == []
    assert db.writes("reading_test_attempts") == []
    assert [
        (r["q_num"], r["user_answer"]) for r in db.rows["reading_attempt_answers"]
    ] == [(1, "TRUE"), (2, "")]

    # After re-import completes (with q2 key = "OLD_VAL"), retry grades cleared "" (not resurrected "OLD_VAL").
    db.rows["reading_questions"].extend([
        _q_row("p1", 1, "TRUE"),
        _q_row("p1", 2, "OLD_VAL"),
    ])
    out = rs._submit_reading_test_attempt_sync("att-cleared", rs._SubmitRequest(answers=[]), {"id": "u1"}, None)
    assert out["score"] == 1
    assert out["max_score"] == 2
    details_by_q = {d["q_num"]: d for d in out["per_question"]}
    assert details_by_q[1]["user_answer"] == "TRUE"
    assert details_by_q[1]["correct"] is True
    assert details_by_q[2]["user_answer"] == ""
    assert details_by_q[2]["correct"] is False
    assert db.rows["reading_test_attempts"][0]["status"] == "submitted"


def test_submit_http_503_preserves_structured_vietnamese_message_through_safe_detail(monkeypatch):
    from fastapi.testclient import TestClient
    import main

    now = datetime.now(timezone.utc)
    attempt = {
        "id": "att-http-503",
        "test_id": "test-uuid-1",
        "status": "in_progress",
        "started_at": _iso(now - timedelta(minutes=10)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
        "sitting_id": None,
        "submitted_at": None,
    }
    test_row = {"id": "test-uuid-1", "test_id": "CAM-1", "time_limit_minutes": 60, "module": "academic"}
    db = _FakeDB({
        "reading_test_attempts": [attempt],
        "reading_passages": [{"id": "p1", "test_id": "test-uuid-1", "library": "l3_test", "passage_order": 1}],
        "reading_questions": [],
        "reading_attempt_answers": [
            {"attempt_id": "att-http-503", "q_num": 1, "user_answer": "TRUE"},
        ],
    })
    _wire_submit(monkeypatch, db, attempt, test_row)
    monkeypatch.setattr(rs, "_optional_auth", AsyncMock(return_value={"id": "u1"}))
    monkeypatch.setattr(rs, "_attempt_write_keys", AsyncMock(return_value=("attempt:att-http-503",)))

    async def _no_lifespan():
        return None

    monkeypatch.setattr(main, "startup_event", _no_lifespan)
    monkeypatch.setattr(main, "shutdown_event", _no_lifespan)
    main._handled_5xx_log_windows.clear()
    main._handled_5xx_log_global_window[:] = [float("-inf"), 0, False]
    error_log_rows: list[dict] = []
    monkeypatch.setattr(main, "_insert_error_log_safely", error_log_rows.append)

    with TestClient(main.app, raise_server_exceptions=False) as client:
        resp = client.post(
            "/api/reading/test/attempts/att-http-503/submit",
            json={"answers": [{"q_num": 1, "user_answer": "FALSE"}]},
        )
        # The row is written by a background thread after the response is sent.
        deadline = time.monotonic() + 5
        while not error_log_rows and time.monotonic() < deadline:
            time.sleep(0.01)
    assert resp.status_code == 503
    assert resp.json()["detail"] == {
        "error_code": "reading_reimport_in_progress",
        "message": rs._REIMPORT_IN_PROGRESS_DETAIL,
    }
    # Expected 503 re-import gate logs at warning (not error) and performs 0 learner-data writes.
    assert len(error_log_rows) == 1
    assert error_log_rows[0]["level"] == "warning"
    assert error_log_rows[0]["extra"]["error_code"] == "reading_reimport_in_progress"
    assert db.writes("reading_attempt_answers") == []
    assert db.writes("reading_test_attempts") == []
    assert db.rows["reading_attempt_answers"][0]["user_answer"] == "TRUE"


# ── 2. Re-import 409 guard ────────────────────────────────────────────────────


def _wire_admin_l3(monkeypatch, db: _FakeDB, slugs=("p1",), test_id="CAM-1"):
    parsed = SimpleNamespace(test_id=test_id, as_preview=lambda: {}, time_limit_minutes_explicit=True)
    plan = {
        "test_row": {"test_id": test_id, "title": "Test", "time_limit_minutes": 60},
        "passage_rows": [{"slug": s, "title": s, "library": "l3_test"} for s in slugs],
        "passage_questions": [(s, [_q_row(s, 1)]) for s in slugs],
    }
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "validate_reading_test", lambda _p: [])
    monkeypatch.setattr(ar, "build_reading_test_payloads", lambda _p: plan)
    monkeypatch.setattr(ar, "_snapshot_question_images", lambda _pid: {})
    return parsed


def test_l3_reimport_blocked_with_409_when_active_attempt_exists(monkeypatch):
    now = datetime.now(timezone.utc)
    db = _FakeDB({
        "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
        "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [_q_row("p1-id", 1, q_id="q-orig-1")],
        "reading_test_attempts": [{
            "id": "a1",
            "test_id": "t1",
            "status": "in_progress",
            "sitting_id": None,
            "started_at": _iso(now - timedelta(minutes=10)),
            "resume_expires_at": _iso(now + timedelta(hours=23)),
        }],
    })
    parsed = _wire_admin_l3(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}, audience="exam_only"))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Đề đang có 1 người làm, hãy nhập lại sau."
    assert db.writes("reading_tests") == []
    assert db.writes("reading_passages") == []
    assert db.writes("reading_questions") == []


def test_l3_reimport_allowed_for_expired_attempt(monkeypatch):
    now = datetime.now(timezone.utc)
    db = _FakeDB({
        "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
        "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [_q_row("p1-id", 1, q_id="q-orig-1")],
        "reading_test_attempts": [{
            "id": "a-expired",
            "test_id": "t1",
            "status": "in_progress",
            "sitting_id": None,
            "started_at": _iso(now - timedelta(hours=25)),
            "resume_expires_at": _iso(now - timedelta(hours=1)),
        }],
    })
    parsed = _wire_admin_l3(monkeypatch, db)

    out = asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}, audience="exam_only"))
    assert out["action"] == "updated"


def test_l3_reimport_allowed_when_within_24h_ttl_but_past_time_limit_plus_grace(monkeypatch):
    now = datetime.now(timezone.utc)
    # 60m test + 5m grace = 65m; 70m elapsed => submit deadline passed, though 24h TTL still open.
    db = _FakeDB({
        "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
        "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [_q_row("p1-id", 1, q_id="q-orig-1")],
        "reading_test_attempts": [{
            "id": "a-stale",
            "test_id": "t1",
            "status": "in_progress",
            "sitting_id": None,
            "started_at": _iso(now - timedelta(minutes=70)),
            "resume_expires_at": _iso(now + timedelta(hours=22)),
        }],
    })
    parsed = _wire_admin_l3(monkeypatch, db)

    out = asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}, audience="exam_only"))
    assert out["action"] == "updated"


def test_l3_reimport_allowed_when_only_mock_sitting_attempt_is_in_progress(monkeypatch):
    now = datetime.now(timezone.utc)
    db = _FakeDB({
        "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
        "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [_q_row("p1-id", 1, q_id="q-orig-1")],
        "reading_test_attempts": [{
            "id": "a-mock",
            "test_id": "t1",
            "status": "in_progress",
            "sitting_id": "sitting-uuid-1",
            "started_at": _iso(now - timedelta(minutes=10)),
            "resume_expires_at": _iso(now + timedelta(hours=23)),
        }],
    })
    parsed = _wire_admin_l3(monkeypatch, db)

    out = asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}, audience="exam_only"))
    assert out["action"] == "updated"


def test_l3_dry_run_not_blocked_by_active_attempt(monkeypatch):
    now = datetime.now(timezone.utc)
    db = _FakeDB({
        "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
        "reading_test_attempts": [{
            "id": "a1",
            "test_id": "t1",
            "status": "in_progress",
            "sitting_id": None,
            "started_at": _iso(now - timedelta(minutes=10)),
            "resume_expires_at": _iso(now + timedelta(hours=23)),
        }],
    })
    parsed = _wire_admin_l3(monkeypatch, db)

    out = asyncio.run(ar._commit_l3_parsed(parsed, True, {"id": "admin-1"}, audience="exam_only"))
    assert out["dry_run"] is True
    assert out["validation_errors"] == []


def test_l3_reimport_blocked_when_active_attempt_is_past_first_page(monkeypatch):
    now = datetime.now(timezone.utc)
    over_deadline_rows = [
        {
            "id": f"a-over-{i:04d}",
            "test_id": "t1",
            "status": "in_progress",
            "sitting_id": None,
            "started_at": _iso(now - timedelta(minutes=70)),
            "resume_expires_at": _iso(now + timedelta(hours=22)),
        }
        for i in range(1005)
    ]
    active_page2_row = {
        "id": "z-active-page2",
        "test_id": "t1",
        "status": "in_progress",
        "sitting_id": None,
        "started_at": _iso(now - timedelta(minutes=5)),
        "resume_expires_at": _iso(now + timedelta(hours=23)),
    }
    db = _FakeDB({
        "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
        "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [_q_row("p1-id", 1, q_id="q-orig-1")],
        "reading_test_attempts": [*over_deadline_rows, active_page2_row],
    })
    parsed = _wire_admin_l3(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}, audience="exam_only"))
    assert exc.value.status_code == 409
    assert exc.value.detail == "Đề đang có 1 người làm, hãy nhập lại sau."


# ── 3. Restore on insert failure (/import-bundle & /import) ───────────────────


def test_l3_reimport_preserves_template_images_in_single_read_and_restores_full_rows(monkeypatch):
    old_q1 = _q_row("p1-id", 1, "TRUE", q_id="keep-img-1")
    old_q1["payload"] = {"template": {"kind": "diagram_completion", "image_storage_path": "img/d1.png"}}

    # (a) Successful re-import reads reading_questions ONCE per passage and preserves image_* keys.
    db_ok = _FakeDB({
        "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
        "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [old_q1],
    })
    parsed_ok = SimpleNamespace(test_id="CAM-1", as_preview=lambda: {}, time_limit_minutes_explicit=True)
    plan_ok = {
        "test_row": {"test_id": "CAM-1", "title": "Test", "time_limit_minutes": 60},
        "passage_rows": [{"slug": "p1", "title": "p1", "library": "l3_test"}],
        "passage_questions": [("p1", [{"q_num": 1, "payload": {"template": {"kind": "diagram_completion"}}}])],
    }
    monkeypatch.setattr(ar, "supabase_admin", db_ok)
    monkeypatch.setattr(ar, "validate_reading_test", lambda _p: [])
    monkeypatch.setattr(ar, "build_reading_test_payloads", lambda _p: plan_ok)

    out = asyncio.run(ar._commit_l3_parsed(parsed_ok, False, {"id": "admin-1"}, audience="exam_only"))
    assert out["action"] == "updated"
    rq_selects = [op for t, op in db_ok.ops if t == "reading_questions" and op == "select"]
    assert len(rq_selects) == 1
    assert db_ok.rows["reading_questions"][0]["payload"]["template"]["image_storage_path"] == "img/d1.png"

    # (b) Failed insert restores full row (id + nested payload.template.image_*).
    db_fail = _FakeDB(
        rows={
            "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
            "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
            "reading_questions": [old_q1],
        },
        fail_insert_calls={"reading_questions": {1}},
    )
    monkeypatch.setattr(ar, "supabase_admin", db_fail)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(parsed_ok, False, {"id": "admin-1"}, audience="exam_only"))
    assert exc.value.status_code == 500
    assert db_fail.rows["reading_questions"] == [old_q1]


def test_l3_import_restores_previous_questions_with_original_ids_on_insert_error(monkeypatch):
    old_q1 = _q_row("p1-id", 1, "TRUE", q_id="keep-id-1")
    old_q2 = _q_row("p1-id", 2, "FALSE", q_id="keep-id-2")
    db = _FakeDB(
        rows={
            "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
            "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
            "reading_questions": [old_q1, old_q2],
        },
        fail_insert_calls={"reading_questions": {1}},
    )
    parsed = _wire_admin_l3(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}, audience="exam_only"))
    assert exc.value.status_code == 500
    assert [r["id"] for r in db.rows["reading_questions"]] == ["keep-id-1", "keep-id-2"]


def test_l3_import_logs_error_when_restore_also_fails(monkeypatch, caplog):
    old_q1 = _q_row("p1-id", 1, "TRUE", q_id="keep-id-1")
    db = _FakeDB(
        rows={
            "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
            "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
            "reading_questions": [old_q1],
        },
        fail_insert_calls={"reading_questions": {1, 2}},
    )
    parsed = _wire_admin_l3(monkeypatch, db)

    with caplog.at_level(logging.ERROR):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}, audience="exam_only"))
    assert exc.value.status_code == 500
    error_messages = [rec.getMessage() for rec in caplog.records if rec.levelno >= logging.ERROR]
    assert any("CAM-1" in msg and "p1-id" in msg for msg in error_messages)


def _wire_l1_import(monkeypatch, db: _FakeDB, slug="solo"):
    parsed = SimpleNamespace(
        slug=slug,
        title="Solo",
        questions=[SimpleNamespace(q_num=1)],
        image_url=None,
        as_preview=lambda: {},
    )
    monkeypatch.setattr(ar, "supabase_admin", db)
    monkeypatch.setattr(ar, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    monkeypatch.setattr(ar, "_split_frontmatter", lambda _t: ({"content_type": "reading_passage_l1"}, ""))
    monkeypatch.setattr(ar, "parse_reading_passage", lambda _t: parsed)
    monkeypatch.setattr(ar, "validate_reading_passage", lambda _p: [])
    monkeypatch.setattr(ar, "build_reading_passage_payload", lambda _p, s, **_kw: {"slug": s})
    monkeypatch.setattr(
        ar,
        "build_reading_question_payloads",
        lambda qs, pid: [_q_row(pid, q.q_num) for q in qs],
    )
    return UploadFile(BytesIO(b"---\ncontent_type: reading_passage_l1\n---\n"), filename="a.md")


def test_l1_import_restores_previous_questions_with_original_ids_on_insert_error(monkeypatch):
    old_q1 = _q_row("p-l1", 1, "TRUE", q_id="l1-keep-1")
    db = _FakeDB(
        rows={
            "reading_passages": [{"id": "p-l1", "slug": "solo", "test_id": None}],
            "reading_questions": [old_q1],
        },
        fail_insert_calls={"reading_questions": {1}},
    )
    upload = _wire_l1_import(monkeypatch, db)

    with pytest.raises(HTTPException) as exc:
        asyncio.run(ar.import_reading_content(upload, False, "auth"))
    assert exc.value.status_code == 500
    assert [r["id"] for r in db.rows["reading_questions"]] == ["l1-keep-1"]


def test_l1_import_logs_error_when_restore_also_fails(monkeypatch, caplog):
    old_q1 = _q_row("p-l1", 1, "TRUE", q_id="l1-keep-1")
    db = _FakeDB(
        rows={
            "reading_passages": [{"id": "p-l1", "slug": "solo", "test_id": None}],
            "reading_questions": [old_q1],
        },
        fail_insert_calls={"reading_questions": {1, 2}},
    )
    upload = _wire_l1_import(monkeypatch, db)

    with caplog.at_level(logging.ERROR):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(ar.import_reading_content(upload, False, "auth"))
    assert exc.value.status_code == 500
    error_messages = [rec.getMessage() for rec in caplog.records if rec.levelno >= logging.ERROR]
    assert any("p-l1" in msg for msg in error_messages)


def test_l3_reimport_preserves_only_image_template_keys_by_q_num(monkeypatch):
    old_q1 = {
        **_q_row("p1-id", 1, q_id="q-old-1"),
        "payload": {
            "prompt": "Old diagram prompt",
            "template": {
                "image_storage_path": "reading/diagrams/p1-q1.png",
                "image_size_bytes": 4096,
                "image_format": "png",
                "image_source": "manual_upload",
                "image_uploaded_at": "2026-12-01T00:00:00+00:00",
                "image_uploaded_by": "admin-9",
                "summary_text": "stale non-image key",
            },
        },
    }
    old_q2 = _q_row("p1-id", 2, q_id="q-old-2")
    db = _FakeDB({
        "reading_tests": [{"id": "t1", "test_id": "CAM-1", "time_limit_minutes": 60}],
        "reading_passages": [{"id": "p1-id", "slug": "p1", "test_id": "t1", "library": "l3_test"}],
        "reading_questions": [old_q1, old_q2],
    })
    parsed = _wire_admin_l3(monkeypatch, db, slugs=("p1",))
    # Override plan to emit fresh Q1 + Q2 payloads without uploaded image keys
    monkeypatch.setattr(
        ar,
        "build_reading_test_payloads",
        lambda _p: {
            "test_row": {"test_id": "CAM-1", "title": "Test", "time_limit_minutes": 60},
            "passage_rows": [{"slug": "p1", "title": "p1", "library": "l3_test"}],
            "passage_questions": [
                (
                    "p1",
                    [
                        {"q_num": 1, "question_type": "diagram", "payload": {"prompt": "Updated"}},
                        {"q_num": 2, "question_type": "tfng", "payload": {"prompt": "Q2"}},
                    ],
                )
            ],
        },
    )

    out = asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}, audience="exam_only"))
    assert out["action"] == "updated"

    inserted = {r["q_num"]: r for r in db.rows["reading_questions"]}
    assert set(inserted.keys()) == {1, 2}
    q1_template = inserted[1]["payload"]["template"]
    assert q1_template["image_storage_path"] == "reading/diagrams/p1-q1.png"
    assert q1_template["image_uploaded_by"] == "admin-9"
    assert set(q1_template.keys()) == set(ar._IMAGE_TEMPLATE_KEYS)
    assert "summary_text" not in q1_template
    assert "template" not in inserted[2]["payload"]
