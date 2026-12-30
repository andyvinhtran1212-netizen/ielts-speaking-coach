"""COURSEACCESS-0055 G04-T04 — services/learner_email.py (plan 5.11).

Rendering of the four order letters, and the outbox dispatcher against a fake
Resend (``httpx.MockTransport`` through ``send_via_resend``'s ``client``)."""

from __future__ import annotations

import asyncio
import json
import logging
import re
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from services import enrollment_orders as eo
from services import learner_email as le
from tests._commerce_fake_db import FakeDB

NOW = datetime(2026, 11, 16, 14, 14, tzinfo=timezone.utc)  # 21:14 in Vietnam
USER = {"id": "u1", "email": "minhanh@example.com", "display_name": "Minh Anh"}
ORDER_ID = "0b7f0000-0000-0000-0000-000000000001"
BASE = {"order_id": ORDER_ID, "order_code": "AVER-7K2QXM", "product_title": "Khoá Writing for IELTS",
        "tuition_vnd": 1990000, "pay_by": (NOW + timedelta(hours=48)).isoformat()}
PAYLOADS = {
    "order_created": BASE,
    "order_pay_reminder": BASE,
    "order_needs_info": {**BASE, "info_kind": "underpaid", "received_vnd": 1500000,
                         "admin_message": "Bạn chuyển thiếu 490.000 đ, chuyển thêm giúp nhé.\nCảm ơn bạn.",
                         "supplement_by": (NOW + timedelta(hours=72)).isoformat()},
    "order_confirmed": {**BASE, "starts_at": NOW.isoformat(), "expires_at": (NOW + timedelta(days=180)).isoformat(),
                        "ai_credits": 40},
}
# Words the letters must never use (tasks.md G04-T04), with word boundaries so
# "xem", "giá trị" or "thêm" do not count.
FORBIDDEN = re.compile(r"\b(mua|bán|giá|đơn hàng|thầy|giảng viên|em)\b", re.IGNORECASE)
FORBIDDEN_EXCEPTIONS = ("giá trị",)


@pytest.fixture(autouse=True)
def config(monkeypatch):
    s = le.settings
    for name, value in (("LEARNER_EMAIL_FROM", "hocvien@averlearning.com"), ("LEARNER_EMAIL_REPLY_TO", ""),
                        ("PUBLIC_SITE_URL", "https://www.averlearning.com/"), ("ENROLLMENT_PAY_HOURS", 48),
                        ("ENROLL_BANK_BIN", "970436"), ("ENROLL_BANK_NAME", "Vietcombank"),
                        ("ENROLL_BANK_ACCOUNT_NO", "0123456789"), ("ENROLL_BANK_ACCOUNT_NAME", "CONG TY AVER"),
                        ("ENROLL_CONFIRM_SLA_TEXT", ""), ("SITE_CONTACT_REPLY_HOURS", ""),
                        ("SITE_CONTACT_EMAIL", ""), ("SITE_CONTACT_PHONE", ""), ("SITE_CONTACT_ZALO", "")):
        monkeypatch.setattr(s, name, value)
    monkeypatch.setenv("RESEND_API_KEY", "re_test_key")


# ── Rendering ────────────────────────────────────────────────────────────────


@pytest.mark.parametrize("template", list(PAYLOADS))
def test_every_order_letter_renders_clean_vietnamese(template):
    email = le.render(template, PAYLOADS[template], USER)
    text = email.subject + "\n" + email.text
    assert "AVER-7K2QXM" in email.subject
    assert email.text.startswith("Chào Minh Anh,")
    assert "https://www.averlearning.com/enroll/AVER-7K2QXM" in email.text
    assert "XXX" not in text and "{" not in text and "}" not in text
    assert "thư bắt buộc, không tắt được" in email.text
    assert email.html is None  # no .html yet (G05-T14)
    stripped = text
    for allowed in FORBIDDEN_EXCEPTIONS:
        stripped = stripped.replace(allowed, "")
    assert FORBIDDEN.search(stripped) is None, FORBIDDEN.search(stripped)
    assert "token" not in text.lower() and "đăng nhập tại" not in text  # no sign-in link


def test_created_letter_has_the_transfer_details_in_vietnam_time():
    text = le.render("order_created", BASE, USER).text
    assert "Học phí: 1.990.000 đ" in text
    assert "Ngân hàng: Vietcombank" in text and "Số tài khoản: 0123456789" in text
    assert "Chủ tài khoản: CONG TY AVER" in text
    assert "Nội dung chuyển khoản: AVER-7K2QXM" in text
    assert "Chuyển trước: 21:14, 18/11/2026" in text


def test_needs_info_keeps_the_admin_message_verbatim_and_the_deadline():
    text = le.render("order_needs_info", PAYLOADS["order_needs_info"], USER).text
    assert "Bạn chuyển thiếu 490.000 đ, chuyển thêm giúp nhé.\nCảm ơn bạn." in text
    assert "Hạn bổ sung: 21:14, 19/11/2026" in text
    assert "Đơn cần: 1.990.000 đ" in text and "Đã nhận: 1.500.000 đ" in text and "Còn thiếu: 490.000 đ" in text
    not_found = le.render("order_needs_info", {**PAYLOADS["order_needs_info"], "info_kind": "not_found",
                                               "received_vnd": None, "admin_message": ""}, USER).text
    assert "Bạn không cần chuyển lại" in not_found and "Lời nhắn" not in not_found


def _needs_info_text(**over):
    return le.render("order_needs_info", {**PAYLOADS["order_needs_info"], **over}, USER).text


def test_underpaid_letter_says_where_to_send_the_missing_part():
    # ORDER-UNDERPAID-NO-ACCOUNT-1 (item 1041), under the "Bạn cần làm gì" sentence and above the admin's words.
    text = _needs_info_text()
    block = ("\n\nNgân hàng: Vietcombank\nSố tài khoản: 0123456789\nChủ tài khoản: CONG TY AVER\n"
             "Số tiền còn thiếu: 490.000 đ\nNội dung: AVER-7K2QXM\n\nLời nhắn của admin:\n")
    assert text.count(block) == 1
    assert text.index("Bạn cần làm gì") < text.index(block)
    assert "\n\n\n" not in text
    assert "Nội dung: AVER-7K2QXM\n\n" in _needs_info_text(admin_message="")


