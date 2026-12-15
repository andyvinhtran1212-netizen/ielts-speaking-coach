"""D-208 / RD-REIMPORT-GAP-1: Safe Reading re-import & submit guards (step 1)."""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta, timezone
from io import BytesIO
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException, UploadFile

from routers import admin_reading as ar
from routers import reading_student as rs
from services import mock_correction_service, mock_exam_service, mock_paper_policy


def _iso(dt: datetime) -> str:
    return dt.isoformat()


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.filters: list[tuple[str, str, object]] = []
        self.payload = None

    def select(self, *_args, **_kwargs):
        self.op = "select"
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

    def limit(self, *_args):
        return self

    def order(self, *_args, **_kwargs):
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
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
            hit = [dict(r) for r in rows if self._matches(r)]
            return SimpleNamespace(data=hit, count=len(hit))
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
    assert exc.value.detail == "Đề đang được cập nhật. Các câu trả lời của bạn đã được lưu. Hãy nộp lại sau ít phút."
    assert db.rows["reading_test_attempts"][0]["status"] == "in_progress"
    assert db.writes("reading_test_attempts") == []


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
        asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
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

    out = asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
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

    out = asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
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

    out = asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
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

    out = asyncio.run(ar._commit_l3_parsed(parsed, True, {"id": "admin-1"}))
    assert out["dry_run"] is True
    assert out["validation_errors"] == []


# ── 3. Restore on insert failure (/import-bundle & /import) ───────────────────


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
        asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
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
            asyncio.run(ar._commit_l3_parsed(parsed, False, {"id": "admin-1"}))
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
    monkeypatch.setattr(ar, "build_reading_passage_payload", lambda _p, s: {"slug": s})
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
