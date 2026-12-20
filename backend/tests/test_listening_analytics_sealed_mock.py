"""LISTENING-ANALYTICS-SEALED-MOCK-1 (backlog 350): `GET /api/listening/analytics`
counts self-practice only. A 4-skill mock's Listening attempt (``sitting_id``
set) is withheld by the mock result page while sealed; the analytics page
leaked its score through recent_attempts, by_mode, by_day and weakest_mode.

TESTPOLICY-0057: behaviour through the route with an in-memory fake that
really applies ``.is_("sitting_id", "null")``.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone

from routers import listening as listening_router
from test_listening_analytics_vn_day import _attempt, _freeze_clock, _patch_env, _tests_fixture


def _canned():
    practice = _attempt(1, "2026-12-15T06:00:00Z", score=6, total=10)
    homework = dict(_attempt(2, "2026-12-14T06:00:00Z", test_id="t-drill", score=5, total=10),
                    class_assignment_item_id="item-1")
    sealed_mock = dict(_attempt(3, "2026-12-15T07:00:00Z", score=9, total=10), sitting_id="sitting-sealed")
    released_mock = dict(_attempt(4, "2026-12-13T07:00:00Z", test_id="t-drill", score=10, total=10),
                         sitting_id="sitting-released")
    return {
        "listening_tests": _tests_fixture(),
        "listening_test_attempts": [practice, homework, sealed_mock, released_mock],
    }


def _analytics(monkeypatch):
    _freeze_clock(monkeypatch, datetime(2026, 12, 15, 8, 0, tzinfo=timezone.utc))
    _patch_env(monkeypatch, _canned())
    return asyncio.run(listening_router.get_listening_analytics(time_range="30d", authorization="Bearer u1"))


def test_mock_attempts_never_reach_the_learner_analytics(monkeypatch):
    out = _analytics(monkeypatch)

    assert [row["id"] for row in out["recent_attempts"]] == ["att-1", "att-2"]
    assert out["total_attempts"] == 2
    assert {row["score"] for row in out["recent_attempts"]} == {6, 5}

    # by_day: only the practice attempt on 15/12 and the homework on 14/12.
    by_day = {b["date"]: b for b in out["by_day"]}
    assert by_day["2026-12-15"] == {"date": "2026-12-15", "count": 1, "avg_score": 0.6}
    assert by_day["2026-12-14"] == {"date": "2026-12-14", "count": 1, "avg_score": 0.5}
    assert by_day["2026-12-13"]["count"] == 0

    # Neither mock score (9/10 sealed, 10/10 released) shows up anywhere.
    body = json.dumps(out, default=str)
    assert "att-3" not in body and "att-4" not in body
    assert "0.9" not in body and '"accuracy": 1.0' not in body


def test_practice_and_class_homework_keep_their_numbers(monkeypatch):
    out = _analytics(monkeypatch)
    rows = {row["id"]: row for row in out["recent_attempts"]}
    assert rows["att-1"]["score"] == 6 and rows["att-1"]["total_questions"] == 10
    assert rows["att-2"]["score"] == 5 and rows["att-2"]["total_questions"] == 10
    modes = {m["mode"]: m for m in out["by_mode"]} if isinstance(out["by_mode"], list) else out["by_mode"]
    assert modes, out["by_mode"]
