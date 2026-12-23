"""Behavioral tests for learner notifications API, overdue cache, copy, and reminder service (NOTIFY-0079 / G11-T09)."""

from __future__ import annotations

import asyncio
import base64
import copy
import json
import re
import threading
from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

import main
from routers import class_student, notifications as notifications_router, reading_student
from services import (
    activation_gate,
    class_assignment_service,
    learner_overdue,
    notification_copy,
    notification_service,
    notifications,
    runtime_flags,
)

USER_A = "00000000-0000-0000-0000-00000000a001"
USER_B = "00000000-0000-0000-0000-00000000b002"
NID_A1 = "10000000-0000-0000-0000-000000000001"
NID_A2 = "10000000-0000-0000-0000-000000000002"
NID_A3 = "10000000-0000-0000-0000-000000000003"
NID_B1 = "20000000-0000-0000-0000-000000000001"
BID_1 = "30000000-0000-0000-0000-000000000001"

_AUTH = {"Authorization": "Bearer test-token"}


def _user(uid: str, *, active: bool = True) -> dict:
    return {"id": uid, "email": f"{uid[:4]}@example.test", "is_active": active}


class _FakeQuery:
    def __init__(self, db: "_FakeDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: list = []
        self._or_expr: str | None = None
        self._orders: list[tuple[str, bool]] = []
        self._limit: int | None = None
        self._count: str | None = None
        self._on_conflict: str | None = None

    def select(self, _cols: str = "*", count: str | None = None, head: bool = False):
        self._op = "select"
        self._count = count
        self._head = head
        self._db.select_calls.append((self._table, _cols, count, head))
        return self

    def update(self, payload: dict):
        self._op = "update"
        self._payload = dict(payload)
        return self

    def upsert(self, payload: dict, on_conflict: str | None = None):
        self._op = "upsert"
        self._payload = dict(payload)
        self._on_conflict = on_conflict
        return self

    def eq(self, col: str, val):
        self._filters.append(("eq", col, val))
        return self

    def is_(self, col: str, val):
        self._filters.append(("is", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, set(vals)))
        return self

    def or_(self, expr: str):
        self._or_expr = expr
        return self

    def order(self, col: str, desc: bool = False):
        self._orders.append((col, desc))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self._filters:
            if op == "eq" and str(row.get(col)) != str(val):
                return False
            if op == "is":
                if val == "null" and row.get(col) is not None:
                    return False
            if op == "in" and row.get(col) not in val:
                return False
        if self._or_expr:
            m = re.match(
                r"^last_event_at\.lt\.([^,]+),and\(last_event_at\.eq\.([^,]+),id\.lt\.([^)]+)\)$",
                self._or_expr,
            )
            assert m, f"unexpected or_ expr: {self._or_expr}"
            ts_lt, ts_eq, id_lt = m.groups()
            row_ts = str(row.get("last_event_at") or "")
            row_id = str(row.get("id") or "")
            if not (row_ts < ts_lt or (row_ts == ts_eq and row_id < id_lt)):
                return False
        return True

    def execute(self):
        err = self._db.errors.get(self._table)
        if err is not None:
            raise err
        rows = self._db.tables.setdefault(self._table, [])
        if self._op == "select":
            matched = [copy.deepcopy(r) for r in rows if self._matches(r)]
            for col, desc in reversed(self._orders):
                matched.sort(key=lambda r: str(r.get(col) or ""), reverse=desc)
            total = len(matched)
            if self._limit is not None:
                matched = matched[: self._limit]
            return SimpleNamespace(
                data=[] if getattr(self, "_head", False) else matched,
                count=total if self._count == "exact" else None,
            )
        if self._op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(self._payload)
                    updated.append(copy.deepcopy(r))
            return SimpleNamespace(data=updated)
        if self._op == "upsert":
            key = self._on_conflict or "user_id"
            for r in rows:
                if str(r.get(key)) == str(self._payload.get(key)):
                    r.update(self._payload)
                    return SimpleNamespace(data=[copy.deepcopy(r)])
            rows.append(copy.deepcopy(self._payload))
            return SimpleNamespace(data=[copy.deepcopy(self._payload)])
        raise AssertionError(f"unsupported op {self._op}")


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]] | None = None, errors: dict[str, Exception] | None = None):
        self.tables = tables or {}
        self.errors = errors or {}
        self.rpc_calls: list[tuple[str, dict]] = []
        self.select_calls: list[tuple[str, str, str | None, bool]] = []

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict):
        self.rpc_calls.append((name, copy.deepcopy(params)))
        err = self.errors.get(name)
        if err is not None:
            return SimpleNamespace(execute=MagicMock(side_effect=err))
        items = params.get("p_items") or []
        return SimpleNamespace(
            execute=MagicMock(return_value=SimpleNamespace(data={"created": len(items), "duplicate": 0}))
        )


