"""Mục 646 phần 1 (D-777): dashboard_overview & dashboard_trends run off the event loop."""

from __future__ import annotations

import asyncio
import json
import threading

from routers.admin import access_codes


def test_dashboard_overview_and_trends_run_off_event_loop_thread(monkeypatch):
    loop_thread_id: list[int] = []
    seen_overview: list[tuple[int, int]] = []
    seen_trends: list[tuple[int, int]] = []

    async def _allow_admin(_authorization):
        return {"id": "admin-1", "role": "admin"}

    def _overview(*, visitors_window_days: int):
        seen_overview.append((threading.get_ident(), visitors_window_days))
        return {
            "active_students": 1,
            "total_students": 2,
            "active_access_codes": 3,
            "distinct_visitors": 4,
            "visitors_window_days": visitors_window_days,
            "practices_today": 5,
            "ai_cost_30d_usd": 0.5,
            "pending_errors": 0,
        }

    def _trends(*, days: int):
        seen_trends.append((threading.get_ident(), days))
        return {
            "days": days,
            "series": {"visitors": [], "practices": [], "tokens": []},
            "computed_at": "2026-12-23T05:00:00Z",
        }

    monkeypatch.setattr(access_codes, "require_admin", _allow_admin)
    monkeypatch.setattr(access_codes.admin_dashboard, "compute_dashboard_overview", _overview)
    monkeypatch.setattr(access_codes.admin_dashboard, "compute_dashboard_trends", _trends)

    async def _exercise():
        loop_thread_id.append(threading.get_ident())
        ov = await access_codes.dashboard_overview(authorization="Bearer x", visitors_window=7)
        tr = await access_codes.dashboard_trends(authorization="Bearer x", days=90)
        return ov, tr

    ov, tr = asyncio.run(_exercise())

    assert len(loop_thread_id) == 1
    assert len(seen_overview) == 1
    assert seen_overview[0][1] == 7
    assert seen_overview[0][0] != loop_thread_id[0]
    assert ov["visitors_window_days"] == 7

    assert len(seen_trends) == 1
    assert seen_trends[0][1] == 90
    assert seen_trends[0][0] != loop_thread_id[0]
    assert tr.headers["cache-control"] == "max-age=300"
    assert json.loads(tr.body)["days"] == 90
