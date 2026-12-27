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


async def record_bounded(
    action: str,
    actor_id: str | None,
    detail: dict[str, Any],
    *,
    timeout_seconds: float = DEFAULT_TRACE_TIMEOUT_SECONDS,
    db=None,
) -> bool:
    """Best-effort async trace write on a worker thread, capped at ``timeout_seconds``.

    Mục 1211 / D-1577 (Điều kiện 1 & 2): after timeout, the outcome is unknown
    (the worker thread cannot be killed and may still commit), so this returns
    ``False`` and **never retries** to avoid duplicate trace rows. Never raises.
    """
    fut = asyncio.ensure_future(
        asyncio.to_thread(record_outcome, action, actor_id, detail, db=db)
    )
    try:
        logged, _timed_out = await asyncio.wait_for(asyncio.shield(fut), timeout=timeout_seconds)
        return bool(logged)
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
