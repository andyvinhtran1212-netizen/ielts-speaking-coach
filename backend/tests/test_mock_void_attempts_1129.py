"""Unit tests for 1129 / D-1464: voiding a mock sitting closes in-progress L/R attempts.

Covers every branch of `void_sitting` and `close_attempts_of_voided_sittings`
against the shared in-memory `FakeDB` (including pagination >1,000 rows,
chunking >100 sitting IDs, conditional `status='in_progress'`, and failure
isolation). Live PG16 tests of `fn_mock_paper_policy` and concurrent learner
writes still run on Linux/PG16.
"""
from datetime import datetime, timedelta, timezone
import logging

import pytest

from services import mock_exam_assignment_service as assign_svc
from services import mock_exam_service as svc
from tests.test_mock_exam_workflow import FakeSupabase as FakeDB


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _install_db(monkeypatch, db: FakeDB) -> None:
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(assign_svc, "supabase_admin", db)


def test_void_sitting_closes_reading_and_listening_by_sitting_id_including_unlinked(monkeypatch):
    """Ca 1 & 2 (unit): filters by sitting_id, keeps submitted, leaves others untouched."""
    now = datetime.now(timezone.utc)
    future = _iso(now + timedelta(hours=2))
    db = FakeDB()
    db.tables["mock_exam_sittings"] = [
        {
            "id": "sit-void",
            "mock_exam_id": "exam-1",
            "user_id": "u-1",
            "status": "lrw_in_progress",
            # Attempt pointers intentionally NULL to prove we filter by sitting_id
            "reading_attempt_id": None,
            "listening_attempt_id": None,
            "integrity": {},
        },
        {
            "id": "sit-other",
            "mock_exam_id": "exam-1",
            "user_id": "u-2",
            "status": "lrw_in_progress",
            "integrity": {},
        },
    ]
    db.tables["reading_test_attempts"] = [
        {"id": "r-unlinked", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": future},
        {"id": "r-other", "sitting_id": "sit-other", "status": "in_progress", "resume_expires_at": future},
        {"id": "r-self", "sitting_id": None, "status": "in_progress", "resume_expires_at": future},
    ]
    db.tables["listening_test_attempts"] = [
        {"id": "l-submitted", "sitting_id": "sit-void", "status": "submitted", "resume_expires_at": future},
        {"id": "l-unlinked", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": future},
        {"id": "l-other", "sitting_id": "sit-other", "status": "in_progress", "resume_expires_at": future},
    ]
    _install_db(monkeypatch, db)

    result = svc.void_sitting("sit-void", "admin-1", reason="lỗi máy")
    assert result["status"] == "void"
    assert "attempts_left_open" not in result
    assert result["integrity"]["voided_by"] == "admin-1"
    assert result["integrity"]["void_reason"] == "lỗi máy"

    reading = {r["id"]: r["status"] for r in db.tables["reading_test_attempts"]}
    listening = {r["id"]: r["status"] for r in db.tables["listening_test_attempts"]}
    assert reading == {
        "r-unlinked": "abandoned",
        "r-other": "in_progress",
        "r-self": "in_progress",
    }
    assert listening == {
        "l-submitted": "submitted",
        "l-unlinked": "abandoned",
        "l-other": "in_progress",
    }


def test_void_sitting_submitted_listening_in_progress_reading(monkeypatch):
    """Ca 2: submitted Listening stays submitted; in_progress Reading becomes abandoned."""
    db = FakeDB()
    db.tables["mock_exam_sittings"] = [
        {
            "id": "sit-1",
            "mock_exam_id": "exam-1",
            "user_id": "u-1",
            "status": "lrw_in_progress",
            "listening_attempt_id": "l-1",
            "reading_attempt_id": "r-1",
            "integrity": {},
        },
    ]
    db.tables["listening_test_attempts"] = [
        {"id": "l-1", "sitting_id": "sit-1", "status": "submitted"},
    ]
    db.tables["reading_test_attempts"] = [
        {"id": "r-1", "sitting_id": "sit-1", "status": "in_progress"},
    ]
    _install_db(monkeypatch, db)

    svc.void_sitting("sit-1", "admin-1", reason="đổi đề")
    assert db.tables["listening_test_attempts"][0]["status"] == "submitted"
    assert db.tables["reading_test_attempts"][0]["status"] == "abandoned"


def test_void_sitting_refused_does_not_touch_attempts(monkeypatch):
    """Ca 3: released sitting (or RPC refusal on race) never abandons any attempt."""
    db = FakeDB()
    db.tables["mock_exam_sittings"] = [
        {"id": "sit-rel", "status": "released", "integrity": {}},
        {"id": "sit-race", "status": "lrw_in_progress", "integrity": {}},
    ]
    db.tables["reading_test_attempts"] = [
        {"id": "r-rel", "sitting_id": "sit-rel", "status": "in_progress"},
        {"id": "r-race", "sitting_id": "sit-race", "status": "in_progress"},
    ]
    db.tables["listening_test_attempts"] = [
        {"id": "l-rel", "sitting_id": "sit-rel", "status": "in_progress"},
        {"id": "l-race", "sitting_id": "sit-race", "status": "in_progress"},
    ]
    _install_db(monkeypatch, db)

    with pytest.raises(svc.SittingConflictError):
        svc.void_sitting("sit-rel", "admin-1", reason="nhầm")

    orig_rpc = db.rpc

    def _refuse_rpc(name, params):
        if name == "fn_void_sitting":
            db.tables["mock_exam_sittings"][1]["status"] = "released"
            return type("R", (), {"execute": lambda self: type("D", (), {"data": None})()})()
        return orig_rpc(name, params)

    monkeypatch.setattr(db, "rpc", _refuse_rpc)
    with pytest.raises(svc.SittingConflictError):
        svc.void_sitting("sit-race", "admin-1", reason="nhầm")

    assert all(r["status"] == "in_progress" for r in db.tables["reading_test_attempts"])
    assert all(r["status"] == "in_progress" for r in db.tables["listening_test_attempts"])


def test_unassign_retake_closes_in_progress_attempts(monkeypatch):
    """Ca 4: removing a retake assignment voids open sitting and closes L/R attempts."""
    db = FakeDB()
    db.tables["mock_exam_assignments"] = [
        {"id": "a-1", "exam_id": "exam-1", "user_id": "u-1"},
    ]
    db.tables["mock_exam_sittings"] = [
        {"id": "sit-1", "mock_exam_id": "exam-1", "user_id": "u-1", "status": "lrw_in_progress", "integrity": {}},
    ]
    db.tables["reading_test_attempts"] = [
        {"id": "r-1", "sitting_id": "sit-1", "status": "in_progress"},
    ]
    db.tables["listening_test_attempts"] = [
        {"id": "l-1", "sitting_id": "sit-1", "status": "in_progress"},
    ]
    _install_db(monkeypatch, db)

    assign_svc.remove("exam-1", "u-1", admin_id="admin-1")
    assert db.tables["mock_exam_sittings"][0]["status"] == "void"
    assert db.tables["reading_test_attempts"][0]["status"] == "abandoned"
    assert db.tables["listening_test_attempts"][0]["status"] == "abandoned"


def test_void_sitting_logs_and_succeeds_when_attempt_close_fails_then_reaper_closes(monkeypatch, caplog):
    """Ca 5: DB failure closing attempts logs & does not fail void/unassign; reaper finishes cleanup."""
    now = datetime.now(timezone.utc)
    future = _iso(now + timedelta(hours=3))
    db = FakeDB()
    db.tables["mock_exam_assignments"] = [
        {"id": "a-1", "exam_id": "exam-1", "user_id": "u-1"},
    ]
    db.tables["mock_exam_sittings"] = [
        {"id": "sit-1", "mock_exam_id": "exam-1", "user_id": "u-1", "status": "lrw_in_progress", "integrity": {}},
    ]
    db.tables["reading_test_attempts"] = [
        {"id": "r-1", "sitting_id": "sit-1", "status": "in_progress", "resume_expires_at": future},
    ]
    db.tables["listening_test_attempts"] = [
        {"id": "l-1", "sitting_id": "sit-1", "status": "in_progress", "resume_expires_at": None},
    ]
    _install_db(monkeypatch, db)

    orig_table = db.table

    def _fail_reading_update(name):
        t = orig_table(name)
        if name == "reading_test_attempts":
            orig_exec = t.execute

            def _exec():
                if t.op == "update":
                    raise RuntimeError("transient db error on reading")
                return orig_exec()

            t.execute = _exec
        return t

    monkeypatch.setattr(db, "table", _fail_reading_update)
    with caplog.at_level(logging.ERROR):
        assign_svc.remove("exam-1", "u-1", admin_id="admin-1")

    sitting = db.tables["mock_exam_sittings"][0]
    assert sitting["status"] == "void"
    assert sitting["integrity"]["voided_by"] == "admin-1"
    assert "Gỡ khỏi danh sách" in sitting["integrity"]["void_reason"]
    assert "attempt abandon failed table=reading_test_attempts" in caplog.text
    # Reading failed transiently; Listening still got closed by void_sitting
    assert db.tables["reading_test_attempts"][0]["status"] == "in_progress"
    assert db.tables["listening_test_attempts"][0]["status"] == "abandoned"

    # Re-open Listening too (simulating both failing during void) and let the reaper close both.
    db.tables["listening_test_attempts"][0]["status"] = "in_progress"
    monkeypatch.setattr(db, "table", orig_table)

    summary = svc.close_attempts_of_voided_sittings()
    assert summary == {"closed": 2}
    assert db.tables["reading_test_attempts"][0]["status"] == "abandoned"
    assert db.tables["listening_test_attempts"][0]["status"] == "abandoned"


def test_close_attempts_of_voided_sittings_filters_and_isolates(monkeypatch):
    """Reaper leaves self-practice, active sittings, expired, and submitted rows untouched."""
    now = datetime.now(timezone.utc)
    future = _iso(now + timedelta(hours=1))
    past = _iso(now - timedelta(minutes=5))
    db = FakeDB()
    db.tables["mock_exam_sittings"] = [
        {"id": "sit-void", "status": "void"},
        {"id": "sit-live", "status": "lrw_in_progress"},
        {"id": "sit-rel", "status": "released"},
    ]
    db.tables["reading_test_attempts"] = [
        {"id": "r-void-future", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": future},
        {"id": "r-void-null", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": None},
        {"id": "r-void-expired", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": past},
        {"id": "r-void-submitted", "sitting_id": "sit-void", "status": "submitted", "resume_expires_at": future},
        {"id": "r-self", "sitting_id": None, "status": "in_progress", "resume_expires_at": future},
        {"id": "r-live", "sitting_id": "sit-live", "status": "in_progress", "resume_expires_at": future},
        {"id": "r-rel", "sitting_id": "sit-rel", "status": "in_progress", "resume_expires_at": future},
    ]
    db.tables["listening_test_attempts"] = [
        {"id": "l-void-future", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": future},
    ]
    _install_db(monkeypatch, db)

    summary = svc.close_attempts_of_voided_sittings()
    assert summary == {"closed": 3}

    reading = {r["id"]: r["status"] for r in db.tables["reading_test_attempts"]}
    assert reading == {
        "r-void-future": "abandoned",
        "r-void-null": "abandoned",
        "r-void-expired": "in_progress",
        "r-void-submitted": "submitted",
        "r-self": "in_progress",
        "r-live": "in_progress",
        "r-rel": "in_progress",
    }
    assert db.tables["listening_test_attempts"][0]["status"] == "abandoned"


def test_close_attempts_of_voided_sittings_paginates_past_1000_and_chunks_sitting_ids(monkeypatch):
    """Pagination (>1,000 rows) and sitting-id chunking (>100 IDs) must not drop tail rows."""
    now = datetime.now(timezone.utc)
    future = _iso(now + timedelta(hours=1))
    db = FakeDB()

    # 1,005 active reading attempts across 150 distinct sittings; the last sitting is voided.
    sittings = [{"id": f"sit-{i:04d}", "status": "lrw_in_progress"} for i in range(150)]
    sittings[-1]["status"] = "void"
    db.tables["mock_exam_sittings"] = sittings

    attempts = [
        {
            "id": f"r-{i:04d}",
            "sitting_id": f"sit-{i % 150:04d}",
            "status": "in_progress",
            "resume_expires_at": future,
        }
        for i in range(1004)
    ]
    # Put a voided-sitting row at the very end past row 1,000.
    attempts.append(
        {"id": "r-9999", "sitting_id": "sit-0149", "status": "in_progress", "resume_expires_at": future},
    )
    db.tables["reading_test_attempts"] = attempts
    db.tables["listening_test_attempts"] = []
    _install_db(monkeypatch, db)

    # Track chunk sizes passed to mock_exam_sittings.in_("id", ...)
    chunk_sizes: list[int] = []
    orig_table = db.table

    def _spy(name):
        t = orig_table(name)
        orig_in = t.in_

        def _in(field, values):
            if name == "mock_exam_sittings" and field == "id":
                chunk_sizes.append(len(values))
            return orig_in(field, values)

        t.in_ = _in
        return t

    monkeypatch.setattr(db, "table", _spy)
    summary = svc.close_attempts_of_voided_sittings()
    # sit-0149 appears at indices 149, 299, 449, 599, 749, 899, and r-9999 => 7 rows
    assert summary == {"closed": 7}
    assert max(chunk_sizes) <= svc._ID_CHUNK
    assert len(chunk_sizes) == 2
    assert all(
        r["status"] == ("abandoned" if r["sitting_id"] == "sit-0149" else "in_progress")
        for r in db.tables["reading_test_attempts"]
    )


def test_close_attempts_of_voided_sittings_table_failure_does_not_block_other_table(monkeypatch):
    """A lookup failure on reading_test_attempts must not stop listening_test_attempts cleanup."""
    now = datetime.now(timezone.utc)
    future = _iso(now + timedelta(hours=1))
    db = FakeDB()
    db.tables["mock_exam_sittings"] = [{"id": "sit-void", "status": "void"}]
    db.tables["reading_test_attempts"] = [
        {"id": "r-1", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": future},
    ]
    db.tables["listening_test_attempts"] = [
        {"id": "l-1", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": future},
    ]
    _install_db(monkeypatch, db)

    orig_table = db.table

    def _boom_reading(name):
        if name == "reading_test_attempts":
            raise RuntimeError("reading lookup failed")
        return orig_table(name)

    monkeypatch.setattr(db, "table", _boom_reading)
    summary = svc.close_attempts_of_voided_sittings()
    assert summary == {"closed": 1, "read_failed": True}
    assert db.tables["reading_test_attempts"][0]["status"] == "in_progress"
    assert db.tables["listening_test_attempts"][0]["status"] == "abandoned"


def test_close_attempts_conditional_update_skips_concurrently_submitted_row(monkeypatch):
    """If a student submits between SELECT and UPDATE, status must stay submitted."""
    now = datetime.now(timezone.utc)
    future = _iso(now + timedelta(hours=1))
    db = FakeDB()
    db.tables["mock_exam_sittings"] = [{"id": "sit-void", "status": "void"}]
    db.tables["reading_test_attempts"] = [
        {"id": "r-1", "sitting_id": "sit-void", "status": "in_progress", "resume_expires_at": future},
    ]
    db.tables["listening_test_attempts"] = []
    _install_db(monkeypatch, db)

    orig_table = db.table

    def _flip_before_update(name):
        t = orig_table(name)
        if name == "reading_test_attempts":
            orig_exec = t.execute

            def _exec():
                if t.op == "update":
                    db.tables["reading_test_attempts"][0]["status"] = "submitted"
                return orig_exec()

            t.execute = _exec
        return t

    monkeypatch.setattr(db, "table", _flip_before_update)
    summary = svc.close_attempts_of_voided_sittings()
    assert summary == {"closed": 0}
    assert db.tables["reading_test_attempts"][0]["status"] == "submitted"


def test_reap_expired_retake_sittings_runs_and_isolates_close_attempts(monkeypatch):
    """Reaper runs close_attempts_of_voided_sittings even with no retake exams and isolates failures."""
    calls: list[str] = []

    def _boom_close():
        calls.append("close")
        raise RuntimeError("close failed")

    monkeypatch.setattr(svc, "close_attempts_of_voided_sittings", _boom_close)
    monkeypatch.setattr(svc, "reconcile_stalled_sittings", lambda: calls.append("reconcile"))
    monkeypatch.setattr(svc, "retire_abandoned_sittings", lambda: calls.append("retire"))

    db = FakeDB()
    db.tables["mock_exams"] = []
    _install_db(monkeypatch, db)

    summary = svc.reap_expired_retake_sittings()
    assert summary == {"collected": 0, "sittings": 0}
    assert calls == ["close", "reconcile", "retire"]

    # Also verify read_failed path executes _done()
    calls.clear()

    def _fail_exams(name):
        raise RuntimeError("exam read failed")

    monkeypatch.setattr(db, "table", _fail_exams)
    summary2 = svc.reap_expired_retake_sittings()
    assert summary2 == {"collected": 0, "sittings": 0, "read_failed": True}
    assert calls == ["close", "reconcile", "retire"]
