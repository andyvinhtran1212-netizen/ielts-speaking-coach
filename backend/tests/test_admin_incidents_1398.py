"""Tests for Mục 1398 · D-1859: incident inbox time windows and release provenance."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
from routers import admin_incidents as router
from services import error_log_grouping as grouping
from services import incident_inbox as inbox

ADMIN_ID = "00000000-0000-0000-0000-000000000001"
U1 = "11111111-1111-1111-1111-111111111111"
U2 = "22222222-2222-2222-2222-222222222222"
BACKEND_SHA = "a" * 40
WEB_SHA = "b" * 40
OLD_SHA = "c" * 40


def _iso(days_ago: float = 0, hours_ago: float = 0) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days_ago, hours=hours_ago)).isoformat()


def _install_common(monkeypatch, snap: inbox.Snapshot, stored=None):
    monkeypatch.setattr(router, "require_admin", lambda _auth: asyncio.sleep(0, result={"id": ADMIN_ID}))
    monkeypatch.setattr(inbox, "snapshot", lambda _sources=grouping.SOURCES: snap)
    monkeypatch.setattr(inbox, "stored_states", lambda _keys=None: stored or {})
    monkeypatch.setattr(inbox, "user_names", lambda ids: {str(i): f"User {i}" for i in ids})
    monkeypatch.setattr(inbox, "review_items_open", lambda: 0)

    async def _no_thresholds():
        return None

    monkeypatch.setattr(router, "_thresholds", _no_thresholds)


def test_window_90_old_vs_12_recent_and_staff_excluded(monkeypatch):
    old_group = grouping.Group(source="errors", fingerprint="1" * 40, title="Old bug", area="Lỗi máy chủ", level="error", technical={"origin": "backend"})
    for i in range(90):
        old_group.add(f"old-{i}", _iso(days_ago=14), U1, True, release=OLD_SHA)

    new_group = grouping.Group(source="errors", fingerprint="2" * 40, title="New bug", area="Lỗi giao diện", level="error", technical={"origin": "frontend"})
    for i in range(12):
        # First 4 hit by admin, remaining 8 hit by U1/U2.
        learner = ADMIN_ID if i < 4 else (U1 if i < 8 else U2)
        new_group.add(f"new-{i}", _iso(hours_ago=2), learner, True, release=WEB_SHA)
    new_group.learner_ids -= {ADMIN_ID}

    snap = inbox.Snapshot(
        groups={("errors", old_group.fingerprint): old_group, ("errors", new_group.fingerprint): new_group},
        staff_ids={ADMIN_ID},
    )
    _install_common(monkeypatch, snap)
    monkeypatch.setenv("RAILWAY_GIT_COMMIT_SHA", BACKEND_SHA)

    out_all = asyncio.run(router.list_groups(authorization="Bearer ok", window="all", web_release=WEB_SHA, page=1))
    assert out_all["total"] == 2
    by_fp = {it["fingerprint"]: it for it in out_all["items"]}
    assert by_fp[old_group.fingerprint]["count"] == 90
    assert by_fp[old_group.fingerprint]["count_7d"] == 0
    assert by_fp[old_group.fingerprint]["on_current_release"] == 0
    assert by_fp[new_group.fingerprint]["count"] == 12
    assert by_fp[new_group.fingerprint]["count_7d"] == 12
    assert by_fp[new_group.fingerprint]["count_24h"] == 12
    assert by_fp[new_group.fingerprint]["learners_7d"] == 2  # admin excluded
    assert by_fp[new_group.fingerprint]["on_current_release"] == 12

    out_7d = asyncio.run(router.list_groups(authorization="Bearer ok", window="7d", web_release=WEB_SHA, page=1))
    assert out_7d["total"] == 1
    assert out_7d["items"][0]["fingerprint"] == new_group.fingerprint
    assert out_7d["items"][0]["window_count"] == 12
    assert out_7d["items"][0]["window_learners"] == 2


def test_grading_and_feedback_windows_missing_timestamp_and_null_release(monkeypatch):
    g_grad = grouping.Group(source="grading", fingerprint="3" * 40, title="Speaking stt", area="Chấm Speaking", technical={"skill": "speaking", "step": "stt"})
    g_grad.add("s1", _iso(hours_ago=3), U1, True)
    g_grad.add("s2", None, U2, True)  # missing timestamp counts ONLY toward total

    g_fb = grouping.Group(source="feedback", fingerprint="4" * 40, title="Low rating", area="Phản hồi", technical={"skill": "reading"})
    g_fb.add("f1", _iso(days_ago=3), U1, True)

    g_old_err = grouping.Group(source="errors", fingerprint="5" * 40, title="No release", area="Lỗi máy chủ", technical={"origin": "backend"})
    g_old_err.add("e1", _iso(hours_ago=1), U1, True, release=None)

    snap = inbox.Snapshot(
        groups={
            ("grading", g_grad.fingerprint): g_grad,
            ("feedback", g_fb.fingerprint): g_fb,
            ("errors", g_old_err.fingerprint): g_old_err,
        },
        staff_ids=set(),
    )
    _install_common(monkeypatch, snap)
    monkeypatch.setenv("RAILWAY_GIT_COMMIT_SHA", BACKEND_SHA)

    out = asyncio.run(router.list_groups(authorization="Bearer ok", window="all", web_release=WEB_SHA, page=1))
    by_fp = {it["fingerprint"]: it for it in out["items"]}
    assert by_fp[g_grad.fingerprint]["count"] == 2
    assert by_fp[g_grad.fingerprint]["count_24h"] == 1
    assert by_fp[g_grad.fingerprint]["learners"] == 2
    assert by_fp[g_grad.fingerprint]["learners_24h"] == 1
    assert by_fp[g_grad.fingerprint]["on_current_release"] is None
    assert by_fp[g_fb.fingerprint]["count_7d"] == 1
    assert by_fp[g_fb.fingerprint]["on_current_release"] is None
    assert by_fp[g_old_err.fingerprint]["on_current_release"] is None  # NOT 0


def test_invalid_web_release_returns_null_not_error(monkeypatch):
    g_fe = grouping.Group(source="errors", fingerprint="6" * 40, title="FE", area="Lỗi giao diện", technical={"origin": "frontend"})
    g_fe.add("e1", _iso(hours_ago=1), U1, True, release=WEB_SHA)
    snap = inbox.Snapshot(groups={("errors", g_fe.fingerprint): g_fe}, staff_ids=set())
    _install_common(monkeypatch, snap)
    out = asyncio.run(router.list_groups(authorization="Bearer ok", web_release="not-a-sha!", page=1))
    assert out["items"][0]["on_current_release"] is None


def test_truncated_at_least_uses_first_read_oldest_only(monkeypatch):
    g_err = grouping.Group(source="errors", fingerprint="7" * 40, title="E", area="Lỗi máy chủ", technical={"origin": "backend"})
    g_err.add("e1", _iso(hours_ago=1), U1, True)
    g_grad = grouping.Group(source="grading", fingerprint="8" * 40, title="G", area="Chấm Speaking", technical={"skill": "speaking"})
    g_grad.add("s1", _iso(hours_ago=1), U1, True)

    # First read only reached 3 days ago while window is 7d -> errors IS at_least.
    snap = inbox.Snapshot(
        groups={("errors", g_err.fingerprint): g_err, ("grading", g_grad.fingerprint): g_grad},
        truncated=["errors", "grading"],
        errors_oldest_first_read=datetime.now(timezone.utc) - timedelta(days=3),
    )
    _install_common(monkeypatch, snap)
    out_7d = asyncio.run(router.list_groups(authorization="Bearer ok", window="7d", page=1))
    assert sorted(out_7d["at_least_sources"]) == ["errors", "grading"]
    by_src = {it["source"]: it for it in out_7d["items"]}
    assert by_src["errors"]["is_at_least"] is True
    assert by_src["grading"]["is_at_least"] is True

    # For window=24h, 3 days ago fully covers 24h -> errors is NOT at_least, grading STILL is.
    out_24h = asyncio.run(router.list_groups(authorization="Bearer ok", window="24h", page=1))
    assert out_24h["at_least_sources"] == ["grading"]
    by_src_24h = {it["source"]: it for it in out_24h["items"]}
    assert by_src_24h["errors"]["is_at_least"] is False
    assert by_src_24h["grading"]["is_at_least"] is True


@pytest.mark.parametrize(("days_read", "seven_day_at_least"), [(3, True), (10, False)])
def test_seven_day_and_total_lines_say_at_least_on_their_own_range(monkeypatch, days_read, seven_day_at_least):
    group = grouping.Group(source="errors", fingerprint="9" * 40, title="E", area="Lỗi máy chủ", technical={"origin": "backend"})
    group.add("e1", _iso(hours_ago=1), U1, True)
    snap = inbox.Snapshot(
        groups={("errors", group.fingerprint): group}, truncated=["errors"],
        errors_oldest_first_read=datetime.now(timezone.utc) - timedelta(days=days_read),
    )
    _install_common(monkeypatch, snap)
    for window in ("all", "24h"):
        item = asyncio.run(router.list_groups(authorization="Bearer ok", window=window, page=1))["items"][0]
        assert item["is_at_least_7d"] is seven_day_at_least
        assert item["is_at_least_total"] is True

    snap.truncated = []
    item = asyncio.run(router.list_groups(authorization="Bearer ok", window="all", page=1))["items"][0]
    assert (item["is_at_least_7d"], item["is_at_least_total"]) == (False, False)


def test_read_errors_selects_release_projection_and_uses_first_read_oldest(monkeypatch):
    selects = []
    recent_ts = _iso(days_ago=2)
    older_open_ts = _iso(days_ago=30)

    def _fake_paged(make_query, limit=None):
        make_query()
        if len(selects) == 1:
            return [{"id": "e1", "occurred_at": recent_ts, "level": "error", "source": "backend", "message": "boom", "url": "/x", "user_id": U1, "dismissed_at": None, "release": BACKEND_SHA}], True
        return [{"id": "e2", "occurred_at": older_open_ts, "level": "error", "source": "backend", "message": "boom", "url": "/x", "user_id": U1, "dismissed_at": None, "release": OLD_SHA}], False

    class _Q:
        def select(self, cols):
            selects.append(cols)
            return self

        def is_(self, *_a):
            return self

        def order(self, *_a, **_k):
            return self

    fake_db = SimpleNamespace(table=lambda _t: _Q())
    monkeypatch.setattr(inbox, "supabase_admin", fake_db)
    monkeypatch.setattr(inbox, "_paged", _fake_paged)

    groups, more, open_more, oldest = inbox._read_errors_with_oldest()
    assert more is True and open_more is False
    assert len(selects) == 2
    assert all("release:extra->>release" in s for s in selects)
    assert oldest is not None
    # Oldest MUST come from first read (2 days ago), NOT open_rows (30 days ago).
    assert abs((oldest - inbox._parse(recent_ts)).total_seconds()) < 1
    g = next(iter(groups.values()))
    assert g.releases == [BACKEND_SHA, OLD_SHA]


def test_main_error_handlers_record_backend_release(monkeypatch):
    from starlette.requests import Request

    captured = []
    monkeypatch.setenv("RAILWAY_GIT_COMMIT_SHA", BACKEND_SHA)
    monkeypatch.setattr(main, "_insert_error_log_safely", lambda p: captured.append(p))
    monkeypatch.setattr(main, "_handled_5xx_log_allowed", lambda *_a: True)

    async def _run_both():
        req = Request({
            "type": "http",
            "method": "GET",
            "path": "/boom",
            "query_string": b"",
            "headers": [],
        })
        req.state.request_id = "req-1398-handled"
        await main.http_exception_handler(req, HTTPException(500, {"error_code": "boom_500"}))
        req2 = Request({
            "type": "http",
            "method": "GET",
            "path": "/unhandled",
            "query_string": b"",
            "headers": [],
        })
        req2.state.request_id = "req-1398-unhandled"
        await main.unhandled_exception_handler(req2, RuntimeError("boom"))
        await asyncio.sleep(0.05)

    asyncio.run(_run_both())
    assert len(captured) == 2
    assert all(row["extra"]["release"] == BACKEND_SHA for row in captured)
