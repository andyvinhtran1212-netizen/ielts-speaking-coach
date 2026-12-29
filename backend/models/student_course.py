"""Response model for GET /api/student/course (LEARNERCORE-0063 T15, plan.md)."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field


class CourseProgress(BaseModel):
    done: int
    total: int


class CourseOnlineRow(BaseModel):
    course_code: str
    product_slug: Optional[str] = None
    # Every product of this course the learner holds, for /course?product=<slug>.
    product_slugs: list[str] = Field(default_factory=list)
    title: str
    state: Literal["active", "expired"]
    days_left: Optional[int] = None
    starts_at: Optional[str] = None
    expires_at: Optional[str] = None
    can_renew: bool = False
    # Code of this course's open renewal order (/me/access), so the page can
    # link to /enroll/{code} instead of offering a second purchase.
    renew_order_code: Optional[str] = None
    progress: Optional[CourseProgress] = None
    credits_left: Optional[int] = None
    # Earliest upcoming renewal term for this course (COURSE-RENEWED-TWO-ROWS-1).
    next_starts_at: Optional[str] = None
    next_credits: Optional[int] = None


class CourseOtherProduct(BaseModel):
    slug: str
    title: str
    status: Literal["open", "coming_soon"]
    starts_at: Optional[str] = None


class CourseRepractice(BaseModel):
    course_code: str
    title: str


class CourseClass(BaseModel):
    name: Optional[str] = None
    teacher_name: Optional[str] = None
    course_title: Optional[str] = None
    repractice: list[CourseRepractice] = Field(default_factory=list)


class StudentCourseResponse(BaseModel):
    online: list[CourseOnlineRow] = Field(default_factory=list)
    other_products: list[CourseOtherProduct] = Field(default_factory=list)
    # `class` is a Python keyword; the wire name stays `class`.
    class_: Optional[CourseClass] = Field(default=None, alias="class")
    # The courses granted through a class or for re-practice (FR-032), whether
    # or not the learner is in a class. `class.repractice` holds the same list.
    repractice: list[CourseRepractice] = Field(default_factory=list)
    assigned_open: int = 0
    has_online: bool = False
    has_class: bool = False
    selected: Optional[str] = None
    degraded: list[Literal["online", "other_products", "class", "assigned_open"]] = Field(
        default_factory=list)

    model_config = {"populate_by_name": True}
