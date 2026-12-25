"""Canonical Vietnam study-day (Asia/Ho_Chi_Minh, UTC+7) helpers for streaks and daily quotas.

All learner-facing daily resets and cross-skill streaks share one calendar
boundary: 00:00 Asia/Ho_Chi_Minh (UTC+7, no DST).

This module is intentionally free of database/config/router imports so both
service-role paths (home summary, admin learner profile, rate limiters) and
JWT-scoped paths (dashboard_aggregator, which pins HIGH-1 decoupling from
supabase_admin) can share the same implementation.
"""

from __future__ import annotations

import logging
import re
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, NamedTuple, Optional
from zoneinfo import ZoneInfo

from fastapi import HTTPException

logger = logging.getLogger(__name__)

VN_TZ = ZoneInfo("Asia/Ho_Chi_Minh")

# Cross-skill study activity sources keyed by user_id -> (table, timestamp column).
# Split into learner-JWT-readable sources vs sources whose RLS/column GRANTs
# restrict `authenticated` SELECT (served via `study_day_restricted`).
LEARNER_CORE_STUDY_USER_SOURCES: tuple[tuple[str, str], ...] = (
    ("sessions", "started_at"),
    ("article_views", "last_viewed_at"),
    # Reopening an article overwrites last_viewed_at; the first view keeps its day.
    ("article_views", "created_at"),
    ("user_vocabulary", "created_at"),
    ("vocabulary_exercise_attempts", "attempted_at"),
    ("flashcard_review_log", "reviewed_at"),
    ("quiz_sessions", "started_at"),
    ("listening_attempts", "created_at"),
)

# Mig 306 revokes `submitted_at` from `authenticated` on test attempt tables.
RESTRICTED_CORE_STUDY_USER_SOURCES: tuple[tuple[str, str], ...] = (
    ("reading_test_attempts", "submitted_at"),
    ("listening_test_attempts", "submitted_at"),
)

CORE_STUDY_USER_SOURCES: tuple[tuple[str, str], ...] = (
    LEARNER_CORE_STUDY_USER_SOURCES + RESTRICTED_CORE_STUDY_USER_SOURCES
)

# Tables introduced by optional / post-main migrations; pre-migration DBs may
# omit them without invalidating the learner's streak.
LEARNER_OPTIONAL_STUDY_USER_SOURCES: tuple[tuple[str, str], ...] = (
    ("course_lesson_progress", "opened_at"),
    # Reopening a lesson overwrites opened_at; the completion keeps its day.
    ("course_lesson_progress", "completed_at"),
    ("dictation_sessions", "completed_at"),
)

# Optional tables without direct `authenticated` SELECT RLS (mig 146, mig 235, mig 515).
RESTRICTED_OPTIONAL_STUDY_USER_SOURCES: tuple[tuple[str, str], ...] = (
    ("vocab_unit_attempts", "created_at"),
    ("writing_self_practice_sessions", "submitted_at"),
    ("mock_exam_sittings", "writing_submitted_at"),
)

# Cross-skill study sources keyed by student_id -> (table, timestamp column).
STUDENT_STUDY_SOURCES: tuple[tuple[str, str], ...] = (
    ("class_assignment_items", "submitted_at"),
    ("writing_assignments", "submitted_at"),
)

RESTRICTED_STUDY_USER_SOURCES: tuple[tuple[str, str], ...] = (
    RESTRICTED_CORE_STUDY_USER_SOURCES + RESTRICTED_OPTIONAL_STUDY_USER_SOURCES
)

OPTIONAL_STUDY_USER_SOURCES: tuple[tuple[str, str], ...] = (
    LEARNER_OPTIONAL_STUDY_USER_SOURCES + RESTRICTED_OPTIONAL_STUDY_USER_SOURCES
)

_OPTIONAL_TABLES = frozenset(table for table, _ in OPTIONAL_STUDY_USER_SOURCES)

STUDY_USER_SOURCES: tuple[tuple[str, str], ...] = (
    CORE_STUDY_USER_SOURCES + OPTIONAL_STUDY_USER_SOURCES
)

