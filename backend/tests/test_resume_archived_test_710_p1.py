"""Mục 710 PR 1 (D-839, RESUME-ARCHIVED-TEST-1): hide draft/archived/missing tests from resume."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from services import student_skill_hub, student_today
from services.reading_deadline import keep_published_attempts

NOW = datetime(2026, 12, 23, 8, 0, tzinfo=timezone.utc)
USER_ID = "u-710"


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple] = []
        self._order_col: str | None = None
        self._order_desc = False
        self._limit: int | None = None
        self._cols = ""

    def select(self, cols: str):
        self._cols = cols
        return self

    def eq(self, col, val):
        self._filters.append(("eq", col, val))
        return self

    def gt(self, col, val):
        self._filters.append(("gt", col, val))
        return self

    def is_(self, col, val):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col, vals):
        self._filters.append(("in", col, {str(v) for v in vals}))
        return self

    def order(self, col, desc=False):
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        self._db.reads.append((self._table, self._cols, self._limit))
        if self._table in self._db.fail_tables:
            raise RuntimeError(f"boom:{self._table}")
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if r.get(col) == val]
            elif kind == "gt":
                rows = [r for r in rows if str(r.get(col) or "") > str(val)]
            elif kind == "is" and val == "null":
                rows = [r for r in rows if r.get(col) is None]
            elif kind == "in":
                rows = [r for r in rows if str(r.get(col) or "") in val]
        if self._order_col:
            rows.sort(key=lambda r: str(r.get(self._order_col) or ""), reverse=self._order_desc)
        if self._limit is not None:
            rows = rows[: self._limit]
        return SimpleNamespace(data=rows)


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], *, fail_tables: set[str] | None = None):
        self.tables = tables
        self.fail_tables = set(fail_tables or ())
        self.reads: list[tuple[str, str, int | None]] = []

    def table(self, name: str):
        return _Query(self, name)


def _attempt(aid: str, test_id: str, minutes_ago: int, **extra) -> dict:
    started = NOW - timedelta(minutes=minutes_ago)
    return {
        "id": aid,
        "user_id": USER_ID,
        "test_id": test_id,
        "status": "in_progress",
        "started_at": started.isoformat(),
        "resume_expires_at": (NOW + timedelta(hours=6)).isoformat(),
        "class_assignment_item_id": None,
        **extra,
    }


def test_keep_published_attempts_strictly_requires_published_status():
    rows = [
        {"test_id": "pub"},
        {"test_id": "arch"},
        {"test_id": "draft"},
        {"test_id": "nostatus"},
        {"test_id": "missing"},
    ]
    tests_by_id = {
        "pub": {"id": "pub", "status": "published"},
        "arch": {"id": "arch", "status": "archived"},
        "draft": {"id": "draft", "status": "draft"},
        "nostatus": {"id": "nostatus"},
    }
    assert keep_published_attempts(rows, tests_by_id) == [{"test_id": "pub"}]


@pytest.mark.parametrize("status", ["archived", "draft", "missing"])
def test_unpublished_tests_hidden_for_all_three_kinds_on_both_surfaces(status):
    tests_reading = [] if status == "missing" else [
        {"id": "rt-x", "test_id": "CODE-X", "title": "Hidden R", "status": status, "time_limit_minutes": 60},
    ]
    tests_listening = [] if status == "missing" else [
        {"id": "lt-x", "title": "Hidden L", "status": status, "programme_id": None},
    ]
    db = _FakeDB({
        "sessions": [],
        "reading_test_attempts": [_attempt("r1", "rt-x", 5, sitting_id=None)],
        "listening_test_attempts": [_attempt("l1", "lt-x", 6, sitting_id=None, scoring_policy="diagnostic")],
        "dictation_attempts": [_attempt("d1", "lt-x", 7, section_num=1)],
        "reading_tests": tests_reading,
        "listening_tests": tests_listening,
    })
    assert student_today.build_resume(db, USER_ID, NOW) == []
    assert student_skill_hub._resume_for(db, USER_ID, "reading", NOW) == []
    assert student_skill_hub._resume_for(db, USER_ID, "listening", NOW) == []


@pytest.mark.parametrize("kind", ["reading", "listening", "dictation"])
def test_four_newer_unpublished_do_not_hide_older_published_attempt(kind):
    tables: dict[str, list[dict]] = {
        "sessions": [],
        "reading_test_attempts": [],
        "listening_test_attempts": [],
        "dictation_attempts": [],
        "reading_tests": [
            {"id": "rt-bad", "test_id": "R-BAD", "title": "Bad R", "status": "archived", "time_limit_minutes": 60},
            {"id": "rt-ok", "test_id": "R-OK", "title": "Open R", "status": "published", "time_limit_minutes": 60},
        ],
        "listening_tests": [
            {"id": "lt-bad", "title": "Bad L", "status": "draft", "programme_id": None},
            {"id": "lt-ok", "title": "Open L", "status": "published", "programme_id": None},
        ],
    }
    if kind == "reading":
        tables["reading_test_attempts"] = [_attempt(f"r-{i}", "rt-bad", 1 + i, sitting_id=None) for i in range(4)]
        tables["reading_test_attempts"].append(_attempt("r-ok", "rt-ok", 20, sitting_id=None))
        skill = "reading"
        expected_title_today = "Open R"
        expected_title_hub = "Open R"
    elif kind == "listening":
        tables["listening_test_attempts"] = [
            _attempt(f"l-{i}", "lt-bad", 1 + i, sitting_id=None, scoring_policy="diagnostic") for i in range(4)
        ]
        tables["listening_test_attempts"].append(
            _attempt("l-ok", "lt-ok", 20, sitting_id=None, scoring_policy="diagnostic"),
        )
        skill = "listening"
        expected_title_today = "Open L"
        expected_title_hub = "Open L"
    else:
        tables["dictation_attempts"] = [_attempt(f"d-{i}", "lt-bad", 1 + i, section_num=1) for i in range(4)]
        tables["dictation_attempts"].append(_attempt("d-ok", "lt-ok", 20, section_num=1))
        skill = "listening"
        expected_title_today = "Open L"
        expected_title_hub = "Chép chính tả Section 1 · Open L"

    db_today = _FakeDB(tables)
    today_items = student_today.build_resume(db_today, USER_ID, NOW)
    assert [i["title"] for i in today_items] == [expected_title_today]

    # Single test-table read per kind (no 3rd read), and 3x fetch_limit on attempts.
    test_table = "reading_tests" if kind == "reading" else "listening_tests"
    attempt_table = {"reading": "reading_test_attempts", "listening": "listening_test_attempts", "dictation": "dictation_attempts"}[kind]
    assert len([r for r in db_today.reads if r[0] == test_table]) == 1
    assert [r[2] for r in db_today.reads if r[0] == attempt_table] == [student_today.RESUME_LIMIT * 3]

    db_hub = _FakeDB(tables)
    hub_items = student_skill_hub._resume_for(db_hub, USER_ID, skill, NOW)
    assert [i["title"] for i in hub_items] == [expected_title_hub]
    assert len([r for r in db_hub.reads if r[0] == test_table]) == 1
    assert [r[2] for r in db_hub.reads if r[0] == attempt_table] == [student_skill_hub.RESUME_LIMIT * 3]


def test_republished_test_reappears_immediately():
    tests = [{"id": "lt-1", "title": "Paper L1", "status": "archived", "programme_id": None}]
    tables = {
        "sessions": [],
        "reading_test_attempts": [],
        "dictation_attempts": [],
        "reading_tests": [],
        "listening_tests": tests,
        "listening_test_attempts": [_attempt("l1", "lt-1", 5, sitting_id=None, scoring_policy="diagnostic")],
    }
    assert student_today.build_resume(_FakeDB(tables), USER_ID, NOW) == []
    assert student_skill_hub._resume_for(_FakeDB(tables), USER_ID, "listening", NOW) == []

    tests[0]["status"] = "published"
    assert [i["title"] for i in student_today.build_resume(_FakeDB(tables), USER_ID, NOW)] == ["Paper L1"]
    assert [i["title"] for i in student_skill_hub._resume_for(_FakeDB(tables), USER_ID, "listening", NOW)] == ["Paper L1"]


@pytest.mark.parametrize("fail_table", ["reading_tests", "listening_tests"])
def test_test_status_read_failure_propagates_from_resume_builders(fail_table):
    tables = {
        "users": [{"id": USER_ID, "target_band": None, "exam_date": None}],
        "sessions": [],
        "reading_tests": [{"id": "rt-1", "test_id": "R1", "title": "R1", "status": "published", "time_limit_minutes": 60}],
        "listening_tests": [{"id": "lt-1", "title": "L1", "status": "published", "programme_id": None}],
        "reading_test_attempts": [_attempt("r1", "rt-1", 5, sitting_id=None)],
        "listening_test_attempts": [_attempt("l1", "lt-1", 5, sitting_id=None, scoring_policy="diagnostic")],
        "dictation_attempts": [],
    }
    db = _FakeDB(tables, fail_tables={fail_table})

    with pytest.raises(RuntimeError, match=f"boom:{fail_table}"):
        student_today.build_resume(db, USER_ID, NOW)

    with pytest.raises(RuntimeError, match=f"boom:{fail_table}"):
        skill = "reading" if fail_table == "reading_tests" else "listening"
        student_skill_hub._resume_for(db, USER_ID, skill, NOW)


def test_today_and_skill_hub_mark_resume_degraded_on_status_read_failure(monkeypatch):
    class _FixedDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return NOW.astimezone(tz) if tz is not None else NOW

    monkeypatch.setattr(student_today, "datetime", _FixedDatetime)

    async def _run():
        failing_db = _FakeDB({
            "sessions": [],
            "reading_test_attempts": [_attempt("r1", "rt-1", 5, sitting_id=None)],
            "listening_test_attempts": [],
            "dictation_attempts": [],
        }, fail_tables={"reading_tests"})
        today_out = await student_today.get_resume_view(lambda: failing_db, USER_ID, active=True)
        assert today_out == {"resume": [], "degraded": ["resume"]}

        monkeypatch.setattr(student_skill_hub, "_credits_for", lambda *_a: (None, False))
        monkeypatch.setattr(student_today, "_visible_assignments_for", lambda *_a, **_k: (False, [], False))
        monkeypatch.setattr(student_skill_hub, "_catalog_groups", lambda *_a: [])
        monkeypatch.setattr(student_skill_hub, "_attempts_for", lambda *_a: [])
        monkeypatch.setattr(student_skill_hub, "_history_for", lambda *_a: [])
        hub_out = await student_skill_hub.get_skill_hub_concurrent(
            lambda: failing_db, USER_ID, "reading", now=NOW,
        )
        assert "resume" in hub_out["degraded"]
        assert hub_out["resume"] == []

    asyncio.run(_run())
