"""Recording identity, in-flight single-flight coordination, and conditional saves.

NOTE (Mục 973 · D-1253): The in-flight table (`_IN_FLIGHT`) lives inside a
single Python process. Across multiple worker processes or rolling deploys,
duplicate requests can still call AI twice (DB unique constraint still keeps a
single `responses` row). Full cross-process coordination requires a DB table
(migration — explicitly out of scope here).
"""
from __future__ import annotations

import asyncio
import copy
import hashlib
import re
from dataclasses import dataclass, field
from typing import Any

from fastapi import HTTPException

# ── Speaking time budgets (Mục 973 · D-1253, Bản 1.2) ─────────────────────────
# Single source of truth for all Speaking submission timeouts.
REQUEST_BUDGET_SECONDS = 160.0          # Total budget after upload read finishes (page waits 180s)
WAITER_TIMEOUT_SECONDS = 160.0          # Waiter cap; on expiry return 503 retryable, never self-grade
STORAGE_UPLOAD_TIMEOUT_SECONDS = 20.0   # Storage archival cap -> 503 recording_storage_unavailable
STT_ATTEMPT_TIMEOUT_SECONDS = 40.0      # Bản 1.2: 40s per STT attempt
STT_TOTAL_TIMEOUT_SECONDS = 75.0        # Bản 1.2: 75s whole STT step
STT_MAX_ATTEMPTS = 2                    # Bản 1.2: initial call + at most 1 retry (conn/429/5xx/40s)
GRADING_FALLBACK_RESERVE_SECONDS = 30.0 # Bản 1.3: reserve 30s for fallback AI when one follows

_TOKEN = re.compile(r"/[^/]+\.([0-9a-f-]{36})\.([0-9a-f]{64})\.[a-z0-9]+$")


def submission_id(row):
    match = _TOKEN.search((row or {}).get("audio_storage_path") or "")
    return match.group(1) if match else None


def submission_revision(row):
    if not row:
        return "absent"
    return hashlib.sha256(f"{row['id']}:{row.get('audio_storage_path') or ''}".encode()).hexdigest()


class SubmissionReplay(Exception):
    def __init__(self, response_id):
        self.response_id = response_id


# ── In-process single-flight table (Phần A) ───────────────────────────────────

InFlightKey = tuple[str, str, str, str]


@dataclass(frozen=True)
class InFlightOutcome:
    """Plain data outcome shared with waiters (never share exception objects)."""
    kind: str  # "succeeded" | "http_error" | "cancelled"
    status_code: int | None = None
    detail: Any = None
    headers: dict[str, str] | None = None
    response_id: str | None = None


@dataclass
class _InFlightSlot:
    key: InFlightKey
    storage_path: str
    audio_bytes: bytes | None
    done: asyncio.Event = field(default_factory=asyncio.Event)
    outcome: InFlightOutcome | None = None
    waiter_count: int = 0

    def take_audio_once(self) -> bytes | None:
        data = self.audio_bytes
        self.audio_bytes = None
        return data


_IN_FLIGHT: dict[InFlightKey, _InFlightSlot] = {}


def claim_or_join(
    key: InFlightKey,
    storage_path: str,
    audio_bytes: bytes,
) -> tuple[_InFlightSlot, bool]:
    """Synchronously claim ownership or join an active slot (ZERO awaits inside).

    Raises 409 `submission_audio_changed` when the same key arrives with a
    different audio hash.
    """
    existing = _IN_FLIGHT.get(key)
    if existing is not None:
        if existing.storage_path != storage_path:
            raise HTTPException(409, {"code": "submission_audio_changed"})
        existing.waiter_count += 1
        return existing, False
    slot = _InFlightSlot(key=key, storage_path=storage_path, audio_bytes=audio_bytes)
    _IN_FLIGHT[key] = slot
    return slot, True


def complete_slot(slot: _InFlightSlot, outcome: InFlightOutcome) -> None:
    """Release the slot and wake all waiters. Safe to call in `finally`."""
    slot.outcome = outcome
    # Free the single shared audio copy immediately unless a live waiter needs
    # to take over after an owner cancellation.
    if outcome.kind != "cancelled" or slot.waiter_count <= 0:
        slot.audio_bytes = None
    if _IN_FLIGHT.get(slot.key) is slot:
        _IN_FLIGHT.pop(slot.key, None)
    slot.done.set()


def leave_waiter(slot: _InFlightSlot) -> None:
    """Decrement waiter count when a waiter finishes, times out, or disconnects."""
    slot.waiter_count = max(0, slot.waiter_count - 1)
    if slot.done.is_set() and slot.waiter_count == 0:
        slot.audio_bytes = None