@pytest.mark.parametrize("message", ["Bạn xem lại giúp nhé.", ""])
@pytest.mark.parametrize("over", [
    {"info_kind": "not_found"}, {"info_kind": "other"}, {"received_vnd": None}, {"tuition_vnd": None},
])
def test_other_needs_info_letters_do_not_change_with_the_bank_settings(monkeypatch, over, message):
    with_account = _needs_info_text(**over, admin_message=message)
    monkeypatch.setattr(le.settings, "ENROLL_BANK_ACCOUNT_NO", "")
    monkeypatch.setattr(le.settings, "ENROLL_BANK_NAME", "")
    assert with_account == _needs_info_text(**over, admin_message=message)
    assert "Số tài khoản" not in with_account and "Số tiền còn thiếu" not in with_account


@pytest.mark.parametrize("message", ["Bạn xem lại giúp nhé.", ""])
def test_underpaid_letter_without_an_account_number_names_no_bank(monkeypatch, message):
    monkeypatch.setattr(le.settings, "ENROLL_BANK_ACCOUNT_NO", "  ")
    text = _needs_info_text(admin_message=message)
    assert "Ngân hàng" not in text and "Chủ tài khoản" not in text and "Số tiền còn thiếu" not in text
    assert "Còn thiếu: 490.000 đ" in text and "\n\n\n" not in text


def test_confirmed_letter_and_greeting_without_a_name():
    email = le.render("order_confirmed", PAYLOADS["order_confirmed"], {"email": "a@example.com"})
    assert email.text.startswith("Chào bạn,")
    assert "hết ngày 15/05/2027" in email.text and "đã cộng 40 lượt" in email.text


def test_no_site_url_drops_the_link_line_but_still_renders(monkeypatch):
    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", "")
    text = le.render("order_created", BASE, USER).text
    assert "/enroll/" not in text and "\n\n\n" not in text


# ── ORDER-EMAILS-SLA-CONTACT-1 (mục 328) ─────────────────────────────────────

SLA_SENTENCE = "Khoá mở sau khi chúng tôi nhận được học phí và đối chiếu xong."
ASK_LETTERS = ("order_created", "order_confirmed", "order_pay_reminder")


def _set(monkeypatch, *, sla="", hours="", reply_to=""):
    monkeypatch.setattr(le.settings, "ENROLL_CONFIRM_SLA_TEXT", sla)
    monkeypatch.setattr(le.settings, "SITE_CONTACT_REPLY_HOURS", hours)
    monkeypatch.setattr(le.settings, "LEARNER_EMAIL_REPLY_TO", reply_to)


def _lines(text):
    return [line for line in text.split("\n") if line.strip()]


@pytest.mark.parametrize("template", list(PAYLOADS))
@pytest.mark.parametrize("sla", ["", "  2 giờ làm việc  "])
@pytest.mark.parametrize("hours", ["", " 8:00–22:00 "])
@pytest.mark.parametrize("reply_to", ["", "hotro@averlearning.com"])
@pytest.mark.parametrize("site_url", ["", "https://www.averlearning.com/"])
def test_order_letters_render_with_or_without_the_new_settings(monkeypatch, template, sla, hours, reply_to,
                                                               site_url):
    _set(monkeypatch, sla=sla, hours=hours, reply_to=reply_to)
    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", site_url)
    email = le.render(template, PAYLOADS[template], USER)
    text = email.subject + "\n" + email.text
    assert "{" not in text and "}" not in text and "()" not in text
    assert "\n\n\n" not in email.text
    assert "trong trong" not in text


def test_created_letter_says_the_confirm_time_right_after_the_opening_sentence(monkeypatch):
    _set(monkeypatch, sla="  2 giờ làm việc (8:00–22:00)  ")
    lines = _lines(le.render("order_created", BASE, USER).text)
    at = lines.index("Bạn vừa tạo đơn đăng ký Khoá Writing for IELTS. " + SLA_SENTENCE)
    assert lines[at + 1] == "Thời gian xác nhận: 2 giờ làm việc (8:00–22:00)."
    assert sum("Thời gian xác nhận" in line for line in lines) == 1


@pytest.mark.parametrize("sla", ["", "   "])
def test_no_confirm_time_without_the_setting(monkeypatch, sla):
    _set(monkeypatch, sla=sla)
    text = le.render("order_created", BASE, USER).text
    assert "Thời gian xác nhận" not in text
    lines = _lines(text)
    at = lines.index("Bạn vừa tạo đơn đăng ký Khoá Writing for IELTS. " + SLA_SENTENCE)
    assert lines[at + 1].startswith("Học phí:")


@pytest.mark.parametrize("template", ASK_LETTERS)
@pytest.mark.parametrize(("hours", "expected"), [
    (" 8:00–22:00 hằng ngày ", "Cần hỏi: trả lời thư này (8:00–22:00 hằng ngày)."),
    ("", "Cần hỏi: trả lời thư này."),
    ("   ", "Cần hỏi: trả lời thư này."),
])
def test_ask_line_sits_right_before_the_signature(monkeypatch, template, hours, expected):
    _set(monkeypatch, hours=hours, reply_to="hotro@averlearning.com")
    lines = _lines(le.render(template, PAYLOADS[template], USER).text)
    sign = lines.index("Aver Learning")
    assert lines[sign - 1] == expected
    assert sum(line.startswith("Cần hỏi") for line in lines) == 1


@pytest.mark.parametrize("template", ASK_LETTERS)
def test_no_ask_line_when_replies_reach_nobody(monkeypatch, template):
    # Without LEARNER_EMAIL_REPLY_TO a reply lands on the sending address.
    _set(monkeypatch, hours="8:00–22:00", reply_to="")
    text = le.render(template, PAYLOADS[template], USER).text
    assert "Cần hỏi" not in text


