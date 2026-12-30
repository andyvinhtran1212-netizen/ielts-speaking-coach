"""Tests for Mục 1219 (D-1585) — CODE-MINT-LOST-REPLY-1 (Commit 1: access codes)."""

from __future__ import annotations

import asyncio
import copy
import time
from typing import Any

import httpx
import pytest
from postgrest.exceptions import APIError

from routers.admin import access_code_admin
from services import access_code_gen as acg


def _api_err(code: Any, message: str = "err", details: str = "") -> APIError:
    return APIError({"code": code, "message": message, "details": details, "hint": None})


class _Res:
    def __init__(self, data: list[dict[str, Any]]):
        self.data = data


class _TableQuery:
    def __init__(self, db: "_FakeCodeDB", name: str):
        self._db = db
        self._name = name
        self._op = "select"
        self._payload: Any = None
        self._filters: list[tuple[str, str, Any]] = []

    def select(self, *_a: Any, **_kw: Any):
        self._op = "select"
        return self

    def insert(self, payload: Any):
        self._op = "insert"
        self._payload = payload
        return self

    def update(self, payload: Any):
        self._op = "update"
        self._payload = payload
        return self

    def upsert(self, payload: Any, **_kw: Any):
        self._op = "upsert"
        self._payload = payload
        return self

    def eq(self, col: str, val: Any):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals: list[Any]):
        self._filters.append(("in", col, list(vals)))
        return self

    def limit(self, *_a: Any, **_kw: Any):
        return self

    def _match(self, row: dict[str, Any]) -> bool:
        for kind, col, val in self._filters:
            if kind == "eq" and str(row.get(col)) != str(val):
                return False
            if kind == "in" and str(row.get(col)) not in {str(v) for v in val}:
                return False
        return True

    def execute(self) -> _Res:
        rows = self._db.tables.setdefault(self._name, [])
        if self._op == "select":
            if any(k == "in" and c == "id" for k, c, _ in self._filters):
                self._db.id_readbacks.append(
                    [list(v) for k, c, v in self._filters if k == "in" and c == "id"]
                )
                if self._db.readback_script:
                    action = self._db.readback_script.pop(0)
                    if callable(action):
                        return action(self)
                    if isinstance(action, BaseException):
                        raise action
            matched = [copy.deepcopy(r) for r in rows if self._match(r)]
            return _Res(matched)

        if self._op == "insert":
            batch = self._payload if isinstance(self._payload, list) else [self._payload]
            self._db.insert_calls.append((self._name, copy.deepcopy(batch)))
            if self._db.insert_script:
                action = self._db.insert_script.pop(0)
                if callable(action):
                    return action(self, batch)
                if isinstance(action, BaseException):
                    raise action
            stored = [copy.deepcopy(r) for r in batch]
            rows.extend(stored)
            return _Res(copy.deepcopy(stored))

        if self._op == "upsert":
            self._db.upsert_calls.append((self._name, copy.deepcopy(self._payload)))
            if self._db.upsert_script:
                action = self._db.upsert_script.pop(0)
                if callable(action):
                    return action(self, self._payload)
                if isinstance(action, BaseException):
                    raise action
            key = (str(self._payload.get("user_id")), str(self._payload.get("code_id")))
            for i, r in enumerate(rows):
                if (str(r.get("user_id")), str(r.get("code_id"))) == key:
                    rows[i] = copy.deepcopy(self._payload)
                    return _Res([copy.deepcopy(rows[i])])
            rows.append(copy.deepcopy(self._payload))
            return _Res([copy.deepcopy(self._payload)])

        if self._op == "update":
            self._db.update_calls.append((self._name, copy.deepcopy(self._payload)))
            updated = []
            for r in rows:
                if self._match(r):
                    r.update(copy.deepcopy(self._payload))
                    updated.append(copy.deepcopy(r))
            return _Res(updated)

        raise AssertionError(f"unsupported op: {self._op}")


