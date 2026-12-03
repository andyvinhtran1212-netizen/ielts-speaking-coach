"""COURSELESSON-0064 plan 5.4 (FR-049): GET /api/courses/{slug}/preview/{lesson_code}."""

from __future__ import annotations

from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import main
from routers import courses_public
from services import course_outline
from services import entitlements as ent
from services.request_safety import RequestSafetyMiddleware

COURSE = "11111111-1111-1111-1111-111111111111"
OTHER_COURSE = "22222222-2222-2222-2222-222222222222"
PRODUCT = {"id": "p1", "course_id": COURSE, "slug": "ielts-6", "kind": "online", "title": "IELTS 6.0",
           "status": "open", "is_public": True, "archived_at": None}


def lesson(**over):
    row = {"id": "l1", "course_id": COURSE, "lesson_code": "B01", "title": "Bài 1", "stage_no": 1,
           "stage_title": "Nền tảng", "body_md": "# Xin chào", "video_source": "youtube",
           "video_ref": "dQw4w9WgXcQ", "video_seconds": 600, "is_preview": True, "is_published": True}
    row.update(over)
    return row


@pytest.fixture
def world(monkeypatch):
    state = {"products": [dict(PRODUCT)], "lessons": [lesson()], "user": None, "access": False,
             "error": False, "calls": []}

    def products(slug=None):
        if state["error"]:
            raise RuntimeError("db down")
        return [p for p in state["products"] if p["slug"] == slug]

    def preview(course_id, code):
        # the real function filters in SQL; the fake applies the same four conditions
        state["calls"].append((course_id, code))
        for row in state["lessons"]:
            if (row["course_id"] == str(course_id) and row["lesson_code"] == code
                    and row["is_preview"] and row["is_published"]):
                return row
        return None

    async def user(authorization):
        if state["user"] is None:
            raise HTTPException(401, "Invalid token")
        return state["user"]

    monkeypatch.setattr(courses_public, "fetch_catalog_products", products)
    monkeypatch.setattr(course_outline, "fetch_preview_lesson", preview)
    monkeypatch.setattr(courses_public, "fetch_course_codes", lambda ids: {COURSE: "IELTS-6"})
    monkeypatch.setattr(courses_public, "get_supabase_user", AsyncMock(side_effect=user))
    monkeypatch.setattr(ent, "has_course_access", lambda uid, cid: state["access"] and cid == COURSE)
    return state


@pytest.fixture
def client():
    return TestClient(main.app)


URL = "/api/courses/ielts-6/preview/B01"
AUTH = {"Authorization": "Bearer token"}


def test_a_stranger_reads_the_preview_lesson_without_any_learner_field(client, world):
    res = client.get(URL)
    assert res.status_code == 200
    body = res.json()
    assert body == {"title": "Bài 1", "stage": {"stage_no": 1, "title": "Nền tảng"}, "body_md": "# Xin chào",
                    "video": {"source": "youtube", "ref": "dQw4w9WgXcQ", "seconds": 600, "available": True}}
    for banned in ("progress", "prev", "next", "practice", "learner_href", "id", "lesson_id", "course_id"):
        assert banned not in body
    assert res.headers["cache-control"] == "private, no-store"


@pytest.mark.parametrize("mutate", [
    lambda w: w["products"][0].update(is_public=False) or w["products"].clear(),   # not in the public catalogue
    lambda w: w["products"].clear(),                                                 # hidden or archived product
    lambda w: w["products"][0].update(status="closed"),                              # listed, but not open/coming_soon
    lambda w: w["lessons"][0].update(is_preview=False),                              # not a preview lesson
    lambda w: w["lessons"][0].update(is_published=False),                            # not published
    lambda w: w["lessons"][0].update(course_id=OTHER_COURSE),                        # belongs to another course
    lambda w: w["lessons"].clear(),                                                  # no such code
])
def test_every_way_a_lesson_can_be_out_of_bounds_is_the_same_404(client, world, mutate):
    mutate(world)
    res = client.get(URL)
    assert res.status_code == 404
    assert res.json()["detail"]["error_code"] == "preview_not_found"
    # one body for every refusal, so a stranger cannot tell the cases apart
    assert res.json() == {"detail": {"error_code": "preview_not_found", "message": "Không tìm thấy bài học thử này."}}
    assert res.headers["cache-control"] == "no-store"


