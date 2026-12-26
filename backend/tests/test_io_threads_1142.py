"""1142 / D-1477 — Explicit 40-worker I/O executor, uvloop visibility, and restart safety."""

from __future__ import annotations

import asyncio
import threading

import pytest

import database
from routers import health
from services import io_threads


def test_pool_sum_is_strictly_below_sharded_transport_capacity():
    assert io_threads.IO_THREAD_POOL_WORKERS == 40
    total_threads = io_threads.IO_THREAD_POOL_WORKERS + io_threads.FASTAPI_THREAD_POOL_WORKERS
    total_conns = (
        database.SUPABASE_POSTGREST_SHARDS * database.SUPABASE_POSTGREST_SHARD_LIMITS.max_connections
    )
    assert total_threads == 80
    assert total_conns == 128
    assert total_threads < total_conns


@pytest.mark.parametrize("runner_name", ["asyncio", "uvloop"])
def test_executor_snapshot_reports_busy_and_queued_under_asyncio_and_uvloop(runner_name: str):
    if runner_name == "uvloop":
        uvloop = pytest.importorskip("uvloop")
        run = uvloop.run
    else:
        run = asyncio.run

    async def _exercise():
        # Default production size is 40.
        default_exec = io_threads.install_io_executor()
        try:
            snap0 = health._default_executor_snapshot()
            assert snap0 is not None
            assert snap0["max_workers"] == 40
            assert snap0["cpu_count"] == io_threads.host_cpu_count()
            assert snap0["python_default_max_workers"] == min(32, io_threads.host_cpu_count() + 4)
        finally:
            io_threads.shutdown_io_executor()
            default_exec.shutdown(wait=True)

        # Deterministic busy/queued proof with max_workers=2 and 4 tasks.
        entered = threading.Barrier(2, timeout=5.0)
        release = threading.Event()

        def _hold():
            try:
                entered.wait()
            except threading.BrokenBarrierError:
                pass
            release.wait(timeout=5.0)
            return "ok"

        small_exec = io_threads.install_io_executor(max_workers=2)
        try:
            tasks = [asyncio.create_task(asyncio.to_thread(_hold)) for _ in range(4)]
            # Let 2 workers fill and 2 tasks queue behind them.
            deadline = asyncio.get_running_loop().time() + 5.0
            snap = None
            while asyncio.get_running_loop().time() < deadline:
                snap = health._default_executor_snapshot()
                if snap and snap["busy"] == 2 and snap["queued"] == 2:
                    break
                await asyncio.sleep(0.01)
            assert snap is not None
            assert snap["max_workers"] == 2
            assert snap["busy"] == 2
            assert snap["queued"] == 2
            release.set()
            assert await asyncio.gather(*tasks) == ["ok"] * 4
        finally:
            release.set()
            io_threads.shutdown_io_executor()
            small_exec.shutdown(wait=True)

    run(_exercise())


def test_double_startup_shutdown_rebuilds_executor():
    executors = []
    for _ in range(2):
        async def _cycle():
            ex = io_threads.install_io_executor()
            val = await asyncio.to_thread(lambda: "alive")
            assert val == "alive"
            io_threads.shutdown_io_executor()
            assert io_threads.get_io_executor() is None
            return ex

        executors.append(asyncio.run(_cycle()))
    assert executors[0] is not executors[1]
    assert executors[0]._shutdown is True
    assert executors[1]._shutdown is True
