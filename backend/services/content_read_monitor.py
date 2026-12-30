"""In-process monitor for high-volume distinct content reads (CONTENT-READ-BURST-1).

Step 1 (Mục 700 · D-824): count and report only — never blocks any learner.

Important limitations (accepted for step 1):
- State lives in process memory only; restarts or multiple workers/replicas
  may UNDERCOUNT (never overcount) per-user distinct opens.
- Admin and teacher/instructor accounts are excluded.
- At most one ``error_logs`` row per user per 6 hours (level ``warning``,
  source ``backend``, fixed message so /admin/incidents groups into one issue).
- Emits one daily server log line with aggregate peak buckets only
  (``ge_10``, ``ge_20``, ``ge_30``, ``ge_40``) and process id — no user IDs.
- All errors inside counting, role lookup, or DB logging are swallowed so a
  monitoring hiccup can never affect learner HTTP responses.
"""

from __future__ import annotations

import logging
import os
import threading
import time
from collections import Counter, OrderedDict
from datetime import datetime, timezone
from typing import Callable, Optional

logger = logging.getLogger(__name__)

WINDOW_SECONDS = 3600
ALERT_THRESHOLD = 40
STAFF_CHECK_THRESHOLD = 10
ALERT_COOLDOWN_SECONDS = 6 * 3600
ROLE_LOOKUP_RETRY_SECONDS = 5 * 60
MAX_TRACKED_USERS = 5000
STAFF_CACHE_TTL_SECONDS = 3600
ALERT_MESSAGE = "Một tài khoản mở nhiều bài khác nhau trong một giờ"
_STAFF_ROLES = frozenset({"admin", "instructor", "teacher"})
_PEAK_BUCKETS = (10, 20, 30, 40)

_LOCK = threading.Lock()
# user_id -> { (kind, item_id): last_open_epoch_seconds }
_USER_OPENS: OrderedDict[str, dict[tuple[str, str], float]] = OrderedDict()
# user_id -> last_alert_epoch_seconds
_LAST_ALERT_AT: OrderedDict[str, float] = OrderedDict()
# user_id -> (is_staff, expires_at_epoch_seconds)
_STAFF_CACHE: OrderedDict[str, tuple[bool, float]] = OrderedDict()
# user_ids with an in-flight background role lookup
_STAFF_LOOKUP_INFLIGHT: set[str] = set()
# After a failed role read: no new read for this account before this time.
_ROLE_RETRY_AT: OrderedDict[str, float] = OrderedDict()
# Daily peak distinct-item count per user (no user_id is ever logged)
_CURRENT_DAY: Optional[str] = None
_DAILY_PEAKS: OrderedDict[str, int] = OrderedDict()


def _utc_day(now: float) -> str:
    return datetime.fromtimestamp(now, tz=timezone.utc).strftime("%Y-%m-%d")


def _prune_bounded(mapping: OrderedDict, max_size: int) -> None:
    while len(mapping) > max_size:
        mapping.popitem(last=False)


def _default_lookup_role(user_id: str) -> Optional[str]:
    from database import supabase_admin

    res = (
        supabase_admin.table("users")
        .select("role")
        .eq("id", str(user_id))
        .limit(1)
        .execute()
    )
    rows = getattr(res, "data", None) or []
    if not rows:
        return None
    role = rows[0].get("role") if isinstance(rows[0], dict) else None
    return str(role).strip().lower() if role else None


def _default_insert_error_log(payload: dict) -> None:
    from database import supabase_admin

    supabase_admin.table("error_logs").insert(payload).execute()


def _emit_daily_summary_locked(day: str) -> None:
    peaks = list(_DAILY_PEAKS.values())
    counts = {b: sum(1 for v in peaks if v >= b) for b in _PEAK_BUCKETS}
    logger.info(
        "content_read_burst_daily day=%s pid=%d tracked_users=%d ge_10=%d ge_20=%d ge_30=%d ge_40=%d",
        day,
        os.getpid(),
        len(peaks),
        counts[10],
        counts[20],
        counts[30],
        counts[40],
    )


def _roll_day_locked(now: float) -> None:
    global _CURRENT_DAY
    today = _utc_day(now)
    if _CURRENT_DAY is None:
        _CURRENT_DAY = today
        return
    if today != _CURRENT_DAY:
        _emit_daily_summary_locked(_CURRENT_DAY)
        _DAILY_PEAKS.clear()
        _CURRENT_DAY = today


