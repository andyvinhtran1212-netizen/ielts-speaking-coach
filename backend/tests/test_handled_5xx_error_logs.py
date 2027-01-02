"""PC-J92 — handled HTTPException >= 500 must reach error_logs (PC-J75 F3).

Before: only the unhandled-exception handler inserted error_logs, so a 503 a
route raised on purpose (e.g. `activation_unavailable` while migration 334 was
missing) never showed on /admin error logs. Now `http_exception_handler`
schedules the same fire-and-forget insert for every 5xx, capped per
(error_code, route template) per process, and never changes the response.
"""
from __future__ import annotations

import asyncio
import json
import logging
import threading
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.requests import Request

import main
from services.errors import GENERIC_MESSAGE, safe_error

# Captured at import, before conftest's autouse fixture swaps in a no-op.
_REAL_INSERT = main._insert_error_log_safely

USER_ID = "00000000-0000-0000-0000-0000000000f9"
ACCESS_CODE = "secretcode-pcj92"
BEARER = "Bearer fake.jwt.pcj92"


@pytest.fixture(autouse=True)
def _fresh_limiter(monkeypatch):
    # The context-managed TestClient below runs the app lifespan; keep it from
    # starting the reapers / refresher (live Supabase) — only the request matters.
    async def _no_startup():
        return None

    # main.lifespan looks these two up by name when the app lifespan runs.
    monkeypatch.setattr(main, "startup_event", _no_startup)
    monkeypatch.setattr(main, "shutdown_event", _no_startup)
    def reset():
        main._handled_5xx_log_windows.clear()
        main._handled_5xx_log_global_window[:] = [float("-inf"), 0, False]
        main._handled_5xx_log_tasks.clear()
        for reason in main._handled_5xx_log_dropped:
            main._handled_5xx_log_dropped[reason] = 0
    reset()
    yield
    reset()


@pytest.fixture
def clock(monkeypatch):
    # Injected into the limiter only: the event loop keeps the real monotonic.
    now = [1000.0]
    monkeypatch.setattr(main, "_handled_5xx_clock", lambda: now[0])
    return now


@pytest.fixture
def payloads(monkeypatch):
    rows: list[dict] = []
    monkeypatch.setattr(main, "_insert_error_log_safely", rows.append)
    return rows


def _drain_inserts(client) -> None:
    """Wait for the handler's background inserts on the client's own loop.

    Closing the client cancels tasks still queued for a worker thread, so on a
    busy machine the insert would be lost before the assertion.
    """
    async def _wait():
        await asyncio.gather(*list(main._handled_5xx_log_tasks), return_exceptions=True)
    client.portal.call(_wait)


class _FailingActivateCheck:
    """Supabase stand-in whose activate rate-limit RPC fails → 503."""

    def __init__(self):
        self.tables: list[str] = []

    def rpc(self, name, params):
        execute = MagicMock(side_effect=RuntimeError("could not connect to db-host:5432"))
        return MagicMock(execute=execute)

    def table(self, name):
        self.tables.append(name)
        raise AssertionError(f"activation reached table {name!r}")


def _activate(*, body=None):
    from routers import auth
    user = AsyncMock(return_value={"id": USER_ID, "email": "l@x", "user_metadata": {}})
    with patch.object(auth, "get_supabase_user", new=user), \
            patch.object(auth, "supabase_admin", _FailingActivateCheck()):
        # Context-managed client: one event loop for the request and the insert.
        with TestClient(main.app, raise_server_exceptions=False) as client:
            response = client.post(
                "/auth/activate",
                json={"access_code": ACCESS_CODE} if body is None else body,
                headers={"Authorization": BEARER},
            )
            _drain_inserts(client)
            return response


def _req(path="/things/{thing_id}", concrete="/things/42", method="GET", query=b""):
    return Request({
        "type": "http", "method": method, "path": concrete, "query_string": query,
        "headers": [], "state": {},
        "route": type("Route", (), {"path": path})(),
    })


def _handle(exc, request=None):
    async def run():
        resp = await main.http_exception_handler(request or _req(), exc)
        pending = [t for t in asyncio.all_tasks() if t is not asyncio.current_task()]
        await asyncio.gather(*pending, return_exceptions=True)
        return resp
    return asyncio.run(run())


# ── the reported case: 503 activation_unavailable ───────────────────────────

