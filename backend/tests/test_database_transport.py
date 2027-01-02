"""Regression contract for the long-lived Supabase service-role transport."""

import asyncio
from unittest.mock import Mock

import httpx

import database


def test_sync_supabase_transport_disables_http2(monkeypatch):
    """A busy live room must not hit Supabase's per-H2-connection stream cap."""
    built = Mock(name="httpx-client")
    factory = Mock(return_value=built)
    monkeypatch.setattr(database.httpx, "Client", factory)

    assert database._build_supabase_http_client() is built
    kwargs = factory.call_args.kwargs
    assert kwargs["http1"] is True
    assert kwargs["http2"] is False
    assert kwargs["follow_redirects"] is True


def test_sync_supabase_transport_keeps_every_pooled_connection_alive(monkeypatch):
    """1141 / D-1476: shared sync transport uses 16 HTTP/1.1 shards (8/8 each);
    per-thread single transport keeps 100/100 (PC-J558)."""
    factory = Mock(return_value=Mock(name="httpx-client"))
    monkeypatch.setattr(database.httpx, "Client", factory)

    database._build_supabase_single_http_client()
    limits = factory.call_args.kwargs["limits"]
    assert limits.max_connections == 100
    assert limits.max_keepalive_connections == 100

    factory.reset_mock()
    database._build_supabase_http_client()
    transport = factory.call_args.kwargs["transport"]
    try:
        assert isinstance(transport, database._ShardedHTTPTransport)
        assert len(transport.shards) == 16
        for shard in transport.shards:
            pool = shard._pool
            assert pool._max_connections == 8
            assert pool._max_keepalive_connections == 8
            assert pool._http2 is False
    finally:
        transport.close()


def test_async_supabase_transport_keeps_every_pooled_connection_alive(monkeypatch):
    """PC-J575: same httpcore keep-alive counting as PC-J558, on the
    USE_ASYNC_DB pool; the cap must not be below max_connections."""
    factory = Mock(return_value=Mock(name="httpx-async-client"))
    monkeypatch.setattr(database.httpx, "AsyncClient", factory)

    database._build_supabase_async_http_client()
    limits = factory.call_args.kwargs["limits"]
    assert limits.max_connections == 100
    assert limits.max_keepalive_connections == 100
    assert limits.keepalive_expiry == 5.0


def test_sync_supabase_transport_applies_the_limits_to_its_pool():
    client = database._build_supabase_http_client()
    try:
        assert isinstance(client._transport, database._ShardedHTTPTransport)
        assert len(client._transport.shards) == 16
        for shard in client._transport.shards:
            pool = shard._pool
            assert pool._max_connections == 8
            assert pool._max_keepalive_connections == 8
            assert pool._http2 is False
    finally:
        client.close()


def test_sharded_transport_closes_all_16_shards_and_single_thread_is_unsharded():
    closed: list[int] = []

    class _FakeShard(httpx.BaseTransport):
        def __init__(self, idx: int):
            self.idx = idx

        def handle_request(self, request: httpx.Request) -> httpx.Response:
            return httpx.Response(200, text=str(self.idx))

        def close(self) -> None:
            closed.append(self.idx)

    tr = database._ShardedHTTPTransport(transport_factory=_FakeShard)
    tr.close()
    tr.close()  # idempotent
    assert closed == list(range(16))

    single = database._build_supabase_single_http_client()
    try:
        assert not isinstance(single._transport, database._ShardedHTTPTransport)
        assert single._transport._pool._max_connections == 100
    finally:
        single.close()