class _FakeCodeDB:
    def __init__(self) -> None:
        self.tables: dict[str, list[dict[str, Any]]] = {"access_codes": [], "user_code_assignments": []}
        self.insert_script: list[Any] = []
        self.readback_script: list[Any] = []
        self.upsert_script: list[Any] = []
        self.insert_calls: list[tuple[str, list[dict[str, Any]]]] = []
        self.upsert_calls: list[tuple[str, dict[str, Any]]] = []
        self.update_calls: list[tuple[str, dict[str, Any]]] = []
        self.id_readbacks: list[Any] = []

    def table(self, name: str) -> _TableQuery:
        return _TableQuery(self, name)


# ── Error classification (Point 2) ───────────────────────────────────────────

@pytest.mark.parametrize("exc", [
    httpx.ReadTimeout("lost reply"),
    httpx.ConnectTimeout("timeout"),
    httpx.ConnectError("reset"),
    httpx.RemoteProtocolError("drop"),
    _api_err(502, "Bad Gateway"),
    _api_err("503", "Service Unavailable"),
    _api_err("08006", "connection_failure"),
    _api_err("08003", "connection_does_not_exist"),
    _api_err("57P01", "admin_shutdown"),
    _api_err("57P02", "crash_shutdown"),
    _api_err("57P03", "cannot_connect_now"),
])
def test_uncertain_write_error_true(exc: Exception):
    assert acg.is_uncertain_write_error(exc) is True


@pytest.mark.parametrize("exc", [
    _api_err("57014", "canceling statement due to statement timeout"),
    _api_err("23502", "not null violation"),
    _api_err("23503", "foreign key violation"),
    _api_err("23505", "duplicate key value violates unique constraint"),
    _api_err("40P01", "deadlock detected"),
    _api_err("55P03", "lock not available"),
    _api_err("P0001", "already_has_course 502 503"),  # text must NEVER match!
    RuntimeError("502 bad gateway 503"),  # text must NEVER match!
])
def test_uncertain_write_error_false_no_substring_match(exc: Exception):
    assert acg.is_uncertain_write_error(exc) is False


# ── Lost-reply recovery (Points 1, 3, 4, 7) ──────────────────────────────────

def test_saved_then_lost_reply_recovers_without_duplicate_and_uses_db_codes():
    db = _FakeCodeDB()

    def _save_and_drop(q: _TableQuery, batch: list[dict[str, Any]]):
        db.tables["access_codes"].extend(copy.deepcopy(batch))
        raise httpx.ReadTimeout("reply lost after commit")

    db.insert_script = [_save_and_drop]
    res, codes = acg.insert_with_unique_codes(lambda: db.table("access_codes"), [{"is_used": False}, {"is_used": False}])
    assert len(db.insert_calls) == 1  # NO resend needed
    assert len(db.tables["access_codes"]) == 2
    assert len(res.data) == 2
    assert codes == [r["code"] for r in db.tables["access_codes"]]


def test_unsaved_then_lost_reply_resends_once_with_same_ids():
    db = _FakeCodeDB()
    db.insert_script = [httpx.ConnectError("dropped before commit")]
    res, codes = acg.insert_one_with_unique_code(lambda: db.table("access_codes"), {"is_used": False})
    assert len(db.insert_calls) == 2
    first_id = db.insert_calls[0][1][0]["id"]
    second_id = db.insert_calls[1][1][0]["id"]
    assert first_id == second_id  # Mutation #1 fails if a new id is minted!
    assert len(db.tables["access_codes"]) == 1
    assert res.data[0]["id"] == first_id
    assert codes == db.tables["access_codes"][0]["code"]


def test_late_commit_after_readback_hits_23505_reads_back_before_code_collision():
    db = _FakeCodeDB()

    def _commit_late_on_retry(q: _TableQuery, batch: list[dict[str, Any]]):
        # First call had already saved the row (after readback returned empty).
        db.tables["access_codes"].extend(copy.deepcopy(batch))
        raise _api_err("23505", "duplicate key", f'Key (id)=({batch[0]["id"]}) already exists.')

    db.insert_script = [httpx.ReadTimeout("lost"), _commit_late_on_retry]
    # Readback after first timeout returns empty (commit hadn't become visible yet).
    db.readback_script = [lambda _q: _Res([])]

    res, codes = acg.insert_one_with_unique_code(lambda: db.table("access_codes"), {"is_used": False})
    assert len(db.insert_calls) == 2
    assert len(db.tables["access_codes"]) == 1
    assert res.data[0]["id"] == db.insert_calls[0][1][0]["id"]
    assert codes == db.tables["access_codes"][0]["code"]


