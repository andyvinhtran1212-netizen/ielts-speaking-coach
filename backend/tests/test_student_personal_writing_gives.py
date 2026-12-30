"""WRITING-PERSONAL-GIVE-HIDDEN-V2-1: Writing given to one learner (cohort_id NULL)
reaches Today, the assigned list and the open count, with or without a class."""
from datetime import timedelta

import pytest

import database
import routers.class_student as class_student
import services.class_membership_service as membership
from services import student_assigned, student_today as st
from test_student_today import NOW, _DB, _iso


class _PagedDB(_DB):
    def table(self, name):
        query = super().table(name)
        query.range = lambda _start, _end: query
        return query


def _give(give_id, cohort_id, *, student="s1", hours=10):
    return {"id": give_id, "student_id": student, "cohort_id": cohort_id, "status": "pending",
            "submitted_at": None, "deadline": _iso(NOW + timedelta(hours=hours)), "name": give_id,
            "essay_id": None, "instructions": None, "writing_prompts": {"title": "Đề"}}


def _wire(monkeypatch, cohorts, **kwargs):
    db = _PagedDB({
        "students": [{"id": "s1", "user_id": "u1"}],
        "writing_assignments": [
            _give("class", "c1", hours=5), _give("personal", None), _give("personal-late", None, hours=-48),
            _give("left-class", "c9"), _give("someone-else", None, student="s2"),
        ],
    }, **kwargs)
    monkeypatch.setattr(class_student, "supabase_admin", db)
    monkeypatch.setattr(database, "supabase_admin", db, raising=False)
    monkeypatch.setattr(class_student, "_student_for_user", lambda *_a: {"id": "s1"})
    monkeypatch.setattr(membership, "active_cohort_ids_for_student", lambda *_a: cohorts)
    monkeypatch.setattr(student_assigned, "read_repractice_courses", lambda *_a: [])


@pytest.mark.parametrize("cohorts, expected", [
    (["c1"], ["personal-late", "class", "personal"]),
    ([], ["personal-late", "personal"]),
])
def test_personal_gives_reach_today_and_the_assigned_list(monkeypatch, cohorts, expected):
    _wire(monkeypatch, cohorts)
    has_class, rows, stale = st._visible_assignments_for("u1", "A", NOW)
    today = st.build_assigned(rows, NOW)
    assert has_class is bool(cohorts) and stale is False
    assert [r["item_id"] for r in today["assigned"]] == expected
    page = student_assigned.get_assigned("u1", "A", NOW)
    assert page["has_class"] is bool(cohorts) and page["degraded"] == []
    assert {i["item_id"] for i in page["items"]} == set(expected)
    assert today["assigned_total_open"] == page["assigned_total_open"] == len(page["items"])


def test_a_failed_personal_read_is_marked_stale_not_empty(monkeypatch):
    _wire(monkeypatch, [], fail=("writing_assignments",))
    assert st._visible_assignments_for("u1", "A", NOW) == (False, [], True)
