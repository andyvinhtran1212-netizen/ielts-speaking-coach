"""Mục 903 (D-1175, RESUME-ARCHIVED-CLASS-1): never offer archived-class work in Resume."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from services import class_archive_service as cas
from services import student_skill_hub as hub
from services import student_today as st

NOW = datetime(2026, 12, 25, 8, 0, tzinfo=timezone.utc)
USER_ID = "u-903"
STUDENT_ID = "stu-903"
ARCHIVED_AT = (NOW - timedelta(hours=2)).isoformat()
BEFORE_ARCHIVE = (NOW - timedelta(hours=4)).isoformat()
AFTER_ARCHIVE = (NOW - timedelta(hours=1)).isoformat()
EXPIRES = (NOW + timedelta(hours=6)).isoformat()


class _Query:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._filters: list[tuple] = []
        self._order_col: str | None = None
        self._order_desc = False
        self._limit: int | None = None
        self._cols: list[str] = []

    def select(self, cols: str = "*", **_k):
        self._cols = [c.strip() for c in cols.split(",")]
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def gt(self, col: str, val):
        self._filters.append(("gt", col, val))
        return self

    def is_(self, col: str, val):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, {str(v) for v in vals}))
        return self

    def order(self, col: str, desc: bool = False):
        self._order_col = col
        self._order_desc = desc
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        self._db.reads.append(self._table)
        if self._table in self._db.fail:
            raise RuntimeError(f"boom:{self._table}")
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for kind, col, val in self._filters:
            if kind == "eq":
                rows = [r for r in rows if str(r.get(col)) == str(val)]
            elif kind == "gt":
                if isinstance(val, (int, float)):
                    rows = [r for r in rows if (r.get(col) or 0) > val]
                else:
                    rows = [r for r in rows if str(r.get(col) or "") > str(val)]
            elif kind == "is" and val == "null":
                rows = [r for r in rows if r.get(col) is None]
            elif kind == "in":
                rows = [r for r in rows if str(r.get(col) or "") in val]
        if self._order_col:
            rows.sort(key=lambda r: str(r.get(self._order_col) or ""), reverse=self._order_desc)
        if self._limit is not None:
            rows = rows[: self._limit]
        if "*" not in self._cols:
            # Like PostgREST: a column the code did not ask for is not in the row.
            rows = [{k: v for k, v in r.items() if k in self._cols} for r in rows]
        return SimpleNamespace(data=rows)


class _DB:
    def __init__(self, tables: dict[str, list[dict]], *, fail: set[str] | None = None):
        self.tables = tables
        self.fail = set(fail or ())
        self.reads: list[str] = []

    def table(self, name: str):
        return _Query(self, name)


def _attempt(aid: str, minutes_ago: int, *, item_id: str | None = None, test_id: str = "t1", **extra) -> dict:
    return {
        "id": aid,
        "user_id": USER_ID,
        "status": "in_progress",
        "started_at": (NOW - timedelta(minutes=minutes_ago)).isoformat(),
        "resume_expires_at": EXPIRES,
        "class_assignment_item_id": item_id,
        "test_id": test_id,
        "sitting_id": None,
        **extra,
    }


def _class_tables() -> dict[str, list[dict]]:
    return {
        "cohorts": [
            {"id": "c-arch", "is_active": False, "archived_at": ARCHIVED_AT},
            {"id": "c-legacy", "is_active": False, "archived_at": None},
            {"id": "c-open", "is_active": True, "archived_at": None},
        ],
        "class_assignments": [
            {"id": "ca-arch", "cohort_id": "c-arch"},
            {"id": "ca-legacy", "cohort_id": "c-legacy", "status": "published"},
            {"id": "ca-open", "cohort_id": "c-open"},
        ],
        "class_assignment_items": [
            {"id": "it-arch", "assignment_id": "ca-arch"},
            {"id": "it-legacy", "assignment_id": "ca-legacy"},
            {"id": "it-open", "assignment_id": "ca-open"},
        ],
        "reading_tests": [
            {"id": "rt-1", "test_id": "R1", "title": "Reading 1", "status": "published", "time_limit_minutes": 60},
        ],
        "listening_tests": [
            {"id": "lt-1", "title": "Listening 1", "status": "published", "programme_id": None},
        ],
        "students": [{"id": STUDENT_ID, "user_id": USER_ID}],
        "writing_drafts": [],
        "writing_assignments": [],
        "writing_prompts": [],
    }


def test_archived_class_item_ids_zero_reads_when_empty_and_three_when_present():
    db_empty = _DB(_class_tables())
    assert cas.archived_class_item_ids(db_empty, []) == set()
    assert db_empty.reads == []

    db = _DB(_class_tables())
    assert cas.archived_class_item_ids(db, ["it-arch", "it-legacy", "it-open", "it-missing"]) == {"it-arch"}
    assert db.reads == ["class_assignment_items", "class_assignments", "cohorts"]


@pytest.mark.parametrize(
    ("kind", "table", "extra"),
    [
        ("speaking", "sessions", {"part": 1, "mode": "single"}),
        ("reading", "reading_test_attempts", {"test_id": "rt-1"}),
        ("listening", "listening_test_attempts", {"test_id": "lt-1", "scoring_policy": "diagnostic"}),
        ("dictation", "dictation_attempts", {"test_id": "lt-1", "section_num": 1}),
    ],
)
def test_build_resume_and_skill_hub_filter_archived_keep_legacy_and_missing_and_propagate_error(
    kind, table, extra,
):
    tables = _class_tables()
    for tname in ("sessions", "reading_test_attempts", "listening_test_attempts", "dictation_attempts"):
        tables[tname] = []
    tables[table] = [
        _attempt("a-arch", 1, item_id="it-arch", **extra),
        _attempt("a-legacy", 2, item_id="it-legacy", **extra),
        _attempt("a-missing", 3, item_id="it-missing", **extra),
    ]

    db = _DB(tables)
    today_rows = st.build_resume(db, USER_ID, NOW)
    assert len(today_rows) == 2
    assert all("it-arch" not in r["href"] and "a-arch" not in r["href"] for r in today_rows)
    # Single batched lookup across all 4 sources: exactly 1 read per class table.
    assert db.reads.count("class_assignment_items") == 1
    assert db.reads.count("class_assignments") == 1
    assert db.reads.count("cohorts") == 1

    skill = "listening" if kind == "dictation" else kind
    hub_db = _DB(tables)
    hub_rows = hub._resume_for(hub_db, USER_ID, skill, NOW)
    assert len(hub_rows) == 2
    assert all("it-arch" not in r["href"] and "a-arch" not in r["href"] for r in hub_rows)

    err_db = _DB(tables, fail={"cohorts"})
    with pytest.raises(RuntimeError, match="boom:cohorts"):
        st.build_resume(err_db, USER_ID, NOW)
    with pytest.raises(RuntimeError, match="boom:cohorts"):
        hub._resume_for(_DB(tables, fail={"cohorts"}), USER_ID, skill, NOW)


def test_writing_draft_scans_up_to_9_in_batch_and_respects_archive_finish_allowed():
    tables = _class_tables()
    for tname in ("sessions", "reading_test_attempts", "listening_test_attempts", "dictation_attempts"):
        tables[tname] = []
    tables["writing_drafts"] = [
        {"student_id": STUDENT_ID, "assignment_id": "wa-arch-untimed", "word_count": 50, "updated_at": (NOW - timedelta(minutes=1)).isoformat()},
        {"student_id": STUDENT_ID, "assignment_id": "wa-missing", "word_count": 50, "updated_at": (NOW - timedelta(minutes=2)).isoformat()},
        {"student_id": STUDENT_ID, "assignment_id": "wa-submitted", "word_count": 50, "updated_at": (NOW - timedelta(minutes=3)).isoformat()},
        {"student_id": STUDENT_ID, "assignment_id": "wa-timed-ok", "word_count": 50, "updated_at": (NOW - timedelta(minutes=4)).isoformat()},
    ]
    tables["writing_assignments"] = [
        {"id": "wa-arch-untimed", "prompt_id": "p1", "status": "assigned", "cohort_id": "c-arch", "is_timed": False, "started_at": BEFORE_ARCHIVE, "submitted_at": None},
        {"id": "wa-submitted", "prompt_id": "p1", "status": "submitted", "cohort_id": None, "is_timed": False, "started_at": None, "submitted_at": BEFORE_ARCHIVE},
        {"id": "wa-timed-ok", "prompt_id": "p1", "status": "in_progress", "cohort_id": "c-arch", "is_timed": True, "started_at": BEFORE_ARCHIVE, "submitted_at": None},
    ]
    tables["writing_prompts"] = [{"id": "p1", "title": "Essay Timed", "task_type": "task2"}]

    db = _DB(tables)
    found = st._writing_draft(db, USER_ID)
    assert found is not None
    assert "assignment_id=wa-timed-ok" in found[1]["href"]
    # Batched: assignments & cohorts fetched once each, not per draft.
    assert db.reads.count("writing_assignments") == 1
    assert db.reads.count("cohorts") == 1

    # Personal writing give (cohort_id=None) stays visible even after an archived draft.
    tables["writing_assignments"][2] = {
        "id": "wa-timed-ok", "prompt_id": "p1", "status": "assigned", "cohort_id": None,
        "is_timed": False, "started_at": None, "submitted_at": None,
    }
    assert "assignment_id=wa-timed-ok" in st._writing_draft(_DB(tables), USER_ID)[1]["href"]

    # Timed draft started AFTER archived_at is skipped.
    tables["writing_assignments"][2] = {
        "id": "wa-timed-ok", "prompt_id": "p1", "status": "in_progress", "cohort_id": "c-arch",
        "is_timed": True, "started_at": AFTER_ARCHIVE, "submitted_at": None,
    }
    assert st._writing_draft(_DB(tables), USER_ID) is None

    # Chosen limit: 9 newest drafts all in archived class -> 10th open draft is not scanned.
    tables["writing_drafts"] = [
        {"student_id": STUDENT_ID, "assignment_id": f"wa-a-{i}", "word_count": 20, "updated_at": (NOW - timedelta(minutes=i)).isoformat()}
        for i in range(9)
    ] + [
        {"student_id": STUDENT_ID, "assignment_id": "wa-10-open", "word_count": 20, "updated_at": (NOW - timedelta(minutes=20)).isoformat()},
    ]
    tables["writing_assignments"] = [
        {"id": f"wa-a-{i}", "prompt_id": "p1", "status": "assigned", "cohort_id": "c-arch", "is_timed": False, "started_at": None, "submitted_at": None}
        for i in range(9)
    ] + [
        {"id": "wa-10-open", "prompt_id": "p1", "status": "assigned", "cohort_id": "c-open", "is_timed": False, "started_at": None, "submitted_at": None},
    ]
    assert st._writing_draft(_DB(tables), USER_ID) is None

    # Cohort read failure propagates so caller marks resume degraded.
    with pytest.raises(RuntimeError, match="boom:cohorts"):
        st._writing_draft(_DB(tables, fail={"cohorts"}), USER_ID)
