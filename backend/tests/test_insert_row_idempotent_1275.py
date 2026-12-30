"""Direct behavioral tests for access_code_gen.insert_row_idempotent (Mục 1275).

TESTPOLICY-0057 compliant.
"""
from __future__ import annotations

from types import SimpleNamespace
from uuid import UUID

import httpx
import pytest

from services import access_code_gen as acg


class _Table:
    def __init__(self, state: dict):
        self.state = state
        self._op = None
        self._payload = None
        self._eq_id = None

    def insert(self, payload: dict):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    def select(self, _cols: str):
        self._op = "select"
        return self

    def eq(self, _col: str, val: str):
        self._eq_id = val
        return self

    def limit(self, _n: int):
        return self

    def execute(self):
        if self._op == "insert":
            self.state["inserts"].append(dict(self._payload))
            if self.state["on_insert"]:
                return self.state["on_insert"](self._payload, self.state)
            self.state["rows"][self._payload["id"]] = dict(self._payload)
            return SimpleNamespace(data=[dict(self._payload)])
        if self._op == "select":
            self.state["reads"].append(self._eq_id)
            if self.state["on_read"]:
                return self.state["on_read"](self._eq_id, self.state)
            row = self.state["rows"].get(self._eq_id)
            return SimpleNamespace(data=[dict(row)] if row else [])
        raise AssertionError(self._op)


def _state(*, on_insert=None, on_read=None) -> dict:
    return {"inserts": [], "reads": [], "rows": {}, "on_insert": on_insert, "on_read": on_read}


def test_happy_path_overwrites_caller_id_and_inserts_once():
    st = _state()
    out = acg.insert_row_idempotent(lambda: _Table(st), {"id": "caller-id", "name": "Cohort A"})
    assert len(st["inserts"]) == 1
    assert st["reads"] == []
    assert out["id"] != "caller-id"
    UUID(out["id"])
    assert out["name"] == "Cohort A"


def test_unique_violation_with_own_id_returns_existing_row():
    def dup_after_write(payload, st):
        st["rows"][payload["id"]] = dict(payload)
        raise RuntimeError("duplicate key value violates unique constraint (23505)")

    st = _state(on_insert=dup_after_write)
    out = acg.insert_row_idempotent(lambda: _Table(st), {"name": "A"})
    assert out["name"] == "A"
    assert len(st["inserts"]) == 1
    assert st["reads"] == [out["id"]]


def test_unique_violation_on_other_column_reraises():
    def dup_other(_payload, _st):
        raise RuntimeError("duplicate key value violates unique constraint (23505)")

    st = _state(on_insert=dup_other)
    with pytest.raises(RuntimeError, match="23505"):
        acg.insert_row_idempotent(lambda: _Table(st), {"name": "A"})
    assert len(st["inserts"]) == 1


def test_uncertain_error_found_on_readback_does_not_resend():
    def lost_reply(payload, st):
        st["rows"][payload["id"]] = dict(payload)
        raise httpx.ReadTimeout("read timeout")

    st = _state(on_insert=lost_reply)
    out = acg.insert_row_idempotent(lambda: _Table(st), {"name": "A"})
    assert out["name"] == "A"
    assert len(st["inserts"]) == 1
    assert st["reads"] == [out["id"]]


def test_uncertain_error_missing_on_readback_resends_once_with_same_id():
    def drop_first(payload, st):
        if len(st["inserts"]) == 1:
            raise httpx.ReadTimeout("read timeout")
        st["rows"][payload["id"]] = dict(payload)
        return SimpleNamespace(data=[dict(payload)])

    st = _state(on_insert=drop_first)
    out = acg.insert_row_idempotent(lambda: _Table(st), {"name": "A"})
    assert len(st["inserts"]) == 2
    assert st["inserts"][0]["id"] == st["inserts"][1]["id"] == out["id"]


def test_non_uncertain_error_propagates_without_read_or_retry():
    def bad_sql(_payload, _st):
        raise ValueError("permission denied")

    st = _state(on_insert=bad_sql)
    with pytest.raises(ValueError, match="permission denied"):
        acg.insert_row_idempotent(lambda: _Table(st), {"name": "A"})
    assert len(st["inserts"]) == 1
    assert st["reads"] == []
