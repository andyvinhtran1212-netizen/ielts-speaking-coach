"""In-process health registry for backend background loops (BG-LOOP-HEALTH-1).

Tracks the 6 background loops started from FastAPI lifespan:
  - ai_model_overrides
  - writing_reaper
  - full_test_reaper
  - retake_reaper
  - course_timer_reaper
  - row_growth_alert

Safety invariants:
  - Holds strong references to every loop Task and fire-and-forget alert Task.
  - All registry mutations execute on the event loop; DB alert writes run via
    ``asyncio.to_thread`` wrapped in ``try/except Exception`` (never fatal).
  - Alert ``message`` and ``extra`` contain ONLY loop name, error class name,
    consecutive failure count, reason, and pid — NEVER ``str(exc)``.
  - ``stale`` is computed at read time and never writes to ``error_logs``.
  - ``CancelledError`` during shutdown does not mark ``task_exited`` or alert.
"""

from __future__ import annotations

import asyncio
import logging
import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Coroutine

from services.error_log_alert import alert_once as _shared_alert_once

logger = logging.getLogger(__name__)

FAILURE_ALERT_THRESHOLD = 3
ALERT_RETRY_INTERVAL_SECONDS = 300.0
MIN_STALE_SECONDS = 180.0
ALERT_URL = "/internal/background-loops"

_now = time.time


def _default_alert_once(key: str, day_start_iso: str, message: str, extra: dict[str, Any]) -> bool:
    return _shared_alert_once(key, day_start_iso, message, extra, url=ALERT_URL)


_alert_fn = _default_alert_once


@dataclass
class LoopState:
    name: str
    interval_s: float
    initial_delay_s: float = 0.0
    enabled: bool = True
    started_at: float | None = None
    last_ok_at: float | None = None
    last_error_at: float | None = None
    last_error_type: str | None = None
    consecutive_failures: int = 0
    last_alert_day: str | None = None
    last_alert_attempt_day: str | None = None
    last_alert_attempt_at: float | None = None
    task_exited: bool = False
    task: asyncio.Task[Any] | None = None


_loops: dict[str, LoopState] = {}
_alert_tasks: set[asyncio.Task[Any]] = set()


def _iso(ts: float | None) -> str | None:
    if ts is None:
        return None
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


def _utc_day_bounds(ts: float) -> tuple[str, str]:
    dt = datetime.fromtimestamp(ts, tz=timezone.utc)
    day = dt.date().isoformat()
    day_start = datetime(dt.year, dt.month, dt.day, tzinfo=timezone.utc).isoformat()
    return day, day_start


def _sanitize_error_type(error_type: str | None) -> str:
    cleaned = (error_type or "Error").strip().split()[0]
    return cleaned[:80] or "Error"


def reset() -> None:
    """Test helper: clear registered loops and alert task refs."""
    _loops.clear()
    _alert_tasks.clear()


def register(
    name: str,
    *,
    interval_s: float,
    initial_delay_s: float = 0.0,
    enabled: bool = True,
    now: float | None = None,
) -> LoopState:
    """Register (or replace) a loop entry in the process registry."""
    ts = _now() if now is None else float(now)
    state = LoopState(
        name=name,
        interval_s=float(interval_s),
        initial_delay_s=max(0.0, float(initial_delay_s)),
        enabled=bool(enabled),
        started_at=ts,
    )
    _loops[name] = state
    return state


async def _send_alert_safe(
    name: str,
    day: str,
    key: str,
    day_start_iso: str,
    message: str,
    extra: dict[str, Any],
) -> None:
    try:
        await asyncio.to_thread(_alert_fn, key, day_start_iso, message, extra)
    except Exception as exc:
        logger.warning(
            "[bg-loop] alert insert failed loop=%s err=%s",
            name,
            type(exc).__name__,
        )
        return
    state = _loops.get(name)
    if state is not None and extra.get("reason") == "consecutive_failures":
        state.last_alert_day = day


def _schedule_alert(
    name: str,
    *,
    error_type: str,
    consecutive_failures: int,
    reason: str,
    ts: float,
) -> None:
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        logger.warning("[bg-loop] no running loop to alert loop=%s reason=%s", name, reason)
        return
    day, day_start_iso = _utc_day_bounds(ts)
    pid = os.getpid()
    key = f"bg-loop-{name}-{day}"
    err_cls = _sanitize_error_type(error_type)
    extra: dict[str, Any] = {
        "kind": "background_loop_alert",
        "loop": name,
        "reason": reason,
        "error_type": err_cls,
        "consecutive_failures": int(consecutive_failures),
        "pid": pid,
    }
    if reason == "task_exited":
        message = (
            f"Background loop {name} exited unexpectedly "
            f"({err_cls}, consecutive_failures={consecutive_failures}, pid={pid})"
        )
    else:
        message = (
            f"Background loop {name} failed {consecutive_failures} consecutive times "
            f"({err_cls}, pid={pid})"
        )
    task = loop.create_task(
        _send_alert_safe(name, day, key, day_start_iso, message, extra),
        name=f"bg-loop-alert:{name}",
    )
    _alert_tasks.add(task)
    task.add_done_callback(_alert_tasks.discard)


