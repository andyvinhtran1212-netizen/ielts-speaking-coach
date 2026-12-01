"""Free-trial routes (0047). T002 owns only ``GET /api/trial/status``; the
write handlers arrive in T003/T007/T006/T013 (this file is shared, sequential).

``status`` order (FR-020): kill switch (env, before the JWT) -> constant 200
{open:false, reason:paused} with no DB read -> JWT (401) -> suspended (403) ->
200 with open/reason/eligible. Flag OFF, closed programme and not eligible are
all 200 here, never 404/503/403. No provider call, no reservation, no write.
"""
from __future__ import annotations

import logging

from fastapi import APIRouter, Header, HTTPException

from routers.auth import get_supabase_user
from services import trial_service as trial

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/trial", tags=["trial"])


@router.get("/status")
async def trial_status(authorization: str | None = Header(default=None)):
    if trial.kill_switch_on():
        return {"open": False, "reason": "paused"}
    auth_user = await get_supabase_user(authorization)
    user_id = auth_user.get("id")
    try:
        # Only pre-371 columns up to here: a closed programme (flag off before
        # migration 371, paused for missing config) must still answer 200.
        if user_id and await trial.select_suspended(user_id):
            raise HTTPException(status_code=403, detail="trial_not_eligible")
        open_, reason = await trial.current_state()
    except trial.TrialUnavailable:
        raise HTTPException(status_code=503, detail="trial_unavailable")
    eligible = False
    if user_id and reason not in ("disabled", "paused"):
        # Eligibility needs 371 tables and TRIAL_HASH_SALT; any failure there
        # is "not eligible", never a 503 for the status read (fail closed).
        try:
            eligible = await trial.is_trial_eligible(user_id, auth_user)
        except trial.TrialUnavailable:
            eligible = False
    return trial.status_payload(open_=open_, reason=reason, eligible=eligible)