@pytest.mark.parametrize("reply_to,expected", [
    ("", "Cần hỏi hoặc gửi thông tin: mở trang đơn ở trên."),
    ("hotro@averlearning.com", "Cần hỏi: trả lời thư này."),
])
def test_needs_info_keeps_its_own_ask_line(monkeypatch, reply_to, expected):
    _set(monkeypatch, sla="2 giờ", hours="8:00–22:00", reply_to=reply_to)
    lines = _lines(le.render("order_needs_info", PAYLOADS["order_needs_info"], USER).text)
    assert [line for line in lines if line.startswith("Cần hỏi")] == [expected]
    assert lines[lines.index("Aver Learning") - 1] == expected
    assert not any("Thời gian xác nhận" in line for line in lines)


def test_reminder_no_longer_says_the_order_reopens_by_itself():
    text = le.render("order_pay_reminder", BASE, USER).text
    assert "tự mở lại" not in text
    assert ("Đừng chuyển lại; khi chúng tôi đối chiếu thấy khoản chuyển khớp mã đơn, đơn mở lại và khoá mở; "
            "có thể chậm hơn một chút.") in text


@pytest.mark.parametrize("template", ["account_deletion_requested", "account_erased", "account_export_ready",
                                      "course_open_alert"])
def test_other_letters_still_render_with_the_new_fields(monkeypatch, template):
    _set(monkeypatch, sla="2 giờ", hours="8:00–22:00", reply_to="hotro@averlearning.com")
    payload = {"product_slug": "writing", "product_title": "Writing", "unsubscribe_token": "t",
               "erase_after": NOW.isoformat(), "expires_at": NOW.isoformat()}
    email = le.render(template, payload, USER)
    assert "{" not in email.text and "}" not in email.text
    assert "Thời gian xác nhận" not in email.text


def test_missing_template_raises():
    with pytest.raises(le.TemplateMissing):
        le.render("staff_notice", {}, USER)
    with pytest.raises(le.TemplateMissing):
        le.render("../secrets", {}, USER)


# ── Dispatch ─────────────────────────────────────────────────────────────────


def _row(rid, template="order_created", payload=None, attempts=0, user_id="u1", to_email=None):
    return {"id": rid, "user_id": user_id, "to_email": to_email, "template": template,
            "dedupe_key": f"k:{rid}", "payload": payload or BASE, "status": "pending", "attempts": attempts,
            "next_attempt_at": (NOW - timedelta(minutes=1)).isoformat(), "sent_at": None, "last_error_code": None}


@pytest.fixture
def world(monkeypatch):
    db = FakeDB(tables={
        "learner_email_outbox": [],
        "users": [dict(USER)],
        "enrollment_orders": [{"id": ORDER_ID, "status": "awaiting_transfer",
                               "pay_by": (NOW + timedelta(hours=10)).isoformat()}],
        "course_products": [],
    })
    monkeypatch.setattr(le, "supabase_admin", db)
    sent = []
    state = {"status": 200}

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append({"headers": dict(request.headers), "body": json.loads(request.content)})
        return httpx.Response(state["status"], json={"id": "re_1"} if state["status"] == 200 else {"name": "boom"})

    def dispatch(**kw):
        client = httpx.AsyncClient(transport=httpx.MockTransport(handler))

        async def go():
            try:
                return await le.dispatch_due(50, client=client, now=NOW, **kw)
            finally:
                await client.aclose()
        return asyncio.run(go())

    return {"db": db, "sent": sent, "state": state, "dispatch": dispatch,
            "outbox": db.tables["learner_email_outbox"]}


def test_sends_one_letter_to_the_learner_with_the_row_id_as_idempotency_key(world):
    world["outbox"].append(_row("r1"))
    summary = world["dispatch"]()
    assert (summary.sent, summary.failed) == (1, 0)
    (req,) = world["sent"]
    assert req["body"]["from"] == "Aver Learning <hocvien@averlearning.com>"
    assert req["body"]["to"] == ["minhanh@example.com"]
    assert req["headers"]["idempotency-key"] == "r1"
    assert "html" not in req["body"] and "reply_to" not in req["body"]
    row = world["outbox"][0]
    assert (row["status"], row["attempts"]) == ("sent", 1) and row["sent_at"]


def test_reply_to_is_set_when_configured(world, monkeypatch):
    monkeypatch.setattr(le.settings, "LEARNER_EMAIL_REPLY_TO", "hotro@averlearning.com")
    world["outbox"].append(_row("r1"))
    world["dispatch"]()
    assert world["sent"][0]["body"]["reply_to"] == "hotro@averlearning.com"


def test_changed_email_between_queue_and_send_goes_to_the_new_address(world):
    world["outbox"].append(_row("r1"))
    world["db"].tables["users"][0]["email"] = "moi@example.com"
    world["dispatch"]()
    assert world["sent"][0]["body"]["to"] == ["moi@example.com"]


def test_resend_500_keeps_the_row_pending_with_a_300s_backoff(world):
    world["outbox"].append(_row("r1"))
    world["state"]["status"] = 500
    summary = world["dispatch"]()
    row = world["outbox"][0]
    assert summary.retry == 1
    assert (row["status"], row["attempts"], row["last_error_code"]) == ("pending", 1, "http_500:boom")
    assert datetime.fromisoformat(row["next_attempt_at"]) == NOW + timedelta(seconds=300)


def test_fifth_failed_attempt_fails_the_row(world):
    world["outbox"].append(_row("r1", attempts=4))
    world["state"]["status"] = 500
    world["dispatch"]()
    row = world["outbox"][0]
    assert (row["status"], row["attempts"]) == ("failed", 5)


def test_missing_template_fails_that_row_and_the_others_still_go(world):
    world["outbox"].extend([_row("r1", template="staff_notice"), _row("r2")])
    summary = world["dispatch"]()
    by_id = {r["id"]: r for r in world["outbox"]}
    assert (by_id["r1"]["status"], by_id["r1"]["last_error_code"]) == ("failed", "template_missing")
    assert by_id["r2"]["status"] == "sent" and summary.sent == 1 and len(world["sent"]) == 1


def test_reminder_is_skipped_once_the_order_moved_on(world):
    world["outbox"].append(_row("r1", template="order_pay_reminder"))
    world["db"].tables["enrollment_orders"][0]["status"] = "transfer_reported"
    world["dispatch"]()
    assert world["outbox"][0]["status"] == "skipped" and world["sent"] == []


