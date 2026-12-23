"""Behavioral tests for backend/scripts/notification_sweep.py (NOTIFY-0079 / Mục 750 PR 3)."""

from __future__ import annotations

import copy
import logging
import re
from collections import defaultdict
from datetime import datetime, timedelta, timezone

import pytest

from scripts import notification_sweep as sweep
from services import notifications
from services.account_erasure import EMAIL_TOMBSTONE

NOW = datetime(2026, 12, 24, 10, 0, 0, tzinfo=timezone.utc)
U1 = "00000000-0000-0000-0000-000000000001"
U2 = "00000000-0000-0000-0000-000000000002"
U_LEFT = "00000000-0000-0000-0000-000000000005"
U_INACTIVE = "00000000-0000-0000-0000-000000000003"
U_ERASED = "00000000-0000-0000-0000-000000000004"
S1 = "10000000-0000-0000-0000-000000000001"
S2 = "10000000-0000-0000-0000-000000000002"
S_LEFT = "10000000-0000-0000-0000-000000000006"
S_NULL = "10000000-0000-0000-0000-000000000003"
S_INACTIVE = "10000000-0000-0000-0000-000000000004"
S_ERASED = "10000000-0000-0000-0000-000000000005"
COHORT_A = "20000000-0000-0000-0000-000000000001"
COHORT_ARCH = "20000000-0000-0000-0000-000000000002"
ASG_OPEN = "30000000-0000-0000-0000-000000000001"
ASG_DUE_SOON = "30000000-0000-0000-0000-000000000002"
ASG_OVERDUE = "30000000-0000-0000-0000-000000000003"
ASG_SINGLE = "30000000-0000-0000-0000-000000000004"
ASG_FUTURE = "30000000-0000-0000-0000-000000000005"

# Strict real-schema column allowlist per table (rejects unknown columns with 42703).
TABLE_COLUMNS: dict[str, frozenset[str]] = {
    "users": frozenset({"id", "is_active", "email"}),
    "cohorts": frozenset({"id", "name", "archived_at"}),
    "students": frozenset({"id", "user_id", "archived_at"}),
    "student_cohort_memberships": frozenset({"id", "student_id", "cohort_id", "joined_at", "is_active"}),
    "class_assignments": frozenset({
        "id", "cohort_id", "skill", "title", "due_at", "publish_at",
        "created_at", "status", "content_config",
    }),
    "class_assignment_items": frozenset({"id", "assignment_id", "student_id", "submitted_at"}),
    "writing_assignments": frozenset({
        "id", "student_id", "cohort_id", "name", "deadline", "due_at", "created_at",
    }),
    "writing_essays": frozenset({
        "id", "student_id", "task_type", "delivered_at", "status", "deleted_at", "sitting_id",
    }),
    "course_result_releases": frozenset({"id", "user_id", "assignment_id", "test_title", "level", "created_at"}),
    "enrollment_order_events": frozenset({"id", "order_id", "to_status", "created_at"}),
    "enrollment_orders": frozenset({"id", "user_id", "order_code", "product_id"}),
    "credit_ledger": frozenset({"id", "user_id", "entitlement_id", "delta", "reason", "created_at"}),
    "course_products": frozenset({"id", "kind", "slug", "title"}),
    "entitlements": frozenset({"id", "user_id", "product_id", "course_id", "source", "status", "expires_at"}),
}


def _assert_known_cols(table: str, cols: str) -> None:
    allowed = TABLE_COLUMNS.get(table)
    if allowed is None:
        return
    for raw in cols.split(","):
        col = raw.strip()
        if not col or col == "*":
            continue
        if col not in allowed:
            raise RuntimeError(f"42703: column {table}.{col} does not exist")


class _Res:
    def __init__(self, data):
        self.data = data


