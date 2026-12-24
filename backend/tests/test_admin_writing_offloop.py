"""Hàng chấm Writing, mẹo viết, duyệt thi thử: DB và lệnh service không chạy trên vòng sự kiện."""

from __future__ import annotations

import asyncio
import threading
from unittest.mock import AsyncMock

import pytest

from offloop_harness import FakeDB, recorder, run_route
from routers import admin_instructor_queue, admin_mock_reviews, admin_writing, admin_writing_tips


def test_queue_stats_and_tips(monkeypatch):
    run_route(monkeypatch, admin_writing, FakeDB(), lambda: admin_writing.get_writing_stats("x"), auth="require_admin")
    db = FakeDB({"writing_tips": [{"id": "t1", "title": "Mẹo"}]})
    _, calls = run_route(monkeypatch, admin_writing_tips, db, lambda: admin_writing_tips.get_tip("t1", "x"),
                         auth="require_admin")
    assert calls and all(op == "select" for op, _ in calls)


@pytest.mark.parametrize("module, owner, name, call", [
    (admin_mock_reviews, "wf", "claim", lambda: admin_mock_reviews.claim("r1", "x")),
    (admin_mock_reviews, "wf", "release", lambda: admin_mock_reviews.release_claim("r1", "x")),
    (admin_writing, "essay_service", "get_essay_status",
     lambda: admin_writing.get_essay_status("e1", "x")),
])
def test_service_calls(monkeypatch, module, owner, name, call):
    seen = []
    monkeypatch.setattr(module, "require_admin", AsyncMock(return_value={"id": "a1"}))
    monkeypatch.setattr(getattr(module, owner), name, recorder(seen, {"ok": True}))
    assert asyncio.run(call()) == {"ok": True}
    assert len(seen) == 1 and seen[0] != threading.get_ident()
