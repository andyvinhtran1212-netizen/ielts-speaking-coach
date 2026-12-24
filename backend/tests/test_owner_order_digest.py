"""OWNER-ORDER-DIGEST-1 (D-364 #6, D-489): owner pending-order digest tests."""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import logging

import pytest

from scripts import enrollment_sweep as sweep
from services import enrollment_order_counts as eoc
from services import owner_alerts
from services import owner_order_digest as digest


class _Res:
    def __init__(self, data, count=None):
        self.data = data
        self.count = len(data) if count is None else count


class _NotProxy:
    def __init__(self, query):
        self._q = query

    def is_(self, col, val):
        if str(val).lower() == "null":
            self._q._filters.append(lambda r: r.get(col) is not None)
        return self._q


class _Query:
    def __init__(self, db, table: str):
        self._db = db
        self._table = table
        self._filters = []
        self._orders = []
        self._range = None
        self._limit = None
        self._count = None
        self.not_ = _NotProxy(self)

    def select(self, _cols="*", count=None):
        self._count = count
        return self

    def eq(self, col, val):
        self._filters.append(lambda r: r.get(col) == val)
        return self

    def lt(self, col, val):
        self._filters.append(lambda r: r.get(col) is not None and str(r.get(col)) < str(val))
        return self

    def like(self, col, pattern):
        prefix = pattern.rstrip("%")
        self._filters.append(lambda r: str(r.get(col) or "").startswith(prefix))
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self._filters.append(lambda r: r.get(col) in allowed)
        return self

    def order(self, col, desc=False):
        self._orders.append((col, desc))
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._table in self._db.fail:
            raise RuntimeError(f"{self._table} down")
        rows = [r for r in self._db.tables.get(self._table, []) if all(f(r) for f in self._filters)]
        total = len(rows)
        for col, desc in reversed(self._orders):
            rows = sorted(rows, key=lambda r: str(r.get(col) or ""), reverse=desc)
        if self._range is not None:
            start, end = self._range
            rows = rows[start:end + 1]
        elif self._limit is not None:
            rows = rows[:self._limit]
        return _Res(rows, count=total if self._count == "exact" else None)


class _FakeDB:
    def __init__(self, tables: dict | None = None):
        self.tables = tables or {"enrollment_orders": [], "learner_email_outbox": [], "users": []}
        self.fail: set[str] = set()

    def table(self, name: str):
        return _Query(self, name)


_READY_CFG = owner_alerts.TransportConfig(api_key="re_test_key", recipients=("owner@example.com",), missing=())
_UNREADY_CFG = owner_alerts.TransportConfig(
    api_key="",
    recipients=(),
    missing=("OWNER_ALERT_EMAILS", "RESEND_API_KEY"),
)
_NOW_MORNING = datetime(2026, 12, 23, 1, 5, 0, tzinfo=timezone.utc)  # 08:05 VN
_NOW_AFTERNOON = datetime(2026, 12, 23, 10, 30, 0, tzinfo=timezone.utc)  # 17:30 VN


