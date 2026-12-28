"""Mục 1123 — a stamped paper is graded before its sitting is finalised."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from services import mock_exam_service as svc
from tests.test_mock_collect_resume_1123 import _exam, _FakeDB, _iso

NOW = datetime(2026, 12, 26, 12, 0, 0, tzinfo=timezone.utc)
LISTENING = svc._SECTION_ATTEMPT["listening"]
READING = svc._SECTION_ATTEMPT["reading"]


def _sitting(sid: str, *, status: str = "lrw_in_progress", age: int = 300) -> dict:
    stamp = _iso(NOW - timedelta(seconds=age))
    return {
        "id": sid, "mock_exam_id": "e1", "status": status,
        "updated_at": stamp,
        svc._SUBMITTED_COL["listening"]: stamp, LISTENING[0]: f"L-{sid}",
        svc._SUBMITTED_COL["reading"]: stamp, READING[0]: f"R-{sid}",
    }


class _World:
    """The database rule this protects: only a live sitting accepts a grade."""

    def __init__(self, monkeypatch, sittings: list[dict], ungraded: set[str]):
        self.events: list[tuple[str, str]] = []
        self.grade_error: Exception | None = None
        self.sittings = {s["id"]: s for s in sittings}
        self.db = _FakeDB({
            "mock_exams": [_exam("e1", active="reading", collected="reading", updated_at=NOW)],
            "mock_exam_sittings": sittings,
            "mock_exam_reviews": [],
            LISTENING[1]: [self._attempt(f"L-{s['id']}", ungraded) for s in sittings],
            READING[1]: [self._attempt(f"R-{s['id']}", ungraded) for s in sittings],
        })
        monkeypatch.setattr(svc, "supabase_admin", self.db)
        monkeypatch.setattr(svc, "_now", lambda: NOW)
        monkeypatch.setattr(svc, "get_published_exam_by_id", lambda _e: {"id": "e1"})
        monkeypatch.setattr(svc, "_sitting_sections", lambda *_a: ["listening", "reading"])
        monkeypatch.setattr(svc, "_speaking_required", lambda *_a: False)
        monkeypatch.setattr(svc, "_reconcile_terminal",
                            lambda sid, _exam: self.events.append(("finalise", sid)))
        monkeypatch.setattr(svc, "_grade_and_finalize_listening", lambda a: self._grade(LISTENING[1], a))
        monkeypatch.setattr(svc, "_grade_and_finalize_reading", lambda a: self._grade(READING[1], a))

    @staticmethod
    def _attempt(aid: str, ungraded: set[str]) -> dict:
        return {"id": aid, "status": "in_progress" if aid in ungraded else "submitted"}

    def _grade(self, table: str, aid: str) -> None:
        self.events.append(("grade", aid))
        if self.grade_error:
            raise self.grade_error
        if self.sittings[aid[2:]]["status"] not in ("registered", "lrw_in_progress"):
            raise RuntimeError("mock_paper_policy: invalid_resume")
        next(r for r in self.db.tables[table] if r["id"] == aid)["status"] = "submitted"


@pytest.mark.parametrize("paper", ["L-s1", "R-s1"])
def test_an_ungraded_paper_is_graded_before_the_sitting_is_finalised(monkeypatch, paper):
    w = _World(monkeypatch, [_sitting("s1")], {paper})
    assert svc.reconcile_stalled_sittings("e1") == {"repaired": 1}
    assert w.events == [("grade", paper), ("finalise", "s1")]


def test_a_fresh_stamp_waits_and_does_not_hold_back_another_learner(monkeypatch):
    w = _World(monkeypatch, [_sitting("s1", age=5), _sitting("s2")], {"R-s1"})
    assert svc.reconcile_stalled_sittings("e1") == {"repaired": 1}
    assert w.events == [("finalise", "s2")]
    assert w.sittings["s1"]["status"] == "lrw_in_progress"


def test_a_failed_grade_keeps_the_sitting_live_for_the_next_run(monkeypatch):
    w = _World(monkeypatch, [_sitting("s1")], {"R-s1"})
    w.grade_error = RuntimeError("db blip")
    assert svc.reconcile_stalled_sittings("e1") == {"repaired": 0}
    assert w.sittings["s1"]["status"] == "lrw_in_progress"

    w.grade_error = None
    assert svc.reconcile_stalled_sittings("e1") == {"repaired": 1}
    assert w.events[-2:] == [("grade", "R-s1"), ("finalise", "s1")]


def test_an_attempt_read_that_fails_is_not_taken_as_graded(monkeypatch):
    w = _World(monkeypatch, [_sitting("s1")], {"R-s1"})
    w.db.fail_once[READING[1]] = RuntimeError("read blip")
    assert svc.reconcile_stalled_sittings("e1") == {"repaired": 0}
    assert w.events == []
    assert svc.reconcile_stalled_sittings("e1") == {"repaired": 1}


def test_a_finalised_sitting_cannot_block_the_class(monkeypatch):
    w = _World(monkeypatch, [_sitting("s1", status="all_submitted"), _sitting("s2")],
               {"R-s1", "R-s2"})
    assert svc._grade_collected_ungraded_attempts("e1", "reading") == 0
    assert w.events == [("grade", "R-s2")]
