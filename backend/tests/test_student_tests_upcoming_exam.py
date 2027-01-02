"""STUDENT-TESTS-UPCOMING-EXAM-1: /tests announces a scheduled exam and says when it was missed."""
from datetime import datetime, timedelta, timezone
from uuid import uuid4

import pytest

from models.student_tests import AssignedExamRow
from services import student_tests as stt
from tests.test_mock_exam_learner_audience import _audience, _learner_flag
from tests.test_mock_exam_workflow import _seed_exam, _seed_retake, fake_db, svc  # noqa: F401


def at(**delta):
    return (datetime.now(timezone.utc) + timedelta(**delta)).isoformat()


@pytest.fixture
def flag_on(monkeypatch):
    _learner_flag(monkeypatch, True)


def rows(db, user):
    out = stt.build_assigned_exams(db, str(user))
    for row in out:
        AssignedExamRow(**row)
    return out


def live(db, user, *, skills=None, selected=True, **exam):
    e = _seed_exam(db, is_open=exam.get("is_open", False))
    next(r for r in db.rows("mock_exams") if r["id"] == e["id"]).update(exam)
    _audience(db, e, user, skills=skills, selected=selected)
    return e


def self_paced(db, user, **window):
    e = _seed_retake(db, user, ["writing"])
    _audience(db, e, user, skills=["reading", "writing"], **window)
    return e


@pytest.mark.parametrize("exam,want", [
    ({"starts_at": at(days=1)}, "upcoming"),
    ({"starts_at": at(minutes=-20)}, "upcoming"),
    ({"starts_at": at(days=-2)}, None),
    ({"starts_at": None}, None),
    ({"starts_at": at(hours=-1), "active_section": "reading"}, None),
    ({"starts_at": at(hours=-4), "active_section": "done"}, "closed_missed"),
    ({"starts_at": at(hours=-4), "active_section": "done", "is_open": True}, "closed_missed"),
    ({"starts_at": at(days=-15), "active_section": "done"}, None),
])
def test_live_exam_before_and_after(fake_db, svc, flag_on, exam, want):
    user = uuid4()
    live(fake_db, user, **exam)
    got = rows(fake_db, user)
    assert [r["state"] for r in got] == ([want] if want else [])
    if want:
        assert got[0]["mode"] == "live" and got[0]["opens_at"] and got[0]["closes_at"] is None
        assert got[0]["href"] == "" and "MOCK-TEST-A" not in str(got[0])


@pytest.mark.parametrize("window,want", [
    ({"open_from": at(days=1), "open_until": at(days=2)}, "upcoming"),
    ({"open_from": at(days=-1), "open_until": at(days=1)}, "open"),
    ({"open_from": at(days=-3), "open_until": at(hours=-1)}, "closed_missed"),
    ({"open_from": at(days=-30), "open_until": at(days=-15)}, None),
])
def test_self_paced_exam_uses_the_learners_own_window(fake_db, svc, flag_on, window, want):
    user = uuid4()
    self_paced(fake_db, user, **window)
    got = rows(fake_db, user)
    assert [r["state"] for r in got] == ([want] if want else [])
    if want:
        assert got[0]["mode"] == "self_paced" and got[0]["opens_at"] and got[0]["closes_at"]
        assert got[0]["skills"] == ["reading", "writing"]
        assert got[0]["total_minutes"] == 120  # the two parts this learner sits, not the exam's 150


def test_only_the_named_learner_hears_about_it(fake_db, svc, flag_on):
    named, unselected = uuid4(), uuid4()
    e = live(fake_db, named, starts_at=at(days=1))
    _audience(fake_db, e, unselected, selected=False)
    assert len(rows(fake_db, named)) == 1
    assert rows(fake_db, unselected) == [] and rows(fake_db, uuid4()) == []


@pytest.mark.parametrize("status,want", [("lrw_submitted", ["submitted"]), ("void", [])])
def test_a_sitting_decides_whether_it_was_missed(fake_db, svc, flag_on, status, want):
    user = uuid4()
    e = live(fake_db, user, starts_at=at(hours=-4), active_section="done")
    fake_db.seed("mock_exam_sittings", {"id": str(uuid4()), "mock_exam_id": e["id"], "user_id": str(user),
                                        "status": status, "created_at": at(hours=-4)})
    assert [r["state"] for r in rows(fake_db, user)] == want