# Tables whose primary/ordering key is not `id` (e.g. composite PKs).
TABLE_KEY_COLUMNS: dict[str, str] = {
    "course_lesson_progress": "lesson_id",
}

_PAGE_SIZE = 1000


def table_key_column(table: str) -> str:
    """Return the canonical key column for pagination on `table`."""
    return TABLE_KEY_COLUMNS.get(table, "id")


def parse_utc(value: Any) -> Optional[datetime]:
    """Parse an ISO-8601 timestamp or datetime into timezone-aware UTC."""
    if isinstance(value, datetime):
        parsed = value
    elif isinstance(value, str) and value.strip():
        try:
            parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def vn_now(now: Optional[datetime] = None) -> datetime:
    """Return `now` (default current instant) in Asia/Ho_Chi_Minh."""
    instant = parse_utc(now) if now is not None else datetime.now(timezone.utc)
    if instant is None:
        instant = datetime.now(timezone.utc)
    return instant.astimezone(VN_TZ)


def vn_today(now: Optional[datetime] = None) -> date:
    """Calendar date in Asia/Ho_Chi_Minh."""
    return vn_now(now).date()


def vn_day(value: Any) -> Optional[date]:
    """Map a timestamp/datetime to its Asia/Ho_Chi_Minh calendar date."""
    parsed = parse_utc(value)
    return parsed.astimezone(VN_TZ).date() if parsed is not None else None


def vn_day_start_utc(now: Optional[datetime] = None) -> datetime:
    """Start of today (00:00:00 Asia/Ho_Chi_Minh) expressed in UTC (+00:00).

    Expressing the boundary in UTC preserves the exact instant in PostgreSQL
    `timestamptz` filters while keeping lexicographical ISO-string comparisons
    in offline test fakes aligned with `+00:00` timestamps.
    """
    day = vn_today(now)
    return datetime.combine(day, time.min, VN_TZ).astimezone(timezone.utc)


def vn_next_midnight(now: Optional[datetime] = None) -> datetime:
    """Next 00:00:00 in Asia/Ho_Chi_Minh (reset_at for daily quotas)."""
    day = vn_today(now) + timedelta(days=1)
    return datetime.combine(day, time.min, VN_TZ)


_PURE_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$", re.ASCII)
_TZ_OFFSET_RE = r"(?:[Zz]|[+-](?:0\d|1[0-5])(?::?[0-5]\d)?)"
_EXTENDED_DATETIME_RE = re.compile(
    rf"^\d{{4}}-\d{{2}}-\d{{2}}[Tt ]\d{{2}}:\d{{2}}(?::\d{{2}}(?:\.\d{{1,9}})?)?{_TZ_OFFSET_RE}?$",
    re.ASCII,
)
_BASIC_DATETIME_RE = re.compile(
    rf"^\d{{8}}[Tt](\d{{4}})(\d{{2}}(?:\.\d{{1,9}})?)?{_TZ_OFFSET_RE}?$",
    re.ASCII,
)
_MAX_PG_TZ_OFFSET = timedelta(hours=15, minutes=59)
_VN_FIXED_TZ = timezone(timedelta(hours=7))


class VnDayBounds(NamedTuple):
    """Canonical PostgREST timestamp bounds for `date_from` / `date_to` filters."""

    gte: Optional[str]
    lt: Optional[str]
    lte: Optional[str]


_INVALID_DATE_MSG: dict[str, str] = {
    "date_from": "date_from không hợp lệ (cần ngày YYYY-MM-DD hoặc ISO-8601).",
    "date_to": "date_to không hợp lệ (cần ngày YYYY-MM-DD hoặc ISO-8601).",
}
_INVALID_TZ_MSG: dict[str, str] = {
    "date_from": "date_from có múi giờ không hợp lệ (hỗ trợ từ -15:59 đến +15:59).",
    "date_to": "date_to có múi giờ không hợp lệ (hỗ trợ từ -15:59 đến +15:59).",
}
_BAD_FORMAT_MSG: dict[str, str] = {
    "date_from": "date_from không đúng định dạng ngày (YYYY-MM-DD hoặc ISO-8601).",
    "date_to": "date_to không đúng định dạng ngày (YYYY-MM-DD hoặc ISO-8601).",
}


