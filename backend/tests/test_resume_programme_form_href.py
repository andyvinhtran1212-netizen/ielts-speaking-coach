"""RESUME-PROGRAMME-WRONG-PLAYER-1: "Làm tiếp" on Today and on the Listening hub opens a programme form
(a `report_only` attempt on a test of a Listening programme) in the programme runner; every other
Listening attempt keeps the launcher."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

from services import student_skill_hub, student_today
from tests.test_student_today import _DB

NOW = datetime(2026, 12, 22, 4, 0, tzinfo=timezone.utc)


def _attempt(attempt_id, test_id, minutes, **extra):
    return {"id": attempt_id, "user_id": "u-1", "status": "in_progress", "test_id": test_id,
            "started_at": (NOW - timedelta(minutes=minutes)).isoformat(),
            "resume_expires_at": (NOW + timedelta(hours=5)).isoformat(), **extra}


def _tables(listening, dictation=()):
    return {
        "sessions": [], "reading_test_attempts": [], "reading_tests": [],
        "listening_test_attempts": list(listening), "dictation_attempts": list(dictation),
        "listening_tests": [
            {"id": "form-1", "title": "Day 1 — Part 1", "programme_id": "ielts-80-days-listening", "status": "published"},
            {"id": "form-2", "title": "Lesson 2", "programme_id": "general-listening-practice", "status": "published"},
            {"id": "form-3", "title": "Lesson 3", "programme_id": "ielts-listening-practice", "status": "published"},
            {"id": "full-1", "title": "Test 2", "programme_id": "ielts", "status": "published"},
            {"id": "blackeye-1", "title": "Unit 1", "programme_id": "blackeye-v5-upper-listening", "status": "published"},
            {"id": "unknown-1", "title": "New", "programme_id": "some-new-programme", "status": "published"},
            {"id": "unclassified-1", "title": "Paper", "status": "published"},
        ],
    }


def _today(tables):
    return student_today.build_resume(_DB(tables), "u-1", NOW)


def _hub(tables):
    return student_skill_hub._resume_for(_DB(tables), "u-1", "listening", NOW)


@pytest.fixture(params=[_today, _hub], ids=["today", "skill_hub"])
def resume(request):
    return request.param


PROGRAMME = {"scoring_policy": "report_only", "class_assignment_item_id": None}
DIAGNOSTIC = {"scoring_policy": "diagnostic", "class_assignment_item_id": None}


def test_mixed_list_sends_only_programme_attempts_to_the_programme_form(resume):
    items = resume(_tables([_attempt("a1", "form-1", 1, **PROGRAMME),
                            _attempt("a2", "full-1", 2, **DIAGNOSTIC)]))
    assert [(i["title"], i["href"]) for i in items] == [
        ("Day 1 — Part 1", "/listening/programmes/form/form-1"),
        ("Test 2", "/core-player/launch?surface=listening_test&id=full-1"),
    ]


@pytest.mark.parametrize("extra,href", [
    (PROGRAMME, "/listening/programmes/form/form-1"),
    (DIAGNOSTIC, "/core-player/launch?surface=listening_test&id=form-1"),
    ({}, "/core-player/launch?surface=listening_test&id=form-1"),  # row without scoring_policy
    ({"scoring_policy": "diagnostic", "class_assignment_item_id": "item-7"},
     "/core-player/launch?surface=listening_test&id=form-1&class_item=item-7"),
    ({"scoring_policy": "report_only", "class_assignment_item_id": "item-7"},
     "/core-player/launch?surface=listening_test&id=form-1&class_item=item-7"),
])
def test_href_by_scoring_policy_and_class_scope(resume, extra, href):
    assert [i["href"] for i in resume(_tables([_attempt("a1", "form-1", 1, **extra)]))] == [href]


@pytest.mark.parametrize("test_id,is_form", [
    ("form-1", True), ("form-2", True), ("form-3", True),  # one per Listening programme
    ("blackeye-1", False),  # `report_only` too, but not on the form page
    ("full-1", False), ("unknown-1", False),
    ("unclassified-1", False),  # no programme_id
])
def test_report_only_attempt_opens_the_form_only_for_a_listening_programme(resume, test_id, is_form):
    items = resume(_tables([_attempt("a1", test_id, 1, **PROGRAMME)]))
    assert [i["href"] for i in items] == [
        f"/listening/programmes/form/{test_id}" if is_form
        else f"/core-player/launch?surface=listening_test&id={test_id}"]


def test_deleted_listening_test_is_dropped_from_resume(resume):
    # Mục 710 · D-839: a missing test row is never advertised as a 404 link.
    assert resume(_tables([_attempt("a1", "deleted-1", 1, **PROGRAMME)])) == []


def test_form_programmes_are_the_ones_the_listening_library_lists():
    from routers.listening import student_fulltest

    assert student_today._FORM_PROGRAMMES == set(student_fulltest._PROGRAMME_COPY)


def test_dictation_reads_no_scoring_policy_and_keeps_its_link(resume, monkeypatch):
    columns = {}
    real_table = _DB.table

    def table(self, name):
        query = real_table(self, name)
        real_select = query.select

        def select(cols, *args, **kwargs):
            columns[name] = cols
            return real_select(cols, *args, **kwargs)
        query.select = select
        return query
    monkeypatch.setattr(_DB, "table", table)

    items = resume(_tables([], [_attempt("d1", "form-1", 1, section_num=1)]))
    assert [i["href"] for i in items] == [
        "/core-player/launch?surface=listening_dictation&test_id=form-1&section=1"]
    assert "scoring_policy" in columns["listening_test_attempts"]
    assert "scoring_policy" not in columns["dictation_attempts"]  # no such column there
