"""1277 Phần A · ORDER-MAIL-MATRIX-1 (D-1673) — uncovered render & still_wanted cells.

Tests real ``learner_email.render``, ``learner_email.still_wanted``, and
``owner_order_digest.build_digest_email`` using the exact payload keys emitted
by migrations 384, 518, and 394. Zero product code edits, zero real e-mail
addresses (``@example.invalid`` only), zero network calls.

Cells already covered by existing test files are NOT duplicated here; see
``AVER-TIEN-DO/muc-cho-antigravity/1277-bang.md`` for the full matrix.
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import patch

import pytest

from services import course_expiry_mail
from services import enrollment_orders as eo
from services import learner_email
from services import owner_order_digest

VN = timezone(timedelta(hours=7))
ORDER_ID = "11111111-2222-3333-4444-555555555555"
ALERT_ID = "22222222-2222-3333-4444-555555555555"
ENT_ID = "33333333-2222-3333-4444-555555555555"
LEARNER = {"email": "learner@example.invalid", "display_name": "Lan"}


def _vn_iso(y: int, mo: int, d: int, h: int = 0, mi: int = 0, s: int = 0) -> str:
    return datetime(y, mo, d, h, mi, s, tzinfo=VN).astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


@pytest.fixture
def mail_env(monkeypatch):
    monkeypatch.setattr(learner_email.settings, "PUBLIC_SITE_URL", "https://staging.example.invalid")
    monkeypatch.setattr(learner_email.settings, "LEARNER_EMAIL_FROM", "no-reply@example.invalid")
    monkeypatch.setattr(learner_email.settings, "LEARNER_EMAIL_REPLY_TO", "support@example.invalid")
    monkeypatch.setattr(learner_email.settings, "SITE_CONTACT_EMAIL", "contact@example.invalid")
    monkeypatch.setattr(learner_email.settings, "SITE_CONTACT_PHONE", "0900 000 000")
    monkeypatch.setattr(learner_email.settings, "SITE_CONTACT_ZALO", "")
    monkeypatch.setattr(learner_email.settings, "SITE_CONTACT_REPLY_HOURS", "8:00–21:00")
    monkeypatch.setattr(learner_email.settings, "ENROLL_CONFIRM_SLA_TEXT", "trong 12 giờ làm việc")
    monkeypatch.setattr(eo.settings, "ENROLL_BANK_NAME", "VCB")
    monkeypatch.setattr(eo.settings, "ENROLL_BANK_ACCOUNT_NO", "000011112222")
    monkeypatch.setattr(eo.settings, "ENROLL_BANK_ACCOUNT_NAME", "AVER TEST")


class _FrozenDatetime(datetime):
    _fixed: datetime = datetime(2026, 1, 10, 0, 0, tzinfo=timezone.utc)

    @classmethod
    def now(cls, tz=None):
        return cls._fixed.astimezone(tz) if tz is not None else cls._fixed.replace(tzinfo=None)


def _with_now(monkeypatch, module, now_iso: str):
    dt = datetime.fromisoformat(now_iso.replace("Z", "+00:00"))
    cls = type("_Frozen", (_FrozenDatetime,), {"_fixed": dt})
    monkeypatch.setattr(module, "datetime", cls)


def test_order_confirmed_mig384_early_renewal_before_vs_after_starts_at(mail_env, monkeypatch):
    # Exact payload emitted by mig 384:1087 / mig 518:180 — notice NO confirmed_at key!
    mig_payload = {
        "order_id": ORDER_ID,
        "order_code": "AVER-RN1277",
        "product_title": "Writing 6.5",
        "starts_at": _vn_iso(2026, 1, 19, 23, 59, 59),  # +1s => 20/01/2026 00:00 VN
        "expires_at": _vn_iso(2026, 4, 20, 23, 59, 59),
        "ai_credits": 40,
        "product_slug": "writing-65",
    }

    # Sent BEFORE new term starts -> early-renewal wording.
    _with_now(monkeypatch, learner_email, _vn_iso(2026, 1, 12, 10, 0))
    early = learner_email.render("order_confirmed", mig_payload, LEARNER)
    assert "Đã xác nhận đăng ký kỳ mới" in early.subject
    assert "Kỳ mới bắt đầu ngày 20/01/2026, nối tiếp kỳ đang học." in early.text
    assert "40 lượt, dùng được từ 20/01/2026" in early.text
    assert "Học được tới: hết ngày 20/04/2026" in early.text
    assert "https://staging.example.invalid/course?product=writing-65" in early.text
    assert "https://staging.example.invalid/enroll/AVER-RN1277" in early.text

    # Sent AFTER new term starts -> falls back to datetime.now() because confirmed_at is absent
    # in mig 384/518 payload, switching to immediate-open wording (documented in 1277-bang.md).
    _with_now(monkeypatch, learner_email, _vn_iso(2026, 1, 21, 9, 0))
    delayed = learner_email.render("order_confirmed", mig_payload, LEARNER)
    assert delayed.subject == "Writing 6.5 đã mở · đơn đăng ký AVER-RN1277"
    assert "Writing 6.5 đã mở trên tài khoản của bạn." in delayed.text
    assert "nối tiếp kỳ đang học" not in delayed.text
    assert "đã cộng 40 lượt" in delayed.text


def test_order_confirmed_late_renewal_uses_open_wording(mail_env, monkeypatch):
    # Late renewal: starts_at == confirmed_at (immediate start).
    mig_payload = {
        "order_id": ORDER_ID,
        "order_code": "AVER-LT1277",
        "product_title": "Speaking 6.5",
        "starts_at": _vn_iso(2026, 1, 10, 10, 0),
        "expires_at": _vn_iso(2026, 4, 10, 23, 59, 59),
        "ai_credits": 20,
        "product_slug": "speaking-65",
    }
    _with_now(monkeypatch, learner_email, _vn_iso(2026, 1, 10, 10, 5))
    email = learner_email.render("order_confirmed", mig_payload, LEARNER)
    assert email.subject == "Speaking 6.5 đã mở · đơn đăng ký AVER-LT1277"
    assert "đã cộng 20 lượt" in email.text
    assert "nối tiếp kỳ đang học" not in email.text


def test_order_confirmed_zero_credits_and_same_day_credit_expiry_edge(mail_env, monkeypatch):
    _with_now(monkeypatch, learner_email, _vn_iso(2026, 1, 10, 10, 5))
    zero_payload = {
        "order_id": ORDER_ID,
        "order_code": "AVER-ZR1277",
        "product_title": "Reading Nền tảng",
        "starts_at": _vn_iso(2026, 1, 10, 10, 0),
        "expires_at": _vn_iso(2026, 4, 10, 23, 59, 59),
        "ai_credits": 0,
    }
    zero_mail = learner_email.render("order_confirmed", zero_payload, LEARNER)
    assert "khoá này không kèm lượt chấm AI" in zero_mail.text

    # Credits expire earlier on the SAME VN calendar day: current code compares VN dates only,
    # so the earlier hour is omitted (documented in 1277-bang.md).
    same_day_payload = {
        **zero_payload,
        "ai_credits": 15,
        "credits_expire_at": _vn_iso(2026, 4, 10, 12, 0),
    }
    same_day_mail = learner_email.render("order_confirmed", same_day_payload, LEARNER)
    assert "đã cộng 15 lượt" in same_day_mail.text
    assert "12:00" not in same_day_mail.text


def test_order_confirmed_still_wanted_currently_ignores_order_or_entitlement_state():
    # Current implementation returns True unconditionally for order_confirmed
    # (no DB re-read if revoked/cancelled between queue and send; documented in 1277-bang.md).
    row = {
        "template": "order_confirmed",
        "payload": {"order_id": ORDER_ID, "order_code": "AVER-RV1277"},
    }
    with patch.object(
        learner_email,
        "fetch_order_state",
        side_effect=AssertionError("order_confirmed does not re-read order state"),
    ):
        assert learner_email.still_wanted(row, datetime(2026, 1, 10, 5, 0, tzinfo=timezone.utc)) is True


def test_order_needs_info_underpaid_shows_exact_missing_amount_and_vn_deadline(mail_env):
    mig_payload = {
        "order_id": ORDER_ID,
        "order_code": "AVER-UP1277",
        "product_title": "Writing 6.5",
        "info_kind": "underpaid",
        "admin_message": "Bạn còn thiếu 300k nhé",
        "supplement_by": _vn_iso(2026, 1, 13, 18, 30),
        "tuition_vnd": 1_500_000,
        "received_vnd": 1_200_000,
    }
    email = learner_email.render("order_needs_info", mig_payload, LEARNER)
    assert "Đơn cần: 1.500.000 đ" in email.text
    assert "Đã nhận: 1.200.000 đ" in email.text
    assert "Còn thiếu: 300.000 đ" in email.text
    assert "Hạn bổ sung: 18:30, 13/01/2026" in email.text
    assert "Bạn còn thiếu 300k nhé" in email.text
    assert "https://staging.example.invalid/enroll/AVER-UP1277" in email.text
    assert "trả lời thư này để được hoàn khoản đã chuyển" in email.text


def test_order_pay_reminder_omits_site_contact_when_reply_to_unset(mail_env, monkeypatch):
    monkeypatch.setattr(learner_email.settings, "LEARNER_EMAIL_REPLY_TO", "")
    mig_payload = {
        "order_id": ORDER_ID,
        "order_code": "AVER-RM1277",
        "product_title": "Writing 6.5",
        "tuition_vnd": 1_500_000,
        "pay_by": _vn_iso(2026, 1, 12, 20, 15),
    }
    created = learner_email.render("order_created", mig_payload, LEARNER)
    reminder = learner_email.render("order_pay_reminder", mig_payload, LEARNER)
    # order_created uses order_ask_line (shows SITE_CONTACT_* even without reply_to).
    assert "contact@example.invalid" in created.text
    # order_pay_reminder uses reply_line only (omits SITE_CONTACT_* when reply_to empty).
    assert "contact@example.invalid" not in reminder.text
    assert "20:15, 12/01/2026" in reminder.text
    assert "1.500.000 đ" in reminder.text
    assert "https://staging.example.invalid/enroll/AVER-RM1277" in reminder.text


def test_course_expiring_same_day_different_hour_credits_omitted(mail_env, monkeypatch):
    _with_now(monkeypatch, learner_email, _vn_iso(2026, 1, 10, 9, 0))
    payload = course_expiry_mail.payload_for(
        {
            "id": ENT_ID,
            "expires_at": _vn_iso(2026, 1, 16, 23, 59, 59),
            "credits_expire_at": _vn_iso(2026, 1, 16, 12, 0),
        },
        {"slug": "writing-65", "title": "Writing 6.5"},
        "7d",
    )
    payload["renew_open"] = True
    email = learner_email.render("course_expiring", payload, LEARNER)
    assert "còn dưới 7 ngày" in email.subject
    assert "Học được tới: 23:59, 16/01/2026" in email.text
    assert "https://staging.example.invalid/courses/writing-65" in email.text
    # Same VN calendar date (16/01) hides the earlier 12:00 credits cutoff.
    assert "Lượt chấm AI của khoá dùng được tới" not in email.text


def test_course_open_alert_exact_mig394_payload(mail_env):
    mig_payload = {
        "alert_id": ALERT_ID,
        "product_slug": "ielts-speaking",
        "product_title": "Khoá IELTS Speaking",
        "unsubscribe_token": "tok-1277",
    }
    email = learner_email.render("course_open_alert", mig_payload, {"email": "waiter@example.invalid"})
    assert email.subject == "Khoá IELTS Speaking đã mở đăng ký"
    assert "Chào bạn," in email.text
    assert "https://staging.example.invalid/courses/ielts-speaking" in email.text
    assert "#bo-nhan=tok-1277" in email.text


def test_owner_order_digest_hardcodes_prod_url_and_no_pii():
    now = datetime(2026, 1, 10, 1, 30, tzinfo=timezone.utc)  # 08:30 VN
    counts = owner_order_digest.DigestCounts(
        reported_overdue=2,
        expired_late_reported=1,
        emails_stuck=None,
    )
    email = owner_order_digest.build_digest_email(now, counts)
    assert email.subject == "[Đơn] 3 việc chờ"
    assert "08:30 10/01/2026 giờ Việt Nam" in email.text
    assert "Đơn báo chuyển quá" in email.text and ": 2" in email.text
    assert "Đơn hết hạn báo chuyển trễ: 1" in email.text
    assert "Thư người mua bị kẹt: chưa đếm được" in email.text
    assert owner_order_digest.DIGEST_ADMIN_URL == "https://www.averlearning.com/admin/enrollments"
    assert "https://www.averlearning.com/admin/enrollments" in email.text
    assert "AVER-" not in email.text
    assert "@" not in email.text