def _base_tables() -> dict:
    return {
        "users": [
            {"id": "u-real", "email": "buyer-secret@example.com", "display_name": "Nguyen Van Secret"},
            {"id": "u-test", "email": "qa@staging-e2e.averlearning.com", "display_name": "QA Bot"},
        ],
        "enrollment_orders": [
            # Eligible reported overdue (>6h)
            {"id": "o-1", "order_code": "AVER-SECRET-001", "user_id": "u-real", "status": "transfer_reported",
             "transfer_reported_at": "2026-12-22T18:00:00+00:00", "late_transfer_reported_at": None, "tuition_vnd": 1500000},
            # Recent reported (<6h) — NOT counted
            {"id": "o-2", "order_code": "AVER-RECENT-002", "user_id": "u-real", "status": "transfer_reported",
             "transfer_reported_at": "2026-12-22T22:00:00+00:00", "late_transfer_reported_at": None},
            # needs_info (>6h) — NOT counted by design
            {"id": "o-3", "order_code": "AVER-INFO-003", "user_id": "u-real", "status": "needs_info",
             "transfer_reported_at": "2026-12-22T12:00:00+00:00", "late_transfer_reported_at": None},
            # Test account reported overdue — EXCLUDED by hide_test=True
            {"id": "o-test-1", "order_code": "AVER-TEST-004", "user_id": "u-test", "status": "transfer_reported",
             "transfer_reported_at": "2026-12-22T12:00:00+00:00", "late_transfer_reported_at": None},
            # Expired + late transfer reported — COUNTED (1)
            {"id": "o-late", "order_code": "AVER-LATE-005", "user_id": "u-real", "status": "expired",
             "transfer_reported_at": None, "late_transfer_reported_at": "2026-12-22T20:00:00+00:00"},
            # Test expired late reported — EXCLUDED
            {"id": "o-late-test", "order_code": "AVER-LATE-TEST", "user_id": "u-test", "status": "expired",
             "transfer_reported_at": None, "late_transfer_reported_at": "2026-12-22T20:00:00+00:00"},
        ],
        "learner_email_outbox": [
            # Failed order email — COUNTED
            {"id": "m-fail", "dedupe_key": "order:o-1:received", "user_id": "u-real",
             "to_email": "buyer-secret@example.com", "status": "failed", "next_attempt_at": "2026-12-22T20:00:00+00:00"},
            # Pending past 30m backoff — COUNTED
            {"id": "m-pend-old", "dedupe_key": "order:o-1:rem", "user_id": "u-real",
             "to_email": "buyer-secret@example.com", "status": "pending", "next_attempt_at": "2026-12-23T00:00:00+00:00"},
            # Pending still within 30m backoff — NOT counted
            {"id": "m-pend-new", "dedupe_key": "order:o-2:rem", "user_id": "u-real",
             "to_email": "buyer-secret@example.com", "status": "pending", "next_attempt_at": "2026-12-23T01:00:00+00:00"},
            # skipped / no_longer_applies — NEVER counted in digest (D4)
            {"id": "m-skip-benign", "dedupe_key": "order:o-2:skip", "user_id": "u-real",
             "to_email": "buyer-secret@example.com", "status": "skipped", "last_error_code": "no_longer_applies"},
            # other skipped — NEVER counted in digest (D4), still counted in admin /counts
            {"id": "m-skip-other", "dedupe_key": "order:o-2:skip2", "user_id": "u-real",
             "to_email": "buyer-secret@example.com", "status": "skipped", "last_error_code": "suppressed"},
            # Test account failed email — EXCLUDED in digest
            {"id": "m-fail-test", "dedupe_key": "order:o-test-1:fail", "user_id": "u-test",
             "to_email": "qa@staging-e2e.averlearning.com", "status": "failed"},
            # Non-order email — NEVER counted
            {"id": "m-other", "dedupe_key": "course:expiring:1", "user_id": "u-real",
             "to_email": "buyer-secret@example.com", "status": "failed"},
        ],
    }


@pytest.mark.parametrize("iso_utc,expected", [
    ("2026-12-22T23:59:00+00:00", None),                   # 06:59 VN (date boundary!)
    ("2026-12-23T00:59:59+00:00", None),                   # 07:59:59 VN
    ("2026-12-23T01:00:00+00:00", ("2026-12-23", "sang")), # 08:00 VN
    ("2026-12-23T02:59:59+00:00", ("2026-12-23", "sang")), # 09:59:59 VN
    ("2026-12-23T03:00:00+00:00", None),                   # 10:00 VN
    ("2026-12-23T10:00:00+00:00", ("2026-12-23", "chieu")),# 17:00 VN
    ("2026-12-23T11:59:59+00:00", ("2026-12-23", "chieu")),# 18:59:59 VN
    ("2026-12-23T12:00:00+00:00", None),                   # 19:00 VN
    ("2026-12-22T23:30:00+00:00", None),                   # 06:30 VN next day
])
def test_digest_slot_windows_and_utc_day_boundary(iso_utc, expected):
    assert digest.digest_slot(datetime.fromisoformat(iso_utc)) == expected


def test_count_definitions_match_d4_and_preserve_admin_route_semantics():
    db = _FakeDB(_base_tables())
    assert eoc.count_reported_overdue(db, _NOW_MORNING, hide_test=True) == 1
    assert eoc.count_reported_overdue(db, _NOW_MORNING, hide_test=False) == 2
    assert eoc.count_expired_late_reported(db, hide_test=True) == 1
    assert eoc.count_expired_late_reported(db, hide_test=False) == 2
    # Digest excludes ALL skipped rows (D4) and test accounts: only m-fail + m-pend-old = 2.
    assert eoc.count_emails_stuck(db, _NOW_MORNING, include_skipped=False, hide_test=True) == 2
    # Admin /counts route keeps existing formula: failed(2) + (skipped_total(2) - benign(1)) + pending_old(1) = 4.
    assert eoc.count_emails_stuck(db, _NOW_MORNING, include_skipped=True, hide_test=False) == 4


