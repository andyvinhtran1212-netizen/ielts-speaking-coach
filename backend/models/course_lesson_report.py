"""Pydantic response models for GET .../lesson-report (LESSONREPORT-0043).

Strict minimisation (FR-011 / AC7): carries only student identity needed for
class triage (student_id, name, student_code), state, markers, and counts.
Never carries question prompts, options, answer keys, explanations, why_wrong,
answer_given, email, phone, or user_id.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class CourseLessonReportAssignment(BaseModel):
    id: str
    title: str | None = None
    completion_mode: str
    due_at: str | None = None
    sealed: bool


class CourseLessonReportBank(BaseModel):
    id: str
    code: str | None = None
    title: str | None = None
    quiz_question_count: int


class CourseLessonReportTagSources(BaseModel):
    meta: int = 0
    skill: int = 0
    item_key: int = 0


class CourseLessonMeta(BaseModel):
    tag: str
    label: str
    total: int


class CourseLessonClassRow(BaseModel):
    tag: str
    correct: int
    total: int
    pct: float | None = None
    weak: bool = False
    weak_learners: int = 0


class CourseLessonReportClass(BaseModel):
    counted: int
    assigned: int
    sample_low: bool
    lessons: list[CourseLessonClassRow]
    weakest: list[str]


class CourseLessonLearnerCell(BaseModel):
    tag: str
    correct: int
    answered: int
    total: int
    pct: float | None = None
    weak: bool = False


class CourseLessonLearnerRow(BaseModel):
    student_id: str
    name: str | None = None
    student_code: str | None = None
    state: Literal[
        "no_account", "untouched", "in_progress", "graded", "timed_out", "unreadable",
    ]
    unreadable: bool = False
    moved_or_archived: bool = False
    score: float | None = None
    score_mismatch: bool = False
    reconciled: bool = False
    baseline: Literal["first_attempt"] | None = None
    quiz_only: bool = True
    lessons: list[CourseLessonLearnerCell] = Field(default_factory=list)
    weakest: list[str] = Field(default_factory=list)


class CourseLessonReport(BaseModel):
    model_config = ConfigDict(populate_by_name=True)

    assignment: CourseLessonReportAssignment
    bank: CourseLessonReportBank
    lesson_tags: Literal["complete", "partial", "none"]
    untagged_count: int = 0
    tag_sources: CourseLessonReportTagSources
    tag_conflicts: int = 0
    excluded_sections: list[str] = Field(default_factory=list)
    revision_state: Literal["verified", "keys_verified", "unknown"]
    weak_pct: int = 60
    lessons: list[CourseLessonMeta]
    class_result: CourseLessonReportClass = Field(alias="class")
    learners: list[CourseLessonLearnerRow]
    unmatched_answers: int = 0
    stale: bool = False
    warnings: list[str] = Field(default_factory=list)
