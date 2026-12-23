"""Shared assignment reminder producer service (NOTIFY-0079 FR-015 / G11-T09).

Callers (staff routes) must enforce ``staff_scope`` authorization themselves
before invoking ``send_assignment_reminder``. Does not send email.
"""

from __future__ import annotations

import logging
from typing import Iterable, Optional

from database import supabase_admin
from services import notifications

logger = logging.getLogger(__name__)

_BATCH_SIZE = 500


def send_assignment_reminder(
    assignment_id: str,
    student_user_ids: Iterable[str],
    *,
    actor_id: str,
    vn_day: str,
    assignment_title: Optional[str] = None,
    due_at: Optional[str] = None,
    cohort_name: Optional[str] = None,
) -> dict[str, int]:
    """Send in-app reminders for ``assignment_id`` once per learner per VN day."""
    _ = actor_id  # accepted for caller audit signature parity
    if not notifications.is_notifications_enabled():
        return {"created": 0, "duplicate": 0}

    seen: set[str] = set()
    items: list[dict] = []
    aid = str(assignment_id)
    day = str(vn_day)
    params: dict = {}
    if assignment_title:
        params["assignment_title"] = str(assignment_title)[:120]
    if due_at:
        params["due_at"] = str(due_at)
    if cohort_name:
        params["cohort_name"] = str(cohort_name)[:120]

    for raw_uid in student_user_ids:
        uid = str(raw_uid or "").strip()
        if not uid or uid in seen:
            continue
        seen.add(uid)
        items.append({
            "user_id": uid,
            "kind": "reminder",
            "severity": "normal",
            "target": {"type": "class_item", "id": aid},
            "params": params,
            "group_key": None,
            "dedupe_key": f"remind:{aid}:{uid}:{day}",
        })

    if not items:
        return {"created": 0, "duplicate": 0}

    created = 0
    duplicate = 0
    for start in range(0, len(items), _BATCH_SIZE):
        chunk = items[start:start + _BATCH_SIZE]
        try:
            res = supabase_admin.rpc("fn_notify_batch", {"p_items": chunk}).execute()
            data = getattr(res, "data", None) or {}
            created += int(data.get("created") or 0)
            duplicate += int(data.get("duplicate") or 0)
        except Exception as exc:
            text = str(exc).lower()
            if "fn_notify_batch" in text and ("does not exist" in text or "pgrst202" in text or "42883" in text):
                return {"created": 0, "duplicate": 0}
            logger.warning("[notifications] reminder batch failed: %s", type(exc).__name__)
            raise
    return {"created": created, "duplicate": duplicate}
