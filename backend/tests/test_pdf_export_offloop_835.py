"""Mục 835 Phần 2A (D-1060): off-loop Speaking PDF export with serialized render lock.

Covers:
1. Two concurrent exports return distinct, unmixed PDFs for their respective
   learners, and ReportLab rendering never overlaps across threads.
2. Slow DB reads and slow PDF rendering do NOT stall ``GET /health`` (< 100 ms).
3. Preserves 404 (not found / not owner), 409 (sealed mock sitting checked
   before loading PDF content), and in-progress question redaction.
"""
from __future__ import annotations

import asyncio
import shutil
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi import HTTPException

from routers import export as export_router
from services import pdf_generator


def _pdf_text(data: bytes) -> str:
    if shutil.which("pdftotext"):
        proc = subprocess.run(
            ["pdftotext", "-layout", "-", "-"],
            input=data,
            capture_output=True,
            check=True,
        )
        return proc.stdout.decode("utf-8", errors="replace")
    pytest.skip("pdftotext not available")


class _FakeQuery:
    def __init__(self, rows: list[dict], delay_s: float = 0.0):
        self._rows = list(rows)
        self._delay_s = delay_s
        self._filters: list[tuple[str, object]] = []
        self._limit: int | None = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col: str, val: object):
        self._filters.append((col, val))
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        if self._delay_s:
            time.sleep(self._delay_s)
        matched = [
            r for r in self._rows
            if all(str(r.get(c)) == str(v) for c, v in self._filters)
        ]
        if self._limit is not None:
            matched = matched[: self._limit]
        return type("R", (), {"data": matched})()


class _FakeDB:
    def __init__(self, tables: dict[str, list[dict]], delay_s: float = 0.0):
        self._tables = tables
        self._delay_s = delay_s

    def table(self, name: str):
        return _FakeQuery(self._tables.get(name, []), delay_s=self._delay_s)


def _seed_two_learners(delay_s: float = 0.0) -> _FakeDB:
    return _FakeDB({
        "sessions": [
            {
                "id": "sess-a", "user_id": "user-a", "part": 1, "topic": "Topic Alpha",
                "status": "completed", "started_at": "2026-12-20T01:00:00Z",
                "completed_at": "2026-12-20T01:15:00Z", "overall_band": 7.0,
                "band_fc": 7.0, "band_lr": 7.0, "band_gra": 7.0, "band_p": 7.0,
            },
            {
                "id": "sess-b", "user_id": "user-b", "part": 1, "topic": "Topic Beta",
                "status": "completed", "started_at": "2026-12-21T01:00:00Z",
                "completed_at": "2026-12-21T01:15:00Z", "overall_band": 6.0,
                "band_fc": 6.0, "band_lr": 6.0, "band_gra": 6.0, "band_p": 6.0,
            },
        ],
        "users": [
            {"id": "user-a", "display_name": "Alpha Learner", "email": "a@example.com"},
            {"id": "user-b", "display_name": "Beta Learner", "email": "b@example.com"},
        ],
        "questions": [
            {"id": "q-a1", "session_id": "sess-a", "order_num": 1, "question_text": "Alpha question one?"},
            {"id": "q-b1", "session_id": "sess-b", "order_num": 1, "question_text": "Beta question one?"},
        ],
        "responses": [
            {"id": "r-a1", "session_id": "sess-a", "question_id": "q-a1", "transcript": "Alpha answer text"},
            {"id": "r-b1", "session_id": "sess-b", "question_id": "q-b1", "transcript": "Beta answer text"},
        ],
    }, delay_s=delay_s)


def test_concurrent_pdf_exports_are_serialized_and_isolated():
    fake_db = _seed_two_learners()
    active = 0
    max_active = 0
    counter_lock = threading.Lock()
    real_render = pdf_generator._render_pdf

    def _tracked_render(**kwargs):
        nonlocal active, max_active
        with counter_lock:
            active += 1
            max_active = max(max_active, active)
        try:
            time.sleep(0.08)
            return real_render(**kwargs)
        finally:
            with counter_lock:
                active -= 1

    async def _run():
        with patch.object(export_router, "supabase_admin", fake_db), \
             patch.object(pdf_generator, "supabase_admin", fake_db), \
             patch.object(pdf_generator, "_render_pdf", side_effect=_tracked_render):
            return await asyncio.gather(
                pdf_generator.generate_session_pdf("sess-a"),
                pdf_generator.generate_session_pdf("sess-b"),
            )

    pdf_a, pdf_b = asyncio.run(_run())
    assert max_active == 1, f"ReportLab renders overlapped: max_active={max_active}"
    text_a = _pdf_text(pdf_a)
    text_b = _pdf_text(pdf_b)
    assert "Alpha Learner" in text_a and "Beta Learner" not in text_a
    assert "Alpha question one?" in text_a and "Beta question one?" not in text_a
    assert "Beta Learner" in text_b and "Alpha Learner" not in text_b
    assert "Beta question one?" in text_b and "Alpha question one?" not in text_b


