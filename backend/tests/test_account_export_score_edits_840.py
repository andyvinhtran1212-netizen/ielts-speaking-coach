"""Security regression test for Mục 840 hướng D:
``mock_exam_score_edits`` and ``mock_exam_events`` must NOT be listed in
``account_data_inventory.CHILD_TABLES`` (both CASCADE on ``mock_exam_sittings``
delete in migrations 447/448) and must NOT be exported in ``account_export``.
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
        if 'FROM public."mock_exam_sittings"' in sql:
            return _FakeResult([{"id": "sit-1", "user_id": "u-1"}])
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


def test_score_edits_and_events_not_in_child_tables_or_exported(monkeypatch):
    assert "mock_exam_score_edits" not in inventory.CHILD_TABLES
    assert "mock_exam_events" not in inventory.CHILD_TABLES

    executed_sql: list[str] = []
    engine = _FakeAsyncEngine(executed_sql)

    async def _fake_existing(_conn, _names):
        return {"mock_exam_sittings", "mock_exam_score_edits", "mock_exam_events"}

    async def _fake_students(_conn, _uid):
        return []

    monkeypatch.setattr(account_export, "_existing_tables", _fake_existing)
    monkeypatch.setattr(account_export, "_student_ids", _fake_students)
    real_entries = account_export.export_entries()
    assert not any(e.table in {"mock_exam_score_edits", "mock_exam_events"} for e in real_entries)

    data, _skipped = asyncio.run(account_export.collect_rows(engine, "u-1"))
    assert "mock_exam_sittings.user_id" in data
    assert "mock_exam_score_edits.sitting_id" not in data
    assert "mock_exam_events.sitting_id" not in data
    assert not any("mock_exam_score_edits" in s for s in executed_sql)
    assert not any("mock_exam_events" in s for s in executed_sql)
