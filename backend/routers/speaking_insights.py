"""routers/speaking_insights.py — learner Speaking pronunciation insights (SPK-WEAK-PHONEME-1).

Exposes:
    GET /api/speaking/weak-phonemes — aggregates the learner's persisted
        ``speaking_progress_marks.weak_phonemes`` over the last 30 days across
        free/self-practice sessions only (excludes mock sittings and class
        assignments), returning up to 3 recurring weak phonemes once at least
        10 assessed sentences exist.
"""

from __future__ import annotations

from collections import Counter
from datetime import datetime, timedelta, timezone
from typing import Any

from fastapi import APIRouter, Header, HTTPException, Response
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from database import supabase_admin
from routers.auth import get_supabase_user
from services.errors import safe_error
from services.phoneme_ref import PHONEME_REF

WINDOW_DAYS = 30
MIN_SAMPLE_COUNT = 10
MIN_PHONEME_SENTENCES = 3
MAX_ITEMS = 3
_SESSION_CHUNK_SIZE = 200
_MARKS_PAGE_SIZE = 1000
_MAX_MARKS_PAGES = 5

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


def _fetch_marks(user_id: str, cutoff_iso: str) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for page in range(_MAX_MARKS_PAGES):
        start = page * _MARKS_PAGE_SIZE
        end = start + _MARKS_PAGE_SIZE - 1
        res = (
            supabase_admin.table("speaking_progress_marks")
            .select("user_id,session_id,weak_phonemes,recorded_at,class_assignment_item_id")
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
