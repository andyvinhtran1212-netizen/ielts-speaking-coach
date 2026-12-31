"""Behavioral tests for Mục 843 (D-1069) Commit 2 (Phần 5):
- student_today.build_resume & student_skill_hub._resume_for collapse a Full Test attempt
  into 1 row ("Speaking Full Test, đang ở Part N") linking to the latest Part.
- Expiry is the earliest resume_expires_at across ALL Parts; if any Part expired,
  no resume row is shown (including on legacy student_home_aggregator).
- Extra rows are fetched before grouping so 3 Parts don't crowd out other sessions.
- Legacy sessions without full_test_attempt_id keep their individual behavior.
"""

from __future__ import annotations

import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parent.parent))

from services import student_home_aggregator as home  # noqa: E402
from services import student_skill_hub as hub  # noqa: E402
from services import student_today as today  # noqa: E402


NOW = datetime(2026, 12, 24, 12, 0, 0, tzinfo=timezone.utc)


def _iso(hours: float) -> str:
    return (NOW + timedelta(hours=hours)).isoformat()


class _FakeQuery:
    def __init__(self, rows):
        self._rows = list(rows)
        self._eq = []
        self._in = []
        self._gt = []
        self._is_null = []
        self._order = None
        self._limit = None

    def select(self, *args, **kwargs):
        return self

    def eq(self, col, val):
        self._eq.append((col, val))
        return self

    def in_(self, col, vals):
        self._in.append((col, {str(v) for v in vals}))
        return self

    def gt(self, col, val):
        self._gt.append((col, val))
        return self

    def is_(self, col, val):
        if val == "null":
            self._is_null.append(col)
        return self

    @property
    def not_(self):
        return self

    def order(self, col, desc=False):
        self._order = (col, desc)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        out = []
        for row in self._rows:
            if any(str(row.get(c)) != str(v) for c, v in self._eq):
                continue
            if any(str(row.get(c)) not in vals for c, vals in self._in):
                continue
            if any(row.get(c) is not None for c in self._is_null):
                continue
            if any(
                not row.get(c) or str(row.get(c)) <= str(v)
                for c, v in self._gt
            ):
                continue
            out.append(dict(row))
        if self._order:
            col, desc = self._order
            out.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._limit is not None:
            out = out[: self._limit]
        return SimpleNamespace(data=out, count=len(self._rows))


class _FakeDB:
    def __init__(self, tables):
        self._tables = tables
        self.session_limits = []

    def table(self, name):
        q = _FakeQuery(self._tables.get(name, []))
        orig_limit = q.limit

        def track_limit(n):
            if name == "sessions":
                self.session_limits.append(n)
            return orig_limit(n)

        q.limit = track_limit
        return q


def _ft_part(sid, attempt_id, part, *, started_h, exp_h, status="in_progress"):
    return {
        "id": sid,
        "user_id": "u-1",
        "mode": "test_full",
        "part": part,
        "status": status,
        "sitting_id": None,
        "full_test_attempt_id": attempt_id,
        "started_at": _iso(started_h),
        "resume_expires_at": _iso(exp_h),
        "overall_band": None,
    }


def test_today_and_hub_collapse_three_part_full_test_to_one_row_with_earliest_expiry():
    sessions = [
        _ft_part("s-p1", "att-1", 1, started_h=-3, exp_h=21),
        _ft_part("s-p2", "att-1", 2, started_h=-2, exp_h=22),
        _ft_part("s-p3", "att-1", 3, started_h=-1, exp_h=23),
    ]
    db = _FakeDB({"sessions": sessions})

    today_items = today.build_resume(db, "u-1", NOW)
    assert len(today_items) == 1
    assert today_items[0]["kind"] == "speaking"
    assert today_items[0]["title"] == "Speaking Full Test, đang ở Part 3"
    assert "session_id=s-p3" in today_items[0]["href"]
    assert today_items[0]["expires_at"] == _iso(21)
    assert db.session_limits[0] == today.RESUME_LIMIT * 3

    hub_items = hub._resume_for(db, "u-1", "speaking", NOW)
    assert len(hub_items) == 1
    assert hub_items[0]["title"] == "Speaking Full Test, đang ở Part 3"
    assert "session_id=s-p3" in hub_items[0]["href"]


def test_expired_part_1_hides_resume_even_when_part_3_is_still_active():
    sessions = [
        _ft_part("s-p1", "att-expired", 1, started_h=-25, exp_h=-1),  # expired!
        _ft_part("s-p2", "att-expired", 2, started_h=-23, exp_h=1),
        _ft_part("s-p3", "att-expired", 3, started_h=-22, exp_h=2),
    ]
    db = _FakeDB({"sessions": sessions})

    assert today.build_resume(db, "u-1", NOW) == []
    assert hub._resume_for(db, "u-1", "speaking", NOW) == []


def test_three_parts_do_not_crowd_out_other_speaking_or_other_skill_rows():
    sessions = [
        _ft_part("s-p1", "att-1", 1, started_h=-3, exp_h=21),
        _ft_part("s-p2", "att-1", 2, started_h=-2, exp_h=22),
        _ft_part("s-p3", "att-1", 3, started_h=-1, exp_h=23),
        # Older standalone speaking practice sessions
        {
            "id": "prac-1",
            "user_id": "u-1",
            "mode": "practice",
            "part": 1,
            "status": "in_progress",
            "sitting_id": None,
            "full_test_attempt_id": None,
            "started_at": _iso(-4),
            "resume_expires_at": _iso(20),
        },
        {
            "id": "prac-2",
            "user_id": "u-1",
            "mode": "practice",
            "part": 2,
            "status": "in_progress",
            "sitting_id": None,
            "full_test_attempt_id": None,
            "started_at": _iso(-5),
            "resume_expires_at": _iso(19),
        },
    ]
    db = _FakeDB({"sessions": sessions})

    today_items = today.build_resume(db, "u-1", NOW)
    titles = [item["title"] for item in today_items]
    assert titles == [
        "Speaking Full Test, đang ở Part 3",
        "Speaking Part 1",
        "Speaking Part 2",
    ]


def test_legacy_session_without_attempt_id_stays_unchanged():
    sessions = [
        {
            "id": "legacy-p2",
            "user_id": "u-1",
            "mode": "test_full",
            "part": 2,
            "status": "in_progress",
            "sitting_id": None,
            "full_test_attempt_id": None,
            "started_at": _iso(-1),
            "resume_expires_at": _iso(23),
        }
    ]
    db = _FakeDB({"sessions": sessions})

    items = today.build_resume(db, "u-1", NOW)
    assert len(items) == 1
    assert items[0]["title"] == "Speaking Part 2"
    assert "session_id=legacy-p2" in items[0]["href"]


def test_legacy_home_aggregator_blocks_resume_when_part_1_expired():
    sessions = [
        _ft_part("s-p1", "att-exp", 1, started_h=-25, exp_h=-1),
        _ft_part("s-p3", "att-exp", 3, started_h=-22, exp_h=2),
    ]
    db = _FakeDB({"sessions": sessions})

    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW if tz is None else NOW.astimezone(tz)

    with (
        patch.object(home, "datetime", _FixedDatetime),
        patch(
            "services.speaking_session_links.learner_speaking_summary",
            return_value={"latest_band": None, "attempts_count": 0},
        ),
    ):
        res = home._build_speaking(db, "u-1")

    assert res["last_session_status"] != "in_progress"
    assert res["last_session_id"] is None
