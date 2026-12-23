"""routers/speaking_insights.py — learner Speaking pronunciation, pace, and short-answer insights."""

from __future__ import annotations

from collections import Counter
from datetime import date, datetime, timedelta, timezone
from datetime import time as dt_time
import logging
import math
import re as _re
import statistics
from typing import Any, NamedTuple

from fastapi import APIRouter, Header, HTTPException, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from database import supabase_admin
from routers.auth import get_supabase_user
from routers.sessions import _apply_history_visibility_filter
from services import length_warning as _length_warning
from services import study_day
from services import retention_policy
from services.errors import safe_error
from services.length_warning import LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS
from services.phoneme_ref import PHONEME_REF
from services.question_visibility import redact_questions, should_reveal
from services.retention import DEFAULT_WINDOW, ContentWindow, content_purge_cutoff
from services.transcript_reliability import MAX_PLAUSIBLE_WPS

WINDOW_DAYS = 30
PACE_LOOKBACK_DAYS = 60
PACE_PARTS = (1, 2, 3)
SHORT_ANSWER_PARTS = (1, 3)
MIN_PACE_SAMPLES = 5
MIN_SAMPLE_COUNT = 10
MIN_PHONEME_SENTENCES = 3
MAX_ITEMS = 3
_SHORT_ANSWER_CANDIDATES = 20
_SHORT_ANSWER_QUESTION_MAX_LEN = 160
_SESSION_CHUNK_SIZE = 200
_MARKS_PAGE_SIZE = 1000
_MAX_MARKS_PAGES = 5
_SHORT_ANSWER_MAX_PAGES = 100
_DEFAULT_MARK_COLS = "user_id,session_id,weak_phonemes,recorded_at,class_assignment_item_id"
_PACE_MARK_COLS = "user_id,session_id,part,words_per_minute,recorded_at,class_assignment_item_id"
_SHORT_ANSWER_MARK_COLS = (
    "response_id,session_id,part,duration_seconds,recorded_at,class_assignment_item_id,user_id"
)
_DEFAULT_LENGTH_THRESHOLDS = LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/api/speaking", tags=["speaking-insights"])


class WeakPhonemeItem(BaseModel):
    symbol: str
    ipa: str
    examples: list[str]
    tip_vn: str
    count: int


class WeakPhonemesResponse(BaseModel):
    window_days: int = WINDOW_DAYS
    sample_count: int = 0
    items: list[WeakPhonemeItem] = Field(default_factory=list)


class PaceWindowStats(BaseModel):
    median_wpm: float
    sample_count: int


class PaceTrendPart(BaseModel):
    part: int
    current: PaceWindowStats | None = None
    previous: PaceWindowStats | None = None


class PaceTrendResponse(BaseModel):
    current_days: int = WINDOW_DAYS
    previous_days: int = WINDOW_DAYS
    min_samples: int = MIN_PACE_SAMPLES
    parts: list[PaceTrendPart] = Field(default_factory=list)


class ShortAnswerItem(BaseModel):
    part: int
    seconds: int
    threshold: int
    question_text: str | None = None
    session_id: str
    recorded_at: str


class ShortAnswersResponse(BaseModel):
    window_days: int = WINDOW_DAYS
    items: list[ShortAnswerItem] = Field(default_factory=list)


