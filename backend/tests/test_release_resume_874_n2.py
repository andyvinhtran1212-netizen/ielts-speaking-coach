"""Mục 874 (D-1111 · WORK-LEFT-HALF-DONE-2 · Nhánh 2) tests.

Covers resuming half-finished mock_review_workflow.release_results() (including
the staging finding: sitting.status='released' with sealed=True), preserving
original release metadata, void guard, writing approval gate, and concurrent
double-resume idempotency. Zero network, zero AI.
"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import patch
from uuid import UUID

import pytest

from services import essay_service, mock_exam_service, mock_review_workflow as mrw


ADMIN_ID = UUID("00000000-0000-4000-8000-000000000001")
OTHER_ADMIN_ID = UUID("00000000-0000-4000-8000-000000000002")
REVIEW_ID = UUID("00000000-0000-4000-8000-000000000010")
SITTING_ID = "00000000-0000-4000-8000-000000000020"
ESSAY_ID = "00000000-0000-4000-8000-000000000030"
ORIG_RELEASED_AT = "2026-12-20T08:00:00+00:00"


class _SimulatedCrash(BaseException):
    pass


class _FakeQuery:
    def __init__(self, db: "_KillDB", table: str) -> None:
        self.db = db
        self.table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []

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

    def neq(self, col, val):
        self._filters.append(("neq", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def limit(self, n):
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            rv = row.get(col)
            if op == "eq" and rv != val:
                return False
            if op == "neq" and rv == val:
                return False
            if op == "in" and rv not in val:
                return False
        return True

    def execute(self):
        rows = self.db.tables.setdefault(self.table, [])
        if self._op == "select":
            return SimpleNamespace(data=[dict(r) for r in rows if self._matches(r)])
        if self._op == "update":
            if self.db.killed:
                raise _SimulatedCrash("refused after kill")
            self.db.writes += 1
            out = []
            for r in rows:
                if self._matches(r):
                    r.update(self._payload)
                    out.append(dict(r))
            if self.db.kill_after_write is not None and self.db.writes == self.db.kill_after_write:
                self.db.killed = True
                raise _SimulatedCrash(f"crash after write #{self.db.writes}")
            return SimpleNamespace(data=out)
        return SimpleNamespace(data=[])


class _KillDB:
    def __init__(self, tables: dict[str, list[dict]], *, kill_after_write: int | None = None) -> None:
        self.tables = tables
        self.writes = 0
        self.kill_after_write = kill_after_write
        self.killed = False

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def revive(self) -> None:
        self.killed = False
        self.kill_after_write = None


def _base_tables(*, review_status="reviewed", sitting_status="lrw_submitted", sealed=True, essay_status="reviewed"):
    return {
        "mock_exam_reviews": [{
            "id": str(REVIEW_ID),
            "sitting_id": SITTING_ID,
            "claimed_by": str(ADMIN_ID),
            "status": review_status,
            "final_bands": {"writing": 7.0, "overall": 7.0},
            "released_at": ORIG_RELEASED_AT if review_status == "released" else None,
            "released_by": str(ADMIN_ID) if review_status == "released" else None,
            "release_channel": "in_app" if review_status == "released" else None,
            "delivered_at": ORIG_RELEASED_AT if review_status == "released" else None,
        }],
        "mock_exam_sittings": [{
            "id": SITTING_ID,
            "mock_exam_id": "exam-1",
            "status": sitting_status,
            "sealed": sealed,
            "essay_task1_id": ESSAY_ID,
            "essay_task2_id": None,
        }],
        # Writing only: release checks the exam's Listening/Reading papers first.
        "mock_exams": [{"id": "exam-1", "listening_test_id": None, "reading_test_id": None}],
        "writing_essays": [{
            "id": ESSAY_ID,
            "status": essay_status,
        }],
    }


def _deliver_factory(db: _KillDB, delivered_calls: list[str]):
    def _deliver(essay_id: str) -> bool:
        for e in db.tables["writing_essays"]:
            if e["id"] == essay_id and e["status"] == "reviewed":
                e["status"] = "delivered"
                delivered_calls.append(essay_id)
                return True
        return False
    return _deliver


def test_kill_after_review_release_then_retry_resumes_and_preserves_metadata():
    db = _KillDB(_base_tables(), kill_after_write=1)
    delivered = []
    with patch.object(mrw, "supabase_admin", db), \
         patch.object(mock_exam_service, "supabase_admin", db), \
         patch.object(mrw, "_writing_pending_tasks", lambda *_: []), \
         patch.object(mock_exam_service, "get_sitting", lambda sid: db.tables["mock_exam_sittings"][0]), \
         patch.object(essay_service, "deliver_reviewed_essay", _deliver_factory(db, delivered)):
        with pytest.raises(_SimulatedCrash):
            mrw.release_results(REVIEW_ID, ADMIN_ID, channel="in_app")
        first_at = db.tables["mock_exam_reviews"][0]["released_at"]
        assert db.tables["mock_exam_reviews"][0]["status"] == "released"
        assert db.tables["mock_exam_sittings"][0]["sealed"] is True
        assert db.tables["writing_essays"][0]["status"] == "reviewed"

        db.revive()
        res = mrw.release_results(REVIEW_ID, ADMIN_ID, channel="email")
    assert res["released_at"] == first_at
    assert res["released_by"] == str(ADMIN_ID)
    assert res["release_channel"] == "in_app"  # preserved from first release
    assert db.tables["mock_exam_sittings"][0]["status"] == "released"
    assert db.tables["mock_exam_sittings"][0]["sealed"] is False
    assert db.tables["writing_essays"][0]["status"] == "delivered"
    assert delivered == [ESSAY_ID]


def test_released_sitting_still_sealed_is_unsealed_on_retry():
    """Staging finding (874.md:68): status='released' with sealed=True must unseal on retry."""
    db = _KillDB(_base_tables(review_status="released", sitting_status="released", sealed=True, essay_status="delivered"))
    delivered = []
    with patch.object(mrw, "supabase_admin", db), \
         patch.object(mrw, "_writing_pending_tasks", lambda *_: []), \
         patch.object(mock_exam_service, "get_sitting", lambda sid: db.tables["mock_exam_sittings"][0]), \
         patch.object(essay_service, "deliver_reviewed_essay", _deliver_factory(db, delivered)):
        res = mrw.release_results(REVIEW_ID, ADMIN_ID, channel="in_app")
    assert res["released_at"] == ORIG_RELEASED_AT
    assert db.tables["mock_exam_sittings"][0]["sealed"] is False
    assert delivered == []


def test_already_fully_released_returns_409():
    db = _KillDB(_base_tables(review_status="released", sitting_status="released", sealed=False, essay_status="delivered"))
    with patch.object(mrw, "supabase_admin", db), \
         patch.object(mrw, "_writing_pending_tasks", lambda *_: []), \
         patch.object(mock_exam_service, "get_sitting", lambda sid: db.tables["mock_exam_sittings"][0]):
        with pytest.raises(mrw.ConflictError):
            mrw.release_results(REVIEW_ID, ADMIN_ID, channel="in_app")


def test_resume_delivers_remaining_writing_and_double_click_is_idempotent():
    db = _KillDB(_base_tables(review_status="released", sitting_status="released", sealed=False, essay_status="reviewed"))
    delivered = []
    with patch.object(mrw, "supabase_admin", db), \
         patch.object(mrw, "_writing_pending_tasks", lambda *_: []), \
         patch.object(mock_exam_service, "get_sitting", lambda sid: db.tables["mock_exam_sittings"][0]), \
         patch.object(essay_service, "deliver_reviewed_essay", _deliver_factory(db, delivered)):
        mrw.release_results(REVIEW_ID, ADMIN_ID, channel="in_app")
        with pytest.raises(mrw.ConflictError):
            mrw.release_results(REVIEW_ID, ADMIN_ID, channel="in_app")
    assert delivered == [ESSAY_ID]


def test_resume_refuses_voided_sitting_and_other_admin_and_pending_writing():
    # Voided sitting
    db_void = _KillDB(_base_tables(review_status="released", sitting_status="void", sealed=True))
    with patch.object(mrw, "supabase_admin", db_void), \
         patch.object(mock_exam_service, "get_sitting", lambda sid: db_void.tables["mock_exam_sittings"][0]):
        with pytest.raises(mrw.ConflictError, match="huỷ"):
            mrw.release_results(REVIEW_ID, ADMIN_ID, channel="in_app")

    # Different admin
    db_other = _KillDB(_base_tables(review_status="released", sitting_status="lrw_submitted", sealed=True))
    with patch.object(mrw, "supabase_admin", db_other), \
         patch.object(mrw, "_writing_pending_tasks", lambda *_: []), \
         patch.object(mock_exam_service, "get_sitting", lambda sid: db_other.tables["mock_exam_sittings"][0]):
        with pytest.raises(PermissionError):
            mrw.release_results(REVIEW_ID, OTHER_ADMIN_ID, channel="in_app")

    # Pending Writing essay
    db_pend = _KillDB(_base_tables(review_status="released", sitting_status="lrw_submitted", sealed=True, essay_status="pending"))
    with patch.object(mrw, "supabase_admin", db_pend), \
         patch.object(mrw, "_writing_pending_tasks", lambda *_: ["task1"]), \
         patch.object(mock_exam_service, "get_sitting", lambda sid: db_pend.tables["mock_exam_sittings"][0]):
        with pytest.raises(mrw.ConflictError, match="task1"):
            mrw.release_results(REVIEW_ID, ADMIN_ID, channel="in_app")


@pytest.mark.parametrize(
    ("review_status", "sitting_status", "sealed", "essay_status", "incomplete"),
    [
        ("released", "lrw_submitted", True, "reviewed", True),
        ("released", "released", True, "delivered", True),
        ("released", "released", False, "reviewed", True),
        ("released", "released", False, "delivered", False),
        ("released", "void", True, "reviewed", False),
        ("reviewed", "lrw_submitted", True, "reviewed", False),
    ],
)
def test_admin_sees_and_bulk_release_finishes_a_half_finished_release(
    review_status, sitting_status, sealed, essay_status, incomplete,
):
    db = _KillDB(_base_tables(review_status=review_status, sitting_status=sitting_status,
                              sealed=sealed, essay_status=essay_status))
    review, sitting = db.tables["mock_exam_reviews"][0], db.tables["mock_exam_sittings"][0]
    sitting.update(user_id=None, mock_exam_id="exam-1")
    delivered = []
    with patch.object(mrw, "supabase_admin", db), \
         patch.object(mrw, "_writing_pending_tasks", lambda *_: []), \
         patch.object(mrw, "_strip_unreviewed_writing_drafts", lambda rows, *_: rows), \
         patch.object(mrw, "resolve_display_names", lambda *_: {}), \
         patch.object(mock_exam_service, "get_sitting", lambda sid: sitting), \
         patch.object(essay_service, "deliver_reviewed_essay", _deliver_factory(db, delivered)):
        assert mrw.release_incomplete(review, sitting) is incomplete
        assert [r["release_incomplete"] for r in mrw.roster("exam-1")] == (
            [] if sitting_status == "void" else [incomplete]
        )
        if review_status == "released" and sitting_status != "void":
            out = mrw.bulk_release_sittings([SITTING_ID], ADMIN_ID)
            if incomplete:
                assert out == {"released": [SITTING_ID], "skipped": []}
            else:
                assert out["released"] == [] and out["skipped"][0]["reason"] == "Đã công bố trước đó."
            assert mrw.release_incomplete(review, sitting) is False
            assert review["released_at"] == ORIG_RELEASED_AT
