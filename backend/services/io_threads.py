"""Explicit default I/O thread pool and CPU-bound concurrency cap (1142 / D-1477).

``asyncio.to_thread`` otherwise uses Python's implicit default executor
(``min(32, cpu_count + 4)``), whose size shifts with the host CPU count and
cannot be inspected under ``uvloop`` (which has no ``_default_executor``
attribute). Installing an explicit ``ThreadPoolExecutor`` fixes the size at
40 workers — paired with FastAPI/AnyIO's default 40-thread pool, total peak
concurrency is ``80 < 16 * 8 = 128`` connections in the sharded PostgREST
transport from 1141 — and lets ``/health/async-db`` report live ``busy`` and
``queued`` counts under both ``asyncio`` and ``uvloop``.
"""

from __future__ import annotations

import asyncio
import os
import threading
import weakref
from concurrent.futures import ThreadPoolExecutor

# Combined with FastAPI/AnyIO's default 40-worker pool, peak sync DB demand is
# 40 + 40 = 80, strictly below the 16 x 8 = 128 capacity of database.py's
# sharded PostgREST transport (1141 / D-1476).
IO_THREAD_POOL_WORKERS = 40
FASTAPI_THREAD_POOL_WORKERS = 40
IO_THREAD_NAME_PREFIX = "aver-io"

_executor_lock = threading.Lock()
_executor: ThreadPoolExecutor | None = None


def host_cpu_count() -> int:
    """Host CPU count visible to this process (uses os.process_cpu_count on 3.13+)."""
    getter = getattr(os, "process_cpu_count", None)
    count = getter() if callable(getter) else os.cpu_count()
    return max(int(count or 1), 1)


def default_python_executor_workers() -> int:
    """Size Python's implicit default ThreadPoolExecutor would have chosen."""
    return min(32, host_cpu_count() + 4)


def install_io_executor(
    loop: asyncio.AbstractEventLoop | None = None,
    *,
    max_workers: int = IO_THREAD_POOL_WORKERS,
) -> ThreadPoolExecutor:
    """Install the explicit default I/O executor on ``loop`` (idempotent per call)."""
    global _executor
    target_loop = loop or asyncio.get_running_loop()
    new_exec = ThreadPoolExecutor(
        max_workers=max_workers,
        thread_name_prefix=IO_THREAD_NAME_PREFIX,
    )
    with _executor_lock:
        old_exec = _executor
        _executor = new_exec
    target_loop.set_default_executor(new_exec)
    if old_exec is not None and old_exec is not new_exec:
        old_exec.shutdown(wait=False)
    return new_exec


def shutdown_io_executor() -> None:
    """Non-blocking shutdown so Railway's 30 s stop deadline is never exceeded."""
    global _executor
    with _executor_lock:
        exec_to_close = _executor
        _executor = None
    if exec_to_close is not None:
        exec_to_close.shutdown(wait=False)


def cpu_heavy_concurrency_limit() -> int:
    """Separate concurrency cap for CPU-heavy work (ffmpeg, PDF, Word):
    ``min(4, host_cpu_count())``, at least 2 (1142 / D-1477)."""
    return max(2, min(4, host_cpu_count()))


_cpu_sems: weakref.WeakKeyDictionary[asyncio.AbstractEventLoop, asyncio.Semaphore] = (
    weakref.WeakKeyDictionary()
)


def _cpu_semaphore() -> asyncio.Semaphore:
    loop = asyncio.get_running_loop()
    sem = _cpu_sems.get(loop)
    if sem is None:
        sem = asyncio.Semaphore(cpu_heavy_concurrency_limit())
        _cpu_sems[loop] = sem
    return sem


async def run_cpu_heavy(fn, /, *args, **kwargs):
    """Wait for a CPU-heavy slot on the event loop BEFORE borrowing a worker
    thread, so queued ffmpeg/Word calls never occupy the 40-worker I/O pool
    and waiting time does not count against any inner call timeout."""
    sem = _cpu_semaphore()
    await sem.acquire()
    try:
        work = asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs))
    except BaseException:
        sem.release()
        raise

    # A cancelled caller cannot stop the thread: the slot goes back only when the work itself has ended.
    def _finished(done: asyncio.Future) -> None:
        sem.release()
        if not done.cancelled():
            done.exception()

    work.add_done_callback(_finished)
    return await asyncio.shield(work)


def get_io_executor() -> ThreadPoolExecutor | None:
    with _executor_lock:
        return _executor


def io_executor_snapshot() -> dict | None:
    """Live snapshot of the explicit I/O executor (or loop fallback), safe
    under both ``asyncio`` and ``uvloop``."""
    cpus = host_cpu_count()
    py_default = default_python_executor_workers()
    executor = get_io_executor()
    if executor is None:
        executor = getattr(asyncio.get_running_loop(), "_default_executor", None)
    if executor is None:
        return None
    try:
        threads = len(executor._threads)
        idle = executor._idle_semaphore._value
        return {
            "max_workers": executor._max_workers,
            "threads": threads,
            "busy": max(threads - idle, 0),
            "queued": executor._work_queue.qsize(),
            "cpu_count": cpus,
            "python_default_max_workers": py_default,
        }
    except Exception:
        return {
            "unavailable": True,
            "cpu_count": cpus,
            "python_default_max_workers": py_default,
        }
