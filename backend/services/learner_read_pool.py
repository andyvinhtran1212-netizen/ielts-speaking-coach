"""Dedicated bounded thread pool for independent learner-facing DB reads (1068 / 981 / 1202).

Design invariants (1068.md A.5, B.4, B.5, D2.2; 981.md Điều 3, 4; 1202.md Điều 2, 3):
- Dedicated bounded pool (``POOL_MAX_WORKERS = 16``), NEVER the default asyncio
  threadpool (outer page handlers already occupy it; waiting inside the same
  pool can deadlock under load).
- Jobs submitted to this pool MUST be leaf reads and MUST NOT submit nested
  jobs back into this pool.
- Every submitted worker runs inside its own ``contextvars.copy_context().run``
  snapshot (sharing one ``Context`` across two concurrent jobs raises
  ``RuntimeError`` and loses request-scoped ``server_timing`` / log IDs).
- Caller executes jobs directly on its own thread alongside submitted futures;
  unstarted futures are cancelled and executed inline when draining so
  saturation never deadlocks or runs slower than sequential execution.
- Worker threads resolve their own DB client via ``database.thread_supabase_admin()``
  while preserving module-level test doubles when tests monkeypatch
  ``<module>.supabase_admin``.
"""

from __future__ import annotations

import contextvars
import threading
from concurrent.futures import FIRST_COMPLETED, Executor, Future, ThreadPoolExecutor, wait
from typing import Any, Callable, Sequence, TypeVar

T = TypeVar("T")

POOL_MAX_WORKERS = 16

_pool_lock = threading.Lock()
_pool: ThreadPoolExecutor | None = None
_pool_size: int | None = None


def get_pool() -> ThreadPoolExecutor:
    """Return the shared bounded pool, recreating it if ``POOL_MAX_WORKERS`` changed."""
    global _pool, _pool_size
    size = max(1, int(POOL_MAX_WORKERS))
    with _pool_lock:
        if _pool is None or _pool_size != size:
            _pool = ThreadPoolExecutor(
                max_workers=size,
                thread_name_prefix="learner-read",
            )
            _pool_size = size
        return _pool


def _orig_refs() -> tuple[Any, Any]:
    import database

    return database.supabase_admin, database.thread_supabase_admin


_ORIG_ADMIN, _ORIG_THREAD_ADMIN = _orig_refs()


def worker_db(module_admin: Any, *, is_caller: bool = False) -> Any:
    """Return a thread-local client in production, keeping test doubles intact."""
    import database

    if is_caller:
        return module_admin
    if database.thread_supabase_admin is not _ORIG_THREAD_ADMIN:
        return database.thread_supabase_admin()
    if module_admin is not _ORIG_ADMIN:
        return module_admin
    return database.thread_supabase_admin()


def _run_in_ctx(ctx: contextvars.Context, fn: Callable[[], T]) -> T:
    return ctx.run(fn)