def _parse_filter_date_or_datetime(raw: str, param_name: str) -> tuple[Optional[date], Optional[str]]:
    """Parse strict `YYYY-MM-DD` or ISO-8601 datetime, raising HTTP 400 (VN) on invalid input."""
    if _PURE_DATE_RE.fullmatch(raw):
        try:
            return date.fromisoformat(raw), None
        except ValueError:
            raise HTTPException(
                status_code=400,
                detail=_INVALID_DATE_MSG[param_name],
            ) from None

    ext_match = _EXTENDED_DATETIME_RE.fullmatch(raw)
    basic_match = None if ext_match else _BASIC_DATETIME_RE.fullmatch(raw)
    if ext_match or basic_match:
        normalized = f"{raw[:-1]}Z" if raw.endswith("z") else raw
        probe = normalized
        if "." in probe:
            head, tail = probe.split(".", 1)
            frac_end = 0
            while frac_end < len(tail) and "0" <= tail[frac_end] <= "9":
                frac_end += 1
            if frac_end > 6:
                probe = f"{head}.{tail[:6]}{tail[frac_end:]}"
        try:
            parsed = datetime.fromisoformat(probe)
        except ValueError:
            raise HTTPException(
                status_code=400,
                detail=_INVALID_DATE_MSG[param_name],
            ) from None
        offset = parsed.utcoffset()
        if offset is not None and abs(offset) > _MAX_PG_TZ_OFFSET:
            raise HTTPException(
                status_code=400,
                detail=_INVALID_TZ_MSG[param_name],
            )
        # Basic ISO-8601 without seconds (YYYYMMDDTHHMM) is normalized to extended ISO-8601
        # so PostgreSQL timestamptz always parses it cleanly.
        if basic_match and basic_match.group(2) is None:
            return None, parsed.isoformat()
        return None, normalized

    raise HTTPException(
        status_code=400,
        detail=_BAD_FORMAT_MSG[param_name],
    )


def vn_day_bounds(
    date_from: Optional[str] = None,
    date_to: Optional[str] = None,
) -> VnDayBounds:
    """Convert optional `date_from` / `date_to` filters into Vietnam-day (`+07:00`) timestamp bounds.

    - Pure date `YYYY-MM-DD`:
      - `date_from` -> `gte = YYYY-MM-DDT00:00:00+07:00`
      - `date_to`   -> `lt  = (date_to + 1 day)T00:00:00+07:00`
    - Full ISO-8601 datetime string:
      - `date_from` -> `gte = <datetime>`
      - `date_to`   -> `lte = <datetime>` (preserves inclusive caller semantics)
    - Invalid format or impossible calendar date -> HTTP 400 with Vietnamese detail.
    """
    gte_bound: Optional[str] = None
    lt_bound: Optional[str] = None
    lte_bound: Optional[str] = None

    if date_from is not None and date_from != "":
        if not isinstance(date_from, str):
            raise HTTPException(
                status_code=400,
                detail="date_from không đúng định dạng ngày (YYYY-MM-DD hoặc ISO-8601).",
            )
        pure_from, dt_from = _parse_filter_date_or_datetime(date_from, "date_from")
        if pure_from is not None:
            gte_bound = datetime.combine(pure_from, time.min, _VN_FIXED_TZ).isoformat()
        else:
            gte_bound = dt_from

    if date_to is not None and date_to != "":
        if not isinstance(date_to, str):
            raise HTTPException(
                status_code=400,
                detail="date_to không đúng định dạng ngày (YYYY-MM-DD hoặc ISO-8601).",
            )
        pure_to, dt_to = _parse_filter_date_or_datetime(date_to, "date_to")
        if pure_to is not None:
            try:
                next_day = pure_to + timedelta(days=1)
            except OverflowError:
                raise HTTPException(
                    status_code=400,
                    detail="date_to vượt quá giới hạn ngày hợp lệ.",
                ) from None
            lt_bound = datetime.combine(next_day, time.min, _VN_FIXED_TZ).isoformat()
        else:
            lte_bound = dt_to

    return VnDayBounds(gte=gte_bound, lt=lt_bound, lte=lte_bound)


