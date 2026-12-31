"""RED-before-GREEN event-loop non-blocking tests for mục 808 bổ sung (D-1077):
- GET /topics must run its DB query off the event loop so concurrent GET /health
  stays responsive even when topics DB read is slow.
- POST /tts must keep all 4 guarded reads (activation_gate, speaking entitlement /
  access_code_permissions, runtime_flags) off the event loop so /health stays
  responsive.
"""

from __future__ import annotations

import asyncio
import gc
import sys
import time
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).parent.parent))

import httpx
import pytest

import main as app_main
from routers import tts as tts_router


@pytest.fixture(autouse=True)
def _no_gc_pause():
    """A full (gen 2) collection can pause the loop ~0.4 s late in a long run. It is
    not sync I/O, so keep the collector out of the /health timing."""
    was_enabled = gc.isenabled()
    gc.collect()
    gc.disable()
    try:
        yield
    finally:
        if was_enabled:
            gc.enable()


class _SlowTopicsQuery:
    def __init__(self, delay_s: float):
        self._delay_s = delay_s

    def select(self, *_a, **_kw):
        return self

    def eq(self, *_a, **_kw):
        return self

    def order(self, *_a, **_kw):
        return self

    def execute(self):
        time.sleep(self._delay_s)
        return SimpleNamespace(data=[{"id": "t-1", "title": "Home", "category": "general", "part": 1}])


class _SlowTopicsClient:
    def __init__(self, delay_s: float):
        self._delay_s = delay_s

    def table(self, name: str):
        assert name == "topics"
        return _SlowTopicsQuery(self._delay_s)


def _measure_concurrent_health(coro_factory) -> tuple[object, float]:
    async def _run():
        transport = httpx.ASGITransport(app=app_main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            # Warm up /health so first-request middleware initialization doesn't skew timing.
            warm = await client.get("/health")
            assert warm.status_code == 200
            t_start = time.monotonic()
            slow_task = asyncio.create_task(coro_factory(client))
            await asyncio.sleep(0.01)
            health_res = await client.get("/health")
            health_elapsed_ms = (time.monotonic() - t_start) * 1000.0
            slow_res = await slow_task
            assert health_res.status_code == 200
            return slow_res, health_elapsed_ms

    return asyncio.run(_run())


def test_get_topics_does_not_block_health_on_slow_db(monkeypatch):
    async def _fake_user(_auth=None):
        return {"id": "u-808", "email": "u@example.com"}

    monkeypatch.setattr(app_main, "get_supabase_user", _fake_user)
    monkeypatch.setattr(app_main, "supabase_admin", _SlowTopicsClient(0.35))

    res, health_ms = _measure_concurrent_health(
        lambda client: client.get("/topics", headers={"Authorization": "Bearer fake"})
    )
    assert res.status_code == 200
    assert res.json() == [{"id": "t-1", "title": "Home", "category": "general", "part": 1}]
    print(f"\n[measure] GET /topics -> concurrent /health: {health_ms:.1f} ms")
    assert health_ms < 150.0, f"/health blocked by /topics: {health_ms:.1f} ms"


def test_post_tts_does_not_block_health_on_slow_checks(monkeypatch):
    async def _fake_user(_auth=None):
        return {"id": "u-808", "email": "u@example.com"}

    def _slow_active(_uid):
        time.sleep(0.15)

    def _slow_entitlement(_uid, _session):
        time.sleep(0.15)

    def _slow_flag(*_a, **_kw):
        time.sleep(0.15)
        return False  # Return 503 tts_disabled without calling OpenAI.

    monkeypatch.setattr(tts_router, "get_supabase_user", _fake_user)
    monkeypatch.setattr(tts_router.activation_gate, "ensure_account_active", _slow_active)
    monkeypatch.setattr(tts_router, "require_speaking_entitlement", _slow_entitlement)
    monkeypatch.setattr(tts_router, "_resolve_db_question_text", lambda *_a: "Describe your hometown.")
    monkeypatch.setattr(tts_router.runtime_flags, "is_enabled", _slow_flag)
    monkeypatch.setattr(tts_router.settings, "TTS_IP_MAX_PER_MINUTE", 100)

    qid = str(uuid4())
    res, health_ms = _measure_concurrent_health(
        lambda client: client.post(
            "/tts",
            json={"question_id": qid},
            headers={"Authorization": "Bearer fake"},
        )
    )
    assert res.status_code == 503
    print(f"\n[measure] POST /tts -> concurrent /health: {health_ms:.1f} ms")
    assert health_ms < 150.0, f"/health blocked by /tts: {health_ms:.1f} ms"