def _eval_atom(row: dict, atom: str) -> bool:
    if atom.startswith("and(") and atom.endswith(")"):
        return all(_eval_atom(row, part.strip()) for part in atom[4:-1].split(","))
    m = re.match(r"^([a-z_]+)\.(gte|lte|is|eq)\.(.+)$", atom)
    if not m:
        raise AssertionError(f"unsupported or_ atom: {atom}")
    col, op, val = m.groups()
    if op == "is":
        return row.get(col) is None if val == "null" else row.get(col) is not None
    if op == "eq":
        return str(row.get(col)) == val
    rt = sweep._parse_ts(row.get(col))
    vt = sweep._parse_ts(val)
    if rt is None or vt is None:
        return False
    return rt >= vt if op == "gte" else rt <= vt


def _split_top_level(expr: str) -> list[str]:
    parts: list[str] = []
    depth = 0
    buf: list[str] = []
    for ch in expr:
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif ch == "," and depth == 0:
            parts.append("".join(buf).strip())
            buf = []
            continue
        buf.append(ch)
    if buf:
        parts.append("".join(buf).strip())
    return parts


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters = []
        self.orders: list[tuple[str, bool]] = []
        self.window: tuple[int, int] | None = None
        self.selected_cols: str | None = None

    def select(self, cols: str = "*", *_a, **_k):
        self.selected_cols = cols
        return self

    def eq(self, col, val):
        _assert_known_cols(self.table, col)
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def is_(self, col, val):
        _assert_known_cols(self.table, col)
        if val == "null":
            self.filters.append(lambda r: r.get(col) is None)
        return self

    def in_(self, col, vals):
        _assert_known_cols(self.table, col)
        allowed = {str(v) for v in vals}
        self.filters.append(lambda r: str(r.get(col)) in allowed)
        return self

    def gte(self, col, val):
        _assert_known_cols(self.table, col)
        target = sweep._parse_ts(val)
        self.filters.append(lambda r: (t := sweep._parse_ts(r.get(col))) is not None and t >= target)
        return self

    def lte(self, col, val):
        _assert_known_cols(self.table, col)
        target = sweep._parse_ts(val)
        self.filters.append(lambda r: (t := sweep._parse_ts(r.get(col))) is not None and t <= target)
        return self

    def or_(self, expr: str):
        branches = _split_top_level(expr)
        self.filters.append(lambda r: any(_eval_atom(r, b) for b in branches))
        return self

    def order(self, col: str, desc: bool = False):
        _assert_known_cols(self.table, col)
        self.orders.append((col, desc))
        return self

    def range(self, start: int, end: int):
        self.window = (start, end)
        return self

    def execute(self):
        if self.table in self.db.missing_tables:
            raise RuntimeError(f"PGRST205 Could not find the table 'public.{self.table}'")
        if self.table in self.db.error_tables:
            raise self.db.error_tables[self.table]
        if self.selected_cols is not None:
            _assert_known_cols(self.table, self.selected_cols)
        rows = [copy.deepcopy(r) for r in self.db.tables[self.table] if all(f(r) for f in self.filters)]
        for col, desc in reversed(self.orders):
            rows.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self.window is not None:
            start, end = self.window
            cap = min(end - start + 1, self.db.postgrest_cap)
            rows = rows[start:start + cap]
        elif len(rows) > self.db.postgrest_cap:
            rows = rows[:self.db.postgrest_cap]
        return _Res(rows)


class _Rpc:
    def __init__(self, db: _FakeDB, name: str, params: dict):
        self.db = db
        self.name = name
        self.params = params

    def execute(self):
        if self.name == "fn_notifications_purge":
            self.db.purges.append(self.params["p_days"])
            return _Res(self.db.purge_return)
        if self.name == "fn_notify_batch":
            items = self.params["p_items"]
            self.db.rpc_calls.append([copy.deepcopy(i) for i in items])
            if self.db.poison_dedupe_keys and any(
                i.get("dedupe_key") in self.db.poison_dedupe_keys for i in items
            ):
                raise RuntimeError("poison row rejected by db")
            created = 0
            grouped = 0
            duplicate = 0
            for item in items:
                dk = item["dedupe_key"]
                if dk in self.db.seen_dedupe:
                    duplicate += 1
                    continue
                self.db.seen_dedupe.add(dk)
                self.db.emitted.append(copy.deepcopy(item))
                created += 1
            return _Res({"created": created, "grouped": grouped, "duplicate": duplicate})
        raise RuntimeError(f"Unexpected RPC {self.name}")