def test_every_refusal_costs_the_same_lookups_so_timing_does_not_tell_cases_apart(client, world):
    # A real preview answers with one lesson read; each refusal must also read the lessons once, whether the
    # slug is unknown, the code is overlong, or the lesson is not a preview.
    refusals = [
        "/api/courses/nope/preview/B01",
        "/api/courses/ielts-6/preview/" + "x" * 65,
        "/api/courses/ielts-6/preview/NOPE",
    ]
    bodies = []
    for url in refusals:
        before = len(world["calls"])
        res = client.get(url)
        assert res.status_code == 404
        assert len(world["calls"]) == before + 1
        bodies.append(res.json())
    assert bodies[0] == bodies[1] == bodies[2]
    # an unknown or unlisted course never reaches a real course's lessons
    assert world["calls"][0][0] != COURSE
    assert world["calls"][1][1] == ""


def test_the_answer_carries_only_the_whitelisted_fields(client, world):
    world["lessons"][0].update(internal_note="never", is_preview=True, created_by="staff-1")
    res = client.get(URL)
    assert res.status_code == 200
    body = res.json()
    assert set(body) <= {"title", "stage", "body_md", "video", "learner_href"}
    assert set(body["video"]) == {"source", "ref", "seconds", "available"}
    assert set(body["stage"]) == {"stage_no", "title"}


def test_private_host_video_never_exposes_its_ref(client, world):
    world["lessons"][0].update(video_source="private_host", video_ref="p/secret.mp4")
    body = client.get(URL).json()
    assert body["video"] == {"source": "private_host", "ref": None, "seconds": 600, "available": False}
    assert "secret" not in client.get(URL).text


def test_a_lesson_without_video_has_null_video(client, world):
    world["lessons"][0].update(video_source=None, video_ref=None)
    assert client.get(URL).json()["video"] is None


def test_learner_href_only_for_a_token_with_course_access(client, world):
    world["user"] = {"id": "u1"}
    assert "learner_href" not in client.get(URL, headers=AUTH).json()          # signed in, no access
    world["access"] = True
    assert client.get(URL, headers=AUTH).json()["learner_href"] == "/course/learn/IELTS-6/B01"
    world["user"] = None                                                       # an invalid token is a guest
    assert "learner_href" not in client.get(URL, headers=AUTH).json()


def test_a_failed_read_is_503_and_logs_neither_body_nor_ref(client, world, caplog):
    world["error"] = True
    with caplog.at_level("DEBUG"):
        res = client.get(URL)
    assert res.status_code == 503 and res.json()["detail"]["error_code"] == "preview_unavailable"
    assert "dQw4w9WgXcQ" not in caplog.text and "Xin chào" not in caplog.text


def test_the_route_is_listed_as_activation_exempt():
    from services.activation_gate import ACTIVATION_EXEMPT_ROUTES
    assert ("GET", "/api/courses/{slug}/preview/{lesson_code}") in ACTIVATION_EXEMPT_ROUTES


def test_the_missing_lessons_table_is_a_404_not_a_5xx(monkeypatch):
    class Boom(Exception):
        code = "PGRST205"
    class Query:
        def __getattr__(self, name):
            return lambda *a, **k: self
        def execute(self):
            raise Boom("Could not find the table 'public.course_lessons' in the schema cache")
    monkeypatch.setattr(course_outline.supabase_admin, "table", lambda name: Query())
    assert course_outline.fetch_preview_lesson(COURSE, "B01") is None
    class Other(Boom):
        code = "42703"
    class Query2(Query):
        def execute(self):
            raise Other("column course_lessons.is_preview does not exist")
    monkeypatch.setattr(course_outline.supabase_admin, "table", lambda name: Query2())
    with pytest.raises(Other):
        course_outline.fetch_preview_lesson(COURSE, "B01")


def _scope(path, ip):
    return {"type": "http", "method": "GET", "path": path, "headers": [(b"x-real-ip", ip.encode())],
            "client": ("127.0.0.1", 1)}


def test_sixty_a_minute_per_client_then_429_and_another_client_is_unaffected():
    import asyncio
    sent = []

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    mw = RequestSafetyMiddleware(app)

    async def call(path, ip):
        out = []

        async def send(message):
            out.append(message)

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}
        await mw(_scope(path, ip), receive, send)
        return out[0]["status"]

    async def run():
        path = "/api/courses/ielts-6/preview/B01"
        statuses = [await call(path, "203.0.113.5") for _ in range(61)]
        assert statuses[:60] == [200] * 60 and statuses[60] == 429
        assert await call(path, "203.0.113.6") == 200
        assert await call("/api/courses/ielts-6", "203.0.113.5") == 200     # other routes are not counted
    asyncio.run(run())
    assert sent == []


