"""Item 397 (ADMIN-TODO-INCIDENTS-COUNT-1, D-430): the "Sự cố" row of Việc cần làm
counts open incident-inbox groups of the errors and grading sources.

Runs the real staff_attention row over the real incident_inbox snapshot, on the
in-memory fake of test_admin_incidents. Names are made up; no network call.
"""

from __future__ import annotations

import pytest

from services import error_log_grouping as grouping
from services import incident_inbox, staff_attention
from tests.test_admin_incidents import NOW, U1, U2, FakeDB, ago, err

THRESHOLDS = {"incident_unclaimed_hours": 24, "feedback_unanswered_hours": 72}


@pytest.fixture
def db(monkeypatch):
    fake = FakeDB()
    monkeypatch.setattr(incident_inbox, "supabase_admin", fake)
    return fake


def _ctx(thresholds=THRESHOLDS):
    return staff_attention._Ctx(now=NOW, thresholds=thresholds, cohort_ids=None, viewer_id=None, hide_test=False)


def _row(thresholds=THRESHOLDS):
    ctx = _ctx(thresholds)
    out = staff_attention._attempt(ctx, "incident_groups_open",
                                   lambda: staff_attention.q_incident_groups_open(ctx),
                                   staff_attention._failed_queue())
    return out, ctx


def _fp(rows):
    (fp,) = grouping.group_errors(rows).keys()
    return fp


def _state(fp, status, last_seen, source="errors"):
    return {"source": source, "fingerprint": fp, "status": status, "claimed_by": None, "claimed_at": None,
            "resolved_by": None, "resolved_at": None, "last_seen_at": last_seen}


def test_new_and_in_review_groups_count_closed_ones_do_not(db):
    a = [err(1, "alpha boom", at=ago(2))]
    b = [err(2, "beta boom", at=ago(3))]
    c = [err(3, "gamma boom", at=ago(4))]
    d = [err(4, "delta boom", at=ago(5))]
    db.tables["error_logs"] = a + b + c + d
    db.tables["incident_groups"] = [
        _state(_fp(b), "in_review", None),
        _state(_fp(c), "resolved", c[0]["occurred_at"]),
        _state(_fp(d), "ignored", d[0]["occurred_at"]),
    ]
    out, ctx = _row()
    assert out["count"] == 2 and out["error"] is False and out["unavailable"] is False
    assert ctx.failed == []


def test_a_closed_group_with_a_record_after_its_watermark_counts_again(db):
    rows = [err(1, "boom", at=ago(3))]
    fp = _fp(rows)
    db.tables["error_logs"] = rows + [err(2, "boom", at=ago(1))]
    db.tables["incident_groups"] = [_state(fp, "resolved", rows[0]["occurred_at"])]
    out, _ = _row()
    assert out["count"] == 1
    # The open period starts at the record after the watermark, not the group's first.
    assert out["oldest_at"] == incident_inbox._parse(ago(1))


def test_grading_groups_count_and_feedback_groups_do_not(db):
    db.tables["sessions"] = [{"id": "s1", "user_id": U1, "mode": "practice", "part": 2, "error_code": "stt_failed",
                              "failed_step": "transcribe", "last_error_at": ago(2), "started_at": ago(2)}]
    db.tables["user_feedback"] = [
        {"id": "f3", "type": "rating", "skill": "reading", "test_id": "T1", "rating_de": 2, "status": "new",
         "created_by": U1, "created_at": ago(2)},
        {"id": "f5", "type": "flag", "skill": "reading", "test_id": "T1", "status": "new",
         "created_by": U2, "created_at": ago(4)},
    ]
    out, _ = _row()
    assert out["count"] == 1


def test_overdue_and_oldest_follow_the_inbox_rule(db):
    db.tables["error_logs"] = [err(1, "old boom", at=ago(30)), err(2, "fresh boom", at=ago(1))]
    out, _ = _row()
    assert out["count"] == 2 and out["overdue"] is True
    assert out["oldest_at"] == incident_inbox._parse(ago(30))
    # Unreadable thresholds: nothing overdue by age.
    out, _ = _row(thresholds=None)
    assert out["count"] == 2 and out["overdue"] is False


def test_nothing_open_is_a_real_zero(db):
    out, _ = _row()
    assert out == {"count": 0, "oldest_at": None, "overdue": False, "error": False, "unavailable": False}


@pytest.mark.parametrize("table", ["error_logs", "sessions"])
def test_a_failed_source_is_an_error_never_a_short_count(db, table):
    db.tables["error_logs"] = [err(1, "boom", at=ago(2))]
    db.fail.add(table)
    out, ctx = _row()
    assert out["count"] is None and out["error"] is True
    assert ctx.failed == ["incident_groups_open"]


def test_a_source_cut_at_the_scan_limit_returns_at_least_when_open_rows_hit_limit(db, monkeypatch):
    monkeypatch.setattr(incident_inbox, "SCAN_LIMIT", 2)
    db.tables["error_logs"] = [err(i, f"boom {chr(97 + i)}", at=ago(1 + i)) for i in range(3)]
    out, ctx = _row()
    assert out["count"] == 2 and out["at_least"] is True and out["error"] is False
    assert ctx.failed == []


def test_unreadable_group_states_are_an_error(db):
    db.tables["error_logs"] = [err(1, "boom", at=ago(2))]
    db.fail.add("incident_groups")
    out, ctx = _row()
    assert out["count"] is None and out["error"] is True and ctx.failed == ["incident_groups_open"]


def test_the_row_is_live_and_admin_only():
    assert "incident_groups_open" not in staff_attention.UNAVAILABLE
    assert "incident_groups_open" in staff_attention.ADMIN_ONLY_QUEUES
    assert staff_attention._QUEUES["incident_groups_open"] is staff_attention.q_incident_groups_open


def test_the_incident_row_runs_beside_the_other_rows(monkeypatch):
    """Its inbox read is slow (~1.5 s on staging), so it must not add to the
    request: here it can only finish once a row on the main thread has run."""
    import threading

    other_row_ran = threading.Event()

    def incidents(_ctx):
        assert other_row_ran.wait(timeout=5), "the incident row ran before, not beside, the other rows"
        return staff_attention._queue(4, None, None, NOW, overdue=False)

    def plain(_ctx):
        other_row_ran.set()
        return staff_attention._queue(0, None, None, NOW)

    queues = {key: plain for key in staff_attention._QUEUES}
    queues["incident_groups_open"] = incidents
    monkeypatch.setattr(staff_attention, "_QUEUES", queues)
    for block in ("classes_week", "attention_learners", "on_time_rate", "inactive_learners",
                  "review_wait_median_hours"):
        monkeypatch.setattr(staff_attention, block, lambda _ctx: None)
    out = staff_attention.build(cohort_ids=None, viewer_id=None, hide_test=False, thresholds=THRESHOLDS, now=NOW)
    assert list(out["queues"]) == list(staff_attention.QUEUE_ORDER)
    assert out["queues"]["incident_groups_open"]["count"] == 4
    assert out["sources_failed"] == []
    # A teacher body has no incident row and starts no side read.
    teacher = staff_attention.build(cohort_ids=frozenset(), viewer_id="t", hide_test=False, thresholds=THRESHOLDS,
                                    now=NOW)
    assert "incident_groups_open" not in teacher["queues"]
