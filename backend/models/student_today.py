"""Response models for GET /api/student/today (LEARNERCORE-0063 T13, plan.md)."""

from __future__ import annotations

from typing import Any, Literal, Optional

from pydantic import AwareDatetime, BaseModel, Field


class TodayStudent(BaseModel):
    name: str


class TodayResumeItem(BaseModel):
    kind: Literal["speaking", "reading", "listening", "dictation", "writing"]
    title: str
    progress: Optional[dict[str, int]] = None
    href: str
    expires_at: Optional[str] = None
    class_due_at: Optional[str] = None
    class_closed: Optional[bool] = None


class TodayGoal(BaseModel):
    target_band: float
    exam_date: Optional[str] = None
    weeks_left: Optional[int] = None


class TodayNewResult(BaseModel):
    kind: Literal["writing", "speaking"]
    title: str
    returned_at: str
    key: str
    href: str
    seen: bool = False


class TodaySeenCursor(BaseModel):
    seen_until: str
    seen_key: str


class TodayRepeatError(BaseModel):
    label: str
    count: int
    of: int
    review_href: Optional[str] = None
    total_errors: int
    # True when recent practice could not be read, so corrected errors may still be listed.
    practice_events_unavailable: bool = False


class TodayReturningLast(BaseModel):
    skill: Literal["speaking", "reading", "listening", "writing"]
    title: str
    review_href: Optional[str] = None


class TodayReturning(BaseModel):
    days_away: int = Field(ge=7)
    last_day: str
    last: Optional[TodayReturningLast] = None


class StudentTodayResumeResponse(BaseModel):
    resume: list[TodayResumeItem]
    degraded: list[Literal["resume"]]


class TodayCompletedCourse(BaseModel):
    course_code: Optional[str] = None
    course_name: str
    lesson_count: int
    href: str


class TodayCredits(BaseModel):
    total: int
    by_kind: dict[str, int] = Field(default_factory=dict)
    by_skill: dict[str, int] = Field(default_factory=dict)
    # D-311: populated only when the entire usable balance belongs to one skill.
    skill_total: Optional[int] = None
    upcoming_balance: int = 0
    upcoming_from: Optional[str] = None
    has_source: bool = True
    metered: bool = False


class StudentTodayResponse(BaseModel):
    student: TodayStudent
    next_lesson: Optional[dict[str, Any]] = None
    completed_course: Optional[TodayCompletedCourse] = None
    # Same element shape as /api/class/my-assignments (routers/class_student).
    assigned: list[dict[str, Any]] = Field(default_factory=list)
    assigned_total_open: int = 0
    assigned_due_soon: int = 0
    assigned_due_later: int = 0
    assigned_overdue_old: int = 0
    resume: list[TodayResumeItem] = Field(default_factory=list)
    state: Literal["learning", "first_day", "order_pending", "no_course"]
    # TODAY-ONLINE-NO-LESSONS-1 (D-337): the caller is in an active class
    # cohort. Not derived from `access` (legacy classes have no access row).
    has_class: bool = False
    banner: Optional[Literal["expiring", "expired", "out_of_credits", "credits_upcoming"]] = None
    access: list[dict[str, Any]] = Field(default_factory=list)
    credits: Optional[TodayCredits] = None
    orders_open: list[dict[str, Any]] = Field(default_factory=list)
    goal: Optional[TodayGoal] = None
    new_results: list[TodayNewResult] = Field(default_factory=list)
    new_results_cursor: Optional[TodaySeenCursor] = None
    repeat_error: Optional[TodayRepeatError] = None
    returning: Optional[TodayReturning] = None
    trial_today_left: Optional[int] = None
    open_surveys: list[dict[str, Any]] = Field(default_factory=list)
    mock_exams: list[dict[str, Any]] = Field(default_factory=list)
    degraded: list[Literal["assigned", "resume", "goal", "new_results", "access", "course_state", "returning", "mock_exams"]] = Field(default_factory=list)


class TodaySeenRequest(BaseModel):
    seen_until: AwareDatetime
    seen_key: str = Field(min_length=3, max_length=80)