def _fetch_marks(
    user_id: str,
    cutoff_iso: str,
    select_cols: str = _DEFAULT_MARK_COLS,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for page in range(_MAX_MARKS_PAGES):
        start = page * _MARKS_PAGE_SIZE
        end = start + _MARKS_PAGE_SIZE - 1
        res = (
            supabase_admin.table("speaking_progress_marks")
            .select(select_cols)
            .eq("user_id", user_id)
            .is_("class_assignment_item_id", "null")
            .gte("recorded_at", cutoff_iso)
            .order("recorded_at", desc=True)
            .range(start, end)
            .execute()
        )
        batch = list(getattr(res, "data", None) or [])
        rows.extend(batch)
        if len(batch) < _MARKS_PAGE_SIZE:
            break
    return rows


def _cleaned_phonemes(raw_weak: Any) -> list[str]:
    if not isinstance(raw_weak, list):
        return []
    return [s.strip() for s in raw_weak if isinstance(s, str) and s.strip()]


def _fetch_sessions(session_ids: list[str]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for start in range(0, len(session_ids), _SESSION_CHUNK_SIZE):
        chunk = session_ids[start:start + _SESSION_CHUNK_SIZE]
        res = (
            supabase_admin.table("sessions")
            .select("id,sitting_id,class_assignment_item_id")
            .in_("id", chunk)
            .execute()
        )
        rows.extend(getattr(res, "data", None) or [])
    return rows


def _within_window(recorded_at: Any, cutoff: datetime) -> bool:
    if recorded_at is None:
        return True
    if not isinstance(recorded_at, str):
        return False
    try:
        dt = datetime.fromisoformat(recorded_at)
    except ValueError:
        return False
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt >= cutoff


def _aggregate_weak_phonemes(
    mark_rows: list[dict[str, Any]],
    session_rows: list[dict[str, Any]],
    *,
    user_id: str,
    cutoff: datetime,
) -> WeakPhonemesResponse:
    valid_session_ids = {
        str(s["id"])
        for s in session_rows
        if isinstance(s, dict)
        and s.get("id") is not None
        and s.get("sitting_id") is None
        and s.get("class_assignment_item_id") is None
    }

    valid_marks: list[list[str]] = []
    for row in mark_rows:
        if not isinstance(row, dict):
            continue
        if row.get("user_id") is not None and str(row.get("user_id")) != user_id:
            continue
        if row.get("class_assignment_item_id") is not None:
            continue
        sid = row.get("session_id")
        if sid is None or str(sid) not in valid_session_ids:
            continue
        if not _within_window(row.get("recorded_at"), cutoff):
            continue
        cleaned = _cleaned_phonemes(row.get("weak_phonemes"))
        if not cleaned:
            continue
        valid_marks.append(cleaned)

    sample_count = len(valid_marks)
    if sample_count < MIN_SAMPLE_COUNT:
        return WeakPhonemesResponse(window_days=WINDOW_DAYS, sample_count=sample_count, items=[])

    counts: Counter[str] = Counter()
    for phonemes in valid_marks:
        seen_in_sentence: set[str] = set()
        for raw_symbol in phonemes:
            symbol = raw_symbol.strip()
            if symbol == "h":
                symbol = "hh"
            if not symbol or symbol in seen_in_sentence:
                continue
            if symbol not in PHONEME_REF:
                continue
            seen_in_sentence.add(symbol)
            counts[symbol] += 1

    eligible = [
        (symbol, count)
        for symbol, count in counts.items()
        if count >= MIN_PHONEME_SENTENCES
    ]
    eligible.sort(key=lambda pair: (-pair[1], pair[0]))

    items = [
        WeakPhonemeItem(
            symbol=symbol,
            ipa=PHONEME_REF[symbol]["ipa"],
            examples=list(PHONEME_REF[symbol]["examples"]),
            tip_vn=PHONEME_REF[symbol]["tip_vn"],
            count=count,
        )
        for symbol, count in eligible[:MAX_ITEMS]
    ]
    return WeakPhonemesResponse(
        window_days=WINDOW_DAYS,
        sample_count=sample_count,
        items=items,
    )


@router.get("/weak-phonemes", response_model=WeakPhonemesResponse)
async def get_weak_phonemes(
    response: Response,
    authorization: str | None = Header(default=None),
) -> WeakPhonemesResponse:
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user.get("id") if isinstance(auth_user, dict) else None
    if not isinstance(user_id, str) or not user_id:
        raise HTTPException(401, "Missing authenticated user id")

    cutoff = datetime.now(timezone.utc) - timedelta(days=WINDOW_DAYS)
    cutoff_iso = cutoff.isoformat()

    try:
        mark_rows = await run_in_threadpool(_fetch_marks, user_id, cutoff_iso)
    except Exception as exc:  # noqa: BLE001
        raise safe_error(
            exc,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được dữ liệu âm cần luyện.",
            context="speaking_insights.marks",
        ) from exc

    session_ids: list[str] = []
    seen_sids: set[str] = set()
    for row in mark_rows:
        if not isinstance(row, dict):
            continue
        if row.get("class_assignment_item_id") is not None:
            continue
        if not _cleaned_phonemes(row.get("weak_phonemes")):
            continue
        sid = row.get("session_id")
        if sid is None:
            continue
        sid_str = str(sid)
        if sid_str and sid_str not in seen_sids:
            seen_sids.add(sid_str)
            session_ids.append(sid_str)

    if not session_ids:
        return WeakPhonemesResponse(window_days=WINDOW_DAYS, sample_count=0, items=[])

    try:
        session_rows = await run_in_threadpool(_fetch_sessions, session_ids)
    except Exception as exc:  # noqa: BLE001
        raise safe_error(
            exc,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được dữ liệu âm cần luyện.",
            context="speaking_insights.sessions",
        ) from exc

    return _aggregate_weak_phonemes(
        mark_rows,
        session_rows,
        user_id=user_id,
        cutoff=cutoff,
    )


def _parse_recorded_at(raw: Any) -> datetime | None:
    if not isinstance(raw, str) or not raw:
        return None
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _valid_part(raw_part: Any) -> int | None:
    if isinstance(raw_part, bool) or not isinstance(raw_part, int):
        return None
    return raw_part if raw_part in PACE_PARTS else None


def _valid_wpm(raw_wpm: Any) -> float | None:
    if isinstance(raw_wpm, bool) or not isinstance(raw_wpm, (int, float)):
        return None
    value = float(raw_wpm)
    if not math.isfinite(value) or value < 0:
        return None
    # Mark cũ có thể mang số vô lý (thời lượng hỏng) từ trước khi
    # words_per_minute có trần: loại khỏi thống kê nhịp nói.
    if value > MAX_PLAUSIBLE_WPS * 60:
        return None
    return value


def _window_stats(values: list[float]) -> PaceWindowStats | None:
    if len(values) < MIN_PACE_SAMPLES:
        return None
    return PaceWindowStats(
        median_wpm=round(float(statistics.median(values)), 1),
        sample_count=len(values),
    )


def _empty_pace_trend() -> PaceTrendResponse:
    return PaceTrendResponse(
        current_days=WINDOW_DAYS,
        previous_days=WINDOW_DAYS,
        min_samples=MIN_PACE_SAMPLES,
        parts=[PaceTrendPart(part=part) for part in PACE_PARTS],
    )


def _aggregate_pace_trend(
    mark_rows: list[dict[str, Any]],
    session_rows: list[dict[str, Any]],
    *,
    user_id: str,
    current_cutoff: datetime,
    previous_cutoff: datetime,
    truncated: bool = False,
) -> PaceTrendResponse:
    valid_session_ids = {
        str(s["id"])
        for s in session_rows
        if isinstance(s, dict)
        and s.get("id") is not None
        and s.get("sitting_id") is None
        and s.get("class_assignment_item_id") is None
    }

    current_by_part: dict[int, list[float]] = {part: [] for part in PACE_PARTS}
    previous_by_part: dict[int, list[float]] = {part: [] for part in PACE_PARTS}

    for row in mark_rows:
        if not isinstance(row, dict):
            continue
        if row.get("user_id") is not None and str(row.get("user_id")) != user_id:
            continue
        if row.get("class_assignment_item_id") is not None:
            continue
        sid = row.get("session_id")
        if sid is None or str(sid) not in valid_session_ids:
            continue
        part = _valid_part(row.get("part"))
        wpm = _valid_wpm(row.get("words_per_minute"))
        dt = _parse_recorded_at(row.get("recorded_at"))
        if part is None or wpm is None or dt is None or dt < previous_cutoff:
            continue
        if dt >= current_cutoff:
            current_by_part[part].append(wpm)
        elif not truncated:
            previous_by_part[part].append(wpm)

    return PaceTrendResponse(
        current_days=WINDOW_DAYS,
        previous_days=WINDOW_DAYS,
        min_samples=MIN_PACE_SAMPLES,
        parts=[
            PaceTrendPart(
                part=part,
                current=_window_stats(current_by_part[part]),
                previous=None if truncated else _window_stats(previous_by_part[part]),
            )
            for part in PACE_PARTS
        ],
    )


@router.get("/pace-trend", response_model=PaceTrendResponse)
async def get_pace_trend(
    response: Response,
    authorization: str | None = Header(default=None),
) -> PaceTrendResponse:
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user.get("id") if isinstance(auth_user, dict) else None
    if not isinstance(user_id, str) or not user_id:
        raise HTTPException(401, "Missing authenticated user id")

    now = datetime.now(timezone.utc)
    current_cutoff = now - timedelta(days=WINDOW_DAYS)
    previous_cutoff = now - timedelta(days=PACE_LOOKBACK_DAYS)
    previous_cutoff_iso = previous_cutoff.isoformat()

    try:
        mark_rows = await run_in_threadpool(
            _fetch_marks, user_id, previous_cutoff_iso, _PACE_MARK_COLS
        )
    except Exception as exc:  # noqa: BLE001
        raise safe_error(
            exc,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được dữ liệu tốc độ nói.",
            context="speaking_insights.pace_marks",
        ) from exc

    truncated = len(mark_rows) >= _MAX_MARKS_PAGES * _MARKS_PAGE_SIZE
    if truncated:
        logger.warning(
            "[speaking_insights] pace-trend marks truncated at %s rows; previous=null",
            len(mark_rows),
        )

    session_ids: list[str] = []
    seen_sids: set[str] = set()
    for row in mark_rows:
        if not isinstance(row, dict):
            continue
        if row.get("class_assignment_item_id") is not None:
            continue
        if _valid_part(row.get("part")) is None or _valid_wpm(row.get("words_per_minute")) is None:
            continue
        sid = row.get("session_id")
        if sid is None:
            continue
        sid_str = str(sid)
        if sid_str and sid_str not in seen_sids:
            seen_sids.add(sid_str)
            session_ids.append(sid_str)

    if not session_ids:
        return _empty_pace_trend()

    try:
        session_rows = await run_in_threadpool(_fetch_sessions, session_ids)
    except Exception as exc:  # noqa: BLE001
        raise safe_error(
            exc,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được dữ liệu tốc độ nói.",
            context="speaking_insights.pace_sessions",
        ) from exc

    return _aggregate_pace_trend(
        mark_rows,
        session_rows,
        user_id=user_id,
        current_cutoff=current_cutoff,
        previous_cutoff=previous_cutoff,
        truncated=truncated,
    )


def _short_answer_thresholds() -> dict[int, float]:
    # Support monkeypatching either routers.speaking_insights or services.length_warning.
    mapping = (
        LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS
        if LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS is not _DEFAULT_LENGTH_THRESHOLDS
        else _length_warning.LENGTH_SOFT_WARNING_THRESHOLDS_SECONDS
    )
    resolved: dict[int, float] = {}
    for part in SHORT_ANSWER_PARTS:
        raw = mapping.get(part) if isinstance(mapping, dict) else None
        if isinstance(raw, bool) or not isinstance(raw, (int, float)):
            continue
        val = float(raw)
        if math.isfinite(val) and val > 0:
            resolved[part] = val
    return resolved


def _valid_short_answer_part(raw_part: Any) -> int | None:
    if isinstance(raw_part, bool) or not isinstance(raw_part, int):
        return None
    return raw_part if raw_part in SHORT_ANSWER_PARTS else None


def _valid_duration_seconds(raw_duration: Any) -> float | None:
    if isinstance(raw_duration, bool) or not isinstance(raw_duration, (int, float)):
        return None
    value = float(raw_duration)
    if not math.isfinite(value) or value <= 0:
        return None
    return value


def _normalize_question_key(raw_text: Any) -> str | None:
    if not isinstance(raw_text, str):
        return None
    normalized = " ".join(raw_text.split()).lower()
    return normalized or None


def _clean_question_text(raw_text: Any) -> str | None:
    if not isinstance(raw_text, str):
        return None
    cleaned = " ".join(raw_text.split())
    if not cleaned:
        return None
    return cleaned[:_SHORT_ANSWER_QUESTION_MAX_LEN]


def _fetch_short_answer_marks(
    user_id: str,
    cutoff_iso: str,
    thresholds: dict[int, float],
) -> list[dict[str, Any]]:
    parts = sorted(thresholds.keys())
    max_threshold = max(thresholds.values())
    rows: list[dict[str, Any]] = []
    cursor: tuple[str, str] | None = None
    for _ in range(_SHORT_ANSWER_MAX_PAGES):
        q = (
            supabase_admin.table("speaking_progress_marks")
            .select(_SHORT_ANSWER_MARK_COLS)
            .eq("user_id", user_id)
            .is_("class_assignment_item_id", "null")
            .in_("part", parts)
            .gt("duration_seconds", 0)
            .lt("duration_seconds", max_threshold)
            .gte("recorded_at", cutoff_iso)
        )
        if cursor is not None:
            last_ts, last_rid = cursor
            q = q.or_(
                f"recorded_at.lt.{last_ts},"
                f"and(recorded_at.eq.{last_ts},response_id.lt.{last_rid})"
            )
        res = (
            q.order("recorded_at", desc=True)
            .order("response_id", desc=True)
            .limit(_MARKS_PAGE_SIZE)
            .execute()
        )
        batch = list(getattr(res, "data", None) or [])
        rows.extend(batch)
        if len(batch) < _MARKS_PAGE_SIZE:
            return rows
        last_row = batch[-1]
        last_ts = last_row.get("recorded_at")
        last_rid = last_row.get("response_id")
        if (
            not isinstance(last_ts, str)
            or not last_ts
            or last_rid is None
            or not str(last_rid).strip()
        ):
            raise RuntimeError("short_answer_marks keyset cursor missing recorded_at/response_id")
        next_cursor = (last_ts, str(last_rid).strip())
        if cursor is not None and next_cursor >= cursor:
            raise RuntimeError("short_answer_marks keyset cursor did not advance")
        cursor = next_cursor
    raise RuntimeError(
        f"short_answer_marks exceeded page ceiling ({_SHORT_ANSWER_MAX_PAGES})"
    )


def _fetch_short_answer_sessions(
    session_ids: list[str],
    *,
    user_id: str,
    window: ContentWindow,
    now: datetime,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for start in range(0, len(session_ids), _SESSION_CHUNK_SIZE):
        chunk = session_ids[start:start + _SESSION_CHUNK_SIZE]
        q = (
            supabase_admin.table("sessions")
            .select(
                "id,user_id,sitting_id,class_assignment_item_id,"
                "status,content_purged_at,started_at,last_accessed_at"
            )
            .eq("user_id", user_id)
            .is_("sitting_id", "null")
            .is_("class_assignment_item_id", "null")
            .in_("id", chunk)
        )
        q = _apply_history_visibility_filter(q, window, now=now)
        res = q.execute()
        rows.extend(getattr(res, "data", None) or [])
    return rows


def _session_is_visible(
    session: Any,
    *,
    user_id: str,
    window: ContentWindow | None,
    now: datetime,
) -> bool:
    if not isinstance(session, dict) or session.get("id") is None:
        return False
    if str(session.get("user_id") or "") != user_id:
        return False
    if session.get("sitting_id") is not None:
        return False
    if session.get("class_assignment_item_id") is not None:
        return False
    if session.get("content_purged_at") is not None:
        return False
    effective_window = window or DEFAULT_WINDOW
    if retention_policy.window_closed(effective_window, now=now):
        return False
    if effective_window.mode == "default":
        cutoff_dt = _parse_recorded_at(content_purge_cutoff(now=now))
        started_dt = _parse_recorded_at(session.get("started_at"))
        accessed_dt = _parse_recorded_at(session.get("last_accessed_at"))
        if cutoff_dt is not None:
            has_recent = (
                (started_dt is not None and started_dt >= cutoff_dt)
                or (accessed_dt is not None and accessed_dt >= cutoff_dt)
            )
            if not has_recent:
                return False
    return True


def _fetch_responses_questions(response_ids: list[str]) -> list[dict[str, Any]]:
    res = (
        supabase_admin.table("responses")
        .select("id,session_id,question_id")
        .in_("id", response_ids)
        .execute()
    )
    return list(getattr(res, "data", None) or [])


def _fetch_questions_text(question_ids: list[str]) -> list[dict[str, Any]]:
    res = (
        supabase_admin.table("questions")
        .select("id,session_id,question_text,listen_only")
        .in_("id", question_ids)
        .execute()
    )
    return list(getattr(res, "data", None) or [])


def _extract_short_answer_candidates(
    mark_rows: list[dict[str, Any]],
    *,
    user_id: str,
    cutoff: datetime,
    thresholds: dict[int, float],
) -> tuple[list[dict[str, Any]], list[str]]:
    candidates: list[dict[str, Any]] = []
    session_ids: list[str] = []
    seen_sids: set[str] = set()

    for row in mark_rows:
        if not isinstance(row, dict):
            continue
        if row.get("user_id") is not None and str(row.get("user_id")) != user_id:
            continue
        if row.get("class_assignment_item_id") is not None:
            continue
        part = _valid_short_answer_part(row.get("part"))
        if part is None:
            continue
        threshold = thresholds.get(part)
        if threshold is None:
            continue
        duration = _valid_duration_seconds(row.get("duration_seconds"))
        if duration is None or duration >= threshold:
            continue
        dt = _parse_recorded_at(row.get("recorded_at"))
        if dt is None or dt < cutoff:
            continue
        sid = row.get("session_id")
        if sid is None:
            continue
        sid_str = str(sid).strip()
        if not sid_str:
            continue
        rid = row.get("response_id")
        rid_str = str(rid).strip() if rid is not None and str(rid).strip() else None

        candidates.append(
            {
                "part": part,
                "duration": duration,
                "threshold": threshold,
                "ratio": duration / threshold,
                "dt": dt,
                "recorded_at": str(row.get("recorded_at")),
                "session_id": sid_str,
                "response_id": rid_str,
            }
        )
        if sid_str not in seen_sids:
            seen_sids.add(sid_str)
            session_ids.append(sid_str)

    return candidates, session_ids


def _select_short_answer_top_candidates(
    candidates: list[dict[str, Any]],
    session_rows: list[dict[str, Any]],
    *,
    user_id: str,
    window: ContentWindow | None = None,
    now: datetime | None = None,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]]]:
    effective_now = now or datetime.now(timezone.utc)
    valid_sessions: dict[str, dict[str, Any]] = {
        str(s["id"]): s
        for s in session_rows
        if _session_is_visible(s, user_id=user_id, window=window, now=effective_now)
    }
    eligible = [c for c in candidates if c["session_id"] in valid_sessions]
    eligible.sort(
        key=lambda c: (
            c["ratio"],
            -c["dt"].timestamp(),
            c["response_id"] or "",
            c["session_id"],
        )
    )
    return eligible[:_SHORT_ANSWER_CANDIDATES], valid_sessions


def _build_short_answer_items(
    top_candidates: list[dict[str, Any]],
    response_rows: list[dict[str, Any]],
    question_rows: list[dict[str, Any]],
    session_by_id: dict[str, dict[str, Any]] | None = None,
) -> list[ShortAnswerItem]:
    response_by_id: dict[str, dict[str, Any]] = {}
    for row in response_rows:
        if not isinstance(row, dict):
            continue
        rid = row.get("id")
        if rid is not None:
            response_by_id[str(rid)] = row

    question_by_id: dict[str, dict[str, Any]] = {}
    for row in question_rows:
        if not isinstance(row, dict):
            continue
        qid = row.get("id")
        if qid is not None:
            question_by_id[str(qid)] = row

    sessions_lookup = session_by_id or {}
    deduped_by_key: dict[str, dict[str, Any]] = {}
    null_entries: list[dict[str, Any]] = []

    for candidate in top_candidates:
        rid = candidate["response_id"]
        resp_row = response_by_id.get(rid) if rid else None
        if (
            resp_row is not None
            and str(resp_row.get("session_id") or "") != candidate["session_id"]
        ):
            resp_row = None
        qid = (
            str(resp_row.get("question_id"))
            if resp_row is not None and resp_row.get("question_id") is not None
            else None
        )
        q_row = question_by_id.get(qid) if qid else None
        if (
            q_row is not None
            and str(q_row.get("session_id") or "") != candidate["session_id"]
        ):
            q_row = None
        if q_row is not None:
            visible_q = redact_questions(
                [q_row],
                reveal=should_reveal(sessions_lookup.get(candidate["session_id"])),
            )[0]
            raw_text = visible_q.get("question_text")
        else:
            raw_text = None
        norm_key = _normalize_question_key(raw_text)
        clean_text = _clean_question_text(raw_text)
        enriched = {**candidate, "question_text": clean_text}

        if norm_key is None:
            null_entries.append(enriched)
            continue

        existing = deduped_by_key.get(norm_key)
        if existing is None or (enriched["dt"], -enriched["ratio"]) > (
            existing["dt"],
            -existing["ratio"],
        ):
            deduped_by_key[norm_key] = enriched

    winners = [*deduped_by_key.values(), *null_entries]
    winners.sort(
        key=lambda c: (
            c["ratio"],
            -c["dt"].timestamp(),
            c["response_id"] or "",
            c["session_id"],
        )
    )

    return [
        ShortAnswerItem(
            part=item["part"],
            seconds=int(round(item["duration"])),
            threshold=int(round(item["threshold"])),
            question_text=item["question_text"],
            session_id=item["session_id"],
            recorded_at=item["recorded_at"],
        )
        for item in winners[:MAX_ITEMS]
    ]


@router.get("/short-answers", response_model=ShortAnswersResponse)
async def get_short_answers(
    response: Response,
    authorization: str | None = Header(default=None),
) -> ShortAnswersResponse:
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user.get("id") if isinstance(auth_user, dict) else None
    if not isinstance(user_id, str) or not user_id:
        raise HTTPException(401, "Missing authenticated user id")

    thresholds = _short_answer_thresholds()
    if not thresholds:
        return ShortAnswersResponse(window_days=WINDOW_DAYS, items=[])

    now = datetime.now(timezone.utc)
    try:
        window = await run_in_threadpool(
            retention_policy.content_window,
            user_id,
            now,
            strict=True,
        )
    except Exception as exc:  # noqa: BLE001
        raise safe_error(
            exc,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được dữ liệu câu trả lời ngắn.",
            context="speaking_insights.short_answer_window",
        ) from exc

    if retention_policy.window_closed(window, now=now):
        return ShortAnswersResponse(window_days=WINDOW_DAYS, items=[])

    cutoff = now - timedelta(days=WINDOW_DAYS)
    cutoff_iso = cutoff.isoformat()

    try:
        mark_rows = await run_in_threadpool(
            _fetch_short_answer_marks, user_id, cutoff_iso, thresholds
        )
    except Exception as exc:  # noqa: BLE001
        raise safe_error(
            exc,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được dữ liệu câu trả lời ngắn.",
            context="speaking_insights.short_answer_marks",
        ) from exc

    candidates, session_ids = _extract_short_answer_candidates(
        mark_rows,
        user_id=user_id,
        cutoff=cutoff,
        thresholds=thresholds,
    )
    if not session_ids:
        return ShortAnswersResponse(window_days=WINDOW_DAYS, items=[])

    try:
        session_rows = await run_in_threadpool(
            _fetch_short_answer_sessions,
            session_ids,
            user_id=user_id,
            window=window,
            now=now,
        )
    except Exception as exc:  # noqa: BLE001
        raise safe_error(
            exc,
            status_code=503,
            error_code="speaking_insights_unavailable",
            message="Không tải được dữ liệu câu trả lời ngắn.",
            context="speaking_insights.short_answer_sessions",
        ) from exc

    top_candidates, session_by_id = _select_short_answer_top_candidates(
        candidates,
        session_rows,
        user_id=user_id,
        window=window,
        now=now,
    )
    if not top_candidates:
        return ShortAnswersResponse(window_days=WINDOW_DAYS, items=[])

    response_ids: list[str] = []
    seen_rids: set[str] = set()
    for c in top_candidates:
        rid = c["response_id"]
        if rid and rid not in seen_rids:
            seen_rids.add(rid)
            response_ids.append(rid)

    response_rows: list[dict[str, Any]] = []
    if response_ids:
        try:
            response_rows = await run_in_threadpool(_fetch_responses_questions, response_ids)
        except Exception as exc:  # noqa: BLE001
            raise safe_error(
                exc,
                status_code=503,
                error_code="speaking_insights_unavailable",
                message="Không tải được dữ liệu câu trả lời ngắn.",
                context="speaking_insights.short_answer_responses",
            ) from exc

    expected_session_by_response: dict[str, str] = {}
    for c in top_candidates:
        rid = c["response_id"]
        if rid:
            expected_session_by_response[rid] = c["session_id"]

    question_ids: list[str] = []
    seen_qids: set[str] = set()
    for row in response_rows:
        if not isinstance(row, dict):
            continue
        rid = str(row.get("id") or "")
        expected_sid = expected_session_by_response.get(rid)
        if not expected_sid or str(row.get("session_id") or "") != expected_sid:
            continue
        qid = row.get("question_id")
        if qid is not None:
            qid_str = str(qid).strip()
            if qid_str and qid_str not in seen_qids:
                seen_qids.add(qid_str)
                question_ids.append(qid_str)

    question_rows: list[dict[str, Any]] = []
    if question_ids:
        try:
            question_rows = await run_in_threadpool(_fetch_questions_text, question_ids)
        except Exception as exc:  # noqa: BLE001
            raise safe_error(
                exc,
                status_code=503,
                error_code="speaking_insights_unavailable",
                message="Không tải được dữ liệu câu trả lời ngắn.",
                context="speaking_insights.short_answer_questions",
            ) from exc

    items = _build_short_answer_items(
        top_candidates,
        response_rows,
        question_rows,
        session_by_id=session_by_id,
    )
    return ShortAnswersResponse(window_days=WINDOW_DAYS, items=items)


# ── SPK-PROGRESS-4W-1: "4 tuần qua" (phát âm, độ trôi chảy, tốc độ nói) ─────
#
# Four rolling 7-day blocks of Vietnam calendar days ending today (VN). Self-
# practice only, like pace-trend: the caller's own sessions, no mock sitting,
# no class assignment (a practice Full Test without a sitting still counts).
# Bands are the canonical session aggregates (sessions.band_p / band_fc); the
# pace is the median words_per_minute of Part 2–3 answers under the shared
# MAX_PLAUSIBLE_WPS ceiling (_valid_wpm). A week shows a band only with >= 2
# SITTINGS (sessions sharing a full_test_attempt_id are one sitting) and a
# pace only with >= 5 answers; otherwise that value is null, never 0.

PROGRESS_WEEKS = 4
PROGRESS_MIN_SITTINGS = 2
PROGRESS_MIN_ANSWERS = 5
PROGRESS_WPM_PARTS = (2, 3)
PROGRESS_WEEK_LABELS = ("3 tuần trước", "2 tuần trước", "Tuần trước", "7 ngày qua")
_PROGRESS_SESSION_COLS = (
    "id,user_id,status,sitting_id,class_assignment_item_id,full_test_attempt_id,"
    "band_p,band_fc,started_at,completed_at"
)
_PROGRESS_SESSION_PAGES = 5
_PROGRESS_METRICS = ("band_p", "band_fc", "wpm")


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


def _progress_week_days(now: datetime) -> list[tuple[date, date]]:
    """Oldest-first (start, end) VN dates; the last block ends today (VN)."""
    today = study_day.vn_today(now)
    first_start = today - timedelta(days=PROGRESS_WEEKS * 7 - 1)
    return [
        (first_start + timedelta(days=7 * k), first_start + timedelta(days=7 * k + 6))
        for k in range(PROGRESS_WEEKS)
    ]


def _progress_cutoff(now: datetime) -> datetime:
    """00:00 VN of the oldest block's first day, in UTC."""
    first_start = _progress_week_days(now)[0][0]
    return datetime.combine(first_start, dt_time.min, study_day.VN_TZ).astimezone(timezone.utc)


def _progress_week_index(value: Any, weeks: list[tuple[date, date]]) -> int | None:
    day = study_day.vn_day(value)
    if day is None:
        return None
    for index, (start, end) in enumerate(weeks):
        if start <= day <= end:
            return index
    return None


def _fetch_progress_sessions(user_id: str, cutoff_iso: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for page in range(_PROGRESS_SESSION_PAGES):
        start = page * _MARKS_PAGE_SIZE
        res = (
            supabase_admin.table("sessions")
            .select(_PROGRESS_SESSION_COLS)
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
            .range(start, start + _MARKS_PAGE_SIZE - 1)
            .execute()
        )
        batch = list(getattr(res, "data", None) or [])
        rows.extend(batch)
        if len(batch) < _MARKS_PAGE_SIZE:
            break
    return rows


def _self_practice_session(row: Any, user_id: str) -> bool:
    return (
        isinstance(row, dict)
        and row.get("id") is not None
        and str(row.get("user_id") or "") == user_id
        and row.get("status") == "completed"
        and row.get("sitting_id") is None
        and row.get("class_assignment_item_id") is None
    )


def _valid_band(raw: Any) -> float | None:
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        return None
    value = float(raw)
    return value if math.isfinite(value) and 0 <= value <= 9 else None


def _progress_summary(weeks: list[ProgressWeek], metric: str) -> ProgressMetricSummary | None:
    points = [(i, getattr(w, metric)) for i, w in enumerate(weeks) if getattr(w, metric) is not None]
    if len(points) < 2:
        return None
    (first_i, first), (last_i, last) = points[0], points[-1]
    return ProgressMetricSummary(
        first_week=first_i, last_week=last_i, first=first, last=last,
        delta=round(last - first, 2),
    )


def _aggregate_progress_4w(
    session_rows: list[dict[str, Any]],
    mark_rows: list[dict[str, Any]],
    mark_session_rows: list[dict[str, Any]],
    *,
    user_id: str,
    now: datetime,
) -> Progress4wResponse:
    week_days = _progress_week_days(now)
    bands: dict[str, list[list[float]]] = {
        key: [[] for _ in week_days] for key in ("band_p", "band_fc")
    }
    sittings: dict[str, list[set[str]]] = {
        key: [set() for _ in week_days] for key in ("band_p", "band_fc", "any")
    }
    for row in session_rows:
        if not _self_practice_session(row, user_id):
            continue
        week = _progress_week_index(row.get("completed_at") or row.get("started_at"), week_days)
        if week is None:
            continue
        # A Full Test writes one session per Part (mig 200): one sitting.
        sitting = str(row.get("full_test_attempt_id") or "") or f"session:{row['id']}"
        for key in ("band_p", "band_fc"):
            value = _valid_band(row.get(key))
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
        wpm = _valid_wpm(row.get("words_per_minute"))
        week = _progress_week_index(row.get("recorded_at"), week_days)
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
        summary=ProgressSummary(**{m: _progress_summary(weeks, m) for m in _PROGRESS_METRICS}),
    )


def _progress_unavailable(exc: Exception, context: str) -> HTTPException:
    return safe_error(
        exc,
        status_code=503,
        error_code="speaking_insights_unavailable",
        message="Không tải được tiến bộ Speaking.",
        context=context,
    )


@router.get("/progress-4w", response_model=Progress4wResponse)
async def get_progress_4w(
    response: Response,
    authorization: str | None = Header(default=None),
) -> Progress4wResponse:
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user.get("id") if isinstance(auth_user, dict) else None
    if not isinstance(user_id, str) or not user_id:
        raise HTTPException(401, "Missing authenticated user id")

    now = datetime.now(timezone.utc)
    cutoff_iso = _progress_cutoff(now).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        session_rows = await run_in_threadpool(_fetch_progress_sessions, user_id, cutoff_iso)
    except Exception as exc:  # noqa: BLE001
        raise _progress_unavailable(exc, "speaking_insights.progress_sessions") from exc
    try:
        mark_rows = await run_in_threadpool(_fetch_marks, user_id, cutoff_iso, _PACE_MARK_COLS)
    except Exception as exc:  # noqa: BLE001
        raise _progress_unavailable(exc, "speaking_insights.progress_marks") from exc

    mark_session_ids = sorted({
        str(row["session_id"])
        for row in mark_rows
        if isinstance(row, dict) and row.get("session_id") is not None
        and row.get("part") in PROGRESS_WPM_PARTS
    })
    mark_session_rows: list[dict[str, Any]] = []
    if mark_session_ids:
        try:
            mark_session_rows = await run_in_threadpool(_fetch_sessions, mark_session_ids)
        except Exception as exc:  # noqa: BLE001
            raise _progress_unavailable(exc, "speaking_insights.progress_mark_sessions") from exc

    return _aggregate_progress_4w(
        session_rows, mark_rows, mark_session_rows, user_id=user_id, now=now,
    )


# ── SPK-REPEATED-PHRASES-1: "Cụm bạn lặp ở nhiều câu" (D-416) ──────────────
#
# Read-only: the caller's own self-practice transcripts (no mock sitting, no
# class assignment) from the last 30 days by sessions.started_at, under the
# same history-visibility rules as /short-answers (retention window, content
# purge). A 3–5 word phrase is reported when it appears in >= 3 answers that
# belong to >= 2 different topics. Phrases copied from the question, phrases
# made only of function words, common stock phrases, Whisper hallucinations
# and phrases holding a proper noun are left out. 0 AI, 0 writes.

PHRASE_MIN_WORDS = 3
PHRASE_MAX_WORDS = 5
PHRASE_MIN_ANSWERS = 3
PHRASE_MIN_TOPICS = 2
PHRASE_EXAMPLE_MAX_CHARS = 120
_PHRASE_RESPONSE_PAGES = 50
_PHRASE_SESSION_PAGES = 5
_PHRASE_SESSION_COLS = (
    "id,user_id,topic,sitting_id,class_assignment_item_id,"
    "content_purged_at,started_at,last_accessed_at"
)
_PHRASE_RESPONSE_COLS = "id,session_id,question_id,transcript,transcript_reliability"

_WORD_RE = _re.compile(r"[A-Za-z]+(?:'[A-Za-z]+)*")
_SENTENCE_END_RE = _re.compile(r"[.!?…]")
# Anything between two words other than spaces, commas, dashes, quotes and
# apostrophes ends a segment: sentence ends, ; :, digits, brackets, slashes.
_SEGMENT_BREAK_RE = _re.compile(r"[^\s,\-–—'\"“”‘’]")
# "like" is not here on purpose: it is also a verb ("I like reading"), and
# dropping it would build phrases the learner never said.
_FILLER_WORDS = frozenset({"um", "umm", "uh", "uhm", "er", "erm", "ah", "hmm", "mm"})
_FILLER_BIGRAMS = frozenset({("you", "know")})
_FUNCTION_WORDS = frozenset({
    "a", "an", "the", "i", "me", "my", "we", "us", "our", "you", "your", "he",
    "him", "his", "she", "her", "it", "its", "they", "them", "their", "this",
    "that", "these", "those", "there", "here", "is", "am", "are", "was", "were",
    "be", "been", "being", "do", "does", "did", "have", "has", "had", "will",
    "would", "can", "could", "should", "may", "might", "must", "shall", "to",
    "of", "in", "on", "at", "for", "with", "from", "by", "about", "as", "into",
    "and", "or", "but", "so", "because", "if", "when", "than", "then", "not",
    "no", "very", "too", "also", "just", "what", "which", "who", "how", "some",
    "any", "all", "more", "most", "much", "many", "lot", "lots", "i'm", "it's",
    "that's", "there's", "don't", "i've", "i'd", "i'll", "we're", "they're",
})
# A phrase never starts or ends on a joining word ("… club and", "and
# sometimes i …"); the window is skipped, not trimmed, so the clean shorter
# window wins. "so" may start one ("so many people") but not end one.
_EDGE_START_WORDS = frozenset({"and", "or", "but", "because", "then"})
_EDGE_END_WORDS = frozenset({"and", "or", "but", "so", "because", "then"})
# Stock phrases most learners share; no phrase overlapping one is reported.
_COMMON_PHRASES = tuple(tuple(p.split()) for p in (
    "i think it is", "i think that", "a lot of", "lots of people", "i would say",
    "when i was", "in my free time", "one of the most", "in my opinion",
    "i'm not sure", "i don't know", "i don't think", "it depends on",
    "first of all", "on the other hand", "in the future", "at the moment",
    "most of the time", "these days", "nowadays people", "as well as",
    "for example", "such as", "i want to", "i like to", "i have to",
    "i used to", "there are many", "there is a", "it is a", "it was a",
    "is one of", "kind of", "sort of", "a little bit", "my hometown is",
    "in my country", "i really like", "i am a", "it is very",
    # Whisper hallucinations on silence or music.
    "thank you for watching", "thanks for watching", "please subscribe",
    "subscribe to my channel", "see you next time", "thank you very much",
))


class RepeatedPhraseItem(BaseModel):
    phrase: str
    answer_count: int
    topic_count: int
    example: str


class RepeatedPhrasesResponse(BaseModel):
    window_days: int = WINDOW_DAYS
    sample_count: int = 0
    items: list[RepeatedPhraseItem] = Field(default_factory=list)


class _PhraseToken(NamedTuple):
    lower: str
    original: str
    proper: bool
    segment: int
    start: int
    end: int


def _phrase_tokens(transcript: Any) -> list[_PhraseToken]:
    """Spoken words with their segment, fillers dropped.

    A new segment starts at a sentence end (. ! ? ; : …) and at any non-word
    span such as a number, a bracket or a slash; a counted phrase never
    crosses segments, so "I collect. Old maps …" is not "collect old maps".
    Commas, hyphens, quotes and apostrophes do not break a segment.
    A word is taken as a proper noun when it is capitalised and does not start
    a sentence; "I" and its contractions are not proper nouns.
    """
    if not isinstance(transcript, str) or not transcript.strip():
        return []
    raw: list[_PhraseToken] = []
    segment = 0
    sentence_start = True
    prev_end = 0
    for match in _WORD_RE.finditer(transcript):
        gap = transcript[prev_end:match.start()]
        if raw and _SEGMENT_BREAK_RE.search(gap):
            segment += 1
        if _SENTENCE_END_RE.search(gap):
            sentence_start = True
        original = match.group(0)
        lower = original.lower()
        proper = (
            original[:1].isupper()
            and not sentence_start
            and lower != "i"
            and not lower.startswith("i'")
        )
        raw.append(_PhraseToken(lower, original, proper, segment, match.start(), match.end()))
        sentence_start = False
        prev_end = match.end()
    out: list[_PhraseToken] = []
    idx = 0
    while idx < len(raw):
        lower = raw[idx].lower
        if lower in _FILLER_WORDS:
            idx += 1
            continue
        if (
            idx + 1 < len(raw)
            and raw[idx + 1].segment == raw[idx].segment
            and (lower, raw[idx + 1].lower) in _FILLER_BIGRAMS
        ):
            idx += 2
            continue
        out.append(raw[idx])
        idx += 1
    return out


def _contains_run(haystack: tuple[str, ...], needle: tuple[str, ...]) -> bool:
    n = len(needle)
    if n == 0 or n > len(haystack):
        return False
    return any(haystack[i:i + n] == needle for i in range(len(haystack) - n + 1))


# A learner echoing the question swaps the person ("What is your favourite
# place" -> "My favourite place"), so both sides are compared person-neutral.
_ECHO_PERSON = {
    "i": "<p>", "me": "<p>", "you": "<p>",
    "my": "<pp>", "your": "<pp>", "mine": "<ppp>", "yours": "<ppp>",
    "i'm": "<p-be>", "you're": "<p-be>", "am": "<be>", "are": "<be>",
}


def _echo_key(words: tuple[str, ...]) -> tuple[str, ...]:
    return tuple(_ECHO_PERSON.get(word, word) for word in words)


def _question_words(question_text: Any) -> tuple[str, ...]:
    if not isinstance(question_text, str):
        return ()
    return _echo_key(tuple(m.group(0).lower() for m in _WORD_RE.finditer(question_text)))


def _display_phrase(gram: tuple[str, ...]) -> str:
    """The phrase as shown: the pronoun "I" (and "I'm", "I've", …) capitalised;
    every other word stays as matched ("ice", "idea", "it's")."""
    return " ".join(
        "I" + word[1:] if word == "i" or word.startswith("i'") else word
        for word in gram
    )


def _phrase_excluded(gram: tuple[str, ...]) -> bool:
    return all(word in _FUNCTION_WORDS for word in gram)


def _common_mask(tokens: list["_PhraseToken"]) -> list[bool]:
    """True for each word inside a stock phrase or Whisper hallucination said
    within one segment, so no fragment of it ("thank you for") is counted."""
    mask = [False] * len(tokens)
    lowers = [t.lower for t in tokens]
    for common in _COMMON_PHRASES:
        size = len(common)
        for start in range(len(lowers) - size + 1):
            if (
                tuple(lowers[start:start + size]) == common
                and tokens[start].segment == tokens[start + size - 1].segment
            ):
                for idx in range(start, start + size):
                    mask[idx] = True
    return mask


def _echo_mask(lowers: list[str], question_words: tuple[str, ...]) -> list[bool]:
    """True for each answer word inside a run of >= 3 words repeated from the question."""
    mask = [False] * len(lowers)
    if not question_words:
        return mask
    keys = _echo_key(tuple(lowers))
    for start in range(len(keys)):
        size = PHRASE_MIN_WORDS
        best = 0
        while start + size <= len(keys) and _contains_run(question_words, keys[start:start + size]):
            best = size
            size += 1
        for idx in range(start, start + best):
            mask[idx] = True
    return mask


def _answer_phrases(
    tokens: list[_PhraseToken],
    question_words: tuple[str, ...],
) -> dict[tuple[str, ...], int]:
    """Phrase -> first token index, one entry per phrase for this answer.

    Words repeated from the question, words of a stock phrase and proper
    nouns never start or sit inside a phrase.
    """
    lowers = [t.lower for t in tokens]
    echoed = _echo_mask(lowers, question_words)
    common = _common_mask(tokens)
    found: dict[tuple[str, ...], int] = {}
    for size in range(PHRASE_MIN_WORDS, PHRASE_MAX_WORDS + 1):
        for start in range(0, len(tokens) - size + 1):
            span = tokens[start:start + size]
            if span[0].segment != span[-1].segment:
                continue
            if (
                any(t.proper for t in span)
                or any(echoed[start:start + size])
                or any(common[start:start + size])
            ):
                continue
            gram = tuple(lowers[start:start + size])
            if gram[0] in _EDGE_START_WORDS or gram[-1] in _EDGE_END_WORDS:
                continue
            if gram in found or _phrase_excluded(gram):
                continue
            found[gram] = start
    return found


def _phrase_example(
    transcript: str, tokens: list[_PhraseToken], start: int, size: int,
) -> str:
    """The phrase as the learner said it: the transcript text of its own
    segment, widened word by word around the phrase up to 120 chars."""
    segment = tokens[start].segment
    lo, hi = start, start + size

    def _render(a: int, b: int) -> str:
        text = transcript[tokens[a].start:tokens[b - 1].end]
        prefix = "… " if a > 0 and tokens[a - 1].segment == segment else ""
        suffix = " …" if b < len(tokens) and tokens[b].segment == segment else ""
        return prefix + text + suffix

    grew = True
    while grew:
        grew = False
        for a, b in ((lo - 1, hi), (lo, hi + 1)):
            if a < 0 or b > len(tokens):
                continue
            if tokens[a].segment != segment or tokens[b - 1].segment != segment:
                continue
            if len(_render(a, b)) <= PHRASE_EXAMPLE_MAX_CHARS:
                lo, hi = a, b
                grew = True
    text = _render(lo, hi)
    if len(text) > PHRASE_EXAMPLE_MAX_CHARS:
        text = text[:PHRASE_EXAMPLE_MAX_CHARS - 1].rstrip() + "…"
    return text


def _aggregate_repeated_phrases(
    response_rows: list[dict[str, Any]],
    session_rows: list[dict[str, Any]],
    question_rows: list[dict[str, Any]],
    *,
    user_id: str,
    window: ContentWindow | None,
    now: datetime,
    cutoff: datetime,
) -> RepeatedPhrasesResponse:
    sessions: dict[str, dict[str, Any]] = {}
    for row in session_rows:
        if not _session_is_visible(row, user_id=user_id, window=window, now=now):
            continue
        started = _parse_recorded_at(row.get("started_at"))
        if started is None or started < cutoff:
            continue
        sessions[str(row["id"])] = row

    questions: dict[str, dict[str, Any]] = {
        str(q["id"]): q for q in question_rows if isinstance(q, dict) and q.get("id") is not None
    }

    answers: list[dict[str, Any]] = []
    seen_rids: set[str] = set()
    for row in response_rows:
        if not isinstance(row, dict) or row.get("id") is None:
            continue
        rid = str(row["id"])
        if rid in seen_rids:
            continue
        sid = str(row.get("session_id") or "")
        session = sessions.get(sid)
        if session is None:
            continue
        if str(row.get("transcript_reliability") or "").strip().lower() == "low":
            continue
        tokens = _phrase_tokens(row.get("transcript"))
        if not tokens:
            continue
        seen_rids.add(rid)
        question = questions.get(str(row.get("question_id") or ""))
        if question is not None and str(question.get("session_id") or "") != sid:
            question = None
        topic = " ".join(str(session.get("topic") or "").split()).lower()
        answers.append({
            "rid": rid,
            "transcript": row.get("transcript"),
            "tokens": tokens,
            "topic": topic,
            "started": _parse_recorded_at(session.get("started_at")),
            "phrases": _answer_phrases(
                tokens, _question_words(question.get("question_text") if question else None)
            ),
        })

    sample_count = len(answers)
    if sample_count < MIN_SAMPLE_COUNT:
        return RepeatedPhrasesResponse(window_days=WINDOW_DAYS, sample_count=sample_count, items=[])

    holders: dict[tuple[str, ...], list[dict[str, Any]]] = {}
    for answer in answers:
        for gram in answer["phrases"]:
            holders.setdefault(gram, []).append(answer)

    candidates: dict[tuple[str, ...], dict[str, Any]] = {}
    for gram, held in holders.items():
        if len(held) < PHRASE_MIN_ANSWERS:
            continue
        topics = {a["topic"] for a in held if a["topic"]}
        if len(topics) < PHRASE_MIN_TOPICS:
            continue
        candidates[gram] = {"answers": held, "rids": frozenset(a["rid"] for a in held), "topics": len(topics)}

    # (d) A phrase that only ever appears inside a longer kept phrase is that phrase.
    maximal = {
        gram: info
        for gram, info in candidates.items()
        if not any(
            len(other) > len(gram)
            and other_info["rids"] == info["rids"]
            and _contains_run(other, gram)
            for other, other_info in candidates.items()
        )
    }
    ranked = sorted(
        maximal.items(),
        key=lambda kv: (-len(kv[1]["rids"]), -kv[1]["topics"], -len(kv[0]), " ".join(kv[0])),
    )
    chosen: list[tuple[tuple[str, ...], dict[str, Any]]] = []
    for gram, info in ranked:
        # Overlapping pieces of one longer spoken chunk come from the same
        # answers; show that chunk once.
        if any(
            _contains_run(c, gram) or _contains_run(gram, c) or c_info["rids"] == info["rids"]
            for c, c_info in chosen
        ):
            continue
        chosen.append((gram, info))
        if len(chosen) == MAX_ITEMS:
            break

    items: list[RepeatedPhraseItem] = []
    epoch = datetime.min.replace(tzinfo=timezone.utc)
    for gram, info in chosen:
        latest = max(info["answers"], key=lambda a: (a["started"] or epoch, a["rid"]))
        items.append(RepeatedPhraseItem(
            phrase=_display_phrase(gram),
            answer_count=len(info["rids"]),
            topic_count=info["topics"],
            example=_phrase_example(
                latest["transcript"], latest["tokens"], latest["phrases"][gram], len(gram),
            ),
        ))
    return RepeatedPhrasesResponse(window_days=WINDOW_DAYS, sample_count=sample_count, items=items)


def _fetch_phrase_sessions(
    user_id: str,
    cutoff_iso: str,
    *,
    window: ContentWindow,
    now: datetime,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for page in range(_PHRASE_SESSION_PAGES):
        start = page * _MARKS_PAGE_SIZE
        q = (
            supabase_admin.table("sessions")
            .select(_PHRASE_SESSION_COLS)
            .eq("user_id", user_id)
            .is_("sitting_id", "null")
            .is_("class_assignment_item_id", "null")
            .gte("started_at", cutoff_iso)
        )
        q = _apply_history_visibility_filter(q, window, now=now)
        res = (
            q.order("started_at", desc=True)
            .order("id", desc=True)
            .range(start, start + _MARKS_PAGE_SIZE - 1)
            .execute()
        )
        batch = list(getattr(res, "data", None) or [])
        rows.extend(batch)
        if len(batch) < _MARKS_PAGE_SIZE:
            break
    return rows


def _fetch_phrase_responses(session_ids: list[str]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for chunk_start in range(0, len(session_ids), _SESSION_CHUNK_SIZE):
        chunk = session_ids[chunk_start:chunk_start + _SESSION_CHUNK_SIZE]
        for page in range(_PHRASE_RESPONSE_PAGES):
            start = page * _MARKS_PAGE_SIZE
            res = (
                supabase_admin.table("responses")
                .select(_PHRASE_RESPONSE_COLS)
                .in_("session_id", chunk)
                .order("id")
                .range(start, start + _MARKS_PAGE_SIZE - 1)
                .execute()
            )
            batch = list(getattr(res, "data", None) or [])
            rows.extend(batch)
            if len(batch) < _MARKS_PAGE_SIZE:
                break
        else:
            raise RuntimeError(
                f"repeated_phrases responses exceeded page ceiling ({_PHRASE_RESPONSE_PAGES})"
            )
    return rows


def _fetch_phrase_questions(question_ids: list[str]) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for start in range(0, len(question_ids), _SESSION_CHUNK_SIZE):
        chunk = question_ids[start:start + _SESSION_CHUNK_SIZE]
        res = (
            supabase_admin.table("questions")
            .select("id,session_id,question_text")
            .in_("id", chunk)
            .execute()
        )
        rows.extend(getattr(res, "data", None) or [])
    return rows


def _phrases_unavailable(exc: Exception, context: str) -> HTTPException:
    return safe_error(
        exc,
        status_code=503,
        error_code="speaking_insights_unavailable",
        message="Không tải được dữ liệu cụm lặp.",
        context=context,
    )


@router.get("/repeated-phrases", response_model=RepeatedPhrasesResponse)
async def get_repeated_phrases(
    response: Response,
    authorization: str | None = Header(default=None),
) -> RepeatedPhrasesResponse:
    response.headers["Cache-Control"] = "private, no-store"
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user.get("id") if isinstance(auth_user, dict) else None
    if not isinstance(user_id, str) or not user_id:
        raise HTTPException(401, "Missing authenticated user id")

    now = datetime.now(timezone.utc)
    try:
        window = await run_in_threadpool(
            retention_policy.content_window, user_id, now, strict=True,
        )
    except Exception as exc:  # noqa: BLE001
        raise _phrases_unavailable(exc, "speaking_insights.phrases_window") from exc
    if retention_policy.window_closed(window, now=now):
        return RepeatedPhrasesResponse(window_days=WINDOW_DAYS, items=[])

    cutoff = now - timedelta(days=WINDOW_DAYS)
    try:
        session_rows = await run_in_threadpool(
            _fetch_phrase_sessions, user_id, cutoff.isoformat(), window=window, now=now,
        )
    except Exception as exc:  # noqa: BLE001
        raise _phrases_unavailable(exc, "speaking_insights.phrases_sessions") from exc

    session_ids = [
        str(row["id"])
        for row in session_rows
        if _session_is_visible(row, user_id=user_id, window=window, now=now)
    ]
    if not session_ids:
        return RepeatedPhrasesResponse(window_days=WINDOW_DAYS, items=[])

    try:
        response_rows = await run_in_threadpool(_fetch_phrase_responses, session_ids)
    except Exception as exc:  # noqa: BLE001
        raise _phrases_unavailable(exc, "speaking_insights.phrases_responses") from exc

    question_ids = sorted({
        str(row["question_id"])
        for row in response_rows
        if isinstance(row, dict) and row.get("question_id") is not None
    })
    question_rows: list[dict[str, Any]] = []
    if question_ids:
        try:
            question_rows = await run_in_threadpool(_fetch_phrase_questions, question_ids)
        except Exception as exc:  # noqa: BLE001
            raise _phrases_unavailable(exc, "speaking_insights.phrases_questions") from exc

    # CPU work that grows with the number of answers: off the event loop, so other
    # requests are still served meanwhile.
    return await run_in_threadpool(
        _aggregate_repeated_phrases,
        response_rows,
        session_rows,
        question_rows,
        user_id=user_id,
        window=window,
        now=now,
        cutoff=cutoff,
    )