def emit_daily_summary(now: Optional[float] = None) -> None:
    """Emit the current day's aggregate summary log line (counts + pid only)."""
    ts = time.time() if now is None else float(now)
    with _LOCK:
        day = _CURRENT_DAY or _utc_day(ts)
        _emit_daily_summary_locked(day)


def _lookup_and_cache_role(
    user_id: str,
    role_lookup: Callable[[str], Optional[str]],
    now: float,
) -> Optional[bool]:
    """Lookup user role once, cache it, and purge staff from peaks/opens.

    Returns ``True`` (staff), ``False`` (non-staff), or ``None`` if lookup failed.
    """
    try:
        role = role_lookup(user_id)
        is_staff = bool(role and role.strip().lower() in _STAFF_ROLES)
        with _LOCK:
            _STAFF_CACHE[user_id] = (is_staff, now + STAFF_CACHE_TTL_SECONDS)
            _STAFF_CACHE.move_to_end(user_id)
            _ROLE_RETRY_AT.pop(user_id, None)
            _prune_bounded(_STAFF_CACHE, MAX_TRACKED_USERS)
            if is_staff:
                _USER_OPENS.pop(user_id, None)
                _DAILY_PEAKS.pop(user_id, None)
                _LAST_ALERT_AT.pop(user_id, None)
        return is_staff
    except Exception as exc:  # noqa: BLE001 — monitoring must never fail a learner
        logger.warning("[content_read_monitor] role lookup failed: %s", exc.__class__.__name__)
        with _LOCK:
            _ROLE_RETRY_AT[user_id] = now + ROLE_LOOKUP_RETRY_SECONDS
            _ROLE_RETRY_AT.move_to_end(user_id)
            _prune_bounded(_ROLE_RETRY_AT, MAX_TRACKED_USERS)
        return None
    finally:
        with _LOCK:
            _STAFF_LOOKUP_INFLIGHT.discard(user_id)


def _maybe_report_burst(
    user_id: str,
    payload: dict,
    *,
    role_known: bool,
    role_lookup: Callable[[str], Optional[str]],
    writer: Callable[[dict], None],
    now: float,
) -> None:
    try:
        if not role_known:
            is_staff = _lookup_and_cache_role(user_id, role_lookup, now)
            if is_staff is None:
                # Transient role lookup failure: retry after a short cooldown instead
                # of suppressing alerts for the full 6-hour window.
                with _LOCK:
                    _LAST_ALERT_AT[user_id] = now - ALERT_COOLDOWN_SECONDS + ROLE_LOOKUP_RETRY_SECONDS
                    _LAST_ALERT_AT.move_to_end(user_id)
                    _prune_bounded(_LAST_ALERT_AT, MAX_TRACKED_USERS)
                return
            if is_staff:
                return
        writer(payload)
    except Exception as exc:  # noqa: BLE001 — monitoring must never fail a learner
        logger.warning("[content_read_monitor] report failed: %s", exc.__class__.__name__)


