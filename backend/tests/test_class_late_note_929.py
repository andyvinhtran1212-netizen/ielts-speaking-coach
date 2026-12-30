"""Mục 929 · D-1202: GET /api/class/late-note (chỉ đọc, gọi route thật qua TestClient)."""
from __future__ import annotations

from unittest.mock import AsyncMock, patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import class_student as cs_router


DUE = "2026-12-20T17:00:00+00:00"
ON_TIME = "2026-12-20T16:50:00+00:00"
EXACT_DUE = "2026-12-20T17:00:00+00:00"
LATE_2M = "2026-12-20T17:02:00+00:00"
DUE_EXTENDED = "2026-12-20T18:00:00+00:00"


class _FakeQuery:
    def __init__(self, table: str, db: "_FakeDB"):
        self.table = table
        self.db = db
        self._filters: list[tuple[str, object]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None

    def select(self, *_a, **_kw):
        return self

    def eq(self, col: str, val: object):
        self._filters.append((col, val))
        return self

    def order(self, *_a, **_kw):
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        self.db.reads.append(self.table)
        if self.table in self.db.errors:
            raise self.db.errors[self.table]
        rows = [
            dict(r)
            for r in self.db.tables.get(self.table, [])
            if all(r.get(c) == v for c, v in self._filters)
        ]
        if self._range is not None:
            start, end = self._range
            rows = rows[start:end + 1]
        if self._limit is not None:
            rows = rows[:self._limit]
        return type("Resp", (), {"data": rows})()


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], errors: dict[str, Exception] | None = None):
        self.tables = tables
        self.errors = errors or {}
        self.reads: list[str] = []

    def table(self, name: str):
        return _FakeQuery(name, self)


def _call(db: _FakeDB, kind: str, attempt_id: str, user_id: str = "u-1"):
    app = FastAPI()
    app.include_router(cs_router.router)
    client = TestClient(app)
    with (
        patch.object(cs_router, "get_supabase_user", AsyncMock(return_value={"id": user_id})),
        patch.object(cs_router, "supabase_admin", db),
    ):
        return client.get(f"/api/class/late-note?kind={kind}&attempt_id={attempt_id}", headers={"Authorization": "Bearer tok"})


def _base_tables(
    *,
    attempt_table: str = "reading_test_attempts",
    attempts: list[dict],
    item_submitted_at: str | None = None,
    due_at: str | None = DUE,
    assignment_status: str = "published",
    content_config: dict | None = None,
):
    return {
        attempt_table: attempts,
        "class_assignment_items": [
            {"id": "item-1", "assignment_id": "a-1", "student_id": "st-1", "submitted_at": item_submitted_at}
        ],
        "class_assignments": [
            {
                "id": "a-1",
                "due_at": due_at,
                "status": assignment_status,
                "content_config": content_config or {},
            }
        ],
    }


@pytest.mark.parametrize(
    "kind,table,done,ts_col",
    [
        ("reading", "reading_test_attempts", "submitted", "submitted_at"),
        ("listening", "listening_test_attempts", "submitted", "submitted_at"),
        ("speaking", "sessions", "completed", "completed_at"),
    ],
)
def test_on_time_exact_due_and_late_2m(kind, table, done, ts_col):
    db_on = _FakeDB(_base_tables(attempt_table=table, attempts=[
        {"id": "att-1", "user_id": "u-1", "status": done, ts_col: ON_TIME, "class_assignment_item_id": "item-1", "sitting_id": None}
    ]))
    r = _call(db_on, kind, "att-1")
    assert r.status_code == 200 and r.json() == {"late": False, "due_at": DUE}
    assert r.headers.get("cache-control") == "private, no-store"

    db_eq = _FakeDB(_base_tables(attempt_table=table, attempts=[
        {"id": "att-1", "user_id": "u-1", "status": done, ts_col: EXACT_DUE, "class_assignment_item_id": "item-1", "sitting_id": None}
    ]))
    r_eq = _call(db_eq, kind, "att-1")
    assert r_eq.status_code == 200 and r_eq.json() == {"late": False, "due_at": DUE}

    db_late = _FakeDB(_base_tables(attempt_table=table, attempts=[
        {"id": "att-1", "user_id": "u-1", "status": done, ts_col: LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None}
    ]))
    r_late = _call(db_late, kind, "att-1")
    assert r_late.status_code == 200 and r_late.json() == {"late": True, "due_at": DUE}


def test_closed_before_deadline_is_not_late():
    db = _FakeDB(_base_tables(
        attempt_table="reading_test_attempts",
        attempts=[
            {"id": "att-1", "user_id": "u-1", "status": "submitted", "submitted_at": ON_TIME, "class_assignment_item_id": "item-1", "sitting_id": None}
        ],
        assignment_status="closed",
        due_at=DUE,
    ))
    r = _call(db, "reading", "att-1")
    assert r.status_code == 200 and r.json() == {"late": False, "due_at": DUE}