class _FakeDB:
    def __init__(self, *, postgrest_cap: int = 1000):
        self.tables: dict[str, list[dict]] = defaultdict(list)
        self.missing_tables: set[str] = set()
        self.error_tables: dict[str, Exception] = {}
        self.seen_dedupe: set[str] = set()
        self.emitted: list[dict] = []
        self.rpc_calls: list[list[dict]] = []
        self.purges: list[int] = []
        self.purge_return = 7
        self.poison_dedupe_keys: set[str] = set()
        self.postgrest_cap = postgrest_cap

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def rpc(self, name: str, params: dict) -> _Rpc:
        return _Rpc(self, name, params)


def _seed_base(db: _FakeDB) -> None:
    db.tables["users"].extend([
        {"id": U1, "is_active": True, "email": "u1@example.test"},
        {"id": U2, "is_active": True, "email": "u2@example.test"},
        {"id": U_LEFT, "is_active": True, "email": "left@example.test"},
        {"id": U_INACTIVE, "is_active": False, "email": "inactive@example.test"},
        {"id": U_ERASED, "is_active": True, "email": EMAIL_TOMBSTONE.format(uid=U_ERASED)},
    ])
    db.tables["cohorts"].extend([
        {"id": COHORT_A, "name": "C1 Tue", "archived_at": None},
        {"id": COHORT_ARCH, "name": "Old Class", "archived_at": (NOW - timedelta(days=5)).isoformat()},
    ])
    db.tables["students"].extend([
        {"id": S1, "user_id": U1, "archived_at": None},
        {"id": S2, "user_id": U2, "archived_at": None},
        {"id": S_LEFT, "user_id": U_LEFT, "archived_at": None},
        {"id": S_NULL, "user_id": None, "archived_at": None},
        {"id": S_INACTIVE, "user_id": U_INACTIVE, "archived_at": None},
        {"id": S_ERASED, "user_id": U_ERASED, "archived_at": None},
    ])
    db.tables["student_cohort_memberships"].extend([
        {"id": "m-1", "student_id": S1, "cohort_id": COHORT_A, "joined_at": (NOW - timedelta(days=10)).isoformat(), "is_active": True},
        {"id": "m-2", "student_id": S2, "cohort_id": COHORT_A, "joined_at": (NOW - timedelta(days=10)).isoformat(), "is_active": True},
        {"id": "m-left", "student_id": S_LEFT, "cohort_id": COHORT_A, "joined_at": (NOW - timedelta(days=10)).isoformat(), "is_active": False},
        {"id": "m-inact", "student_id": S_INACTIVE, "cohort_id": COHORT_A, "joined_at": (NOW - timedelta(days=10)).isoformat(), "is_active": True},
        {"id": "m-erased", "student_id": S_ERASED, "cohort_id": COHORT_A, "joined_at": (NOW - timedelta(days=10)).isoformat(), "is_active": True},
    ])


def test_flag_off_skips_producers_and_only_runs_purge(monkeypatch):
    db = _FakeDB()
    _seed_base(db)
    monkeypatch.setattr(notifications, "is_notifications_enabled", lambda: False)

    results, code = sweep.run_sweep(db, now=NOW)
    assert code == 0
    assert results["purge"] == {"purged": 7, "retention_days": 90}
    for name, out in results.items():
        if name != "purge":
            assert out == {"skipped": "flag_disabled"}, name
    assert db.emitted == []
    assert db.purges == [90]