def _sample_db() -> _FakeDB:
    return _FakeDB(
        tables={
            "users": [
                {"id": USER_A, "notification_email": False},
                {"id": USER_B, "notification_email": True},
            ],
            "notification_broadcasts": [
                {"id": BID_1, "title": "Thông báo lịch nghỉ", "body": "Trung tâm nghỉ lễ 2 ngày."},
            ],
            "learner_notifications": [
                {
                    "id": NID_A1,
                    "user_id": USER_A,
                    "kind": "assignment_new",
                    "severity": "normal",
                    "target": {"type": "class_item", "id": "item-1"},
                    "params": {"assignment_title": "Unit 1 Reading", "secret_internal": "nope"},
                    "group_key": "grp-1",
                    "event_count": 2,
                    "last_event_at": "2026-12-23T10:00:00+00:00",
                    "read_at": None,
                    "broadcast_id": None,
                },
                {
                    "id": NID_A2,
                    "user_id": USER_A,
                    "kind": "course_expired",
                    "severity": "warning",
                    "target": {"type": "course", "id": "ielts-reading"},
                    "params": {"product_title": "IELTS Reading"},
                    "group_key": None,
                    "event_count": 1,
                    "last_event_at": "2026-12-22T10:00:00+00:00",
                    "read_at": None,
                    "broadcast_id": None,
                },
                {
                    "id": NID_A3,
                    "user_id": USER_A,
                    "kind": "center_notice",
                    "severity": "normal",
                    "target": {"type": "broadcast", "id": BID_1},
                    "params": {"broadcast_id": BID_1},
                    "group_key": None,
                    "event_count": 1,
                    "last_event_at": "2026-12-21T10:00:00+00:00",
                    "read_at": "2026-12-21T11:00:00+00:00",
                    "broadcast_id": BID_1,
                },
                {
                    "id": NID_B1,
                    "user_id": USER_B,
                    "kind": "overdue",
                    "severity": "warning",
                    "target": {"type": "class_item", "id": "item-b"},
                    "params": {"assignment_title": "Unit B"},
                    "group_key": None,
                    "event_count": 1,
                    "last_event_at": "2026-12-23T09:00:00+00:00",
                    "read_at": None,
                    "broadcast_id": None,
                },
            ],
            "notification_email_prefs": [],
        }
    )


@pytest.fixture(autouse=True)
def _reset_caches():
    learner_overdue.clear_cache()
    runtime_flags.clear_cache()
    yield
    learner_overdue.clear_cache()
    runtime_flags.clear_cache()


def _client() -> TestClient:
    return TestClient(main.app)


def test_unauthenticated_requests_return_401():
    client = _client()
    for method, path in (
        ("GET", "/api/notifications"),
        ("GET", "/api/notifications/summary"),
        ("POST", f"/api/notifications/{NID_A1}/read"),
        ("POST", "/api/notifications/read-all"),
        ("GET", "/api/me/notification-settings"),
        ("PATCH", "/api/me/notification-settings"),
    ):
        resp = client.request(method, path, json={} if method == "PATCH" else None)
        assert resp.status_code == 401, (method, path, resp.status_code)


def test_inactive_learner_can_reach_all_notification_routes():
    db = _sample_db()
    inactive = AsyncMock(return_value=_user(USER_A, active=False))
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=True), \
         patch.object(learner_overdue, "count_overdue", return_value=1), \
         patch("routers.auth.get_supabase_user", new=inactive), \
         patch.object(notifications_router, "get_supabase_user", new=inactive), \
         patch.object(activation_gate, "aensure_account_active", new=AsyncMock(side_effect=AssertionError("must be exempt"))), \
         patch("services.account_deletion_gate.lookup_open_request", return_value=False):
        client = _client()
        assert client.get("/api/notifications", headers=_AUTH).status_code == 200
        assert client.get("/api/notifications/summary", headers=_AUTH).status_code == 200
        assert client.post(f"/api/notifications/{NID_A1}/read", headers=_AUTH).status_code == 200
        assert client.post("/api/notifications/read-all", headers=_AUTH).status_code == 200
        assert client.get("/api/me/notification-settings", headers=_AUTH).status_code == 200
        assert client.patch("/api/me/notification-settings", json={"result_ready": False}, headers=_AUTH).status_code == 200


