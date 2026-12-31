"""COURSEACCESS-0055 plan 5.11 — e-mail to learners.

Same Resend transport as the owner alerts (``owner_alerts.send_via_resend``,
its timeouts, error codes, ``MAX_ATTEMPTS`` and backoff), with the learner
sender and exactly one recipient. Rows come from ``learner_email_outbox``,
which the order RPCs fill in the same transaction as the state change; the
enrollment sweep calls :func:`dispatch_due`.

Rules (plan 5.11):
* ``Idempotency-Key`` is the outbox row id, so a resend after an error never
  duplicates at Resend.
* ``LEARNER_EMAIL_FROM`` empty → the row is ``skipped``. ``RESEND_API_KEY``
  missing → rows stay ``pending`` and one warning names the variable.
* A row with ``user_id`` goes to the user's CURRENT ``users.email`` and
  display name, read at send time. Order letters are mandatory: the
  ``notification_email`` switch is not read.
* ``order_created`` and ``order_pay_reminder`` re-read the order on every
  attempt and are skipped (``no_longer_applies``) once it is no longer
  ``awaiting_transfer`` or its ``pay_by`` has passed (FR-039, D-531).
* ``order_needs_info`` re-reads the order on every attempt and is skipped
  (``no_longer_applies``) unless it is still ``needs_info`` and
  ``supplement_by``, ``info_kind``, ``admin_message``, and ``received_vnd``
  all match the row payload (timestamps compared with ``ent.parse_ts``,
  ``received_vnd`` numerically or both null, text fields verbatim without
  stripping). An overdue ``supplement_by`` still sends while ``needs_info``.
* ``order_confirmed`` re-reads the order's entitlement on every attempt and
  is skipped (``no_longer_applies``) once that entitlement is revoked. A
  future ``starts_at`` (early renewal) or a missing entitlement still sends.
* ``course_open_alert`` (FR-050, G04-T17) goes to the row's ``to_email``
  with "Chào bạn," and no ``users`` read. Before every attempt, retries
  included, G05's ``fn_course_open_alert_send_check(alert_id, to_email)``
  (migration 394, ENROLL-0060 FR-060) says ``send`` or why not
  (unsubscribed, address changed, already has the course, course closed,
  row gone); anything but ``send`` → ``skipped`` with that reason, never
  retried. Without the function (394 rolled back) → ``skipped`` /
  ``send_check_missing``; any other read error retries. A payload without
  ``product_slug`` or ``alert_id`` → ``failed`` / ``payload_invalid``.
* A template without a file → ``failed`` / ``template_missing``; the other
  rows still go.
"""

from __future__ import annotations

import asyncio
import html as html_lib
import logging
import os
import re
import string
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Optional
from urllib.parse import quote

from config import settings
from database import supabase_admin
from services import course_expiry_mail
from services.course_label import course_label
from services import enrollment_orders as orders
from services import entitlements as ent
from services.owner_alerts import (
    MAX_ATTEMPTS,
    VIETNAM_TIME,
    Email,
    SendResult,
    TransportConfig,
    backoff_seconds,
    send_via_resend,
)

logger = logging.getLogger(__name__)

TEMPLATE_DIR = Path(__file__).resolve().parent.parent / "templates" / "email"
SENDER_NAME = "Aver Learning"
_SUBJECT_PREFIX = "Subject:"
_ROW_COLUMNS = "id, user_id, to_email, template, dedupe_key, payload, status, attempts, next_attempt_at"


class TemplateMissing(Exception):
    pass


class TemplateBroken(Exception):
    pass


# ── Transport ────────────────────────────────────────────────────────────────


def transport(env: Optional[dict] = None) -> TransportConfig:
    """``owner_alerts.transport_config`` treats missing OWNER_ALERT_EMAILS as
    unconfigured, so learner mail builds its own: no fixed recipients."""
    env = os.environ if env is None else env
    api_key = (env.get("RESEND_API_KEY") or "").strip()
    missing = []
    if not api_key:
        missing.append("RESEND_API_KEY")
    if not sender_address():
        missing.append("LEARNER_EMAIL_FROM")
    return TransportConfig(recipients=(), api_key=api_key, missing=tuple(missing))


def sender_address() -> str:
    return (settings.LEARNER_EMAIL_FROM or "").strip()


def _sender() -> str:
    address = sender_address()
    return address if "<" in address else f"{SENDER_NAME} <{address}>"


def _reply_to() -> Optional[str]:
    return (settings.LEARNER_EMAIL_REPLY_TO or "").strip() or None


# Andy's approved extension rule (D-367 line 1, 20/12), word for word. The same
# sentence is the /help answer ``gia-han-co-ly-do`` (frontend/lib/help-faq.mjs);
# both are pinned to frontend/tests/fixtures/extension-policy.json by tests on
# each side, so the letter and the help page cannot drift apart.
EXTENSION_POLICY = (
    "Khoá không tự tạm dừng. Nếu bạn ốm, đi thi hoặc bận việc gia đình, hãy nhắn cho chúng tôi, "
    "tốt nhất trước ngày hết hạn; mỗi khoá được gia hạn một lần, tối đa 14 ngày."
)