def test_sharded_transport_double_close_error_timeout_and_partial_stream():
    import threading
    import httpx as _httpx

    def _make_stream_transport(mode: str):
        class _Stream(httpx.SyncByteStream):
            def __init__(self):
                self.close_calls = 0

            def __iter__(self):
                yield b"chunk1"
                if mode == "partial_error":
                    raise _httpx.ReadError("mid-stream boom")
                yield b"chunk2"

            def close(self):
                self.close_calls += 1

        class _Shard(httpx.BaseTransport):
            def __init__(self, _idx: int):
                self.closed = False

            def handle_request(self, request: httpx.Request) -> httpx.Response:
                if mode == "connect_error":
                    raise _httpx.ConnectError("down")
                if mode == "timeout":
                    raise _httpx.ReadTimeout("timed out")
                return _httpx.Response(200, stream=_Stream())

            def close(self):
                self.closed = True

        return _Shard

    # 1) Header-only open keeps slot occupied; closing twice decrements ONCE.
    tr = database._ShardedHTTPTransport(shards=4, transport_factory=_make_stream_transport("ok"))
    req = _httpx.Request("GET", "http://example.invalid/rest/v1/users")
    resp = tr.handle_request(req)
    assert tr.in_flight_snapshot() == [1, 0, 0, 0]
    resp.close()
    resp.close()
    assert tr.in_flight_snapshot() == [0, 0, 0, 0]

    # 2) Partial/interrupted stream releases slot back to 0.
    tr_partial = database._ShardedHTTPTransport(shards=4, transport_factory=_make_stream_transport("partial_error"))
    resp_p = tr_partial.handle_request(req)
    try:
        list(resp_p.stream)
    except _httpx.ReadError:
        pass
    assert tr_partial.in_flight_snapshot() == [0, 0, 0, 0]

    # 3) Network error and ReadTimeout release slot back to 0.
    for fail_mode, exc_cls in (("connect_error", _httpx.ConnectError), ("timeout", _httpx.ReadTimeout)):
        tr_err = database._ShardedHTTPTransport(shards=4, transport_factory=_make_stream_transport(fail_mode))
        try:
            tr_err.handle_request(req)
        except exc_cls:
            pass
        else:
            raise AssertionError(f"Expected {exc_cls}")
        assert tr_err.in_flight_snapshot() == [0, 0, 0, 0]

    # 4) Least-in-flight spreads concurrent requests evenly across all 16 shards.
    barrier = threading.Barrier(16, timeout=5.0)
    picked: list[int] = []
    picked_lock = threading.Lock()

    class _BarrierShard(httpx.BaseTransport):
        def __init__(self, idx: int):
            self.idx = idx

        def handle_request(self, request: httpx.Request) -> httpx.Response:
            with picked_lock:
                picked.append(self.idx)
            barrier.wait()
            return _httpx.Response(200, text="ok")

    tr_lb = database._ShardedHTTPTransport(shards=16, transport_factory=_BarrierShard)
    with _httpx.Client(transport=tr_lb) as c:
        results: list[int] = []
        r_lock = threading.Lock()

        def _work():
            r = c.get("http://example.invalid/rest/v1/t")
            with r_lock:
                results.append(r.status_code)

        threads = [threading.Thread(target=_work) for _ in range(16)]
        for th in threads:
            th.start()
        for th in threads:
            th.join(timeout=5)
    assert results == [200] * 16
    assert sorted(picked) == list(range(16))
    assert tr_lb.in_flight_snapshot() == [0] * 16
    assert tr_lb._peak_in_flight == 1


def test_double_startup_shutdown_rebuilds_sharded_pool_without_leaking():
    closed_clients: list[database._ShardedHTTPTransport] = []
    for _ in range(2):
        database.init_supabase_http_client()
        client = database._supabase_postgrest_http_client
        assert client is not None and not client.is_closed
        assert isinstance(client._transport, database._ShardedHTTPTransport)
        closed_clients.append(client._transport)
        database.close_supabase_http_client()
        assert client.is_closed
        assert client._transport._closed is True
    assert closed_clients[0] is not closed_clients[1]
    database.init_supabase_http_client()


def test_service_role_client_uses_the_explicit_transport():
    assert database.supabase_admin.postgrest.session is database._supabase_postgrest_http_client
    assert database.supabase_admin.options.httpx_client is None, (
        "the override must not replace Auth/Storage/Functions transports")


def test_close_releases_the_shared_transport(monkeypatch):
    close = Mock()
    monkeypatch.setattr(
        database,
        "_supabase_postgrest_http_client",
        Mock(close=close, is_closed=False),
    )
    database.close_supabase_http_client()
    close.assert_called_once_with()


def test_application_shutdown_closes_both_http_pools(monkeypatch):
    import main
    from routers import auth

    auth_close = Mock()

    async def close_auth():
        auth_close()

    db_close = Mock()
    monkeypatch.setattr(auth, "close_auth_http_client", close_auth)
    monkeypatch.setattr(database, "close_supabase_http_client", db_close)

    asyncio.run(main.shutdown_event())

    auth_close.assert_called_once_with()
    db_close.assert_called_once_with()


def test_shutdown_then_startup_rebuilds_a_usable_postgrest_pool(monkeypatch):
    import main
    from services import loop_monitor, provider_fixtures

    monkeypatch.setattr(provider_fixtures, "assert_fixture_mode_safe", Mock())
    monkeypatch.setattr(loop_monitor, "start", Mock())
    monkeypatch.setattr(main.settings, "USE_ASYNC_DB", False)
    monkeypatch.setattr(main.settings, "WRITING_REAPER_ENABLED", False)
    monkeypatch.setattr(main.settings, "RETAKE_REAPER_ENABLED", False)

    # The full suite contains TestClient lifespans that may already have run a
    # legitimate shutdown. Establish this test's own open starting state rather
    # than depending on collection/execution order.
    database.init_supabase_http_client()
    old = database._supabase_postgrest_http_client
    assert old is not None and not old.is_closed
    database.close_supabase_http_client()
    assert old.is_closed

    asyncio.run(main.startup_event())

    rebuilt = database._supabase_postgrest_http_client
    assert rebuilt is not None and rebuilt is not old and not rebuilt.is_closed
    # Building a real table request exercises Client.table -> rebound
    # PostgREST session without sending anything over the network.
    assert database.supabase_admin.table("error_logs") is not None
