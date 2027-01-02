"""Skill hub "Gợi ý cho bạn": class work the learner can still hand in
(WRITING-HUB-CLOSED-ASSIGNMENT-SUGGEST-1, D-456).

Behaviour tests: `_assigned_suggestions` and `build_suggestions` are called
with ledger-shaped rows; no source text is read. Kept in its own file so it
does not touch the tail of test_student_skill_hub.py.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from services import student_skill_hub as hub

NOW = datetime(2026, 12, 21, 3, 0, tzinfo=timezone.utc)  # 10:00 in Vietnam


def _iso(**delta) -> str:
    return (NOW + timedelta(**delta)).isoformat()


def _row(item_id, skill, *, due=None, state="assigned", assignment_id=None,
         missing=False, course_action=None, title=None):
    """A `_decorate`d ledger row; `assignment_id=item_id` is a Writing give."""
    return {
        "item_id": item_id, "state": state, "submitted_at": None,
        "is_missing": missing, "course_action": course_action,
        "assignment": {"id": assignment_id or f"ca-{item_id}", "skill": skill,
                       "title": title or item_id, "due_at": due},
    }


def _give(item_id, *, due=None, state="pending", title=None):
    return _row(item_id, "writing", due=due, state=state, assignment_id=item_id, title=title)


def _titles(out):
    return [s["title"] for s in out]


def test_closed_listening_and_reading_work_is_not_suggested():
    rows_l = [_row("l-late", "listening", due=_iso(days=-1), missing=True),
              _row("l-soon", "listening", due=_iso(days=2))]
    assert _titles(hub._assigned_suggestions(rows_l, "listening", NOW)) == ["l-soon"]

    rows_r = [_row("r-late", "reading", due=_iso(hours=-1))]
    assert hub._assigned_suggestions(rows_r, "reading", NOW) == []


def test_course_work_that_takes_no_hand_in_is_not_suggested():
    rows = [_row("c-collect", "course", due=_iso(days=-1), course_action="expired_pending"),
            _row("c-review", "course", due=_iso(days=-2), course_action="review")]
    assert hub._assigned_suggestions(rows, "course", NOW) == []
    for skill in hub.SKILLS:  # a course row is never a skill-hub suggestion
        assert hub._assigned_suggestions(rows, skill, NOW) == []


def test_overdue_writing_give_still_open_is_suggested_and_opens_the_writing_room():
    out = hub._assigned_suggestions([_give("W1", due=_iso(days=-3))], "writing", NOW)
    assert out == [{
        "kind": "assigned", "title": "W1", "why": "Bài lớp giao, đã quá hạn",
        "href": "/writing/dashboard?view=all&assignment_id=W1",
    }]


def test_writing_give_the_server_no_longer_takes_is_not_suggested():
    out = hub._assigned_suggestions([_give("W-closed", due=_iso(days=-3), state="closed")],
                                    "writing", NOW)
    assert out == []


def test_order_is_recent_overdue_then_not_due_then_old_overdue():
    rows = [
        _give("old", due=_iso(days=-20)),
        _give("later", due=_iso(days=5)),
        _give("open", due=_iso(days=-2)),
        _give("soon", due=_iso(days=1)),
        _give("no-deadline"),
    ]
    out = hub._assigned_suggestions(rows, "writing", NOW)
    assert _titles(out) == ["open", "soon", "later", "no-deadline", "old"]
    assert [s["why"] for s in out] == [
        "Bài lớp giao, đã quá hạn", "Bài lớp giao, hạn 10:00, 22/12", "Bài lớp giao, hạn 10:00, 26/12",
        "Bài lớp giao, chưa nộp", "Bài lớp giao, đã quá hạn",
    ]


def test_assigned_due_hour_vietnam_midnight_boundaries():
    rows = [
        _give("vn-2359", due="2026-12-26T16:59:00+00:00"),  # 23:59, 26/12 VN
        _give("vn-0000", due="2026-12-26T17:00:00+00:00"),  # 00:00, 27/12 VN
    ]
    out = hub._assigned_suggestions(rows, "writing", NOW)
    assert [(s["title"], s["why"]) for s in out] == [
        ("vn-2359", "Bài lớp giao, hạn 23:59, 26/12"),
        ("vn-0000", "Bài lớp giao, hạn 00:00, 27/12"),
    ]


def test_old_overdue_row_does_not_take_a_place_from_current_work():
    rows = [_give("old", due=_iso(days=-20))] + [_give(f"due{i}", due=_iso(days=i + 1)) for i in range(3)]
    picked = hub.build_suggestions(
        course_lesson=None, assigned=hub._assigned_suggestions(rows, "writing", NOW),
        error_review=None, least_practised=None)
    assert _titles(picked) == ["due0", "due1", "due2"]


def test_writing_row_from_the_class_ledger_links_to_the_class_page():
    ledger = _row("item-7", "writing", due=_iso(days=2), state="assigned", assignment_id="ca-7")
    out = hub._assigned_suggestions([ledger], "writing", NOW)
    assert [s["href"] for s in out] == ["/my-class"]


def test_due_date_includes_year_only_when_different_from_now_in_vietnam_time():
    # Same VN year (2026): omit year
    same_year = _give("same", due="2026-12-30T10:00:00+07:00")
    out_same = hub._assigned_suggestions([same_year], "writing", NOW)
    assert out_same[0]["why"] == "Bài lớp giao, hạn 10:00, 30/12"

    # Next VN year (2027) while now is 2026-12-21 VN: include year
    next_year = _give("next", due="2027-01-05T10:00:00+07:00")
    out_next = hub._assigned_suggestions([next_year], "writing", NOW)
    assert out_next[0]["why"] == "Bài lớp giao, hạn 10:00, 05/01/2027"

    # Edge: 31/12 23:30 VN (2026-12-31T16:30:00Z) — still 2026 in VN
    now_dec31_vn = datetime(2026, 12, 31, 16, 30, tzinfo=timezone.utc)
    out_edge1 = hub._assigned_suggestions([next_year], "writing", now_dec31_vn)
    assert out_edge1[0]["why"] == "Bài lớp giao, hạn 10:00, 05/01/2027"

    # Edge: 01/01 00:30 VN (2026-12-31T17:30:00Z) — already 2027 in VN even though UTC is 2026
    now_jan1_vn = datetime(2026, 12, 31, 17, 30, tzinfo=timezone.utc)
    out_edge2 = hub._assigned_suggestions([next_year], "writing", now_jan1_vn)
    assert out_edge2[0]["why"] == "Bài lớp giao, hạn 10:00, 05/01"

    # Overdue still says "đã quá hạn" regardless of year
    overdue_prev_year = _give("late", due="2026-12-29T10:00:00+07:00")
    out_overdue = hub._assigned_suggestions([overdue_prev_year], "writing", now_jan1_vn)
    assert out_overdue[0]["why"] == "Bài lớp giao, đã quá hạn"