TOKEN = "s" * 40


def _drive(path, ip, headers=(), n=1, middleware=None):
    """Statuses of n GETs through the safety middleware from one client address."""
    import asyncio

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})

    mw = middleware or RequestSafetyMiddleware(app)

    async def call():
        out = []

        async def send(message):
            out.append(message)

        async def receive():
            return {"type": "http.request", "body": b"", "more_body": False}
        scope = _scope(path, ip)
        scope["headers"] = scope["headers"] + [(k.encode(), v.encode()) for k, v in headers]
        await mw(scope, receive, send)
        return out[0]["status"]

    async def run():
        return [await call() for _ in range(n)]
    return asyncio.run(run())


PATH = "/api/courses/ielts-6/preview/B01"


def test_server_token_skips_the_per_ip_budget(monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "AVER_SERVER_TO_SERVER_TOKEN", TOKEN)
    statuses = _drive(PATH, "203.0.113.5", [("x-aver-server-token", TOKEN)], n=100)
    assert statuses == [200] * 100


def test_server_token_calls_still_count_against_the_global_ceiling(monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "AVER_SERVER_TO_SERVER_TOKEN", TOKEN)

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})
    mw = RequestSafetyMiddleware(app, preview_per_minute=50)
    statuses = _drive(PATH, "203.0.113.5", [("x-aver-server-token", TOKEN)], n=51, middleware=mw)
    assert statuses[:50] == [200] * 50 and statuses[50] == 429


@pytest.mark.parametrize("configured,sent", [
    ("", TOKEN),                      # feature off: a header opens nothing
    (TOKEN, None),                    # no header
    (TOKEN, "x" * 40),                # wrong value
    (TOKEN, TOKEN[:-1]),              # one short
    (TOKEN, TOKEN + "x"),             # secret plus a suffix
    ("short", "short"),               # secret under 32 characters is ignored
])
def test_without_a_matching_long_secret_the_sixty_a_minute_limit_stays(monkeypatch, configured, sent):
    from config import settings
    monkeypatch.setattr(settings, "AVER_SERVER_TO_SERVER_TOKEN", configured)
    headers = [("x-aver-server-token", sent)] if sent is not None else []
    statuses = _drive(PATH, "203.0.113.9", headers, n=61)
    assert statuses[:60] == [200] * 60 and statuses[60] == 429


def test_server_token_compare_is_constant_time_and_never_logged(monkeypatch, caplog):
    import hmac
    from config import settings
    from services import request_safety
    monkeypatch.setattr(settings, "AVER_SERVER_TO_SERVER_TOKEN", TOKEN)
    seen = []
    real = hmac.compare_digest

    def spy(a, b):
        seen.append((a, b))
        return real(a, b)
    monkeypatch.setattr(request_safety.hmac, "compare_digest", spy)
    with caplog.at_level("DEBUG"):
        _drive(PATH, "203.0.113.5", [("x-aver-server-token", TOKEN)])
    assert seen, "the secret is compared with hmac.compare_digest"
    assert TOKEN not in caplog.text


def test_server_token_does_not_change_other_routes(monkeypatch):
    from config import settings
    monkeypatch.setattr(settings, "AVER_SERVER_TO_SERVER_TOKEN", TOKEN)
    # the contact form keeps its own per-client budget whatever the header says
    import asyncio

    async def app(scope, receive, send):
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b""})
    mw = RequestSafetyMiddleware(app)
    out = []

    async def run():
        for _ in range(mw.contact_per_client_per_minute + 1):
            msgs = []

            async def send(m):
                msgs.append(m)

            async def receive():
                return {"type": "http.request", "body": b"{}", "more_body": False}
            scope = {"type": "http", "method": "POST", "path": "/api/contact",
                     "headers": [(b"x-real-ip", b"203.0.113.7"), (b"x-aver-server-token", TOKEN.encode())],
                     "client": ("127.0.0.1", 1)}
            await mw(scope, receive, send)
            out.append(msgs[0]["status"])
    asyncio.run(run())
    assert out[-1] == 429


def test_a_failed_entitlement_lookup_only_drops_the_learner_link(client, world, monkeypatch):
    world["user"] = {"id": "u1"}

    def boom(uid, cid):
        raise RuntimeError("entitlements down")

    monkeypatch.setattr(ent, "has_course_access", boom)
    res = client.get(URL, headers={"Authorization": "Bearer x"})
    assert res.status_code == 200
    assert "learner_href" not in res.json()
    assert res.json()["title"] == "Bài 1"
