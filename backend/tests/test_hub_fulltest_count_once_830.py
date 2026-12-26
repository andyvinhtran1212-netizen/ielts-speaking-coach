"""Mục 830 · D-1053 (HUB-FULLTEST-COUNT-ONCE-1): đếm mỗi bài Speaking Full Test là 1 lượt."""

from __future__ import annotations

from datetime import timedelta

import pytest

from services import student_skill_hub as hub
from tests.test_student_skill_hub import _DB, NOW, UID, _base_tables, _run, wire  # noqa: F401


def _ft_rows(ft_id: str | None, parts=(1, 2, 3), *, days_ago=(2, 2, 2), prefix="ft"):
    rows = []
    for idx, part in enumerate(parts):
        d = days_ago[idx]
        completed_at = None if d is None else (NOW - timedelta(days=d, minutes=idx)).isoformat()
        rows.append({
            "id": f"{prefix}-{part}",
            "user_id": UID,
            "part": part,
            "mode": "test_full",
            "topic": f"FT {part}",
            "full_test_attempt_id": ft_id,
            "status": "completed",
            "sitting_id": None,
            "completed_at": completed_at,
        })
    return rows


def _part_rows(count_each: int, *, days_ago=1):
    rows = []
    for part in (1, 2, 3):
        for i in range(count_each):
            rows.append({
                "id": f"p{part}-{i}",
                "user_id": UID,
                "part": part,
                "mode": "practice",
                "topic": "Home",
                "full_test_attempt_id": None,
                "status": "completed",
                "sitting_id": None,
                "completed_at": (NOW - timedelta(days=days_ago, minutes=i)).isoformat(),
            })
    return rows


def _least(out):
    items = [s for s in out["suggestions"] if s["kind"] == "least_practised"]
    return items[0] if items else None


def test_1_one_full_test_and_four_each_part_counts_full_test_once(wire):
    tables = _base_tables()
    tables["sessions"] = _ft_rows("ft-1") + _part_rows(4)
    db = _DB(tables)
    attempts = hub._attempts_for(db, UID, "speaking")
    assert sum(1 for a in attempts if a["group"] == "full_test") == 1
    assert sum(1 for a in attempts if a["group"] == "part1") == 4
    out = _run(db, "speaking")
    lp = _least(out)
    assert lp is not None and "1 lượt" in lp["why"]


def test_2_one_full_test_and_two_each_part_suggests_full_test(wire):
    tables = _base_tables()
    tables["sessions"] = _ft_rows("ft-1") + _part_rows(2)
    out = _run(_DB(tables), "speaking")
    lp = _least(out)
    assert lp is not None
    assert "Thi thử Speaking 3 Part" in lp["title"]
    assert "1 lượt" in lp["why"]


def test_3_only_one_full_test_gives_no_least_practised_suggestion(wire):
    tables = _base_tables()
    tables["sessions"] = _ft_rows("ft-1")
    out = _run(_DB(tables), "speaking")
    assert _least(out) is None


def test_4_two_different_full_tests_count_as_two():
    tables = _base_tables()
    tables["sessions"] = _ft_rows("ft-1", prefix="a") + _ft_rows("ft-2", prefix="b")
    attempts = hub._attempts_for(_DB(tables), UID, "speaking")
    assert sum(1 for a in attempts if a["group"] == "full_test") == 2


def test_5_full_test_sessions_without_attempt_id_count_separately():
    tables = _base_tables()
    tables["sessions"] = _ft_rows(None, parts=(1, 2), days_ago=(2, 2))
    attempts = hub._attempts_for(_DB(tables), UID, "speaking")
    assert sum(1 for a in attempts if a["group"] == "full_test") == 2


def test_6_first_part_outside_30d_last_part_inside_30d_is_one_recent(wire):
    tables = _base_tables()
    tables["sessions"] = _ft_rows("ft-1", parts=(1, 2, 3), days_ago=(40, 35, 3))
    db = _DB(tables)
    attempts = hub._attempts_for(db, UID, "speaking")
    ft = [a for a in attempts if a["group"] == "full_test"]
    assert len(ft) == 1
    assert ft[0]["at"] >= NOW - timedelta(days=30)
    # Part 3 has None in extra case below; check fallback keeps real timestamp.
    tables2 = _base_tables()
    tables2["sessions"] = _ft_rows("ft-2", parts=(1, 2, 3), days_ago=(5, 4, None))
    ft2 = [a for a in hub._attempts_for(_DB(tables2), UID, "speaking") if a["group"] == "full_test"]
    assert len(ft2) == 1 and ft2[0]["at"] is not None


@pytest.mark.parametrize("parts, days_ago", [((1,), (2,)), ((1, 2), (2, 1))])
def test_7_partial_full_test_counts_as_one(parts, days_ago):
    tables = _base_tables()
    tables["sessions"] = _ft_rows("ft-partial", parts=parts, days_ago=days_ago)
    attempts = hub._attempts_for(_DB(tables), UID, "speaking")
    assert sum(1 for a in attempts if a["group"] == "full_test") == 1