def run_parallel_outcomes(
    jobs: Sequence[Callable[[], T]],
    *,
    max_in_flight: int | None = None,
    executor: Executor | None = None,
) -> list[tuple[bool, Any]]:
    """Run leaf ``jobs`` concurrently and return ``(ok, value_or_exc)`` in input order.

    Waits for every job to complete (never drops errors on earlier slots or
    mutates a shared list from worker threads). When ``max_in_flight`` is set,
    at most ``max_in_flight`` jobs execute concurrently for this call (including
    the caller thread running 1 job inline).
    """
    count = len(jobs)
    if count == 0:
        return []
    if count == 1:
        try:
            return [(True, jobs[0]())]
        except BaseException as exc:
            return [(False, exc)]

    limit = count if max_in_flight is None else max(1, int(max_in_flight))
    if limit == 1:
        out: list[tuple[bool, Any]] = []
        for job in jobs:
            try:
                out.append((True, job()))
            except BaseException as exc:
                out.append((False, exc))
        return out

    pool = executor if executor is not None else get_pool()
    outcomes: list[tuple[bool, Any] | None] = [None] * count
    max_futures = max(0, limit - 1)
    in_flight: dict[Future[T], int] = {}
    # Reserve slot 0 for the caller thread so jobs[0] starts immediately without
    # competing with the pool queue.
    caller_queue: list[int] = [0]
    next_idx = 1

    def _submit_up_to_cap() -> None:
        nonlocal next_idx
        while next_idx < count and len(in_flight) < max_futures:
            idx = next_idx
            next_idx += 1
            ctx = contextvars.copy_context()
            try:
                fut = pool.submit(_run_in_ctx, ctx, jobs[idx])
                in_flight[fut] = idx
            except RuntimeError:
                caller_queue.append(idx)

    def _reap_done() -> None:
        done = [fut for fut in in_flight if fut.done()]
        for fut in done:
            idx = in_flight.pop(fut)
            try:
                outcomes[idx] = (True, fut.result())
            except BaseException as exc:
                outcomes[idx] = (False, exc)

    while caller_queue or next_idx < count or in_flight:
        _submit_up_to_cap()
        if caller_queue:
            idx = caller_queue.pop(0)
            try:
                outcomes[idx] = (True, jobs[idx]())
            except BaseException as exc:
                outcomes[idx] = (False, exc)
            _reap_done()
            continue
        if next_idx < count:
            # All background slots busy and caller is free: pull one job inline
            # instead of waiting idle (still <= limit concurrent jobs!).
            idx = next_idx
            next_idx += 1
            try:
                outcomes[idx] = (True, jobs[idx]())
            except BaseException as exc:
                outcomes[idx] = (False, exc)
            _reap_done()
            continue
        # No unscheduled jobs remain: cancel any unstarted futures to run inline,
        # then wait for already-running futures.
        cancelled_any = False
        for fut in list(in_flight):
            if fut.cancel():
                caller_queue.append(in_flight.pop(fut))
                cancelled_any = True
        if cancelled_any:
            continue
        if in_flight:
            wait(list(in_flight), return_when=FIRST_COMPLETED)
            _reap_done()

    return [item if item is not None else (False, RuntimeError("missing job outcome")) for item in outcomes]


def run_parallel(
    jobs: Sequence[Callable[[], T]],
    *,
    max_in_flight: int | None = None,
    executor: Executor | None = None,
) -> list[T]:
    """Run ``jobs`` concurrently using the dedicated bounded pool.

    Returns results in the exact input order ``[r0, r1, ...]``.
    Caller runs ``jobs[0]`` directly; each remaining job gets its own
    ``contextvars.copy_context()`` snapshot. Unstarted futures are cancelled
    and executed inline by the caller once ``jobs[0]`` finishes.
    """
    count = len(jobs)
    if count == 0:
        return []
    if count == 1:
        return [jobs[0]()]

    if max_in_flight is not None:
        outcomes = run_parallel_outcomes(jobs, max_in_flight=max_in_flight, executor=executor)
        out: list[T] = []
        for ok, val in outcomes:
            if not ok:
                raise val
            out.append(val)
        return out

    pool = executor if executor is not None else get_pool()
    futures: list[Future[T] | None] = [None] * count
    results: list[Any] = [None] * count
    errors: list[BaseException | None] = [None] * count

    for idx in range(1, count):
        ctx = contextvars.copy_context()
        try:
            futures[idx] = pool.submit(_run_in_ctx, ctx, jobs[idx])
        except RuntimeError:
            futures[idx] = None

    try:
        results[0] = jobs[0]()
    except BaseException:
        for idx in range(1, count):
            fut = futures[idx]
            if fut is not None:
                fut.cancel()
        raise

    for idx in range(1, count):
        fut = futures[idx]
        if fut is not None:
            if fut.cancel():
                fut = None
            else:
                try:
                    results[idx] = fut.result()
                except BaseException as exc:
                    errors[idx] = exc
                continue
        if fut is None:
            try:
                results[idx] = jobs[idx]()
            except BaseException as exc:
                errors[idx] = exc

    for idx in range(1, count):
        err = errors[idx]
        if err is not None:
            raise err
    return results
