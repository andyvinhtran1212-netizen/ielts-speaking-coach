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


def test_cpu_heavy_cap_bounds_20_concurrent_audio_jobs_without_blocking_light_read(monkeypatch):
    import time

    cap = io_threads.cpu_heavy_concurrency_limit()
    assert 2 <= cap <= 4
    assert cap == max(2, min(4, io_threads.host_cpu_count()))

    async def _run():
        ex = io_threads.install_io_executor(max_workers=10)
        lock = threading.Lock()
        state = {"active": 0, "peak": 0, "done": 0}
        first_wave_full = threading.Event()

        def _fake_ffmpeg(idx: int) -> int:
            with lock:
                state["active"] += 1
                state["peak"] = max(state["peak"], state["active"])
                if state["active"] == cap:
                    first_wave_full.set()
            time.sleep(0.05)
            with lock:
                state["active"] -= 1
                state["done"] += 1
            return idx

        try:
            heavy = [asyncio.create_task(io_threads.run_cpu_heavy(_fake_ffmpeg, i)) for i in range(20)]
            assert await asyncio.to_thread(first_wave_full.wait, 5.0)
            # While 20 heavy jobs contend for <=cap slots, only <=cap I/O workers
            # are occupied, so a light read completes immediately.
            t0 = time.monotonic()
            light = await asyncio.to_thread(lambda: "fast-read")
            light_elapsed = time.monotonic() - t0
            assert light == "fast-read"
            assert light_elapsed < 0.25

            results = await asyncio.gather(*heavy)
            assert results == list(range(20))
            assert state["done"] == 20
            assert state["active"] == 0
            assert 1 <= state["peak"] <= cap
        finally:
            io_threads.shutdown_io_executor()
            ex.shutdown(wait=True)

    asyncio.run(_run())


def test_grading_waits_for_cpu_slot_before_starting_pron_timeout(monkeypatch):
    import time
    from routers import grading

    async def _run():
        sem = asyncio.Semaphore(1)
        monkeypatch.setattr(io_threads, "_cpu_semaphore", lambda: sem)
        monkeypatch.setattr(grading, "_PRON_TIMEOUT_SECONDS", 0.2)
        calls: list[bool] = []

        def _fake_convert(audio: bytes) -> bytes:
            return b"WAV:" + audio

        async def _fake_assess(**kwargs):
            # Inside assess_pronunciation the inline conversion flag MUST be set
            # so wait_for does not double-convert or wait on the CPU semaphore.
            calls.append(grading.azure_pronunciation._skip_inline_wav.get())
            assert kwargs["content_type"] == "audio/wav"
            assert kwargs["audio_bytes"] == b"WAV:raw"
            return {"pronunciation_score": 88}

        monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_KEY", "k-test")
        monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_REGION", "southeastasia")
        monkeypatch.setattr(grading.azure_pronunciation, "_convert_to_wav", _fake_convert)
        monkeypatch.setattr(grading.azure_pronunciation, "assess_pronunciation", _fake_assess)

        await sem.acquire()

        async def _release_later():
            await asyncio.sleep(0.32)  # longer than _PRON_TIMEOUT_SECONDS=0.2
            sem.release()

        releaser = asyncio.create_task(_release_later())
        t0 = time.monotonic()
        result = await grading._azure_assess_bounded(
            b"raw", "audio/webm", 10.0,
            user_id="u-1", session_id="s-1", resource_type="session", resource_id="r-1",
        )
        elapsed = time.monotonic() - t0
        await releaser

        assert elapsed >= 0.30
        assert result == {"pronunciation_score": 88}
        assert calls == [True]
        assert grading.azure_pronunciation._skip_inline_wav.get() is False

    asyncio.run(_run())