def test_code_collision_then_late_first_commit_returns_db_code():
    db = _FakeCodeDB()

    def _first_saves_late(q: _TableQuery, batch: list[dict[str, Any]]):
        # Save the FIRST code into DB so later readback sees the OLD code.
        db._first_saved = copy.deepcopy(batch)  # type: ignore[attr-defined]
        raise _api_err("23505", "duplicate key", f'Key (code)=({batch[0]["code"]}) already exists.')

    def _second_hits_id_dup(q: _TableQuery, batch: list[dict[str, Any]]):
        # Commit first attempt's row right before second attempt collides on id!
        db.tables["access_codes"].extend(db._first_saved)  # type: ignore[attr-defined]
        raise _api_err("23505", "duplicate key", f'Key (id)=({batch[0]["id"]}) already exists.')

    db.insert_script = [_first_saves_late, _second_hits_id_dup]
    res, codes = acg.insert_one_with_unique_code(lambda: db.table("access_codes"), {"is_used": False})
    old_code = db.insert_calls[0][1][0]["code"]
    new_code = db.insert_calls[1][1][0]["code"]
    assert old_code != new_code
    assert db.insert_calls[0][1][0]["id"] == db.insert_calls[1][1][0]["id"]
    assert codes == old_code  # Mutation #4 fails if returned from local variable!
    assert res.data[0]["code"] == old_code


def test_partial_readback_raises_without_resend():
    db = _FakeCodeDB()

    def _save_only_first(q: _TableQuery, batch: list[dict[str, Any]]):
        db.tables["access_codes"].append(copy.deepcopy(batch[0]))
        raise httpx.ReadTimeout("lost")

    db.insert_script = [_save_only_first]
    with pytest.raises(httpx.ReadTimeout):
        acg.insert_with_unique_codes(lambda: db.table("access_codes"), [{"is_used": False}, {"is_used": False}])
    assert len(db.insert_calls) == 1


def test_readback_failure_triggers_single_resend_with_same_ids():
    db = _FakeCodeDB()
    db.insert_script = [httpx.ReadTimeout("lost")]
    db.readback_script = [httpx.ConnectError("readback failed")]
    res, codes = acg.insert_one_with_unique_code(lambda: db.table("access_codes"), {"is_used": False})
    assert len(db.insert_calls) == 2
    assert db.insert_calls[0][1][0]["id"] == db.insert_calls[1][1][0]["id"]
    assert len(db.tables["access_codes"]) == 1
    assert codes == res.data[0]["code"]


def test_past_30s_window_only_reads_back_never_resends(monkeypatch):
    db = _FakeCodeDB()
    ticks = iter([100.0, 131.0])
    monkeypatch.setattr(acg.time, "monotonic", lambda: next(ticks))
    db.insert_script = [httpx.ReadTimeout("slow lost")]
    with pytest.raises(httpx.ReadTimeout):
        acg.insert_one_with_unique_code(lambda: db.table("access_codes"), {"is_used": False})
    assert len(db.insert_calls) == 1
    assert len(db.id_readbacks) == 1


def test_definite_sql_errors_do_not_readback_or_retry():
    for code in ("23502", "23503", "57014"):
        db = _FakeCodeDB()
        db.insert_script = [_api_err(code, f"definite {code}")]
        with pytest.raises(APIError):
            acg.insert_one_with_unique_code(lambda: db.table("access_codes"), {"is_used": False})
        assert len(db.insert_calls) == 1
        assert db.id_readbacks == []


def test_bulk_over_50_chunks_readback_and_preserves_order():
    db = _FakeCodeDB()

    def _save_shuffled_and_drop(q: _TableQuery, batch: list[dict[str, Any]]):
        db.tables["access_codes"].extend(reversed(copy.deepcopy(batch)))
        raise httpx.ReadTimeout("lost")

    db.insert_script = [_save_shuffled_and_drop]
    rows = [{"is_used": False, "idx": i} for i in range(65)]
    res, codes = acg.insert_with_unique_codes(lambda: db.table("access_codes"), rows)
    assert len(db.insert_calls) == 1
    assert len(db.id_readbacks) == 2  # chunks of 50 + 15
    assert [len(c[0]) for c in db.id_readbacks] == [50, 15]
    expected_ids = [r["id"] for r in db.insert_calls[0][1]]
    assert [r["id"] for r in res.data] == expected_ids
    by_id = {r["id"]: r["code"] for r in db.tables["access_codes"]}
    assert codes == [by_id[rid] for rid in expected_ids]