def test_reminder_is_skipped_after_pay_by(world):
    world["outbox"].append(_row("r1", template="order_pay_reminder"))
    world["db"].tables["enrollment_orders"][0]["pay_by"] = (NOW - timedelta(minutes=5)).isoformat()
    world["dispatch"]()
    assert world["outbox"][0]["status"] == "skipped"


def test_reminder_still_due_is_sent(world):
    world["outbox"].append(_row("r1", template="order_pay_reminder"))
    world["dispatch"]()
    assert world["outbox"][0]["status"] == "sent"


def test_no_sender_address_skips_rows(world, monkeypatch):
    monkeypatch.setattr(le.settings, "LEARNER_EMAIL_FROM", "")
    world["outbox"].append(_row("r1"))
    summary = world["dispatch"]()
    assert summary.skipped == 1 and world["outbox"][0]["status"] == "skipped" and world["sent"] == []


def test_missing_api_key_leaves_rows_pending_and_names_the_variable(world, monkeypatch, caplog):
    monkeypatch.delenv("RESEND_API_KEY")
    world["outbox"].append(_row("r1"))
    with caplog.at_level(logging.WARNING, logger="services.learner_email"):
        summary = world["dispatch"]()
    assert not summary.ok and summary.unconfigured == ("RESEND_API_KEY",)
    assert world["outbox"][0]["status"] == "pending" and world["outbox"][0]["attempts"] == 0
    assert "learner_email_transport_unconfigured missing=RESEND_API_KEY" in caplog.text
    assert "re_test_key" not in caplog.text


def test_a_row_claimed_by_another_run_is_not_sent(world, monkeypatch):
    world["outbox"].append(_row("r1"))
    real_claim = le.claim

    def racing(row, now):
        world["outbox"][0]["attempts"] = 1  # the other sweep claimed it first
        return real_claim(row, now)

    monkeypatch.setattr(le, "claim", racing)
    summary = world["dispatch"]()
    assert summary.lost == 1 and world["sent"] == []


def test_a_row_already_at_five_attempts_fails_without_a_sixth_and_the_batch_still_sends(world):
    # Migration 383: CHECK (attempts BETWEEN 0 AND 5). A row left pending at 5
    # (crash after its last claim, or a read failure on it) is closed as
    # failed without a new attempt; the next row of the batch still goes out.
    world["outbox"].extend([_row("r5", attempts=le.MAX_ATTEMPTS), _row("r1")])
    summary = world["dispatch"]()
    assert (summary.failed, summary.sent) == (1, 1)
    exhausted, ok = world["outbox"]
    assert (exhausted["status"], exhausted["attempts"], exhausted["last_error_code"]) == \
        ("failed", le.MAX_ATTEMPTS, "attempts_exhausted")
    assert ok["status"] == "sent" and [r["body"]["to"] for r in world["sent"]] == [["minhanh@example.com"]]


def test_a_failing_claim_write_does_not_stop_the_batch(world, monkeypatch):
    world["outbox"].extend([_row("r1"), _row("r2")])
    real_claim = le.claim

    def flaky(row, now):
        if row["id"] == "r1":
            raise RuntimeError("PostgREST 500")
        return real_claim(row, now)

    monkeypatch.setattr(le, "claim", flaky)
    summary = world["dispatch"]()
    assert (summary.retry, summary.sent) == (1, 1)
    assert [r["status"] for r in world["outbox"]] == ["pending", "sent"]


def test_no_sender_address_does_not_spend_an_attempt(world, monkeypatch):
    monkeypatch.setattr(le.settings, "LEARNER_EMAIL_FROM", "")
    world["outbox"].append(_row("r5", attempts=le.MAX_ATTEMPTS))
    assert world["dispatch"]().skipped == 1
    assert (world["outbox"][0]["status"], world["outbox"][0]["attempts"]) == ("skipped", le.MAX_ATTEMPTS)


def test_not_due_rows_wait(world):
    row = _row("r1")
    row["next_attempt_at"] = (NOW + timedelta(minutes=5)).isoformat()
    world["outbox"].append(row)
    assert world["dispatch"]().due == 0


def test_send_direct_uses_the_same_transport_and_one_recipient(monkeypatch):
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await le.send_direct("order_created", "khach@example.com", BASE, client=client,
                                        idempotency_key="direct-1")

    assert asyncio.run(go()).ok
    assert seen[0]["to"] == ["khach@example.com"] and seen[0]["from"].endswith("<hocvien@averlearning.com>")


def test_owner_alert_request_is_unchanged_by_the_new_parameters():
    """The owner alerts keep their sender, recipients and no html key."""
    from services import owner_alerts

    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(200, json={})

    config = owner_alerts.TransportConfig(recipients=("owner@example.com",), api_key="k", missing=())

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await owner_alerts.send_via_resend(owner_alerts.Email("s", "t"), config=config,
                                                      idempotency_key="x", client=client)

    assert asyncio.run(go()).ok
    assert seen[0] == {"from": "alerts@averlearning.com", "to": ["owner@example.com"], "subject": "s", "text": "t"}


def test_enrollment_config_reports_what_is_missing(monkeypatch):
    monkeypatch.setattr(eo.settings, "ENROLLMENT_PAY_HOURS", 0)
    monkeypatch.setattr(eo.settings, "ENROLL_BANK_ACCOUNT_NO", "")
    cfg = eo.enrollment_config()
    assert not cfg.ready and set(cfg.missing) == {"ENROLLMENT_PAY_HOURS", "ENROLL_BANK_ACCOUNT_NO"}


@pytest.mark.parametrize(
    ("raw_url", "expected"),
    [
        ("", "missing"),
        ("   /  ", "missing"),
        ("www.averlearning.com", "invalid"),
        ("http://www.averlearning.com", "invalid"),
        ("https://www.averlearning.com/", None),
    ],
)
def test_site_url_problem_classifies_missing_invalid_and_valid(monkeypatch, raw_url, expected):
    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", raw_url)
    assert le.site_url_problem() == expected
    assert "PUBLIC_SITE_URL" not in le.transport().missing