def test_uploaded_wav_is_still_converted_before_azure(monkeypatch):
    from routers import grading

    sent: list[tuple[str, bytes]] = []

    async def _fake_assess(**kwargs):
        sent.append((kwargs["content_type"], kwargs["audio_bytes"]))
        return {"pronunciation_score": 88}

    monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_KEY", "k-test")
    monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_REGION", "southeastasia")
    monkeypatch.setattr(grading.azure_pronunciation, "_convert_to_wav", lambda audio: b"16k-mono:" + audio)
    monkeypatch.setattr(grading.azure_pronunciation, "assess_pronunciation", _fake_assess)

    result = asyncio.run(grading._azure_assess_bounded(
        b"44k-stereo", "audio/wav", 10.0,
        user_id="u-1", session_id="s-1", resource_type="session", resource_id="r-1",
    ))
    assert result == {"pronunciation_score": 88}
    assert sent == [("audio/wav", b"16k-mono:44k-stereo")]


def test_cancelled_caller_keeps_its_cpu_slot_until_the_thread_ends():
    gate = threading.Event()
    lock = threading.Lock()
    running = {"now": 0, "peak": 0, "done": 0}

    def work():
        with lock:
            running["now"] += 1
            running["peak"] = max(running["peak"], running["now"])
        gate.wait(5)
        with lock:
            running["now"] -= 1
            running["done"] += 1

    async def scenario():
        limit = io_threads.cpu_heavy_concurrency_limit()
        first = [asyncio.create_task(io_threads.run_cpu_heavy(work)) for _ in range(limit)]
        while running["now"] < limit:
            await asyncio.sleep(0.01)
        for task in first:
            task.cancel()
        await asyncio.gather(*first, return_exceptions=True)
        second = [asyncio.create_task(io_threads.run_cpu_heavy(work)) for _ in range(limit)]
        await asyncio.sleep(0.2)
        assert running["peak"] == limit
        gate.set()
        await asyncio.wait_for(asyncio.gather(*second), 5)
        # The first threads have no caller left to await them: one can end last.
        for _ in range(500):
            if running["done"] == 2 * limit:
                break
            await asyncio.sleep(0.01)
        assert running["peak"] == limit
        assert running["done"] == 2 * limit

    asyncio.run(scenario())


def _stub_ready_azure(monkeypatch, *, key="k-test", region="southeastasia"):
    from routers import grading
    from services import provider_fixtures, rate_limit

    monkeypatch.setattr(rate_limit, "enforce_ai_kill_switch", lambda _scope: None)
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: False)
    monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_KEY", key)
    monkeypatch.setattr(grading.azure_pronunciation.settings, "AZURE_SPEECH_REGION", region)
    return grading


def test_azure_assess_bounded_skips_wav_when_kill_switch_on(monkeypatch):
    from fastapi import HTTPException
    from services import rate_limit

    grading = _stub_ready_azure(monkeypatch)
    conv_calls: list[bytes] = []
    assess_calls: list[dict] = []

    def _kill(_scope):
        raise HTTPException(503, "pronunciation paused")

    monkeypatch.setattr(rate_limit, "enforce_ai_kill_switch", _kill)
    monkeypatch.setattr(grading.azure_pronunciation, "_convert_to_wav", lambda b: conv_calls.append(b) or b"WAV")

    async def _fake_assess(**kwargs):
        assess_calls.append(kwargs)
        return {"pronunciation_score": 99}

    monkeypatch.setattr(grading.azure_pronunciation, "assess_pronunciation", _fake_assess)

    result = asyncio.run(grading._azure_assess_bounded(
        b"raw", "audio/webm", 10.0,
        user_id="u-1", session_id="s-1", resource_type="session", resource_id="r-1",
    ))
    assert result is None
    assert conv_calls == []
    assert assess_calls == []


