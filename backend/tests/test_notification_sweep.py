"""Behavioral tests for backend/scripts/notification_sweep.py (NOTIFY-0079 / Mục 750 PR 3)."""

from __future__ import annotations

import copy
from collections import defaultdict
from datetime import datetime, timedelta, timezone

import pytest

from scripts import notification_sweep as sweep
from services import notifications
from services.account_erasure import EMAIL_TOMBSTONE

NOW = datetime(2026, 12, 24, 10, 0, 0, tzinfo=timezone.utc)
U1 = "00000000-0000-0000-0000-000000000001"
U2 = "00000000-0000-0000-0000-000000000002"
U_INACTIVE = "00000000-0000-0000-0000-000000000003"
U_ERASED = "00000000-0000-0000-0000-000000000004"
S1 = "10000000-0000-0000-0000-000000000001"
S2 = "10000000-0000-0000-0000-000000000002"
S_NULL = "10000000-0000-0000-0000-000000000003"
S_INACTIVE = "10000000-0000-0000-0000-000000000004"
S_ERASED = "10000000-0000-0000-0000-000000000005"
COHORT_A = "20000000-0000-0000-0000-000000000001"
COHORT_ARCH = "20000000-0000-0000-0000-000000000002"
ASG_OPEN = "30000000-0000-0000-0000-000000000001"
ASG_DUE_SOON = "30000000-0000-0000-0000-000000000002"
ASG_OVERDUE = "30000000-0000-0000-0000-000000000003"
ASG_SINGLE = "30000000-0000-0000-0000-000000000004"


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db: _FakeDB, table: str):
        self.db = db
        self.table = table
        self.filters = []

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def is_(self, col, val):
        if val == "null":
            self.filters.append(lambda r: r.get(col) is None)
        return self

    def in_(self, col, vals):
        allowed = {str(v) for v in vals}
        self.filters.append(lambda r: str(r.get(col)) in allowed)
        return self

    def gte(self, col, val):
        target = sweep._parse_ts(val)
        self.filters.append(lambda r: (t := sweep._parse_ts(r.get(col))) is not None and t >= target)
        return self

    def lte(self, col, val):
        target = sweep._parse_ts(val)
        self.filters.append(lambda r: (t := sweep._parse_ts(r.get(col))) is not None and t <= target)
        return self

    def execute(self):
        if self.table in self.db.missing_tables:
            raise RuntimeError(f"PGRST205 Could not find the table 'public.{self.table}'")
        if self.table in self.db.error_tables:
            raise self.db.error_tables[self.table]
        rows = [copy.deepcopy(r) for r in self.db.tables[self.table] if all(f(r) for f in self.filters)]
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
    def __init__(self):
        self.tables: dict[str, list[dict]] = defaultdict(list)
        self.missing_tables: set[str] = set()
        self.error_tables: dict[str, Exception] = {}
        self.seen_dedupe: set[str] = set()
        self.emitted: list[dict] = []
        self.rpc_calls: list[list[dict]] = []
        self.purges: list[int] = []
        self.purge_return = 7
        self.poison_dedupe_keys: set[str] = set()

    def table(self, name: str) -> _Query:
        return _Query(self, name)

    def rpc(self, name: str, params: dict) -> _Rpc:
        return _Rpc(self, name, params)


