"""Pydantic schemas for learner notifications API (NOTIFY-0079 / G11-T09)."""

from __future__ import annotations

from typing import Literal, Optional

from pydantic import BaseModel


class NotificationTargetOut(BaseModel):
    type: str
    id: str


class NotificationOut(BaseModel):
    id: str
    kind: str
    severity: Literal["normal", "warning"]
    title: str
    body: Optional[str] = None
    action_label: Optional[str] = None
    target: NotificationTargetOut
    event_count: int
    last_event_at: str
    read_at: Optional[str] = None


class NotificationListOut(BaseModel):
    items: list[NotificationOut]
    next_cursor: Optional[str] = None


class NotificationSummaryOut(BaseModel):
    enabled: bool
    unread: int
    overdue: Optional[int] = None
    latest: list[NotificationOut]


class NotificationReadOut(BaseModel):
    id: str
    read_at: str


class NotificationReadAllOut(BaseModel):
    updated: int


class NotificationSettingsOut(BaseModel):
    email_enabled: bool
    result_ready: bool
    course_expiring: bool
    staff_notice: bool


class NotificationSettingsPatchIn(BaseModel):
    result_ready: Optional[bool] = None
    course_expiring: Optional[bool] = None
    staff_notice: Optional[bool] = None