def test_no_due_self_practice_mock_writing_and_ledger_recorded():
    # No due_at
    db_nodue = _FakeDB(_base_tables(attempts=[
        {"id": "att-1", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None}
    ], due_at=None))
    assert _call(db_nodue, "reading", "att-1").json() == {"late": False, "due_at": None}

    # Self-practice
    db_self = _FakeDB({"reading_test_attempts": [
        {"id": "att-1", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": None, "sitting_id": None}
    ]})
    assert _call(db_self, "reading", "att-1").json() == {"late": False, "due_at": None}

    # Mock exam
    db_mock = _FakeDB(_base_tables(attempts=[
        {"id": "att-1", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": "sit-1"}
    ]))
    assert _call(db_mock, "reading", "att-1").json() == {"late": False, "due_at": None}

    # Ledger already has submitted_at
    db_recorded = _FakeDB(_base_tables(attempts=[
        {"id": "att-1", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None}
    ], item_submitted_at=ON_TIME))
    assert _call(db_recorded, "reading", "att-1").json() == {"late": False, "due_at": None}

    # Writing
    db_wri = _FakeDB({})
    assert _call(db_wri, "writing", "w-1").json() == {"late": False, "due_at": None}


@pytest.mark.parametrize(
    "kind,table,done,ts_col",
    [
        ("reading", "reading_test_attempts", "submitted", "submitted_at"),
        ("listening", "listening_test_attempts", "submitted", "submitted_at"),
        ("speaking", "sessions", "completed", "completed_at"),
    ],
)
def test_late_retry_after_on_time_attempt_even_when_ledger_empty(kind, table, done, ts_col):
    db = _FakeDB(_base_tables(attempt_table=table, attempts=[
        {"id": "att-on", "user_id": "u-1", "status": done, ts_col: ON_TIME, "class_assignment_item_id": "item-1", "sitting_id": None},
        {"id": "att-late", "user_id": "u-1", "status": done, ts_col: LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None},
    ], item_submitted_at=None))
    r = _call(db, kind, "att-late")
    assert r.status_code == 200 and r.json() == {"late": False, "due_at": DUE}


def test_extended_due_and_missing_timestamps():
    db_ext = _FakeDB(_base_tables(attempts=[
        {"id": "att-1", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None}
    ], due_at=DUE_EXTENDED))
    assert _call(db_ext, "reading", "att-1").json() == {"late": False, "due_at": DUE_EXTENDED}

    for kind, table, done, ts_col in [
        ("reading", "reading_test_attempts", "submitted", "submitted_at"),
        ("listening", "listening_test_attempts", "submitted", "submitted_at"),
        ("speaking", "sessions", "completed", "completed_at"),
    ]:
        db_null = _FakeDB(_base_tables(attempt_table=table, attempts=[
            {"id": "att-1", "user_id": "u-1", "status": done, ts_col: None, "class_assignment_item_id": "item-1", "sitting_id": None}
        ]))
        assert _call(db_null, kind, "att-1").json() == {"late": False, "due_at": None}


def test_listening_dictation_homework_cases():
    drill_cfg = {"skill_drill": {"dictation": {"sections": [1]}}}
    # Submitted late (no on-time attempt) -> late: True
    db_late = _FakeDB(_base_tables(
        attempt_table="listening_test_attempts",
        attempts=[
            {"id": "att-1", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None}
        ],
        content_config=drill_cfg,
    ))
    assert _call(db_late, "listening", "att-1").json() == {"late": True, "due_at": DUE}

    # On-time listening (dictation not done), then late retry -> late: False
    db_retry = _FakeDB(_base_tables(
        attempt_table="listening_test_attempts",
        attempts=[
            {"id": "att-on", "user_id": "u-1", "status": "submitted", "submitted_at": ON_TIME, "class_assignment_item_id": "item-1", "sitting_id": None},
            {"id": "att-late", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None},
        ],
        content_config=drill_cfg,
    ))
    assert _call(db_retry, "listening", "att-late").json() == {"late": False, "due_at": DUE}


def test_other_users_attempt_404_and_deadline_read_error_500():
    db_other = _FakeDB(_base_tables(attempts=[
        {"id": "att-1", "user_id": "u-other", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None}
    ]))
    assert _call(db_other, "reading", "att-1", user_id="u-1").status_code == 404

    db_err = _FakeDB(
        _base_tables(attempts=[
            {"id": "att-1", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None}
        ]),
        errors={"class_assignments": RuntimeError("db timeout")},
    )
    assert _call(db_err, "reading", "att-1").status_code == 500


def test_two_late_attempts_in_progress_and_invalid_uuid_404():
    # Two late attempts on the same item -> late: True
    db_two_late = _FakeDB(_base_tables(attempts=[
        {"id": "att-l1", "user_id": "u-1", "status": "submitted", "submitted_at": "2026-12-20T17:01:00+00:00", "class_assignment_item_id": "item-1", "sitting_id": None},
        {"id": "att-l2", "user_id": "u-1", "status": "submitted", "submitted_at": LATE_2M, "class_assignment_item_id": "item-1", "sitting_id": None},
    ]))
    assert _call(db_two_late, "reading", "att-l2").json() == {"late": True, "due_at": DUE}

    # Not yet submitted (in_progress, submitted_at=None) -> late: False
    db_prog = _FakeDB(_base_tables(attempts=[
        {"id": "att-p", "user_id": "u-1", "status": "in_progress", "submitted_at": None, "class_assignment_item_id": "item-1", "sitting_id": None},
    ]))
    assert _call(db_prog, "reading", "att-p").json() == {"late": False, "due_at": None}

    # Malformed UUID from Postgres (22P02) -> 404 instead of 500
    class _BadUuidError(Exception):
        code = "22P02"

    db_bad = _FakeDB(
        {"reading_test_attempts": []},
        errors={"reading_test_attempts": _BadUuidError("invalid input syntax for type uuid: \"not-a-uuid\"")},
    )
    assert _call(db_bad, "reading", "not-a-uuid").status_code == 404