def raise_fresh_http_error(outcome: InFlightOutcome) -> None:
    """Construct a fresh HTTPException per waiter (no shared tracebacks)."""
    status_code = outcome.status_code if outcome.status_code is not None else 500
    detail = copy.deepcopy(outcome.detail)
    headers = dict(outcome.headers) if outcome.headers else None
    raise HTTPException(status_code, detail=detail, headers=headers)


async def acquire_submission_slot(
    key: InFlightKey,
    storage_path: str,
    audio_bytes: bytes | None,
    *,
    waiter_timeout_seconds: float = WAITER_TIMEOUT_SECONDS,
) -> tuple[_InFlightSlot | None, InFlightOutcome | None, bytes | None]:
    """Claim ownership or wait for the current owner (drops waiter audio ref).

    Returns ``(owned_slot, None, owned_audio_bytes)`` when this caller owns the
    slot and must run the submission pipeline, or ``(None, outcome, None)`` when
    an earlier owner completed with ``succeeded`` or ``http_error``.

    If the owner is cancelled while waiters are alive, all waiters wake and
    synchronously race through `claim_or_join`: EXACTLY ONE becomes the new
    owner (reclaiming the single audio copy from the cancelled slot) and all
    others re-enter waiting on the new slot.
    """
    current_audio: bytes | None = audio_bytes
    while True:
        existing = _IN_FLIGHT.get(key)
        if existing is None:
            if current_audio is None:
                # Audio was already dropped and previous owner left nothing to claim.
                raise HTTPException(
                    503,
                    {
                        "code": "submission_in_progress",
                        "message": "Bản ghi chưa hoàn tất. Vui lòng gửi lại.",
                    },
                )
            slot = _InFlightSlot(key=key, storage_path=storage_path, audio_bytes=current_audio)
            _IN_FLIGHT[key] = slot
            return slot, None, current_audio

        if existing.storage_path != storage_path:
            raise HTTPException(409, {"code": "submission_audio_changed"})

        # Waiter drops its own audio reference before awaiting so N concurrent
        # retries never retain N copies in memory.
        current_audio = None
        existing.waiter_count += 1
        try:
            try:
                await asyncio.wait_for(existing.done.wait(), timeout=waiter_timeout_seconds)
            except asyncio.TimeoutError:
                raise HTTPException(
                    503,
                    {
                        "code": "submission_in_progress",
                        "message": "Bản ghi đang được xử lý. Vui lòng thử lại sau.",
                    },
                ) from None
            outcome = existing.outcome
            if outcome is not None and outcome.kind == "cancelled":
                # Hand the single audio copy to exactly one woken waiter.
                handoff_audio = existing.take_audio_once()
                if handoff_audio is not None:
                    current_audio = handoff_audio
                continue
            return None, outcome, None
        finally:
            leave_waiter(existing)


def in_flight_count() -> int:
    return len(_IN_FLIGHT)


def load_response(db, session_id, question_id):
    rows = (db.table("responses").select("id,audio_storage_path")
            .eq("session_id", session_id).eq("question_id", question_id)
            .limit(1).execute().data) or []
    return rows[0] if rows else None


def check_submission(current, token, storage_path, expected_revision):
    if submission_id(current) == token:
        if current.get("audio_storage_path") != storage_path:
            raise HTTPException(409, {"code": "submission_audio_changed"})
        raise SubmissionReplay(current["id"])
    if submission_revision(current) != expected_revision:
        raise HTTPException(409, {"code": "submission_superseded",
                                 "message": "Bản ghi đã thay đổi. Hãy gửi lại bản ghi đang giữ."})


def save_response(db, row, *, baseline, token, storage_path, expected_revision):
    current = load_response(db, row["session_id"], row["question_id"])
    check_submission(current, token, storage_path, expected_revision)
    if baseline:
        query = db.table("responses").update(row).eq("id", baseline["id"])
        old_path = baseline.get("audio_storage_path")
        query = query.eq("audio_storage_path", old_path) if old_path else query.is_("audio_storage_path", "null")
        saved = query.execute().data
        if saved:
            return baseline["id"]
    else:
        try:
            saved = db.table("responses").insert(row).execute().data
            if saved:
                return saved[0]["id"]
        except Exception:
            # The existing unique session/question index arbitrates insert races.
            current = load_response(db, row["session_id"], row["question_id"])
            if current:
                check_submission(current, token, storage_path, expected_revision)
            raise
    current = load_response(db, row["session_id"], row["question_id"])
    check_submission(current, token, storage_path, expected_revision)
    raise HTTPException(409, {"code": "submission_superseded"})