def test_list_pagination_filter_copy_and_no_raw_params():
    db = _sample_db()
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        client = _client()
        r1 = client.get("/api/notifications?limit=2", headers=_AUTH)
        assert r1.status_code == 200
        body1 = r1.json()
        assert len(body1["items"]) == 2
        assert body1["next_cursor"]
        assert "params" not in body1["items"][0]
        assert "secret_internal" not in r1.text
        assert body1["items"][0]["id"] == NID_A1
        assert body1["items"][1]["action_label"] == notification_copy.RENEW_LABEL == "Đăng ký lại"

        r2 = client.get(f"/api/notifications?limit=2&cursor={body1['next_cursor']}", headers=_AUTH)
        assert r2.status_code == 200
        body2 = r2.json()
        assert [x["id"] for x in body2["items"]] == [NID_A3]
        assert body2["items"][0]["title"] == "Thông báo lịch nghỉ"
        assert body2["next_cursor"] is None

        rk = client.get("/api/notifications?kind=course_expired", headers=_AUTH)
        assert [x["id"] for x in rk.json()["items"]] == [NID_A2]

        assert client.get("/api/notifications?kind=bad_kind", headers=_AUTH).status_code == 422
        assert client.get("/api/notifications?cursor=not-valid-base64", headers=_AUTH).status_code == 422


def test_mark_read_cross_user_404_and_read_all_idempotent():
    db = _sample_db()
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        client = _client()
        assert client.post(f"/api/notifications/{NID_B1}/read", headers=_AUTH).status_code == 404

        r_first = client.post(f"/api/notifications/{NID_A1}/read", headers=_AUTH)
        assert r_first.status_code == 200
        read_at = r_first.json()["read_at"]
        r_second = client.post(f"/api/notifications/{NID_A1}/read", headers=_AUTH)
        assert r_second.status_code == 200
        assert r_second.json()["read_at"] == read_at

        # NID_A1 already read, only NID_A2 left unread for USER_A; USER_B untouched.
        ra1 = client.post("/api/notifications/read-all", headers=_AUTH)
        assert ra1.status_code == 200 and ra1.json() == {"updated": 1}
        ra2 = client.post("/api/notifications/read-all", headers=_AUTH)
        assert ra2.status_code == 200 and ra2.json() == {"updated": 0}
        b_row = [r for r in db.tables["learner_notifications"] if r["id"] == NID_B1][0]
        assert b_row["read_at"] is None


def test_summary_flag_off_keeps_overdue_and_sets_enabled_false():
    db = _sample_db()
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=False), \
         patch.object(learner_overdue, "count_overdue", return_value=3), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        resp = _client().get("/api/notifications/summary", headers=_AUTH)
    assert resp.status_code == 200
    assert resp.json() == {"enabled": False, "unread": 0, "overdue": 3, "latest": []}


def test_summary_offloads_to_thread_and_handles_missing_table_without_500():
    missing_err = RuntimeError("PGRST205: Could not find the table 'public.learner_notifications' in the schema cache")
    db = _FakeDB(
        tables={"users": [{"id": USER_A, "notification_email": True}]},
        errors={
            "learner_notifications": missing_err,
            "notification_email_prefs": missing_err,
        },
    )
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=True), \
         patch.object(learner_overdue, "count_overdue", return_value=2), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        client = _client()
        summary = client.get("/api/notifications/summary", headers=_AUTH)
        assert summary.status_code == 200
        assert summary.json() == {"enabled": False, "unread": 0, "overdue": 2, "latest": []}

        assert client.get("/api/notifications", headers=_AUTH).json() == {"items": [], "next_cursor": None}
        assert client.post("/api/notifications/read-all", headers=_AUTH).json() == {"updated": 0}
        assert client.post(f"/api/notifications/{NID_A1}/read", headers=_AUTH).status_code == 503
        assert client.get("/api/me/notification-settings", headers=_AUTH).json() == {
            "email_enabled": True, "result_ready": True, "course_expiring": True, "staff_notice": True,
        }
        assert client.patch("/api/me/notification-settings", json={"result_ready": False}, headers=_AUTH).status_code == 503

    # Verify the async handler calls asyncio.to_thread.
    fake_to_thread = AsyncMock(return_value={"enabled": False, "unread": 0, "overdue": 0, "latest": []})
    with patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(notifications_router.asyncio, "to_thread", new=fake_to_thread), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        assert _client().get("/api/notifications/summary", headers=_AUTH).status_code == 200
        fake_to_thread.assert_awaited_once()


def test_summary_enabled_returns_unread_overdue_and_latest_and_503_on_real_error():
    db = _sample_db()
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=True), \
         patch.object(learner_overdue, "count_overdue", return_value=2), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        resp = _client().get("/api/notifications/summary", headers=_AUTH)
    assert resp.status_code == 200
    body = resp.json()
    assert body["enabled"] is True
    assert body["unread"] == 2
    assert body["overdue"] == 2
    assert len(body["latest"]) == 3

    broken = _FakeDB(errors={"learner_notifications": RuntimeError("connection reset by peer")})
    with patch.object(notifications, "supabase_admin", broken), \
         patch.object(notifications, "is_notifications_enabled", return_value=True), \
         patch.object(learner_overdue, "count_overdue", return_value=0), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        assert _client().get("/api/notifications/summary", headers=_AUTH).status_code == 503


