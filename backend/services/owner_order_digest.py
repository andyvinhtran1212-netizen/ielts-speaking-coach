"""Owner pending-order digest email (D-364 #6, D-489 / OWNER-ORDER-DIGEST-1).

Sent directly via ``owner_alerts.send_via_resend`` (no outbox table, mirroring
``account_erasure.send_owner_alert``) during step 9 of
``scripts.enrollment_sweep``.

- Wide Vietnam-time send windows (D1): ``08:00–09:59`` (``sang``) and
  ``17:00–18:59`` (``chieu``). Every cron run inside a window reuses the same
  Resend idempotency key ``enrollment-digest-<YYYY-MM-DD VN>-<sang|chieu>``.
- Resend 409 handling (D2):
  * ``http_409:invalid_idempotent_request`` -> already sent earlier in slot
    (log INFO, return ``"already_sent"``).
  * ``http_409:concurrent_idempotent_requests`` -> in flight right now
    (log INFO, return ``"concurrent_in_flight"``).
  * Any other error or exception -> log ERROR (short code / class name only),
    never raises, never fails steps 1–8.
- Gates (D3): ``--no-mail`` or unconfigured transport skips cleanly with one
  log line; no new environment flags.
- Counts only (D4/D5): zero email, name, amount, or order code in body/logs;
  single link to ``https://www.averlearning.com/admin/enrollments``.
  Individual count errors become ``"chưa đếm được"`` without suppressing the
  digest.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import datetime, timezone
import logging
from typing import Any, Optional

from services import enrollment_order_counts as eoc
from services import owner_alerts
from services.study_day import VN_TZ

logger = logging.getLogger(__name__)

DIGEST_ADMIN_URL = "https://www.averlearning.com/admin/enrollments"
_MORNING_HOURS = (8, 9)
_AFTERNOON_HOURS = (17, 18)


@dataclass(frozen=True)
class DigestCounts:
    reported_overdue: Optional[int]
    expired_late_reported: Optional[int]
    emails_stuck: Optional[int]

    @property
    def values(self) -> tuple[Optional[int], Optional[int], Optional[int]]:
        return (self.reported_overdue, self.expired_late_reported, self.emails_stuck)

    @property
    def total(self) -> int:
        return sum(v for v in self.values if isinstance(v, int))

    @property
    def has_failure(self) -> bool:
        return any(v is None for v in self.values)

    @property
    def should_send(self) -> bool:
        return self.total > 0 or self.has_failure


def digest_slot(now: datetime) -> Optional[tuple[str, str]]:
    """Return ``(vn_date_iso, 'sang' | 'chieu')`` inside a send window, else None."""
    aware = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
    vn_now = aware.astimezone(VN_TZ)
    if vn_now.hour in _MORNING_HOURS:
        return vn_now.date().isoformat(), "sang"
    if vn_now.hour in _AFTERNOON_HOURS:
        return vn_now.date().isoformat(), "chieu"
    return None


def idempotency_key(vn_date: str, slot: str) -> str:
    return f"enrollment-digest-{vn_date}-{slot}"


def _fmt_count(value: Optional[int]) -> str:
    return "chưa đếm được" if value is None else str(value)


def build_digest_email(now: datetime, counts: DigestCounts) -> owner_alerts.Email:
    """Build plain-text owner digest containing counts and one admin link only."""
    aware = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
    vn_now = aware.astimezone(VN_TZ)
    subject = (
        f"[Đơn] {counts.total} việc chờ"
        if counts.total > 0
        else "[Đơn] Chưa đếm đủ việc chờ"
    )
    lines = [
        f"Tóm tắt việc chờ xử lý đơn đăng ký ({vn_now.strftime('%H:%M %d/%m/%Y')} giờ Việt Nam):",
        "",
        f"- Đơn báo chuyển quá {eoc.REPORTED_OVERDUE_HOURS} giờ: {_fmt_count(counts.reported_overdue)}",
        f"- Đơn hết hạn báo chuyển trễ: {_fmt_count(counts.expired_late_reported)}",
        f"- Thư người mua bị kẹt: {_fmt_count(counts.emails_stuck)}",
        "",
        f"Xem và xử lý tại: {DIGEST_ADMIN_URL}",
    ]
    return owner_alerts.Email(subject=subject, text="\n".join(lines))


def collect_counts(db, now: datetime) -> DigestCounts:
    """Collect the three digest counts independently (test accounts excluded)."""
    reported_overdue: Optional[int] = None
    try:
        reported_overdue = eoc.count_reported_overdue(db, now, hide_test=True)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[enroll-digest] count=reported_overdue failed: %s", type(exc).__name__)

    expired_late: Optional[int] = None
    try:
        expired_late = eoc.count_expired_late_reported(db, hide_test=True)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[enroll-digest] count=expired_late_reported failed: %s", type(exc).__name__)

    emails_stuck: Optional[int] = None
    try:
        # D4: owner digest excludes skipped/no_longer_applies rows.
        emails_stuck = eoc.count_emails_stuck(db, now, include_skipped=False, hide_test=True)
    except Exception as exc:  # noqa: BLE001
        logger.warning("[enroll-digest] count=emails_stuck failed: %s", type(exc).__name__)

    return DigestCounts(
        reported_overdue=reported_overdue,
        expired_late_reported=expired_late,
        emails_stuck=emails_stuck,
    )


async def send_if_due(
    db,
    *,
    now: Optional[datetime] = None,
    no_mail: bool = False,
    config: Any = None,
    sender: Any = None,
) -> str:
    """Send the owner pending-order digest when due. Never raises."""
    if no_mail:
        logger.info("[enroll-digest] skipped=no_mail")
        return "no_mail"

    current = now or datetime.now(timezone.utc)
    slot_info = digest_slot(current)
    if slot_info is None:
        return "outside_window"

    cfg = config if config is not None else owner_alerts.transport_config()
    if not cfg.ready:
        logger.info("[enroll-digest] owner_alert_unconfigured missing=%s", ",".join(cfg.missing))
        return "unconfigured"

    counts = await asyncio.to_thread(collect_counts, db, current)
    if not counts.should_send:
        logger.info("[enroll-digest] skipped=empty")
        return "empty"

    vn_date, slot = slot_info
    key = idempotency_key(vn_date, slot)
    email = build_digest_email(current, counts)
    send_fn = sender or owner_alerts.send_via_resend
    try:
        result = await send_fn(email, config=cfg, idempotency_key=key)
    except Exception as exc:  # noqa: BLE001 — never fail steps 1–8
        logger.error("[enroll-digest] send_error=%s slot=%s", type(exc).__name__, slot)
        return "send_failed"

    if result.ok:
        logger.info(
            "[enroll-digest] sent slot=%s total=%s failed_counts=%s",
            slot, counts.total, int(counts.has_failure),
        )
        return "sent"

    err = str(result.error or "")
    if err == "http_409:invalid_idempotent_request":
        logger.info("[enroll-digest] already_sent slot=%s key=%s", slot, key)
        return "already_sent"
    if err == "http_409:concurrent_idempotent_requests":
        logger.info("[enroll-digest] concurrent_in_flight slot=%s key=%s", slot, key)
        return "concurrent_in_flight"

    logger.error("[enroll-digest] send_failed slot=%s error=%s", slot, err or "unknown")
    return "send_failed"
