"""1282 · ORDER-MAIL-SEND-RULES-1 (D-1679) — behavioral tests.

Zero Postgres, zero real emails (``@example.invalid`` only), zero env changes.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

import pytest

from services import learner_email as le

NOW = datetime(2026, 1, 10, 5, 0, tzinfo=timezone.utc)


class _OutboxQuery:
    def __init__(self, rows: list[dict[str, Any]], log: list[tuple[str, Any]]):
        self._rows = list(rows)
        self._log = log
        self._filters: list[tuple[str, str, Any]] = []
        self._order_col: str | None = None
        self._limit: int | None = None

    def select(self, _cols: str) -> "_OutboxQuery":
        return self

    def eq(self, col: str, val: Any) -> "_OutboxQuery":
        self._filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val: Any) -> "_OutboxQuery":
        self._filters.append(("neq", col, val))
        return self

    def lte(self, col: str, val: Any) -> "_OutboxQuery":
        self._filters.append(("lte", col, val))
        return self

    def order(self, col: str) -> "_OutboxQuery":
        self._order_col = col
        return self

    def limit(self, n: int) -> "_OutboxQuery":
        self._limit = n
        return self

    def execute(self) -> Any:
        self._log.append(("execute", list(self._filters)))
        out = []
        for row in self._rows:
            ok = True
            for op, col, val in self._filters:
                rv = row.get(col)
                if op == "eq" and rv != val:
                    ok = False
                    break
                if op == "neq" and rv == val:
                    ok = False
                    break
                if op == "lte" and (rv is None or rv > val):
                    ok = False
                    break
            if ok:
                out.append(dict(row))
        if self._order_col:
            out.sort(key=lambda r: r.get(self._order_col) or "")
        if self._limit is not None:
            out = out[: self._limit]
        return type("_Res", (), {"data": out})()


class _FakeDb:
    def __init__(self, rows: list[dict[str, Any]], fail_on_call: int | None = None):
        self.rows = rows
        self.log: list[tuple[str, Any]] = []
        self._fail_on_call = fail_on_call
        self._calls = 0

    def table(self, name: str) -> _OutboxQuery:
        assert name == "learner_email_outbox"
        self._calls += 1
        if self._fail_on_call == self._calls:
            raise RuntimeError("outbox read failed")
        return _OutboxQuery(self.rows, self.log)


def _outbox_row(rid: str, template: str, minutes_ago: int, status: str = "pending") -> dict[str, Any]:
    return {
        "id": rid,
        "template": template,
        "status": status,
        "next_attempt_at": (NOW - timedelta(minutes=minutes_ago)).isoformat(),
        "attempts": 0,
    }


def test_fetch_due_prioritizes_order_mail_ahead_of_200_older_open_alerts(monkeypatch):
    rows = [_outbox_row(f"oa-{i:03d}", "course_open_alert", 500 - i) for i in range(200)]
    rows += [_outbox_row(f"ord-{i}", "order_created", 10 - i) for i in range(3)]
    monkeypatch.setattr(le, "supabase_admin", _FakeDb(rows))

    due = le.fetch_due(50, NOW)
    assert len(due) == 50
    assert [r["id"] for r in due[:3]] == ["ord-0", "ord-1", "ord-2"]
    assert [r["id"] for r in due[3:]] == [f"oa-{i:03d}" for i in range(47)]


def test_fetch_due_only_open_alerts_behaves_as_before(monkeypatch):
    rows = [_outbox_row(f"oa-{i:03d}", "course_open_alert", 100 - i) for i in range(60)]
    monkeypatch.setattr(le, "supabase_admin", _FakeDb(rows))

    due = le.fetch_due(50, NOW)
    assert len(due) == 50
    assert [r["id"] for r in due] == [f"oa-{i:03d}" for i in range(50)]


def test_fetch_due_more_than_50_order_mails_skips_alerts(monkeypatch):
    rows = [_outbox_row(f"ord-{i:03d}", "order_created", 100 - i) for i in range(60)]
    rows += [_outbox_row(f"oa-{i:03d}", "course_open_alert", 500 - i) for i in range(10)]
    db = _FakeDb(rows)
    monkeypatch.setattr(le, "supabase_admin", db)

    due = le.fetch_due(50, NOW)
    assert len(due) == 50
    assert [r["id"] for r in due] == [f"ord-{i:03d}" for i in range(50)]
    assert len(db.log) == 1  # second query not needed once limit is full


@pytest.mark.parametrize("fail_on_call", [1, 2])
def test_fetch_due_read_failure_raises_instead_of_partial_batch(monkeypatch, fail_on_call):
    rows = [
        _outbox_row("ord-1", "order_created", 10),
        _outbox_row("oa-1", "course_open_alert", 20),
    ]
    monkeypatch.setattr(le, "supabase_admin", _FakeDb(rows, fail_on_call=fail_on_call))

    with pytest.raises(RuntimeError, match="outbox read failed"):
        le.fetch_due(50, NOW)