def test_email_settings_get_and_patch_merge():
    db = _sample_db()
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        client = _client()
        g = client.get("/api/me/notification-settings", headers=_AUTH)
        assert g.status_code == 200
        assert g.json() == {
            "email_enabled": False,
            "result_ready": True,
            "course_expiring": True,
            "staff_notice": True,
        }
        p = client.patch("/api/me/notification-settings", json={"result_ready": False}, headers=_AUTH)
        assert p.status_code == 200
        assert p.json() == {
            "email_enabled": False,
            "result_ready": False,
            "course_expiring": True,
            "staff_notice": True,
        }


def test_overdue_counts_is_missing_excludes_closed_single_attempt_and_uses_read_only():
    student = {"id": "stu-1", "full_name": "T", "student_code": "S1", "cohort_id": "c-1"}
    db = _FakeDB(tables={
        "students": [{**student, "user_id": USER_A, "archived_at": None}],
        "class_assignments": [
            {"id": "asg-course-sa", "content_config": {"completion_mode": "single_attempt"}},
            {"id": "asg-course-m", "content_config": {"completion_mode": "mastery"}},
        ],
    })
    rows = [
        {"item_id": "i-overdue-1", "is_missing": True, "assignment": {"id": "a1", "skill": "reading"}},
        {"item_id": "i-overdue-2", "is_missing": True, "assignment": {"id": "asg-course-m", "skill": "course"}},
        {"item_id": "i-submitted", "is_missing": False, "assignment": {"id": "a3", "skill": "speaking"}},
        {"item_id": "i-sa-closed", "is_missing": True, "assignment": {"id": "asg-course-sa", "skill": "course"}},
    ]
    visible_mock = MagicMock(return_value=(rows, False))
    with patch.object(learner_overdue, "supabase_admin", db), \
         patch.object(learner_overdue, "active_cohort_ids_for_student", return_value=["c-1"]), \
         patch.object(class_student, "_visible_assignments", visible_mock):
        count = learner_overdue.count_overdue(USER_A, now=datetime.now(timezone.utc))
    assert count == 2
    assert visible_mock.call_args.kwargs.get("read_only") is True


def test_overdue_cache_60s_ttl_and_invalidation_on_submit():
    student = {"id": "stu-1", "full_name": "T", "student_code": "S1", "cohort_id": "c-1"}
    db = _FakeDB(tables={"students": [{**student, "user_id": USER_A, "archived_at": None}]})
    rows_state = {"rows": [
        {"item_id": "i-1", "is_missing": True, "assignment": {"id": "a1", "skill": "reading"}},
        {"item_id": "i-2", "is_missing": True, "assignment": {"id": "a2", "skill": "listening"}},
    ]}
    calls = {"n": 0}

    def fake_visible(*_a, **_k):
        calls["n"] += 1
        return rows_state["rows"], False

    clock = {"t": 1000.0}
    with patch.object(learner_overdue, "supabase_admin", db), \
         patch.object(learner_overdue, "active_cohort_ids_for_student", return_value=["c-1"]), \
         patch.object(class_student, "_visible_assignments", side_effect=fake_visible), \
         patch.object(learner_overdue.time, "monotonic", side_effect=lambda: clock["t"]):
        assert learner_overdue.count_overdue(USER_A) == 2
        assert calls["n"] == 1

        # Within 60s: cached, zero recomputation.
        clock["t"] = 1059.0
        rows_state["rows"] = rows_state["rows"][:1]
        assert learner_overdue.count_overdue(USER_A) == 2
        assert calls["n"] == 1

        # Submit invalidates cache immediately via mark_item_submitted -> student_id reverse index.
        item_db = _FakeDB(tables={"class_assignment_items": [{"id": "i-2", "student_id": "stu-1", "submitted_at": None}]})
        assert class_assignment_service.mark_item_submitted(
            item_db, item_id="i-2", artifact_kind="reading_attempt", artifact_id="att-1", student_id="stu-1",
        ) is True
        assert learner_overdue.count_overdue(USER_A) == 1
        assert calls["n"] == 2

        # After 60s TTL expires: recomputes again.
        clock["t"] = 1120.0
        rows_state["rows"] = []
        assert learner_overdue.count_overdue(USER_A) == 0
        assert calls["n"] == 3


