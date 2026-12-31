"""Response contracts for the authenticated identity/profile spine."""

from pydantic import BaseModel


class AuthMeResponse(BaseModel):
    id: str
    email: str | None
    display_name: str | None
    avatar_url: str | None
    role: str
    is_active: bool
    # ADMINAAL2-0032 FR-018: the account carries the staff suspension marker.
    suspended: bool = False
    permissions: list[str]
    # Gói J (859 Nhánh 2 B): True when live access-code lookup failed so the UI
    # avoids showing a locked/purchase card while backend gates stay fail-closed.
    permissions_unavailable: bool = False
    onboarding_completed: bool
    target_band: float | None
    exam_date: str | None
    self_level: str | None
    preferred_topics: list[str]
    vocab_bank_enabled: bool
    d1_enabled: bool
    d3_enabled: bool
    flashcard_enabled: bool
    vocab_curated_enabled: bool
    # LEARNERCORE-0063 FR-073: new learner UI flag (FR-072); absent = old UI.
    learner_v2_enabled: bool = False
    # COURSEACCESS-0055 FR-019: a course entitlement opens every Speaking mode
    # while credit_metering is on (separate from the access-code permissions).
    speaking_course_access: bool = False
    # LEARNER-CODE-EXPIRED-NOTICE-1 (D-1931): latest VN expiry date (YYYY-MM-DD)
    # per missing Speaking scope from unrevoked expired non-product codes.
    expired_scopes: dict[str, str] | None = None


class StudentPermissionsResponse(BaseModel):
    writing: bool
    speaking_practice_single: bool
    speaking_practice_part: bool
    speaking_practice_full: bool
    is_admin_override: bool
    permissions_unavailable: bool = False
    # LEARNER-CODE-EXPIRED-NOTICE-1 (D-1931): Writing expired-scope date only.
    expired_scopes: dict[str, str] | None = None


class AuthActiveStatusResponse(BaseModel):
    is_active: bool
    suspended: bool = False
    # LEARNERCORE-0063 FR-094: inactive accounts may open the learner_v2 open
    # pages; always false when suspended or when the flag cannot be read.
    learner_v2_enabled: bool = False


class AuthProfileBase(BaseModel):
    id: str
    email: str | None
    display_name: str | None
    avatar_url: str | None
    role: str
    is_active: bool
    onboarding_completed: bool
    target_band: float | None
    exam_date: str | None
    self_level: str | None
    preferred_topics: list[str]
    timezone: str
    weekly_goal: int
    notification_email: bool


class AuthProfileStats(BaseModel):
    total_sessions: int | None
    avg_band: float | None
    joined_at: str | None
    # Gói J (859 Nhánh 2 D): True when session aggregation failed (total_sessions is None).
    stats_unavailable: bool = False


class AuthProfileResponse(AuthProfileBase):
    joined_at: str | None
    stats: AuthProfileStats


class AuthProfileUpdateResponse(AuthProfileBase):
    pass


class AuthActivateResponse(BaseModel):
    success: bool
    message: str


class AuthActivatePreviewGrants(BaseModel):
    kind: str | None = None
    course_label: str | None = None
    cohort_label: str | None = None
    days: int | None = None
    expires_on: str | None = None
    ai_credits: int | None = None
    code_expires_on: str | None = None


class AuthActivatePreviewResponse(BaseModel):
    ok: bool
    grants: AuthActivatePreviewGrants