@pytest.mark.parametrize(
    ("raw_url", "expected_log"),
    [
        ("", "learner_email_site_url_missing"),
        ("www.averlearning.com", "learner_email_site_url_invalid"),
        ("http://www.averlearning.com", "learner_email_site_url_invalid"),
    ],
)
def test_dispatch_due_warns_without_blocking_or_logging_pii(world, monkeypatch, caplog, raw_url, expected_log):
    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", raw_url)
    world["outbox"].extend([_row("r1"), _row("r2")])

    with caplog.at_level(logging.WARNING, logger=le.logger.name):
        summary = world["dispatch"]()

    assert summary.ok and summary.sent == 2
    assert len(world["sent"]) == 2
    warnings = [rec.getMessage() for rec in caplog.records if "learner_email_site_url_" in rec.getMessage()]
    assert warnings == [expected_log]
    joined = "\n".join(rec.getMessage() for rec in caplog.records)
    assert USER["email"] not in joined
    if raw_url.strip():
        assert raw_url.strip() not in joined


def test_dispatch_due_no_site_url_warning_when_valid_with_trailing_slash_or_no_due(world, monkeypatch, caplog):
    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", "https://www.averlearning.com/")
    world["outbox"].append(_row("r1"))

    with caplog.at_level(logging.WARNING, logger=le.logger.name):
        summary = world["dispatch"]()

    assert summary.ok and summary.sent == 1
    assert "https://www.averlearning.com/enroll/AVER-7K2QXM" in world["sent"][0]["body"]["text"]
    assert "//enroll/" not in world["sent"][0]["body"]["text"]
    assert not any("learner_email_site_url_" in rec.getMessage() for rec in caplog.records)

    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", "")
    world["outbox"].clear()
    with caplog.at_level(logging.WARNING, logger=le.logger.name):
        empty_summary = world["dispatch"]()

    assert empty_summary.due == 0
    assert not any("learner_email_site_url_" in rec.getMessage() for rec in caplog.records)


def test_send_direct_warns_after_config_missing_without_pii(monkeypatch, caplog):
    monkeypatch.setattr(le.settings, "PUBLIC_SITE_URL", "")

    def handler(request):
        return httpx.Response(200, json={})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await le.send_direct("order_created", "khach@example.com", BASE, client=client,
                                        idempotency_key="direct-warn")

    with caplog.at_level(logging.WARNING, logger=le.logger.name):
        res = asyncio.run(go())

    assert res.ok
    warnings = [rec.getMessage() for rec in caplog.records if "learner_email_site_url_" in rec.getMessage()]
    assert warnings == ["learner_email_site_url_missing"]
    assert "khach@example.com" not in "\n".join(rec.getMessage() for rec in caplog.records)

    caplog.clear()
    monkeypatch.delenv("RESEND_API_KEY", raising=False)
    with caplog.at_level(logging.WARNING, logger=le.logger.name):
        unconf = asyncio.run(go())

    assert not unconf.ok and unconf.error == "unconfigured"
    messages = [rec.getMessage() for rec in caplog.records]
    assert any("learner_email_transport_unconfigured" in msg for msg in messages)
    assert not any("learner_email_site_url_" in msg for msg in messages)


def test_all_templates_render_with_empty_settings_and_empty_payload(monkeypatch):
    for name in (
        "PUBLIC_SITE_URL",
        "ENROLL_BANK_BIN",
        "ENROLL_BANK_NAME",
        "ENROLL_BANK_ACCOUNT_NO",
        "ENROLL_BANK_ACCOUNT_NAME",
        "SITE_CONTACT_EMAIL",
        "SITE_CONTACT_PHONE",
        "SITE_CONTACT_ZALO",
        "SITE_CONTACT_REPLY_HOURS",
        "ENROLL_OFFICE_HOURS_TEXT",
        "ENROLL_CONFIRM_SLA_TEXT",
        "LEARNER_EMAIL_REPLY_TO",
    ):
        monkeypatch.setattr(le.settings, name, "")

    templates = sorted(p.stem for p in le.TEMPLATE_DIR.glob("*.txt"))
    assert len(templates) == 9
    for template in templates:
        payload: dict = {}
        fields = le.template_fields(template, payload, {})
        assert "contact_line" in fields and fields["contact_line"] == ""
        expected_ask = (
            "Cần hỏi hoặc gửi thông tin: mở trang đơn ở trên."
            if template == "order_needs_info"
            else "Cần hỏi: trả lời thư này."
        )
        assert "ask_line" in fields and fields["ask_line"] == expected_ask
        assert "confirm_sla_line" in fields and fields["confirm_sla_line"] == ""
        assert "reply_line" in fields and fields["reply_line"] == ""
        assert "order_ask_line" in fields and fields["order_ask_line"] == ""
        assert payload == {}
        rendered = le.render(template, payload, {})
        combined = rendered.subject + "\n" + rendered.text
        assert "{" not in combined and "}" not in combined
        assert "\n\n\n" not in rendered.text