def test_reading_submit_route_invalidates_overdue_cache():
    with patch.object(reading_student, "_optional_auth", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(reading_student, "_attempt_write_keys", new=AsyncMock(return_value=("k",))), \
         patch.object(reading_student, "_learner_write", new=AsyncMock(return_value={"status": "submitted"})), \
         patch.object(learner_overdue, "invalidate_for_user") as mock_inv:
        out = asyncio.run(
            reading_student.submit_reading_test_attempt("att-1", MagicMock(), authorization="Bearer t")
        )
    assert out == {"status": "submitted"}
    mock_inv.assert_called_once_with(USER_A)


def test_notification_service_send_assignment_reminder_flag_and_batching():
    db = _FakeDB()
    with patch.object(notification_service, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=False):
        assert notification_service.send_assignment_reminder(
            "asg-1", [USER_A], actor_id="admin-1", vn_day="2026-12-23",
        ) == {"created": 0, "duplicate": 0}
    assert db.rpc_calls == []

    users = [f"00000000-0000-0000-0000-{i:012d}" for i in range(502)] + [USER_A, USER_A]
    with patch.object(notification_service, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=True):
        out = notification_service.send_assignment_reminder(
            "asg-1", users, actor_id="admin-1", vn_day="2026-12-23", assignment_title="Bài 1",
        )
    assert out == {"created": 503, "duplicate": 0}
    assert len(db.rpc_calls) == 2
    assert len(db.rpc_calls[0][1]["p_items"]) == 500
    assert len(db.rpc_calls[1][1]["p_items"]) == 3
    first = db.rpc_calls[0][1]["p_items"][0]
    assert first["dedupe_key"] == f"remind:asg-1:{users[0]}:2026-12-23"


def test_notification_copy_covers_all_20_kinds_without_forbidden_words():
    forbidden = re.compile(r"\b(mua|bán|giá|đơn hàng)\b", re.IGNORECASE)
    for kind in sorted(notifications.VALID_KINDS):
        title, body, action = notification_copy.render(kind, {"assignment_title": "Test"}, 1)
        assert isinstance(title, str) and len(title) >= 4, kind
        combined = f"{title} {body or ''} {action or ''}"
        assert not forbidden.search(combined), (kind, combined)
        assert "secret" not in combined
    assert notification_copy.render("course_expired", {"product_title": "Speaking"}, 1)[2] == "Đăng ký lại"


# ── Mục 750 PR 2 review fixes (Xưởng 0020) ──────────────────────────────────

def test_summary_unread_count_uses_head_true():
    db = _sample_db()
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=True), \
         patch.object(learner_overdue, "count_overdue", return_value=1), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        resp = _client().get("/api/notifications/summary", headers=_AUTH)
    assert resp.status_code == 200
    assert resp.json()["unread"] == 2
    head_calls = [c for c in db.select_calls if c[0] == "learner_notifications" and c[2] == "exact"]
    assert head_calls and all(c[3] is True for c in head_calls)


def test_summary_overdue_error_returns_null_and_keeps_bell():
    db = _sample_db()
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=True), \
         patch.object(learner_overdue, "count_overdue", side_effect=RuntimeError("overdue boom")), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        resp = _client().get("/api/notifications/summary", headers=_AUTH)
    assert resp.status_code == 200
    body = resp.json()
    assert body["enabled"] is True
    assert body["unread"] == 2
    assert body["overdue"] is None
    assert len(body["latest"]) == 3


def test_missing_column_is_not_treated_as_missing_table():
    col_err = RuntimeError("42703: column learner_notifications.does_not_exist_col does not exist")
    db = _FakeDB(errors={"learner_notifications": col_err})
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications, "is_notifications_enabled", return_value=True), \
         patch.object(learner_overdue, "count_overdue", return_value=0), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        resp = _client().get("/api/notifications/summary", headers=_AUTH)
    assert resp.status_code == 503