def test_activation_unavailable_503_inserts_exactly_one_error_log(live_activate_rate_limit, payloads):
    r = _activate()

    assert r.status_code == 503, r.text
    assert r.json()["detail"]["error_code"] == "activation_unavailable"
    assert len(payloads) == 1
    row = payloads[0]
    assert row["level"] == "error" and row["source"] == "backend"
    assert row["message"] == "HTTP 503 activation_unavailable"
    assert row["url"] == "/auth/activate"
    assert row["request_id"] == r.headers["X-Request-ID"]
    assert row["extra"] == {"method": "POST", "status_code": 503,
                            "error_code": "activation_unavailable", "handled": True}
    assert set(row) == {"level", "source", "message", "url", "request_id", "extra"}
    raw = json.dumps(row)
    for secret in (ACCESS_CODE, BEARER, "fake.jwt", USER_ID, "db-host", "could not connect"):
        assert secret not in raw, f"{secret!r} leaked into error_logs"


@pytest.mark.parametrize(("status", "error_code", "level"), [
    (503, "feature_disabled", "warning"),
    (500, "feature_disabled", "error"),
    (502, "feature_disabled", "error"),
    (504, "feature_disabled", "error"),
    (503, "activation_unavailable", "error"),
    (500, "internal_error", "error"),
])
def test_only_503_feature_disabled_is_logged_as_warning(payloads, status, error_code, level):
    detail = {"error_code": error_code, "message": "Tính năng đang tạm khóa.",
              "flag": "vocab_units_read"}
    request = _req(method="POST", query=b"token=secret-query-token")
    request.state.request_id = "pc-j322-request"
    resp = _handle(HTTPException(status, detail, headers={"Retry-After": "15"}), request)

    assert resp.status_code == status
    assert json.loads(resp.body) == {"detail": detail}
    assert resp.headers["Retry-After"] == "15"
    assert resp.headers["X-Request-ID"] == "pc-j322-request"
    assert payloads == [{
        "level": level, "source": "backend",
        "message": f"HTTP {status} {error_code}",
        "url": "/things/{thing_id}", "request_id": "pc-j322-request",
        "extra": {"method": "POST", "status_code": status,
                  "error_code": error_code, "handled": True},
    }]


@pytest.mark.parametrize("key", ["error", "code"])
def test_feature_disabled_aliases_stay_sanitized_errors(payloads, key):
    request = _req()
    request.state.request_id = "pc-j322-alias"
    resp = _handle(HTTPException(503, {key: "feature_disabled"}), request)

    assert resp.status_code == 503
    assert json.loads(resp.body) == {"detail": {
        "error_code": "internal_error", "message": GENERIC_MESSAGE, "ref": "pc-j322-alias",
    }}
    assert len(payloads) == 1
    assert payloads[0]["level"] == "error"
    assert payloads[0]["message"] == "HTTP 503 internal_error"


@pytest.mark.parametrize(("route_path", "warning_marker", "level"), [
    ("/admin/vocabulary/curated-availability", True, "warning"),
    ("/admin/vocabulary/curated-availability", False, "error"),
    ("/admin/vocabulary/editorial/units", True, "warning"),
    ("/admin/vocabulary/editorial/units", False, "error"),
    ("/admin/vocabulary/editorial/units/{unit_id}", True, "warning"),
    ("/admin/vocabulary/editorial/units/{unit_id}", False, "error"),
    ("/admin/vocabulary/pilot-metrics", True, "warning"),
    ("/admin/vocabulary/pilot-metrics", False, "error"),
    ("/admin/vocabulary/units", True, "error"),
])
def test_curated_availability_probe_503_feature_unavailable_is_warning(payloads, route_path, warning_marker, level):
    detail = {"error_code": "feature_unavailable", "message": "Công cụ Vocabulary Curated chưa sẵn sàng."}
    request = _req(path=route_path, concrete=route_path)
    request.state.request_id = "k-g4-9-probe"
    exc = HTTPException(503, detail)
    if warning_marker:
        setattr(exc, "_expected_unavailable_warning", True)
    resp = _handle(exc, request)

    assert resp.status_code == 503
    assert json.loads(resp.body) == {"detail": detail}
    assert len(payloads) == 1
    assert payloads[0]["level"] == level
    assert payloads[0]["message"] == "HTTP 503 feature_unavailable"
    assert payloads[0]["url"] == route_path