def is_missing_relation_error(exc: Exception) -> bool:
    """True when PostgREST/PG rejects an optional table or column not yet migrated."""
    msg = str(exc).lower()
    return (
        "does not exist" in msg
        or "could not find the table" in msg
        or "could not find the column" in msg
        or "42p01" in msg
        or "42703" in msg
        or "pgrst204" in msg
        or "pgrst205" in msg
    )


def _note_failed_source(failed: Optional[list[str]], table: str, exc: Exception) -> None:
    """Add `table` to `failed`, unless it is an optional table this DB does not have yet."""
    if failed is None or table in failed:
        return
    if table in _OPTIONAL_TABLES and is_missing_relation_error(exc):
        return
    failed.append(table)


def _fetch_table_days(
    sb: Any,
    table: str,
    owner_col: str,
    owner_id: str,
    ts_col: str,
    *,
    cutoff_iso: str,
    page_size: int = _PAGE_SIZE,
    limit: Optional[int] = None,
) -> set[date]:
    days: set[date] = set()
    step = min(page_size, limit) if limit else page_size
    offset = 0
    while True:
        res = (
            sb.table(table)
            .select(ts_col)
            .eq(owner_col, owner_id)
            .gte(ts_col, cutoff_iso)
            .order(ts_col, desc=True)
            .range(offset, offset + step - 1)
            .execute()
        )
        batch = res.data or []
        for row in batch:
            day = vn_day(row.get(ts_col))
            if day is not None:
                days.add(day)
        if len(batch) < step or (limit is not None and offset + len(batch) >= limit):
            break
        offset += step
    return days


def collect_student_study_days(
    sb: Any,
    user_id: str,
    *,
    cutoff_iso: str,
    limit: Optional[int] = None,
    log_prefix: str = "study_day",
    failed_sources: Optional[list[str]] = None,
) -> set[date]:
    """Collect distinct Vietnam study dates from `STUDENT_STUDY_SOURCES` after one `students` lookup.

    `failed_sources`: see `collect_user_study_days`. A learner without a `students` row is not a failure.
    """
    days: set[date] = set()
    try:
        s_res = (
            sb.table("students")
            .select("id")
            .eq("user_id", user_id)
            .limit(1)
            .execute()
        )
    except Exception as exc:
        logger.debug("%s students lookup failed: %s", log_prefix, type(exc).__name__)
        _note_failed_source(failed_sources, "students", exc)
        return days

    student_rows = s_res.data or []
    student_id = student_rows[0].get("id") if student_rows else None
    if not student_id:
        return days

    for table, ts_col in STUDENT_STUDY_SOURCES:
        try:
            days.update(
                _fetch_table_days(
                    sb,
                    table,
                    "student_id",
                    str(student_id),
                    ts_col,
                    cutoff_iso=cutoff_iso,
                    limit=limit,
                )
            )
        except Exception as exc:
            logger.debug("%s %s failed: %s", log_prefix, table, type(exc).__name__)
            _note_failed_source(failed_sources, table, exc)
    return days


def collect_user_study_days(
    sb: Any,
    user_id: str,
    *,
    cutoff_iso: str,
    limit: Optional[int] = None,
    include_student_assignments: bool = True,
    include_restricted_sources: bool = True,
    failed_sources: Optional[list[str]] = None,
) -> set[date]:
    """Collect distinct Vietnam study dates across all skills for `user_id`.

    A source that cannot be read is skipped. Pass a list as `failed_sources` to learn which
    tables those were (an optional table that is not migrated yet does not count).
    """
    sources = (
        STUDY_USER_SOURCES
        if include_restricted_sources
        else LEARNER_CORE_STUDY_USER_SOURCES + LEARNER_OPTIONAL_STUDY_USER_SOURCES
    )
    days: set[date] = set()
    for table, ts_col in sources:
        try:
            days.update(
                _fetch_table_days(
                    sb, table, "user_id", user_id, ts_col,
                    cutoff_iso=cutoff_iso, limit=limit,
                )
            )
        except Exception as exc:
            logger.debug("study_day source %s failed: %s", table, type(exc).__name__)
            _note_failed_source(failed_sources, table, exc)

    if include_student_assignments:
        days.update(
            collect_student_study_days(
                sb, user_id, cutoff_iso=cutoff_iso, limit=limit, failed_sources=failed_sources,
            )
        )
    return days


