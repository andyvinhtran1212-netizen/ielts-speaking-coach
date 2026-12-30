"""HOMEWORK-ROOM-DONE-1 (Mục 1430 · D-1909): read-only homework completion lookup.

Lets the Listening and Reading exam rooms tell whether a homework item
(``class_assignment_item_id``) already has a submitted attempt by the caller —
without changing the shape of ``attempts/in-progress`` and without ever
returning a score.

Security invariant: ownership of ``class_item_id`` and matching ``(skill,
test_id)`` are verified BEFORE any attempt row is queried. Another learner's
item, a missing item, or a mismatched test/skill returns ``attempt=None``.

Ledger read rule: ``class_result_recorded`` is ``True`` only when
``class_assignment_items.submitted_at`` is populated. If the separate ledger
read raises, it logs one warning and reports ``class_result_recorded=False``
rather than failing the read.
"""

from __future__ import annotations

import logging
from typing import Any, Literal, Optional

from pydantic import BaseModel, ConfigDict

logger = logging.getLogger(__name__)

_ATTEMPT_TABLES: dict[str, str] = {
    "listening": "listening_test_attempts",
    "reading": "reading_test_attempts",
}


class HomeworkSubmittedAttemptOut(BaseModel):
    """Latest submitted attempt for one owned homework item (never carries a score)."""

    model_config = ConfigDict(extra="forbid")

    attempt_id: str
    submitted_at: str
    class_result_recorded: bool


class HomeworkDoneReadResponse(BaseModel):
    model_config = ConfigDict(extra="forbid")

    attempt: Optional[HomeworkSubmittedAttemptOut] = None


def _verify_owned_class_item(
    db: Any,
    *,
    skill: Literal["listening", "reading"],
    user_id: str,
    test_id: str,
    class_item_id: str,
) -> Optional[str]:
    """Return the caller's ``student_id`` iff ``class_item_id`` belongs to them
    and its assignment matches ``(skill, test_id)``. Otherwise ``None``.

    Does NOT enforce open/deadline/cohort-membership/archive gates: a learner
    revisiting a submitted homework after close/archive must still see that it
    was already handed in.
    """
    student_rows = (
        db.table("students")
        .select("id")
        .eq("user_id", user_id)
        .limit(1)
        .execute()
        .data
        or []
    )
    if not student_rows:
        return None
    student_id = str(student_rows[0].get("id") or "").strip()
    if not student_id:
        return None

    item_rows = (
        db.table("class_assignment_items")
        .select("id, assignment_id")
        .eq("id", class_item_id)
        .eq("student_id", student_id)
        .limit(1)
        .execute()
        .data
        or []
    )
    if not item_rows:
        return None
    assignment_id = str(item_rows[0].get("assignment_id") or "").strip()
    if not assignment_id:
        return None

    assignment_rows = (
        db.table("class_assignments")
        .select("id, skill, content_id")
        .eq("id", assignment_id)
        .limit(1)
        .execute()
        .data
        or []
    )
    if not assignment_rows:
        return None
    assignment = assignment_rows[0]
    if str(assignment.get("skill") or "") != skill:
        return None
    if str(assignment.get("content_id") or "") != str(test_id):
        return None
    return student_id


def _is_class_result_recorded(
    db: Any,
    *,
    skill: str,
    class_item_id: str,
    student_id: str,
) -> bool:
    """True when ``class_assignment_items.submitted_at`` is set; False on read error."""
    try:
        rows = (
            db.table("class_assignment_items")
            .select("submitted_at")
            .eq("id", class_item_id)
            .eq("student_id", student_id)
            .limit(1)
            .execute()
            .data
            or []
        )
        return bool(rows and rows[0].get("submitted_at"))
    except Exception as exc:
        logger.warning(
            "[homework_done_read] ledger read failed skill=%s item=%s err=%s",
            skill,
            class_item_id,
            type(exc).__name__,
        )
        return False


def read_homework_done(
    db: Any,
    *,
    skill: Literal["listening", "reading"],
    user_id: str,
    test_id: str,
    class_item_id: str,
) -> HomeworkDoneReadResponse:
    """Return the caller's latest submitted attempt for ``(skill, test_id, class_item_id)``."""
    attempt_table = _ATTEMPT_TABLES[skill]
    try:
        student_id = _verify_owned_class_item(
            db,
            skill=skill,
            user_id=user_id,
            test_id=test_id,
            class_item_id=class_item_id,
        )
    except Exception as exc:
        logger.warning(
            "[homework_done_read] ownership check failed skill=%s item=%s err=%s",
            skill,
            class_item_id,
            type(exc).__name__,
        )
        return HomeworkDoneReadResponse(attempt=None)

    if not student_id:
        return HomeworkDoneReadResponse(attempt=None)

    rows = (
        db.table(attempt_table)
        .select("id, submitted_at")
        .eq("user_id", user_id)
        .eq("test_id", test_id)
        .eq("class_assignment_item_id", class_item_id)
        .eq("status", "submitted")
        .is_("sitting_id", "null")
        .order("submitted_at", desc=True)
        .order("id", desc=True)
        .limit(1)
        .execute()
        .data
        or []
    )
    if not rows:
        return HomeworkDoneReadResponse(attempt=None)

    latest = rows[0]
    attempt_id = str(latest.get("id") or "").strip()
    submitted_at = latest.get("submitted_at")
    if not attempt_id or not submitted_at:
        return HomeworkDoneReadResponse(attempt=None)

    recorded = _is_class_result_recorded(
        db,
        skill=skill,
        class_item_id=class_item_id,
        student_id=student_id,
    )
    return HomeworkDoneReadResponse(
        attempt=HomeworkSubmittedAttemptOut(
            attempt_id=attempt_id,
            submitted_at=str(submitted_at),
            class_result_recorded=recorded,
        )
    )
