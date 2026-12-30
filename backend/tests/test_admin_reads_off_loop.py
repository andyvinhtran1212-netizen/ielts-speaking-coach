"""The three admin reads below must not run their DB work on the event loop."""
import asyncio
import threading
import uuid

import pytest

from routers.admin import access_codes
from routers.listening import student_fulltest
from services import admin_dashboard


class _Reached(Exception):
    pass


@pytest.mark.parametrize("name", ["overview", "trends", "player_preview"])
def test_admin_read_runs_off_the_event_loop(monkeypatch, name):
    threads = []

    def read(*_args, **_kwargs):
        threads.append(threading.current_thread())
        raise _Reached

    async def allow(_authorization):
        return {"id": "admin"}

    class FakeDB:
        table = staticmethod(read)

    monkeypatch.setattr(access_codes, "require_admin", allow)
    monkeypatch.setattr(student_fulltest, "require_admin", allow)
    monkeypatch.setattr(admin_dashboard, "compute_dashboard_overview", read)
    monkeypatch.setattr(admin_dashboard, "compute_dashboard_trends", read)
    monkeypatch.setattr(student_fulltest, "supabase_admin", FakeDB)
    calls = {
        "overview": lambda: access_codes.dashboard_overview(visitors_window=30, authorization="x"),
        "trends": lambda: access_codes.dashboard_trends(days=30, authorization="x"),
        "player_preview": lambda: student_fulltest.admin_listening_player_preview(uuid.uuid4(), authorization="x"),
    }
    with pytest.raises(_Reached):
        asyncio.run(calls[name]())
    assert threads and threads[0] is not threading.main_thread()
