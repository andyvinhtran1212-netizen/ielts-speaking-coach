"""routers/speaking_insights.py — learner Speaking pronunciation, pace, and short-answer insights."""

from __future__ import annotations

from collections import Counter
from datetime import date, datetime, timedelta, timezone
from datetime import time as dt_time
import logging
import math
import statistics
from typing import Any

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