def test_azure_assess_bounded_skips_wav_in_fixture_mode(monkeypatch):
    from services import provider_fixtures

    grading = _stub_ready_azure(monkeypatch, key="", region="")
    fixture_payload = {"pronunciation_score": 77, "source": "fixture"}
    conv_calls: list[bytes] = []
    assess_calls: list[dict] = []

    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: True)
    monkeypatch.setattr(provider_fixtures, "fixture_pronunciation", lambda: fixture_payload)
    monkeypatch.setattr(grading.azure_pronunciation, "_convert_to_wav", lambda b: conv_calls.append(b) or b"WAV")

    async def _fake_assess(**kwargs):
        assess_calls.append(kwargs)
        return {"pronunciation_score": 99}

    monkeypatch.setattr(grading.azure_pronunciation, "assess_pronunciation", _fake_assess)

    result = asyncio.run(grading._azure_assess_bounded(
        b"raw", "audio/webm", 10.0,
        user_id="u-1", session_id="s-1", resource_type="session", resource_id="r-1",
    ))
    assert result == fixture_payload
    assert conv_calls == []
    assert assess_calls == []


@pytest.mark.parametrize(("key", "region"), [("", "southeastasia"), ("k-test", ""), ("", "")])
def test_azure_assess_bounded_skips_wav_when_azure_credentials_missing(monkeypatch, key, region):
    grading = _stub_ready_azure(monkeypatch, key=key, region=region)
    conv_calls: list[bytes] = []
    assess_calls: list[dict] = []

    monkeypatch.setattr(grading.azure_pronunciation, "_convert_to_wav", lambda b: conv_calls.append(b) or b"WAV")

    async def _fake_assess(**kwargs):
        assess_calls.append(kwargs)
        return {"pronunciation_score": 99}

    monkeypatch.setattr(grading.azure_pronunciation, "assess_pronunciation", _fake_assess)

    result = asyncio.run(grading._azure_assess_bounded(
        b"raw", "audio/webm", 10.0,
        user_id="u-1", session_id="s-1", resource_type="session", resource_id="r-1",
    ))
    assert result is None
    assert conv_calls == []
    assert assess_calls == []


def test_azure_assess_bounded_converts_wav_once_on_normal_path(monkeypatch):
    grading = _stub_ready_azure(monkeypatch)
    conv_calls: list[bytes] = []
    assess_calls: list[dict] = []

    def _fake_convert(audio: bytes) -> bytes:
        conv_calls.append(audio)
        return b"WAV:" + audio

    async def _fake_assess(**kwargs):
        assess_calls.append(kwargs)
        return {"pronunciation_score": 88}

    monkeypatch.setattr(grading.azure_pronunciation, "_convert_to_wav", _fake_convert)
    monkeypatch.setattr(grading.azure_pronunciation, "assess_pronunciation", _fake_assess)

    result = asyncio.run(grading._azure_assess_bounded(
        b"raw", "audio/webm", 10.0,
        user_id="u-1", session_id="s-1", resource_type="session", resource_id="r-1",
    ))
    assert result == {"pronunciation_score": 88}
    assert conv_calls == [b"raw"]
    assert len(assess_calls) == 1
    assert assess_calls[0]["content_type"] == "audio/wav"
    assert assess_calls[0]["audio_bytes"] == b"WAV:raw"


def test_assess_pronunciation_reuses_preflight_checks(monkeypatch):
    from fastapi import HTTPException
    from services import provider_fixtures, rate_limit

    grading = _stub_ready_azure(monkeypatch, key="", region="")
    with pytest.raises(ValueError, match="AZURE_SPEECH_KEY"):
        asyncio.run(grading.azure_pronunciation.assess_pronunciation(b"raw"))

    fixture_payload = {"pronunciation_score": 71}
    monkeypatch.setattr(provider_fixtures, "fixture_mode_enabled", lambda: True)
    monkeypatch.setattr(provider_fixtures, "fixture_pronunciation", lambda: fixture_payload)
    assert asyncio.run(grading.azure_pronunciation.assess_pronunciation(b"raw")) == fixture_payload

    def _kill(_scope):
        raise HTTPException(503, "paused")

    monkeypatch.setattr(rate_limit, "enforce_ai_kill_switch", _kill)
    with pytest.raises(HTTPException) as exc_info:
        asyncio.run(grading.azure_pronunciation.assess_pronunciation(b"raw"))
    assert exc_info.value.status_code == 503