def _on_task_done(name: str, task: asyncio.Task[Any]) -> None:
    state = _loops.get(name)
    if state is None or state.task is not task:
        return
    if task.cancelled():
        return
    exc = task.exception()
    err_cls = type(exc).__name__ if exc is not None else "UnexpectedExit"
    ts = _now()
    state.task_exited = True
    state.last_error_at = ts
    state.last_error_type = err_cls
    logger.warning(
        "[bg-loop] task exited loop=%s err=%s pid=%s",
        name,
        err_cls,
        os.getpid(),
    )
    _schedule_alert(
        name,
        error_type=err_cls,
        consecutive_failures=state.consecutive_failures,
        reason="task_exited",
        ts=ts,
    )


def attach_task(name: str, task: asyncio.Task[Any]) -> asyncio.Task[Any]:
    """Store a strong reference to ``task`` and watch for unexpected exit."""
    state = _loops.get(name)
    if state is None:
        raise KeyError(f"background loop not registered: {name}")
    state.task = task
    task.add_done_callback(lambda done, loop_name=name: _on_task_done(loop_name, done))
    return task


def start_loop(
    name: str,
    coro: Coroutine[Any, Any, Any],
    *,
    interval_s: float,
    initial_delay_s: float = 0.0,
) -> asyncio.Task[Any]:
    """Register an enabled loop, create its Task, and retain a strong ref."""
    register(name, interval_s=interval_s, initial_delay_s=initial_delay_s, enabled=True)
    task = asyncio.get_running_loop().create_task(coro, name=f"bg-loop:{name}")
    return attach_task(name, task)


def record_ok(name: str, *, now: float | None = None) -> None:
    """Record a healthy loop iteration; resets consecutive failures to zero."""
    state = _loops.get(name)
    if state is None:
        return
    state.last_ok_at = _now() if now is None else float(now)
    state.consecutive_failures = 0


def record_error(name: str, error_type: str, *, now: float | None = None) -> None:
    """Record a failed loop iteration; alerts once per UTC day and retries failed sends."""
    state = _loops.get(name)
    if state is None:
        return
    ts = _now() if now is None else float(now)
    err_cls = _sanitize_error_type(error_type)
    state.last_error_at = ts
    state.last_error_type = err_cls
    state.consecutive_failures += 1
    if state.consecutive_failures < FAILURE_ALERT_THRESHOLD:
        return
    day, _day_start_iso = _utc_day_bounds(ts)
    if state.last_alert_day == day:
        return
    if (
        state.last_alert_attempt_day == day
        and state.last_alert_attempt_at is not None
        and (ts - state.last_alert_attempt_at) < ALERT_RETRY_INTERVAL_SECONDS
    ):
        return
    state.last_alert_attempt_day = day
    state.last_alert_attempt_at = ts
    _schedule_alert(
        name,
        error_type=err_cls,
        consecutive_failures=state.consecutive_failures,
        reason="consecutive_failures",
        ts=ts,
    )


def is_stale(state: LoopState, *, now: float | None = None) -> bool:
    """Return True when an enabled loop has missed its freshness deadline."""
    if not state.enabled:
        return False
    ts = _now() if now is None else float(now)
    started = ts if state.started_at is None else state.started_at
    baseline = max(started + state.initial_delay_s, state.last_ok_at or 0.0)
    threshold = max(3.0 * state.interval_s, MIN_STALE_SECONDS)
    return (ts - baseline) > threshold


def snapshot(*, now: float | None = None) -> dict[str, Any]:
    """Return the admin-only process-scoped background loop health block."""
    ts = _now() if now is None else float(now)
    return {
        "scope": "process",
        "pid": os.getpid(),
        "loops": [
            {
                "name": state.name,
                "enabled": state.enabled,
                "interval_s": state.interval_s,
                "initial_delay_s": state.initial_delay_s,
                "started_at": _iso(state.started_at),
                "last_ok_at": _iso(state.last_ok_at),
                "last_error_at": _iso(state.last_error_at),
                "last_error_type": state.last_error_type,
                "consecutive_failures": state.consecutive_failures,
                "task_exited": state.task_exited,
                "stale": is_stale(state, now=ts),
            }
            for state in _loops.values()
        ],
    }