@pytest.mark.parametrize(("ledger_fails", "expected_status", "expected_level"), [
    (False, 200, None),
    (True, 503, "error"),
])
def test_curated_availability_endpoint_distinguishes_missing_migration_vs_ledger_error(payloads, monkeypatch, ledger_fails, expected_status, expected_level):
    from routers import vocab_units
    from services import curated_readiness

    curated_readiness.clear_cache()
    db = MagicMock()
    query = db.table.return_value.select.return_value.in_.return_value
    if ledger_fails:
        query.execute.side_effect = RuntimeError("ledger read timeout")
    else:
        query.execute.return_value.data = [
            {"filename": name} for name in curated_readiness.REQUIRED_MIGRATIONS[:-1]
        ]

    monkeypatch.setattr(curated_readiness, "supabase_admin", db)
    monkeypatch.setattr(vocab_units, "require_admin", AsyncMock(return_value={"id": "admin"}))

    try:
        with TestClient(main.app, raise_server_exceptions=False) as client:
            resp = client.get("/admin/vocabulary/curated-availability", headers={"Authorization": BEARER})
            _drain_inserts(client)
    finally:
        curated_readiness.clear_cache()

    assert resp.status_code == expected_status
    if ledger_fails:
        assert resp.json()["detail"]["error_code"] == "feature_unavailable"
        assert len(payloads) == 1
        assert payloads[0]["level"] == expected_level
        assert payloads[0]["url"] == "/admin/vocabulary/curated-availability"
        assert payloads[0]["extra"]["error_code"] == "feature_unavailable"
    else:
        assert resp.json() == {"available": False}
        assert payloads == []


@pytest.mark.parametrize(("request_path", "route_template"), [
    ("/admin/vocabulary/editorial/units", "/admin/vocabulary/editorial/units"),
    ("/admin/vocabulary/editorial/units/00000000-0000-0000-0000-000000000001", "/admin/vocabulary/editorial/units/{unit_id}"),
    ("/admin/vocabulary/pilot-metrics", "/admin/vocabulary/pilot-metrics"),
])
@pytest.mark.parametrize(("ledger_fails", "expected_level"), [
    (False, "warning"),
    (True, "error"),
])
def test_curated_read_routes_distinguish_missing_migration_vs_ledger_error(
    payloads, monkeypatch, request_path, route_template, ledger_fails, expected_level,
):
    from routers import vocab_units
    from services import curated_readiness

    curated_readiness.clear_cache()
    db = MagicMock()
    query = db.table.return_value.select.return_value.in_.return_value
    if ledger_fails:
        query.execute.side_effect = RuntimeError("ledger read timeout")
    else:
        query.execute.return_value.data = [
            {"filename": name} for name in curated_readiness.REQUIRED_MIGRATIONS[:-1]
        ]

    monkeypatch.setattr(curated_readiness, "supabase_admin", db)
    monkeypatch.setattr(vocab_units, "require_admin", AsyncMock(return_value={"id": "admin"}))

    try:
        with TestClient(main.app, raise_server_exceptions=False) as client:
            resp = client.get(request_path, headers={"Authorization": BEARER})
            _drain_inserts(client)
    finally:
        curated_readiness.clear_cache()

    assert resp.status_code == 503
    assert resp.json()["detail"]["error_code"] == "feature_unavailable"
    assert len(payloads) == 1
    assert payloads[0]["level"] == expected_level
    assert payloads[0]["url"] == route_template
    assert payloads[0]["extra"]["error_code"] == "feature_unavailable"


def test_failing_insert_keeps_the_same_503(live_activate_rate_limit, monkeypatch, caplog):
    baseline = _activate()

    db = MagicMock()
    db.table.return_value.insert.return_value.execute.side_effect = RuntimeError("insert down")
    monkeypatch.setattr(main, "_insert_error_log_safely", _REAL_INSERT)
    monkeypatch.setattr(main, "supabase_admin", db)
    with caplog.at_level(logging.ERROR):
        r = _activate()

    db.table.assert_called_once_with("error_logs")
    assert "[error_logs] Background INSERT failed" in caplog.text
    assert r.status_code == baseline.status_code == 503
    assert r.json()["detail"].keys() == baseline.json()["detail"].keys()
    assert r.json()["detail"]["error_code"] == "activation_unavailable"
    assert r.json()["detail"]["message"] == baseline.json()["detail"]["message"]