def test_send_if_due_sends_counts_only_no_pii_and_exact_idempotency_key(caplog):
    db = _FakeDB(_base_tables())
    sent = []

    async def fake_send(email, *, config, idempotency_key):
        sent.append((email, config, idempotency_key))
        return owner_alerts.SendResult(True)

    with caplog.at_level(logging.INFO):
        out = asyncio.run(digest.send_if_due(db, now=_NOW_MORNING, config=_READY_CFG, sender=fake_send))

    assert out == "sent"
    assert len(sent) == 1
    email, cfg, key = sent[0]
    assert cfg is _READY_CFG
    assert key == "enrollment-digest-2026-12-23-sang"
    assert email.subject == "[Đơn] 4 việc chờ"
    assert "https://www.averlearning.com/admin/enrollments" in email.text
    assert "- Đơn báo chuyển quá 6 giờ: 1" in email.text
    assert "- Đơn hết hạn báo chuyển trễ: 1" in email.text
    assert "- Thư người mua bị kẹt: 2" in email.text
    for forbidden in ("buyer-secret@example.com", "Nguyen Van Secret", "AVER-SECRET-001", "1500000", "AVER-LATE-005"):
        assert forbidden not in email.text
        assert forbidden not in email.subject
        assert forbidden not in caplog.text


def test_zero_pending_work_does_not_send():
    db = _FakeDB({"enrollment_orders": [], "learner_email_outbox": [], "users": []})
    called = []

    async def fake_send(*args, **kwargs):
        called.append(1)
        return owner_alerts.SendResult(True)

    out = asyncio.run(digest.send_if_due(db, now=_NOW_AFTERNOON, config=_READY_CFG, sender=fake_send))
    assert out == "empty"
    assert called == []


def test_no_mail_and_unconfigured_transport_skip_quietly(caplog):
    db = _FakeDB(_base_tables())
    called = []

    async def fake_send(*args, **kwargs):
        called.append(1)
        return owner_alerts.SendResult(True)

    with caplog.at_level(logging.INFO):
        assert asyncio.run(digest.send_if_due(db, now=_NOW_MORNING, no_mail=True, config=_READY_CFG, sender=fake_send)) == "no_mail"
        assert asyncio.run(digest.send_if_due(db, now=_NOW_MORNING, config=_UNREADY_CFG, sender=fake_send)) == "unconfigured"

    assert called == []
    assert "owner_alert_unconfigured" in caplog.text


@pytest.mark.parametrize("error,expected_status,expected_level", [
    ("http_409:invalid_idempotent_request", "already_sent", logging.INFO),
    ("http_409:concurrent_idempotent_requests", "concurrent_in_flight", logging.INFO),
    ("http_502:bad_gateway", "send_failed", logging.ERROR),
    ("timeout", "send_failed", logging.ERROR),
])
def test_409_variants_and_transport_errors_handled_without_raising(error, expected_status, expected_level, caplog):
    db = _FakeDB(_base_tables())

    async def fake_send(email, *, config, idempotency_key):
        return owner_alerts.SendResult(False, error)

    with caplog.at_level(logging.INFO):
        status = asyncio.run(digest.send_if_due(db, now=_NOW_AFTERNOON, config=_READY_CFG, sender=fake_send))
    assert status == expected_status
    assert any(rec.levelno == expected_level for rec in caplog.records)


def test_single_count_failure_still_sends_with_unknown_label():
    db = _FakeDB(_base_tables())
    db.fail.add("learner_email_outbox")
    sent = []

    async def fake_send(email, *, config, idempotency_key):
        sent.append(email)
        return owner_alerts.SendResult(True)

    status = asyncio.run(digest.send_if_due(db, now=_NOW_MORNING, config=_READY_CFG, sender=fake_send))
    assert status == "sent"
    assert len(sent) == 1
    assert "- Thư người mua bị kẹt: chưa đếm được" in sent[0].text
    assert "- Đơn báo chuyển quá 6 giờ: 1" in sent[0].text


def test_digest_failure_never_breaks_enrollment_sweep_steps_1_to_8(monkeypatch):
    from services import course_expiry_mail, enrollment_orders as eo, learner_email
    from tests._commerce_fake_db import FakeDB as SweepFakeDB

    fake = SweepFakeDB(handlers={
        "fn_enrollment_orders_expire": lambda p: {"expired": 1},
        "fn_enrollment_order_pay_reminders": lambda p: {"queued": 0},
        "fn_credit_expire_reservations": lambda p: {"expired": 0},
        "fn_credit_expire_entitlements": lambda p: {"closed": 0, "carried": 0, "carry_expired": 0},
        "fn_course_open_alerts_enqueue": lambda p: 0,
    })
    monkeypatch.setattr(eo, "supabase_admin", fake)
    monkeypatch.setattr(course_expiry_mail, "supabase_admin", fake)

    async def ok_dispatch(limit=50, **kw):
        return learner_email.DispatchSummary()

    monkeypatch.setattr(learner_email, "dispatch_due", ok_dispatch)

    def boom_digest(*, no_mail=False):
        raise RuntimeError("digest exploded")

    monkeypatch.setattr(sweep, "send_owner_digest", boom_digest)
    assert sweep.run() == 0
    assert len(fake.rpcs) == 5