# The course_expiring letter only invites re-enrolment when an order could be
# made the day it is read: a re-enrol window shorter than the 7-day mark would
# still refuse the learner as "already enrolled".
MIN_RENEW_WINDOW_DAYS = 7


# ── Rendering ────────────────────────────────────────────────────────────────


def vn_time(value) -> Optional[str]:
    """``21:14, 16/11/2026`` in Vietnam time."""
    parsed = value if isinstance(value, datetime) else ent.parse_ts(value)
    if parsed is None:
        return None
    return parsed.astimezone(VIETNAM_TIME).strftime("%H:%M, %d/%m/%Y")


def vn_date(value) -> Optional[str]:
    parsed = value if isinstance(value, datetime) else ent.parse_ts(value)
    if parsed is None:
        return None
    return parsed.astimezone(VIETNAM_TIME).strftime("%d/%m/%Y")


def vnd(amount) -> str:
    try:
        return f"{int(amount):,}".replace(",", ".") + " đ"
    except (TypeError, ValueError):
        return ""


def _order_link(order_code: Optional[str]) -> str:
    base = (settings.PUBLIC_SITE_URL or "").strip().rstrip("/")
    if not base or not order_code:
        return ""
    return f"\nMở trang đơn đăng ký: {base}/enroll/{order_code}\n"


def _start_line(product_slug: Optional[str]) -> str:
    """ORDER-CONFIRMED-START-LINK-1: straight into the course just bought.
    No base URL or no slug → no line; the letter still goes out."""
    base, slug = _site_base(), str(product_slug or "").strip()
    if not base or not slug:
        return ""
    return f"Bắt đầu học: {base}/course?product={quote(slug, safe='')}"


def _confirm_sla_line() -> str:
    """ORDER-EMAILS-SLA-CONTACT-1: the same words as the landing page
    (``Thời gian xác nhận: {sla}.``), so both read one value the same way.
    The value is free text, so no "trong" in front of it."""
    sla = (settings.ENROLL_CONFIRM_SLA_TEXT or "").strip()
    return f"\nThời gian xác nhận: {sla}.\n" if sla else ""


def _reply_line() -> str:
    """Where to ask: only when replies reach someone (LEARNER_EMAIL_REPLY_TO);
    without it a reply would land on the sending address nobody reads."""
    if not _reply_to():
        return ""
    hours = (settings.SITE_CONTACT_REPLY_HOURS or "").strip()
    return f"\nCần hỏi: trả lời thư này ({hours}).\n" if hours else "\nCần hỏi: trả lời thư này.\n"


def _account_link() -> str:
    """ACCOUNTDATA-0100 FR-012: letters link to the account page only, never
    to a Storage URL."""
    base = (settings.PUBLIC_SITE_URL or "").strip().rstrip("/")
    return f"\nMở trang Tài khoản: {base}/account\n" if base else ""


_OLD_ASK_LINE = "Cần hỏi: trả lời thư này."
_ORDER_PAGE_ASK_LINE = "Cần hỏi hoặc gửi thông tin: mở trang đơn ở trên."


def _site_contact_text(value: object) -> Optional[str]:
    if not isinstance(value, str):
        return None
    text = value.strip()
    return text if text and "XXX" not in text else None


def _contact_line() -> str:
    channels: list[str] = []
    email = _site_contact_text(settings.SITE_CONTACT_EMAIL)
    phone = _site_contact_text(settings.SITE_CONTACT_PHONE)
    zalo = _site_contact_text(settings.SITE_CONTACT_ZALO)
    reply_hours = _site_contact_text(settings.SITE_CONTACT_REPLY_HOURS)
    if email:
        channels.append(f"Email: {email}")
    if phone:
        channels.append(f"Điện thoại: {phone}")
    if zalo:
        channels.append(f"Zalo: {zalo}")
    if not channels:
        return ""
    if reply_hours:
        channels.append(f"Giờ trả lời: {reply_hours}")
    return "Cần hỏi về đơn này: " + " · ".join(channels) + "."


def _bank_lines() -> str:
    cfg = orders.enrollment_config()
    lines = []
    if cfg.bank_name:
        lines.append(f"Ngân hàng: {cfg.bank_name}")
    if cfg.account_no:
        lines.append(f"Số tài khoản: {cfg.account_no}")
    if cfg.account_name:
        lines.append(f"Chủ tài khoản: {cfg.account_name}")
    return "\n".join(lines)


