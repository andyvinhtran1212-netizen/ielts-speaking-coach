"""Response models for GET /admin/dashboard/exam-rooms (Mục 1267 · D-1662)."""
from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel, Field

RoomStatus = Literal["ok", "unavailable", "not_open"]


class ExamRoomBucketOut(BaseModel):
    started: int = Field(ge=0)
    mature: int = Field(ge=0)
    submitted: int = Field(ge=0)
    submitted_mature: int = Field(ge=0)
    unsubmitted_after_24h: int = Field(ge=0)
    open: int = Field(ge=0)
    submit_rate: Optional[float] = Field(default=None, ge=0, le=1)
    median_minutes: Optional[float] = Field(default=None, ge=0)
    low_volume: bool = False
    restarted: Optional[int] = Field(default=None, ge=0)
    no_answer: Optional[int] = Field(default=None, ge=0)
    answered_incomplete: Optional[int] = Field(default=None, ge=0)


class ExamRoomDayOut(ExamRoomBucketOut):
    date: str


class ExamRoomOut(BaseModel):
    key: str
    label: str
    group: Literal["listening", "reading", "speaking", "writing", "mock"]
    status: RoomStatus
    note: Optional[str] = None
    unsubmitted_label: str = "Chưa nộp sau 24 giờ"
    median_includes_grading: bool = False
    has_restarted: bool = False
    has_speaking_split: bool = False
    last_7: Optional[ExamRoomBucketOut] = None
    prev_7: Optional[ExamRoomBucketOut] = None
    days: list[ExamRoomDayOut] = Field(default_factory=list)


class ExamRoomsDailyOut(BaseModel):
    days: int = Field(ge=1, le=90)
    timezone: str = "Asia/Ho_Chi_Minh"
    generated_at: str
    window_start: str
    window_end: str
    maturity_hours: int = 24
    cache_ttl_seconds: int = 300
    low_volume_threshold: int = 20
    excluded_accounts_failed: bool = False
    disclaimer: str
    rooms: list[ExamRoomOut]