def _seed_base(db: _FakeDB) -> None:
    db.tables["users"].extend([
        {"id": U1, "is_active": True, "email": "u1@example.test"},
        {"id": U2, "is_active": True, "email": "u2@example.test"},
        {"id": U_INACTIVE, "is_active": False, "email": "inactive@example.test"},
        {"id": U_ERASED, "is_active": False, "email": EMAIL_TOMBSTONE},
    ])
    db.tables["cohorts"].extend([
        {"id": COHORT_A, "name": "C1 Tue", "archived_at": None},
        {"id": COHORT_ARCH, "name": "Old Class", "archived_at": (NOW - timedelta(days=5)).isoformat()},
    ])
    db.tables["students"].extend([
        {"id": S1, "user_id": U1, "archived_at": None},
        {"id": S2, "user_id": U2, "archived_at": None},
        {"id": S_NULL, "user_id": None, "archived_at": None},
        {"id": S_INACTIVE, "user_id": U_INACTIVE, "archived_at": None},
        {"id": S_ERASED, "user_id": U_ERASED, "archived_at": None},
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

    pub = (NOW - timedelta(hours=2)).isoformat()
    due_soon = (NOW + timedelta(hours=6)).isoformat()
    due_over = (NOW - timedelta(hours=3)).isoformat()
    db.tables["class_assignments"].extend([
        {"id": ASG_OPEN, "cohort_id": COHORT_A, "skill": "reading", "title": "Read 1", "status": "published", "publish_at": pub, "created_at": pub, "due_at": None, "content_config": {}},
        {"id": ASG_DUE_SOON, "cohort_id": COHORT_A, "skill": "listening", "title": "Listen 1", "status": "published", "publish_at": (NOW - timedelta(days=5)).isoformat(), "created_at": (NOW - timedelta(days=5)).isoformat(), "due_at": due_soon, "content_config": {}},
        {"id": ASG_OVERDUE, "cohort_id": COHORT_A, "skill": "speaking", "title": "Speak 1", "status": "published", "publish_at": (NOW - timedelta(days=5)).isoformat(), "created_at": (NOW - timedelta(days=5)).isoformat(), "due_at": due_over, "content_config": {}},
        {"id": ASG_SINGLE, "cohort_id": COHORT_A, "skill": "course", "title": "Final 1", "status": "published", "publish_at": (NOW - timedelta(days=5)).isoformat(), "created_at": (NOW - timedelta(days=5)).isoformat(), "due_at": due_over, "content_config": {"completion_mode": "single_attempt"}},
    ])
    db.tables["class_assignment_items"].extend([
        {"id": "i1", "assignment_id": ASG_OPEN, "student_id": S1, "submitted_at": None},
        {"id": "i-null", "assignment_id": ASG_OPEN, "student_id": S_NULL, "submitted_at": None},
        {"id": "i-inactive", "assignment_id": ASG_OPEN, "student_id": S_INACTIVE, "submitted_at": None},
        {"id": "i-erased", "assignment_id": ASG_OPEN, "student_id": S_ERASED, "submitted_at": None},
        {"id": "i-soon", "assignment_id": ASG_DUE_SOON, "student_id": S1, "submitted_at": None},
        {"id": "i-over", "assignment_id": ASG_OVERDUE, "student_id": S1, "submitted_at": None},
        {"id": "i-single", "assignment_id": ASG_SINGLE, "student_id": S1, "submitted_at": None},
    ])
    db.tables["writing_essays"].append({
        "id": "e1", "user_id": U1, "task_type": "task_2", "status": "delivered", "deleted_at": None, "delivered_at": pub,
    })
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
    ])
    db.tables["enrollment_order_events"].extend([
        {"id": 1, "order_id": "ord-1", "to_status": "needs_info", "created_at": pub},
        {"id": 2, "order_id": "ord-1", "to_status": "pay_reminder", "created_at": pub},
    ])
    db.tables["enrollment_orders"].append({"id": "ord-1", "user_id": U1, "order_code": "AV-001", "product_id": "prod-on"})
    # Missing optional tables must skip cleanly.
    db.missing_tables.update({"mock_exam_events", "course_result_releases"})

    results1, code1 = sweep.run_sweep(db, now=NOW)
    assert code1 == 0
    assert results1["mock_exams"] == {"skipped": "missing_table"}
    assert results1["course_test_released"] == {"skipped": "missing_table"}

    kinds = [item["kind"] for item in db.emitted]
    # D-337: credits_low and credits_out must NEVER appear.
    assert "credits_low" not in kinds
    assert "credits_out" not in kinds
    # Offline learner U2 must NOT receive course_expiring (FR-009).
    assert not any(i["user_id"] == U2 and i["kind"] == "course_expiring" for i in db.emitted)
    # Inactive/erased accounts must NEVER receive notifications.
    assert not any(i["user_id"] in (U_INACTIVE, U_ERASED) for i in db.emitted)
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


def test_poison_item_splits_batch_without_losing_good_items(monkeypatch):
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
    # Also include an invalid credits_low item (D-337) to test pre-filter.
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
        "id": "e-dry", "user_id": U1, "task_type": "task_1", "status": "delivered",
        "deleted_at": None, "delivered_at": (NOW - timedelta(hours=1)).isoformat(),
    })
    dry_results, dry_code = sweep.run_sweep(db2, now=NOW, dry_run=True)
    assert dry_code == 0
    assert dry_results["result_ready"]["would_send"] == 1
    assert dry_results["purge"] == {"skipped": "dry_run", "retention_days": 90}
    assert db2.emitted == []
    assert db2.purges == []