def _shortfall_transfer_block(code: str, missing: Optional[int]) -> str:
    """ORDER-UNDERPAID-NO-ACCOUNT-1 (item 1041): where to send the missing part.
    Same condition as ``orders.build_transfer``: no account number, no block
    (``_bank_lines`` alone still names the bank)."""
    if missing is None or not orders.enrollment_config().account_no:
        return ""
    return f"\n{_bank_lines()}\nSố tiền còn thiếu: {vnd(missing)}\nNội dung: {code}\n"


def _needs_info_fields(payload: dict) -> dict:
    code = payload.get("order_code") or ""
    title = payload.get("product_title") or ""
    kind = payload.get("info_kind")
    tuition, received = payload.get("tuition_vnd"), payload.get("received_vnd")
    has_reply = bool(_reply_to())
    has_contact = bool(_contact_line())
    if kind == "underpaid":
        info = (f"Chúng tôi chưa mở được {title} cho đơn đăng ký {code}: khoản chuyển của bạn còn thiếu tiền. "
                "Bạn không mất khoản đã chuyển.")
        if has_reply:
            refund_how = "trả lời thư này để được hoàn khoản đã chuyển."
        elif has_contact:
            refund_how = "liên hệ qua kênh bên dưới để được hoàn khoản đã chuyển."
        else:
            refund_how = "mở trang đơn bên dưới và ghi vào ô bổ sung rằng bạn muốn hoàn khoản đã chuyển."
        todo = (f"Bạn cần làm gì: chuyển thêm phần còn thiếu với cùng nội dung {code}; khoá mở khi đủ. "
                f"Không muốn chuyển thêm: {refund_how}")
    elif kind == "not_found":
        info = f"Chúng tôi chưa tìm thấy khoản chuyển khớp mã đơn đăng ký {code} cho {title}."
        if has_reply:
            send = "Gửi mã đơn, số tiền, giờ chuyển và ảnh biên lai bằng cách trả lời thư này."
        elif has_contact:
            send = "Gửi mã đơn, số tiền, giờ chuyển và ảnh biên lai qua kênh liên hệ bên dưới."
        else:  # the order page takes text only, and asks for these three
            send = "Gửi số tiền, giờ chuyển và tên ngân hàng của bạn ở trang đơn bên dưới."
        todo = (f"Có thể nội dung bị thiếu hoặc ghi khác {code}. Bạn không cần chuyển lại. {send}")
    else:
        info = f"Chúng tôi cần bạn bổ sung thông tin cho đơn đăng ký {code} trước khi mở {title}."
        if has_reply:
            todo = "Bạn cần làm gì: đọc lời nhắn dưới đây và trả lời thư này."
        elif has_contact:
            todo = "Bạn cần làm gì: đọc lời nhắn dưới đây và bổ sung qua kênh liên hệ bên dưới."
        else:
            todo = "Bạn cần làm gì: đọc lời nhắn dưới đây và bổ sung ở trang đơn bên dưới."
    lines = []
    missing: Optional[int] = None
    if tuition is not None:
        lines.append(f"Đơn cần: {vnd(tuition)}")
    if received is not None:
        lines.append(f"Đã nhận: {vnd(received)}")
        if tuition is not None and int(tuition) > int(received):
            missing = int(tuition) - int(received)
            lines.append(f"Còn thiếu: {vnd(missing)}")
    message = (payload.get("admin_message") or "").strip()
    return {
        "info_sentence": info,
        "todo_sentence": todo,
        "shortfall_transfer_block": _shortfall_transfer_block(code, missing) if kind == "underpaid" else "",
        "amount_lines": "\n".join(lines),
        "supplement_by": vn_time(payload.get("supplement_by")) or "",
        # Verbatim (FR-037): the admin's words, untouched.
        "admin_message_block": f"\nLời nhắn của admin:\n{message}\n" if message else "",
    }


def _site_base() -> str:
    return (settings.PUBLIC_SITE_URL or "").strip().rstrip("/")


def site_url_problem() -> Optional[str]:
    base = _site_base()
    if not base:
        return "missing"
    if not base.startswith("https://"):
        return "invalid"
    return None


def _warn_if_site_url_problem() -> None:
    problem = site_url_problem()
    if problem is not None:
        logger.warning("learner_email_site_url_%s", problem)


def _open_alert_fields(payload: dict) -> dict:
    """Course link and unsubscribe link (GOI-05 5.7: the token rides in the
    hash, so it never reaches a server log). No base URL → no link lines."""
    base, slug = _site_base(), str(payload.get("product_slug") or "")
    token = str(payload.get("unsubscribe_token") or "")
    if not base or not slug:
        return {"course_link_line": "", "unsubscribe_line": ""}
    page = f"{base}/courses/{quote(slug, safe='')}"
    unsubscribe = f"\nBỏ nhận: {page}#bo-nhan={quote(token, safe='')}" if token else ""
    return {"course_link_line": f"\nTrang khoá: {page}\n", "unsubscribe_line": unsubscribe}


