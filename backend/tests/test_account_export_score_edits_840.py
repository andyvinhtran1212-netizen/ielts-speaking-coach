"""Security regression test for Mục 840 M2:
Learner data export (services/account_export.py::collect_rows) must NOT select
or include staff-internal ``reason`` or ``actor_id`` from ``mock_exam_score_edits``.
"""

from __future__ import annotations

import asyncio
import sys
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent.parent))

from services import account_data_inventory as inventory
from services import account_export


class _FakeResult:
    def __init__(self, rows: list[dict], scalar_val=None):
        self._rows = rows
        self._scalar = scalar_val

    def mappings(self):
        return SimpleNamespace(all=lambda: self._rows)

    def scalar(self):
        return self._scalar

    def first(self):
        return self._rows[0] if self._rows else None


class _FakeAsyncConn:
    def __init__(self, executed_sql: list[str]):
        self._executed_sql = executed_sql

    async def execute(self, stmt, params=None):
        sql = str(stmt)
        self._executed_sql.append(sql)
        if "SET TRANSACTION" in sql:
            return _FakeResult([])
        if "information_schema.tables" in sql:
            return _FakeResult([{"table_name": "mock_exam_sittings"}, {"table_name": "mock_exam_score_edits"}])
        if "pg_constraint" in sql:
            return _FakeResult([], scalar_val="sitting_id")
        if 'FROM public."mock_exam_sittings"' in sql:
            return _FakeResult([{"id": "sit-1", "user_id": "u-1"}])
        if 'FROM public."mock_exam_score_edits"' in sql:
            row = {
                "id": "ed-1",
                "sitting_id": "sit-1",
                "skill": "writing",
                "old_band": 6.0,
                "new_band": 6.5,
                "created_at": "2026-12-24T00:00:00+00:00",
                "reason": "SECRET_STAFF_REASON",
                "actor_id": "staff-admin-99",
            }
            if "SELECT *" in sql:
                return _FakeResult([row])
            cols = [c.strip() for c in sql.split("SELECT ", 1)[1].split(" FROM ", 1)[0].split(",")]
            return _FakeResult([{k: row[k] for k in cols if k in row}])
        return _FakeResult([])


class _FakeAsyncEngine:
    def __init__(self, executed_sql: list[str]):
        self._executed_sql = executed_sql

    def connect(self):
        conn = _FakeAsyncConn(self._executed_sql)

        class _Ctx:
            async def __aenter__(self):
                return conn

            async def __aexit__(self, *args):
                return False

        return _Ctx()


def test_account_export_omits_reason_and_actor_id_from_mock_exam_score_edits(monkeypatch):
    executed_sql: list[str] = []
    engine = _FakeAsyncEngine(executed_sql)

    async def _fake_existing(_conn, _names):
        return {"mock_exam_sittings", "mock_exam_score_edits"}

    async def _fake_students(_conn, _uid):
        return []

    monkeypatch.setattr(account_export, "_existing_tables", _fake_existing)
    monkeypatch.setattr(account_export, "_student_ids", _fake_students)
    monkeypatch.setattr(
        account_export,
        "export_entries",
        lambda: [SimpleNamespace(table="mock_exam_sittings", column="user_id")],
    )

    data, _skipped = asyncio.run(account_export.collect_rows(engine, "u-1"))
    edit_sql = [s for s in executed_sql if 'FROM public."mock_exam_score_edits"' in s]
    assert len(edit_sql) == 1
    assert "SELECT *" not in edit_sql[0]
    assert "reason" not in edit_sql[0]
    assert "actor_id" not in edit_sql[0]

    exported = data["mock_exam_score_edits.sitting_id"]
    assert len(exported) == 1
    assert set(exported[0]) == {"id", "sitting_id", "skill", "old_band", "new_band", "created_at"}
    assert "reason" not in exported[0]
    assert "actor_id" not in exported[0]
