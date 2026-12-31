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


def _configure_contact(monkeypatch, *, reply_to: str, contact_email: str) -> None:
    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", "https://staging.example.invalid")
    monkeypatch.setattr(le.settings, "LEARNER_EMAIL_FROM", "no-reply@example.invalid")
    monkeypatch.setattr(le.settings, "LEARNER_EMAIL_REPLY_TO", reply_to)
    monkeypatch.setattr(le.settings, "SITE_CONTACT_EMAIL", contact_email)
    monkeypatch.setattr(le.settings, "SITE_CONTACT_PHONE", "")
    monkeypatch.setattr(le.settings, "SITE_CONTACT_ZALO", "")
    monkeypatch.setattr(le.settings, "SITE_CONTACT_REPLY_HOURS", "8:00–21:00")


@pytest.mark.parametrize("reply_to,contact_email", [
    ("reply@example.invalid", "contact@example.invalid"),
    ("reply@example.invalid", ""),
    ("", "contact@example.invalid"),
    ("", ""),
])
def test_order_pay_reminder_contact_matrix_2x2(monkeypatch, reply_to, contact_email):
    _configure_contact(monkeypatch, reply_to=reply_to, contact_email=contact_email)
    payload = {
        "order_id": "11111111-2222-3333-4444-555555555555",
        "order_code": "AVER-RM1282",
        "product_title": "Writing 6.5",
        "tuition_vnd": 1_500_000,
        "pay_by": (NOW + timedelta(hours=12)).isoformat(),
    }
    text = le.render("order_pay_reminder", payload, {"email": "hv@example.invalid"}).text
    if contact_email:
        assert f"Cần hỏi về đơn này: Email: {contact_email}" in text
        assert "trả lời thư này" not in text
    elif reply_to:
        assert "Cần hỏi: trả lời thư này" in text
    else:
        assert "trả lời thư này" not in text
        assert "Cần hỏi" not in text
    assert "\n\n\n" not in text


@pytest.mark.parametrize("info_kind", ["underpaid", "not_found", "other"])
@pytest.mark.parametrize("reply_to,contact_email", [
    ("reply@example.invalid", "contact@example.invalid"),
    ("reply@example.invalid", ""),
    ("", "contact@example.invalid"),
    ("", ""),
])
def test_order_needs_info_contact_matrix_2x2(monkeypatch, info_kind, reply_to, contact_email):
    _configure_contact(monkeypatch, reply_to=reply_to, contact_email=contact_email)
    payload = {
        "order_id": "11111111-2222-3333-4444-555555555555",
        "order_code": "AVER-NI1282",
        "product_title": "Writing 6.5",
        "info_kind": info_kind,
        "admin_message": "Kiểm tra lại giúp nhé",
        "supplement_by": (NOW + timedelta(hours=24)).isoformat(),
        "tuition_vnd": 1_500_000,
        "received_vnd": 1_200_000 if info_kind == "underpaid" else None,
    }
    text = le.render("order_needs_info", payload, {"email": "hv@example.invalid"}).text
    if reply_to:
        assert "trả lời thư này" in text
    else:
        assert "trả lời thư này" not in text
        if contact_email:
            assert f"Cần hỏi về đơn này: Email: {contact_email}" in text
            assert "bên dưới" in text
        else:
            assert "Cần hỏi hoặc gửi thông tin: mở trang đơn ở trên." in text
            # The order link sits below the to-do sentence, and the page has a text box, no upload.
            todo, link = text.index("trang đơn bên dưới"), text.index("Mở trang đơn đăng ký:")
            assert todo < link < text.index("trang đơn ở trên")
            assert "ảnh biên lai" not in text
    assert "\n\n\n" not in text


@pytest.mark.parametrize("ent_state", [
    {"status": "revoked", "revoked_at": NOW.isoformat()},
    {"status": "revoked", "revoked_at": None},
    {"status": "active", "revoked_at": NOW.isoformat()},
])
def test_order_confirmed_still_wanted_skips_revoked_entitlement(monkeypatch, ent_state):
    monkeypatch.setattr(le, "fetch_order_entitlement_state", lambda oid: ent_state)
    row = {
        "template": "order_confirmed",
        "payload": {"order_id": "11111111-2222-3333-4444-555555555555"},
    }
    assert le.still_wanted(row, NOW) is False


def test_order_confirmed_still_wanted_sends_future_early_renewal(monkeypatch):
    # Early renewal has starts_at in the future and is NOT revoked -> MUST send.
    monkeypatch.setattr(
        le,
        "fetch_order_entitlement_state",
        lambda oid: {"status": "active", "revoked_at": None, "starts_at": (NOW + timedelta(days=10)).isoformat()},
    )
    row = {
        "template": "order_confirmed",
        "payload": {
            "order_id": "11111111-2222-3333-4444-555555555555",
            "starts_at": (NOW + timedelta(days=10)).isoformat(),
        },
    }
    assert le.still_wanted(row, NOW) is True


def test_order_confirmed_still_wanted_propagates_read_error(monkeypatch):
    def boom(_oid: str):
        raise RuntimeError("entitlements 503")

    monkeypatch.setattr(le, "fetch_order_entitlement_state", boom)
    row = {
        "template": "order_confirmed",
        "payload": {"order_id": "11111111-2222-3333-4444-555555555555"},
    }
    with pytest.raises(RuntimeError, match="entitlements 503"):
        le.still_wanted(row, NOW)


def test_order_confirmed_still_wanted_missing_entitlement_sends_and_logs(monkeypatch, caplog):
    monkeypatch.setattr(le, "fetch_order_entitlement_state", lambda oid: None)
    row = {
        "template": "order_confirmed",
        "payload": {"order_id": "11111111-2222-3333-4444-555555555555"},
    }
    with caplog.at_level("WARNING", logger="services.learner_email"):
        assert le.still_wanted(row, NOW) is True
    assert any("missing entitlement" in rec.getMessage() for rec in caplog.records)