def _course_expiring_fields(payload: dict) -> dict:
    """COURSE-EXPIRING-EMAIL-1: the exact end time and a credits line only
    when the credits end on another day. COURSE-EXPIRING-RENEW-LINE-1: the
    approved extension rule (``EXTENSION_POLICY``, only when replies reach
    someone) and the course page to enrol again, only when ``renew_open`` was
    set at send time (the course takes orders then). No promise of a refund."""
    expires_at = vn_time(payload.get("expires_at")) or ""
    expires_on = vn_date(payload.get("expires_at")) or ""
    credits_on = vn_date(payload.get("credits_expire_at")) or ""
    credits_at = vn_time(payload.get("credits_expire_at")) or ""
    credits_line = ""
    credits_end = ent.parse_ts(payload.get("credits_expire_at"))
    # A credits end already past when the letter is built would read as
    # "usable until <a time that has gone>": leave the line out then.
    if credits_on and credits_at and credits_on != expires_on and credits_end is not None and credits_end > _now():
        credits_line = f"\nLượt chấm AI của khoá dùng được tới {credits_at}.\n"
    base, slug = _site_base(), str(payload.get("product_slug") or "")
    renew_line = ""
    if base and slug and payload.get("renew_open") is True:
        renew_line = f"\nMuốn học tiếp sau thời điểm này: đăng ký lại tại {base}/courses/{quote(slug, safe='')}\n"
    lead = "còn dưới 1 ngày" if payload.get("mark") == "1d" else "còn dưới 7 ngày"
    extension_line = f"\n{EXTENSION_POLICY}\n" if _reply_to() else ""
    return {"expires_at": expires_at, "time_left": lead, "credits_expiry_line": credits_line,
            "extension_line": extension_line, "renew_line": renew_line}


def template_fields(template: str, payload: dict, user: dict) -> dict:
    name = (user.get("display_name") or "").strip()
    contact_line = _contact_line()
    fields = {
        "greeting": f"Chào {name}," if name else "Chào bạn,",
        "email": user.get("email") or "",
        "order_code": payload.get("order_code") or "",
        "product_title": payload.get("product_title") or "",
        # COURSE-LABEL-NO-DOUBLE-1: "khoá X" without doubling a title that
        # already starts with "Khoá"; _cap opens a sentence.
        "course_label": course_label(payload.get("product_title")),
        "course_label_cap": course_label(payload.get("product_title"), capital=True),
        "tuition": vnd(payload.get("tuition_vnd")),
        "pay_by": vn_time(payload.get("pay_by")) or "",
        "order_link_line": _order_link(payload.get("order_code")),
        "contact_line": contact_line,
        "ask_line": contact_line or _OLD_ASK_LINE,
        # Set for every template (empty when unset) so ``_fill`` never meets
        # an unknown name in a letter that uses them.
        "confirm_sla_line": _confirm_sla_line(),
        "reply_line": _reply_line(),
        "order_ask_line": f"\n{contact_line}\n" if contact_line else _reply_line(),
    }
    if template == "order_created":
        fields["bank_lines"] = _bank_lines()
    elif template == "order_needs_info":
        fields.update(_needs_info_fields(payload))
        fields["ask_line"] = contact_line or (_OLD_ASK_LINE if _reply_to() else _ORDER_PAGE_ASK_LINE)
    elif template.startswith("account_"):
        fields["erase_on"] = vn_date(payload.get("erase_after")) or ""
        fields["export_expires_on"] = vn_date(payload.get("expires_at")) or ""
        fields["account_link_line"] = _account_link()
    elif template == "order_confirmed":
        credits = int(payload.get("ai_credits") or 0)
        expires_on = vn_date(payload.get("expires_at")) or ""
        credits_expires_on = vn_date(payload.get("credits_expire_at")) or ""
        credits_expires_at = vn_time(payload.get("credits_expire_at")) or ""
        product_title = str(payload.get("product_title") or "")
        order_code = str(payload.get("order_code") or "")
        fields["expires_on"] = expires_on
        fields["start_line"] = _start_line(payload.get("product_slug"))
        starts_dt = ent.parse_ts(payload.get("starts_at"))
        ref_dt = ent.parse_ts(payload.get("confirmed_at")) or datetime.now(timezone.utc)
        early_start = _format_renewal_start(starts_dt) if (starts_dt is not None and starts_dt > ref_dt) else None
        if early_start is not None:
            start_label, is_midnight = early_start
            when_phrase = f"ngày {start_label}" if is_midnight else f"từ {start_label}"
            fields["subject"] = f"Đã xác nhận đăng ký kỳ mới · {product_title} · đơn {order_code}"
            fields["opening_line"] = (
                f"Đơn đăng ký {order_code} đã được xác nhận. "
                f"Kỳ mới bắt đầu {when_phrase}, nối tiếp kỳ đang học."
            )
            if not credits:
                fields["credits_line"] = "khoá này không kèm lượt chấm AI"
            elif credits_expires_on and credits_expires_at and expires_on and credits_expires_on != expires_on:
                fields["credits_line"] = f"{credits} lượt, dùng được từ {start_label} tới {credits_expires_at}"
            else:
                fields["credits_line"] = f"{credits} lượt, dùng được từ {start_label}"
        else:
            fields["subject"] = f"{product_title} đã mở · đơn đăng ký {order_code}"
            fields["opening_line"] = (
                f"Chúng tôi đã nhận đủ học phí cho đơn đăng ký {order_code}. "
                f"{product_title} đã mở trên tài khoản của bạn."
            )
            if not credits:
                fields["credits_line"] = "khoá này không kèm lượt chấm AI"
            elif credits_expires_on and credits_expires_at and expires_on and credits_expires_on != expires_on:
                fields["credits_line"] = f"đã cộng {credits} lượt, dùng tới {credits_expires_at}"
            else:
                fields["credits_line"] = f"đã cộng {credits} lượt"
    elif template == "course_open_alert":
        fields.update(_open_alert_fields(payload))
    elif template == "course_expiring":
        fields.update(_course_expiring_fields(payload))
    return fields


