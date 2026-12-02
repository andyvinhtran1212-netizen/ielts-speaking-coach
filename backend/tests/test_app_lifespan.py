"""H85 — the app lifespan replaces the deprecated startup/shutdown event pair.

The startup and shutdown bodies are unchanged; this pins that
``TestClient(main.app)`` used as a context manager still runs every step, in
the original order, and that a failing startup aborts before serving or
running the shutdown steps (the previous ``on_event`` behaviour).
"""
from __future__ import annotations

import warnings

import pytest
from fastapi.testclient import TestClient

import main


@pytest.fixture
def steps(monkeypatch):
    log: list[str] = []

    import database
    from routers import auth as auth_router
    from services import ai_model_overrides, loop_monitor, provider_fixtures, server_timing

    monkeypatch.setattr(provider_fixtures, "assert_fixture_mode_safe", lambda: log.append("fixture_safe"))
    monkeypatch.setattr(database, "init_supabase_http_client", lambda: log.append("init_http"))
    monkeypatch.setattr(loop_monitor, "start", lambda: log.append("loop_monitor"))

    async def _refresher():
        log.append("overrides_refresher")

    monkeypatch.setattr(ai_model_overrides, "run_refresher", _refresher)
    monkeypatch.setattr(server_timing, "install_supabase_async_timing", lambda: log.append("async_timing"))

    async def _init_async():
        log.append("init_async")

    async def _close_async():
        log.append("close_async")

    async def _close_auth():
        log.append("close_auth")

    monkeypatch.setattr(database, "init_supabase_async", _init_async)
    monkeypatch.setattr(database, "close_supabase_async", _close_async)
    monkeypatch.setattr(database, "close_supabase_http_client", lambda: log.append("close_http"))
    monkeypatch.setattr(auth_router, "close_auth_http_client", _close_auth)

    for flag in (
        "WRITING_REAPER_ENABLED",
        "RETAKE_REAPER_ENABLED",
        "COURSE_TIMER_REAPER_ENABLED",
        "ROW_GROWTH_ALERT_ENABLED",
    ):
        monkeypatch.setattr(main.settings, flag, False)
    monkeypatch.setattr(main.settings, "USE_ASYNC_DB", False)
    return log


def test_no_deprecated_event_handlers_remain():
    assert main.app.router.on_startup == []
    assert main.app.router.on_shutdown == []


def test_startup_then_serve_then_shutdown_in_original_order(steps):
    with warnings.catch_warnings():
        warnings.simplefilter("error", DeprecationWarning)
        with TestClient(main.app) as client:
            # The refresher is a task created during startup; let it run.
            assert steps[:3] == ["fixture_safe", "init_http", "loop_monitor"]
            assert "close_auth" not in steps and "close_http" not in steps
            assert client.get("/health").status_code in (200, 404)
    assert steps[:3] == ["fixture_safe", "init_http", "loop_monitor"]
    assert steps[-3:] == ["close_auth", "close_http", "close_async"]
    assert steps.index("overrides_refresher") > steps.index("loop_monitor")
    assert steps.index("overrides_refresher") < steps.index("close_auth")
    assert "init_async" not in steps and "async_timing" not in steps


def test_async_db_flag_builds_client_between_monitor_and_refresher(steps, monkeypatch):
    monkeypatch.setattr(main.settings, "USE_ASYNC_DB", True)
    with TestClient(main.app):
        pass
    assert steps[:5] == ["fixture_safe", "init_http", "loop_monitor", "async_timing", "init_async"]
    assert steps[-3:] == ["close_auth", "close_http", "close_async"]


def test_failing_startup_aborts_without_running_shutdown(steps, monkeypatch):
    from services import provider_fixtures

    def _boom():
        raise RuntimeError("fixture mode on production")

    monkeypatch.setattr(provider_fixtures, "assert_fixture_mode_safe", _boom)
    with pytest.raises(RuntimeError, match="fixture mode on production"):
        with TestClient(main.app):
            pytest.fail("the server must not serve when startup fails")
    assert steps == []