def test_order_created_and_needs_info_contact_and_ask_line(monkeypatch):
    # 1) Empty contact (or reply_hours alone / XXX placeholder) -> no contact_line; needs_info keeps old ask line.
    monkeypatch.setattr(le.settings, "SITE_CONTACT_EMAIL", "")
    monkeypatch.setattr(le.settings, "SITE_CONTACT_PHONE", "0900 XXX XXX")
    monkeypatch.setattr(le.settings, "SITE_CONTACT_ZALO", "   ")
    monkeypatch.setattr(le.settings, "SITE_CONTACT_REPLY_HOURS", "8:00–22:00")

    created_empty = le.render("order_created", BASE, USER).text
    assert "Cần hỏi về đơn này:" not in created_empty
    assert "\n\n\n" not in created_empty

    needs_empty = le.render("order_needs_info", PAYLOADS["order_needs_info"], USER).text
    assert "Cần hỏi hoặc gửi thông tin: mở trang đơn ở trên." in needs_empty
    assert "trả lời thư này" not in needs_empty
    assert "Cần hỏi về đơn này:" not in needs_empty

    # 2) Configured contact -> contact_line in order_created; replaces old line in order_needs_info (not both).
    monkeypatch.setattr(le.settings, "SITE_CONTACT_EMAIL", "hotro@averlearning.com")
    monkeypatch.setattr(le.settings, "SITE_CONTACT_PHONE", "0901 234 567")
    monkeypatch.setattr(le.settings, "SITE_CONTACT_ZALO", "https://zalo.me/aver")
    monkeypatch.setattr(le.settings, "SITE_CONTACT_REPLY_HOURS", "8:00–22:00")
    monkeypatch.setattr(le.settings, "LEARNER_EMAIL_REPLY_TO", "hotro@averlearning.com")

    expected = (
        "Cần hỏi về đơn này: Email: hotro@averlearning.com · Điện thoại: 0901 234 567"
        " · Zalo: https://zalo.me/aver · Giờ trả lời: 8:00–22:00."
    )
    payload_copy = dict(PAYLOADS["order_needs_info"])
    created_with = le.render("order_created", dict(BASE), USER).text
    needs_with = le.render("order_needs_info", payload_copy, USER).text
    assert "contact_line" not in payload_copy and "ask_line" not in payload_copy
    assert expected in created_with
    assert "Cần hỏi: trả lời thư này" not in created_with
    assert expected in needs_with
    assert "Cần hỏi: trả lời thư này." not in needs_with
    for text in (created_with, needs_with):
        stripped = text
        for allowed in FORBIDDEN_EXCEPTIONS:
            stripped = stripped.replace(allowed, "")
        assert FORBIDDEN.search(stripped) is None


# ── CREDIT-WINDOW-ENROLL-AND-MAIL-1 (D-299) ──────────────────────────────────


def test_template_fields_order_confirmed_credit_expiry_cases():
    base_confirmed = dict(PAYLOADS["order_confirmed"])  # NOW + 180d -> 15/05/2027 VN, 40 credits

    # 1. Different Vietnam day (including UTC->VN midnight rollover: 18:30Z on 15/01 -> 01:30, 16/01 VN)
    diff_payload = {**base_confirmed, "credits_expire_at": "2027-01-15T18:30:00Z"}
    diff_fields = le.template_fields("order_confirmed", diff_payload, USER)
    assert diff_fields["expires_on"] == "15/05/2027"
    assert diff_fields["credits_line"] == "đã cộng 40 lượt, dùng tới 01:30, 16/01/2027"
    rendered = le.render("order_confirmed", diff_payload, USER)
    assert "Lượt chấm AI: đã cộng 40 lượt, dùng tới 01:30, 16/01/2027" in rendered.text
    assert "hết ngày" not in diff_fields["credits_line"]
    stripped = rendered.subject + "\n" + rendered.text
    for allowed in FORBIDDEN_EXCEPTIONS:
        stripped = stripped.replace(allowed, "")
    assert FORBIDDEN.search(stripped) is None

    # 2. Same Vietnam day (different UTC dates that map to the same 15/05/2027 Vietnam date) -> old sentence
    same_vn_day_payload = {
        **base_confirmed,
        "expires_at": "2027-05-15T15:00:00Z",         # 22:00 15/05/2027 VN
        "credits_expire_at": "2027-05-14T18:00:00Z",  # 01:00 15/05/2027 VN
    }
    assert le.template_fields("order_confirmed", same_vn_day_payload, USER)["credits_line"] == "đã cộng 40 lượt"

    # 3. Missing data (missing credits_expire_at, or missing expires_at) -> old sentence
    assert le.template_fields("order_confirmed", base_confirmed, USER)["credits_line"] == "đã cộng 40 lượt"
    assert le.template_fields(
        "order_confirmed",
        {**base_confirmed, "credits_expire_at": None},
        USER,
    )["credits_line"] == "đã cộng 40 lượt"
    assert le.template_fields(
        "order_confirmed",
        {**base_confirmed, "expires_at": None, "credits_expire_at": "2027-01-15T18:30:00Z"},
        USER,
    )["credits_line"] == "đã cộng 40 lượt"

    # 4. Zero credits -> "khoá này không kèm lượt chấm AI"
    zero_fields = le.template_fields(
        "order_confirmed",
        {**base_confirmed, "ai_credits": 0, "credits_expire_at": "2027-01-15T18:30:00Z"},
        USER,
    )
    assert zero_fields["credits_line"] == "khoá này không kèm lượt chấm AI"


def test_dispatch_order_confirmed_enriches_payload_copy_with_credit_expiry(world):
    ent_id = "0e000000-0000-0000-0000-000000000099"
    world["db"].tables["enrollment_orders"][0]["entitlement_id"] = ent_id
    world["db"].tables["entitlements"] = [
        {"id": ent_id, "credits_expire_at": (NOW + timedelta(days=60)).isoformat()},
    ]
    original_payload = dict(PAYLOADS["order_confirmed"])
    world["outbox"].append(_row("r-conf-1", template="order_confirmed", payload=original_payload))

    summary = world["dispatch"]()

    assert (summary.sent, summary.retry, summary.failed) == (1, 0, 0)
    assert world["outbox"][0]["status"] == "sent"
    # Must copy payload rather than mutating the outbox row payload dict in place.
    assert "credits_expire_at" not in original_payload
    assert "credits_expire_at" not in world["outbox"][0]["payload"]
    expected_vn = le.vn_time((NOW + timedelta(days=60)).isoformat())
    assert f"Lượt chấm AI: đã cộng 40 lượt, dùng tới {expected_vn}" in world["sent"][0]["body"]["text"]


def test_dispatch_order_confirmed_read_failure_sends_fallback_without_backoff(world, monkeypatch, caplog):
    def boom(_order_id: str):
        raise RuntimeError("entitlements PostgREST 503")

    monkeypatch.setattr(le, "fetch_credit_expiry", boom)
    world["outbox"].append(_row("r-conf-err", template="order_confirmed", payload=dict(PAYLOADS["order_confirmed"])))

    with caplog.at_level(logging.WARNING, logger=le.logger.name):
        summary = world["dispatch"]()

    assert (summary.sent, summary.retry, summary.failed) == (1, 0, 0)
    assert (world["outbox"][0]["status"], world["outbox"][0]["attempts"]) == ("sent", 1)
    assert "Lượt chấm AI: đã cộng 40 lượt\n" in world["sent"][0]["body"]["text"]
    assert "dùng tới " not in world["sent"][0]["body"]["text"]
    assert any("credit expiry read failed: RuntimeError" in rec.getMessage() for rec in caplog.records)
    assert USER["email"] not in "\n".join(rec.getMessage() for rec in caplog.records)


