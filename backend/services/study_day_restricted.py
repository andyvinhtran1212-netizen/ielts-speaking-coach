"""Service-role reader for streak sources without direct learner RLS/column GRANTs.

`class_assignment_items` (mig 177), `mock_exam_sittings` (mig 146),
`vocab_unit_attempts` (mig 235), `reading_test_attempts` /
`listening_test_attempts` (`submitted_at` revoked from `authenticated` in mig 306),
and `writing_self_practice_sessions` (mig 515) cannot be read directly via a
learner JWT client (`writing_assignments` is included in `STUDENT_STUDY_SOURCES`
via the same single `students` lookup). Keeping their narrowly scoped `user_id`
lookup in this separate service-role module lets `dashboard_aggregator` and
`routers/dashboard` remain strictly JWT-scoped for all learner-RLS tables while
ensuring cross-skill streak parity across all surfaces.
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
    lookback_days: int = 784,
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

    days.update(
        study_day.collect_student_study_days(
            supabase_admin,
            user_id,
            cutoff_iso=cutoff_iso,
            log_prefix="restricted study_day",
        )
    )

    return days
