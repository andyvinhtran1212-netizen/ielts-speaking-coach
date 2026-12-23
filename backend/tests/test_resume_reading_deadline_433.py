"""Behavioral tests for RESUME-READING-DEADLINE-1 (#433 / D-487).

Covers BOTH resume paths:
  - ``services.student_today.build_resume``
  - ``services.student_skill_hub._resume_for``
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

from services import reading_deadline
from services.student_skill_hub import _resume_for
from services.student_today import RESUME_LIMIT, _reading_codes, build_resume

NOW = datetime(2026, 12, 22, 12, 0, 0, tzinfo=timezone.utc)
USER_ID = "user-433"


class _FakeQuery:
    def __init__(self, rows: list[dict], *, table_name: str):
        self._rows = list(rows)
        self._table_name = table_name
        self._limit: int | None = None
        self._order_col: str | None = None
        self._order_desc = False

    def select(self, _cols: str):
        return self

    def eq(self, col: str, val):
        self._rows = [r for r in self._rows if r.get(col) == val]
        return self

    def gt(self, col: str, val):
        self._rows = [r for r in self._rows if r.get(col) is not None and str(r.get(col)) > str(val)]
        return self

    def is_(self, col: str, val):
        if val == "null":
            self._rows = [r for r in self._rows if r.get(col) is None]
        return self

    def in_(self, col: str, vals):
        allowed = {str(v) for v in vals}
        self._rows = [r for r in self._rows if str(r.get(col)) in allowed]
        return self

    def order(self, col: str, desc: bool = False):
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        out = list(self._rows)
        if self._order_col:
            out.sort(key=lambda r: str(r.get(self._order_col) or ""), reverse=self._order_desc)
        if self._limit is not None:
            out = out[: self._limit]
        return SimpleNamespace(data=out)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self._tables = tables

    def table(self, name: str):
        return _FakeQuery(self._tables.get(name, []), table_name=name)


def _attempt(
    aid: str,
    test_id: str,
    started_at: datetime,
    *,
    class_assignment_item_id: str | None = None,
    sitting_id: str | None = None,
) -> dict:
    return {
        "id": aid,
        "user_id": USER_ID,
        "test_id": test_id,
        "status": "in_progress",
        "started_at": started_at.isoformat(),
        "resume_expires_at": (started_at + timedelta(hours=24)).isoformat(),
        "class_assignment_item_id": class_assignment_item_id,
        "sitting_id": sitting_id,
    }


def _both_paths(db: _FakeDB) -> tuple[list[dict], list[dict]]:
    today_items = build_resume(db, USER_ID, NOW)
    hub_items = _resume_for(db, USER_ID, "reading", NOW)
    return today_items, hub_items


def test_reading_15m_expired_8h_ago_dropped_and_5m_ago_kept_on_both_paths() -> None:
    db = _FakeDB({
        "reading_tests": [
            {"id": "rt-exp", "test_id": "CODE-EXP", "title": "Expired 15m", "time_limit_minutes": 15, "status": "published"},
            {"id": "rt-ok", "test_id": "CODE-OK", "title": "Open 15m", "time_limit_minutes": 15, "status": "published"},
        ],
        "reading_test_attempts": [
            _attempt("a-exp", "rt-exp", NOW - timedelta(hours=8)),
            _attempt("a-ok", "rt-ok", NOW - timedelta(minutes=5)),
        ],
    })
    today_items, hub_items = _both_paths(db)
    assert [i["title"] for i in today_items] == ["Open 15m"]
    assert [i["title"] for i in hub_items] == ["Open 15m"]
    # _reading_codes return type stays Dict[str, str].
    assert _reading_codes(db, ["rt-exp", "rt-ok"]) == {"rt-exp": "CODE-EXP", "rt-ok": "CODE-OK"}


def test_exact_grace_boundary_and_missing_time_limit_on_both_paths() -> None:
    grace = reading_deadline.SUBMIT_GRACE_SECONDS
    limit_min = 15
    exact_edge = NOW - timedelta(seconds=limit_min * 60 + grace)
    past_edge = NOW - timedelta(seconds=limit_min * 60 + grace + 1)

    db = _FakeDB({
        "reading_tests": [
            {"id": "rt-edge", "test_id": "CODE-EDGE", "title": "At grace edge", "time_limit_minutes": limit_min, "status": "published"},
            {"id": "rt-past", "test_id": "CODE-PAST", "title": "Past grace 1s", "time_limit_minutes": limit_min, "status": "published"},
            {"id": "rt-nolim", "test_id": "CODE-NOLIM", "title": "Missing limit", "time_limit_minutes": None, "status": "published"},
        ],
        "reading_test_attempts": [
            _attempt("a-edge", "rt-edge", exact_edge),
            _attempt("a-past", "rt-past", past_edge),
            _attempt("a-nolim", "rt-nolim", NOW - timedelta(hours=10)),
        ],
    })
    today_items, hub_items = _both_paths(db)
    assert [i["title"] for i in today_items] == ["At grace edge", "Missing limit"]
    assert [i["title"] for i in hub_items] == ["At grace edge", "Missing limit"]


def test_four_newer_expired_attempts_do_not_hide_older_open_attempt() -> None:
    assert RESUME_LIMIT == 4
    # 4 expired 15m attempts are NEWER than the older still-open 60m attempt.
    attempts = [
        _attempt(f"a-exp-{i}", "rt-15", NOW - timedelta(minutes=30 + i))
        for i in range(4)
    ]
    attempts.append(_attempt("a-open-older", "rt-60", NOW - timedelta(minutes=50)))

    db = _FakeDB({
        "reading_tests": [
            {"id": "rt-15", "test_id": "CODE-15", "title": "Expired 15m", "time_limit_minutes": 15, "status": "published"},
            {"id": "rt-60", "test_id": "CODE-60", "title": "Older Open 60m", "time_limit_minutes": 60, "status": "published"},
        ],
        "reading_test_attempts": attempts,
    })
    today_items, hub_items = _both_paths(db)
    assert [i["title"] for i in today_items] == ["Older Open 60m"]
    assert [i["title"] for i in hub_items] == ["Older Open 60m"]


def test_overdue_class_assignment_reading_attempt_is_dropped_on_both_paths() -> None:
    db = _FakeDB({
        "reading_tests": [
            {"id": "rt-cls", "test_id": "CODE-CLS", "title": "Class Reading", "time_limit_minutes": 20, "status": "published"},
        ],
        "reading_test_attempts": [
            _attempt(
                "a-cls",
                "rt-cls",
                NOW - timedelta(hours=2),
                class_assignment_item_id="item-cls-1",
                sitting_id=None,
            ),
        ],
    })
    today_items, hub_items = _both_paths(db)
    assert today_items == []
    assert hub_items == []


def test_listening_dictation_and_speaking_resume_unaffected() -> None:
    db = _FakeDB({
        "listening_tests": [
            {"id": "lt-1", "title": "Listening Paper", "time_limit_minutes": 10, "status": "published"},
        ],
        "listening_test_attempts": [
            _attempt("l-1", "lt-1", NOW - timedelta(hours=8)),
        ],
        "dictation_attempts": [
            {
                "id": "d-1",
                "user_id": USER_ID,
                "test_id": "lt-1",
                "section_num": 1,
                "status": "in_progress",
                "started_at": (NOW - timedelta(hours=8)).isoformat(),
                "resume_expires_at": (NOW + timedelta(hours=16)).isoformat(),
                "class_assignment_item_id": None,
            }
        ],
        "sessions": [
            {
                "id": "s-1",
                "user_id": USER_ID,
                "part": 2,
                "mode": "practice",
                "status": "in_progress",
                "started_at": (NOW - timedelta(hours=8)).isoformat(),
                "resume_expires_at": (NOW + timedelta(hours=16)).isoformat(),
                "sitting_id": None,
            }
        ],
    })
    today_items = build_resume(db, USER_ID, NOW)
    assert sorted(i["kind"] for i in today_items) == ["dictation", "listening", "speaking"]
    hub_listening = _resume_for(db, USER_ID, "listening", NOW)
    assert sorted(i["kind"] for i in hub_listening) == ["dictation", "listening"]
