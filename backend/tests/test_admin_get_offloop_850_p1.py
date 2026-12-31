"""850 P1 (D-1080 / ADMIN-REST-OFFLOOP-1): admin GET handlers stay off the event loop.

Each test runs a representative admin GET endpoint against a blocking 0.35s stub
and concurrently hits GET /health (after one warm-up request). With the GET work
offloaded via ``asyncio.to_thread``, /health responds in well under 100 ms.
"""
from __future__ import annotations

import asyncio
import gc
import time
from types import SimpleNamespace

import httpx
import pytest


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


def _slow_db(delay: float = 0.35, rows=None, count: int = 0):
    data = [] if rows is None else rows

    class _Query:
        def __getattr__(self, _name):
            return lambda *args, **kwargs: self

        def execute(self):
            time.sleep(delay)
            return SimpleNamespace(data=data, count=count)

    return SimpleNamespace(table=lambda _name: _Query(), rpc=lambda _name, _params=None: _Query())


async def _measure_health_under_slow_get(
    url: str,
    *,
    expected_status: int = 200,
    delay: float = 0.35,
) -> float:
    from main import app

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
        # Warm up /health once so cold-start middleware doesn't skew latency.
        warm = await client.get("/health")
        assert warm.status_code == 200

        slow_task = asyncio.create_task(
            client.get(url, headers={"Authorization": "Bearer test"})
        )
        t0 = time.perf_counter()
        await asyncio.sleep(0.02)
        health = await client.get("/health")
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        resp = await slow_task

    assert health.status_code == 200
    assert resp.status_code == expected_status, (url, resp.status_code, resp.text)
    assert elapsed_ms < 150.0, f"{url} blocked /health for {elapsed_ms:.1f} ms (delay={delay*1000:.0f} ms)"
    return elapsed_ms


@pytest.fixture
def fake_admin(monkeypatch):
    async def _require_admin(_auth=None):
        return {"id": "00000000-0000-0000-0000-000000000001", "email": "admin@averlearning.com", "role": "admin"}

    import routers.admin as admin_pkg
    import routers.admin.ai_usage as admin_ai_usage
    import routers.admin.grammar as admin_grammar
    import routers.admin.topics as admin_topics
    import routers.admin.users_stats as admin_users_stats
    import routers.admin.vocab as admin_vocab
    import routers.admin_class_lessons as admin_class_lessons
    import routers.admin_courses as admin_courses
    import routers.admin_exam_content as admin_exam_content
    import routers.admin_flags as admin_flags
    import routers.admin_grammar_diagnostic as admin_grammar_diagnostic
    import routers.admin_grammar_lesson as admin_grammar_lesson
    import routers.admin_instructors as admin_instructors
    import routers.admin_quiz as admin_quiz
    import routers.admin_staff_security as admin_staff_security
    import routers.admin_students as admin_students
    import routers.admin_topics as admin_content_topics
    import routers.admin_vocab as admin_content_vocab
    import routers.error_logs as error_logs

    for mod in (
        admin_pkg,
        admin_ai_usage,
        admin_grammar,
        admin_topics,
        admin_users_stats,
        admin_vocab,
        admin_class_lessons,
        admin_courses,
        admin_exam_content,
        admin_flags,
        admin_grammar_diagnostic,
        admin_grammar_lesson,
        admin_instructors,
        admin_quiz,
        admin_staff_security,
        admin_students,
        admin_content_topics,
        admin_content_vocab,
        error_logs,
    ):
        monkeypatch.setattr(mod, "require_admin", _require_admin)


@pytest.mark.asyncio
async def test_admin_courses_offloop(monkeypatch, fake_admin):
    import routers.admin_courses as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/courses")


@pytest.mark.asyncio
async def test_admin_runtime_flags_offloop(monkeypatch, fake_admin):
    import routers.admin_flags as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/runtime-flags")


@pytest.mark.asyncio
async def test_admin_students_offloop(monkeypatch, fake_admin):
    import routers.admin_students as mod

    def _slow_list(**_kwargs):
        time.sleep(0.35)
        return []

    monkeypatch.setattr(mod.test_data_visibility, "hide_for", lambda **_kwargs: False)
    monkeypatch.setattr(mod.student_service, "list_students", _slow_list)
    await _measure_health_under_slow_get("/admin/students")


@pytest.mark.asyncio
async def test_admin_instructors_offloop(monkeypatch, fake_admin):
    import routers.admin_instructors as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/instructors")


@pytest.mark.asyncio
async def test_admin_exam_content_page_offloop(monkeypatch, fake_admin):
    import routers.admin_exam_content as mod

    def _slow_list(*_args, **_kwargs):
        time.sleep(0.35)
        return {"items": [], "total": 0, "failed_kinds": []}

    monkeypatch.setattr(mod.svc, "list_exam_content", _slow_list)
    monkeypatch.setattr(mod.svc, "known_course_levels_bounded_with_failures", lambda: ([], []))
    await _measure_health_under_slow_get("/admin/exam-content/page")


@pytest.mark.asyncio
async def test_admin_quiz_banks_offloop(monkeypatch, fake_admin):
    import routers.admin_quiz as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/quiz/banks")


@pytest.mark.asyncio
async def test_admin_ai_usage_offloop(monkeypatch, fake_admin):
    import routers.admin.ai_usage as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/ai-usage")


@pytest.mark.asyncio
async def test_admin_stats_offloop(monkeypatch, fake_admin):
    import routers.admin.users_stats as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/stats")


@pytest.mark.asyncio
async def test_admin_vocab_stats_offloop(monkeypatch, fake_admin):
    import routers.admin.vocab as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/vocab/stats")


@pytest.mark.asyncio
async def test_admin_error_logs_offloop(monkeypatch, fake_admin):
    import routers.error_logs as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/error-logs")


@pytest.mark.asyncio
async def test_admin_topics_offloop(monkeypatch, fake_admin):
    import routers.admin.topics as mod

    monkeypatch.setattr(mod, "supabase_admin", _slow_db())
    await _measure_health_under_slow_get("/admin/topics")
