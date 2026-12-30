"""Planned-maintenance guard for NEW learner work (PUBLICSITE-0059 FR-016, H50).

While the runtime flag ``maintenance_mode`` is ON, an endpoint that STARTS new
learner work answers ``503`` with ``code: "maintenance"`` (the shape the shell's
MaintenanceGate already listens for, PR #2798). Work already under way is never
paused: saves, submits, uploads and resumes of an existing attempt, sitting,
session or assignment keep working, because their clocks run on the server.

The guard is called INSIDE a handler (or the service it delegates to), at the
point where the code knows the request would create something new. A router- or
URL-level dependency cannot tell a new mock attempt from a resumed one, which is
why #2798 dropped that design after five review rounds.

* Default OFF: a missing row is "not in maintenance". Turning it on is an
  operations decision (a ``runtime_flags`` row), never made by code.
* ``on_error=False`` with ``last_known_for=600`` (FLAG-LAST-KNOWN-1, D-1728):
  if the flag cannot be read, the guard holds the last-known value for up to
  10 minutes (with a 5 s retry backoff) so an ongoing maintenance window does
  not flip open during a brief outage. When expired or never read, it falls
  back to ``on_error=False`` (let requests through); the switch must never
  become its own outage.
* The body carries BOTH ``error_code`` (so ``services/errors.safe_detail`` lets a
  5xx dict through) and ``code`` (what the frontend reads).
"""

from __future__ import annotations

from typing import Callable

from fastapi import HTTPException
from starlette.concurrency import run_in_threadpool
from pydantic import BaseModel

from services import runtime_flags

MAINTENANCE_FLAG = "maintenance_mode"
MAINTENANCE_LAST_KNOWN_SECONDS = 600.0

MAINTENANCE_DETAIL = {
    "error_code": "maintenance",
    "code": "maintenance",
    "message": "Aver Learning đang bảo trì. Vui lòng quay lại sau.",
}


class MaintenanceDetail(BaseModel):
    error_code: str
    code: str
    message: str


class MaintenanceResponse(BaseModel):
    """Body of the 503 a guarded route sends during planned maintenance."""

    detail: MaintenanceDetail


# Pass as ``responses=MAINTENANCE_RESPONSES`` on a route that calls the guard, so OpenAPI says so.
MAINTENANCE_RESPONSES: dict = {
    503: {"description": "Planned maintenance: new work is paused; running work is unaffected (Retry-After: 300).",
          "model": MaintenanceResponse},
}


def in_maintenance() -> bool:
    return runtime_flags.is_enabled(
        MAINTENANCE_FLAG,
        default=False,
        on_error=False,
        last_known_for=MAINTENANCE_LAST_KNOWN_SECONDS,
    )


def block_new_work() -> None:
    """Raise the maintenance 503 when the flag is on. Call only where the request is about to start NEW work."""
    if in_maintenance():
        raise HTTPException(status_code=503, detail=dict(MAINTENANCE_DETAIL), headers={"Retry-After": "300"})


def block_new_work_unless_resuming(is_resuming: Callable[[], bool]) -> None:
    """For a resume-or-create endpoint: refuse only when it would CREATE.

    ``is_resuming`` runs only while the flag is on, so the normal path costs no
    extra query. If it cannot answer (raises), the request goes through: a
    guard must not cost a learner work they already have.
    """
    if not in_maintenance():
        return
    try:
        resuming = bool(is_resuming())
    except Exception:  # noqa: BLE001 - fail open, see docstring
        return
    if not resuming:
        raise HTTPException(status_code=503, detail=dict(MAINTENANCE_DETAIL), headers={"Retry-After": "300"})


# Async call sites (a handler running on the event loop) use these. A cold or expired
# flag cache makes ``runtime_flags.is_enabled`` do a synchronous PostgREST read, and a
# resume predicate does another; both run in the worker pool so a slow database never
# stalls the loop (and the saves and submits on it). Sync services that are already
# offloaded (quiz_service, mock_exam_service, reading's _learner_write) use the sync pair.

async def ablock_new_work() -> None:
    await run_in_threadpool(block_new_work)


async def ablock_new_work_unless_resuming(is_resuming: Callable[[], bool]) -> None:
    await run_in_threadpool(block_new_work_unless_resuming, is_resuming)