@pytest.mark.parametrize(
    "pair",
    [
        ["not-a-timestamp", NID_A1],
        ["2026-12-23T10:00:00+00:00", "not-a-uuid"],
    ],
)
def test_invalid_cursor_types_return_422_not_503(pair):
    bad = base64.urlsafe_b64encode(json.dumps(pair).encode("utf-8")).decode("ascii").rstrip("=")
    db = _sample_db()
    with patch.object(notifications, "supabase_admin", db), \
         patch.object(notifications_router, "get_supabase_user", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(activation_gate, "require_active_learner", new=AsyncMock(return_value=None)):
        resp = _client().get(f"/api/notifications?cursor={bad}", headers=_AUTH)
    assert resp.status_code == 422
    assert resp.json()["detail"] == "invalid_cursor"


def test_overdue_stale_ledger_returns_none_and_does_not_cache():
    student = {"id": "stu-stale", "full_name": "T", "student_code": "S1", "cohort_id": "c-1"}
    db = _FakeDB(tables={"students": [{**student, "user_id": USER_A, "archived_at": None}]})
    state = {"stale": True, "rows": [{"item_id": "i-1", "is_missing": True, "assignment": {"id": "a1", "skill": "reading"}}]}
    calls = {"n": 0}

    def fake_visible(*_a, **_k):
        calls["n"] += 1
        return state["rows"], state["stale"]

    with patch.object(learner_overdue, "supabase_admin", db), \
         patch.object(learner_overdue, "active_cohort_ids_for_student", return_value=["c-1"]), \
         patch.object(class_student, "_visible_assignments", side_effect=fake_visible):
        assert learner_overdue.count_overdue(USER_A) is None
        assert calls["n"] == 1
        # Next call recomputes instead of serving a cached stale result.
        state["stale"] = False
        state["rows"] = []
        assert learner_overdue.count_overdue(USER_A) == 0
        assert calls["n"] == 2


def test_overdue_two_thread_race_does_not_cache_stale_value():
    student = {"id": "stu-race", "full_name": "T", "student_code": "S1", "cohort_id": "c-1"}
    db = _FakeDB(tables={"students": [{**student, "user_id": USER_A, "archived_at": None}]})
    started = threading.Event()
    proceed = threading.Event()
    result_holder: list[int | None] = []
    calls = {"n": 0}

    def fake_visible(*_a, **_k):
        calls["n"] += 1
        if calls["n"] == 1:
            started.set()
            assert proceed.wait(timeout=5)
            return [{"item_id": "i-1", "is_missing": True, "assignment": {"id": "a1", "skill": "reading"}}], False
        return [], False

    with patch.object(learner_overdue, "supabase_admin", db), \
         patch.object(learner_overdue, "active_cohort_ids_for_student", return_value=["c-1"]), \
         patch.object(class_student, "_visible_assignments", side_effect=fake_visible):
        t = threading.Thread(target=lambda: result_holder.append(learner_overdue.count_overdue(USER_A)))
        t.start()
        assert started.wait(timeout=5)
        # Student submits while the older count_overdue is mid-flight.
        learner_overdue.invalidate_for_student("stu-race")
        proceed.set()
        t.join(timeout=5)

        assert result_holder == [1]
        # Must recompute (0), NOT read stale cached 1.
        assert learner_overdue.count_overdue(USER_A) == 0
        assert calls["n"] == 2


def test_overdue_cache_prunes_expired_entries_above_threshold():
    now_mono = 1000.0
    with learner_overdue._lock:
        for i in range(learner_overdue._CACHE_PRUNE_THRESHOLD + 5):
            learner_overdue._cache[f"old-{i}"] = (1, now_mono - 10.0)
    db = _FakeDB(tables={"students": []})
    with patch.object(learner_overdue, "supabase_admin", db), \
         patch.object(learner_overdue.time, "monotonic", return_value=now_mono):
        assert learner_overdue.count_overdue(USER_A) == 0
    with learner_overdue._lock:
        assert list(learner_overdue._cache.keys()) == [USER_A]


def test_mark_item_submitted_invalidates_even_when_zero_rows_updated():
    item_db = _FakeDB(
        tables={"class_assignment_items": [{"id": "i-already", "student_id": "stu-1", "submitted_at": "2026-12-23T09:00:00Z"}]}
    )
    with patch.object(learner_overdue, "invalidate_for_student") as mock_inv:
        wrote = class_assignment_service.mark_item_submitted(
            item_db, item_id="i-already", artifact_kind="grammar_lesson", artifact_id="att-1", student_id="stu-1",
        )
    assert wrote is False
    mock_inv.assert_called_once_with("stu-1")


@pytest.mark.parametrize("answer_text,selected_index", [(None, 1), ("My sentence.", None)])
def test_grammar_lesson_answer_item_invalidates_overdue(answer_text, selected_index):
    from services import grammar_lesson_service

    db = _FakeDB()
    with patch.object(grammar_lesson_service, "supabase_admin", db), \
         patch.object(grammar_lesson_service, "_entitlement", return_value=({"id": "item-1"}, {"cohort_id": "c-1", "content_config": {}})), \
         patch.object(grammar_lesson_service, "require_cohort_accepts_work"), \
         patch.object(grammar_lesson_service, "_owned_attempt", side_effect=[{"content_version": "v1"}, {"id": "att-1"}]), \
         patch.object(grammar_lesson_service, "_version_enabled", return_value=True), \
         patch.object(grammar_lesson_service, "_public_state", return_value={"ok": True}), \
         patch.object(learner_overdue, "invalidate_for_user") as mock_inv:
        out = grammar_lesson_service.answer_item(
            USER_A, "item-1", "q-1", selected_index=selected_index, answer_text=answer_text,
        )
    assert out == {"ok": True}
    mock_inv.assert_called_once_with(USER_A)


def test_grammar_diagnostic_finalize_paths_invalidate_overdue():
    from services import grammar_diagnostic_service as gds

    session = {
        "id": "sess-1",
        "user_id": USER_A,
        "release_id": "rel-1",
        "objective_limit": 1,
        "status": "in_progress",
    }
    item = {
        "id": "it-1",
        "attribute_id": "a",
        "process_facet": "f",
        "subdomain": "s",
        "correct_index": 0,
        "options": ["A", "B"],
    }
    db = _FakeDB(tables={
        "grammar_diagnostic_responses": [],
        "grammar_exposure_events": [{"session_id": "sess-1", "user_id": USER_A, "item_id": "it-1", "phase": "core"}],
        "grammar_diagnostic_reports": [{"session_id": "sess-1", "user_id": USER_A, "learner_report": {"done": True}}],
    })
    with patch.object(gds, "supabase_admin", db), \
         patch.object(gds, "_session", return_value=session), \
         patch.object(gds, "_require_session_accepting"), \
         patch.object(gds, "_content", return_value={"by_id": {"it-1": item}}), \
         patch.object(gds, "_responses", return_value=[]), \
         patch.object(gds, "_build_reports", return_value=({"done": True}, {"ed": True}, "sha")), \
         patch.object(learner_overdue, "invalidate_for_user") as mock_inv:
        out = gds.record_response(
            USER_A, "sess-1", item_id="it-1", selected_option=0,
            response_time_ms=100, assistance_used=False,
        )
    assert out["complete"] is True
    mock_inv.assert_called_once_with(USER_A)

    db2 = _FakeDB(tables={"grammar_diagnostic_reports": []})
    canonical_reads = {"n": 0}
    orig_exec = _FakeQuery.execute

    def fake_exec(self):
        if self._table == "grammar_diagnostic_reports" and self._op == "select":
            canonical_reads["n"] += 1
            if canonical_reads["n"] >= 2:
                return SimpleNamespace(data=[{"learner_report": {"final": True}}], count=1)
            return SimpleNamespace(data=[], count=0)
        return orig_exec(self)

    with patch.object(gds, "supabase_admin", db2), \
         patch.object(_FakeQuery, "execute", fake_exec), \
         patch.object(gds, "_session", return_value=session), \
         patch.object(gds, "_require_session_accepting"), \
         patch.object(gds, "_responses", return_value=[{"item_id": "it-1"}]), \
         patch.object(gds, "_content", return_value={"by_id": {"it-1": item}}), \
         patch.object(gds, "_build_reports", return_value=({"final": True}, {"ed": True}, "sha")), \
         patch.object(learner_overdue, "invalidate_for_user") as mock_inv:
        out = gds.finalize_session(USER_A, "sess-1")
    assert out == {"final": True}
    mock_inv.assert_called_once_with(USER_A)


def test_advanced_vocab_listening_completion_invalidates_overdue():
    from services import advanced_vocab_service as avs

    db = _FakeDB(tables={"course_section_submissions": []})
    orig_exec = _FakeQuery.execute

    def fake_insert_exec(self):
        if self._op == "insert":
            return SimpleNamespace(data=[dict(self._payload)])
        return orig_exec(self)

    def _insert(self, payload):
        self._op = "insert"
        self._payload = dict(payload)
        return self

    content = {"questions": [{"id": "q1"}], "solutions": {"q1": {"answer": "yes"}}}
    act_immediate = {"reveal_policy": "immediate", "content": content}
    with patch.object(avs, "_admin", return_value=db), \
         patch.object(_FakeQuery, "insert", _insert, create=True), \
         patch.object(_FakeQuery, "execute", fake_insert_exec), \
         patch.object(avs, "_assigned_lesson", return_value=({}, {}, {})), \
         patch.object(avs, "_activity", return_value=act_immediate), \
         patch.object(avs, "_require_stage"), \
         patch.object(avs, "_progress", return_value={"required_completed": True}), \
         patch.object(avs, "_public_progress", return_value={}), \
         patch.object(learner_overdue, "invalidate_for_user") as mock_inv:
        avs.submit_listening(user_id=USER_A, bank_id="b1", item_id="item-1", answers={"q1": "yes"})
    mock_inv.assert_called_once_with(USER_A)

    act_retry = {"reveal_policy": "after_guided_retry", "content": content}
    saved_attempt = {
        "answers": {"q1": "no"}, "answer_key": [{"id": "q1", "answer": "yes"}],
        "content_snapshot": content, "total": 1, "correct": 0, "score": 0, "duration_sec": 5,
    }
    db_retry = _FakeDB(tables={"course_section_submissions": []})
    with patch.object(avs, "_admin", return_value=db_retry), \
         patch.object(_FakeQuery, "insert", _insert, create=True), \
         patch.object(_FakeQuery, "execute", fake_insert_exec), \
         patch.object(avs, "_assigned_lesson", return_value=({}, {}, {})), \
         patch.object(avs, "_activity", return_value=act_retry), \
         patch.object(avs, "_listening_attempt", return_value=saved_attempt), \
         patch.object(avs, "_progress", return_value={"required_completed": True}), \
         patch.object(avs, "_public_progress", return_value={}), \
         patch.object(learner_overdue, "invalidate_for_user") as mock_inv:
        avs.complete_listening_guided_retry(user_id=USER_A, bank_id="b1", item_id="item-1", answers={"q1": "yes"})
    mock_inv.assert_called_once_with(USER_A)


@pytest.mark.parametrize("mode", ["report_only", "diagnostic", "sealed"])
def test_listening_submit_invalidates_overdue_on_all_three_paths(mode):
    from routers.listening import attempts as listening_attempts
    from services import listening_test_grader as grader

    attempt_row = {
        "id": "00000000-0000-0000-0000-000000001111",
        "test_id": "t-1",
        "user_id": USER_A,
        "status": "in_progress",
        "answers": [],
        "scoring_policy": "report_only" if mode == "report_only" else "diagnostic",
        "sitting_id": "sit-1" if mode == "sealed" else None,
        "write_guard_at": None,
        "resume_expires_at": "2099-01-01T00:00:00+00:00",
    }

    class _UpdateQuery(_FakeQuery):
        def gt(self, *_a, **_k):
            return self

        def execute(self):
            return SimpleNamespace(data=[{**attempt_row, "status": "submitted"}])

    class _ListeningDB:
        def table(self, _name):
            return _UpdateQuery(_FakeDB(), _name)

    with patch.object(listening_attempts, "supabase_admin", _ListeningDB()), \
         patch.object(listening_attempts, "_require_auth", new=AsyncMock(return_value=_user(USER_A))), \
         patch.object(listening_attempts, "_fetch_attempt_or_404", return_value=attempt_row), \
         patch.object(listening_attempts, "require_resume_active"), \
         patch.object(listening_attempts, "_source_required_for_test", return_value=False), \
         patch.object(listening_attempts, "_listening_answer_key_for_attempt", return_value=[]), \
         patch.object(listening_attempts, "note_persisted_exam_result"), \
         patch.object(listening_attempts, "_mock_sealed", return_value=(mode == "sealed")), \
         patch.object(listening_attempts.blackeye, "attempt_is_blackeye", return_value=False), \
         patch.object(grader, "grade_report_only_attempt", return_value={
             "checked_count": 0, "correct_count": 0, "unscored_count": 0,
             "blank_count": 0, "technical_error_count": 0, "completion_count": 0,
             "item_count": 0, "per_question": [],
         }), \
         patch.object(grader, "grade_attempt", return_value={
             "score": 0, "per_question": [], "trap_analytics": {},
             "band_estimate": 5.0, "section_breakdown": [],
         }), \
         patch.object(grader, "answer_forms_allowed", return_value=False), \
         patch.object(grader, "score_fields", return_value={"score": 0, "max_score": 0}), \
         patch("services.mock_paper_policy.guard_owned_attempt"), \
         patch("services.mock_paper_policy.load_marking_snapshot", return_value={"marking_rows": []}), \
         patch("services.mock_correction_service.finalize_item_observations", return_value=True), \
         patch("services.mock_correction_service.capture_required_envelope", return_value=None), \
         patch.object(learner_overdue, "invalidate_for_user") as mock_inv:
        out = asyncio.run(
            listening_attempts.submit_listening_test_attempt(
                attempt_row["id"], None, authorization="Bearer test-token",
            )
        )
    assert out is not None
    mock_inv.assert_called_once_with(USER_A)


def test_summary_missing_table_with_bodyless_head_404_returns_disabled():
    """PostgREST answers a HEAD on a missing table with an empty 404 (no PGRST205).

    The summary must learn "table missing" from the GET, before the HEAD count.
    """
    class _MissingTableQuery(_FakeQuery):
        def execute(self):
            if getattr(self, "_head", False):
                raise RuntimeError("{'message': 'JSON could not be generated', 'code': 404, 'details': \"b''\"}")
            raise RuntimeError("{'code': 'PGRST205', 'message': \"Could not find the table 'public.learner_notifications' in the schema cache\"}")

    class _MissingTableDB(_FakeDB):
        def table(self, name: str):
            return _MissingTableQuery(self, name)

    with patch.object(notifications, "supabase_admin", _MissingTableDB()), \
         patch.object(notifications, "is_notifications_enabled", return_value=True), \
         patch.object(learner_overdue, "count_overdue", return_value=2):
        assert notifications.get_summary(USER_A) == {
            "enabled": False, "unread": 0, "overdue": 2, "latest": [],
        }