def test_all_steps_dedupe_move_due_at_offline_exclusion_and_no_credits_low_out(monkeypatch):
    db = _FakeDB()
    _seed_base(db)
    monkeypatch.setattr(notifications, "is_notifications_enabled", lambda: True)
    monkeypatch.setattr(sweep, "test_attempt_handins", lambda *_a, **_k: {})
    monkeypatch.setattr(sweep, "course_item_handins", lambda *_a, **_k: ({}, False))
    monkeypatch.setattr(sweep, "resolve_sealed_sitting_ids_fail_closed", lambda *_a, **_k: {"sit-sealed"})

    pub = (NOW - timedelta(hours=2)).isoformat()
    due_soon = (NOW + timedelta(hours=6)).isoformat()
    due_over = (NOW - timedelta(hours=3)).isoformat()
    future_pub = (NOW + timedelta(hours=10)).isoformat()
    db.tables["class_assignments"].extend([
        {"id": ASG_OPEN, "cohort_id": COHORT_A, "skill": "reading", "title": "Read 1", "status": "published", "publish_at": pub, "created_at": pub, "due_at": None, "content_config": {}},
        {"id": ASG_DUE_SOON, "cohort_id": COHORT_A, "skill": "listening", "title": "Listen 1", "status": "published", "publish_at": (NOW - timedelta(days=5)).isoformat(), "created_at": (NOW - timedelta(days=5)).isoformat(), "due_at": due_soon, "content_config": {}},
        {"id": ASG_OVERDUE, "cohort_id": COHORT_A, "skill": "speaking", "title": "Speak 1", "status": "published", "publish_at": (NOW - timedelta(days=5)).isoformat(), "created_at": (NOW - timedelta(days=5)).isoformat(), "due_at": due_over, "content_config": {}},
        {"id": ASG_SINGLE, "cohort_id": COHORT_A, "skill": "course", "title": "Final 1", "status": "published", "publish_at": (NOW - timedelta(days=5)).isoformat(), "created_at": (NOW - timedelta(days=5)).isoformat(), "due_at": due_over, "content_config": {"completion_mode": "single_attempt"}},
        # Item 6: scheduled future publish_at must NOT fire due_soon or overdue.
        {"id": ASG_FUTURE, "cohort_id": COHORT_A, "skill": "reading", "title": "Future Secret", "status": "published", "publish_at": future_pub, "created_at": (NOW - timedelta(days=1)).isoformat(), "due_at": (NOW + timedelta(hours=20)).isoformat(), "content_config": {}},
    ])
    db.tables["class_assignment_items"].extend([
        {"id": "i1", "assignment_id": ASG_OPEN, "student_id": S1, "submitted_at": None},
        {"id": "i-left", "assignment_id": ASG_OPEN, "student_id": S_LEFT, "submitted_at": None},
        {"id": "i-null", "assignment_id": ASG_OPEN, "student_id": S_NULL, "submitted_at": None},
        {"id": "i-inactive", "assignment_id": ASG_OPEN, "student_id": S_INACTIVE, "submitted_at": None},
        {"id": "i-erased", "assignment_id": ASG_OPEN, "student_id": S_ERASED, "submitted_at": None},
        {"id": "i-soon", "assignment_id": ASG_DUE_SOON, "student_id": S1, "submitted_at": None},
        {"id": "i-future", "assignment_id": ASG_FUTURE, "student_id": S1, "submitted_at": None},
        {"id": "i-over", "assignment_id": ASG_OVERDUE, "student_id": S1, "submitted_at": None},
        {"id": "i-single", "assignment_id": ASG_SINGLE, "student_id": S1, "submitted_at": None},
    ])
    # Item 2 & 8: writing_assignments uses name + deadline (and skips former cohort member S_LEFT).
    db.tables["writing_assignments"].extend([
        {"id": "wg-1", "student_id": S1, "cohort_id": COHORT_A, "name": "Essay Task 2", "deadline": due_soon, "due_at": None, "created_at": pub},
        {"id": "wg-left", "student_id": S_LEFT, "cohort_id": COHORT_A, "name": "Essay Left", "deadline": due_soon, "due_at": None, "created_at": pub},
    ])
    # Item 1, 7 & 11: writing_essays uses student_id -> students.user_id, drops sealed sitting_id, formats task_label.
    db.tables["writing_essays"].extend([
        {"id": "e1", "student_id": S1, "task_type": "task2", "status": "delivered", "deleted_at": None, "delivered_at": pub, "sitting_id": None},
        {"id": "e2", "student_id": S1, "task_type": "task1_academic", "status": "delivered", "deleted_at": None, "delivered_at": pub, "sitting_id": "sit-open"},
        {"id": "e-sealed", "student_id": S1, "task_type": "task2", "status": "delivered", "deleted_at": None, "delivered_at": pub, "sitting_id": "sit-sealed"},
    ])
    db.tables["credit_ledger"].extend([
        {"id": 10, "user_id": U1, "entitlement_id": "ent-1", "delta": 5, "reason": "grant_extra", "created_at": pub},
        {"id": 11, "user_id": U1, "entitlement_id": "ent-1", "delta": -5, "reason": "reserve", "created_at": pub},
    ])
    db.tables["course_products"].extend([
        {"id": "prod-on", "kind": "online", "slug": "c1-online", "title": "C1 Online"},
        {"id": "prod-off", "kind": "class", "slug": "c1-offline", "title": "C1 Offline"},
    ])
    db.tables["entitlements"].extend([
        {"id": "ent-on-expiring", "user_id": U1, "product_id": "prod-on", "course_id": "course-1", "source": "enrollment_order", "status": "active", "expires_at": (NOW + timedelta(days=3)).isoformat()},
        {"id": "ent-off-expiring", "user_id": U2, "product_id": "prod-off", "course_id": "course-2", "source": "enrollment_order", "status": "active", "expires_at": (NOW + timedelta(days=3)).isoformat()},
        # Item 9: U2 has finite online entitlement + unlimited (expires_at=None) entitlement for course-u -> NO expiring notice.
        {"id": "ent-u-finite", "user_id": U2, "product_id": "prod-on", "course_id": "course-u", "source": "enrollment_order", "status": "active", "expires_at": (NOW + timedelta(days=2)).isoformat()},
        {"id": "ent-u-unlimited", "user_id": U2, "product_id": "prod-on", "course_id": "course-u", "source": "admin_grant", "status": "active", "expires_at": None},
    ])
    db.tables["enrollment_order_events"].extend([
        {"id": 1, "order_id": "ord-1", "to_status": "needs_info", "created_at": pub},
        {"id": 2, "order_id": "ord-1", "to_status": "pay_reminder", "created_at": pub},
    ])
    db.tables["enrollment_orders"].append({"id": "ord-1", "user_id": U1, "order_code": "AV-001", "product_id": "prod-on"})
    db.missing_tables.update({"course_result_releases"})

    results1, code1 = sweep.run_sweep(db, now=NOW)
    assert code1 == 0
    assert results1["mock_exams"] == {"skipped": "missing_table"}
    assert results1["course_test_released"] == {"skipped": "missing_table"}

    kinds = [item["kind"] for item in db.emitted]
    assert "credits_low" not in kinds and "credits_out" not in kinds
    # Offline U2 & unlimited-entitlement course-u must NOT receive course_expiring.
    assert not any(i["user_id"] == U2 and i["kind"] == "course_expiring" for i in db.emitted)
    # Inactive, erased (@erased.invalid suffix), and former-cohort U_LEFT receive nothing.
    assert not any(i["user_id"] in (U_INACTIVE, U_ERASED, U_LEFT) for i in db.emitted)
    # Writing give emitted with name & deadline.
    wg = [i for i in db.emitted if i["target"]["type"] == "writing_give"]
    assert len(wg) == 1 and wg[0]["params"]["assignment_title"] == "Essay Task 2" and wg[0]["params"]["due_at"] == due_soon
    # Result ready: sealed essay dropped, task_label formatted as Task 1 / Task 2.
    rr = {i["target"]["id"]: i["params"]["task_label"] for i in db.emitted if i["kind"] == "result_ready"}
    assert rr == {"e1": "Task 2", "e2": "Task 1"}
    # Future scheduled assignment NOT emitted in due_soon.
    assert not any(i["dedupe_key"].startswith("item:i-future:") for i in db.emitted)
    # Closed single_attempt course overdue excluded.
    assert not any(i["dedupe_key"].startswith("item:i-single:overdue:") for i in db.emitted)
    # needs_info is warning; pay_reminder ignored.
    order_items = [i for i in db.emitted if i["kind"] == "enrollment_order"]
    assert len(order_items) == 1 and order_items[0]["severity"] == "warning"

    # Re-running yields zero new items (all duplicates).
    count_first = len(db.emitted)
    results2, code2 = sweep.run_sweep(db, now=NOW)
    assert code2 == 0
    assert len(db.emitted) == count_first
    assert results2["assignment_new"]["duplicate"] >= 1

    # Moving due_at generates a new due_soon dedupe_key.
    new_due = (NOW + timedelta(hours=10)).isoformat()
    for a in db.tables["class_assignments"]:
        if a["id"] == ASG_DUE_SOON:
            a["due_at"] = new_due
    results3, code3 = sweep.run_sweep(db, now=NOW)
    assert code3 == 0
    assert results3["due_soon"]["created"] == 1


