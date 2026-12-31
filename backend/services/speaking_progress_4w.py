"""services/speaking_progress_4w.py — shared 4-week Speaking self-practice aggregation.

Pure sync helper (zero global DB client or clock imports): callers pass ``db``
and ``now`` explicitly so existing learner-route monkeypatches stay intact
(ADMIN-LEARNER-SPEAKING-4W-1, D-491).
"""

from __future__ import annotations

from datetime import date, datetime, time as dt_time, timedelta, timezone
import math
import statistics
from typing import Any

from pydantic import BaseModel, Field

from services import study_day
from services.transcript_reliability import MAX_PLAUSIBLE_WPS

PROGRESS_WEEKS = 4
PROGRESS_MIN_SITTINGS = 2
PROGRESS_MIN_ANSWERS = 5
PROGRESS_WPM_PARTS = (2, 3)
PROGRESS_WEEK_LABELS = ("3 tuần trước", "2 tuần trước", "Tuần trước", "7 ngày qua")
PROGRESS_SESSION_COLS = (
    "id,user_id,status,sitting_id,class_assignment_item_id,full_test_attempt_id,"
    "band_p,band_fc,started_at,completed_at"
)
PROGRESS_SESSION_PAGES = 5
PROGRESS_METRICS = ("band_p", "band_fc", "wpm")
PACE_MARK_COLS = "user_id,session_id,part,words_per_minute,recorded_at,class_assignment_item_id"
MARKS_PAGE_SIZE = 1000
MAX_MARKS_PAGES = 5
SESSION_CHUNK_SIZE = 200


class ProgressWeek(BaseModel):
    label: str
    start: str
    end: str
    band_p: float | None = None
    band_fc: float | None = None
    wpm: float | None = None
    n_sessions: int = 0
    n_answers: int = 0


class ProgressMetricSummary(BaseModel):
    first_week: int
    last_week: int
    first: float
    last: float
    delta: float


class ProgressSummary(BaseModel):
    band_p: ProgressMetricSummary | None = None
    band_fc: ProgressMetricSummary | None = None
    wpm: ProgressMetricSummary | None = None


class Progress4wResponse(BaseModel):
    weeks: list[ProgressWeek] = Field(default_factory=list)
    min_sessions: int = PROGRESS_MIN_SITTINGS
    min_answers: int = PROGRESS_MIN_ANSWERS
    summary: ProgressSummary = Field(default_factory=ProgressSummary)
    no_account: bool = False


class ProgressReadError(RuntimeError):
    """Wraps a Supabase read failure with the stage name for safe_error."""

    def __init__(self, stage: str, cause: Exception) -> None:
        super().__init__(f"{stage}: {cause}")
        self.stage = stage
        self.cause = cause


def progress_week_days(now: datetime) -> list[tuple[date, date]]:
    """Oldest-first (start, end) VN dates; the last block ends today (VN)."""
    today = study_day.vn_today(now)
    first_start = today - timedelta(days=PROGRESS_WEEKS * 7 - 1)
    return [
        (first_start + timedelta(days=7 * k), first_start + timedelta(days=7 * k + 6))
        for k in range(PROGRESS_WEEKS)
    ]


def progress_cutoff(now: datetime) -> datetime:
    """00:00 VN of the oldest block's first day, in UTC."""
    first_start = progress_week_days(now)[0][0]
    return datetime.combine(first_start, dt_time.min, study_day.VN_TZ).astimezone(timezone.utc)


def progress_week_index(value: Any, weeks: list[tuple[date, date]]) -> int | None:
    day = study_day.vn_day(value)
    if day is None:
        return None
    for index, (start, end) in enumerate(weeks):
        if start <= day <= end:
            return index
    return None


def valid_wpm(raw_wpm: Any) -> float | None:
    if isinstance(raw_wpm, bool) or not isinstance(raw_wpm, (int, float)):
        return None
    value = float(raw_wpm)
    if not math.isfinite(value) or value < 0:
        return None
    if value > MAX_PLAUSIBLE_WPS * 60:
        return None
    return value


