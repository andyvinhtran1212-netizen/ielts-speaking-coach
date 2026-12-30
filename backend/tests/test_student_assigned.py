"""LEARNERCORE-0063 amendment 3, T30a: GET /api/student/assigned.

The list comes from the T13 wrapper over `_visible_assignments`;
these tests pin the four fields the service adds (`group`, `action`,
`accepting`, `self_practice_available`), the pass-through of the base element
and of `homework_stale`, the degraded path, the route, and the FR-103 write
rule: the two ledger reconcilers can write only the caller's ledger items.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest

from services import student_assigned as sa
from services import student_today as st

NOW = datetime(2026, 11, 23, 3, 0, tzinfo=timezone.utc)  # 10:00 in Vietnam


@pytest.fixture(autouse=True)
def _no_grants(monkeypatch):
    # No re-practice grant unless a test says so (test_granted_courses.py has them).
    monkeypatch.setattr(sa, "read_repractice_courses", lambda *_a: [])


def _iso(dt):
    return dt.isoformat()


def _row(item_id, skill="speaking", *, due=None, submitted=None, state="assigned",
         missing=None, **extra):
    if missing is None:
        missing = bool(not submitted and due and due < NOW)
    row = {
        "item_id": item_id,
        "state": state,
        "submitted_at": _iso(submitted) if submitted else None,
        "score": None,
        "passed_at": None,
        "course_action": None,
        "writing_expected": False,
        "is_late": False,
        "is_missing": missing,
        "assignment": {
            "id": f"a-{item_id}", "cohort_id": "c1", "cohort_name": None,
            "title": f"Bài {item_id}", "skill": skill, "instructions": None,
            "due_at": _iso(due) if due else None, "content_config": {},
        },
    }
    row.update(extra)
    return row


def _writing(item_id, *, due=None, submitted=None, status="pending", review_state=None,
             band=None, result_path=None):
    row = _row(item_id, "writing", due=due, submitted=submitted, state=status)
    row.update({
        "review_state": review_state or ("submitted" if submitted else "not_submitted"),
        "band": band,
        "result_path": result_path,
    })
    return row


def _get(monkeypatch, rows, *, has_class=True, stale=False):
    # No paper is open to self-practice unless a test says so (T30b has its own tests).
    monkeypatch.setattr(sa, "_self_practice_open_ids", lambda *_a, **_k: set())
    # No class row is tied to a session unless a test says so (T30c has its own tests).
    monkeypatch.setattr(sa, "_lesson_links", lambda *_a, **_k: ({}, True))
    # No class has a name unless a test says so (item 609 has its own tests).
    monkeypatch.setattr(sa, "_cohort_names", lambda *_a, **_k: {})
    monkeypatch.setattr(st, "_visible_assignments_for",
                        lambda *_a, **_k: (has_class, rows, stale))
    return sa.get_assigned("u-1", "A", NOW)


def _by_id(out):
    return {row["item_id"]: row for row in out["items"]}


# ── groups (FR-096) ───────────────────────────────────────────────────────────


def test_four_groups_from_fake_data(monkeypatch):
    rows = [
        _row("todo", "listening", due=NOW + timedelta(days=2)),
        _row("closed", "reading", due=NOW - timedelta(hours=1)),
        _writing("graded", submitted=NOW - timedelta(days=1), status="graded",
                 review_state="graded"),
        _row("spoken", "speaking", submitted=NOW - timedelta(hours=3), state="submitted",
             score=6.5),
    ]
    items = _by_id(_get(monkeypatch, rows))
    assert {k: v["group"] for k, v in items.items()} == {
        "todo": "todo", "closed": "overdue", "graded": "awaiting_review", "spoken": "returned",
    }
    assert items["todo"]["accepting"] is True and items["todo"]["action"] == "start"
    assert items["closed"]["accepting"] is False and items["closed"]["action"] == "none"
    assert items["graded"]["action"] == "review_submitted"
    assert items["spoken"]["action"] == "result"


def test_reopened_course_retake_is_todo_not_returned(monkeypatch):
    """HOLD patch: a failed course hand-in whose deadline the teacher extended
    (`course_action=retake`) is work again even with a submitted_at."""
    row = _row("c", "course", due=NOW + timedelta(days=1),
               submitted=NOW - timedelta(days=2), state="submitted", course_action="retake")
    item = _get(monkeypatch, [row])["items"][0]
    assert item["group"] == "todo"
    assert item["action"] == "start"
    assert item["accepting"] is True


def test_reopened_course_work_past_its_deadline_is_overdue(monkeypatch):
    row = _row("c", "course", due=NOW - timedelta(hours=1),
               submitted=NOW - timedelta(days=2), state="submitted",
               course_action="retake")
    item = _get(monkeypatch, [row])["items"][0]
    assert (item["group"], item["accepting"], item["action"]) == ("overdue", False, "none")


def test_course_timer_ran_out_before_the_deadline_is_not_accepting(monkeypatch):
    """CR #2573: `expired_pending` (timer over, hand-in being collected) takes
    no new work even though the deadline is still ahead; it opens the read-only
    "Đang thu bài" lane like /my-class."""
    row = _row("c", "course", due=NOW + timedelta(days=1), state="opened",
               course_action="expired_pending")
    item = _get(monkeypatch, [row])["items"][0]
    assert item["accepting"] is False
    assert item["group"] == "overdue"
    assert item["action"] == "review_submitted"


def test_course_review_before_the_deadline_is_not_accepting(monkeypatch):
    """CR #2573: a passed course hand-in (`review`) is not accepting just
    because its deadline is still ahead."""
    row = _row("c", "course", due=NOW + timedelta(days=1),
               submitted=NOW - timedelta(days=1), state="submitted", course_action="review")
    item = _get(monkeypatch, [row])["items"][0]
    assert (item["accepting"], item["group"], item["action"]) == (False, "returned", "result")


def test_course_review_is_returned_with_result(monkeypatch):
    row = _row("c", "course", submitted=NOW - timedelta(days=1), state="submitted",
               course_action="review")
    item = _get(monkeypatch, [row])["items"][0]
    assert (item["group"], item["action"]) == ("returned", "result")


def test_course_continue_is_resume(monkeypatch):
    row = _row("c", "course", due=NOW + timedelta(days=1), state="opened",
               course_action="continue")
    assert _get(monkeypatch, [row])["items"][0]["action"] == "resume"


def test_no_deadline_is_todo(monkeypatch):
    item = _get(monkeypatch, [_row("n", "reading")])["items"][0]
    assert (item["group"], item["accepting"], item["action"]) == ("todo", True, "start")


def test_opened_ledger_task_is_resume(monkeypatch):
    row = _row("o", "listening", due=NOW + timedelta(days=1), state="opened")
    assert _get(monkeypatch, [row])["items"][0]["action"] == "resume"


def test_unreadable_deadline_is_not_accepting(monkeypatch):
    """`is_accepting_submissions` refuses an unreadable due_at; the page must
    not offer "Làm bài" for a task every hand-in route would refuse."""
    row = _row("u", "speaking")
    row["assignment"]["due_at"] = "not-a-date"
    item = _get(monkeypatch, [row])["items"][0]
    assert item["accepting"] is False
    assert item["group"] == "overdue"


# ── Writing ───────────────────────────────────────────────────────────────────


def test_overdue_writing_is_still_accepting_by_the_writing_rule(monkeypatch):
    """The Writing submit route has no deadline cutoff: an overdue `pending`
    give is still taken, so it is overdue AND accepting, with "Làm bài"."""
    row = _writing("w", due=NOW - timedelta(days=1))
    item = _get(monkeypatch, [row])["items"][0]
    assert item["accepting"] is True
    assert item["group"] == "overdue"
    assert item["action"] == "start"


def test_writing_graded_has_no_band(monkeypatch):
    row = _writing("w", submitted=NOW - timedelta(days=1), status="graded",
                   review_state="graded", band=None)
    item = _get(monkeypatch, [row])["items"][0]
    assert item["group"] == "awaiting_review"
    assert item["band"] is None


def test_writing_returned_with_result_path(monkeypatch):
    row = _writing("w", submitted=NOW - timedelta(days=2), status="returned",
                   review_state="returned", band=6.5, result_path="/writing/result?essay_id=e1")
    item = _get(monkeypatch, [row])["items"][0]
    assert (item["group"], item["action"], item["band"]) == ("returned", "result", 6.5)


# ── self-practice hook ──────────────────────────────────────────────────────


def test_self_practice_is_hidden_when_no_paper_is_open(monkeypatch):
    rows = [_row("closed", "reading", due=NOW - timedelta(hours=1)),
            _row("c", "course", due=NOW - timedelta(hours=1), course_action="closed")]
    for item in _get(monkeypatch, rows)["items"]:
        assert item["self_practice_available"] is False
        assert item["action"] != "self_practice"


def test_self_practice_hook_only_marks_closed_unsubmitted_supported_skills():
    rows = [
        _row("closed", "reading", due=NOW - timedelta(hours=1)),
        _row("open", "reading", due=NOW + timedelta(days=1)),
        _row("done", "reading", submitted=NOW - timedelta(days=1), state="submitted"),
        _row("course", "course", due=NOW - timedelta(hours=1), course_action="closed"),
        _row("vocab", "vocab", due=NOW - timedelta(hours=1)),
    ]
    seen = {}

    def everything_open(candidates):
        seen["ids"] = sorted(r["item_id"] for r in candidates)
        return {r["item_id"] for r in rows}  # claims too much on purpose

    items = {r["item_id"]: r for r in sa.decorate(rows, NOW, open_ids=everything_open)}
    assert seen["ids"] == ["closed"]
    assert [k for k, v in items.items() if v["self_practice_available"]] == ["closed"]
    assert items["closed"]["action"] == "self_practice"
    assert items["course"]["self_practice_available"] is False


# ── payload ───────────────────────────────────────────────────────────────────


def test_base_element_is_passed_through_unchanged(monkeypatch):
    row = _row("x", "listening", due=NOW + timedelta(days=1), score=None)
    item = _get(monkeypatch, [dict(row)])["items"][0]
    for key, value in row.items():
        assert item[key] == value


def test_homework_stale_is_passed_through(monkeypatch):
    out = _get(monkeypatch, [_row("x")], stale=True)
    assert out["homework_stale"] is True
    assert out["degraded"] == []


def test_no_class(monkeypatch):
    out = _get(monkeypatch, [], has_class=False)
    assert out == {"has_class": False, "items": [], "assigned_total_open": 0, "repractice": [],
                   "homework_stale": False, "degraded": []}


def test_a_failed_list_read_is_degraded_not_empty(monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("db down")
    monkeypatch.setattr(st, "_visible_assignments_for", boom)
    out = sa.get_assigned("u-1", "A", NOW)
    assert out["degraded"] == ["items"]
    assert out["items"] == []
    assert out["assigned_total_open"] is None


def _old_writing():
    return [_writing("soon", due=NOW + timedelta(days=2)),
            *(_writing(f"late{days}", due=NOW - timedelta(days=days)) for days in (3, 20, 40))]


def test_card_number_leaves_out_old_overdue_work_the_list_keeps(monkeypatch):
    # Item 1268: the same number as /course, which counts by the 14-day rule.
    from services import student_course as sc
    out = _get(monkeypatch, _old_writing())
    assert out["assigned_total_open"] == 2
    assert out["assigned_total_open"] == sc._assigned_open_for("u-1", "A", NOW)[0]
    assert {row["item_id"] for row in out["items"]} == {"soon", "late3", "late20", "late40"}


def test_card_number_is_zero_when_only_old_overdue_work_is_left(monkeypatch):
    out = _get(monkeypatch, _old_writing()[2:])
    assert out["assigned_total_open"] == 0 and len(out["items"]) == 2


def test_a_failed_count_costs_the_number_not_the_list(monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("bad row")
    monkeypatch.setattr(st, "build_assigned", boom)
    out = _get(monkeypatch, _old_writing())
    assert out["assigned_total_open"] is None
    assert out["degraded"] == [] and len(out["items"]) == 4


def test_reads_only_the_callers_rows(monkeypatch):
    calls = []
    monkeypatch.setattr(st, "_visible_assignments_for",
                        lambda uid, name, now, *, reconcile_student_only:
                        calls.append((uid, name, now, reconcile_student_only)) or (True, [], False))
    sa.get_assigned("u-1", "A", NOW)
    assert calls == [("u-1", "A", NOW, True)]


# ── FR-103: unreconciled data, and nothing but the reconcilers writes ─────────


class _Res:
    def __init__(self, data):
        self.data = data
        self.count = len(data)


class _Q:
    def __init__(self, db, table):
        self.db, self.table, self.filters = db, table, []
        self.update_values = None

    def select(self, *_a, **_k):
        return self

    def eq(self, f, v):
        self.filters.append(lambda r: str(r.get(f)) == str(v))
        return self

    def in_(self, f, vs):
        vs = {str(v) for v in vs}
        self.filters.append(lambda r: str(r.get(f)) in vs)
        return self

    def or_(self, expression):
        # The fixture has no Black Eye papers.
        assert self.table == "listening_tests" and not self.db.tables.get(self.table)
        assert "metadata->blackeye.not.is.null" in expression
        return self

    def is_(self, f, _v):
        self.filters.append(lambda r: r.get(f) is None)
        return self

    @property
    def not_(self):
        q = self

        class _Not:
            def is_(self, f, _v):
                q.filters.append(lambda r: r.get(f) is not None)
                return q
        return _Not()

    def order(self, *_a, **_k):
        return self

    def range(self, *_a):
        return self

    def limit(self, *_a):
        return self

    def _write(self, *_a, **_k):
        self.db.writes.append(self.table)
        return self

    insert = upsert = delete = _write

    def update(self, values):
        self.update_values = values
        return self

    def execute(self):
        rows = [r for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
        if self.update_values is not None:
            self.db.writes.extend((self.table, row["id"]) for row in rows)
            for row in rows:
                row.update(self.update_values)
        return _Res([dict(row) for row in rows])


class _DB:
    def __init__(self, tables):
        self.tables, self.writes = tables, []

    def table(self, name):
        return _Q(self, name)


def _two_student_ledger_db():
    students = ["s1", "s2"]
    finished = _iso(NOW - timedelta(hours=1))
    db = _DB({
        "students": [
            {"id": student, "user_id": f"u-{number}", "cohort_id": "c1"}
            for number, student in enumerate(students, start=1)
        ],
        "student_cohort_memberships": [
            {"id": student, "student_id": student, "cohort_id": "c1", "is_active": True}
            for student in students
        ],
        "class_assignment_items": [
            {"id": f"{skill}-{student}", "assignment_id": skill, "student_id": student,
             "submitted_at": None, "state": "assigned", "score": None}
            for skill in ("reading", "course") for student in students
        ],
        "class_assignments": [
            {"id": skill, "cohort_id": "c1", "skill": skill, "status": "published",
             "publish_at": None, "due_at": _iso(NOW + timedelta(days=1)),
             "title": skill, "content_id": bank, "content_config": {}}
            for skill, bank in (("reading", "paper"), ("course", "bank"))
        ],
        "reading_test_attempts": [
            {"id": f"attempt-{student}", "class_assignment_item_id": f"reading-{student}",
             "status": "submitted", "submitted_at": finished, "band_estimate": 6}
            for student in students
        ],
        "course_writing_submissions": [
            {"id": f"essay-{student}", "class_assignment_item_id": f"course-{student}",
             "graded_at": finished, "total": 8, "clean": 8}
            for student in students
        ],
        "quiz_questions": [{"id": "prompt", "bank_id": "bank", "qid": "prompt", "type": "writing"}],
    })
    return db, finished


def test_assigned_reconciles_only_the_callers_reading_and_course_ledgers():
    import database
    from routers import class_student
    from services import quiz_service

    db, finished = _two_student_ledger_db()
    with patch.object(class_student, "supabase_admin", db), \
         patch.object(quiz_service, "supabase_admin", db), \
         patch.object(database, "supabase_admin", db):
        out = sa.get_assigned("u-1", "A", NOW)
        replay = sa.get_assigned("u-1", "A", NOW)

    items = _by_id(out)
    assert set(items) == {"reading-s1", "course-s1"}
    assert items["reading-s1"]["group"] == "returned"
    assert items["reading-s1"]["action"] == "result"
    assert all(item["submitted_at"] == finished for item in items.values())
    assert out["homework_stale"] is False
    assert replay == out
    assert db.writes == [
        ("class_assignment_items", "reading-s1"),
        # Writing-only: the verdict first, then the hand-in receipt (1170).
        ("class_assignment_items", "course-s1"),
        ("class_assignment_items", "course-s1"),
    ]

    # Teacher-style batch calls still repair the other learner's pending items.
    assert class_student.reconcile_test_attempts(db, db.tables["class_assignments"]) == 1
    assert class_student.reconcile_course_items(db, ["course"]) == 1
    assert db.writes[-3:] == [
        ("class_assignment_items", "reading-s2"),
        ("class_assignment_items", "course-s2"),
        ("class_assignment_items", "course-s2"),
    ]


def test_read_only_assignment_view_projects_both_ledgers_without_writing():
    import database
    from routers import class_student
    from services import quiz_service

    db, finished = _two_student_ledger_db()
    # The quiz is already passed; the assignment is waiting for its writing receipt.
    next(row for row in db.tables["class_assignment_items"] if row["id"] == "course-s1")["passed_at"] = finished
    # The other learner has pending work without evidence of a hand-in.
    db.tables["reading_test_attempts"] = db.tables["reading_test_attempts"][:1]
    db.tables["course_writing_submissions"] = db.tables["course_writing_submissions"][:1]
    with patch.object(class_student, "supabase_admin", db), \
         patch.object(quiz_service, "supabase_admin", db), \
         patch.object(database, "supabase_admin", db):
        has_a, a, stale_a = st._visible_assignments_for("u-1", "A", NOW, read_only=True)
        has_b, b, stale_b = st._visible_assignments_for("u-2", "B", NOW, read_only=True)

    assert has_a and has_b and not stale_a and not stale_b
    assert {row["item_id"] for row in a} == {"reading-s1", "course-s1"}
    assert {row["item_id"] for row in b} == {"reading-s2", "course-s2"}
    assert {row["submitted_at"] for row in a} == {finished}
    assert st.build_assigned(a, NOW)["assigned_total_open"] == 0
    assert st.build_assigned(b, NOW)["assigned_total_open"] == 2
    assert db.writes == []
    assert all(row["submitted_at"] is None for row in db.tables["class_assignment_items"])


def test_assigned_page_keeps_closed_and_old_overdue_rows_when_today_drops_them():
    import database
    from routers import class_student
    from services import quiz_service

    db, _ = _two_student_ledger_db()
    db.tables["reading_test_attempts"] = []
    db.tables["course_writing_submissions"] = []
    db.tables["class_assignments"] = [
        {"id": "reading", "cohort_id": "c1", "skill": "reading", "status": "published",
         "publish_at": None, "due_at": _iso(NOW - timedelta(days=2)),
         "title": "Reading closed", "content_id": "paper", "content_config": {}},
        {"id": "course", "cohort_id": "c1", "skill": "writing", "status": "published",
         "publish_at": None, "due_at": _iso(NOW - timedelta(days=20)),
         "title": "Writing old", "content_id": "bank", "content_config": {}},
    ]
    db.tables["class_assignment_items"] = [
        {"id": "reading-s1", "assignment_id": "reading", "student_id": "s1",
         "submitted_at": None, "state": "assigned", "score": None},
        {"id": "writing-s1", "assignment_id": "course", "student_id": "s1",
         "submitted_at": None, "state": "pending", "score": None},
    ]
    with patch.object(class_student, "supabase_admin", db), \
         patch.object(quiz_service, "supabase_admin", db), \
         patch.object(database, "supabase_admin", db):
        out = sa.get_assigned("u-1", "A", NOW)
        _, raw_rows, _ = st._visible_assignments_for("u-1", "A", NOW, read_only=True)

    items = _by_id(out)
    assert items["reading-s1"]["group"] == "overdue"
    assert items["writing-s1"]["group"] == "overdue"
    today_counts = st.build_assigned(raw_rows, NOW)
    assert today_counts["assigned"] == []
    assert today_counts["assigned_due_soon"] == 0
    assert today_counts["assigned_due_later"] == 0
    assert today_counts["assigned_overdue_old"] == 1
    assert today_counts["assigned_total_open"] == 0


# ── route ─────────────────────────────────────────────────────────────────────


@pytest.fixture
def api(monkeypatch):
    from fastapi.testclient import TestClient
    import main
    from routers import student_home

    async def _user(_authorization):
        return {"id": "u-1", "email": "a@x.test", "user_metadata": {}}

    async def _true(*_a, **_k):
        return True

    monkeypatch.setattr(student_home, "get_supabase_user", _user)
    from services import activation_gate
    monkeypatch.setattr(activation_gate, "aaccount_is_active", _true)
    # The route answers only while learner_v2 is on for the caller (gate tests below).
    monkeypatch.setattr(student_home, "is_learner_v2_enabled", lambda _uid: True)
    return TestClient(main.app, raise_server_exceptions=False)


def test_route_matches_response_model(monkeypatch, api):
    monkeypatch.setattr(sa, "_lesson_links", lambda *_a, **_k: ({"a-x": "lesson-1"}, True))
    monkeypatch.setattr(sa, "_cohort_names", lambda *_a, **_k: {"c1": "Lớp tối"})
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a, **_k: (
        True, [_row("x", "listening", due=NOW + timedelta(days=365))], False))
    res = api.get("/api/student/assigned", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    assert res.headers["cache-control"] == "private, no-store"
    body = res.json()
    assert body["has_class"] is True
    item = body["items"][0]
    assert item["group"] == "todo" and item["action"] == "start"
    assert item["assignment"]["title"] == "Bài x", "the base element survives the model"
    assert item["lesson_id"] == "lesson-1"
    assert item["assignment"]["cohort_name"] == "Lớp tối"
    assert body["assigned_total_open"] == 1


def test_route_requires_sign_in():
    from fastapi.testclient import TestClient
    import main

    res = TestClient(main.app, raise_server_exceptions=False).get("/api/student/assigned")
    assert res.status_code == 401


# ── amendment 6 (T30c, FR-123): lesson_id from class_assignments.lesson_id ────


class _LinkDB(_DB):
    """Records every read of class_assignments with its filters."""

    def __init__(self, tables, fail=False):
        super().__init__(tables)
        self.fail, self.link_reads = fail, []

    def table(self, name):
        q = _Q(self, name)
        if name == "class_assignments":
            db, base_in, base_exec = self, q.in_, q.execute

            def in_(f, vs):
                db.link_reads.append((f, sorted(str(v) for v in vs)))
                return base_in(f, vs)

            def execute():
                if db.fail:
                    raise RuntimeError("links down")
                return base_exec()

            q.in_, q.execute = in_, execute
        return q


def _linked(monkeypatch, rows, db):
    monkeypatch.setattr(sa, "_self_practice_open_ids", lambda *_a, **_k: set())
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a, **_k: (True, rows, False))
    with patch("database.supabase_admin", db):
        return sa.get_assigned("u-1", "A", NOW)


def _grammar_row():
    row = _row("g", "grammar", due=NOW + timedelta(days=1))
    row["assignment"]["content_config"] = {"assignment_type": "grammar_lesson",
                                           "lesson_id": "M30-B02"}
    return row


def test_lesson_id_comes_from_the_class_assignments_column(monkeypatch):
    rows = [_row("s", "speaking", due=NOW + timedelta(days=1)), _grammar_row(),
            _row("w", "writing", due=NOW + timedelta(days=1), state="pending")]
    db = _LinkDB({"class_assignments": [
        {"id": "a-s", "cohort_id": "c1", "lesson_id": "lesson-3"},
        {"id": "a-g", "cohort_id": "c1", "lesson_id": None},
        {"id": "a-w", "cohort_id": "c1", "lesson_id": "lesson-9"},
    ]})
    out = _linked(monkeypatch, rows, db)
    items = _by_id(out)
    assert items["s"]["lesson_id"] == "lesson-3"
    assert items["g"]["lesson_id"] is None, "never content_config.lesson_id (a grammar lesson code)"
    assert items["w"]["lesson_id"] is None, "Writing gives have no session column"
    assert out["degraded"] == []
    assert db.writes == []
    # One read, for the non-Writing rows of the caller's classes only.
    assert db.link_reads == [("id", ["a-g", "a-s"]), ("cohort_id", ["c1"])]


def test_a_row_of_another_class_is_never_linked(monkeypatch):
    db = _LinkDB({"class_assignments": [{"id": "a-s", "cohort_id": "c-other", "lesson_id": "x"}]})
    out = _linked(monkeypatch, [_row("s", due=NOW + timedelta(days=1))], db)
    assert out["items"][0]["lesson_id"] is None


def test_failed_link_read_nulls_lesson_id_and_flags_lesson_links(monkeypatch):
    rows = [_row("s", "speaking", due=NOW + timedelta(days=1))]
    healthy = _linked(monkeypatch, [dict(rows[0])], _LinkDB({"class_assignments": [
        {"id": "a-s", "cohort_id": "c1", "lesson_id": "lesson-3"}]}))
    db = _LinkDB({"class_assignments": [
        {"id": "a-s", "cohort_id": "c1", "lesson_id": "lesson-3"}]}, fail=True)
    out = _linked(monkeypatch, rows, db)
    assert out["degraded"] == ["lesson_links"]
    item = out["items"][0]
    assert item["lesson_id"] is None
    assert {k: v for k, v in item.items() if k != "lesson_id"} == \
        {k: v for k, v in healthy["items"][0].items() if k != "lesson_id"}
    assert db.writes == []


def test_writing_only_list_reads_no_links(monkeypatch):
    db = _LinkDB({"class_assignments": []})
    out = _linked(monkeypatch, [_row("w", "writing", state="pending")], db)
    assert db.link_reads == []
    assert out["items"][0]["lesson_id"] is None


# ── item 609 (D-719): assignment.cohort_name from cohorts.name ────────────────


class _NameDB(_DB):
    """Records every read of cohorts."""

    def __init__(self, tables, fail=False):
        super().__init__(tables)
        self.fail, self.name_reads = fail, []

    def table(self, name):
        q = _Q(self, name)
        if name == "cohorts":
            db, base_in, base_exec = self, q.in_, q.execute

            def in_(f, vs):
                db.name_reads.append((f, list(vs)))
                return base_in(f, vs)

            def execute():
                if db.fail:
                    raise RuntimeError("cohorts down")
                return base_exec()

            q.in_, q.execute = in_, execute
        return q


def _two_classes():
    rows = [_row("s", "speaking", due=NOW + timedelta(days=1)),
            _row("r", "reading", due=NOW + timedelta(days=1)),
            _writing("w", due=NOW + timedelta(days=1)),
            _row("n", "reading", due=NOW + timedelta(days=1))]
    rows[1]["assignment"]["cohort_id"] = "c2"
    rows[2]["assignment"]["cohort_id"] = "c2"
    rows[3]["assignment"]["cohort_id"] = None
    return rows


def test_every_row_carries_its_class_name_writing_included(monkeypatch):
    db = _NameDB({"class_assignments": [], "cohorts": [
        {"id": "c1", "name": "Lớp tối 2-4"}, {"id": "c2", "name": "Lớp sáng 7"},
        {"id": "c-other", "name": "Lớp khác"}]})
    out = _linked(monkeypatch, _two_classes(), db)
    assert {k: v["assignment"]["cohort_name"] for k, v in _by_id(out).items()} == {
        "s": "Lớp tối 2-4", "r": "Lớp sáng 7", "w": "Lớp sáng 7", "n": None}
    assert db.name_reads == [("id", ["c1", "c2"])], "one read, for the classes in the list only"
    assert db.writes == []


def test_a_failed_class_name_read_keeps_the_list_and_logs(monkeypatch, caplog):
    db = _NameDB({"class_assignments": [], "cohorts": [{"id": "c1", "name": "Lớp"}]}, fail=True)
    with caplog.at_level("WARNING"):
        out = _linked(monkeypatch, _two_classes(), db)
    assert [row["item_id"] for row in out["items"]] == ["s", "r", "w", "n"]
    assert all(row["assignment"]["cohort_name"] is None for row in out["items"])
    assert out["degraded"] == []
    assert "class name read failed" in caplog.text


def test_no_class_reads_no_class_name(monkeypatch):
    db = _NameDB({"cohorts": []})
    _linked(monkeypatch, [], db)
    assert db.name_reads == []


def test_route_answers_200_when_class_names_cannot_be_read(monkeypatch, api):
    monkeypatch.setattr("database.supabase_admin",
                        _NameDB({"class_assignments": [], "cohorts": []}, fail=True))
    monkeypatch.setattr(sa, "_self_practice_open_ids", lambda *_a, **_k: set())
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a, **_k: (True, _two_classes(), False))
    res = api.get("/api/student/assigned", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    assert len(res.json()["items"]) == 4


def _never(*_a):
    raise AssertionError("class-ledger reconcile ran behind a closed learner_v2 gate")


def test_route_404_while_learner_v2_is_off(monkeypatch, api):
    from routers import student_home

    asked = []
    monkeypatch.setattr(student_home, "is_learner_v2_enabled",
                        lambda uid: asked.append(uid) or False)
    monkeypatch.setattr(st, "_visible_assignments_for", _never)
    res = api.get("/api/student/assigned", headers={"Authorization": "Bearer x"})
    assert res.status_code == 404, res.text
    assert res.json()["detail"]["code"] == "not_found"
    assert res.headers["cache-control"] == "private, no-store"
    assert asked == ["u-1"]


def test_route_gate_denies_on_flag_lookup_error(monkeypatch, api):
    from routers import student_home
    from services import feature_flags, runtime_flags

    monkeypatch.setattr(student_home, "is_learner_v2_enabled", feature_flags.is_learner_v2_enabled)
    monkeypatch.setattr(feature_flags, "_per_user_flag", lambda *_a: True)
    # Opted in, but the runtime-flag read fails: is_enabled answers its on_error.
    monkeypatch.setattr(runtime_flags, "is_enabled",
                        lambda key, default=False, on_error=False, **_kw: on_error)
    monkeypatch.setattr(st, "_visible_assignments_for", _never)
    res = api.get("/api/student/assigned", headers={"Authorization": "Bearer x"})
    assert res.status_code == 404, res.text


def test_course_work_actions_match_the_router_set():
    """The copy here must stay equal to the set `_visible_assignments` uses."""
    from routers.class_student import _COURSE_WORK_ACTIONS

    assert sa.COURSE_WORK_ACTIONS == frozenset(_COURSE_WORK_ACTIONS)


# ── item 1022 (D-1324): dictation_left on assigned listening drills ───────────


class _PagedDictationQ(_Q):
    def __init__(self, db, table):
        super().__init__(db, table)
        self._range = None
        self._order = None

    def order(self, col, *_a, **_k):
        self._order = col
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def execute(self):
        if self.table in self.db.fail_tables:
            raise RuntimeError(f"{self.table} down")
        rows = [r for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
        if self._order:
            rows = sorted(rows, key=lambda r: str(r.get(self._order) or ""))
        if self._range is not None:
            start, end = self._range
            rows = rows[start:end + 1]
        return _Res([dict(row) for row in rows])


class _DictationDB(_DB):
    def __init__(self, tables, fail_tables=()):
        super().__init__(tables)
        self.fail_tables = set(fail_tables)
        self.reads = []

    def table(self, name):
        self.reads.append(name)
        return _PagedDictationQ(self, name)


def _listening_item(item_id, *, due=None, submitted=None, state="opened"):
    return _row(item_id, "listening", due=due, submitted=submitted, state=state)


def _get_with_db(monkeypatch, rows, db):
    monkeypatch.setattr(sa, "_self_practice_open_ids", lambda *_a, **_k: set())
    monkeypatch.setattr(st, "_visible_assignments_for", lambda *_a, **_k: (True, rows, False))
    with patch("database.supabase_admin", db):
        return sa.get_assigned("u-1", "A", NOW)


def test_dictation_left_matrix_and_no_config_leak(monkeypatch):
    t_listen = "2026-11-20T09:00:00Z"
    t_listen_late = "2026-11-20T16:30:00+07:00"  # 09:30Z, later than t_listen
    t_dict_1 = "2026-11-20T10:00:00Z"
    t_dict_2 = "2026-11-20T10:10:00Z"
    t_dict_before = "2026-11-20T08:00:00Z"
    t_retake = "2026-11-21T09:00:00Z"

    due_open = NOW + timedelta(days=1)
    due_past = NOW - timedelta(hours=2)
    rows = [
        _listening_item("not-listened", due=due_open),
        _listening_item("no-dict", due=due_open),
        _listening_item("partial-dict", due=due_past),
        _listening_item("done-empty-ledger", due=due_open),
        _listening_item("retaken-after-done", due=due_open),
        _listening_item("dict-before-listen", due=due_open),
        _listening_item("optional-dict", due=due_open),
        _listening_item("empty-sections", due=due_open),
        _listening_item("already-submitted", due=due_open, submitted=NOW - timedelta(hours=1), state="submitted"),
        _listening_item("self-practice-only", due=due_open),
    ]
    required_2 = {"dictation_required": True, "sections": [1, 2]}
    db = _DictationDB({
        "class_assignments": [
            {"id": "a-not-listened", "cohort_id": "c1", "lesson_id": None, "skill_drill": required_2},
            {"id": "a-no-dict", "cohort_id": "c1", "lesson_id": None, "skill_drill": required_2},
            {"id": "a-partial-dict", "cohort_id": "c1", "lesson_id": None, "skill_drill": required_2},
            {"id": "a-done-empty-ledger", "cohort_id": "c1", "lesson_id": None, "skill_drill": required_2},
            {"id": "a-retaken-after-done", "cohort_id": "c1", "lesson_id": None, "skill_drill": required_2},
            {"id": "a-dict-before-listen", "cohort_id": "c1", "lesson_id": None, "skill_drill": required_2},
            {"id": "a-optional-dict", "cohort_id": "c1", "lesson_id": None,
             "skill_drill": {"dictation_required": False, "sections": [1]}},
            {"id": "a-empty-sections", "cohort_id": "c1", "lesson_id": None,
             "skill_drill": {"dictation_required": True, "sections": []}},
            {"id": "a-already-submitted", "cohort_id": "c1", "lesson_id": None, "skill_drill": required_2},
            {"id": "a-self-practice-only", "cohort_id": "c1", "lesson_id": None, "skill_drill": required_2},
        ],
        "listening_test_attempts": [
            {"id": "att-1", "class_assignment_item_id": "no-dict", "status": "submitted", "submitted_at": t_listen},
            {"id": "att-2", "class_assignment_item_id": "partial-dict", "status": "submitted", "submitted_at": t_listen},
            {"id": "att-3", "class_assignment_item_id": "done-empty-ledger", "status": "submitted", "submitted_at": t_listen},
            # Retake inserted out of order with timezone offset; earliest (09:00Z) must win.
            {"id": "att-4b", "class_assignment_item_id": "retaken-after-done", "status": "submitted", "submitted_at": t_retake},
            {"id": "att-4a", "class_assignment_item_id": "retaken-after-done", "status": "submitted", "submitted_at": t_listen_late},
            {"id": "att-40", "class_assignment_item_id": "retaken-after-done", "status": "submitted", "submitted_at": t_listen},
            {"id": "att-5", "class_assignment_item_id": "dict-before-listen", "status": "submitted", "submitted_at": t_listen},
            # Unsubmitted draft and self-practice attempt (class_assignment_item_id=None) never count.
            {"id": "att-draft", "class_assignment_item_id": "not-listened", "status": "in_progress", "submitted_at": None},
            {"id": "att-self", "class_assignment_item_id": None, "status": "submitted", "submitted_at": t_listen},
        ],
        "dictation_sessions": [
            {"id": "d-1", "class_assignment_item_id": "partial-dict", "section_num": 1, "completed_at": t_dict_1},
            {"id": "d-2", "class_assignment_item_id": "done-empty-ledger", "section_num": 1, "completed_at": t_dict_1},
            {"id": "d-3", "class_assignment_item_id": "done-empty-ledger", "section_num": 2, "completed_at": t_dict_2},
            {"id": "d-4", "class_assignment_item_id": "retaken-after-done", "section_num": 1, "completed_at": t_dict_1},
            {"id": "d-5", "class_assignment_item_id": "retaken-after-done", "section_num": 2, "completed_at": t_dict_2},
            {"id": "d-6", "class_assignment_item_id": "dict-before-listen", "section_num": 1, "completed_at": t_dict_before},
            {"id": "d-7", "class_assignment_item_id": "dict-before-listen", "section_num": 2, "completed_at": t_dict_before},
        ],
    })
    out = _get_with_db(monkeypatch, rows, db)
    assert out["degraded"] == []
    assert db.writes == []
    items = _by_id(out)
    assert {k: v["dictation_left"] for k, v in items.items()} == {
        "not-listened": False,
        "no-dict": True,
        "partial-dict": True,
        "done-empty-ledger": False,
        "retaken-after-done": False,
        "dict-before-listen": True,
        "optional-dict": False,
        "empty-sections": False,
        "already-submitted": False,
        "self-practice-only": False,
    }
    for row in out["items"]:
        assert "skill_drill" not in row
        assert row["assignment"]["content_config"] == {}


def test_dictation_skips_extra_reads_when_no_required_open_drill(monkeypatch):
    rows = [
        _listening_item("plain", due=NOW + timedelta(days=1)),
        _listening_item("opt", due=NOW + timedelta(days=1)),
        _listening_item("empty", due=NOW + timedelta(days=1)),
        _listening_item("done", due=NOW + timedelta(days=1), submitted=NOW - timedelta(hours=1), state="submitted"),
    ]
    db = _DictationDB({
        "class_assignments": [
            {"id": "a-plain", "cohort_id": "c1", "lesson_id": None, "skill_drill": None},
            {"id": "a-opt", "cohort_id": "c1", "lesson_id": None,
             "skill_drill": {"dictation_required": False, "sections": [1]}},
            {"id": "a-empty", "cohort_id": "c1", "lesson_id": None,
             "skill_drill": {"dictation_required": True, "sections": []}},
            {"id": "a-done", "cohort_id": "c1", "lesson_id": None,
             "skill_drill": {"dictation_required": True, "sections": [1]}},
        ],
    })
    out = _get_with_db(monkeypatch, rows, db)
    assert all(row["dictation_left"] is False for row in out["items"])
    assert "listening_test_attempts" not in db.reads
    assert "dictation_sessions" not in db.reads


def test_dictation_skips_evidence_read_when_no_submitted_listening_attempt(monkeypatch):
    db = _DictationDB({
        "class_assignments": [
            {"id": "a-x", "cohort_id": "c1", "lesson_id": None,
             "skill_drill": {"dictation_required": True, "sections": [1]}},
        ],
        "listening_test_attempts": [],
        "dictation_sessions": [],
    })
    out = _get_with_db(monkeypatch, [_listening_item("x", due=NOW + timedelta(days=1))], db)
    assert out["items"][0]["dictation_left"] is False
    assert "listening_test_attempts" in db.reads
    assert "dictation_sessions" not in db.reads


@pytest.mark.parametrize("fail_table", ["listening_test_attempts", "dictation_sessions"])
def test_dictation_read_error_keeps_list_open_and_not_degraded(monkeypatch, caplog, fail_table):
    db = _DictationDB({
        "class_assignments": [
            {"id": "a-x", "cohort_id": "c1", "lesson_id": None,
             "skill_drill": {"dictation_required": True, "sections": [1]}},
        ],
        "listening_test_attempts": [
            {"id": "att-1", "class_assignment_item_id": "x", "status": "submitted",
             "submitted_at": "2026-11-20T09:00:00Z"},
        ],
        "dictation_sessions": [],
    }, fail_tables={fail_table})
    with caplog.at_level("WARNING"):
        out = _get_with_db(monkeypatch, [_listening_item("x", due=NOW + timedelta(days=1))], db)
    assert out["degraded"] == []
    assert len(out["items"]) == 1
    assert out["items"][0]["dictation_left"] is False
    assert "dictation check failed" in caplog.text


@pytest.mark.parametrize("sections", [5, [{"section": 1}], [[1]]])
def test_malformed_dictation_config_only_drops_its_own_flag(monkeypatch, sections):
    def assignment(item_id, value):
        return {"id": f"a-{item_id}", "cohort_id": "c1", "lesson_id": None,
                "skill_drill": {"dictation_required": True, "sections": value}}

    db = _DictationDB({
        "class_assignments": [assignment("bad", sections), assignment("good", [1])],
        "listening_test_attempts": [
            {"id": f"att-{i}", "class_assignment_item_id": i, "status": "submitted",
             "submitted_at": "2026-11-20T09:00:00Z"} for i in ("bad", "good")
        ],
        "dictation_sessions": [],
    })
    due = NOW + timedelta(days=1)
    out = _get_with_db(monkeypatch, [_listening_item("bad", due=due), _listening_item("good", due=due)], db)
    assert {k: v["dictation_left"] for k, v in _by_id(out).items()} == {"bad": False, "good": True}
    assert out["degraded"] == []


def test_route_returns_dictation_left_boolean(monkeypatch, api):
    db = _DictationDB({
        "class_assignments": [
            {"id": "a-x", "cohort_id": "c1", "lesson_id": None,
             "skill_drill": {"dictation_required": True, "sections": [1]}},
        ],
        "listening_test_attempts": [
            {"id": "att-1", "class_assignment_item_id": "x", "status": "submitted",
             "submitted_at": "2026-11-20T09:00:00Z"},
        ],
        "dictation_sessions": [],
        "cohorts": [{"id": "c1", "name": "Lớp tối"}],
    })
    monkeypatch.setattr("database.supabase_admin", db)
    monkeypatch.setattr(sa, "_self_practice_open_ids", lambda *_a, **_k: set())
    monkeypatch.setattr(st, "_visible_assignments_for",
                        lambda *_a, **_k: (True, [_listening_item("x", due=NOW + timedelta(days=365))], False))
    res = api.get("/api/student/assigned", headers={"Authorization": "Bearer x"})
    assert res.status_code == 200, res.text
    item = res.json()["items"][0]
    assert item["dictation_left"] is True
    assert "skill_drill" not in item
