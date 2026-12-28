"""1266 · ADMIN-ORDER-REFUND-CHECK-1 (D-1661) — Điều 4.1 read-only refund check."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
from routers import admin_commerce
from services import enrollment_orders as eo
from services import runtime_flags
from tests._commerce_fake_db import FakeDB
from tests.test_enrollment_orders_api import PRODUCT, _order

AUTH = {"Authorization": "Bearer admin"}
OID = "11111111-2222-3333-4444-555555555555"
ENT_ID = "eeeeeeee-2222-3333-4444-555555555555"
PREV_ENT_ID = "eeeeeeee-1111-3333-4444-555555555555"
USER_ID = "u1"
ADMIN_ID = "admin-1"
VN = timezone(timedelta(hours=7))
_REAL_FETCH_REFUND_CHECK = admin_commerce.fetch_refund_check


def _ts(y: int, mo: int, d: int, h: int = 0, mi: int = 0, s: int = 0, *, tz=VN) -> str:
    return datetime(y, mo, d, h, mi, s, tzinfo=tz).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


@pytest.fixture
def client():
    return TestClient(main.app)


def _make_world(
    monkeypatch,
    *,
    status: str = "confirmed",
    confirmed_at: str | None = None,
    received_vnd: int | None = 1_500_000,
    entitlement: dict | None = None,
    tables: dict | None = None,
    max_rows: int | None = None,
    now_iso: str | None = None,
):
    order = {
        **_order("AVER-7K2QXM"),
        "id": OID,
        "user_id": USER_ID,
        "status": status,
        "confirmed_at": confirmed_at if confirmed_at is not None else _ts(2026, 1, 10, 10, 0),
        "received_vnd": received_vnd,
        "entitlement_id": ENT_ID if status == "confirmed" else None,
    }
    ent_row = entitlement if entitlement is not None else {
        "id": ENT_ID,
        "status": "active",
        "starts_at": order["confirmed_at"],
        "expires_at": _ts(2026, 4, 10, 23, 59, 59),
        "renews_entitlement_id": None,
        "revoked_at": None,
        "revoke_reason": None,
    }
    base_tables = {
        "course_products": [dict(PRODUCT)],
        "entitlements": [ent_row] if status == "confirmed" else [],
        "enrollment_orders": [order],
        "enrollment_order_events": [],
        "learner_email_outbox": [],
        "users": [{"id": USER_ID, "email": "hocvien@example.com", "display_name": "Học Viên"}],
        "writing_essays": [],
        "sessions": [],
        "responses": [],
        "ai_usage_logs": [],
        "course_writing_submissions": [],
        "course_pronunciation_submissions": [],
    }
    if tables:
        for k, v in tables.items():
            base_tables[k] = list(v)
    db = FakeDB(tables=base_tables)
    db.max_rows = max_rows
    runtime_flags.clear_cache()
    for module in (eo, admin_commerce, runtime_flags):
        monkeypatch.setattr(module, "supabase_admin", db)

    state = {"admin": True, "db": db, "order": order}

    async def require_admin(authorization):
        if not state["admin"]:
            raise HTTPException(403, "Chỉ admin mới truy cập được.")
        return {"id": ADMIN_ID}

    monkeypatch.setattr(admin_commerce, "require_admin", AsyncMock(side_effect=require_admin))
    if now_iso is not None:
        fixed = eo.ent.parse_ts(now_iso)
        monkeypatch.setattr(
            admin_commerce,
            "fetch_refund_check",
            lambda ord_row: _REAL_FETCH_REFUND_CHECK(ord_row, now=fixed),
        )
    else:
        monkeypatch.setattr(admin_commerce, "fetch_refund_check", _REAL_FETCH_REFUND_CHECK)
    return state


def test_non_admin_refused_without_touching_refund_sources(client, monkeypatch):
    state = _make_world(monkeypatch)
    state["admin"] = False
    res = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH)
    assert res.status_code == 403
    assert state["db"].calls == []


@pytest.mark.parametrize("status", ["awaiting_transfer", "transfer_reported", "needs_info", "expired", "cancelled"])
def test_non_confirmed_order_has_no_refund_check(client, monkeypatch, status):
    state = _make_world(monkeypatch, status=status)
    res = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH)
    assert res.status_code == 200
    body = res.json()
    assert body["refund_check"] is None
    assert body["refund_check_lookup_failed"] is False
    queried = {t for t, _ in state["db"].calls}
    for tbl in (
        "writing_essays",
        "sessions",
        "responses",
        "ai_usage_logs",
        "course_writing_submissions",
        "course_pronunciation_submissions",
    ):
        assert tbl not in queried


def test_vn_day7_exact_end_and_one_minute_past(client, monkeypatch):
    # Confirmed 10/01 10:00 VN -> day 7 ends 17/01 23:59:59.999999 VN.
    _make_world(monkeypatch, confirmed_at=_ts(2026, 1, 10, 10, 0), now_iso=_ts(2026, 1, 17, 23, 59, 59))
    in_time = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert in_time["anchor_vn_date"] == "2026-01-10"
    assert in_time["deadline_vn_date"] == "2026-01-17"
    assert in_time["past_deadline"] is False

    _make_world(monkeypatch, confirmed_at=_ts(2026, 1, 10, 10, 0), now_iso=_ts(2026, 1, 18, 0, 0, 59))
    late = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert late["deadline_vn_date"] == "2026-01-17"
    assert late["past_deadline"] is True
    assert late["first_submission_status"] == "none"


def test_asked_day6_opened_day9_still_returns_both_timestamps_without_verdict(client, monkeypatch):
    _make_world(monkeypatch, confirmed_at=_ts(2026, 1, 10, 22, 0), now_iso=_ts(2026, 1, 19, 9, 0))
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["deadline_vn_date"] == "2026-01-17"
    assert rc["past_deadline"] is True
    assert rc["first_submission_status"] == "none"
    assert rc["first_submission_at"] is None
    assert "eligible" not in rc


def test_early_renewal_uses_starts_at_and_ignores_submissions_before_new_term(client, monkeypatch):
    confirmed = _ts(2026, 1, 10, 10, 0)
    starts = _ts(2026, 1, 20, 0, 0)
    ent = {
        "id": ENT_ID,
        "status": "active",
        "starts_at": starts,
        "expires_at": _ts(2026, 4, 20, 23, 59, 59),
        "renews_entitlement_id": PREV_ENT_ID,
        "revoked_at": None,
        "revoke_reason": None,
    }
    _make_world(
        monkeypatch,
        confirmed_at=confirmed,
        entitlement=ent,
        now_iso=_ts(2026, 1, 15, 10, 0),
        tables={
            # Submitted after confirmed_at (10/01) but BEFORE new term starts (20/01).
            "writing_essays": [
                {"id": "w1", "submitted_by_admin": USER_ID, "created_at": _ts(2026, 1, 12, 9, 0), "self_practice_committed": True},
            ],
            "sessions": [{"id": "s1", "user_id": USER_ID, "started_at": _ts(2026, 1, 11, 8, 0)}],
            "responses": [{"id": "r1", "session_id": "s1", "persisted_at": _ts(2026, 1, 13, 8, 0)}],
        },
    )
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["anchor_source"] == "entitlement_starts_at"
    assert rc["renewal_starts_later"] is True
    assert rc["anchor_vn_date"] == "2026-01-20"
    assert rc["deadline_vn_date"] == "2026-01-27"
    assert rc["past_deadline"] is False
    assert rc["first_submission_status"] == "none"


def test_renewal_after_an_end_of_day_term_counts_from_the_next_day(client, monkeypatch):
    # Migration 518 ends a term at 23:59:59.999999 VN and the renewal starts at
    # that instant; the learner's letter says the new term starts on 20/01.
    ent = {
        "id": ENT_ID,
        "status": "active",
        "starts_at": "2026-01-19T16:59:59.999999+00:00",
        "expires_at": _ts(2026, 4, 19, 23, 59, 59),
        "renews_entitlement_id": PREV_ENT_ID,
        "revoked_at": None,
        "revoke_reason": None,
    }
    for now_iso, past in ((_ts(2026, 1, 27, 12, 0), False), (_ts(2026, 1, 28, 0, 1), True)):
        _make_world(monkeypatch, confirmed_at=_ts(2026, 1, 10, 10, 0), entitlement=ent, now_iso=now_iso)
        rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
        assert rc["anchor_vn_date"] == "2026-01-20"
        assert rc["deadline_vn_date"] == "2026-01-27"
        assert rc["past_deadline"] is past


def test_late_renewal_uses_confirmed_at(client, monkeypatch):
    confirmed = _ts(2026, 1, 20, 10, 0)
    starts = _ts(2026, 1, 20, 10, 0)
    ent = {
        "id": ENT_ID,
        "status": "active",
        "starts_at": starts,
        "expires_at": _ts(2026, 4, 20, 23, 59, 59),
        "renews_entitlement_id": PREV_ENT_ID,
        "revoked_at": None,
        "revoke_reason": None,
    }
    _make_world(
        monkeypatch,
        confirmed_at=confirmed,
        entitlement=ent,
        tables={
            "writing_essays": [
                {"id": "w1", "submitted_by_admin": USER_ID, "created_at": _ts(2026, 1, 21, 9, 0), "self_practice_committed": True},
            ],
        },
    )
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["anchor_source"] == "confirmed_at"
    assert rc["renewal_starts_later"] is False
    assert rc["anchor_vn_date"] == "2026-01-20"
    assert rc["deadline_vn_date"] == "2026-01-27"
    assert rc["first_submission_status"] == "found"
    assert rc["first_submission_source"] == "writing"


def test_writing_includes_soft_deleted_excludes_admin_and_uncommitted(client, monkeypatch):
    confirmed = _ts(2026, 1, 10, 10, 0)
    _make_world(
        monkeypatch,
        confirmed_at=confirmed,
        tables={
            "writing_essays": [
                # Admin-entered essay: MUST NOT count.
                {"id": "w-admin", "submitted_by_admin": ADMIN_ID, "created_at": _ts(2026, 1, 10, 11, 0), "self_practice_committed": True},
                # Uncommitted self-practice draft: MUST NOT count.
                {"id": "w-uncommit", "submitted_by_admin": USER_ID, "created_at": _ts(2026, 1, 10, 12, 0), "self_practice_committed": False},
                # Before anchor: MUST NOT count.
                {"id": "w-before", "submitted_by_admin": USER_ID, "created_at": _ts(2026, 1, 9, 23, 0), "self_practice_committed": True},
                # Soft-deleted self-submitted essay after anchor: MUST count.
                {
                    "id": "w-soft",
                    "submitted_by_admin": USER_ID,
                    "created_at": _ts(2026, 1, 12, 8, 30),
                    "deleted_at": _ts(2026, 1, 12, 9, 0),
                    "self_practice_committed": True,
                },
            ],
        },
    )
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["writing"]["status"] == "ok"
    assert rc["writing"]["count"] == 1
    assert rc["writing"]["first_at"] == _ts(2026, 1, 12, 8, 30)
    assert rc["first_submission_status"] == "found"
    assert rc["first_submission_source"] == "writing"


def test_writing_missing_515_column_retries_without_filter(client, monkeypatch):
    confirmed = _ts(2026, 1, 10, 10, 0)
    state = _make_world(
        monkeypatch,
        confirmed_at=confirmed,
        tables={
            "writing_essays": [
                {"id": "w1", "submitted_by_admin": USER_ID, "created_at": _ts(2026, 1, 11, 14, 0)},
            ],
        },
    )
    db = state["db"]
    orig_table = db.table

    class _Pre515Query:
        def __init__(self, inner):
            self._inner = inner
            self._has_515 = False

        def select(self, cols, *args, **kwargs):
            if "self_practice_committed" in (cols or ""):
                self._has_515 = True
            self._inner.select(cols, *args, **kwargs)
            return self

        def __getattr__(self, name):
            attr = getattr(self._inner, name)
            if callable(attr):
                def wrapped(*args, **kwargs):
                    out = attr(*args, **kwargs)
                    return self if out is self._inner else out
                return wrapped
            return attr

        def execute(self):
            if self._has_515:
                raise RuntimeError("42703: column writing_essays.self_practice_committed does not exist")
            return self._inner.execute()

    def patched_table(name):
        q = orig_table(name)
        return _Pre515Query(q) if name == "writing_essays" else q

    monkeypatch.setattr(db, "table", patched_table)
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["writing"]["status"] == "ok"
    assert rc["writing"]["count"] == 1
    assert rc["first_submission_status"] == "found"
    assert rc["first_submission_at"] == _ts(2026, 1, 11, 14, 0)


def test_speaking_uses_persisted_at_not_session_started_at_and_picks_earliest(client, monkeypatch):
    confirmed = _ts(2026, 1, 10, 10, 0)
    _make_world(
        monkeypatch,
        confirmed_at=confirmed,
        tables={
            "sessions": [
                # Session started BEFORE anchor, response persisted AFTER anchor!
                {"id": "s-old", "user_id": USER_ID, "started_at": _ts(2026, 1, 5, 9, 0)},
                # Session with response before anchor only
                {"id": "s-pre", "user_id": USER_ID, "started_at": _ts(2026, 1, 10, 9, 0)},
            ],
            "responses": [
                {"id": "r-pre", "session_id": "s-pre", "persisted_at": _ts(2026, 1, 10, 9, 30)},
                {"id": "r-after", "session_id": "s-old", "persisted_at": _ts(2026, 1, 11, 8, 0)},
            ],
            "writing_essays": [
                {"id": "w-later", "submitted_by_admin": USER_ID, "created_at": _ts(2026, 1, 12, 8, 0), "self_practice_committed": True},
            ],
        },
    )
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["speaking"]["status"] == "ok"
    assert rc["speaking"]["count"] == 1
    assert rc["speaking"]["first_at"] == _ts(2026, 1, 11, 8, 0)
    assert rc["writing"]["count"] == 1
    assert rc["first_submission_status"] == "found"
    assert rc["first_submission_source"] == "speaking"
    assert rc["first_submission_at"] == _ts(2026, 1, 11, 8, 0)


def test_rerecorded_speaking_hits_ai_usage_logs_and_returns_needs_manual_review(client, monkeypatch):
    confirmed = _ts(2026, 1, 10, 10, 0)
    _make_world(
        monkeypatch,
        confirmed_at=confirmed,
        tables={
            "sessions": [{"id": "s1", "user_id": USER_ID, "started_at": _ts(2026, 1, 2, 9, 0)}],
            # Old persisted_at kept when re-recording an existing response row.
            "responses": [{"id": "r1", "session_id": "s1", "persisted_at": _ts(2026, 1, 2, 9, 5)}],
            "ai_usage_logs": [
                # Non-grading rows must NOT trigger needs_manual_review.
                {"id": "a-tts", "user_id": USER_ID, "feature": "speaking_question_tts", "created_at": _ts(2026, 1, 11, 8, 0)},
                {"id": "a-stt", "user_id": USER_ID, "feature": "speaking_stt", "created_at": _ts(2026, 1, 11, 8, 1)},
                {"id": "a-pron", "user_id": USER_ID, "feature": "pronunciation", "created_at": _ts(2026, 1, 11, 8, 2)},
                {"id": "a-cw", "user_id": USER_ID, "feature": "course_writing", "created_at": _ts(2026, 1, 11, 8, 3)},
                # Re-graded speaking row after anchor.
                {"id": "a-sp", "user_id": USER_ID, "feature": "speaking_grading", "created_at": _ts(2026, 1, 12, 15, 0)},
            ],
        },
    )
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["first_submission_status"] == "needs_manual_review"
    assert rc["first_submission_at"] is None
    assert rc["ai_usage_logs"]["status"] == "ok"
    assert rc["ai_usage_logs"]["count"] == 1
    assert rc["ai_usage_logs"]["first_at"] == _ts(2026, 1, 12, 15, 0)


def test_course_only_submissions_are_counted_separately_and_marked_seller_decides(client, monkeypatch):
    confirmed = _ts(2026, 1, 10, 10, 0)
    _make_world(
        monkeypatch,
        confirmed_at=confirmed,
        tables={
            "course_writing_submissions": [
                {"id": "cw1", "user_id": USER_ID, "created_at": _ts(2026, 1, 11, 9, 0)},
                {"id": "cw-pre", "user_id": USER_ID, "created_at": _ts(2026, 1, 9, 9, 0)},
            ],
            "course_pronunciation_submissions": [
                {"id": "cp1", "user_id": USER_ID, "created_at": _ts(2026, 1, 12, 10, 0)},
                {"id": "cp2", "user_id": USER_ID, "created_at": _ts(2026, 1, 12, 11, 0)},
            ],
        },
    )
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["first_submission_status"] == "none"
    assert rc["course_writing"]["count"] == 1
    assert rc["course_pronunciation"]["count"] == 2
    assert rc["course_activity_note"] == "người bán tự quyết"


def test_received_vnd_missing_vs_zero(client, monkeypatch):
    _make_world(monkeypatch, received_vnd=None)
    rc_null = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc_null["received_vnd"] is None
    assert rc_null["received_vnd_missing"] is True

    _make_world(monkeypatch, received_vnd=0)
    rc_zero = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc_zero["received_vnd"] == 0
    assert rc_zero["received_vnd_missing"] is False


@pytest.mark.parametrize(
    "broken_table,field,marks_overall_unavailable",
    [
        ("entitlements", "entitlement_lookup_failed", True),
        ("writing_essays", "writing", True),
        ("sessions", "speaking", True),
        ("responses", "speaking", True),
        ("ai_usage_logs", "ai_usage_logs", True),
        ("course_writing_submissions", "course_writing", False),
        ("course_pronunciation_submissions", "course_pronunciation", False),
    ],
)
def test_each_source_failure_returns_200_and_never_reports_no_submission(
    client, monkeypatch, broken_table, field, marks_overall_unavailable
):
    state = _make_world(
        monkeypatch,
        tables={"sessions": [{"id": "s1", "user_id": USER_ID, "started_at": _ts(2026, 1, 10, 12, 0)}]},
    )
    if broken_table == "entitlements":
        # Fail only the refund_check entitlement query (renews_entitlement_id / revoke_reason),
        # since order_views() already reads starts_at/expires_at before refund_check runs.
        orig_table = state["db"].table

        class _BrokenRefundEntQuery:
            def __init__(self, inner):
                self._inner = inner
                self._is_refund = False

            def select(self, cols, *args, **kwargs):
                if "renews_entitlement_id" in (cols or ""):
                    self._is_refund = True
                self._inner.select(cols, *args, **kwargs)
                return self

            def __getattr__(self, name):
                attr = getattr(self._inner, name)
                if callable(attr):
                    def wrapped(*args, **kwargs):
                        out = attr(*args, **kwargs)
                        return self if out is self._inner else out
                    return wrapped
                return attr

            def execute(self):
                if self._is_refund:
                    raise RuntimeError("entitlements refund read down")
                return self._inner.execute()

        monkeypatch.setattr(
            state["db"],
            "table",
            lambda name: _BrokenRefundEntQuery(orig_table(name)) if name == "entitlements" else orig_table(name),
        )
    else:
        state["db"].broken.add(broken_table)
    res = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH)
    assert res.status_code == 200
    rc = res.json()["refund_check"]
    if field == "entitlement_lookup_failed":
        assert rc["entitlement_lookup_failed"] is True
        assert rc["anchor_at"] is None
    else:
        assert rc[field]["status"] == "error"
        assert rc[field]["error"] == "chưa đọc được"
    if marks_overall_unavailable:
        assert rc["first_submission_status"] == "unavailable"
    else:
        assert rc["first_submission_status"] == "none"


def test_unexpected_refund_check_exception_keeps_detail_200(client, monkeypatch):
    _make_world(monkeypatch)
    monkeypatch.setattr(admin_commerce, "fetch_refund_check", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    res = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH)
    assert res.status_code == 200
    body = res.json()
    assert body["refund_check"] is None
    assert body["refund_check_lookup_failed"] is True


def test_revoked_entitlement_keeps_timestamps_and_exposes_revoke_details(client, monkeypatch):
    confirmed = _ts(2026, 1, 10, 10, 0)
    revoked_at = _ts(2026, 1, 14, 16, 30)
    ent = {
        "id": ENT_ID,
        "status": "revoked",
        "starts_at": confirmed,
        "expires_at": _ts(2026, 4, 10, 23, 59, 59),
        "renews_entitlement_id": None,
        "revoked_at": revoked_at,
        "revoke_reason": "Hoàn 1.500.000 đ ngày 14/01/2026, đơn AVER-7K2QXM",
    }
    _make_world(monkeypatch, confirmed_at=confirmed, entitlement=ent)
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["deadline_vn_date"] == "2026-01-17"
    assert rc["first_submission_status"] == "none"
    assert rc["entitlement"]["revoked_at"] == revoked_at
    assert rc["entitlement"]["revoke_reason"] == "Hoàn 1.500.000 đ ngày 14/01/2026, đơn AVER-7K2QXM"


def test_pages_past_1000_rows_to_find_earliest_writing_and_speaking(client, monkeypatch):
    confirmed = _ts(2026, 1, 10, 10, 0)
    essays = [
        {
            "id": f"w-{i:04d}",
            "submitted_by_admin": USER_ID,
            "created_at": _ts(2026, 1, 16, 10, 0),
            "self_practice_committed": True,
        }
        for i in range(1005)
    ]
    # Place earliest submission AFTER the 1,000-row page boundary by id order!
    essays.append({
        "id": "w-9999",
        "submitted_by_admin": USER_ID,
        "created_at": _ts(2026, 1, 11, 7, 15),
        "self_practice_committed": True,
    })
    responses = [
        {"id": f"r-{i:04d}", "session_id": "s1", "persisted_at": _ts(2026, 1, 16, 11, 0)}
        for i in range(1005)
    ]
    responses.append({"id": "r-9999", "session_id": "s1", "persisted_at": _ts(2026, 1, 10, 12, 45)})

    _make_world(
        monkeypatch,
        confirmed_at=confirmed,
        max_rows=1000,
        tables={
            "writing_essays": essays,
            "sessions": [{"id": "s1", "user_id": USER_ID, "started_at": _ts(2026, 1, 10, 11, 0)}],
            "responses": responses,
        },
    )
    rc = client.get(f"/admin/enrollment-orders/{OID}", headers=AUTH).json()["refund_check"]
    assert rc["writing"]["count"] == 1006
    assert rc["writing"]["first_at"] == _ts(2026, 1, 11, 7, 15)
    assert rc["speaking"]["count"] == 1006
    assert rc["speaking"]["first_at"] == _ts(2026, 1, 10, 12, 45)
    assert rc["first_submission_status"] == "found"
    assert rc["first_submission_source"] == "speaking"
    assert rc["first_submission_at"] == _ts(2026, 1, 10, 12, 45)


def test_list_orders_batches_entitlement_revocations_only_for_confirmed_orders(client, monkeypatch):
    confirmed_1 = _ts(2026, 1, 10, 10, 0)
    confirmed_2 = _ts(2026, 1, 11, 10, 0)
    revoked_at = _ts(2026, 1, 14, 9, 0)
    o_revoked = {
        **_order("AVER-REV001"),
        "id": "11111111-2222-3333-4444-555555555501",
        "user_id": USER_ID,
        "status": "confirmed",
        "confirmed_at": confirmed_1,
        "created_at": confirmed_1,
        "entitlement_id": "e-rev",
    }
    o_active = {
        **_order("AVER-ACT002"),
        "id": "11111111-2222-3333-4444-555555555502",
        "user_id": USER_ID,
        "status": "confirmed",
        "confirmed_at": confirmed_2,
        "created_at": confirmed_2,
        "entitlement_id": "e-act",
    }
    o_open = {
        **_order("AVER-OPN003"),
        "id": "11111111-2222-3333-4444-555555555503",
        "user_id": USER_ID,
        "status": "awaiting_transfer",
        "created_at": _ts(2026, 1, 12, 10, 0),
        "entitlement_id": None,
    }
    state = _make_world(
        monkeypatch,
        tables={
            "enrollment_orders": [o_revoked, o_active, o_open],
            "entitlements": [
                {
                    "id": "e-rev",
                    "starts_at": confirmed_1,
                    "expires_at": _ts(2026, 4, 10, 23, 59, 59),
                    "revoked_at": revoked_at,
                    "revoke_reason": "Hoàn 1.500.000 đ ngày 14/01/2026, đơn AVER-REV001",
                },
                {
                    "id": "e-act",
                    "starts_at": confirmed_2,
                    "expires_at": _ts(2026, 4, 11, 23, 59, 59),
                    "revoked_at": None,
                    "revoke_reason": None,
                },
            ],
        },
    )
    res = client.get("/admin/enrollment-orders", headers=AUTH)
    assert res.status_code == 200
    by_code = {item["order_code"]: item for item in res.json()["items"]}
    assert by_code["AVER-REV001"]["entitlement_revoked_at"] == revoked_at
    assert by_code["AVER-REV001"]["entitlement_revoke_reason"] == "Hoàn 1.500.000 đ ngày 14/01/2026, đơn AVER-REV001"
    assert by_code["AVER-ACT002"]["entitlement_revoked_at"] is None
    assert by_code["AVER-ACT002"]["entitlement_revoke_reason"] is None
    assert by_code["AVER-OPN003"]["entitlement_revoked_at"] is None
    assert by_code["AVER-OPN003"]["entitlement_revoke_reason"] is None
    # One batched window read (order_views) + one batched revocation read (_entitlement_revocations), NOT N+1.
    ent_reads = [t for t, op in state["db"].calls if t == "entitlements" and op == "select"]
    assert len(ent_reads) == 2