def test_dispatch_order_confirmed_zero_credits_skips_credit_expiry_read(world, monkeypatch):
    called = []

    def spy_fetch(order_id: str):
        called.append(order_id)
        return "2027-01-15T00:00:00Z"

    monkeypatch.setattr(le, "fetch_credit_expiry", spy_fetch)
    zero_payload = {**PAYLOADS["order_confirmed"], "ai_credits": 0}
    world["outbox"].append(_row("r-conf-zero", template="order_confirmed", payload=zero_payload))
    world["db"].calls.clear()

    summary = world["dispatch"]()

    assert summary.sent == 1
    assert called == []
    assert ("entitlements", "select") not in world["db"].calls
    # ORDER-CONFIRMED-START-LINK-1 (item 341): the order is now read exactly
    # once, for the product slug of the "Bắt đầu học" link, never for credits.
    # 1282: 1 read for order_confirmed revocation check (still_wanted) + 1 for product_slug; 0 for credit expiry.
    assert world["db"].calls.count(("enrollment_orders", "select")) == 2
    assert "Lượt chấm AI: khoá này không kèm lượt chấm AI" in world["sent"][0]["body"]["text"]


# ── ORDER-CONFIRMED-START-LINK-1 (item 341, D-360) ───────────────────────────


def test_dispatch_order_confirmed_has_start_link_to_the_bought_course(world):
    product_id = "0c000000-0000-0000-0000-000000000041"
    world["db"].tables["enrollment_orders"][0]["product_id"] = product_id
    world["db"].tables["course_products"] = [{"id": product_id, "slug": "writing-ielts"}]
    world["outbox"].append(_row("r-start-1", template="order_confirmed",
                                payload={**PAYLOADS["order_confirmed"], "ai_credits": 0}))

    summary = world["dispatch"]()

    assert (summary.sent, summary.retry, summary.failed) == (1, 0, 0)
    text = world["sent"][0]["body"]["text"]
    assert "Bắt đầu học: https://www.averlearning.com/course?product=writing-ielts\n" in text
    assert text.index("Bắt đầu học:") < text.index("Mở trang đơn đăng ký:")
    assert "product_slug" not in world["outbox"][0]["payload"]


@pytest.mark.parametrize("case", ["no_product", "read_fails"])
def test_dispatch_order_confirmed_without_slug_sends_without_start_link(world, monkeypatch, caplog, case):
    if case == "read_fails":
        def boom(_order_id: str):
            raise RuntimeError("course_products PostgREST 503")
        monkeypatch.setattr(le, "fetch_order_product_slug", boom)
    world["outbox"].append(_row("r-start-2", template="order_confirmed",
                                payload={**PAYLOADS["order_confirmed"], "ai_credits": 0}))

    with caplog.at_level(logging.WARNING, logger=le.logger.name):
        summary = world["dispatch"]()

    assert (summary.sent, summary.retry, summary.failed) == (1, 0, 0)
    assert (world["outbox"][0]["status"], world["outbox"][0]["attempts"]) == ("sent", 1)
    text = world["sent"][0]["body"]["text"]
    assert "Bắt đầu học" not in text
    assert "Mở trang đơn đăng ký: https://www.averlearning.com/enroll/AVER-7K2QXM" in text
    if case == "read_fails":
        assert any("product slug read failed: RuntimeError" in rec.getMessage() for rec in caplog.records)


# ── ORDER-MAIL-STALE-SKIP-1 (mục 467, D-531) ─────────────────────────────────


def _needs_info_order(**overrides):
    base = {
        "id": ORDER_ID,
        "status": "needs_info",
        "pay_by": (NOW + timedelta(hours=10)).isoformat(),
        "supplement_by": PAYLOADS["order_needs_info"]["supplement_by"],
        "info_kind": PAYLOADS["order_needs_info"]["info_kind"],
        "admin_message": PAYLOADS["order_needs_info"]["admin_message"],
        "received_vnd": PAYLOADS["order_needs_info"]["received_vnd"],
    }
    base.update(overrides)
    return base


@pytest.mark.parametrize(
    "status",
    ["cancelled", "confirmed", "expired", "transfer_reported", "needs_info"],
)
def test_order_created_skipped_when_order_left_awaiting_transfer(world, status):
    world["db"].tables["enrollment_orders"][0]["status"] = status
    world["outbox"].append(_row("r-created-stale", template="order_created"))

    summary = world["dispatch"]()

    row = world["outbox"][0]
    assert (summary.skipped, summary.sent) == (1, 0)
    assert (row["status"], row["last_error_code"]) == ("skipped", "no_longer_applies")
    assert world["sent"] == []


@pytest.mark.parametrize("delta", [timedelta(0), timedelta(minutes=-5)])
def test_order_created_skipped_when_pay_by_passed(world, delta):
    world["db"].tables["enrollment_orders"][0]["pay_by"] = (NOW + delta).isoformat()
    world["outbox"].append(_row("r-created-expired", template="order_created"))

    summary = world["dispatch"]()

    row = world["outbox"][0]
    assert (summary.skipped, summary.sent) == (1, 0)
    assert (row["status"], row["last_error_code"]) == ("skipped", "no_longer_applies")
    assert world["sent"] == []


def test_order_created_skipped_when_order_missing(world):
    world["db"].tables["enrollment_orders"].clear()
    world["outbox"].append(_row("r-created-missing", template="order_created"))

    summary = world["dispatch"]()

    row = world["outbox"][0]
    assert (summary.skipped, summary.sent) == (1, 0)
    assert (row["status"], row["last_error_code"]) == ("skipped", "no_longer_applies")
    assert world["sent"] == []


