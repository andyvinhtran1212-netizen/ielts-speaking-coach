"""Shared advisory lock for exam import and diagnostic session creation.

Uses a small dedicated direct Postgres engine (``pool_size=2``,
``max_overflow=2``) on ``DATABASE_URL`` so callers can hold a
``pg_advisory_xact_lock`` inside a transaction following the same pattern as
``services.staff_security.target_lock``. The transaction ends when the
connection closes or the process exits, releasing the lock automatically.

Callers keep and acquire their existing in-memory lock BEFORE entering these
helpers, so each process holds at most one direct connection per lock key.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Optional
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from config import settings
from services.async_pg_engine import create_asyncpg_engine

logger = logging.getLogger(__name__)

POOL_SIZE = 2
MAX_OVERFLOW = 2
ADMIN_LOCK_TIMEOUT_SECONDS = 5.0
LEARNER_LOCK_TIMEOUT_SECONDS = 2.0

EXAM_IMPORT_LOCK_KEY = "exam-import:admin"
EXAM_IMPORT_BUSY_MESSAGE = "Đang có lượt nhập đề khác. Đợi một chút rồi nhập lại."

_engine: Optional[AsyncEngine] = None


def set_engine(engine: Optional[AsyncEngine]) -> None:
    global _engine
    _engine = engine


def get_engine() -> Optional[AsyncEngine]:
    """Return the configured engine, creating it on first use when available."""
    global _engine
    if _engine is not None:
        return _engine
    url = (settings.ASYNC_DATABASE_URL or "").strip()
    if not url:
        return None
    _engine = create_asyncpg_engine(
        url,
        pool_size=POOL_SIZE,
        max_overflow=MAX_OVERFLOW,
        pool_pre_ping=True,
        pool_timeout=ADMIN_LOCK_TIMEOUT_SECONDS,
    )
    return _engine


def _remaining(deadline: float) -> float:
    left = deadline - time.monotonic()
    if left <= 0:
        raise TimeoutError("shared lock timeout exceeded")
    return left


def _schedule_close_if_finished(task: asyncio.Task[Any]) -> None:
    if task.cancelled():
        return
    try:
        conn = task.result()
    except BaseException:
        return
    with contextlib.suppress(RuntimeError):
        asyncio.get_running_loop().create_task(conn.close())


async def _connect_within(engine: Any, timeout: float) -> Any:
    """Acquire a connection within ``timeout`` seconds without leaking late results."""

    async def _connect() -> Any:
        # ``AsyncEngine.connect()`` is awaitable but not a coroutine, so
        # ``create_task`` refuses it directly.
        return await engine.connect()

    connect_task = asyncio.create_task(_connect())
    try:
        return await asyncio.wait_for(asyncio.shield(connect_task), timeout=timeout)
    except (asyncio.TimeoutError, TimeoutError, asyncio.CancelledError):
        connect_task.cancel()
        connect_task.add_done_callback(_schedule_close_if_finished)
        raise


async def _begin_and_lock(conn: Any, key: str, deadline: float) -> None:
    await conn.begin()
    lock_ms = max(1, int(_remaining(deadline) * 1000))
    await conn.execute(text(f"SET LOCAL lock_timeout = '{lock_ms}ms'"))
    await conn.execute(text("SELECT pg_advisory_xact_lock(hashtextextended(:key, 0))"), {"key": key})


def _busy(message: str) -> HTTPException:
    # main.py replaces a plain-text 5xx detail; only ``error_code`` dicts reach the admin.
    return HTTPException(503, detail={"error_code": "shared_lock_busy", "message": message})


@asynccontextmanager
async def acquire_shared_lock(
    key: str,
    *,
    timeout_seconds: float,
    required: bool,
    busy_message: str = EXAM_IMPORT_BUSY_MESSAGE,
) -> AsyncIterator[bool]:
    """Acquire a transaction-scoped Postgres advisory lock for ``key``.

    Yields ``True`` when the advisory lock is held (or when ``required=True``
    and ``DATABASE_URL`` is unset, allowing local/no-DB calls to proceed with a
    log line). When ``required=False``, missing ``DATABASE_URL`` or any
    connection/lock/timeout error logs a warning and yields ``False`` without
    blocking the caller. When ``required=True``, connection/lock/timeout errors
    raise HTTP 503 with ``busy_message``.
    """
    try:
        engine = get_engine()
    except Exception as exc:  # noqa: BLE001
        logger.warning("[cross_process_lock] engine init failed key=%s: %r", key, exc)
        if required:
            raise _busy(busy_message) from None
        yield False
        return

    if engine is None:
        logger.warning("[cross_process_lock] DATABASE_URL unset key=%s", key)
        yield required
        return

    deadline = time.monotonic() + timeout_seconds
    try:
        conn = await _connect_within(engine, _remaining(deadline))
    except Exception as exc:  # noqa: BLE001
        logger.warning("[cross_process_lock] connect failed key=%s: %r", key, exc)
        if required:
            raise _busy(busy_message) from None
        yield False
        return

    acquired = False
    try:
        try:
            await asyncio.wait_for(_begin_and_lock(conn, key, deadline), timeout=_remaining(deadline))
            acquired = True
        except Exception as exc:  # noqa: BLE001
            logger.warning("[cross_process_lock] lock failed key=%s: %r", key, exc)
            if required:
                raise _busy(busy_message) from None
        yield acquired
    finally:
        try:
            await conn.close()
        except Exception as exc:  # noqa: BLE001
            logger.warning("[cross_process_lock] release failed key=%s: %r", key, exc)


def exam_import_lock():
    """Shared lock for admin exam import commits (<= 5s total timeout)."""
    return acquire_shared_lock(
        EXAM_IMPORT_LOCK_KEY,
        timeout_seconds=ADMIN_LOCK_TIMEOUT_SECONDS,
        required=True,
        busy_message=EXAM_IMPORT_BUSY_MESSAGE,
    )


def _normalize_learner_key(user_id: str) -> str:
    try:
        return str(UUID(user_id))
    except ValueError:
        return user_id


def learner_diagnostic_open_lock(user_id: str):
    """Shared per-learner lock for self-serve diagnostic session creation (<= 2s)."""
    key = f"grammar-diagnostic:open:{_normalize_learner_key(user_id)}"
    return acquire_shared_lock(
        key,
        timeout_seconds=LEARNER_LOCK_TIMEOUT_SECONDS,
        required=False,
    )