def test_waiting_exports_do_not_use_up_the_shared_threads():
    """More exports than shared threads, one render stuck: a DB read still runs."""
    fake_db = _seed_two_learners()
    release = threading.Event()

    async def _run():
        asyncio.get_running_loop().set_default_executor(ThreadPoolExecutor(max_workers=2))
        with patch.object(pdf_generator, "supabase_admin", fake_db), \
             patch.object(pdf_generator, "_render_pdf", side_effect=lambda **_k: release.wait(10) and b"%PDF-"):
            exports = [asyncio.create_task(pdf_generator.generate_session_pdf("sess-a")) for _ in range(5)]
            try:
                await asyncio.sleep(0.3)  # every export has read its rows and wants to render
                await asyncio.wait_for(asyncio.to_thread(lambda: None), timeout=2.0)
            finally:
                release.set()
            return await asyncio.gather(*exports)

    assert asyncio.run(_run()) == [b"%PDF-"] * 5


def test_slow_pdf_export_does_not_block_health_endpoint():
    from main import app

    fake_db = _seed_two_learners(delay_s=0.12)
    real_render = pdf_generator._render_pdf
    render_entered = threading.Event()
    release_render = threading.Event()

    def _slow_render(**kwargs):
        render_entered.set()
        release_render.wait(timeout=5.0)
        return real_render(**kwargs)

    async def _run():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="http://testserver",
        ) as client:
            # Warm up Starlette's one-time middleware/route build before timing.
            warm = await client.get("/health")
            assert warm.status_code == 200
            with patch.object(export_router, "get_supabase_user", new=AsyncMock(return_value={"id": "user-a"})), \
                 patch.object(export_router, "supabase_admin", fake_db), \
                 patch.object(pdf_generator, "supabase_admin", fake_db), \
                 patch.object(pdf_generator, "_render_pdf", side_effect=_slow_render):
                export_task = asyncio.create_task(
                    client.get("/sessions/sess-a/export/pdf", headers={"Authorization": "Bearer tok"})
                )
                assert await asyncio.to_thread(render_entered.wait, 5.0)
                t0 = time.perf_counter()
                health_resp = await client.get("/health")
                health_ms = (time.perf_counter() - t0) * 1000.0
                release_render.set()
                export_resp = await export_task
        return health_resp, health_ms, export_resp

    health_resp, health_ms, export_resp = asyncio.run(_run())
    assert health_resp.status_code == 200
    assert health_ms < 100.0, f"/health stalled for {health_ms:.1f} ms during PDF export"
    assert export_resp.status_code == 200
    assert export_resp.headers["content-type"] == "application/pdf"
    assert export_resp.content.startswith(b"%PDF-")


def test_export_preserves_404_409_sealed_before_pdf_load_and_redaction():
    sealed_db = _FakeDB({
        "sessions": [{"id": "sess-mock", "user_id": "user-a", "sitting_id": "sit-1"}],
    })
    with patch.object(export_router, "get_supabase_user", new=AsyncMock(return_value={"id": "user-a"})), \
         patch.object(export_router, "supabase_admin", sealed_db), \
         patch("services.mock_exam_service.is_sealed", return_value=True), \
         patch.object(export_router, "generate_session_pdf", new=AsyncMock(side_effect=AssertionError("must not read PDF when sealed"))):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(export_router.export_session_pdf("sess-mock", authorization="Bearer tok"))
    assert exc.value.status_code == 409

    # Wrong owner -> 404
    with patch.object(export_router, "get_supabase_user", new=AsyncMock(return_value={"id": "user-b"})), \
         patch.object(export_router, "supabase_admin", sealed_db):
        with pytest.raises(HTTPException) as exc:
            asyncio.run(export_router.export_session_pdf("sess-mock", authorization="Bearer tok"))
    assert exc.value.status_code == 404

    # In-progress listen-only session still redacts question text.
    in_prog_db = _FakeDB({
        "sessions": [{
            "id": "sess-ip", "user_id": "user-a", "part": 1, "topic": "Work",
            "status": "in_progress", "renderer_affinity": "listen_only",
            "started_at": "2026-12-20T01:00:00Z",
        }],
        "users": [{"id": "user-a", "display_name": "Alpha"}],
        "questions": [{
            "id": "q-1", "session_id": "sess-ip", "order_num": 1,
            "question_text": "SECRET QUESTION TEXT", "listen_only": True,
        }],
        "responses": [],
    })
    with patch.object(pdf_generator, "supabase_admin", in_prog_db):
        pdf_bytes = asyncio.run(pdf_generator.generate_session_pdf("sess-ip"))
    assert "SECRET QUESTION TEXT" not in _pdf_text(pdf_bytes)