def test_missing_column_42703_is_step_error_not_skipped_table(monkeypatch):
    db = _FakeDB()
    _seed_base(db)
    db.error_tables["writing_assignments"] = RuntimeError("42703: column writing_assignments.title does not exist")
    monkeypatch.setattr(notifications, "is_notifications_enabled", lambda: True)

    assert sweep._is_missing_relation(RuntimeError("42703: column x does not exist")) is False
    assert sweep._is_missing_relation(RuntimeError("PGRST205 Could not find the table")) is True
    assert sweep._is_missing_relation(RuntimeError("42P01 relation does not exist")) is True
    assert sweep._is_missing_rpc(RuntimeError("42883 function fn_notify_batch does not exist"), "fn_notify_batch") is True
    assert sweep._is_missing_rpc(RuntimeError("column foo does not exist"), "fn_notify_batch") is False

    results, code = sweep.run_sweep(db, now=NOW, only_step="assignment_new")
    assert code == 1
    assert results["assignment_new"] == {"error": "RuntimeError"}


def test_handin_reconciliation_filters_submitted_and_fails_closed(monkeypatch):
    db = _FakeDB()
    _seed_base(db)
    monkeypatch.setattr(notifications, "is_notifications_enabled", lambda: True)
    due_over = (NOW - timedelta(hours=3)).isoformat()
    pub_old = (NOW - timedelta(days=5)).isoformat()
    db.tables["class_assignments"].extend([
        {"id": "a-read", "cohort_id": COHORT_A, "skill": "reading", "title": "R", "status": "published", "publish_at": pub_old, "created_at": pub_old, "due_at": due_over, "content_config": {}},
        {"id": "a-course", "cohort_id": COHORT_A, "skill": "course", "title": "C", "status": "published", "publish_at": pub_old, "created_at": pub_old, "due_at": due_over, "content_config": {"completion_mode": "mastery"}},
    ])
    db.tables["class_assignment_items"].extend([
        {"id": "ir-done", "assignment_id": "a-read", "student_id": S1, "submitted_at": None},
        {"id": "ir-miss", "assignment_id": "a-read", "student_id": S2, "submitted_at": None},
        {"id": "ic-done", "assignment_id": "a-course", "student_id": S1, "submitted_at": None},
    ])

    # Handed-in items are suppressed; unsubmitted ir-miss still notifies.
    monkeypatch.setattr(sweep, "test_attempt_handins", lambda *_a, **_k: {"ir-done": {"when": pub_old}})
    monkeypatch.setattr(sweep, "course_item_handins", lambda *_a, **_k: ({"ic-done": {}}, False))
    res1, code1 = sweep.run_sweep(db, now=NOW, only_step="overdue")
    assert code1 == 0
    assert res1["overdue"]["created"] == 1
    assert res1["overdue"]["skipped_unverified"] == 0
    assert [i["dedupe_key"].split(":")[1] for i in db.emitted] == ["ir-miss"]

    # Reconciliation failure skips affected items (fail-closed: zero false overdue).
    db2 = _FakeDB()
    db2.tables = copy.deepcopy(db.tables)
    def _boom(*_a, **_k):
        raise RuntimeError("handin read failed")
    monkeypatch.setattr(sweep, "test_attempt_handins", _boom)
    monkeypatch.setattr(sweep, "course_item_handins", lambda *_a, **_k: ({}, True))
    res2, code2 = sweep.run_sweep(db2, now=NOW, only_step="overdue")
    assert code2 == 0
    assert res2["overdue"]["created"] == 0
    assert res2["overdue"]["skipped_unverified"] == 3
    assert db2.emitted == []


