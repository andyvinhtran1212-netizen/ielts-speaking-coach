"""LEARNERCORE-0063 T13: GET /api/student/today and POST /api/student/today/seen.

In-memory fake Supabase (eq / in_ / gt / gte / order / limit / not_.is_ /
update / or_). The fake does not simulate SQL; the forward-only cursor update
is pinned on the PostgREST filter it sends, and its tuple rule is re-checked by
evaluating that filter here.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from services import student_today as st

NOW = datetime(2026, 11, 23, 3, 0, tzinfo=timezone.utc)  # 10:00 in Vietnam


@pytest.fixture(autouse=True)
def _no_retention_flag_read(monkeypatch):
    """The flag lives in the database; a test that needs it on patches it again."""
    from services import retention_policy

    monkeypatch.setattr(retention_policy, "enabled", lambda: False)


def _iso(dt):
    return dt.isoformat()


class _Res:
    def __init__(self, data):
        self.data = data


class _Not:
    def __init__(self, q):
        self.q = q

    def is_(self, field, _value):
        self.q.filters.append(lambda r, f=field: r.get(f) is not None)
        return self.q


class _Q:
    def __init__(self, db, table):
        self.db, self.table = db, table
        self.filters, self.order_by, self.limit_n = [], None, None
        self.payload, self.or_filter = None, None
        self.not_ = _Not(self)

    def select(self, *_a, **_k):
        return self

    def eq(self, f, v):
        self.filters.append(lambda r: str(r.get(f)) == str(v))
        return self

    def in_(self, f, vs):
        vs = {str(v) for v in vs}
        self.filters.append(lambda r: str(r.get(f)) in vs)
        return self

    def gt(self, f, v):
        if isinstance(v, int):
            self.filters.append(lambda r: r.get(f) is not None and r[f] > v)
            return self
        self.filters.append(lambda r: r.get(f) is not None and st._parse_ts(r[f]) > st._parse_ts(v))
        return self

    def is_(self, f, _v):
        self.db.is_filters.append((self.table, f, _v))
        self.filters.append(lambda r, f=f: r.get(f) is None)
        return self

    def gte(self, f, v):
        self.filters.append(lambda r: r.get(f) is not None and st._parse_ts(r[f]) >= st._parse_ts(v))
        return self

    def lte(self, f, v):
        self.filters.append(lambda r: r.get(f) is not None and st._parse_ts(r[f]) <= st._parse_ts(v))
        return self

    def order(self, f, desc=False):
        self.order_by = (f, desc)
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def update(self, payload):
        self.payload = payload
        return self

    def or_(self, expr):
        self.or_filter = expr
        return self

    def execute(self):
        if self.table in self.db.fail:
            raise RuntimeError(f"{self.table} down")
        rows = [r for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
        if self.payload is not None:
            self.db.updates.append((self.table, self.payload, self.or_filter, [r.get("id") for r in rows]))
            for r in rows:
                if self.or_filter is None or _forward(r, self.payload):
                    r.update(self.payload)
            return _Res([])
        if self.order_by:
            f, desc = self.order_by
            rows.sort(key=lambda r: str(r.get(f) or ""), reverse=desc)
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        return _Res([dict(r) for r in rows])


def _forward(row, payload):
    """The tuple rule the or_ filter encodes."""
    cur_at = st._parse_ts(row.get("today_seen_at"))
    if cur_at is None:
        return True
    new_at = st._parse_ts(payload["today_seen_at"])
    return (new_at, payload["today_seen_key"]) > (cur_at, row.get("today_seen_key") or "")


class _DB:
    def __init__(self, tables=None, fail=()):
        self.tables = {k: [dict(r) for r in v] for k, v in (tables or {}).items()}
        self.fail = set(fail)
        self.updates = []
        self.is_filters = []

    def table(self, name):
        return _Q(self, name)


def _row(item_id, *, due=None, submitted=None, missing=False, skill="reading", state="assigned"):
    return {"item_id": item_id, "submitted_at": submitted, "is_missing": missing,
            "state": state,
            "assignment": {"id": f"a-{item_id}", "skill": skill, "due_at": due}}


def _run_today(db, monkeypatch, *, assigned=(False, [], False), assigned_error=None,
               g04=([], None, []), g04_error=None):
    def _assigned(_uid, _name, _now):
        if assigned_error:
            raise assigned_error
        return assigned

    def _g04(_uid, _now, *, active=True, sb=None):
        if g04_error:
            raise g04_error
        return g04

    monkeypatch.setattr(st, "_visible_assignments_for", _assigned)
    monkeypatch.setattr(st, "_g04_for", _g04)
    # The lesson read now reports its own failure (``course_state`` in
    # degraded, D-337 HOLD), so these tests pin it to "read fine, no lesson"
    # instead of letting it reach the real client.
    monkeypatch.setattr(st, "_course_state_for", lambda _uid: (None, None))
    monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
    return asyncio.run(st.get_today_concurrent(lambda: db, "u-1", name="Minh Anh", now=NOW))


# ── assigned ──────────────────────────────────────────────────────────────────


def test_no_class_gives_empty_assigned_and_no_course(monkeypatch):
    out = _run_today(_DB({"users": [{"id": "u-1"}]}), monkeypatch)
    assert out["assigned"] == [] and out["assigned_due_soon"] == 0
    assert out["assigned_due_later"] == 0 and out["assigned_overdue_old"] == 0
    assert out["assigned_total_open"] == 0
    assert out["state"] == "no_course"
    assert out["degraded"] == []


def test_overdue_first_submitted_dropped_and_counts():
    rows = [
        _row("tomorrow", due=_iso(NOW + timedelta(hours=20))),
        _row("over-2", due=_iso(NOW - timedelta(days=1)), missing=True, skill="writing", state="pending"),
        _row("over-1", due=_iso(NOW - timedelta(days=2)), missing=True, skill="writing", state="pending"),
        _row("done", due=_iso(NOW - timedelta(days=1)), submitted=_iso(NOW - timedelta(days=2))),
    ]
    out = st.build_assigned(rows, NOW)
    assert [r["item_id"] for r in out["assigned"]] == ["over-1", "over-2", "tomorrow"]
    assert out["assigned_due_soon"] == 3 and out["assigned_due_later"] == 0
    assert out["assigned_overdue_old"] == 0 and out["assigned_total_open"] == 3


def test_overdue_closed_and_old_over_14d_excluded_from_soon_later_and_total():
    rows = [
        # Non-accepting overdue Reading -> excluded from soon/later/overdue_old/total_open
        _row("reading-closed", due=_iso(NOW - timedelta(days=2)), missing=True, skill="reading", state="assigned"),
        # Non-accepting overdue Writing (not in pending/in_progress) -> excluded
        _row("writing-closed", due=_iso(NOW - timedelta(days=3)), missing=True, skill="writing", state="assigned"),
        # Accepting Writing overdue > 14 days (15d, 20d) -> counted only in assigned_overdue_old
        _row("writing-old-20", due=_iso(NOW - timedelta(days=20)), missing=True, skill="writing", state="pending"),
        _row("writing-old-15", due=_iso(NOW - timedelta(days=15)), missing=True, skill="writing", state="in_progress"),
        # Accepting Writing overdue <= 14 days (14d boundary & 3d) -> stays in soon & total_open
        _row("writing-14d", due=_iso(NOW - timedelta(days=14)), missing=True, skill="writing", state="pending"),
        _row("writing-3d", due=_iso(NOW - timedelta(days=3)), missing=True, skill="writing", state="pending"),
        # Future work > tomorrow -> stays in later & total_open
        _row("future", due=_iso(NOW + timedelta(days=5)), skill="reading"),
    ]
    out = st.build_assigned(rows, NOW)
    assert [r["item_id"] for r in out["assigned"]] == ["writing-14d", "writing-3d"]
    assert out["assigned_due_soon"] == 2
    assert out["assigned_due_later"] == 1
    assert out["assigned_overdue_old"] == 2
    assert out["assigned_total_open"] == 3


# ── classify_overdue (D-307): one rule for Today and the /home class strip ───


@pytest.mark.parametrize("row,expected", [
    # not overdue at all
    (_row("future", due=_iso(NOW + timedelta(days=1))), None),
    (_row("no-due"), None),
    # overdue, still accepted, within 14 days (boundary included)
    (_row("w-3d", due=_iso(NOW - timedelta(days=3)), missing=True, skill="writing", state="pending"), "open"),
    (_row("w-14d", due=_iso(NOW - timedelta(days=14)), missing=True, skill="writing", state="in_progress"), "open"),
    (_row("w-nodue", missing=True, skill="writing", state="pending"), "open"),
    # overdue, still accepted, older than 14 days
    (_row("w-15d", due=_iso(NOW - timedelta(days=15)), missing=True, skill="writing", state="pending"), "old"),
    # overdue and no longer accepted
    (_row("r-2d", due=_iso(NOW - timedelta(days=2)), missing=True, skill="reading"), "closed"),
    (_row("r-30d", due=_iso(NOW - timedelta(days=30)), missing=True, skill="reading"), "closed"),
    (_row("w-graded", due=_iso(NOW - timedelta(days=2)), missing=True, skill="writing", state="graded"), "closed"),
    (_row("w-graded-old", due=_iso(NOW - timedelta(days=40)), missing=True, skill="writing", state="graded"), "closed"),
    ({**_row("c-expired", due=_iso(NOW - timedelta(days=1)), missing=True, skill="course"),
      "course_action": "expired_pending"}, "closed"),
])
def test_classify_overdue(row, expected):
    from services.student_assigned import classify_overdue
    assert classify_overdue(row, NOW) == expected


def test_closed_overdue_rows_do_not_change_today_overdue_old():
    base = [
        _row("writing-old", due=_iso(NOW - timedelta(days=20)), missing=True, skill="writing", state="pending"),
        _row("writing-3d", due=_iso(NOW - timedelta(days=3)), missing=True, skill="writing", state="pending"),
    ]
    closed = [
        _row("reading-closed-old", due=_iso(NOW - timedelta(days=30)), missing=True, skill="reading"),
        _row("writing-graded-old", due=_iso(NOW - timedelta(days=30)), missing=True, skill="writing", state="graded"),
        {**_row("course-expired", due=_iso(NOW - timedelta(days=16)), missing=True, skill="course"),
         "course_action": "expired_pending"},
    ]
    before = st.build_assigned(base, NOW)
    after = st.build_assigned(base + closed, NOW)
    assert before["assigned_overdue_old"] == 1
    assert after == before


def test_reopened_course_exercise_stays_open_and_counted():
    # Codex on #2604: a submitted course exercise the teacher reopened comes
    # back with a work action (retake, retry_full…) and is still owed.
    due = _iso(NOW + timedelta(hours=3))
    rows = [
        {**_row("reopened", due=due, submitted=_iso(NOW - timedelta(days=1))), "course_action": "retake"},
        {**_row("retry", due=_iso(NOW + timedelta(days=5)), submitted=_iso(NOW - timedelta(days=1))),
         "course_action": "retry_full"},
        {**_row("reviewed", due=due, submitted=_iso(NOW - timedelta(days=1))), "course_action": "review"},
    ]
    out = st.build_assigned(rows, NOW)
    assert [r["item_id"] for r in out["assigned"]] == ["reopened"]
    assert out["assigned_due_soon"] == 1 and out["assigned_due_later"] == 1
    assert out["assigned_total_open"] == 2


def test_seven_due_soon_cut_to_five_but_counted_before_cut():
    rows = [_row(f"r{i}", due=_iso(NOW + timedelta(hours=i + 1))) for i in range(7)]
    out = st.build_assigned(rows, NOW)
    assert len(out["assigned"]) == 5
    assert out["assigned_due_soon"] == 7 and out["assigned_total_open"] == 7


def test_due_later_and_no_deadline_counted_but_not_listed():
    rows = [_row("t1", due=_iso(NOW + timedelta(hours=2))),
            _row("t2", due=_iso(NOW + timedelta(hours=3))),
            *[_row(f"w{i}", due=_iso(NOW + timedelta(days=7))) for i in range(2)],
            _row("nodue")]
    out = st.build_assigned(rows, NOW)
    assert [r["item_id"] for r in out["assigned"]] == ["t1", "t2"]
    assert out["assigned_due_soon"] == 2 and out["assigned_due_later"] == 3


def test_end_of_tomorrow_is_vietnam_midnight():
    # 23:59 Vietnam time tomorrow is in; 00:00 the day after is not.
    in_window = datetime(2026, 11, 24, 16, 59, tzinfo=timezone.utc)
    out_window = datetime(2026, 11, 24, 17, 0, tzinfo=timezone.utc)
    out = st.build_assigned([_row("in", due=_iso(in_window)), _row("out", due=_iso(out_window))], NOW)
    assert [r["item_id"] for r in out["assigned"]] == ["in"]
    assert out["assigned_due_later"] == 1


def test_class_learner_is_learning(monkeypatch):
    out = _run_today(_DB({"users": [{"id": "u-1"}]}), monkeypatch,
                     assigned=(True, [_row("x", due=_iso(NOW + timedelta(hours=1)))], False))
    assert out["state"] == "learning"
    assert out["assigned_due_soon"] == 1


def test_assigned_failure_is_degraded_only(monkeypatch):
    out = _run_today(_DB({"users": [{"id": "u-1", "target_band": 6.5}]}), monkeypatch,
                     assigned_error=HTTPException(503, "x"))
    assert out["degraded"] == ["assigned"]
    assert out["assigned"] == [] and out["goal"]["target_band"] == 6.5


# ── state order (FR-019) ──────────────────────────────────────────────────────


@pytest.mark.parametrize("kwargs,expected", [
    ({"has_class": True, "access": [], "orders_open": []}, "learning"),
    ({"has_class": False, "access": [{"kind": "online", "state": "active"}], "orders_open": []}, "first_day"),
    ({"has_class": True, "access": [{"kind": "online", "state": "active"}], "orders_open": []}, "first_day"),
    ({"has_class": False, "access": [{"kind": "online", "state": "active"}], "orders_open": [],
      "has_lesson_progress": True}, "learning"),
    ({"has_class": False, "access": [], "orders_open": [{"status": "needs_info"}]}, "order_pending"),
    ({"has_class": True, "access": [], "orders_open": [{"status": "needs_info"}]}, "learning"),
    ({"has_class": False, "access": [], "orders_open": []}, "no_course"),
])
def test_state_order(kwargs, expected):
    assert st.derive_state(**kwargs) == expected


def test_first_day_requires_online_course_without_lesson_progress():
    assert st.derive_state(has_class=False, access=[{"kind": "online", "state": "active"}],
                           orders_open=[], has_lesson_progress=False) == "first_day"
    assert st.derive_state(has_class=False, access=[{"kind": "online", "state": "active"}],
                           orders_open=[], has_lesson_progress=True) == "learning"


# ── resume (FR-023) ───────────────────────────────────────────────────────────


def test_resume_keeps_live_in_progress_only_newest_first_cap_four():
    future = _iso(NOW + timedelta(hours=5))
    past = _iso(NOW - timedelta(minutes=1))
    tables = {
        "sessions": [
            {"id": "s-live", "user_id": "u-1", "status": "in_progress", "part": 2,
             "started_at": _iso(NOW - timedelta(hours=1)), "resume_expires_at": future},
            {"id": "s-old", "user_id": "u-1", "status": "in_progress",
             "started_at": _iso(NOW - timedelta(hours=30)), "resume_expires_at": past},
            {"id": "s-other", "user_id": "u-2", "status": "in_progress",
             "started_at": _iso(NOW), "resume_expires_at": future},
        ],
        "reading_test_attempts": [
            {"id": "r1", "user_id": "u-1", "status": "in_progress", "test_id": "rt1",
             "started_at": _iso(NOW - timedelta(minutes=10)), "resume_expires_at": future},
            {"id": "r2", "user_id": "u-1", "status": "submitted", "test_id": "rt1",
             "started_at": _iso(NOW), "resume_expires_at": future},
        ],
        "listening_test_attempts": [
            {"id": f"l{i}", "user_id": "u-1", "status": "in_progress", "test_id": "lt1",
             "started_at": _iso(NOW - timedelta(hours=2 + i)), "resume_expires_at": future}
            for i in range(3)
        ],
        "dictation_attempts": [],
        "reading_tests": [{"id": "rt1", "test_id": "cam18-t1", "title": "Cambridge 18 Test 1", "status": "published"}],
        "listening_tests": [{"id": "lt1", "title": "Test 2", "status": "published"}],
    }
    items = st.build_resume(_DB(tables), "u-1", NOW)
    assert len(items) == 4
    assert [i["kind"] for i in items] == ["reading", "speaking", "listening", "listening"]
    assert items[0]["href"] == "/core-player/launch?surface=reading_exam&test_id=cam18-t1"
    assert items[0]["title"] == "Cambridge 18 Test 1"
    assert items[1]["href"] == "/core-player/launch?surface=speaking&session_id=s-live"
    assert all("_started" not in i for i in items)


def _draft_tables(*, words=80, status="in_progress", updated=timedelta(minutes=30), sessions=()):
    """u-1 has one assigned essay with a draft; u-2 has a longer, newer one."""
    return {
        "students": [{"id": "st-1", "user_id": "u-1"}, {"id": "st-2", "user_id": "u-2"}],
        "writing_assignments": [{"id": "wa-1", "prompt_id": "p1", "status": status},
                                {"id": "wa-2", "prompt_id": "p1", "status": "in_progress"}],
        "writing_prompts": [{"id": "p1", "title": "Cities and cars", "task_type": "task2"}],
        "writing_drafts": [
            {"assignment_id": "wa-1", "student_id": "st-1", "word_count": words, "updated_at": _iso(NOW - updated)},
            {"assignment_id": "wa-2", "student_id": "st-2", "word_count": 300, "updated_at": _iso(NOW)},
        ],
        "sessions": [
            {"id": f"s{minutes}", "user_id": "u-1", "status": "in_progress", "part": 1,
             "started_at": _iso(NOW - timedelta(minutes=minutes)),
             "resume_expires_at": _iso(NOW + timedelta(hours=5))}
            for minutes in sessions
        ],
    }


def test_resume_lists_the_assigned_writing_draft_in_time_order():
    """D-153: the draft takes its place by its last edit."""
    items = st.build_resume(_DB(_draft_tables(sessions=(10, 60))), "u-1", NOW)
    assert [i["kind"] for i in items] == ["speaking", "writing", "speaking"]
    assert items[1] == {"kind": "writing", "title": "Cities and cars", "progress": None, "expires_at": None,
                        "href": "/writing/dashboard?view=all&assignment_id=wa-1"}


@pytest.mark.parametrize("minutes,kept", [(25, True), (90, False)])
def test_resume_with_a_draft_still_stops_at_four(minutes, kept):
    tables = _draft_tables(updated=timedelta(minutes=minutes), sessions=(10, 20, 30, 40))
    items = st.build_resume(_DB(tables), "u-1", NOW)
    assert len(items) == 4 and ("writing" in [i["kind"] for i in items]) is kept


@pytest.mark.parametrize("over", [{"words": 0}, {"status": "submitted"}, {"status": "graded"},
                                  {"status": "delivered"}])
def test_resume_leaves_out_an_empty_or_submitted_draft(over):
    assert st.build_resume(_DB(_draft_tables(**over)), "u-1", NOW) == []


def test_homework_resume_links_keep_the_class_item():
    # Codex on #2604: without class_item the dictation player (and the drill
    # path of the listening player) looks only for standalone attempts.
    future = _iso(NOW + timedelta(hours=5))
    tables = {
        "sessions": [],
        "dictation_attempts": [
            {"id": "d1", "user_id": "u-1", "status": "in_progress", "test_id": "lt1", "section_num": 2,
             "class_assignment_item_id": "item-9",
             "started_at": _iso(NOW - timedelta(minutes=1)), "resume_expires_at": future},
            {"id": "d2", "user_id": "u-1", "status": "in_progress", "test_id": "lt1", "section_num": 1,
             "class_assignment_item_id": None,
             "started_at": _iso(NOW - timedelta(minutes=2)), "resume_expires_at": future},
        ],
        "listening_test_attempts": [
            {"id": "l1", "user_id": "u-1", "status": "in_progress", "test_id": "lt1",
             "class_assignment_item_id": "item-7",
             "started_at": _iso(NOW - timedelta(minutes=3)), "resume_expires_at": future},
        ],
        "reading_test_attempts": [
            {"id": "r1", "user_id": "u-1", "status": "in_progress", "test_id": "rt1",
             "class_assignment_item_id": "item-5",
             "started_at": _iso(NOW - timedelta(minutes=4)), "resume_expires_at": future},
        ],
        "reading_tests": [{"id": "rt1", "test_id": "cam18-t1", "title": "C18 T1", "status": "published"}],
        "listening_tests": [{"id": "lt1", "title": "Test 2", "status": "published"}],
    }
    items = st.build_resume(_DB(tables), "u-1", NOW)
    assert [i["href"] for i in items] == [
        "/core-player/launch?surface=listening_dictation&test_id=lt1&section=2&class_item=item-9",
        "/core-player/launch?surface=listening_dictation&test_id=lt1&section=1",
        "/core-player/launch?surface=listening_test&id=lt1&class_item=item-7",
        "/core-player/launch?surface=reading_exam&test_id=cam18-t1&class_item=item-5",
    ]


def test_resume_excludes_mock_sitting_attempts_without_filtering_dictation():
    future = _iso(NOW + timedelta(hours=5))
    tables = {
        "sessions": [
            {"id": "s-mock", "user_id": "u-1", "status": "in_progress", "part": 1,
             "sitting_id": "sit-1", "started_at": _iso(NOW), "resume_expires_at": future},
            {"id": "s-free", "user_id": "u-1", "status": "in_progress", "part": 2,
             "sitting_id": None, "started_at": _iso(NOW - timedelta(minutes=2)), "resume_expires_at": future},
        ],
        "reading_test_attempts": [
            {"id": "r-mock", "user_id": "u-1", "status": "in_progress", "test_id": "rt1",
             "sitting_id": "sit-1", "started_at": _iso(NOW), "resume_expires_at": future},
            {"id": "r-free", "user_id": "u-1", "status": "in_progress", "test_id": "rt1",
             "started_at": _iso(NOW - timedelta(minutes=1)), "resume_expires_at": future},
        ],
        "listening_test_attempts": [
            {"id": "l-mock", "user_id": "u-1", "status": "in_progress", "test_id": "lt1",
             "sitting_id": "sit-1", "started_at": _iso(NOW), "resume_expires_at": future},
            {"id": "l-free", "user_id": "u-1", "status": "in_progress", "test_id": "lt1",
             "sitting_id": None, "started_at": _iso(NOW - timedelta(minutes=3)), "resume_expires_at": future},
        ],
        "dictation_attempts": [
            {"id": "d-free", "user_id": "u-1", "status": "in_progress", "test_id": "lt1",
             "section_num": 1, "started_at": _iso(NOW - timedelta(minutes=4)), "resume_expires_at": future},
        ],
        "reading_tests": [{"id": "rt1", "test_id": "cam18-t1", "title": "Cambridge 18 Test 1", "status": "published"}],
        "listening_tests": [{"id": "lt1", "title": "Test 2", "status": "published"}],
    }
    db = _DB(tables)
    items = st.build_resume(db, "u-1", NOW)
    assert [i["kind"] for i in items] == ["reading", "speaking", "listening", "dictation"]
    assert ("sessions", "sitting_id", "null") in db.is_filters
    assert ("reading_test_attempts", "sitting_id", "null") in db.is_filters
    assert ("listening_test_attempts", "sitting_id", "null") in db.is_filters
    assert ("dictation_attempts", "sitting_id", "null") not in db.is_filters


# ── goal (FR-070) ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("exam,weeks", [("2026-12-21", 4), ("2026-11-23", 0), ("2026-11-01", None), (None, None)])
def test_goal_weeks_left(exam, weeks):
    db = _DB({"users": [{"id": "u-1", "target_band": 6.5, "exam_date": exam}]})
    assert st.build_goal(db, "u-1", NOW)["weeks_left"] == weeks


def test_no_target_band_means_no_goal():
    assert st.build_goal(_DB({"users": [{"id": "u-1", "exam_date": "2027-01-01"}]}), "u-1", NOW) is None


# ── new results (FR-025, FR-078) ──────────────────────────────────────────────


def _results_tables(seen_at=None, seen_key=None, essays=(), sessions=()):
    return {
        "users": [{"id": "u-1", "today_seen_at": seen_at, "today_seen_key": seen_key}],
        "students": [{"id": "st-1", "user_id": "u-1"}],
        "writing_essays": [dict(e) for e in essays],
        "sessions": [dict(s) for s in sessions],
    }


def _essay(eid, at, status="delivered", student="st-1", deleted_at=None):
    return {"id": eid, "student_id": student, "status": status, "task_type": "task2",
            "delivered_at": _iso(at), "deleted_at": deleted_at}


def _session(sid, at, band=6.0, user="u-1", status="completed"):
    return {"id": sid, "user_id": user, "status": status, "part": 1,
            "completed_at": _iso(at), "overall_band": band}


def test_three_results_same_instant_show_two_then_one_then_zero():
    at = NOW - timedelta(hours=1)
    db = _DB(_results_tables(essays=[_essay("e1", at), _essay("e2", at), _essay("e3", at)]))
    unseen_batches = []
    cursors = []
    for _ in range(3):
        out = st.build_new_results(db, "u-1", NOW)
        unseen_batches.append([r["key"] for r in out["new_results"] if not r["seen"]])
        cursors.append(out["new_results_cursor"])
        if out["new_results_cursor"]:
            c = out["new_results_cursor"]
            st.advance_seen_cursor(db, "u-1", st._parse_ts(c["seen_until"]), c["seen_key"])
    assert unseen_batches == [["writing:e2", "writing:e1"], ["writing:e3"], []]
    assert cursors[0]["seen_key"] == "writing:e2"
    assert cursors[1]["seen_key"] == "writing:e3"
    assert cursors[2] is None


@pytest.mark.parametrize("flag, ended_days_ago, membership, shown", [
    (True, 46, [], False),       # the result page answers 410 from here on
    (True, 44, [], True),        # still inside the 45 days
    (True, 46, ["c-1"], True),   # still in a class: nothing is hidden
    (False, 46, [], True),
    (None, 46, [], True),        # the window cannot be read
])
def test_new_results_follow_the_content_window(monkeypatch, flag, ended_days_ago, membership, shown):
    from services import entitlements as ent
    from services import retention_policy

    def enabled():
        if flag is None:
            raise RuntimeError("flags down")
        return flag

    ended = NOW - timedelta(days=ended_days_ago)
    course = ent.AccessItem(
        entitlement_id="e-1", product_id="p-1", course_id="c-w6", kind="online", source="enrollment_order",
        status="expired", starts_at=ended - timedelta(days=90), expires_at=ended, review_mode=None,
    )
    monkeypatch.setattr(retention_policy, "enabled", enabled)
    monkeypatch.setattr(retention_policy, "after_expiry_days", lambda: 45)
    monkeypatch.setattr(ent, "list_access", lambda _uid: [course])
    monkeypatch.setattr(ent, "fetch_membership_course_ids", lambda _uid: membership)
    db = _DB(_results_tables(essays=[_essay("e1", NOW - timedelta(hours=1))]))
    out = st.build_new_results(db, "u-1", NOW)
    assert [r["key"] for r in out["new_results"]] == (["writing:e1"] if shown else [])
    assert (out["new_results_cursor"] is not None) is shown


def test_no_new_result_never_asks_for_the_content_window(monkeypatch):
    from services import retention_policy

    asked = []
    monkeypatch.setattr(retention_policy, "content_window",
                        lambda *a, **k: asked.append(a) or retention_policy.DEFAULT_WINDOW)
    out = st.build_new_results(_DB(_results_tables()), "u-1", NOW)
    assert out == {"new_results": [], "new_results_cursor": None}
    assert asked == []


def test_oldest_two_first_newest_drawn_first_and_cursor_is_newer_of_two():
    db = _DB(_results_tables(
        essays=[_essay("e-old", NOW - timedelta(hours=5))],
        sessions=[_session("s-mid", NOW - timedelta(hours=3)), _session("s-new", NOW - timedelta(hours=1))],
    ))
    out = st.build_new_results(db, "u-1", NOW)
    assert [r["key"] for r in out["new_results"]] == ["speaking:s-mid", "writing:e-old"]
    assert out["new_results_cursor"]["seen_key"] == "speaking:s-mid"
    assert out["new_results"][0]["href"] == "/result?id=s-mid"
    assert out["new_results"][1]["href"] == "/writing/result?essay_id=e-old"


def test_same_numeric_id_in_two_kinds_never_collides():
    at = NOW - timedelta(hours=1)
    db = _DB(_results_tables(essays=[_essay("7", at)], sessions=[_session("7", at)]))
    out = st.build_new_results(db, "u-1", NOW)
    assert sorted(r["key"] for r in out["new_results"]) == ["speaking:7", "writing:7"]


def test_only_delivered_writing_and_graded_own_speaking_after_cursor():
    seen = NOW - timedelta(hours=2)
    db = _DB(_results_tables(
        seen_at=_iso(seen), seen_key="writing:zzz",
        essays=[_essay("before", NOW - timedelta(hours=3)), _essay("graded", NOW, status="graded"),
                _essay("after", NOW - timedelta(hours=1)), _essay("theirs", NOW, student="st-9")],
        sessions=[_session("noband", NOW, band=None), _session("other", NOW, user="u-2")],
    ))
    out = st.build_new_results(db, "u-1", NOW)
    assert [(r["key"], r["seen"]) for r in out["new_results"]] == [
        ("writing:after", False),
        ("writing:before", True),
    ]
    assert out["new_results_cursor"]["seen_key"] == "writing:after"


def test_two_new_results_after_seen_keep_both_with_seen_true_and_null_cursor():
    db = _DB(_results_tables(essays=[
        _essay("e1", NOW - timedelta(hours=3)),
        _essay("e2", NOW - timedelta(hours=2)),
    ]))
    first = st.build_new_results(db, "u-1", NOW)
    assert [(r["key"], r["seen"]) for r in first["new_results"]] == [
        ("writing:e2", False),
        ("writing:e1", False),
    ]
    c = first["new_results_cursor"]
    st.advance_seen_cursor(db, "u-1", st._parse_ts(c["seen_until"]), c["seen_key"])

    second = st.build_new_results(db, "u-1", NOW)
    assert [(r["key"], r["seen"]) for r in second["new_results"]] == [
        ("writing:e2", True),
        ("writing:e1", True),
    ]
    assert second["new_results_cursor"] is None


def test_three_and_four_results_after_seeing_two_keep_unseen_on_top():
    essays_3 = [
        _essay("e1", NOW - timedelta(hours=5)),
        _essay("e2", NOW - timedelta(hours=4)),
        _essay("e3", NOW - timedelta(hours=3)),
    ]
    db3 = _DB(_results_tables(essays=essays_3))
    c3 = st.build_new_results(db3, "u-1", NOW)["new_results_cursor"]
    st.advance_seen_cursor(db3, "u-1", st._parse_ts(c3["seen_until"]), c3["seen_key"])
    out3 = st.build_new_results(db3, "u-1", NOW)
    assert [(r["key"], r["seen"]) for r in out3["new_results"]] == [
        ("writing:e3", False),
        ("writing:e2", True),
        ("writing:e1", True),
    ]
    assert out3["new_results_cursor"]["seen_key"] == "writing:e3"

    essays_4 = essays_3 + [_essay("e4", NOW - timedelta(hours=2))]
    db4 = _DB(_results_tables(essays=essays_4))
    c4 = st.build_new_results(db4, "u-1", NOW)["new_results_cursor"]
    st.advance_seen_cursor(db4, "u-1", st._parse_ts(c4["seen_until"]), c4["seen_key"])
    out4 = st.build_new_results(db4, "u-1", NOW)
    assert [(r["key"], r["seen"]) for r in out4["new_results"]] == [
        ("writing:e4", False),
        ("writing:e3", False),
        ("writing:e2", True),
        ("writing:e1", True),
    ]
    assert out4["new_results_cursor"]["seen_key"] == "writing:e4"


def test_more_than_50_seen_results_do_not_hide_unseen_result():
    seen_at = NOW - timedelta(hours=2)
    seen_essays = [
        _essay(f"old-{i:02d}", NOW - timedelta(hours=3 + i // 10) - timedelta(seconds=i))
        for i in range(55)
    ]
    unseen = _essay("fresh", NOW - timedelta(hours=1))
    db = _DB(_results_tables(
        seen_at=_iso(seen_at),
        seen_key="writing:old-00",
        essays=seen_essays + [unseen],
    ))
    out = st.build_new_results(db, "u-1", NOW)
    assert out["new_results"][0]["key"] == "writing:fresh"
    assert out["new_results"][0]["seen"] is False
    seen_rows = [r for r in out["new_results"] if r["seen"]]
    assert len(seen_rows) == 2
    assert out["new_results_cursor"]["seen_key"] == "writing:fresh"


def test_seen_window_evening_to_morning_and_vn_midnight_boundary():
    now_vn = datetime(2026, 12, 23, 8, 30, 0, tzinfo=st.VN_TZ)
    cursor_at = datetime(2026, 12, 22, 23, 0, 0, tzinfo=st.VN_TZ)
    prev_evening = datetime(2026, 12, 22, 22, 0, 0, tzinfo=st.VN_TZ)
    exact_floor = datetime(2026, 12, 21, 0, 0, 0, tzinfo=st.VN_TZ)
    before_floor = datetime(2026, 12, 20, 23, 59, 59, tzinfo=st.VN_TZ)

    db = _DB(_results_tables(
        seen_at=_iso(cursor_at),
        seen_key="writing:prev-eve",
        essays=[
            _essay("prev-eve", prev_evening),
            _essay("exact-floor", exact_floor),
            _essay("too-old", before_floor),
        ],
    ))
    out = st.build_new_results(db, "u-1", now_vn)
    assert [(r["key"], r["seen"]) for r in out["new_results"]] == [
        ("writing:prev-eve", True),
        ("writing:exact-floor", True),
    ]
    assert out["new_results_cursor"] is None


def test_soft_deleted_and_mock_exam_results_hidden_even_when_seen():
    seen_at = NOW - timedelta(hours=1)
    deleted_essay = _essay("deleted-seen", NOW - timedelta(hours=2), deleted_at=_iso(NOW - timedelta(minutes=30)))
    mock_essay = {**_essay("mock-seen", NOW - timedelta(hours=2)), "sitting_id": "sit-1"}
    mock_session = {**_session("mock-spk", NOW - timedelta(hours=2)), "sitting_id": "sit-1"}
    kept_essay = _essay("kept-seen", NOW - timedelta(hours=3))
    db = _DB(_results_tables(
        seen_at=_iso(seen_at),
        seen_key="writing:zzz",
        essays=[deleted_essay, mock_essay, kept_essay],
        sessions=[mock_session],
    ))
    out = st.build_new_results(db, "u-1", NOW)
    assert [(r["key"], r["seen"]) for r in out["new_results"]] == [("writing:kept-seen", True)]
    assert out["new_results_cursor"] is None


def test_soft_deleted_writing_is_never_a_new_result():
    at = NOW - timedelta(hours=1)
    db = _DB(_results_tables(essays=[_essay("gone", at, deleted_at=_iso(at)), _essay("kept", at)]))
    out = st.build_new_results(db, "u-1", NOW)
    assert [r["key"] for r in out["new_results"]] == ["writing:kept"]
    assert out["new_results_cursor"]["seen_key"] == "writing:kept"


def test_empty_cursor_uses_seven_day_window():
    db = _DB(_results_tables(essays=[_essay("old", NOW - timedelta(days=8)),
                                     _essay("recent", NOW - timedelta(days=6))]))
    assert [r["key"] for r in st.build_new_results(db, "u-1", NOW)["new_results"]] == ["writing:recent"]


def test_new_results_failure_is_degraded(monkeypatch):
    db = _DB({"users": [{"id": "u-1"}], "students": [{"id": "st-1", "user_id": "u-1"}]}, fail={"writing_essays"})
    out = _run_today(db, monkeypatch)
    assert out["degraded"] == ["new_results"]
    assert out["new_results"] == [] and out["new_results_cursor"] is None


def test_a_failed_student_read_degrades_both_parts_that_use_it(monkeypatch):
    # D-153: the Writing draft of the resume part is found through `students` too.
    out = _run_today(_DB({"users": [{"id": "u-1"}]}, fail={"students"}), monkeypatch)
    assert out["degraded"] == ["resume", "new_results"]


def test_get_today_writes_nothing(monkeypatch):
    db = _DB(_results_tables(essays=[_essay("e1", NOW - timedelta(hours=1))]))
    out = _run_today(db, monkeypatch)
    assert out["new_results"] and db.updates == []


# ── seen cursor ───────────────────────────────────────────────────────────────


def test_seen_advances_forward_only_and_only_the_callers_row():
    at = NOW - timedelta(hours=1)
    db = _DB({"users": [{"id": "u-1", "today_seen_at": None, "today_seen_key": None},
                        {"id": "u-2", "today_seen_at": None, "today_seen_key": None}]})
    st.advance_seen_cursor(db, "u-1", at, "writing:b")
    st.advance_seen_cursor(db, "u-1", at, "writing:a")            # smaller key: no pull-back
    st.advance_seen_cursor(db, "u-1", at - timedelta(minutes=5), "writing:z")  # older: no-op
    u1, u2 = db.tables["users"]
    assert (u1["today_seen_at"], u1["today_seen_key"]) == (_iso(at), "writing:b")
    assert u2["today_seen_at"] is None
    assert all(ids == ["u-1"] for _t, _p, _o, ids in db.updates)
    expr = db.updates[0][2]
    assert expr.startswith("today_seen_at.is.null,today_seen_at.lt.")
    assert "and(today_seen_at.eq." in expr and "today_seen_key.lt." in expr


@pytest.mark.parametrize("until,key,problem", [
    (NOW + timedelta(minutes=2), "writing:x", "seen_until_in_future"),
    (NOW, "essay:x", "seen_key_invalid"),
    (NOW, "writing:", "seen_key_invalid"),
    (NOW + timedelta(seconds=30), "speaking:abc-1", None),
])
def test_validate_seen(until, key, problem):
    assert st.validate_seen(until, key, NOW) == problem


# ── join points (FR-026, FR-071) ──────────────────────────────────────────────


def test_missing_sources_are_empty_not_degraded(monkeypatch):
    out = _run_today(_DB({"users": [{"id": "u-1"}]}), monkeypatch)
    assert out["access"] == [] and out["credits"] is None and out["orders_open"] == []
    assert out["next_lesson"] is None and out["mock_exams"] == [] and out["open_surveys"] == []
    assert out["trial_today_left"] is None and out["banner"] is None
    assert out["degraded"] == []


@pytest.mark.parametrize("value,expected", [
    (None, None),
    ({"label": "Mạo từ", "count": 3, "of": 5, "review_href": None, "total_errors": 9},
     {"label": "Mạo từ", "count": 3, "of": 5, "review_href": None, "total_errors": 9}),
    ({"label": "x"}, None),
    (RuntimeError("down"), None),
])
def test_repeat_error_join_point(monkeypatch, value, expected):
    def _source(_uid):
        if isinstance(value, Exception):
            raise value
        return value

    monkeypatch.setattr(st, "_repeat_error_for", _source)
    out = _run_today(_DB({"users": [{"id": "u-1"}]}), monkeypatch)
    assert out["repeat_error"] == expected
    assert out["degraded"] == []


def test_banner_rules():
    expiring_active = [{"kind": "online", "state": "active", "can_renew": True}]
    renewing_active = [{"kind": "online", "state": "active", "can_renew": False, "renew_order_code": "AVER-ABC234"}]
    assert st.derive_banner("learning", expiring_active, None, []) == "expiring"
    assert st.derive_banner("learning", renewing_active, None, [{"status": "awaiting_transfer"}]) is None
    assert st.derive_banner("learning", [{"kind": "online", "state": "expired"}], None, []) == "expired"
    assert st.derive_banner("no_course", [{"kind": "online", "state": "expired"}], None, []) == "expired"
    assert st.derive_banner("no_course", [{"kind": "online", "state": "revoked"}], None, []) is None
    assert st.derive_banner(
        "no_course",
        [{"kind": "online", "state": "expired"}, {"kind": "online", "state": "revoked"}],
        None,
        [],
    ) == "expired"
    assert st.derive_banner("no_course", expiring_active, None, []) is None
    assert st.derive_banner("order_pending", [{"kind": "online", "state": "expired"}], None,
                            [{"status": "awaiting_transfer"}]) is None

    # Out of credits requires BOTH a G04 credit source AND credit_metering strictly ON.
    assert st.derive_banner("learning", [], {"total": 0, "has_source": True, "metered": False}, []) is None
    assert st.derive_banner("learning", [], {"total": 0, "has_source": False, "metered": True}, []) is None
    assert st.derive_banner("learning", [], {"total": 0, "has_source": True, "metered": True}, []) == "out_of_credits"
    assert st.derive_banner(
        "learning", [], {"total": 0, "upcoming_balance": 10, "has_source": True, "metered": True}, [],
    ) == "credits_upcoming"
    assert st.derive_banner(
        "learning", [], {"total": 0, "upcoming_balance": 10, "has_source": True, "metered": False}, [],
    ) is None


# ── HTTP routes ───────────────────────────────────────────────────────────────


@pytest.fixture
def api(monkeypatch):
    from fastapi.testclient import TestClient
    import main
    from routers import student_home

    async def _user(_authorization):
        return {"id": "u-1", "email": "a@x.test", "user_metadata": {}}

    monkeypatch.setattr(student_home, "get_supabase_user", _user)
    # Route-level gate is out of scope here (inventory test covers it).
    from services import activation_gate
    monkeypatch.setattr(activation_gate, "aaccount_is_active", lambda *_a, **_k: _true())
    # The routes answer only while learner_v2 is on for the caller (gate tests below).
    monkeypatch.setattr(student_home, "is_learner_v2_enabled", lambda _uid: True)
    return TestClient(main.app, raise_server_exceptions=False), student_home


async def _true():
    return True


def test_get_route_matches_response_model(monkeypatch, api):
    client, student_home = api
    db = _DB(_results_tables(essays=[_essay("e1", NOW - timedelta(hours=1))]))
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (False, [], False))
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: ([], None, []))
    res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["state"] == "no_course" and body["student"]["name"] == "a"
    assert body["completed_course"] is None
    assert res.headers["cache-control"] == "private, no-store"
    assert db.updates == []


def test_get_route_returns_completed_course_when_course_done(monkeypatch, api):
    client, student_home = api
    db = _DB(_results_tables())
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (False, [], False))
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: ([], None, []))
    monkeypatch.setattr(st, "_course_state_for", lambda _uid: (
        None,
        {"course_code": "W1", "course_name": "Khoá Writing nền tảng", "lesson_count": 12, "href": "/course?course=W1"},
    ))
    monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
    res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["state"] == "learning"
    assert body["next_lesson"] is None
    assert body["completed_course"] == {
        "course_code": "W1",
        "course_name": "Khoá Writing nền tảng",
        "lesson_count": 12,
        "href": "/course?course=W1",
    }
    assert st._format_completed_course({"course_code": "W 1&x", "course_title": "A", "lesson_count": 1})["href"] == "/course?course=W+1%26x"


_ONLINE_LIVE = {"kind": "online", "state": "active", "title": "IELTS 6.5", "product_slug": "ielts-65"}


@pytest.mark.parametrize("has_class, access, expected_state", [
    (False, [_ONLINE_LIVE], "learning"),  # online course only, no next_lesson -> learning (TODAY-FIRST-DAY-1)
    (True, [], "learning"),  # class only (legacy class: no access row)
    (True, [_ONLINE_LIVE], "learning"),  # both, no next_lesson -> learning (TODAY-FIRST-DAY-1)
])
def test_get_route_reports_has_class(monkeypatch, api, has_class, access, expected_state):
    """TODAY-ONLINE-NO-LESSONS-1 (D-337): Today says whether the caller is in an
    active class cohort, from the class lookup and never from `access`."""
    client, student_home = api
    db = _DB(_results_tables())
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (has_class, [], False))
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: (access, None, []))
    monkeypatch.setattr(st, "_course_state_for", lambda _uid: (None, None))
    monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
    res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["has_class"] is has_class
    assert body["state"] == expected_state
    assert body["degraded"] == []


def test_course_state_failure_is_degraded_on_http_route(monkeypatch, api):
    """D-337 HOLD: a failed lesson/progress read reaches the UI as
    ``course_state`` so Today never claims the course has no lesson; a read that
    succeeds with no lesson stays undegraded (the case above)."""
    client, student_home = api
    db = _DB(_results_tables())
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (False, [], False))
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: ([_ONLINE_LIVE], None, []))

    def _boom(_uid):
        raise RuntimeError("lesson read failed")

    monkeypatch.setattr(st, "_course_state_for", _boom)
    monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
    res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["degraded"] == ["course_state"]
    assert body["next_lesson"] is None and body["completed_course"] is None
    assert body["has_class"] is False and body["state"] == "learning"


@pytest.mark.parametrize("key", ["next_lesson", "completed_course"])
def test_split_lesson_reads_failure_is_course_state(key):
    results = {
        "access": ([_ONLINE_LIVE], None, []),
        "next_lesson": None,
        "completed_course": None,
        key: RuntimeError("x"),
    }
    out = st.assemble_today(results, user_id="u-1", name="A", now=NOW)
    assert "course_state" in out["degraded"]


def test_inactive_account_reports_no_class():
    out = st.assemble_today({"access": ([], None, [])}, user_id="u-1", name="A", now=NOW, active=False)
    assert out["has_class"] is False


def test_resume_view_reads_only_the_current_learner_without_reconciling(monkeypatch, api):
    import database
    from routers import class_student
    from services import quiz_service
    from test_student_assigned import _two_student_ledger_db

    client, student_home = api
    ledger, _ = _two_student_ledger_db()
    for module in (database, class_student, quiz_service):
        monkeypatch.setattr(module, "supabase_admin", ledger)
    now = datetime.now(timezone.utc)
    db = _DB({"sessions": [
        {"id": f"resume-{user_id}", "user_id": user_id, "status": "in_progress",
         "started_at": _iso(now), "resume_expires_at": _iso(now + timedelta(hours=1))}
        for user_id in ("u-1", "u-2")
    ]})
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)

    async def _user(authorization):
        return {"id": authorization.removeprefix("Bearer ")}

    current_sessions = []

    async def _ensure_current(user_id, authorization, _user_agent):
        current_sessions.append((user_id, authorization))

    monkeypatch.setattr(student_home, "get_supabase_user", _user)
    monkeypatch.setattr(student_home.session_gate, "ensure_current", _ensure_current)
    for learner, other in (("u-1", "u-2"), ("u-2", "u-1")):
        res = client.get(
            "/api/student/today", params={"view": "resume", "user_id": other},
            headers={"Authorization": f"Bearer {learner}"},
        )
        assert res.status_code == 200, res.text
        assert res.headers["cache-control"] == "private, no-store"
        body = res.json()
        assert set(body) == {"resume", "degraded"}
        assert body["degraded"] == []
        assert [item["href"] for item in body["resume"]] == [
            f"/core-player/launch?surface=speaking&session_id=resume-{learner}",
        ]
    assert current_sessions == [("u-1", "Bearer u-1"), ("u-2", "Bearer u-2")]
    assert ledger.writes == db.updates == []
    assert all(item["submitted_at"] is None for item in ledger.tables["class_assignment_items"])


def test_resume_view_verifies_session_before_touching_attempts(monkeypatch, api):
    client, student_home = api
    opened = []
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: opened.append(True))

    async def _replaced(_user_id, _authorization, _user_agent):
        raise HTTPException(status_code=409, detail={"code": "session_replaced"})

    monkeypatch.setattr(student_home.session_gate, "ensure_current", _replaced)
    res = client.get("/api/student/today?view=resume", headers={"Authorization": "Bearer x"})
    assert res.status_code == 409, res.text
    assert res.json()["detail"]["code"] == "session_replaced"
    assert opened == []


def test_resume_view_preserves_read_failure_state(monkeypatch, api):
    client, student_home = api
    db = _DB(fail={"sessions"})
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    res = client.get("/api/student/today?view=resume", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    assert res.json() == {"resume": [], "degraded": ["resume"]}
    assert db.updates == []


def test_resume_view_answers_with_the_writing_draft(monkeypatch, api):
    client, student_home = api
    db = _DB(_draft_tables())
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    res = client.get("/api/student/today?view=resume", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    assert [(i["kind"], i["href"]) for i in res.json()["resume"]] == [
        ("writing", "/writing/dashboard?view=all&assignment_id=wa-1")]
    assert db.updates == []


@pytest.mark.parametrize("table", ["students", "writing_drafts", "writing_assignments", "writing_prompts"])
def test_a_failed_draft_read_degrades_the_resume_part(monkeypatch, api, table):
    client, student_home = api
    tables = _draft_tables(sessions=(10,))
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: _DB(tables, fail={table}))
    res = client.get("/api/student/today?view=resume", headers={"Authorization": "Bearer x"})
    assert res.json() == {"resume": [], "degraded": ["resume"]}


def test_seen_route_rejects_future_and_naive(monkeypatch, api):
    client, student_home = api
    db = _DB({"users": [{"id": "u-1"}]})
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    future = (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()
    res = client.post("/api/student/today/seen", headers={"Authorization": "Bearer x"},
                      json={"seen_until": future, "seen_key": "writing:e1"})
    assert res.status_code == 422
    res = client.post("/api/student/today/seen", headers={"Authorization": "Bearer x"},
                      json={"seen_until": "2026-11-23T03:00:00", "seen_key": "writing:e1"})
    assert res.status_code == 422
    assert db.updates == []


class _NoDB:
    """Any table access fails the test: the gate must answer before a read."""

    def table(self, name):
        raise AssertionError(f"DB touched behind a closed learner_v2 gate: {name}")


def test_today_routes_404_while_learner_v2_is_off(monkeypatch, api):
    client, student_home = api
    asked = []
    monkeypatch.setattr(student_home, "is_learner_v2_enabled", lambda uid: asked.append(uid) or False)
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: _NoDB())

    def _never(*_a):
        raise AssertionError("class-ledger reconcile ran behind a closed learner_v2 gate")

    monkeypatch.setattr(st, "_visible_assignments_for", _never)
    res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res.status_code == 404, res.text
    assert res.json()["detail"]["code"] == "not_found"
    assert res.headers["cache-control"] == "private, no-store"
    seen = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    res = client.post("/api/student/today/seen", headers={"Authorization": "Bearer x"},
                      json={"seen_until": seen, "seen_key": "writing:e1"})
    assert res.status_code == 404, res.text
    assert asked == ["u-1", "u-1"]


def test_today_gate_uses_the_learner_v2_rule_and_denies_on_lookup_error(monkeypatch, api):
    client, student_home = api
    from services import feature_flags, runtime_flags

    monkeypatch.setattr(student_home, "is_learner_v2_enabled", feature_flags.is_learner_v2_enabled)

    monkeypatch.setattr(feature_flags, "_per_user_flag", lambda *_a: True)
    # Opted in, but the runtime-flag read fails: is_enabled answers its on_error.
    monkeypatch.setattr(runtime_flags, "is_enabled",
                        lambda key, default=False, on_error=False, **_kw: on_error)
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: _NoDB())
    res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res.status_code == 404, res.text


def test_class_learner_who_bought_online_sees_class_work_on_today_v2(monkeypatch, api):
    """BUYER-LEARNER-V2-ACCESS-1 (D-354): a class learner who never opted in but
    bought an online course gets Today v2 through the real learner_v2 rule, and
    the page still lists the class assignments next to the online course."""
    client, student_home = api
    from services import entitlements, feature_flags, runtime_flags

    feature_flags.clear_buyer_cache()
    monkeypatch.setattr(student_home, "is_learner_v2_enabled", feature_flags.is_learner_v2_enabled)
    monkeypatch.setattr(runtime_flags, "is_enabled",
                        lambda key, default=False, on_error=False, **_kw: key == "learner_v2")
    monkeypatch.setattr(feature_flags, "_per_user_flag", lambda *_a: False)
    monkeypatch.setattr(entitlements, "has_ever_had_online_course", lambda uid: uid == "u-1")
    db = _DB(_results_tables())
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    class_row = _row("class-1", due=_iso(datetime.now(timezone.utc) + timedelta(hours=20)))
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [class_row], False))
    monkeypatch.setattr(st, "_g04_for", lambda *_a, **_k: ([_ONLINE_LIVE], None, []))
    monkeypatch.setattr(st, "_course_state_for", lambda _uid: (None, None))
    monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
    try:
        res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    finally:
        feature_flags.clear_buyer_cache()
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["has_class"] is True
    assert [r["item_id"] for r in body["assigned"]] == ["class-1"]
    assert body["assigned_total_open"] == 1
    assert [a["product_slug"] for a in body["access"]] == ["ielts-65"]


# ── migration 420 (static; the hosted apply needs Andy's typed approval) ──────


def test_migration_420_is_idempotent_and_rollback_drops_both_columns():
    from pathlib import Path

    root = Path(__file__).resolve().parents[1] / "migrations"
    forward = (root / "420_users_today_seen_at.sql").read_text()
    rollback = (root / "rollback" / "420_users_today_seen_at.sql").read_text()
    assert "ADD COLUMN IF NOT EXISTS today_seen_at timestamptz" in forward
    assert "ADD COLUMN IF NOT EXISTS today_seen_key text" in forward
    assert "DEFAULT" not in forward.split("BEGIN;", 1)[1].upper().replace("DEFAULT PRIVILEGES", "")
    assert "DROP COLUMN IF EXISTS today_seen_key" in rollback
    assert "DROP COLUMN IF EXISTS today_seen_at" in rollback


def test_migration_420_is_held_out_of_the_normal_apply_run():
    from pathlib import Path

    root = Path(__file__).resolve().parents[1] / "migrations"
    policy = [line.split("\t") for line in (root / "forward-policy.tsv").read_text().splitlines()
              if line.startswith("420_")]
    assert len(policy) == 1 and policy[0][:3] == ["420_users_today_seen_at.sql", "pending_feature", "learner_today"]
    assert "No apply on merge" in policy[0][3]
    readme = (root / "README.md").read_text()
    assert "`420` is `pending_feature learner_today`" in readme


def test_reading_resume_uses_the_public_code_and_skips_a_paper_without_one():
    future = _iso(NOW + timedelta(hours=5))
    tables = {
        "sessions": [], "listening_test_attempts": [], "dictation_attempts": [],
        "reading_test_attempts": [
            {"id": "r1", "user_id": "u-1", "status": "in_progress", "test_id": "rt-gone",
             "started_at": _iso(NOW - timedelta(minutes=5)), "resume_expires_at": future},
            {"id": "r2", "user_id": "u-1", "status": "in_progress", "test_id": "rt1",
             "started_at": _iso(NOW - timedelta(minutes=9)), "resume_expires_at": future},
        ],
        "reading_tests": [{"id": "rt1", "test_id": "cam18-t1", "title": "C18 T1", "status": "published"}],
        "listening_tests": [],
    }
    items = st.build_resume(_DB(tables), "u-1", NOW)
    assert [i["href"] for i in items] == ["/core-player/launch?surface=reading_exam&test_id=cam18-t1"]


def test_stale_class_ledger_marks_assigned_degraded(monkeypatch):
    out = _run_today(_DB({"users": [{"id": "u-1"}]}), monkeypatch,
                     assigned=(True, [_row("x", due=_iso(NOW + timedelta(hours=1)))], True))
    assert out["degraded"] == ["assigned"]
    assert out["state"] == "learning"


def test_assigned_wrapper_runs_the_real_imports(monkeypatch):
    """The wrapper itself, not a stub: its body imports must resolve (a wrong
    module path would land every caller in `degraded`)."""
    from routers import class_student
    from services import class_membership_service

    calls = {}
    monkeypatch.setattr(class_student, "_student_for_user", lambda uid, name: {"id": "s1", "cohort_id": "c1"})
    monkeypatch.setattr(class_membership_service, "active_cohort_ids_for_student",
                        lambda _sb, student: calls.setdefault("student", student["id"]) and ["c1"])
    row = {"assignment": {"due_at": None}, "item_id": "a"}
    monkeypatch.setattr(class_student, "_visible_assignments",
                        lambda student, now, ids: calls.setdefault("ids", ids) and ([row], False))
    monkeypatch.setattr(class_student, "_visible_writing_gives", lambda *_a: ([], False))
    assert st._visible_assignments_for("u-1", "A", NOW) == (True, [row], False)
    assert calls == {"student": "s1", "ids": ["c1"]}


def test_assigned_wrapper_no_active_class(monkeypatch):
    from routers import class_student
    from services import class_membership_service

    monkeypatch.setattr(class_student, "_student_for_user", lambda *_a: {"id": "s1", "cohort_id": None})
    monkeypatch.setattr(class_membership_service, "active_cohort_ids_for_student", lambda *_a: [])
    monkeypatch.setattr(class_student, "_visible_writing_gives", lambda *_a: ([], False))
    assert st._visible_assignments_for("u-1", "A", NOW) == (False, [], False)


# ── G04 access, credits, open orders (TODAY-ACCESS-RENEW-1 / D-272) ───────────


def _g04_product(pid="p-online", cid="c-online", *, slug="ielts-6", title="IELTS 6.0",
                 kind="online", status="open"):
    return {
        "id": pid, "course_id": cid, "slug": slug, "kind": kind, "title": title,
        "short_title": "6.0", "features": ["speaking", "writing"],
        "review_mode": "ai_instant", "status": status, "archived_at": None,
    }


def _g04_access_item(*, expires_days=45, starts_days=-20, status="active", pid="p-online", cid="c-online",
                     eid="e-1", product=None, starts_at=None, expires_at=None):
    from services import entitlements as ent

    prod = _g04_product(pid, cid) if product is None else product
    starts = (NOW + timedelta(days=starts_days)) if starts_at is None else starts_at
    expires = (None if expires_days is None else NOW + timedelta(days=expires_days)) if expires_at is None else expires_at
    return ent.AccessItem(
        course_id=cid, product_id=pid, kind=prod.get("kind"), source="enrollment_order",
        starts_at=starts, expires_at=expires, status=status,
        review_mode="ai_instant", features=("speaking", "writing"),
        entitlement_id=eid, product=prod,
    )


def _wire_g04(monkeypatch, *, items=(), balance=None, courses=None, order_rows=(),
              metering=False, metering_error=False, read_error=None):
    from routers import me_access
    from services import entitlements as ent
    from services import retention_policy, runtime_flags

    bal = {"total": 0, "items": []} if balance is None else balance
    crs = {"c-online": {"id": "c-online", "code": "IELTS-6", "name": "IELTS 6.0"}} if courses is None else courses
    calls = {"reads": 0, "orders": 0}

    def _reads(uid):
        calls["reads"] += 1
        if read_error is not None:
            raise read_error
        open_map = {str(r["product_id"]): r["order_code"] for r in order_rows if r.get("product_id")}
        return (list(items), bal, crs, open_map, (None, None))

    def _open_rows(uid):
        calls["orders"] += 1
        if read_error is not None:
            raise read_error
        return list(order_rows)

    def _strict_flag(key, default=False):
        assert key == "credit_metering"
        if metering_error:
            raise runtime_flags.FlagLookupError("runtime_flags down")
        return metering

    monkeypatch.setattr(me_access, "_my_courses_reads", _reads)
    monkeypatch.setattr(ent, "fetch_open_order_rows", _open_rows)
    monkeypatch.setattr(retention_policy, "window_view", lambda *_a, **_k: (None, None))
    monkeypatch.setattr(runtime_flags, "is_enabled_strict", _strict_flag)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (False, [], False))
    monkeypatch.setattr(st, "_course_state_for", lambda _uid: (None, None))
    monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
    return calls


def test_g04_active_online_course_sets_learning_and_reads_once(monkeypatch):
    calls = _wire_g04(
        monkeypatch,
        items=[_g04_access_item(expires_days=45, status="active")],
        balance={"total": 12, "items": [
            {"entitlement_id": "e-1", "product_kind": "online", "balance": 12,
             "usable_from": _iso(NOW - timedelta(days=20))},
        ]},
    )
    out = asyncio.run(st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW))
    assert calls["reads"] == 1 and calls["orders"] == 1
    assert out["state"] == "learning"
    assert out["banner"] is None
    assert out["degraded"] == []
    assert len(out["access"]) == 1
    row = out["access"][0]
    assert (row["product_slug"], row["title"], row["kind"], row["state"], row["days_left"], row["can_renew"]) == (
        "ielts-6", "IELTS 6.0", "online", "active", 45, False,
    )
    assert out["credits"] == {
        "total": 12, "by_kind": {"online": 12},
        "by_skill": {"writing": 0, "speaking": 0}, "skill_total": None,
        "upcoming_balance": 0, "upcoming_from": None,
        "has_source": True, "metered": False,
    }


def test_g04_expiring_online_course_triggers_expiring_banner_unless_open_order(monkeypatch):
    _wire_g04(monkeypatch, items=[_g04_access_item(expires_days=5, status="active")])
    out = asyncio.run(st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW))
    assert out["state"] == "learning"
    assert out["access"][0]["can_renew"] is True
    assert out["banner"] == "expiring"

    # Open renewal order sets can_renew=False -> no expiring banner without needing orders.kind.
    _wire_g04(
        monkeypatch,
        items=[_g04_access_item(expires_days=5, status="active")],
        order_rows=[{"order_code": "AVER-ABC234", "product_id": "p-online", "status": "awaiting_transfer",
                     "product_title": "IELTS 6.0", "supplement_by": None}],
    )
    out_renewing = asyncio.run(
        st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW)
    )
    assert out_renewing["state"] == "learning"
    assert out_renewing["access"][0]["can_renew"] is False
    assert out_renewing["banner"] is None


def test_g04_expired_online_without_class_surfaces_expired_banner_and_excludes_revoked(monkeypatch):
    _wire_g04(monkeypatch, items=[_g04_access_item(expires_days=-2, status="expired")])
    out = asyncio.run(st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW))
    assert out["state"] == "no_course"
    assert out["banner"] == "expired"
    assert out["access"][0]["can_renew"] is True

    # Revoked alone must NOT trigger expired banner or can_renew.
    _wire_g04(monkeypatch, items=[_g04_access_item(expires_days=10, status="revoked")])
    out_revoked = asyncio.run(
        st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW)
    )
    assert out_revoked["state"] == "no_course"
    assert out_revoked["banner"] is None
    assert out_revoked["access"][0]["can_renew"] is False

    # Expired + revoked still triggers expired banner (revoked is ignored in "all expired").
    _wire_g04(
        monkeypatch,
        items=[
            _g04_access_item(expires_days=-3, status="expired", eid="e-exp", pid="p-1"),
            _g04_access_item(expires_days=10, status="revoked", eid="e-rev", pid="p-2",
                             product=_g04_product("p-2", "c-online", slug="ielts-7", title="IELTS 7.0")),
        ],
    )
    out_mixed = asyncio.run(
        st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW)
    )
    assert out_mixed["state"] == "no_course"
    assert out_mixed["banner"] == "expired"
    by_slug = {r["product_slug"]: r for r in out_mixed["access"]}
    assert by_slug["ielts-6"]["can_renew"] is True
    assert by_slug["ielts-7"]["can_renew"] is False


def test_g04_awaiting_transfer_order_sets_order_pending(monkeypatch):
    supp = _iso(NOW + timedelta(days=2)).replace("+00:00", "Z")
    _wire_g04(
        monkeypatch,
        order_rows=[{
            "order_code": "AVER-XYZ789",
            "product_id": "p-online",
            "status": "awaiting_transfer",
            "product_title": "IELTS 6.0",
            "supplement_by": supp,
        }],
    )
    out = asyncio.run(st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW))
    assert out["state"] == "order_pending"
    assert out["banner"] is None
    assert out["orders_open"] == [{
        "order_code": "AVER-XYZ789",
        "product_id": "p-online",
        "status": "awaiting_transfer",
        "product_title": "IELTS 6.0",
        "supplement_by": supp,
    }]


def test_g04_out_of_credits_gated_strictly_by_credit_metering_and_has_source(monkeypatch):
    zero_with_source = {"total": 0, "items": [
        {"entitlement_id": "e-1", "product_kind": "online", "balance": 0,
         "usable_from": _iso(NOW - timedelta(days=10))},
    ]}
    active_item = [_g04_access_item(expires_days=45, status="active")]

    # 1) total=0 + source + credit_metering OFF -> no banner.
    _wire_g04(monkeypatch, items=active_item, balance=zero_with_source, metering=False)
    out_off = asyncio.run(st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW))
    assert out_off["state"] == "learning"
    assert out_off["banner"] is None

    # 2) total=0 + source + FlagLookupError -> no banner, not degraded.
    _wire_g04(monkeypatch, items=active_item, balance=zero_with_source, metering_error=True)
    out_err = asyncio.run(st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW))
    assert out_err["banner"] is None and out_err["degraded"] == []

    # 3) total=0 + NO source (legacy class learner) + credit_metering ON -> credits None, no banner.
    _wire_g04(monkeypatch, items=[], balance={"total": 0, "items": []}, metering=True)
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [], False))
    out_no_src = asyncio.run(
        st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW)
    )
    assert out_no_src["state"] == "learning"
    assert out_no_src["credits"] is None and out_no_src["banner"] is None

    # 4) total=0 + source + credit_metering ON -> out_of_credits banner.
    _wire_g04(monkeypatch, items=active_item, balance=zero_with_source, metering=True)
    out_on = asyncio.run(st.get_today_concurrent(lambda: _DB({"users": [{"id": "u-1"}]}), "u-1", name="Minh", now=NOW))
    assert out_on["state"] == "learning"
    assert out_on["banner"] == "out_of_credits"
    assert out_on["credits"] == {
        "total": 0, "by_kind": {"online": 0},
        "by_skill": {"writing": 0, "speaking": 0}, "skill_total": None,
        "upcoming_balance": 0, "upcoming_from": None,
        "has_source": True, "metered": True,
    }


def test_g04_renew_credits_usable_from_cases_and_response_model(monkeypatch, api):
    client, student_home = api
    db = _DB({"users": [{"id": "u-1"}]})
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)

    real_now = datetime.now(timezone.utc)
    renewal_starts = (real_now + timedelta(days=5)).replace(hour=17, minute=30, second=0, microsecond=0)
    renewal_expires = renewal_starts + timedelta(days=90)
    renewal_starts_iso = renewal_starts.isoformat().replace("+00:00", "Z")

    # Case (i): learner spent all credits of the current term (e-old, ~5 days left)
    # and renewed early (e-new starts when e-old expires, balance=10).
    _wire_g04(
        monkeypatch,
        items=[
            _g04_access_item(
                eid="e-old", starts_at=real_now - timedelta(days=25),
                expires_at=renewal_starts, status="active",
            ),
            _g04_access_item(eid="e-new", starts_at=renewal_starts, expires_at=renewal_expires, status="active"),
        ],
        balance={
            "total": 0,
            "items": [
                {"entitlement_id": "e-old", "product_kind": "online", "balance": 0,
                 "usable_from": _iso(real_now - timedelta(days=25))},
                {"entitlement_id": "e-new", "product_kind": "online", "balance": 10,
                 "usable_from": _iso(renewal_starts)},
            ],
        },
        metering=True,
    )
    res_i = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res_i.status_code == 200, res_i.text
    body_i = res_i.json()
    assert body_i["state"] == "learning"
    assert body_i["banner"] == "credits_upcoming"
    assert body_i["credits"] == {
        "total": 0,
        "by_kind": {"online": 0},
        "by_skill": {"writing": 0, "speaking": 0},
        "skill_total": None,
        "upcoming_balance": 10,
        "upcoming_from": renewal_starts_iso,
        "has_source": True,
        "metered": True,
    }

    # Case (ii): credit_valid_days shorter than entitlement duration — old credit book
    # closed early (absent from fn_credit_balance.items) and carry moved onto e-new
    # whose starts_at is still in the future.
    later_starts = (real_now + timedelta(days=10)).replace(hour=17, minute=30, second=0, microsecond=0)
    later_starts_iso = later_starts.isoformat().replace("+00:00", "Z")
    _wire_g04(
        monkeypatch,
        items=[
            _g04_access_item(
                eid="e-old-closed", starts_at=real_now - timedelta(days=20),
                expires_at=later_starts, status="active",
            ),
            _g04_access_item(
                eid="e-new-carry", starts_at=later_starts,
                expires_at=later_starts + timedelta(days=90), status="active",
            ),
        ],
        balance={
            "total": 0,
            "items": [
                {"entitlement_id": "e-new-carry", "product_kind": "online", "balance": 13,
                 "carry_balance": 3, "usable_from": _iso(later_starts)},
            ],
        },
        metering=True,
    )
    res_ii = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res_ii.status_code == 200, res_ii.text
    body_ii = res_ii.json()
    assert body_ii["state"] == "learning"
    assert body_ii["banner"] == "credits_upcoming"
    assert body_ii["credits"] == {
        "total": 0,
        "by_kind": {"online": 0},
        "by_skill": {"writing": 0, "speaking": 0},
        "skill_total": None,
        "upcoming_balance": 13,
        "upcoming_from": later_starts_iso,
        "has_source": True,
        "metered": True,
    }

    # Multiple future grants on different dates count only grants starting at the
    # earliest usable_from; grants tied on the earliest timestamp sum together.
    second_prod = _g04_product("p-2", "c-2", slug="speaking-7", title="Speaking 7.0")
    built_multi = st._build_credits({
        "total": 0,
        "items": [
            {"entitlement_id": "e-2", "product_kind": "online", "balance": 8,
             "usable_from": _iso(later_starts)},
            {"entitlement_id": "e-1", "product_kind": "online", "balance": 10,
             "usable_from": _iso(renewal_starts)},
            {"entitlement_id": "e-3", "product_kind": "online", "balance": 5,
             "usable_from": _iso(renewal_starts)},
        ],
    }, real_now)
    assert built_multi["upcoming_balance"] == 15
    assert built_multi["upcoming_from"] == renewal_starts_iso

    _wire_g04(
        monkeypatch,
        items=[
            _g04_access_item(eid="e-zero-future", starts_at=renewal_starts,
                             expires_at=renewal_expires, status="active",
                             pid="p-2", cid="c-2", product=second_prod),
        ],
        balance={
            "total": 0,
            "items": [
                {"entitlement_id": "e-zero-future", "product_kind": "online", "balance": 0,
                 "usable_from": _iso(renewal_starts)},
            ],
        },
        metering=True,
    )
    res_zero = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res_zero.status_code == 200, res_zero.text
    assert res_zero.json()["banner"] == "out_of_credits"
    assert res_zero.json()["credits"]["upcoming_balance"] == 0
    assert res_zero.json()["credits"]["upcoming_from"] is None


def test_g04_read_failure_marks_access_degraded_without_500_on_http_route(monkeypatch, api):
    client, student_home = api
    db = _DB({"users": [{"id": "u-1", "target_band": 7.0}]})
    monkeypatch.setattr(student_home, "thread_supabase_admin", lambda: db)
    _wire_g04(monkeypatch, read_error=RuntimeError("g04 down"))
    res = client.get("/api/student/today", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["degraded"] == ["access"]
    assert body["access"] == [] and body["credits"] is None and body["orders_open"] == []
    assert body["state"] == "no_course" and body["banner"] is None
    assert body["goal"]["target_band"] == 7.0


def test_g04_join_helpers_and_inactive_order_pending_skip_class_tables(monkeypatch):
    from routers import me_access
    from services import entitlements as ent
    from services import retention_policy

    supp_dt = NOW + timedelta(days=1)
    fake_db = _DB({
        "users": [{"id": "u-1"}],
        "entitlements": [],
        "enrollment_orders": [
            {
                "order_code": "AVER-NEW999",
                "user_id": "u-1",
                "product_id": "p-online",
                "status": "needs_info",
                "product_title": "IELTS Writing 6.5",
                "supplement_by": supp_dt.isoformat(),
                "created_at": _iso(NOW - timedelta(minutes=5)),
            },
            {
                "order_code": "AVER-OTHER1",
                "user_id": "u-2",
                "product_id": "p-online",
                "status": "awaiting_transfer",
                "product_title": "Other",
                "supplement_by": None,
                "created_at": _iso(NOW),
            },
        ],
    })
    monkeypatch.setattr(ent, "supabase_admin", fake_db)
    monkeypatch.setattr(me_access, "fetch_credit_balance", lambda _uid: {"total": 0, "items": []})
    monkeypatch.setattr(me_access, "fetch_courses", lambda _ids: {})
    monkeypatch.setattr(retention_policy, "enabled", lambda: True)
    monkeypatch.setattr(retention_policy, "after_expiry_days", lambda: 45)
    monkeypatch.setattr(
        ent,
        "fetch_membership_course_ids",
        lambda _uid: (_ for _ in ()).throw(AssertionError("inactive learner must not query class memberships")),
    )

    rows = st._orders_open_for("u-1")
    assert rows == [{
        "order_code": "AVER-NEW999",
        "product_id": "p-online",
        "status": "needs_info",
        "product_title": "IELTS Writing 6.5",
        "supplement_by": supp_dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"),
    }]
    assert st._credits_for("u-1") is None

    out_inactive = asyncio.run(
        st.get_today_concurrent(lambda: fake_db, "u-1", name="Minh", now=NOW, active=False)
    )
    assert out_inactive["state"] == "order_pending"
    assert out_inactive["orders_open"] == rows
    assert out_inactive["degraded"] == []

    # Expired online entitlement produces window.mode == "until" under real retention_policy.window_view;
    # active=False must still pass user_id=None so class memberships are never queried.
    fake_db.tables["products"] = [{
        "id": "p-online",
        "course_id": "c-w6",
        "slug": "writing-6",
        "kind": "online",
        "title": "IELTS Writing 6.5",
        "short_title": "Writing 6.5",
        "status": "open",
        "is_public": True,
        "archived_at": None,
    }]
    fake_db.tables["entitlements"] = [{
        "id": "ent-expired-1",
        "user_id": "u-1",
        "product_id": "p-online",
        "course_id": "c-w6",
        "kind": "online",
        "source": "enrollment_order",
        "starts_at": _iso(NOW - timedelta(days=95)),
        "expires_at": _iso(NOW - timedelta(days=5)),
        "revoked_at": None,
        "created_at": _iso(NOW - timedelta(days=95)),
    }]
    out_expired_inactive = asyncio.run(
        st.get_today_concurrent(lambda: fake_db, "u-1", name="Minh", now=NOW, active=False)
    )
    assert out_expired_inactive["degraded"] == []


# ── TODAY-FIRST-DAY-1 (D-274): first_day vs learning progress detection ───────


def _first_lesson_card(code="IELTS-6", lesson_code="B01"):
    return {
        "course_code": code,
        "course_name": "IELTS 6.0",
        "stage_no": 1,
        "lesson_code": lesson_code,
        "lesson_no": 1,
        "lesson_count": 12,
        "title": "Bốn tiêu chí chấm Writing",
        "video_seconds": 600,
        "practice_items": 3,
        "resume_seconds": 0,
        "href": f"/course/learn/{code}/{lesson_code}",
    }


def test_first_day_progress_rules_and_fallbacks(monkeypatch, caplog):
    import logging

    items_new_and_old = [
        _g04_access_item(expires_days=45, status="active", pid="p-new", cid="c-new", eid="e-new"),
        _g04_access_item(
            expires_days=-5, status="expired", pid="p-old", cid="c-old", eid="e-old",
            product=_g04_product("p-old", "c-old", slug="ielts-old", title="IELTS cũ"),
        ),
    ]
    courses_map = {
        "c-new": {"id": "c-new", "code": "IELTS-6", "name": "IELTS 6.0"},
        "c-old": {"id": "c-old", "code": "OLD", "name": "IELTS cũ"},
    }
    lessons = [
        {"id": "l-new-1", "course_id": "c-new"},
        {"id": "l-old-1", "course_id": "c-old"},
    ]

    def _run_case(progress_rows, *, fail=(), has_class=False, next_card=_first_lesson_card()):
        calls = _wire_g04(monkeypatch, items=items_new_and_old, courses=courses_map)
        monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (has_class, [], False))
        monkeypatch.setattr(st, "_course_state_for", lambda _uid: (next_card, None))
        monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
        db = _DB(
            {
                "users": [{"id": "u-1"}],
                "course_lessons": lessons,
                "course_lesson_progress": progress_rows,
            },
            fail=fail,
        )
        out = asyncio.run(st.get_today_concurrent(lambda: db, "u-1", name="Minh", now=NOW))
        return out, calls

    # 1) 0 progress rows on active online course -> first_day (and _my_courses_reads called once).
    out_zero, calls = _run_case([])
    assert out_zero["state"] == "first_day" and calls["reads"] == 1
    assert out_zero["next_lesson"]["href"] == "/course/learn/IELTS-6/B01"

    # 2) Class learner buying a new online course with 0 progress -> still first_day.
    out_class_plus_new, _ = _run_case([], has_class=True)
    assert out_class_plus_new["state"] == "first_day"

    # 3) Row with BOTH opened_at=None and completed_at=None -> still first_day.
    out_unopened, _ = _run_case([
        {"user_id": "u-1", "lesson_id": "l-new-1", "opened_at": None, "completed_at": None},
    ])
    assert out_unopened["state"] == "first_day"

    # 4) Progress ONLY on another expired course (or another user) -> still first_day for new active course.
    out_other_course, _ = _run_case([
        {"user_id": "u-1", "lesson_id": "l-old-1", "opened_at": _iso(NOW - timedelta(days=40)), "completed_at": _iso(NOW - timedelta(days=40))},
        {"user_id": "u-2", "lesson_id": "l-new-1", "opened_at": _iso(NOW - timedelta(hours=1)), "completed_at": None},
    ])
    assert out_other_course["state"] == "first_day"

    # 5) opened_at (or completed_at) present on active online course -> learning.
    out_opened, _ = _run_case([
        {"user_id": "u-1", "lesson_id": "l-new-1", "opened_at": _iso(NOW - timedelta(minutes=10)), "completed_at": None},
    ])
    assert out_opened["state"] == "learning"

    out_completed, _ = _run_case([
        {"user_id": "u-1", "lesson_id": "l-new-1", "opened_at": None, "completed_at": _iso(NOW - timedelta(minutes=5))},
    ])
    assert out_completed["state"] == "learning"

    # 6) Read error on course_lesson_progress -> first_day falls back to learning without failing the route;
    #    returning (D-235) also reads course_lesson_progress and reports degraded=["returning"] per spec.
    caplog.set_level(logging.WARNING, logger=st.__name__)
    out_err, _ = _run_case([], fail=("course_lesson_progress",))
    assert out_err["state"] == "learning" and out_err["degraded"] == ["returning"]
    assert any("lesson progress check failed" in r.getMessage() for r in caplog.records)

    # 7) next_lesson is None -> downgrades first_day to learning so an empty first-day block never renders.
    out_no_lesson, _ = _run_case([], next_card=None)
    assert out_no_lesson["state"] == "learning" and out_no_lesson["next_lesson"] is None

    # 8) Class-only learner (no online course) -> learning without access touching course_lesson_progress;
    #    returning (D-235) still reads course_lesson_progress and reports degraded=["returning"] on failure.
    _wire_g04(monkeypatch, items=[])
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a: (True, [], False))
    monkeypatch.setattr(st, "_course_state_for", lambda _uid: (None, None))
    monkeypatch.setattr(st, "_mock_exams_for", lambda _uid, _sb=None: [])
    db_class_only = _DB({"users": [{"id": "u-1"}]}, fail=("course_lesson_progress",))
    out_class_only = asyncio.run(st.get_today_concurrent(lambda: db_class_only, "u-1", name="Minh", now=NOW))
    assert out_class_only["state"] == "learning" and out_class_only["degraded"] == ["returning"]
