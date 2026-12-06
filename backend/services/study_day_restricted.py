"""Service-role reader for streak sources without direct learner RLS policies.

`class_assignment_items` (mig 177) and `writing_self_practice_sessions`
(mig 515) are intentionally restricted from direct `authenticated` JWT reads.
Keeping their narrowly scoped `user_id` lookup in this separate service-role
module lets `dashboard_aggregator` and `routers/dashboard` remain strictly
JWT-scoped for all learner-RLS tables while ensuring cross-skill streak
parity when a learner only submits class assignments or self-practice writing.
"""

from __future__ import annotations

import logging
from datetime import date, datetime
from typing import Optional

from database import supabase_admin
from services import study_day

logger = logging.getLogger(__name__)


def collect_restricted_study_days(
    user_id: str,
    *,
    now: Optional[datetime] = None,
    lookback_days: int = 400,
) -> set[date]:
    """Return Vietnam study dates from service-role-only tables for verified `user_id`."""
    if not isinstance(user_id, str) or not user_id.strip():
        return set()

    cutoff_iso = study_day.streak_cutoff_iso(now=now, lookback_days=lookback_days)
    days: set[date] = set()

    for table, ts_col in study_day.RESTRICTED_STUDY_USER_SOURCES:
        try:
            days.update(
                study_day._fetch_table_days(
                    supabase_admin,
                    table,
                    "user_id",
                    user_id,
                    ts_col,
                    cutoff_iso=cutoff_iso,
                )
            )
        except Exception as exc:
            logger.debug("restricted study_day source %s failed: %s", table, type(exc).__name__)

    try:
        s_res = (
            supabase_admin.table("students")
            .select("id")
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
        student_rows = s_res.data or []
        student_id = student_rows[0].get("id") if student_rows else None
        if student_id:
            days.update(
                study_day._fetch_table_days(
                    supabase_admin,
                    "class_assignment_items",
                    "student_id",
                    str(student_id),
                    "submitted_at",
                    cutoff_iso=cutoff_iso,
                )
            )
    except Exception as exc:
        logger.debug("restricted study_day class_assignment_items failed: %s", type(exc).__name__)

    return days