def test_pagination_past_1000_rows_and_windowed_published_assignments(monkeypatch):
    db = _FakeDB(postgrest_cap=1000)
    monkeypatch.setattr(notifications, "is_notifications_enabled", lambda: True)
    monkeypatch.setattr(sweep, "test_attempt_handins", lambda *_a, **_k: {})
    monkeypatch.setattr(sweep, "course_item_handins", lambda *_a, **_k: ({}, False))

    # 30 overdue assignments x 39 learners = 1,170 items (> 1,000 PostgREST cap).
    db.tables["cohorts"].append({"id": COHORT_A, "name": "Big", "archived_at": None})
    s_ids = []
    for i in range(39):
        uid = f"00000000-0000-0000-0000-{i + 1:012d}"
        sid = f"10000000-0000-0000-0000-{i + 1:012d}"
        s_ids.append(sid)
        db.tables["users"].append({"id": uid, "is_active": True, "email": f"u{i}@example.test"})
        db.tables["students"].append({"id": sid, "user_id": uid, "archived_at": None})
        db.tables["student_cohort_memberships"].append({
            "id": f"m-{i:03d}", "student_id": sid, "cohort_id": COHORT_A,
            "joined_at": (NOW - timedelta(days=20)).isoformat(), "is_active": True,
        })

    due_over = (NOW - timedelta(hours=3)).isoformat()
    pub_old = (NOW - timedelta(days=10)).isoformat()
    item_seq = 0
    for a_i in range(30):
        aid = f"30000000-0000-0000-0000-{a_i + 1:012d}"
        db.tables["class_assignments"].append({
            "id": aid, "cohort_id": COHORT_A, "skill": "speaking", "title": f"A{a_i}",
            "status": "published", "publish_at": pub_old, "created_at": pub_old,
            "due_at": due_over, "content_config": {},
        })
        for sid in s_ids:
            item_seq += 1
            db.tables["class_assignment_items"].append({
                "id": f"it-{item_seq:04d}", "assignment_id": aid, "student_id": sid, "submitted_at": None,
            })

    res_over, code_over = sweep.run_sweep(db, now=NOW, only_step="overdue")
    assert code_over == 0
    assert res_over["overdue"]["created"] == 1170

    # Also seed 1,050 old published assignments + 1 new one (windowed query must still find the new one).
    for o_i in range(1050):
        db.tables["class_assignments"].append({
            "id": f"40000000-0000-0000-0000-{o_i + 1:012d}", "cohort_id": COHORT_A, "skill": "reading",
            "title": f"Old {o_i}", "status": "published",
            "publish_at": (NOW - timedelta(days=30)).isoformat(),
            "created_at": (NOW - timedelta(days=30)).isoformat(), "due_at": None, "content_config": {},
        })
    new_aid = "50000000-0000-0000-0000-000000000001"
    db.tables["class_assignments"].append({
        "id": new_aid, "cohort_id": COHORT_A, "skill": "reading", "title": "Newest",
        "status": "published", "publish_at": None, "created_at": (NOW - timedelta(hours=1)).isoformat(),
        "due_at": None, "content_config": {},
    })
    db.tables["class_assignment_items"].append({
        "id": "it-newest", "assignment_id": new_aid, "student_id": s_ids[0], "submitted_at": None,
    })
    res_new, code_new = sweep.run_sweep(db, now=NOW, only_step="assignment_new")
    assert code_new == 0
    assert res_new["assignment_new"]["created"] == 1


