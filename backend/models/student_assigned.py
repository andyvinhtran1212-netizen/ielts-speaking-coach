"""Response model for GET /api/student/assigned (LEARNERCORE-0063 amendment 3,
T30a, FR-095..FR-099, FR-102, FR-103; plan.md "Bài được giao")."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

AssignedGroup = Literal["overdue", "todo", "awaiting_review", "returned"]
AssignedAction = Literal["start", "resume", "review_submitted", "result", "self_practice", "none"]


class StudentAssignedItem(BaseModel):
    """One element of /api/class/my-assignments, unchanged, plus four fields the
    new page reads instead of deriving them in the browser."""

    # The base element (item_id, state, submitted_at, assignment, ...) is passed
    # through exactly as `_visible_assignments` builds it.
    model_config = ConfigDict(extra="allow")

    item_id: str
    group: AssignedGroup
    action: AssignedAction
    accepting: bool
    self_practice_available: bool
    # Amendment 6 (T30c, FR-123): `class_assignments.lesson_id`, null when the
    # work is not tied to a class session and always for Writing gives.
    lesson_id: str | None = None
    # Item 1022 (D-1324): true only when a listening assignment with required
    # dictation has a submitted listening attempt and incomplete dictation.
    dictation_left: bool = False


class AssignedRepractice(BaseModel):
    code: str
    title: str


class StudentAssignedResponse(BaseModel):
    has_class: bool
    items: list[StudentAssignedItem] = Field(default_factory=list)
    # The number on the "Bài được giao" card, counted as /course and Today count
    # it (`student_today.build_assigned`); null when `items` could not be read.
    assigned_total_open: int | None = None
    # Active, started grants of kind "repractice" only (FR-102, D-681), whether or
    # not the learner is in a class; the page hides the block when empty.
    repractice: list[AssignedRepractice] = Field(default_factory=list)
    homework_stale: bool = False
    degraded: list[Literal["items", "repractice", "lesson_links"]] = Field(default_factory=list)