def streak_cursor(days: set[date], *, today: date) -> date:
    """Yesterday grace: if nothing is logged today yet, continue from yesterday."""
    return today if today in days else today - timedelta(days=1)


def current_streak_from_days(days: set[date], *, today: date) -> int:
    """Count consecutive Vietnam days ending today or yesterday (1-day grace)."""
    cursor = streak_cursor(days, today=today)
    current = 0
    while cursor in days:
        current += 1
        cursor -= timedelta(days=1)
    return current


def streak_summary(days: set[date], *, today: date) -> dict[str, int]:
    """Return `current_days` (with yesterday grace) and `longest_days`."""
    current = current_streak_from_days(days, today=today)
    longest = 0
    if days:
        ordered = sorted(days)
        run = 1
        prev = ordered[0]
        longest = 1
        for d in ordered[1:]:
            if (d - prev).days == 1:
                run += 1
            else:
                run = 1
            if run > longest:
                longest = run
            prev = d
    return {"current_days": current, "longest_days": max(longest, current)}


def days_this_week(days: set[date], *, today: date) -> int:
    """Study days from Monday of the current Vietnam week up to and including `today`."""
    monday = today - timedelta(days=today.weekday())
    return sum(1 for day in days if monday <= day <= today)


def streak_cutoff_iso(
    *,
    now: Optional[datetime] = None,
    lookback_days: int = 784,
) -> str:
    """Earliest UTC timestamp included in streak lookback queries (matches admin 14*8w window)."""
    return (vn_day_start_utc(now) - timedelta(days=lookback_days)).isoformat()


def streak_for_user(
    sb: Any,
    user_id: str,
    *,
    now: Optional[datetime] = None,
    lookback_days: int = 784,
    limit: Optional[int] = None,
    include_student_assignments: bool = True,
    include_restricted_sources: bool = True,
) -> dict[str, int]:
    """Compute cross-skill Vietnam-day streak summary for `user_id`."""
    cutoff_iso = streak_cutoff_iso(now=now, lookback_days=lookback_days)
    days = collect_user_study_days(
        sb,
        user_id,
        cutoff_iso=cutoff_iso,
        limit=limit,
        include_student_assignments=include_student_assignments,
        include_restricted_sources=include_restricted_sources,
    )
    return streak_summary(days, today=vn_today(now))


def current_streak_for_user(
    sb: Any,
    user_id: str,
    *,
    now: Optional[datetime] = None,
    lookback_days: int = 784,
    limit: Optional[int] = None,
    include_student_assignments: bool = True,
    include_restricted_sources: bool = True,
) -> int:
    """Return `current_days` for `user_id` using the canonical study-day rules."""
    return streak_for_user(
        sb,
        user_id,
        now=now,
        lookback_days=lookback_days,
        limit=limit,
        include_student_assignments=include_student_assignments,
        include_restricted_sources=include_restricted_sources,
    )["current_days"]


class StreakAndWeek(NamedTuple):
    """Both numbers of one learner, counted on the same set of study days."""

    current_streak: int
    days_this_week: Optional[int]


def streak_and_week_for_user(
    sb: Any,
    user_id: str,
    *,
    now: Optional[datetime] = None,
) -> StreakAndWeek:
    """Current streak and study days of this Vietnam week, from one read of every source.

    The streak keeps skipping a source that cannot be read. The week count does not: it is
    shown against the learner's goal, so a count that may be too low is returned as None.
    """
    instant = vn_now(now)
    failed: list[str] = []
    days = collect_user_study_days(
        sb, user_id, cutoff_iso=streak_cutoff_iso(now=instant), failed_sources=failed,
    )
    today = instant.date()
    if failed:
        logger.warning("study_day week count unavailable, unreadable tables: %s", ", ".join(failed))
    return StreakAndWeek(
        current_streak=current_streak_from_days(days, today=today),
        days_this_week=None if failed else days_this_week(days, today=today),
    )