def valid_band(raw: Any) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    value = float(raw)
    return value if math.isfinite(value) and 0 <= value <= 9 else None


def self_practice_session(row: Any, user_id: str) -> bool:
    return (
        isinstance(row, dict)
        and row.get("id") is not None
        and str(row.get("user_id") or "") == user_id
        and row.get("status") == "completed"
        and row.get("sitting_id") is None
        and row.get("class_assignment_item_id") is None
    )


def progress_summary(weeks: list[ProgressWeek], metric: str) -> ProgressMetricSummary | None:
    points = [(i, getattr(w, metric)) for i, w in enumerate(weeks) if getattr(w, metric) is not None]
    if len(points) < 2:
        return None
    (first_i, first), (last_i, last) = points[0], points[-1]
    return ProgressMetricSummary(
        first_week=first_i, last_week=last_i, first=first, last=last,
        delta=round(last - first, 2),
    )


def fetch_progress_sessions(db: Any, user_id: str, cutoff_iso: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for page in range(PROGRESS_SESSION_PAGES):
        start = page * MARKS_PAGE_SIZE
        res = (
            db.table("sessions")
            .select(PROGRESS_SESSION_COLS)
            .eq("user_id", user_id)
            .eq("status", "completed")
            .is_("sitting_id", "null")
            .is_("class_assignment_item_id", "null")
            # Week = coalesce(completed_at, started_at).
            .or_(
                f"completed_at.gte.{cutoff_iso},"
                f"and(completed_at.is.null,started_at.gte.{cutoff_iso})"
            )
            .order("started_at", desc=True)
            .order("id", desc=True)
            .range(start, start + MARKS_PAGE_SIZE - 1)
            .execute()
        )
        batch = list(getattr(res, "data", None) or [])
        rows.extend(batch)
        if len(batch) < MARKS_PAGE_SIZE:
            break
    return rows


def fetch_progress_marks(
    db: Any,
    user_id: str,
    cutoff_iso: str,
    select_cols: str = PACE_MARK_COLS,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for page in range(MAX_MARKS_PAGES):
        start = page * MARKS_PAGE_SIZE
        end = start + MARKS_PAGE_SIZE - 1
        res = (
            db.table("speaking_progress_marks")
            .select(select_cols)
            .eq("user_id", user_id)
            .is_("class_assignment_item_id", "null")
            .gte("recorded_at", cutoff_iso)
            .order("recorded_at", desc=True)
            .order("id", desc=True)
            .range(start, end)
            .execute()
        )
        batch = list(getattr(res, "data", None) or [])
        rows.extend(batch)
        if len(batch) < MARKS_PAGE_SIZE:
            break
    return rows


def fetch_mark_sessions(db: Any, session_ids: list[str]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for start in range(0, len(session_ids), SESSION_CHUNK_SIZE):
        chunk = session_ids[start:start + SESSION_CHUNK_SIZE]
        res = (
            db.table("sessions")
            .select("id,sitting_id,class_assignment_item_id")
            .in_("id", chunk)
            .execute()
        )
        rows.extend(getattr(res, "data", None) or [])
    return rows


def aggregate_progress_4w(
    session_rows: list[dict[str, Any]],
    mark_rows: list[dict[str, Any]],
    mark_session_rows: list[dict[str, Any]],
    *,
    user_id: str,
    now: datetime,
) -> Progress4wResponse:
    week_days = progress_week_days(now)
    bands: dict[str, list[list[float]]] = {
        key: [[] for _ in week_days] for key in ("band_p", "band_fc")
    }
    sittings: dict[str, list[set[str]]] = {
        key: [set() for _ in week_days] for key in ("band_p", "band_fc", "any")
    }
    for row in session_rows:
        if not self_practice_session(row, user_id):
            continue
        week = progress_week_index(row.get("completed_at") or row.get("started_at"), week_days)
        if week is None:
            continue
        # A Full Test writes one session per Part (mig 200): one sitting.
        sitting = str(row.get("full_test_attempt_id") or "") or f"session:{row['id']}"
        for key in ("band_p", "band_fc"):
            value = valid_band(row.get(key))
            if value is None:
                continue
            bands[key][week].append(value)
            sittings[key][week].add(sitting)
            sittings["any"][week].add(sitting)

    valid_mark_sessions = {
        str(s["id"])
        for s in mark_session_rows
        if isinstance(s, dict)
        and s.get("id") is not None
        and s.get("sitting_id") is None
        and s.get("class_assignment_item_id") is None
    }
    wpms: list[list[float]] = [[] for _ in week_days]
    for row in mark_rows:
        if not isinstance(row, dict):
            continue
        if row.get("user_id") is not None and str(row.get("user_id")) != user_id:
            continue
        if row.get("class_assignment_item_id") is not None:
            continue
        if str(row.get("session_id") or "") not in valid_mark_sessions:
            continue
        part = row.get("part")
        if isinstance(part, bool) or part not in PROGRESS_WPM_PARTS:
            continue
        wpm = valid_wpm(row.get("words_per_minute"))
        week = progress_week_index(row.get("recorded_at"), week_days)
        if wpm is None or week is None:
            continue
        wpms[week].append(wpm)

    def _band_mean(key: str, week: int) -> float | None:
        if len(sittings[key][week]) < PROGRESS_MIN_SITTINGS:
            return None
        values = bands[key][week]
        return round(sum(values) / len(values), 2)

    weeks = [
        ProgressWeek(
            label=PROGRESS_WEEK_LABELS[i],
            start=start.isoformat(),
            end=end.isoformat(),
            band_p=_band_mean("band_p", i),
            band_fc=_band_mean("band_fc", i),
            wpm=(round(float(statistics.median(wpms[i])), 1)
                 if len(wpms[i]) >= PROGRESS_MIN_ANSWERS else None),
            n_sessions=len(sittings["any"][i]),
            n_answers=len(wpms[i]),
        )
        for i, (start, end) in enumerate(week_days)
    ]
    return Progress4wResponse(
        weeks=weeks,
        min_sessions=PROGRESS_MIN_SITTINGS,
        min_answers=PROGRESS_MIN_ANSWERS,
        summary=ProgressSummary(**{m: progress_summary(weeks, m) for m in PROGRESS_METRICS}),
    )


def empty_response(now: datetime, *, no_account: bool = False) -> Progress4wResponse:
    week_days = progress_week_days(now)
    return Progress4wResponse(
        weeks=[
            ProgressWeek(
                label=PROGRESS_WEEK_LABELS[i],
                start=start.isoformat(),
                end=end.isoformat(),
            )
            for i, (start, end) in enumerate(week_days)
        ],
        min_sessions=PROGRESS_MIN_SITTINGS,
        min_answers=PROGRESS_MIN_ANSWERS,
        summary=ProgressSummary(),
        no_account=no_account,
    )


def compute(db: Any, user_id: str, now: datetime) -> Progress4wResponse:
    cutoff_iso = progress_cutoff(now).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        session_rows = fetch_progress_sessions(db, user_id, cutoff_iso)
    except Exception as exc:  # noqa: BLE001
        raise ProgressReadError("speaking_insights.progress_sessions", exc) from exc
    try:
        mark_rows = fetch_progress_marks(db, user_id, cutoff_iso, PACE_MARK_COLS)
    except Exception as exc:  # noqa: BLE001
        raise ProgressReadError("speaking_insights.progress_marks", exc) from exc

    mark_session_ids = sorted({
        str(row["session_id"])
        for row in mark_rows
        if isinstance(row, dict) and row.get("session_id") is not None
        and row.get("part") in PROGRESS_WPM_PARTS
    })
    mark_session_rows: list[dict[str, Any]] = []
    if mark_session_ids:
        try:
            mark_session_rows = fetch_mark_sessions(db, mark_session_ids)
        except Exception as exc:  # noqa: BLE001
            raise ProgressReadError("speaking_insights.progress_mark_sessions", exc) from exc

    return aggregate_progress_4w(
        session_rows, mark_rows, mark_session_rows, user_id=user_id, now=now,
    )