def test_readback_uses_passed_table_factory_scope():
    db = _FakeCodeDB()
    calls = 0

    def _scoped_table():
        nonlocal calls
        calls += 1
        return db.table("access_codes")

    def _save_and_drop(q: _TableQuery, batch: list[dict[str, Any]]):
        db.tables["access_codes"].extend(copy.deepcopy(batch))
        raise httpx.ReadTimeout("lost")

    db.insert_script = [_save_and_drop]
    acg.insert_one_with_unique_code(_scoped_table, {"is_used": False})
    # precheck (1) + insert (1) + readback (1) == 3 calls through caller's table()
    assert calls == 3


def test_happy_path_returns_db_code_with_zero_extra_calls():
    db = _FakeCodeDB()

    def _db_rewrites_code(q: _TableQuery, batch: list[dict[str, Any]]):
        row = copy.deepcopy(batch[0])
        row["code"] = "DB01-CODE-9999"
        db.tables["access_codes"].append(row)
        return _Res([copy.deepcopy(row)])

    db.insert_script = [_db_rewrites_code]
    res, codes = acg.insert_one_with_unique_code(lambda: db.table("access_codes"), {"is_used": False})
    assert len(db.insert_calls) == 1
    assert db.id_readbacks == []
    assert codes == "DB01-CODE-9999"
    assert res.data[0]["code"] == "DB01-CODE-9999"


# ── _assign_user_to_code retry & compensation (Point 6) ──────────────────────

def test_issue_code_and_assign_retries_once_on_uncertain_then_revokes_if_both_fail(monkeypatch):
    db = _FakeCodeDB()

    def _upsert_save_then_drop(q: _TableQuery, payload: dict[str, Any]):
        db.tables["user_code_assignments"].append(copy.deepcopy(payload))
        raise httpx.ReadTimeout("assign reply lost 1")

    db.upsert_script = [_upsert_save_then_drop, httpx.ReadTimeout("assign reply lost 2")]
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)

    with pytest.raises(httpx.ReadTimeout, match="assign reply lost 2"):
        access_code_admin._issue_code_and_assign(
            user_id="u-1", admin_id="adm-1", reason="cohort add",
            code_type="direct", cohort_id="c-1",
        )

    assert len(db.upsert_calls) == 2
    assert db.tables["access_codes"][0]["is_revoked"] is True
    assert db.tables["access_codes"][0]["is_active"] is False
    assert db.tables["user_code_assignments"][0]["is_active"] is False


def test_issue_code_and_assign_does_not_retry_definite_sql_error(monkeypatch):
    db = _FakeCodeDB()
    db.upsert_script = [_api_err("57014", "statement timeout")]
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)

    with pytest.raises(APIError):
        access_code_admin._issue_code_and_assign(
            user_id="u-1", admin_id="adm-1", reason="cohort add",
            code_type="direct", cohort_id="c-1",
        )

    assert len(db.upsert_calls) == 1
    assert db.tables["access_codes"][0]["is_revoked"] is True


def test_issue_code_and_assign_recovers_when_second_uncertain_assign_succeeds(monkeypatch):
    db = _FakeCodeDB()
    db.upsert_script = [httpx.ConnectError("temporary drop")]
    monkeypatch.setattr(access_code_admin, "supabase_admin", db)

    new_code = access_code_admin._issue_code_and_assign(
        user_id="u-1", admin_id="adm-1", reason="cohort add",
        code_type="direct", cohort_id="c-1",
    )
    assert len(db.upsert_calls) == 2
    assert db.tables["access_codes"][0].get("is_revoked") is not True
    assert db.tables["user_code_assignments"][0]["is_active"] is True
    assert new_code["id"] == db.tables["access_codes"][0]["id"]
