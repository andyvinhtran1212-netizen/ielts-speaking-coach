"""CLASS-START-CLOSES-PRACTICE-1 (D-1245): the open attempt that a start would close.

Starting a Reading or Listening test closes the learner's other open attempt at the
same test. The page asks first, from the ``other_open_attempt`` field built here. The
field is only a notice: a failed read leaves it out and never stops the test opening,
and the start route stays the final check.
"""
from __future__ import annotations

import logging
from typing import Callable

from services import mock_paper_policy
from services.active_player_lifecycle import is_resume_active

logger = logging.getLogger(__name__)

MOCK_ATTEMPT_OPEN = "mock_attempt_open"


def attempt_source(row: dict) -> str:
    """What the attempt was started for: ``mock``, ``class`` or ``self``."""
    if row.get("sitting_id"):
        return "mock"
    return "class" if row.get("class_assignment_item_id") else "self"


def count_answered(answers) -> int:
    """Answers with text in them; a blank row is not work."""
    return sum(1 for a in (answers or []) if str((a or {}).get("user_answer") or "").strip())


def describe(row: dict, *, answered: int | None, closable: bool) -> dict:
    source = attempt_source(row)
    return {
        "source": source, "answered": answered, "updated_at": row.get("updated_at"), "closable": closable,
        **({"class_item": str(row["class_assignment_item_id"])} if source == "class" else {}),
    }


def mock_attempt_is_live(db, skill: str, row: dict) -> bool:
    """Whether the learner can still work on this attempt of a mock exam.

    The database's own resume check decides. Its refusal means the exam has ended, was
    voided or no longer owns the attempt. When it cannot tell, this raises (503, retry):
    an exam attempt is never closed on a guess.
    """
    if not is_resume_active(row):
        return False
    try:
        mock_paper_policy.guard_owned_attempt(db, skill, row, purpose="resume")
    except Exception as exc:
        refused = mock_paper_policy.database_policy_error(exc)
        if refused is None or refused.status_code == 503:
            raise
        return False
    return True


def best_effort(build: Callable[[], dict | None], *, skill: str) -> dict:
    """``{"other_open_attempt": …}``, or nothing when there is none or it cannot be read."""
    try:
        found = build()
    except Exception as exc:  # noqa: BLE001 — a notice must never stop the test opening
        logger.warning("[other-open-attempt] %s read failed: %s", skill, exc)
        return {}
    return {"other_open_attempt": found} if found else {}
