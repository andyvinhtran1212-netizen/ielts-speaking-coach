"""Mục 616 (D-731): RENEW-ORDER-START-DATE-1 (Bản 1.1).

Covers:
- `enrollment_orders.fetch_entitlement_windows`, `order_view`, and `order_views`
  returning `entitlement_starts_at` (confirmed only, None otherwise);
- `order_confirmed` email across:
  1. first-time buyer (keeps original copy & subject),
  2. early renewal at `23:59:59.999999+07:00` (adds 1s -> `06/02/2027`,
     keeps "Đơn đăng ký <code> đã được xác nhận"),
  3. early renewal at non-midnight VN time (`15:30, ngày 04/02/2027`),
  4. payload missing `starts_at` (falls back to original copy),
  5. order confirmed after old term expired (`starts_at == confirmed_at`).
"""

from __future__ import annotations

from types import SimpleNamespace

from services import enrollment_orders as eo
from services import learner_email as le

USER = {"email": "hocvien@example.com", "display_name": "Lan"}
BASE_ORDER_PAYLOAD = {
    "order_code": "AVER-RENEW1",
    "product_title": "Writing 6.5",
    "product_slug": "writing-65",
    "tuition_vnd": 1200000,
    "ai_credits": 40,
    "confirmed_at": "2027-01-10T03:00:00Z",
    "expires_at": "2027-05-06T16:59:59.999999Z",
}


def test_order_views_returns_entitlement_starts_at_only_when_confirmed(monkeypatch):
    queries: list[str] = []

    class _FakeTable:
        def __init__(self, name: str):
            self.name = name

        def select(self, cols: str):
            queries.append(f"{self.name}:{cols}")
            return self

        def in_(self, _col, _vals):
            return self

        def execute(self):
            if self.name == "course_products":
                return SimpleNamespace(data=[{
                    "id": "p-1", "slug": "writing-65", "title": "Writing 6.5", "short_title": "W6.5",
                }])
            return SimpleNamespace(data=[{
                "id": "ent-1",
                "starts_at": "2027-02-05T16:59:59.999999Z",
                "expires_at": "2027-05-06T16:59:59.999999Z",
            }])

    monkeypatch.setattr(eo, "supabase_admin", SimpleNamespace(table=lambda n: _FakeTable(n)))
    cfg = eo.EnrollmentConfig(
        pay_hours=48, bank_bin="970436", bank_name="VCB", account_no="0123", account_name="AVER",
        vietqr_image_template="", renew_window_days=30, reminder_hours_before=12,
        reminder_min_age_hours=2, supplement_hours=24, carry_percent=50, carry_window_days=30,
    )
    orders = [
        {"order_code": "A-1", "status": "confirmed", "product_id": "p-1", "entitlement_id": "ent-1",
         "tuition_vnd": 1000000, "ai_credits": 40},
        {"order_code": "A-2", "status": "awaiting_transfer", "product_id": "p-1", "entitlement_id": "ent-1",
         "tuition_vnd": 1000000, "ai_credits": 40},
        {"order_code": "A-3", "status": "confirmed", "product_id": "p-1", "entitlement_id": None,
         "tuition_vnd": 1000000, "ai_credits": 40},
    ]
    views = eo.order_views(orders, cfg=cfg)
    assert views[0]["entitlement_starts_at"] == "2027-02-05T16:59:59.999999Z"
    assert views[0]["entitlement_expires_at"] == "2027-05-06T16:59:59.999999Z"
    assert views[1]["entitlement_starts_at"] is None
    assert views[1]["entitlement_expires_at"] is None
    assert views[2]["entitlement_starts_at"] is None
    assert "entitlements:id, starts_at, expires_at" in queries


def test_order_confirmed_email_first_time_and_missing_starts_at_keep_original_copy():
    first = le.render("order_confirmed", {
        **BASE_ORDER_PAYLOAD,
        "starts_at": BASE_ORDER_PAYLOAD["confirmed_at"],
    }, USER)
    assert first.subject == "Writing 6.5 đã mở · đơn đăng ký AVER-RENEW1"
    assert "Writing 6.5 đã mở trên tài khoản của bạn." in first.text
    assert "đã cộng 40 lượt" in first.text

    missing = le.render("order_confirmed", dict(BASE_ORDER_PAYLOAD), USER)
    assert missing.subject == first.subject
    assert "đã cộng 40 lượt" in missing.text

    after_expiry = le.render("order_confirmed", {
        **BASE_ORDER_PAYLOAD,
        "starts_at": "2027-01-10T03:00:00Z",
        "confirmed_at": "2027-01-10T03:00:00Z",
    }, USER)
    assert after_expiry.subject == first.subject


def test_order_confirmed_email_early_renewal_midnight_and_non_midnight_vn():
    # 23:59:59.999999+07:00 -> +1s -> 00:00 on 06/02/2027 (date only)
    early_midnight = le.render("order_confirmed", {
        **BASE_ORDER_PAYLOAD,
        "starts_at": "2027-02-05T23:59:59.999999+07:00",
    }, USER)
    assert early_midnight.subject == "Đã xác nhận đăng ký kỳ mới · Writing 6.5 · đơn AVER-RENEW1"
    assert "Đơn đăng ký AVER-RENEW1 đã được xác nhận." in early_midnight.text
    assert "Kỳ mới bắt đầu ngày 06/02/2027, nối tiếp kỳ đang học." in early_midnight.text
    assert "Lượt chấm AI: 40 lượt, dùng được từ 06/02/2027" in early_midnight.text
    assert "đã cộng 40 lượt" not in early_midnight.text

    # Non-midnight VN time -> includes HH:MM
    early_midday = le.render("order_confirmed", {
        **BASE_ORDER_PAYLOAD,
        "starts_at": "2027-02-04T15:30:00+07:00",
    }, USER)
    assert "Kỳ mới bắt đầu từ 15:30, ngày 04/02/2027, nối tiếp kỳ đang học." in early_midday.text
    assert "Lượt chấm AI: 40 lượt, dùng được từ 15:30, ngày 04/02/2027" in early_midday.text
