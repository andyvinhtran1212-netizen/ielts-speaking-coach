"""0047 FR-035 (SA N11/N18): trial write routes are bounded by (method, path),
whatever the Content-Type, before FastAPI parses any body."""
import pytest
from fastapi import FastAPI, Request
from starlette.testclient import TestClient

from services.request_safety import RequestSafetyMiddleware, TRIAL_BODY_LIMITS

ROUTES = {
    "/api/trial/speaking/answers": 3 * 1024 * 1024,
    "/api/trial/writing/submissions": 64 * 1024,
    "/api/trial/activate": 4 * 1024,
}


def _client():
    app = FastAPI()

    async def echo(request: Request):
        return {"n": len(await request.body())}

    for path in ROUTES:
        app.add_api_route(path, echo, methods=["POST", "GET"])
    app.add_api_route("/other", echo, methods=["POST"])
    app.add_middleware(RequestSafetyMiddleware)
    return TestClient(app)


def test_limits_table_matches_the_spec():
    assert {p: n for (m, p), n in TRIAL_BODY_LIMITS.items() if m == "POST"} == ROUTES
    assert all(m == "POST" for m, _ in TRIAL_BODY_LIMITS)


@pytest.mark.parametrize("path,limit", ROUTES.items())
@pytest.mark.parametrize("ctype", ["application/json", "text/plain", "multipart/form-data; boundary=x",
                                   "application/octet-stream", None])
def test_oversize_is_413_for_any_content_type(path, limit, ctype):
    headers = {"content-type": ctype} if ctype else {}
    r = _client().post(path, content=b"x" * (limit + 1), headers=headers)
    assert r.status_code == 413


@pytest.mark.parametrize("path,limit", ROUTES.items())
def test_at_the_limit_passes_and_trailing_slash_is_bounded(path, limit):
    c = _client()
    assert c.post(path, content=b"x" * limit, headers={"content-type": "text/plain"}).json() == {"n": limit}
    assert c.post(path + "/", content=b"x" * (limit + 1)).status_code in (413, 404, 307)


@pytest.mark.parametrize("path,limit", ROUTES.items())
def test_chunked_body_without_content_length_is_cut(path, limit):
    def gen():
        for _ in range(limit // 1024 + 2):
            yield b"x" * 1024

    r = _client().post(path, content=gen(), headers={"content-type": "application/json"})
    assert r.status_code == 413


def test_bad_content_length_is_400_and_other_routes_and_methods_are_untouched():
    c = _client()
    assert c.post("/api/trial/activate", content=b"{}", headers={"content-length": "-1"}).status_code in (400, 413)
    assert c.post("/other", content=b"x" * (5 * 1024 * 1024)).json()["n"] == 5 * 1024 * 1024
    assert c.get("/api/trial/activate").json() == {"n": 0}