@pytest.mark.parametrize("broken", ["_insert_error_log_safely", "_handled_5xx_log_allowed"])
def test_capture_that_raises_never_changes_the_response(live_activate_rate_limit, monkeypatch, broken):
    def boom(*_args, **_kwargs):
        raise RuntimeError("capture exploded")
    monkeypatch.setattr(main, broken, boom)
    r = _activate()
    assert r.status_code == 503
    assert r.json()["detail"]["error_code"] == "activation_unavailable"
    assert "capture exploded" not in r.text


# ── 4xx are unchanged and never logged ──────────────────────────────────────

def test_404_and_422_insert_nothing(payloads):
    from routers import auth
    user = AsyncMock(return_value={"id": USER_ID, "email": "l@x", "user_metadata": {}})
    with patch.object(auth, "get_supabase_user", new=user):
        with TestClient(main.app, raise_server_exceptions=False) as client:
            missing = client.get("/definitely-not-a-route-pcj92")
            invalid = client.post("/auth/activate", json={"wrong": 1},
                                  headers={"Authorization": BEARER})
    assert missing.status_code == 404
    assert invalid.status_code == 422
    assert payloads == []


@pytest.mark.parametrize("status", [400, 401, 403, 404, 409, 422, 429])
def test_handler_4xx_response_unchanged_and_not_logged(payloads, status):
    resp = _handle(HTTPException(status, "Không tìm thấy"))
    assert resp.status_code == status
    assert json.loads(resp.body) == {"detail": "Không tìm thấy"}
    assert payloads == []


# PC-J439: pin the request id. Without it the handler falls back to a random
# uuid4 (main.http_exception_handler), whose hex can contain "abc" (~0.7% of
# runs) and fail the leak check below for a reason unrelated to the leak.
FIXED_REQUEST_ID = "00000000-0000-0000-0000-000000000500"


def _assert_no_sanitized_leak(raw):
    assert "hunter2" not in raw and "abc" not in raw and "/things/42" not in raw


def _sanitized_500():
    request = _req(query=b"token=abc&view=1")
    request.state.request_id = FIXED_REQUEST_ID
    return _handle(HTTPException(500, "db failed: password=hunter2"), request)


def test_sanitized_500_logs_internal_error_without_the_leaked_text(payloads):
    resp = _sanitized_500()
    assert resp.status_code == 500
    assert json.loads(resp.body)["detail"]["error_code"] == "internal_error"
    assert json.loads(resp.body)["detail"]["ref"] == FIXED_REQUEST_ID
    assert len(payloads) == 1
    assert payloads[0]["request_id"] == FIXED_REQUEST_ID
    assert payloads[0]["extra"]["error_code"] == "internal_error"
    assert payloads[0]["url"] == "/things/{thing_id}"
    raw = json.dumps(payloads[0])
    _assert_no_sanitized_leak(raw)


def test_sanitized_leak_check_passes_on_the_clean_payload(payloads):
    _sanitized_500()
    assert len(payloads) == 1
    _assert_no_sanitized_leak(json.dumps(payloads[0]))


@pytest.mark.parametrize("field, leaked", [
    ("extra", "token=abc"),
    ("message", "db failed: password=hunter2"),
    ("url", "/things/42"),
])
def test_sanitized_leak_check_catches_a_planted_leak(payloads, field, leaked):
    _sanitized_500()
    assert len(payloads) == 1
    planted = json.loads(json.dumps(payloads[0]))
    if field == "extra":
        planted["extra"]["query"] = leaked
    else:
        planted[field] = leaked
    with pytest.raises(AssertionError):
        _assert_no_sanitized_leak(json.dumps(planted))


# ── storm guard: 10 rows / 60 s per (error_code, route template) ────────────

def test_storm_is_capped_per_error_code_and_path(payloads, clock):
    exc = lambda: safe_error(None, status_code=503, error_code="activation_unavailable")  # noqa: E731

    for _ in range(main._HANDLED_5XX_LOG_LIMIT + 5):
        assert _handle(exc()).status_code == 503
    assert len(payloads) == main._HANDLED_5XX_LOG_LIMIT == 10

    # Other keys have their own budget.
    _handle(safe_error(None, status_code=503, error_code="ai_overrides_unavailable"))
    _handle(exc(), _req(path="/other", concrete="/other"))
    assert len(payloads) == 12

    # Still capped just before the window ends; a fresh window logs again.
    clock[0] += main._HANDLED_5XX_LOG_WINDOW_S - 0.1
    _handle(exc())
    assert len(payloads) == 12
    clock[0] += 0.1
    _handle(exc())
    assert len(payloads) == 13
    assert main._handled_5xx_log_dropped["key_limit"] == 6


