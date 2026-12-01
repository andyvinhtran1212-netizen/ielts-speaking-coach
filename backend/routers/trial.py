"""Free-trial routes (0047). T002 owns only ``GET /api/trial/status``; the
write handlers arrive in T003/T007/T006/T013 (this file is shared, sequential).

``status`` order (FR-020): kill switch (env, before the JWT) -> constant 200
{open:false, reason:paused} with no DB read -> JWT (401) -> suspended (403) ->
200 with open/reason/eligible. Flag OFF, closed programme and not eligible are
all 200 here, never 404/503/403. No provider call, no reservation, no write.
"""
from __future__ import annotations

import logging

from fastapi import APIRouter, Header, HTTPException, Response

from routers.auth import get_supabase_user
from services import trial_service as trial

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/trial", tags=["trial"])


_READ_HEADERS = {"Cache-Control": "no-store, private", "Vary": "Authorization"}


def _body(response: Response, payload: dict):
    response.headers.update(_READ_HEADERS)
    return payload


@router.get("/status")
async def trial_status(response: Response, authorization: str | None = Header(default=None)):
    if trial.kill_switch_on():
        return _body(response, {"open": False, "reason": "paused"})
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user.get("id")
    try:
        # Only pre-371 columns up to here: a closed programme (flag off before
        # migration 371, paused for missing config) must still answer 200.
        if user_id and await trial.select_suspended(user_id):
            raise HTTPException(status_code=403, detail="trial_not_eligible",
                                headers=_READ_HEADERS)
        closed = await trial.closed_without_schema()
    except trial.TrialUnavailable:
        raise HTTPException(status_code=503, detail="trial_unavailable", headers=_READ_HEADERS)
    if closed is not None:
        # Inert path: flag off / unconfigured. No trial table, no salt, no
        # limiter is touched, so the answer is identical before and after 371.
        return _body(response, trial.status_payload(open_=False, reason=closed[1], eligible=False))
    # Live programme: FR-038 per-user read budget first (fail closed -> 429),
    # before the spend ledger and eligibility reads it protects.
    try:
        await trial.read_hit(user_id)
    except trial.TrialReadLimited:
        raise HTTPException(status_code=429, detail="trial_read_limit",
                            headers={**_READ_HEADERS, "Retry-After": "60"})
    try:
        open_, reason = await trial.live_state()
    except trial.TrialUnavailable:
        raise HTTPException(status_code=503, detail="trial_unavailable", headers=_READ_HEADERS)
    try:
        eligible = await trial.is_trial_eligible(user_id, auth_user)
    except trial.TrialUnavailable:
        eligible = False  # fail closed: a failed read is "not eligible", not a 503
    return _body(response, trial.status_payload(open_=open_, reason=reason, eligible=eligible))
