"""Shared best-effort staff action trace on ``governance_audit`` (Mục 1201 · D-1563).

Writes ONLY IDs, numbers, and timestamps (never learner names, emails, learner
IDs, essays, or examiner comments). Failures are logged with
``logger.exception`` and return ``False`` — never raising into the primary
committed operation.
"""
from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

import httpx

import database

logger = logging.getLogger(__name__)

DEFAULT_TRACE_TIMEOUT_SECONDS = 2.0
MAX_TRACE_IDS = 200

# Strong refs: asyncio keeps only weak ones to running tasks.
_kept_jobs: set = set()


def actor_id_from(actor: Any) -> str | None:
    """Return string actor id from a ``require_admin`` return value, if present."""
    if isinstance(actor, dict) and actor.get("id"):
        return str(actor["id"])
    return None


def capped_ids(ids: list[str], *, limit: int = MAX_TRACE_IDS) -> tuple[list[str], int]:
    """Return ``(ids[:limit], len(ids))`` so trace rows stay bounded."""
    items = [str(i) for i in ids]
    return items[:limit], len(items)


async def read_before_bounded(
    fn,
    *,
    label: str,
    timeout_seconds: float = DEFAULT_TRACE_TIMEOUT_SECONDS,
) -> tuple[Any, bool]:
    """Run a sync pre-change read off-loop with a hard timeout; never raises.

    Returns ``(result, True)`` on success or ``(None, False)`` on error/timeout
    so the caller can still perform the primary action and log ``partial: true``.
    """
    try:
        value = await asyncio.wait_for(asyncio.to_thread(fn), timeout=timeout_seconds)
        return value, True
    except Exception as exc:  # noqa: BLE001 — trace pre-read must never block primary action
        logger.warning("[staff-trace] pre-read failed label=%s err=%s", label, exc.__class__.__name__)
        return None, False


def is_timeout_error(exc: BaseException) -> bool:
    """True when ``exc`` indicates a lock/statement timeout (e.g. SQLSTATE 57014)."""
    if isinstance(exc, (TimeoutError, httpx.TimeoutException)):
        return True
    msg = str(exc).lower()
    return "57014" in msg or "timeout" in msg or "timed out" in msg


def record_outcome(
    action: str,
    actor_id: str | None,
    detail: dict[str, Any],
    *,
    db=None,
) -> tuple[bool, bool]:
    """Insert one ``governance_audit`` row and return ``(logged, timed_out)``."""
    client = db if db is not None else database.supabase_admin
    try:
        client.table("governance_audit").insert({
            "action": action,
            "admin_id": str(actor_id) if actor_id else None,
            "detail": json.dumps(detail, ensure_ascii=False, sort_keys=True),
        }).execute()
        return True, False
    except Exception as exc:  # noqa: BLE001 — primary write already committed
        timed_out = is_timeout_error(exc)
        logger.exception(
            "[staff-trace] governance_audit insert failed action=%s timed_out=%s",
            action,
            timed_out,
        )
        return False, timed_out


def record(
    action: str,
    actor_id: str | None,
    detail: dict[str, Any],
    *,
    db=None,
) -> bool:
    """Insert one ``governance_audit`` row; returns ``False`` on failure."""
    logged, _timed_out = record_outcome(action, actor_id, detail, db=db)
    return logged


def _keep_jobs(action: str, background_tasks: Any) -> None:
    async def _run() -> None:
        try:
            await background_tasks()
        except Exception:  # noqa: BLE001 — same as a crashed BackgroundTask
            logger.exception("[staff-trace] cancelled-request jobs failed action=%s", action)

    task = asyncio.create_task(_run())
    _kept_jobs.add(task)
    task.add_done_callback(_kept_jobs.discard)


async def record_bounded(
    action: str,
    actor_id: str | None,
    detail: dict[str, Any],
    *,
    timeout_seconds: float = DEFAULT_TRACE_TIMEOUT_SECONDS,
    db=None,
    background_tasks: Any = None,
) -> bool:
    """Best-effort async trace write on a worker thread, capped at ``timeout_seconds``.

    Mục 1211 / D-1577 (Điều kiện 1 & 2): after timeout, the outcome is unknown
    (the worker thread cannot be killed and may still commit), so this returns
    ``False`` and **never retries** to avoid duplicate trace rows. Never raises.

    A route that already queued jobs passes its ``background_tasks``: a request
    cancelled while the trace is pending never sends a response, so those jobs
    would never run although the primary write already committed. They get their
    own task instead, and the cancellation still propagates.
    """
    fut = asyncio.ensure_future(
        asyncio.to_thread(record_outcome, action, actor_id, detail, db=db)
    )
    try:
        logged, _timed_out = await asyncio.wait_for(asyncio.shield(fut), timeout=timeout_seconds)
        return bool(logged)
    except asyncio.CancelledError:
        if background_tasks is not None and background_tasks.tasks:
            _keep_jobs(action, background_tasks)
        raise
    except asyncio.TimeoutError:
        logger.warning(
            "[staff-trace] governance_audit insert timed out action=%s timeout=%.1fs",
            action,
            timeout_seconds,
        )
        return False
    except Exception:  # noqa: BLE001 — primary write already committed
        logger.exception("[staff-trace] bounded insert failed action=%s", action)
        return False
