"""Item 417 (ADMIN-TODO-MOCK-AND-CARE-ROWS-1, D-451): two rows of Việc cần làm
that used to say "chưa có" now count real sources.

* ``speaking_mock_pending`` runs the real ``speaking_mock_queue.pending_items``
  rule over the in-memory fake of ``test_admin_speaking_mock_queue``.
* ``care_due_today`` runs ``learner_care_notes.open_due_by`` over the same
  fake, with ``lte`` added. Care notes are admin only (Q16 b), so a teacher
  gets ``unavailable`` and the table is not read.

Names are made up; no network call.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from services import (
    learner_care_notes,
    speaking_mock_queue,
    staff_attention,
    test_data_visibility,
)
from tests.test_admin_speaking_mock_queue import _DB, _Q, NOW, _exam, _sitting, ago

THRESHOLDS = {"speaking_mock_hours": 48}


class _CareQ(_Q):
    def lte(self, col, val):
        return self._add(lambda r: r.get(col) is not None and str(r.get(col)) <= str(val))


class _CareDB(_DB):
    def table(self, name):
        return _CareQ(self, name)


class _MissingTable(Exception):
    code = "PGRST205"


def _note(id_, due_on, *, student="s-1", user=None, done=False, deleted=False):
    return {"id": id_, "student_id": student, "user_id": user, "due_on": due_on,
            "done_at": "2026-11-20T00:00:00+00:00" if done else None,
            "deleted_at": "2026-11-20T00:00:00+00:00" if deleted else None}


@pytest.fixture
def db(monkeypatch):
    d = _CareDB(
        mock_exams=[_exam("e1"), _exam("e2", cohort="c2"), _exam("e3", speaking={})],
        mock_exam_sittings=[],
        mock_exam_reviews=[],
        cohorts=[{"id": "c1", "name": "Lớp A"}, {"id": "c2", "name": "Lớp B"}],
        users=[{"id": "u1", "display_name": "An"}, {"id": "u2", "display_name": "Bình"},
               {"id": "u3", "email": "x@e2e.test"}],
        learner_care_notes=[],
        enrollment_orders=[],
    )
    monkeypatch.setattr(speaking_mock_queue, "supabase_admin", d)
    monkeypatch.setattr(speaking_mock_queue.wf, "supabase_admin", d)
    monkeypatch.setattr(learner_care_notes, "supabase_admin", d)
    monkeypatch.setattr(staff_attention, "supabase_admin", d)
    monkeypatch.setattr(test_data_visibility, "test_user_ids", lambda: {"u3"})
    monkeypatch.setattr(test_data_visibility, "hidden_student_ids", lambda: ["s-test"])
    return d


def _ctx(*, now=NOW, cohorts=None, viewer=None, hide=False, thresholds=THRESHOLDS):
    return staff_attention._Ctx(now=now, thresholds=thresholds, cohort_ids=cohorts, viewer_id=viewer, hide_test=hide)


def _row(key, ctx):
    fn = staff_attention._QUEUES[key]
    return staff_attention._attempt(ctx, key, lambda: fn(ctx), staff_attention._failed_queue())


# ── speaking_mock_pending ────────────────────────────────────────────────

def test_mock_row_counts_waiting_sittings_with_oldest_and_overdue(db):
    db.rows["mock_exam_sittings"] = [
        _sitting("a", "e1", done=ago(60)),                 # waiting, past 48 h
        _sitting("b", "e2", user="u2", done=ago(5)),       # waiting, other class
        _sitting("c", "e1", done=ago(3), status="released"),   # closed
        _sitting("d", "e3", done=ago(3)),                  # exam has no Speaking
        _sitting("e", "e1", done=ago(2)),                  # banded already
    ]
    db.rows["mock_exam_reviews"] = [{"id": "r", "sitting_id": "e", "claimed_by": None,
                                     "final_bands": {"speaking": 6.5}}]
    ctx = _ctx()
    out = _row("speaking_mock_pending", ctx)
    assert (out["count"], out["overdue"], out["error"], out["unavailable"]) == (2, True, False, False)
    assert out["oldest_at"] == NOW - timedelta(hours=60)
    assert ctx.failed == []
    # Count, oldest and overdue only: nothing about who or what band.
    assert set(out) == {"count", "oldest_at", "overdue", "error", "unavailable"}


def test_mock_row_not_overdue_under_the_threshold_and_never_guesses_without_one(db):
    db.rows["mock_exam_sittings"] = [_sitting("a", "e1", done=ago(10))]
    assert _row("speaking_mock_pending", _ctx())["overdue"] is False
    db.rows["mock_exam_sittings"] = [_sitting("a", "e1", done=ago(500))]
    assert _row("speaking_mock_pending", _ctx(thresholds=None))["overdue"] is False


def test_mock_row_teacher_sees_only_their_classes(db):
    db.rows["mock_exam_sittings"] = [_sitting("a", "e1", done=ago(5)), _sitting("b", "e2", user="u2", done=ago(5))]
    assert _row("speaking_mock_pending", _ctx(cohorts=frozenset({"c1"}), viewer="t1"))["count"] == 1
    assert _row("speaking_mock_pending", _ctx(cohorts=frozenset(), viewer="t1"))["count"] == 0


def test_mock_row_hides_test_accounts_when_asked(db):
    db.rows["mock_exam_sittings"] = [_sitting("a", "e1", done=ago(5)), _sitting("t", "e1", user="u3", done=ago(5))]
    assert _row("speaking_mock_pending", _ctx(hide=False))["count"] == 2
    assert _row("speaking_mock_pending", _ctx(hide=True))["count"] == 1


def test_mock_row_failed_read_is_error_never_zero(db):
    db.fail.add("mock_exam_sittings")
    ctx = _ctx()
    out = _row("speaking_mock_pending", ctx)
    assert out == {"count": None, "oldest_at": None, "overdue": False, "error": True, "unavailable": False}
    assert ctx.failed == ["speaking_mock_pending"]


# ── care_due_today ───────────────────────────────────────────────────────

def test_care_row_counts_open_notes_due_today_or_before(db):
    today = staff_attention.vn_today(NOW)
    day = lambda n: (today + timedelta(days=n)).isoformat()
    db.rows["learner_care_notes"] = [
        _note("n1", day(0)), _note("n2", day(-3)),            # due today, overdue
        _note("n3", day(1)),                                   # tomorrow
        _note("n4", None),                                     # no due day
        _note("n5", day(-1), done=True), _note("n6", day(-1), deleted=True),
    ]
    ctx = _ctx()
    out = _row("care_due_today", ctx)
    assert (out["count"], out["overdue"], out["error"], out["unavailable"]) == (2, True, False, False)
    assert out["oldest_at"] == datetime.combine(today - timedelta(days=3), datetime.min.time(),
                                                tzinfo=staff_attention.VN)
    assert ctx.failed == []


def test_care_row_due_today_only_is_not_overdue(db):
    db.rows["learner_care_notes"] = [_note("n1", staff_attention.vn_today(NOW).isoformat())]
    out = _row("care_due_today", _ctx())
    assert (out["count"], out["overdue"]) == (1, False)


def test_care_row_today_is_the_vietnam_day_at_2330_utc(db):
    # 23:30 UTC on 22/11 is 06:30 on 23/11 in Vietnam: a note due 23/11 is due "today".
    late = datetime(2026, 11, 22, 23, 30, tzinfo=timezone.utc)
    db.rows["learner_care_notes"] = [_note("n1", "2026-11-23"), _note("n2", "2026-11-24")]
    out = _row("care_due_today", _ctx(now=late))
    assert (out["count"], out["overdue"]) == (1, False)
    # 16:59 UTC on 22/11 is still 22/11 in Vietnam: nothing is due yet.
    early = datetime(2026, 11, 22, 16, 59, tzinfo=timezone.utc)
    assert _row("care_due_today", _ctx(now=early))["count"] == 0


def test_care_row_server_cap_below_page_never_drops_a_due_note(db, monkeypatch):
    """Review @62c69ec6: a server cap below ``_PAGE`` made a short page look
    like the end. Cap 2, pages of 3: the overdue note sits on the last page."""
    db.cap = 2
    monkeypatch.setattr(learner_care_notes, "_PAGE", 3)
    today = staff_attention.vn_today(NOW)
    db.rows["learner_care_notes"] = [_note(f"n{i}", today.isoformat()) for i in range(1, 5)]
    db.rows["learner_care_notes"].append(_note("n9", (today - timedelta(days=2)).isoformat()))
    out = _row("care_due_today", _ctx())
    assert (out["count"], out["overdue"], out["error"]) == (5, True, False)


def test_care_row_hides_test_learners_when_asked(db):
    today = staff_attention.vn_today(NOW).isoformat()
    db.rows["learner_care_notes"] = [_note("n1", today), _note("n2", today, student=None, user="u3"),
                                     _note("n3", today, student="s-test")]
    assert _row("care_due_today", _ctx(hide=False))["count"] == 3
    assert _row("care_due_today", _ctx(hide=True))["count"] == 1


def test_care_row_missing_table_is_unavailable_not_error(db, monkeypatch):
    def missing(*_a, **_k):
        raise _MissingTable('{"code":"PGRST205","message":"Could not find the table public.learner_care_notes"}')
    monkeypatch.setattr(learner_care_notes, "open_due_by", missing)
    ctx = _ctx()
    out = _row("care_due_today", ctx)
    assert out == {"count": None, "oldest_at": None, "overdue": False, "error": False, "unavailable": True}
    assert ctx.failed == []


def test_care_row_other_failure_is_error_never_zero(db):
    db.fail.add("learner_care_notes")
    ctx = _ctx()
    out = _row("care_due_today", ctx)
    assert out == {"count": None, "oldest_at": None, "overdue": False, "error": True, "unavailable": False}
    assert ctx.failed == ["care_due_today"]


# ── build(): admin counts, teacher keeps the key as unavailable ──────────

def _quiet_other_rows(monkeypatch):
    zero = lambda ctx: staff_attention._queue(0, None, None, ctx.now)
    for key in ("exams_today", "writing_review", "assignments_overdue", "regrade_new", "feedback_open",
                "incident_groups_open"):
        monkeypatch.setitem(staff_attention._QUEUES, key, zero)
    for block in ("classes_week", "attention_learners", "on_time_rate", "inactive_learners",
                  "review_wait_median_hours"):
        monkeypatch.setattr(staff_attention, block, lambda ctx: None)


def test_build_admin_gets_both_counts(db, monkeypatch):
    _quiet_other_rows(monkeypatch)
    db.rows["mock_exam_sittings"] = [_sitting("a", "e1", done=ago(5))]
    db.rows["learner_care_notes"] = [_note("n1", staff_attention.vn_today(NOW).isoformat())]
    out = staff_attention.build(cohort_ids=None, viewer_id=None, hide_test=False, thresholds=THRESHOLDS, now=NOW)
    q = out["queues"]
    assert list(q) == list(staff_attention.QUEUE_ORDER)
    assert q["speaking_mock_pending"]["count"] == 1 and q["care_due_today"]["count"] == 1
    assert out["sources_failed"] == []


def test_build_teacher_gets_care_unavailable_without_reading_notes(db, monkeypatch):
    _quiet_other_rows(monkeypatch)
    db.rows["mock_exam_sittings"] = [_sitting("a", "e1", done=ago(5)), _sitting("b", "e2", user="u2", done=ago(5))]
    db.rows["learner_care_notes"] = [_note("n1", staff_attention.vn_today(NOW).isoformat())]
    out = staff_attention.build(cohort_ids=frozenset({"c1"}), viewer_id="t1", hide_test=False,
                                thresholds=THRESHOLDS, now=NOW)
    q = out["queues"]
    assert q["care_due_today"] == {"count": None, "oldest_at": None, "overdue": False,
                                   "error": False, "unavailable": True}
    assert "learner_care_notes" not in db.calls
    assert q["speaking_mock_pending"]["count"] == 1   # class A only
    assert out["sources_failed"] == []