def test_voided_attempt_is_hidden_while_never_started_peer_still_sees_closed_missed(fake_db, svc, flag_on):
    """839 Nhánh 5 (kho 175): admin-cancelled sitting is hidden, never labelled missed;
    another learner who never started still sees closed_missed as in 796."""
    cancelled_user, never_started_user = uuid4(), uuid4()
    e = live(fake_db, cancelled_user, starts_at=at(hours=-4), active_section="done")
    _audience(fake_db, e, never_started_user)
    fake_db.seed("mock_exam_sittings", {"id": str(uuid4()), "mock_exam_id": e["id"],
                                        "user_id": str(cancelled_user), "status": "void",
                                        "created_at": at(hours=-4)})
    assert rows(fake_db, cancelled_user) == []
    assert [r["state"] for r in rows(fake_db, never_started_user)] == ["closed_missed"]


def _void(db, exam, user, **integrity):
    db.seed("mock_exam_sittings", {"id": str(uuid4()), "mock_exam_id": exam["id"], "user_id": str(user),
                                   "status": "void", "integrity": integrity, "created_at": at(hours=-4)})


def test_a_seat_the_system_retired_unsat_still_reads_as_missed(fake_db, svc, flag_on):
    """_retire_abandoned_sitting voids a rostered seat nobody ever used: that learner did miss it."""
    user = uuid4()
    e = live(fake_db, user, starts_at=at(hours=-4), active_section="done")
    _void(fake_db, e, user, voided_by="system")
    assert [r["state"] for r in rows(fake_db, user)] == ["closed_missed"]
    _void(fake_db, e, user, voided_by=str(uuid4()))
    assert rows(fake_db, user) == []


@pytest.mark.parametrize("make", [
    lambda db, user: live(db, user, starts_at=at(days=1)),
    lambda db, user: self_paced(db, user, open_from=at(days=1), open_until=at(days=2)),
])
def test_a_cancelled_attempt_does_not_hide_the_next_opening(fake_db, svc, flag_on, make):
    """An admin voids a sitting to grant another go: the new date must still be announced."""
    user = uuid4()
    _void(fake_db, make(fake_db, user), user, voided_by=str(uuid4()))
    assert [r["state"] for r in rows(fake_db, user)] == ["upcoming"]


def test_voided_attempt_check_propagates_db_error(fake_db, svc, flag_on, monkeypatch):
    user = uuid4()
    live(fake_db, user, starts_at=at(hours=-4), active_section="done")
    orig_table = fake_db.table

    def _boom_on_void(name):
        q = orig_table(name)
        if name == "mock_exam_sittings":
            orig_eq = q.eq
            state = {"saw_void": False}

            def _eq(col, val):
                if col == "status" and val == "void":
                    state["saw_void"] = True
                return orig_eq(col, val)

            orig_exec = q.execute

            def _exec():
                if state["saw_void"]:
                    raise RuntimeError("simulated void lookup error")
                return orig_exec()

            q.eq = _eq
            q.execute = _exec
        return q

    monkeypatch.setattr(fake_db, "table", _boom_on_void)
    with pytest.raises(RuntimeError, match="simulated void lookup error"):
        rows(fake_db, user)


def test_the_entry_page_is_unchanged(fake_db, svc, flag_on):
    user = uuid4()
    live(fake_db, user, starts_at=at(days=1))
    assert svc.list_open_exams(str(user)) == []


def test_flag_off_announces_nothing_and_never_names_starts_at(fake_db, svc, monkeypatch):
    _learner_flag(monkeypatch, False)
    user = uuid4()
    live(fake_db, user, starts_at=at(days=1))
    seen = []
    real = stt._tests_by_id
    monkeypatch.setattr(stt, "_tests_by_id", lambda sb, t, cols, ids: seen.append(cols) or real(sb, t, cols, ids))
    assert rows(fake_db, user) == []
    assert seen and all("starts_at" not in c for c in seen)