def note_open(
    user_id: Optional[str],
    kind: str,
    item_id: str,
    *,
    role: Optional[str] = None,
    now: Optional[float] = None,
    background: bool = True,
    writer: Optional[Callable[[dict], None]] = None,
    role_lookup: Optional[Callable[[str], Optional[str]]] = None,
) -> bool:
    """Record one successful content open for ``user_id``.

    Returns ``True`` when this call triggered an alert dispatch, ``False`` otherwise.
    Never raises.
    """
    try:
        if not user_id or not kind or not item_id:
            return False
        uid = str(user_id).strip()
        k = str(kind).strip()
        mid = str(item_id).strip()
        if not uid or not k or not mid:
            return False

        norm_role = str(role).strip().lower() if role is not None else None
        if norm_role in _STAFF_ROLES:
            with _LOCK:
                _USER_OPENS.pop(uid, None)
                _DAILY_PEAKS.pop(uid, None)
            return False

        ts = time.time() if now is None else float(now)
        cutoff = ts - WINDOW_SECONDS
        alert_payload: Optional[dict] = None
        should_check_role = False
        role_known = norm_role is not None

        with _LOCK:
            _roll_day_locked(ts)

            cached_staff = _STAFF_CACHE.get(uid)
            if cached_staff is not None:
                is_staff, expires_at = cached_staff
                if ts < expires_at:
                    if is_staff:
                        _USER_OPENS.pop(uid, None)
                        _DAILY_PEAKS.pop(uid, None)
                        return False
                    role_known = True
                else:
                    _STAFF_CACHE.pop(uid, None)

            items = _USER_OPENS.get(uid)
            if items is None:
                items = {}
                _USER_OPENS[uid] = items
            else:
                _USER_OPENS.move_to_end(uid)
                expired = [key for key, opened_at in items.items() if opened_at < cutoff]
                for key in expired:
                    del items[key]

            items[(k, mid)] = ts
            _prune_bounded(_USER_OPENS, MAX_TRACKED_USERS)

            unique_count = len(items)
            prev_peak = _DAILY_PEAKS.get(uid, 0)
            if unique_count > prev_peak:
                _DAILY_PEAKS[uid] = unique_count
            _DAILY_PEAKS.move_to_end(uid)
            _prune_bounded(_DAILY_PEAKS, MAX_TRACKED_USERS)

            # Both paths below may read the role; neither does so during the backoff.
            role_backoff = not role_known and ts < _ROLE_RETRY_AT.get(uid, 0.0)
            if unique_count > ALERT_THRESHOLD and not role_backoff:
                last_alert = _LAST_ALERT_AT.get(uid)
                if last_alert is None or (ts - last_alert) >= ALERT_COOLDOWN_SECONDS:
                    # Keep cooldown set even if the insert fails to avoid retry storms.
                    _LAST_ALERT_AT[uid] = ts
                    _LAST_ALERT_AT.move_to_end(uid)
                    _prune_bounded(_LAST_ALERT_AT, MAX_TRACKED_USERS)
                    by_kind = Counter(item_kind for item_kind, _ in items.keys())
                    alert_payload = {
                        "level": "warning",
                        "source": "backend",
                        "user_id": uid,
                        "message": ALERT_MESSAGE,
                        "extra": {
                            "unique_count": unique_count,
                            "by_kind": dict(sorted(by_kind.items())),
                            "window_minutes": WINDOW_SECONDS // 60,
                            "threshold": ALERT_THRESHOLD,
                            "pid": os.getpid(),
                        },
                    }
            if (
                alert_payload is None
                and not role_known
                and not role_backoff
                and unique_count >= STAFF_CHECK_THRESHOLD
                and uid not in _STAFF_LOOKUP_INFLIGHT
            ):
                _STAFF_LOOKUP_INFLIGHT.add(uid)
                should_check_role = True

        lookup_fn = role_lookup or _default_lookup_role
        if should_check_role:
            if background:
                thread = threading.Thread(
                    target=_lookup_and_cache_role,
                    args=(uid, lookup_fn, ts),
                    daemon=True,
                    name="content-read-role-check",
                )
                thread.start()
            else:
                _lookup_and_cache_role(uid, lookup_fn, ts)

        if alert_payload is None:
            return False

        write_fn = writer or _default_insert_error_log
        if background:
            thread = threading.Thread(
                target=_maybe_report_burst,
                args=(uid, alert_payload),
                kwargs={
                    "role_known": role_known,
                    "role_lookup": lookup_fn,
                    "writer": write_fn,
                    "now": ts,
                },
                daemon=True,
                name="content-read-burst-log",
            )
            thread.start()
        else:
            _maybe_report_burst(
                uid,
                alert_payload,
                role_known=role_known,
                role_lookup=lookup_fn,
                writer=write_fn,
                now=ts,
            )
        return True
    except Exception as exc:  # noqa: BLE001 — monitoring must never fail a learner
        logger.warning("[content_read_monitor] note_open failed: %s", exc.__class__.__name__)
        return False


def reset_for_tests() -> None:
    """Clear all in-process state (for unit tests only)."""
    global _CURRENT_DAY
    with _LOCK:
        _USER_OPENS.clear()
        _LAST_ALERT_AT.clear()
        _STAFF_CACHE.clear()
        _STAFF_LOOKUP_INFLIGHT.clear()
        _ROLE_RETRY_AT.clear()
        _DAILY_PEAKS.clear()
        _CURRENT_DAY = None