def _format_renewal_start(dt: datetime) -> tuple[str, bool]:
    """Format a renewal term's ``starts_at`` in Vietnam time after adding 1s
    (matching mig 518's ``23:59:59.999999`` boundary and frontend
    ``formatRenewalStart``). Returns ``(label, is_midnight)``."""
    shifted = (dt + timedelta(seconds=1)).astimezone(VIETNAM_TIME)
    date_part = shifted.strftime("%d/%m/%Y")
    if shifted.hour == 0 and shifted.minute == 0:
        return date_part, True
    return f"{shifted.strftime('%H:%M')}, ngày {date_part}", False


def _fill(text: str, fields: dict, *, escape: bool) -> str:
    values = {k: html_lib.escape(v) if escape else v for k, v in fields.items()}
    names = {name for _, name, _, _ in string.Formatter().parse(text) if name}
    unknown = names - set(values)
    if unknown:
        raise TemplateBroken(",".join(sorted(unknown)))
    return text.format_map(values)


def _tidy(text: str) -> str:
    text = re.sub(r"[ \t]+\n", "\n", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip() + "\n"


def render(template: str, payload: dict, user: dict) -> Email:
    """``Email(subject, text, html)``; ``html`` is None without a ``.html`` file."""
    txt = TEMPLATE_DIR / f"{template}.txt"
    if not re.fullmatch(r"[a-z_]{1,40}", template) or not txt.is_file():
        raise TemplateMissing(template)
    fields = template_fields(template, payload or {}, user or {})
    raw = txt.read_text(encoding="utf-8")
    first, _, body = raw.partition("\n")
    if not first.startswith(_SUBJECT_PREFIX):
        raise TemplateBroken("subject")
    subject = " ".join(_fill(first[len(_SUBJECT_PREFIX):], fields, escape=False).split())
    text = _tidy(_fill(body, fields, escape=False))
    html_path = TEMPLATE_DIR / f"{template}.html"
    html = _fill(html_path.read_text(encoding="utf-8"), fields, escape=True) if html_path.is_file() else None
    return Email(subject=subject, text=text, html=html)


# ── Direct send (no outbox) ──────────────────────────────────────────────────


async def send_direct(template: str, to: str, payload: dict, *, client: Any = None,
                      idempotency_key: Optional[str] = None) -> SendResult:
    """One letter that is not tied to an account row (plan 5.11: class
    invites, later). Same transport; nothing is written."""
    config = transport()
    if config.missing:
        logger.warning("learner_email_transport_unconfigured missing=%s", ",".join(config.missing))
        return SendResult(False, "unconfigured")
    _warn_if_site_url_problem()
    try:
        email = render(template, payload, {"email": to, "display_name": payload.get("display_name")})
    except TemplateMissing:
        return SendResult(False, "template_missing")
    except TemplateBroken:
        return SendResult(False, "template_broken")
    return await send_via_resend(email, config=config, idempotency_key=idempotency_key or str(uuid.uuid4()),
                                 client=client, sender=_sender(), reply_to=_reply_to(), recipients=(to,))


# ── Outbox store (supabase_admin) ────────────────────────────────────────────


def _now() -> datetime:
    return datetime.now(timezone.utc)


def fetch_due(limit: int, now: datetime) -> list[dict]:
    """Fetch due outbox rows, prioritizing non-``course_open_alert`` mail first
    so order letters are never starved behind a 200-row open-alert batch (1282).
    Within each group rows stay ordered by ``next_attempt_at``."""
    if limit <= 0:
        return []
    cutoff = now.isoformat()
    primary = (
        supabase_admin.table("learner_email_outbox").select(_ROW_COLUMNS)
        .eq("status", "pending").lte("next_attempt_at", cutoff)
        .neq("template", "course_open_alert")
        .order("next_attempt_at").limit(limit).execute()
    )
    rows = list(primary.data or [])
    if len(rows) >= limit:
        return rows[:limit]
    remaining = limit - len(rows)
    alerts = (
        supabase_admin.table("learner_email_outbox").select(_ROW_COLUMNS)
        .eq("status", "pending").lte("next_attempt_at", cutoff)
        .eq("template", "course_open_alert")
        .order("next_attempt_at").limit(remaining).execute()
    )
    return rows + list(alerts.data or [])


def claim(row: dict, now: datetime) -> bool:
    """Take the row by bumping ``attempts`` from the value we read, with the
    retry time already set: a second sweep that read the same row loses, and
    a crash after the claim retries after the backoff."""
    attempts = int(row.get("attempts") or 0) + 1
    res = (
        supabase_admin.table("learner_email_outbox")
        .update({"attempts": attempts,
                 "next_attempt_at": (now + timedelta(seconds=backoff_seconds(attempts))).isoformat()})
        .eq("id", row["id"]).eq("status", "pending").eq("attempts", int(row.get("attempts") or 0))
        .execute()
    )
    if res.data:
        row["attempts"] = attempts
        return True
    return False


def settle_unclaimed(row: dict, status: str, error: str) -> bool:
    """Close a row WITHOUT a new attempt, under the same read-value condition
    as ``claim``. Used for a row already at MAX_ATTEMPTS (a crash after its
    last claim, or a read failure on it): claiming it again would write
    attempts = MAX_ATTEMPTS + 1, which migration 383's CHECK (0..5) rejects."""
    res = (
        supabase_admin.table("learner_email_outbox")
        .update({"status": status, "last_error_code": error})
        .eq("id", row["id"]).eq("status", "pending").eq("attempts", int(row.get("attempts") or 0))
        .execute()
    )
    return bool(res.data)


def finish(row: dict, status: str, error: Optional[str] = None, now: Optional[datetime] = None) -> None:
    values: dict[str, Any] = {"status": status, "last_error_code": error}
    if status == "sent":
        values["sent_at"] = (now or _now()).isoformat()
    supabase_admin.table("learner_email_outbox").update(values) \
        .eq("id", row["id"]).eq("attempts", row["attempts"]).execute()


def note_error(row: dict, error: str) -> None:
    supabase_admin.table("learner_email_outbox").update({"last_error_code": error[:80]}) \
        .eq("id", row["id"]).eq("attempts", row["attempts"]).execute()


def fetch_user(user_id: str) -> Optional[dict]:
    res = supabase_admin.table("users").select("id, display_name, email").eq("id", user_id).limit(1).execute()
    rows = list(res.data or [])
    return rows[0] if rows else None


def fetch_order_state(order_id: str) -> Optional[dict]:
    res = (
        supabase_admin.table("enrollment_orders")
        .select("status, pay_by, supplement_by, info_kind, admin_message, received_vnd")
        .eq("id", order_id).limit(1).execute()
    )
    rows = list(res.data or [])
    return rows[0] if rows else None


def fetch_credit_expiry(order_id: str) -> Optional[str]:
    if not order_id:
        return None
    order_res = (
        supabase_admin.table("enrollment_orders").select("entitlement_id")
        .eq("id", order_id).limit(1).execute()
    )
    order_rows = list(order_res.data or [])
    entitlement_id = (order_rows[0] if order_rows else {}).get("entitlement_id")
    if not entitlement_id:
        return None
    ent_res = (
        supabase_admin.table("entitlements").select("credits_expire_at")
        .eq("id", str(entitlement_id)).limit(1).execute()
    )
    ent_rows = list(ent_res.data or [])
    raw = (ent_rows[0] if ent_rows else {}).get("credits_expire_at")
    return str(raw) if raw else None


def fetch_order_entitlement_state(order_id: str) -> Optional[dict]:
    """Read ``status, revoked_at`` for the entitlement linked to ``order_id``.
    Returns ``None`` when the order or entitlement row is absent; read errors
    propagate so the outbox retries instead of treating an outage as revoked."""
    if not order_id:
        return None
    order_res = (
        supabase_admin.table("enrollment_orders").select("entitlement_id")
        .eq("id", order_id).limit(1).execute()
    )
    order_rows = list(order_res.data or [])
    entitlement_id = (order_rows[0] if order_rows else {}).get("entitlement_id")
    if not entitlement_id:
        return None
    ent_res = (
        supabase_admin.table("entitlements").select("status, revoked_at")
        .eq("id", str(entitlement_id)).limit(1).execute()
    )
    ent_rows = list(ent_res.data or [])
    return ent_rows[0] if ent_rows else None


def fetch_order_product_slug(order_id: str) -> Optional[str]:
    """order_id → product_id → slug, for the "Bắt đầu học" link of
    ``order_confirmed`` (ORDER-CONFIRMED-START-LINK-1)."""
    if not order_id:
        return None
    order_res = (
        supabase_admin.table("enrollment_orders").select("product_id")
        .eq("id", order_id).limit(1).execute()
    )
    order_rows = list(order_res.data or [])
    product_id = (order_rows[0] if order_rows else {}).get("product_id")
    if not product_id:
        return None
    product_res = (
        supabase_admin.table("course_products").select("slug")
        .eq("id", str(product_id)).limit(1).execute()
    )
    product_rows = list(product_res.data or [])
    slug = (product_rows[0] if product_rows else {}).get("slug")
    return str(slug) if slug else None


OPEN_ALERT_SKIPS = frozenset({"skipped_unsubscribed", "skipped_email_changed", "skipped_has_course",
                              "skipped_closed", "skipped_missing"})


def open_alert_verdict(row: dict) -> str:
    """``send`` or the reason not to, from ``fn_course_open_alert_send_check``.
    A missing function is a skip (``send_check_missing``); any other error or
    an unknown answer raises, so the claim's backoff retries the row."""
    payload = row.get("payload") or {}
    try:
        verdict = supabase_admin.rpc("fn_course_open_alert_send_check", {
            "p_alert_id": str(payload["alert_id"]), "p_to_email": row.get("to_email")}).execute().data
    except Exception as exc:
        if orders.is_missing_function(exc):
            return "send_check_missing"
        raise
    if verdict == "send" or verdict in OPEN_ALERT_SKIPS:
        return verdict
    raise ValueError("unexpected fn_course_open_alert_send_check answer")


def payload_invalid(row: dict) -> bool:
    """G05 owns the ``course_open_alert`` payload; a row without the slug or
    the alert id cannot be checked or linked, so it fails instead of being
    guessed."""
    if row.get("template") != "course_open_alert":
        return False
    payload = row.get("payload") or {}
    try:
        uuid.UUID(str(payload.get("alert_id") or ""))
    except ValueError:
        return True
    return not str(payload.get("product_slug") or "").strip()


def renew_open(product_slug: str) -> bool:
    """Whether a learner could order this course again right now: orders on
    and configured, a re-enrol window of at least ``MIN_RENEW_WINDOW_DAYS`` and
    a listed course with status ``open``. Raises on a read error (the caller
    drops the line and still sends)."""
    slug = (product_slug or "").strip()
    if not slug:
        return False
    cfg = orders.enrollment_config()
    if not cfg.ready or cfg.renew_window_days < MIN_RENEW_WINDOW_DAYS:
        return False
    if not orders.orders_enabled():
        return False
    return orders.product_buyable(orders.fetch_product_by_slug(slug))


def _same_vnd(left: Any, right: Any) -> bool:
    if left is None or right is None:
        return left is None and right is None
    if isinstance(left, bool) or isinstance(right, bool):
        return False
    try:
        return Decimal(str(left)) == Decimal(str(right))
    except (InvalidOperation, ValueError):
        return False


def still_wanted(row: dict, now: datetime) -> bool:
    payload = row.get("payload") or {}
    template = row.get("template")
    if template in ("order_created", "order_pay_reminder"):
        state = fetch_order_state(str(payload.get("order_id") or ""))
        pay_by = ent.parse_ts((state or {}).get("pay_by"))
        return bool(state) and state.get("status") == "awaiting_transfer" and pay_by is not None and pay_by > now
    if template == "order_needs_info":
        state = fetch_order_state(str(payload.get("order_id") or ""))
        if not state or state.get("status") != "needs_info":
            return False
        payload_deadline = ent.parse_ts(payload.get("supplement_by"))
        order_deadline = ent.parse_ts(state.get("supplement_by"))
        return (
            payload_deadline is not None
            and order_deadline == payload_deadline
            and state.get("info_kind") == payload.get("info_kind")
            and state.get("admin_message") == payload.get("admin_message")
            and _same_vnd(state.get("received_vnd"), payload.get("received_vnd"))
        )
    if template == "order_confirmed":
        order_id = str(payload.get("order_id") or "").strip()
        if not order_id:
            logger.warning("[mail] order_confirmed missing order_id; sending")
            return True
        ent_state = fetch_order_entitlement_state(order_id)
        if ent_state is None:
            logger.warning("[mail] order_confirmed order=%s missing entitlement; sending", order_id)
            return True
        # Check revocation ONLY (never "active" / starts_at <= now): early
        # renewals start in the future and must still send (1282).
        return ent_state.get("status") != "revoked" and ent_state.get("revoked_at") is None
    if template == "course_expiring":
        return course_expiry_mail.still_wanted(payload, now)
    return True


# ── Dispatch ─────────────────────────────────────────────────────────────────


@dataclass
class DispatchSummary:
    due: int = 0
    sent: int = 0
    retry: int = 0
    failed: int = 0
    skipped: int = 0
    lost: int = 0                 # claimed by another run
    unconfigured: tuple[str, ...] = field(default_factory=tuple)

    @property
    def ok(self) -> bool:
        return not self.unconfigured


async def _send_row(row: dict, config: TransportConfig, now: datetime, client: Any) -> str:
    run = asyncio.to_thread
    if int(row.get("attempts") or 0) >= MAX_ATTEMPTS:
        return "failed" if await run(settle_unclaimed, row, "failed", "attempts_exhausted") else "lost"
    if not await run(claim, row, now):
        return "lost"
    try:
        if payload_invalid(row):
            await run(finish, row, "failed", "payload_invalid")
            return "failed"
        if row.get("template") == "course_open_alert":
            verdict = await run(open_alert_verdict, row)
            if verdict != "send":
                await run(finish, row, "skipped", verdict)
                return "skipped"
        elif not await run(still_wanted, row, now):
            await run(finish, row, "skipped", "no_longer_applies")
            return "skipped"
        if row.get("user_id"):
            user = await run(fetch_user, str(row["user_id"]))
            address = (user or {}).get("email")
        else:
            user, address = {"email": row.get("to_email")}, row.get("to_email")
        if not address:
            await run(finish, row, "skipped", "no_recipient")
            return "skipped"
        payload = dict(row.get("payload") or {})
        if row.get("template") == "order_confirmed":
            try:
                ai_credits = int(payload.get("ai_credits") or 0)
            except (TypeError, ValueError):
                ai_credits = 0
            order_id = str(payload.get("order_id") or "").strip()
            if ai_credits > 0 and order_id:
                try:
                    credits_expire_at = await run(fetch_credit_expiry, order_id)
                except Exception as exc:
                    logger.warning("[mail] row=%s credit expiry read failed: %s",
                                   row.get("id"), type(exc).__name__)
                    credits_expire_at = None
                if credits_expire_at:
                    payload["credits_expire_at"] = credits_expire_at
            if order_id:
                try:
                    product_slug = await run(fetch_order_product_slug, order_id)
                except Exception as exc:
                    logger.warning("[mail] row=%s product slug read failed: %s",
                                   row.get("id"), type(exc).__name__)
                    product_slug = None
                if product_slug:
                    payload["product_slug"] = product_slug
        if row.get("template") == "course_expiring":
            # Decided per send, from the course as it is now; a failed read
            # only drops the re-enrol line, the letter still goes out.
            try:
                payload["renew_open"] = await run(renew_open, str(payload.get("product_slug") or ""))
            except Exception as exc:
                logger.warning("[mail] row=%s renew check failed: %s", row.get("id"), type(exc).__name__)
                payload["renew_open"] = False
        try:
            email = render(row["template"], payload, user or {})
        except TemplateMissing:
            await run(finish, row, "failed", "template_missing")
            return "failed"
        except TemplateBroken:
            await run(finish, row, "failed", "template_broken")
            return "failed"
        result = await send_via_resend(email, config=config, idempotency_key=str(row["id"]), client=client,
                                       sender=_sender(), reply_to=_reply_to(), recipients=(address,))
    except Exception as exc:  # a read failed: the claim's backoff retries it
        logger.warning("[mail] row=%s read failed: %s", row.get("id"), type(exc).__name__)
        return "retry"
    if result.ok:
        await run(finish, row, "sent", None, now)
        return "sent"
    if row["attempts"] >= MAX_ATTEMPTS:
        await run(finish, row, "failed", result.error)
        return "failed"
    await run(note_error, row, result.error or "send_failed")
    return "retry"


async def dispatch_due(limit: int = 50, *, client: Any = None, now: Optional[datetime] = None) -> DispatchSummary:
    now = now or _now()
    summary = DispatchSummary()
    config = transport()
    rows = await asyncio.to_thread(fetch_due, limit, now)
    summary.due = len(rows)
    if not rows:
        return summary
    if not sender_address():
        # No sender address: nothing may go out; the rows are not retried.
        for row in rows:
            try:
                if await asyncio.to_thread(settle_unclaimed, row, "skipped", "sender_unconfigured"):
                    summary.skipped += 1
            except Exception as exc:  # one row never stops the batch
                logger.warning("[mail] row=%s skip failed: %s", row.get("id"), type(exc).__name__)
        return summary
    if config.missing:
        logger.warning("learner_email_transport_unconfigured missing=%s", ",".join(config.missing))
        summary.unconfigured = config.missing
        return summary
    _warn_if_site_url_problem()
    for row in rows:
        try:
            outcome = await _send_row(row, config, now, client)
        except Exception as exc:  # e.g. the claim write failed: retried next run, the batch goes on
            logger.warning("[mail] row=%s dispatch failed: %s", row.get("id"), type(exc).__name__)
            outcome = "retry"
        setattr(summary, outcome, getattr(summary, outcome) + 1)
    logger.info("[mail] due=%d sent=%d retry=%d failed=%d skipped=%d lost=%d", summary.due, summary.sent,
                summary.retry, summary.failed, summary.skipped, summary.lost)
    return summary
