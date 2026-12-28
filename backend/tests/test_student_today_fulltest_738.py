"""Tests for mục 738 (D-885): TODAY-V2-FULLTEST-THREE-RESULTS-1.

Covers every acceptance criterion in 738.md + the 2026-12-23 19:01 letter update.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from services import student_skill_hub as ssh
from services import student_today as st

NOW = datetime(2026, 12, 23, 12, 0, tzinfo=timezone.utc)
USER_ID = "user-738"
OTHER_USER_ID = "user-other"
STUDENT_ID = "stu-738"


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def _ft_questions(p1_id: str, p2_id: str, p3_id: str) -> list[dict]:
    return (
        [{"session_id": p1_id} for _ in range(9)]
        + [{"session_id": p2_id} for _ in range(1)]
        + [{"session_id": p3_id} for _ in range(5)]
    )


def _ft_parts(
    attempt_id: str,
    *,
    user_id: str = USER_ID,
    p1_id: str = "s-p1",
    p2_id: str = "s-p2",
    p3_id: str = "s-p3",
    t1: datetime | None = None,
    t2: datetime | None = None,
    t3: datetime | None = None,
    bands: tuple[float | None, float | None, float | None] = (6.5, 6.0, 5.0),
    statuses: tuple[str, str, str] = ("completed", "completed", "completed"),
) -> list[dict]:
    return [
        {
            "id": p1_id,
            "user_id": user_id,
            "part": 1,
            "status": statuses[0],
            "mode": "test_full",
            "overall_band": bands[0],
            "completed_at": _iso(t1) if t1 is not None else None,
            "sitting_id": None,
            "full_test_attempt_id": attempt_id,
        },
        {
            "id": p2_id,
            "user_id": user_id,
            "part": 2,
            "status": statuses[1],
            "mode": "test_full",
            "overall_band": bands[1],
            "completed_at": _iso(t2) if t2 is not None else None,
            "sitting_id": None,
            "full_test_attempt_id": attempt_id,
        },
        {
            "id": p3_id,
            "user_id": user_id,
            "part": 3,
            "status": statuses[2],
            "mode": "test_full",
            "overall_band": bands[2],
            "completed_at": _iso(t3) if t3 is not None else None,
            "sitting_id": None,
            "full_test_attempt_id": attempt_id,
        },
    ]


class _FakeQuery:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters: list = []
        self.order_col: str | None = None
        self.limit_n: int | None = None
        self.cols: str = ""
        self._neg = False

    def select(self, cols: str, **_k):
        self.cols = cols
        return self

    @property
    def not_(self):
        self._neg = True
        return self

    def eq(self, col: str, val):
        self.filters.append(lambda r, c=col, v=val: str(r.get(c)) == str(v))
        return self

    def in_(self, col: str, vals):
        s = {str(v) for v in vals}
        self.filters.append(lambda r, c=col, s=s: str(r.get(c)) in s)
        return self

    def is_(self, col: str, val):
        neg = self._neg
        self._neg = False
        if neg:
            self.filters.append(lambda r, c=col: r.get(c) is not None)
        else:
            self.filters.append(lambda r, c=col: r.get(c) is None)
        return self

    def gte(self, col: str, val):
        vt = st._parse_ts(val)
        self.filters.append(
            lambda r, c=col, vt=vt: r.get(c) is not None and st._parse_ts(r.get(c)) >= vt
        )
        return self

    def lte(self, col: str, val):
        vt = st._parse_ts(val)
        self.filters.append(
            lambda r, c=col, vt=vt: r.get(c) is not None and st._parse_ts(r.get(c)) <= vt
        )
        return self

    def order(self, col: str, desc: bool = False):
        self.order_col = col
        self.order_desc = desc
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def execute(self):
        self.db.calls.append((self.table, self.cols))
        if self.table == "sessions" and "full_test_attempt_id" in self.cols and self.db.fail_siblings:
            raise RuntimeError("sibling sessions lookup failed")
        if self.table == "questions" and self.db.fail_questions:
            raise RuntimeError("questions lookup failed")
        rows = [dict(r) for r in self.db.tables.get(self.table, []) if all(f(r) for f in self.filters)]
        if self.order_col:
            rows.sort(
                key=lambda r: st._parse_ts(r.get(self.order_col)) or datetime(1970, 1, 1, tzinfo=timezone.utc),
                reverse=getattr(self, "order_desc", False),
            )
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = {k: [dict(r) for r in v] for k, v in tables.items()}
        self.calls: list[tuple[str, str]] = []
        self.fail_siblings = False
        self.fail_questions = False

    def table(self, name: str):
        return _FakeQuery(self, name)


def _base_user(seen_at: datetime | None = None, seen_key: str = "") -> dict:
    return {
        "id": USER_ID,
        "today_seen_at": _iso(seen_at) if seen_at else None,
        "today_seen_key": seen_key,
    }


def test_complete_fulltest_plus_writing_groups_to_two_rows_and_advances_cursor():
    t1 = NOW - timedelta(hours=3)
    t2 = NOW - timedelta(hours=2)
    t3 = NOW - timedelta(hours=1)
    tw = NOW - timedelta(minutes=30)
    db = _FakeDB({
        "users": [_base_user()],
        "students": [{"id": STUDENT_ID, "user_id": USER_ID}],
        "sessions": _ft_parts("ft-1", t1=t1, t2=t2, t3=t3),
        "questions": _ft_questions("s-p1", "s-p2", "s-p3"),
        "writing_essays": [{
            "id": "e-1",
            "student_id": STUDENT_ID,
            "task_type": "task2",
            "status": "delivered",
            "deleted_at": None,
            "sitting_id": None,
            "delivered_at": _iso(tw),
        }],
    })
    out = st.build_new_results(db, USER_ID, NOW)
    assert len(out["new_results"]) == 2
    assert out["new_results"][0]["kind"] == "writing"
    ft_item = out["new_results"][1]
    assert ft_item["title"] == "Speaking Full Test"
    assert ft_item["key"] == "speaking:s-p3"
    assert ft_item["returned_at"] == _iso(t3)
    assert ft_item["href"] == "/speaking/full-test/result?session_id=s-p1"
    assert out["new_results_cursor"] == {"seen_until": _iso(tw), "seen_key": "writing:e-1"}

    # Advance cursor then re-read -> both stay visible as seen (749A), cursor is null
    db.tables["users"][0]["today_seen_at"] = out["new_results_cursor"]["seen_until"]
    db.tables["users"][0]["today_seen_key"] = out["new_results_cursor"]["seen_key"]
    again = st.build_new_results(db, USER_ID, NOW)
    assert [(r["key"], r["seen"]) for r in again["new_results"]] == [
        ("writing:e-1", True),
        ("speaking:s-p3", True),
    ]
    assert again["new_results_cursor"] is None


def test_cursor_between_part2_and_part3_shows_one_fulltest_row():
    t1 = NOW - timedelta(hours=3)
    t2 = NOW - timedelta(hours=2)
    t3 = NOW - timedelta(hours=1)
    cursor_ts = NOW - timedelta(minutes=90)
    db = _FakeDB({
        "users": [_base_user(cursor_ts, "speaking:s-p2")],
        "students": [],
        "sessions": _ft_parts("ft-1", t1=t1, t2=t2, t3=t3),
        "questions": _ft_questions("s-p1", "s-p2", "s-p3"),
    })
    out = st.build_new_results(db, USER_ID, NOW)
    assert len(out["new_results"]) == 1
    assert out["new_results"][0]["title"] == "Speaking Full Test"
    assert out["new_results"][0]["href"] == "/speaking/full-test/result?session_id=s-p1"


@pytest.mark.parametrize("parts_factory", [
    lambda: _ft_parts("ft-1", t1=NOW - timedelta(hours=1))[:1],
    lambda: _ft_parts(
        "ft-1",
        t1=NOW - timedelta(hours=3), t2=NOW - timedelta(hours=2), t3=NOW - timedelta(hours=1),
        statuses=("completed", "analysis_failed", "completed"),
    ),
    lambda: _ft_parts(
        "ft-1",
        t1=NOW - timedelta(hours=3), t2=NOW - timedelta(hours=2), t3=NOW - timedelta(hours=1),
        bands=(6.5, 6.0, None),
    ),
])
def test_incomplete_or_failed_fulltest_emits_nothing_and_null_cursor(parts_factory):
    db = _FakeDB({
        "users": [_base_user()],
        "students": [],
        "sessions": parts_factory(),
        "questions": _ft_questions("s-p1", "s-p2", "s-p3"),
    })
    out = st.build_new_results(db, USER_ID, NOW)
    assert out["new_results"] == []
    assert out["new_results_cursor"] is None


def test_1901_null_completed_at_part_counts_as_done_and_sorts_before_timed_parts():
    t1 = NOW - timedelta(hours=3)
    t3 = NOW - timedelta(hours=1)
    # Part 2 has null completed_at (admin retry path), Part 3 is latest timed.
    db = _FakeDB({
        "users": [_base_user(NOW - timedelta(hours=2), "speaking:s-p1")],
        "students": [],
        "sessions": _ft_parts("ft-1", t1=t1, t2=None, t3=t3),
        "questions": _ft_questions("s-p1", "s-p2", "s-p3"),
    })
    out = st.build_new_results(db, USER_ID, NOW)
    assert len(out["new_results"]) == 1
    assert out["new_results"][0]["title"] == "Speaking Full Test"
    assert out["new_results"][0]["key"] == "speaking:s-p3"
    assert out["new_results"][0]["returned_at"] == _iso(t3)

    # Seen cursor newer than latest timed Part -> stays visible as seen (749A), null cursor, no error.
    db.tables["users"][0]["today_seen_at"] = _iso(NOW - timedelta(minutes=10))
    db.tables["users"][0]["today_seen_key"] = "speaking:other"
    after_seen = st.build_new_results(db, USER_ID, NOW)
    assert [(r["key"], r["seen"]) for r in after_seen["new_results"]] == [("speaking:s-p3", True)]
    assert after_seen["new_results_cursor"] is None

    # All 3 Parts have null completed_at -> empty, no error.
    db_all_null = _FakeDB({
        "users": [_base_user()],
        "students": [],
        "sessions": _ft_parts("ft-1", t1=None, t2=None, t3=None),
        "questions": _ft_questions("s-p1", "s-p2", "s-p3"),
    })
    assert st.build_new_results(db_all_null, USER_ID, NOW) == {
        "new_results": [],
        "new_results_cursor": None,
    }


def test_same_timestamp_fallback_on_missing_or_failed_questions_and_retry():
    same_t = NOW - timedelta(hours=1)
    # Same timestamp across all 3 Parts -> 1 row with valid key (max id = s-p3)
    db_same = _FakeDB({
        "users": [_base_user()],
        "students": [],
        "sessions": _ft_parts("ft-1", t1=same_t, t2=same_t, t3=same_t),
        "questions": _ft_questions("s-p1", "s-p2", "s-p3"),
    })
    out_same = st.build_new_results(db_same, USER_ID, NOW)
    assert len(out_same["new_results"]) == 1
    assert out_same["new_results"][0]["key"] == "speaking:s-p3"

    # Missing questions -> falls back to 3 separate rows (2 shown per page)
    db_no_q = _FakeDB({
        "users": [_base_user()],
        "students": [],
        "sessions": _ft_parts(
            "ft-1",
            t1=NOW - timedelta(hours=3), t2=NOW - timedelta(hours=2), t3=NOW - timedelta(hours=1),
        ),
        "questions": [],
    })
    out_no_q = st.build_new_results(db_no_q, USER_ID, NOW)
    assert len(out_no_q["new_results"]) == 2
    assert all(item["href"].startswith("/result?id=") for item in out_no_q["new_results"])

    # Question lookup fails -> falls back to individual rows; succeeds on next read -> 1 Full Test row
    db_same.fail_questions = True
    out_err = st.build_new_results(db_same, USER_ID, NOW)
    assert len(out_err["new_results"]) == 2
    assert all(item["href"].startswith("/result?id=") for item in out_err["new_results"])
    db_same.fail_questions = False
    out_ok = st.build_new_results(db_same, USER_ID, NOW)
    assert len(out_ok["new_results"]) == 1
    assert out_ok["new_results"][0]["title"] == "Speaking Full Test"


def test_50_results_before_last_part_does_not_jump_cursor():
    t1 = NOW - timedelta(hours=10)
    t2 = NOW - timedelta(hours=9)
    t3 = NOW - timedelta(minutes=10)
    early_singles = [
        {
            "id": f"single-{i:02d}",
            "user_id": USER_ID,
            "part": 1,
            "status": "completed",
            "mode": "practice",
            "overall_band": 6.0,
            "completed_at": _iso(NOW - timedelta(hours=8) + timedelta(minutes=i)),
            "sitting_id": None,
            "full_test_attempt_id": None,
        }
        for i in range(50)
    ]
    db = _FakeDB({
        "users": [_base_user()],
        "students": [],
        "sessions": _ft_parts("ft-1", t1=t1, t2=t2, t3=t3) + early_singles,
        "questions": _ft_questions("s-p1", "s-p2", "s-p3"),
    })
    out = st.build_new_results(db, USER_ID, NOW)
    assert len(out["new_results"]) == 2
    assert [r["key"] for r in out["new_results"]] == ["speaking:single-01", "speaking:single-00"]
    assert out["new_results_cursor"]["seen_key"] == "speaking:single-01"


def test_sibling_lookup_error_propagates_to_degraded():
    db = _FakeDB({
        "users": [_base_user()],
        "students": [],
        "sessions": _ft_parts(
            "ft-1",
            t1=NOW - timedelta(hours=3), t2=NOW - timedelta(hours=2), t3=NOW - timedelta(hours=1),
        ),
        "questions": _ft_questions("s-p1", "s-p2", "s-p3"),
    })
    # Trigger sibling failure when the sibling SELECT (includes sitting_id) runs
    real_exec = _FakeQuery.execute

    def _boom_on_sibling(self):
        if self.table == "sessions" and "sitting_id" in self.cols:
            raise RuntimeError("siblings boom")
        return real_exec(self)

    with patch.object(_FakeQuery, "execute", _boom_on_sibling):
        with pytest.raises(RuntimeError, match="siblings boom"):
            st.build_new_results(db, USER_ID, NOW)


def test_single_and_test_part_skip_sibling_query_and_isolate_other_user():
    t = NOW - timedelta(hours=1)
    db = _FakeDB({
        "users": [_base_user()],
        "students": [],
        "sessions": [
            {
                "id": "p-single", "user_id": USER_ID, "part": 2, "status": "completed",
                "mode": "test_part", "overall_band": 6.5, "completed_at": _iso(t),
                "sitting_id": None, "full_test_attempt_id": None,
            },
            *_ft_parts("ft-other", user_id=OTHER_USER_ID, t1=t, t2=t, t3=t),
        ],
        "questions": [],
    })
    out = st.build_new_results(db, USER_ID, NOW)
    assert len(out["new_results"]) == 1
    assert out["new_results"][0]["title"] == "Speaking Part 2"
    assert out["new_results"][0]["href"] == "/result?id=p-single"
    # Only 1 sessions query ran (no extra sibling query)
    assert sum(1 for tbl, _ in db.calls if tbl == "sessions") == 1


def test_skill_hub_history_title_matches_speaking_full_test_casing():
    t = NOW - timedelta(hours=1)
    db = _FakeDB({"sessions": _ft_parts("ft-1", t1=t, t2=t, t3=t)})
    hist = ssh._speaking_history(db, USER_ID)
    assert len(hist) == 1
    assert hist[0]["title"] == "Speaking Full Test"
    assert hist[0]["kind"] == "Full test"