def test_storm_over_threshold_via_route_stops_inserting(live_activate_rate_limit, payloads):
    for _ in range(main._HANDLED_5XX_LOG_LIMIT + 2):
        assert _activate().status_code == 503
    assert len(payloads) == main._HANDLED_5XX_LOG_LIMIT


def test_limiter_key_table_stays_bounded(payloads, monkeypatch):
    monkeypatch.setattr(main, "_HANDLED_5XX_LOG_MAX_KEYS", 3)
    for i in range(5):
        _handle(HTTPException(500, "x"), _req(path=f"/p{i}", concrete=f"/p{i}"))
    assert len(main._handled_5xx_log_windows) == 3
    assert len(payloads) == 3


# ── process-wide ceilings: global rows / window and inserts in flight ───────

def test_outage_across_many_routes_is_capped_globally(payloads, clock, caplog):
    # A DB outage 503s every route; each route template is its own key, so the
    # per-key budget alone would allow 512 x 10 rows per minute per process.
    routes = 3 * main._HANDLED_5XX_LOG_GLOBAL_LIMIT
    with caplog.at_level(logging.WARNING):
        for i in range(routes):
            for _ in range(2):
                assert _handle(HTTPException(500, "x"),
                               _req(path=f"/r{i}", concrete=f"/r{i}")).status_code == 500
    assert len(payloads) == main._HANDLED_5XX_LOG_GLOBAL_LIMIT == 60
    assert main._handled_5xx_log_dropped["global_limit"] == 2 * routes - 60
    assert caplog.text.count("handled-5xx capture saturated (global_limit)") == 1

    # The global window rolls over like the per-key ones.
    clock[0] += main._HANDLED_5XX_LOG_WINDOW_S
    _handle(HTTPException(500, "x"), _req(path="/r0", concrete="/r0"))
    assert len(payloads) == 61


def test_saturated_in_flight_inserts_are_skipped_and_counted(clock, monkeypatch, caplog):
    # Supabase hangs: every insert holds its executor worker until released.
    release = threading.Event()
    all_in_flight = threading.Event()
    started_lock = threading.Lock()
    started: list[dict] = []
    limit = main._HANDLED_5XX_LOG_MAX_IN_FLIGHT

    def hanging_insert(payload):
        with started_lock:
            started.append(payload)
            if len(started) == limit:
                all_in_flight.set()
        release.wait(10)
    monkeypatch.setattr(main, "_insert_error_log_safely", hanging_insert)

    async def run():
        for i in range(limit + 6):
            resp = await main.http_exception_handler(
                _req(path=f"/r{i}", concrete=f"/r{i}"), HTTPException(503, "x"))
            assert resp.status_code == 503
        assert len(main._handled_5xx_log_tasks) == limit
        assert main._handled_5xx_log_dropped["in_flight"] == 6
        # Yield to the event loop and wait until all `limit` workers are held
        # in flight inside `hanging_insert` before releasing them.
        assert await asyncio.to_thread(all_in_flight.wait, 5)
        assert len(main._handled_5xx_log_tasks) == limit
        release.set()
        await asyncio.gather(*list(main._handled_5xx_log_tasks))
        await asyncio.sleep(0)
        assert main._handled_5xx_log_tasks == set()
        # Capacity is back once the inserts finish; skipped rows used no budget.
        await main.http_exception_handler(_req(path="/r5", concrete="/r5"),
                                          HTTPException(503, "x"))
        await asyncio.gather(*list(main._handled_5xx_log_tasks))

    with caplog.at_level(logging.WARNING):
        asyncio.run(run())
    assert len(started) == limit + 1
    assert {row["url"] for row in started[:limit]} == {f"/r{i}" for i in range(limit)}
    assert started[limit]["url"] == "/r5"
    assert main._handled_5xx_log_global_window[1] == limit + 1
    assert caplog.text.count("handled-5xx capture saturated (in_flight)") == 1


def test_scheduled_insert_task_is_referenced_until_done(payloads):
    seen: list[int] = []

    async def run():
        await main.http_exception_handler(_req(), HTTPException(500, "x"))
        seen.append(len(main._handled_5xx_log_tasks))
        await asyncio.gather(*list(main._handled_5xx_log_tasks))
        await asyncio.sleep(0)
        seen.append(len(main._handled_5xx_log_tasks))

    asyncio.run(run())
    assert seen == [1, 0]
    assert len(payloads) == 1
