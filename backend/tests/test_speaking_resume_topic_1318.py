"""Item 1318: "Làm tiếp" names the topic, so two runs of one Part can be told apart."""

from __future__ import annotations

import pytest

from services import student_skill_hub as hub
from services import student_today as today
from tests.test_fulltest_resume_grouping_843 import NOW, _FakeDB, _ft_part, _iso


def _run(sid, topic, started_h=-1, **extra):
    return {
        "id": sid, "user_id": "u-1", "mode": "practice", "part": 1, "topic": topic, "status": "in_progress",
        "sitting_id": None, "full_test_attempt_id": None, "started_at": _iso(started_h),
        "resume_expires_at": _iso(20), **extra,
    }


def _titles(*sessions):
    db = _FakeDB({"sessions": list(sessions)})
    titles = [item["title"] for item in today.build_resume(db, "u-1", NOW)]
    assert [item["title"] for item in hub._resume_for(db, "u-1", "speaking", NOW)] == titles[:hub.RESUME_LIMIT]
    return titles


def test_two_runs_of_one_part_have_two_names():
    assert _titles(_run("a", "Hometown", -1), _run("b", " Work ", -2)) == [
        "Speaking Part 1 · Hometown", "Speaking Part 1 · Work",
    ]


@pytest.mark.parametrize("topic", [None, "", "   "])
def test_a_run_without_a_topic_keeps_its_old_name(topic):
    assert _titles(_run("a", topic)) == ["Speaking Part 1"]


def test_a_long_topic_is_cut_and_a_full_one_is_not():
    assert _titles(_run("a", "x" * 80)) == ["Speaking Part 1 · " + "x" * 80]
    assert _titles(_run("a", "y" * 79 + " z" * 5)) == ["Speaking Part 1 · " + "y" * 79 + "…"]


def test_own_questions_are_named_in_vietnamese():
    assert _titles(_run("a", "Custom questions", mode="test_part")) == ["Speaking Part 1 · Câu hỏi tự soạn"]


def test_full_test_rows_do_not_change():
    part = {**_ft_part("f1", "att", 1, started_h=-1, exp_h=20), "topic": "A|||B|||C"}
    assert _titles(part) == ["Speaking Full Test, đang ở Part 1"]
    assert _titles(_run("old", "A|||B|||C", mode="test_full")) == ["Speaking Part 1"]


def test_the_topic_is_read_from_the_database():
    columns = {kind: extra for kind, _table, extra in today._RESUME_SOURCES}
    assert "topic" in columns["speaking"].split(", ")