@pytest.mark.parametrize("status", ["confirmed", "transfer_reported", "cancelled", "awaiting_transfer", "expired"])
def test_order_needs_info_skipped_when_order_not_needs_info(world, status):
    world["db"].tables["enrollment_orders"] = [_needs_info_order(status=status)]
    world["outbox"].append(_row("r-info-stale", template="order_needs_info", payload=dict(PAYLOADS["order_needs_info"])))

    summary = world["dispatch"]()

    row = world["outbox"][0]
    assert (summary.skipped, summary.sent) == (1, 0)
    assert (row["status"], row["last_error_code"]) == ("skipped", "no_longer_applies")
    assert world["sent"] == []


def test_order_needs_info_skipped_when_order_missing(world):
    world["db"].tables["enrollment_orders"].clear()
    world["outbox"].append(_row("r-info-missing", template="order_needs_info", payload=dict(PAYLOADS["order_needs_info"])))

    summary = world["dispatch"]()

    row = world["outbox"][0]
    assert (summary.skipped, summary.sent) == (1, 0)
    assert (row["status"], row["last_error_code"]) == ("skipped", "no_longer_applies")
    assert world["sent"] == []


@pytest.mark.parametrize(
    ("field_name", "new_value"),
    [
        ("supplement_by", (NOW + timedelta(hours=96)).isoformat()),
        ("admin_message", "Lời nhắn mới"),
        ("admin_message", PAYLOADS["order_needs_info"]["admin_message"] + " "),
        ("info_kind", "not_found"),
        ("info_kind", "underpaid "),
        ("received_vnd", 1600000),
        ("received_vnd", None),
    ],
)
def test_order_needs_info_superseded_sends_only_the_latest_letter(world, field_name, new_value):
    old_payload = dict(PAYLOADS["order_needs_info"])
    new_payload = {**old_payload, field_name: new_value}
    world["db"].tables["enrollment_orders"] = [_needs_info_order(**{field_name: new_value})]
    world["outbox"].extend([
        _row("r-info-old", template="order_needs_info", payload=old_payload),
        _row("r-info-new", template="order_needs_info", payload=new_payload),
    ])

    summary = world["dispatch"]()

    by_id = {r["id"]: r for r in world["outbox"]}
    assert (summary.skipped, summary.sent) == (1, 1)
    assert (by_id["r-info-old"]["status"], by_id["r-info-old"]["last_error_code"]) == ("skipped", "no_longer_applies")
    assert by_id["r-info-new"]["status"] == "sent"
    assert [req["headers"]["idempotency-key"] for req in world["sent"]] == ["r-info-new"]


def test_order_needs_info_sends_when_matching_different_tz_or_overdue_or_null_received(world):
    vn_tz = timezone(timedelta(hours=7))
    overdue_utc = NOW - timedelta(hours=2)
    overdue_vn = overdue_utc.astimezone(vn_tz).isoformat()
    payload = {
        **PAYLOADS["order_needs_info"],
        "supplement_by": overdue_utc.isoformat().replace("+00:00", "Z"),
        "received_vnd": None,
        "info_kind": "not_found",
        "admin_message": "  giữ nguyên khoảng trắng  ",
    }
    world["db"].tables["enrollment_orders"] = [
        _needs_info_order(
            supplement_by=overdue_vn,
            received_vnd=None,
            info_kind="not_found",
            admin_message="  giữ nguyên khoảng trắng  ",
        ),
    ]
    world["outbox"].append(_row("r-info-ok", template="order_needs_info", payload=payload))

    summary = world["dispatch"]()

    assert (summary.sent, summary.skipped, summary.retry) == (1, 0, 0)
    assert world["outbox"][0]["status"] == "sent"
    assert len(world["sent"]) == 1


def test_order_needs_info_rejects_received_vnd_null_vs_zero_and_bool(world):
    payload_zero = {**PAYLOADS["order_needs_info"], "received_vnd": 0}
    world["db"].tables["enrollment_orders"] = [_needs_info_order(received_vnd=None)]
    world["outbox"].append(_row("r-info-null-zero", template="order_needs_info", payload=payload_zero))
    assert world["dispatch"]().skipped == 1
    assert world["outbox"][0]["last_error_code"] == "no_longer_applies"
    assert world["sent"] == []

    world["outbox"].clear()
    payload_bool = {**PAYLOADS["order_needs_info"], "received_vnd": True}
    world["db"].tables["enrollment_orders"] = [_needs_info_order(received_vnd=1)]
    world["outbox"].append(_row("r-info-bool", template="order_needs_info", payload=payload_bool))
    assert world["dispatch"]().skipped == 1
    assert world["outbox"][0]["last_error_code"] == "no_longer_applies"
    assert world["sent"] == []


def test_order_created_resend_500_then_status_change_skips_second_attempt(world):
    world["outbox"].append(_row("r-retry-skip", template="order_created"))
    world["state"]["status"] = 500

    first = world["dispatch"]()
    assert (first.retry, first.skipped, len(world["sent"])) == (1, 0, 1)
    assert world["outbox"][0]["status"] == "pending"

    world["db"].tables["enrollment_orders"][0]["status"] = "confirmed"
    world["outbox"][0]["next_attempt_at"] = (NOW - timedelta(seconds=1)).isoformat()
    world["state"]["status"] = 200

    second = world["dispatch"]()
    row = world["outbox"][0]
    assert (second.skipped, second.sent, len(world["sent"])) == (1, 0, 1)
    assert (row["status"], row["attempts"], row["last_error_code"]) == ("skipped", 2, "no_longer_applies")


@pytest.mark.parametrize(
    ("template", "payload"),
    [
        ("order_created", BASE),
        ("order_needs_info", PAYLOADS["order_needs_info"]),
    ],
)
def test_order_state_read_error_keeps_row_pending_for_retry(world, template, payload):
    world["db"].broken.add("enrollment_orders")
    world["outbox"].append(_row(f"r-err-{template}", template=template, payload=dict(payload)))

    summary = world["dispatch"]()

    row = world["outbox"][0]
    assert (summary.retry, summary.skipped, summary.sent) == (1, 0, 0)
    assert row["status"] == "pending" and row["attempts"] == 1
    assert world["sent"] == []
