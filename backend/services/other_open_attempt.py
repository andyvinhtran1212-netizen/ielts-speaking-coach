"""CLASS-START-CLOSES-PRACTICE-1 (D-1245): the open attempt that a start would close.

Starting a Reading or Listening test closes the learner's other open attempt at the
same test. The page asks first, from the ``other_open_attempt`` field built here. The
field is only a notice: a failed read leaves it out and never stops the test opening.

The start route is the final check: a page that asks sends ``agreed_to_close``, the
attempts the learner agreed to give up and how many answers each had. ``ids_to_close``
reads them again, and refuses (409 ``other_attempt_open``) when one holds more than that.
A page that does not send the list is an older one and starts as it always did.
"""
from __future__ import annotations

import logging
from typing import Callable, Iterable

from fastapi import HTTPException
from pydantic import BaseModel, Field

from services import mock_paper_policy
from services.active_player_lifecycle import is_resume_active

logger = logging.getLogger(__name__)

MOCK_ATTEMPT_OPEN = "mock_attempt_open"
OTHER_ATTEMPT_OPEN = "other_attempt_open"


class AgreedClose(BaseModel):
    """An open attempt the learner agreed to close, as the page showed it."""

    attempt_id: str = Field(max_length=64)
    answered: int = Field(ge=0)


def attempt_source(row: dict) -> str:
    """What the attempt was started for: ``mock``, ``class`` or ``self``."""
    if row.get("sitting_id"):
        return "mock"
    return "class" if row.get("class_assignment_item_id") else "self"


def count_answered(answers) -> int:
    """Answers with text in them; a blank row is not work."""
    return sum(1 for a in (answers or []) if str((a or {}).get("user_answer") or "").strip())


def describe(row: dict, *, answered: int | None, closable: bool, closes: list[dict] | None = None) -> dict:
    source = attempt_source(row)
    return {
        "source": source, "answered": answered, "updated_at": row.get("updated_at"), "closable": closable,
        **({"class_item": str(row["class_assignment_item_id"])} if source == "class" else {}),
        **({"closes": closes} if closes else {}),
    }


def describe_closing(rows: list[tuple[dict, int]]) -> dict:
    """The attempts a start closes, each with its number of answers. The one with the
    most work speaks for them; ``closes`` lists them all."""
    row, answered = max(rows, key=lambda r: (r[1], str(r[0].get("updated_at") or "")))
    return describe(row, answered=answered, closable=True, closes=[
        {"attempt_id": str(r["id"]), "source": attempt_source(r), "answered": n} for r, n in rows])


def ids_to_close(rows: list[dict], answered_of: Callable[[dict], int], agreed: Iterable[AgreedClose]) -> list[str]:
    """The ids of ``rows`` a start may close, or 409 with every attempt it would close.

    An attempt past its resume window cannot be opened again and the page never names
    it, so it is closed without a question. A failure of ``answered_of`` is the caller's."""
    allowed = {item.attempt_id: item.answered for item in agreed}
    usable = [(row, answered_of(row)) for row in rows if is_resume_active(row)]
    if any(answered > allowed.get(str(row["id"]), 0) for row, answered in usable):
        raise HTTPException(409, {"reason": OTHER_ATTEMPT_OPEN, "other_open_attempt": describe_closing(usable)})
    return [str(row["id"]) for row in rows]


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