def test_poison_item_splits_batch_and_logs_counts(monkeypatch, caplog):
    db = _FakeDB()
    users = [f"00000000-0000-0000-0000-{i:012d}" for i in range(1, 13)]
    for uid in users:
        db.tables["users"].append({"id": uid, "is_active": True, "email": f"{uid}@example.test"})
    monkeypatch.setattr(notifications, "is_notifications_enabled", lambda: True)

    poison_key = "dk:poison"
    db.poison_dedupe_keys.add(poison_key)

    items = [
        {
            "user_id": users[i],
            "kind": "result_ready",
            "severity": "normal",
            "target": {"type": "essay", "id": f"e-{i}"},
            "params": {"task_label": "Task 2"},
            "group_key": None,
            "dedupe_key": poison_key if i == 5 else f"dk:ok:{i}",
        }
        for i in range(len(users))
    ]
    items.append({
        "user_id": users[0],
        "kind": "credits_low",
        "severity": "warning",
        "target": {"type": "credits", "id": "ent-x"},
        "params": {},
        "group_key": None,
        "dedupe_key": "dk:bad-kind",
    })

    out = sweep._emit_items(db, items, dry_run=False)
    assert out["skipped_invalid"] == 1
    assert out["failed_items"] == 1
    assert out["created"] == len(users) - 1
    assert poison_key not in {i["dedupe_key"] for i in db.emitted}

    # Verify per-step log includes skipped_invalid and failed_items.
    monkeypatch.setitem(sweep.STEPS, "overdue", lambda *_a, **_k: out)
    with caplog.at_level(logging.INFO, logger="notification_sweep"):
        sweep.run_sweep(db, now=NOW, only_step="overdue")
    assert any("skipped_invalid=1 failed_items=1" in rec.message for rec in caplog.records)


def test_step_error_does_not_block_later_steps_and_dry_run_skips_writes(monkeypatch):
    db = _FakeDB()
    _seed_base(db)
    db.error_tables["writing_essays"] = RuntimeError("db hiccup")
    monkeypatch.setattr(notifications, "is_notifications_enabled", lambda: True)

    results, code = sweep.run_sweep(db, now=NOW)
    assert code == 1
    assert results["result_ready"] == {"error": "RuntimeError"}
    assert "purged" in results["purge"]

    db2 = _FakeDB()
    _seed_base(db2)
    db2.tables["writing_essays"].append({
        "id": "e-dry", "student_id": S1, "task_type": "task1_general", "status": "delivered",
        "deleted_at": None, "delivered_at": (NOW - timedelta(hours=1)).isoformat(), "sitting_id": None,
    })
    dry_results, dry_code = sweep.run_sweep(db2, now=NOW, dry_run=True)
    assert dry_code == 0
    assert dry_results["result_ready"]["would_send"] == 1
    assert dry_results["purge"] == {"skipped": "dry_run", "retention_days": 90}
    assert db2.emitted == []
    assert db2.purges == []
