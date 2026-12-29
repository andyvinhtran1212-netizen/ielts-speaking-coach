"""Runtime kill-switch flags (ADR-010 / FE migration plan B37).

Pins the mechanism the mutation-pilot checklist depends on:
  * missing row / lookup error -> caller default (fail-open, NOT cached)
  * stored value wins and is cached for the TTL window
  * set_flag invalidates the cache entry (flip visible immediately in-process)
  * require_flag() dependency raises 503 feature_disabled when off
  * admin router validates the key shape
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from services import runtime_flags


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, store, name, fail=False):
        self._store = store
        self._name = name
        self._fail = fail
        self._eq_key = None

    def select(self, *_a, **_k):
        return self

    def eq(self, _col, val):
        self._eq_key = val
        return self

    def limit(self, _n):
        return self

    def order(self, *_a, **_k):
        return self

    def upsert(self, row):
        self._upsert_row = row
        return self

    def execute(self):
        if self._fail:
            raise RuntimeError("boom")
        if hasattr(self, "_upsert_row"):
            self._store[self._upsert_row["key"]] = self._upsert_row
            return _Result([self._upsert_row])
        if self._eq_key is not None:
            row = self._store.get(self._eq_key)
            return _Result([row] if row else [])
        return _Result(list(self._store.values()))


class _FakeSupabase:
    def __init__(self, fail=False):
        self.rows: dict[str, dict] = {}
        self.fail = fail

    def table(self, name):
        return _Query(self.rows, name, fail=self.fail)


@pytest.fixture(autouse=True)
def _clean_cache():
    runtime_flags.clear_cache()
    yield
    runtime_flags.clear_cache()


def test_missing_row_returns_default(monkeypatch):
    monkeypatch.setattr(runtime_flags, "supabase_admin", _FakeSupabase())
    assert runtime_flags.is_enabled("nope") is True
    assert runtime_flags.is_enabled("nope", default=False) is False


def test_stored_value_wins_and_is_cached(monkeypatch):
    fake = _FakeSupabase()
    fake.rows["writing_submit"] = {"key": "writing_submit", "enabled": False}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    assert runtime_flags.is_enabled("writing_submit") is False
    # Mutate the backing store WITHOUT invalidating: cache must still answer.
    fake.rows["writing_submit"]["enabled"] = True
    assert runtime_flags.is_enabled("writing_submit") is False
    # After invalidation the new value is visible.
    runtime_flags.clear_cache()
    assert runtime_flags.is_enabled("writing_submit") is True


def test_ttl_expiry_refetches(monkeypatch):
    fake = _FakeSupabase()
    fake.rows["k"] = {"key": "k", "enabled": False}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    t = [1000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    assert runtime_flags.is_enabled("k") is False
    fake.rows["k"]["enabled"] = True
    t[0] += runtime_flags._TTL_SECONDS + 1
    assert runtime_flags.is_enabled("k") is True


def test_lookup_error_returns_default_and_is_not_cached(monkeypatch):
    fake = _FakeSupabase(fail=True)
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)
    assert runtime_flags.is_enabled("k", default=True) is True

    # Backend recovers -> the very next call must see the real row (no
    # negative caching of errors).
    fake.fail = False
    fake.rows["k"] = {"key": "k", "enabled": False}
    assert runtime_flags.is_enabled("k") is False


def test_set_flag_upserts_and_invalidates(monkeypatch):
    fake = _FakeSupabase()
    fake.rows["k"] = {"key": "k", "enabled": True}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    assert runtime_flags.is_enabled("k") is True          # primes the cache
    stored = runtime_flags.set_flag("k", False, note="drill", updated_by="u1")
    assert stored["enabled"] is False
    assert runtime_flags.is_enabled("k") is False         # cache was invalidated


def test_require_flag_dependency(monkeypatch):
    fake = _FakeSupabase()
    fake.rows["mut"] = {"key": "mut", "enabled": False}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    guard = runtime_flags.require_flag("mut")
    with pytest.raises(HTTPException) as exc:
        guard()
    assert exc.value.status_code == 503
    assert exc.value.detail["error_code"] == "feature_disabled"

    # The central 5xx sanitizer (services/errors.py safe_detail) only passes
    # dict details through when they carry `error_code` — this is what keeps
    # the kill-switch contract visible to clients on the REAL app (proven
    # live: with `code` the body was replaced by the generic internal_error).
    from services.errors import safe_detail
    assert safe_detail(503, exc.value.detail) is exc.value.detail

    fake.rows["mut"]["enabled"] = True
    runtime_flags.clear_cache()
    guard()  # enabled -> no raise


@pytest.mark.asyncio
async def test_admin_router_rejects_bad_key(monkeypatch):
    from routers import admin_flags

    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(admin_flags, "require_admin", _fake_admin)
    with pytest.raises(HTTPException) as exc:
        await admin_flags.patch_flag(
            "BAD KEY!", admin_flags.FlagUpdate(enabled=False), authorization="Bearer x",
        )
    assert exc.value.status_code == 422


@pytest.mark.asyncio
async def test_admin_router_flips_flag(monkeypatch):
    from routers import admin_flags

    fake = _FakeSupabase()
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    async def _fake_admin(_auth):
        return {"id": "admin-1"}

    monkeypatch.setattr(admin_flags, "require_admin", _fake_admin)
    out = await admin_flags.patch_flag(
        "writing_submit", admin_flags.FlagUpdate(enabled=False, note="drill"),
        authorization="Bearer x",
    )
    assert out["flag"]["enabled"] is False
    assert runtime_flags.is_enabled("writing_submit") is False


# ── FLAG-LAST-KNOWN-1 (1306, D-1728) ─────────────────────────────────────────


class _CountingSupabase(_FakeSupabase):
    def __init__(self, fail=False):
        super().__init__(fail=fail)
        self.read_calls = 0

    def table(self, name):
        parent = self

        class _CountingQuery(_Query):
            def execute(self):
                if not hasattr(self, "_upsert_row"):
                    parent.read_calls += 1
                return super().execute()

        return _CountingQuery(self.rows, name, fail=self.fail)


def _make_arun(fake):
    async def _run(build):
        return build(fake).execute()

    return _run


@pytest.mark.parametrize("mode", ("sync", "async"))
@pytest.mark.parametrize(
    "seed,advance,default,on_error,expected",
    [
        (True, 30.0, False, False, True),     # previously on -> stays on
        (False, 30.0, True, True, False),     # previously off -> stays off
        ("skip", 0.0, True, False, False),    # never read -> on_error fallback
        (True, 601.0, False, False, False),   # past 600s -> on_error fallback
        (None, 30.0, True, False, True),      # missing row remembered as no-row
    ],
)
def test_last_known_matrix_sync_and_async(monkeypatch, caplog, mode, seed, advance, default, on_error, expected):
    import asyncio

    t = [1000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    if seed is True or seed is False:
        fake.rows["k"] = {"key": "k", "enabled": seed}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)
    arun = _make_arun(fake)

    def _call():
        if mode == "sync":
            return runtime_flags.is_enabled("k", default=default, on_error=on_error, last_known_for=600.0)
        return asyncio.run(
            runtime_flags.ais_enabled("k", default=default, run=arun, on_error=on_error, last_known_for=600.0)
        )

    if seed != "skip":
        first = _call()
        assert first is (default if seed is None else seed)

    fake.fail = True
    t[0] += advance
    caplog.clear()
    with caplog.at_level("WARNING", logger="services.runtime_flags"):
        got = _call()
    assert got is expected
    assert any("lookup failed" in rec.message for rec in caplog.records)

    if seed == "skip":
        # Never store the fallback (on_error=False) as last-known.
        assert "k" not in runtime_flags._last_known


@pytest.mark.parametrize("mode", ("sync", "async"))
def test_outage_backoff_reads_once_across_20_requests_in_5s(monkeypatch, mode):
    import asyncio

    t = [2000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    fake.rows["k"] = {"key": "k", "enabled": True}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)
    arun = _make_arun(fake)

    def _call():
        if mode == "sync":
            return runtime_flags.is_enabled("k", default=False, on_error=False, last_known_for=600.0)
        return asyncio.run(
            runtime_flags.ais_enabled("k", default=False, run=arun, on_error=False, last_known_for=600.0)
        )

    assert _call() is True
    assert fake.read_calls == 1

    # Advance past 15s TTL and trigger outage.
    fake.fail = True
    t[0] += 20.0
    results = []
    for i in range(20):
        t[0] += 0.2  # total 4.0s < 5.0s backoff
        results.append(_call())
    assert results == [True] * 20
    assert fake.read_calls == 2  # 1 initial healthy + 1 failed read inside 5s

    # Past 5s backoff, next request retries the store once.
    t[0] += 2.0
    assert _call() is True
    assert fake.read_calls == 3


def test_healthy_db_flip_off_still_takes_effect_after_15s(monkeypatch):
    t = [3000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    fake.rows["k"] = {"key": "k", "enabled": True}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    assert runtime_flags.is_enabled("k", default=False, on_error=False, last_known_for=600.0) is True
    fake.rows["k"]["enabled"] = False
    t[0] += runtime_flags._TTL_SECONDS + 0.1
    assert runtime_flags.is_enabled("k", default=False, on_error=False, last_known_for=600.0) is False


def test_stale_sync_read_finishing_after_set_flag_does_not_overwrite_last_known(monkeypatch):
    import threading

    t = [4000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    fake.rows["k"] = {"key": "k", "enabled": True}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    entered = threading.Event()
    release = threading.Event()
    real_query = runtime_flags._flag_query

    def _blocking_query(key):
        def _build(db):
            q = real_query(key)(db)
            real_exec = q.execute

            def _exec():
                res = real_exec()  # snapshot True before set_flag mutates the store
                entered.set()
                release.wait(timeout=5)
                return res

            q.execute = _exec
            return q

        return _build

    monkeypatch.setattr(runtime_flags, "_flag_query", _blocking_query)
    out = []
    worker = threading.Thread(
        target=lambda: out.append(
            runtime_flags.is_enabled("k", default=False, on_error=False, last_known_for=600.0)
        )
    )
    worker.start()
    assert entered.wait(timeout=5)

    # Write flips flag to False while the read is still in flight.
    runtime_flags.set_flag("k", False)
    release.set()
    worker.join(timeout=5)
    assert out == [True]
    # Neither _cache nor _last_known was poisoned by the stale True read.
    assert "k" not in runtime_flags._cache
    assert runtime_flags._last_known["k"][0] is False

    # Even if DB now goes down, the written False value survives.
    fake.fail = True
    monkeypatch.setattr(runtime_flags, "_flag_query", real_query)
    assert runtime_flags.is_enabled("k", default=True, on_error=True, last_known_for=600.0) is False


def test_stale_async_read_finishing_after_set_flag_does_not_overwrite_last_known(monkeypatch):
    import asyncio

    t = [4500.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    fake.rows["k"] = {"key": "k", "enabled": True}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    async def _scenario():
        entered = asyncio.Event()
        release = asyncio.Event()

        async def _slow_run(build):
            res = build(fake).execute()  # reads True before set_flag
            entered.set()
            await release.wait()
            return res

        task = asyncio.create_task(
            runtime_flags.ais_enabled("k", default=False, run=_slow_run, on_error=False, last_known_for=600.0)
        )
        await entered.wait()
        runtime_flags.set_flag("k", False)
        release.set()
        got = await task
        assert got is True
        assert "k" not in runtime_flags._cache
        assert runtime_flags._last_known["k"][0] is False

    asyncio.run(_scenario())


def test_stale_read_error_after_set_flag_does_not_install_backoff(monkeypatch):
    import asyncio

    t = [4800.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    fake.rows["k"] = {"key": "k", "enabled": False}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    async def _scenario():
        entered = asyncio.Event()
        release = asyncio.Event()

        async def _failing_run(_build):
            entered.set()
            await release.wait()
            raise RuntimeError("late timeout")

        task = asyncio.create_task(
            runtime_flags.ais_enabled("k", default=False, run=_failing_run, on_error=False, last_known_for=600.0)
        )
        await entered.wait()
        runtime_flags.set_flag("k", True)
        release.set()
        await task
        assert "k" not in runtime_flags._error_until
        assert runtime_flags._last_known["k"][0] is True

    asyncio.run(_scenario())


def test_set_flag_failure_does_not_update_last_known(monkeypatch):
    fake = _CountingSupabase()
    fake.rows["k"] = {"key": "k", "enabled": True}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    assert runtime_flags.is_enabled("k", default=False, on_error=False, last_known_for=600.0) is True
    fake.fail = True
    with pytest.raises(RuntimeError, match="boom"):
        runtime_flags.set_flag("k", False)
    assert runtime_flags._last_known["k"][0] is True


def test_callers_without_last_known_for_and_strict_are_unchanged(monkeypatch):
    t = [5000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    fake.rows["k"] = {"key": "k", "enabled": True}
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    assert runtime_flags.is_enabled("k", default=False, on_error=False, last_known_for=600.0) is True
    t[0] += 20.0
    fake.fail = True

    # Caller with last_known_for gets last-known True and installs 5s backoff.
    assert runtime_flags.is_enabled("k", default=False, on_error=False, last_known_for=600.0) is True
    assert fake.read_calls == 2
    assert runtime_flags._cache["k"][1] == 5015.0  # expired entry untouched
    assert "k" in runtime_flags._last_known
    assert "k" in runtime_flags._error_until

    # Caller WITHOUT last_known_for ignores both _last_known and _error_until.
    assert runtime_flags.is_enabled("k", default=False, on_error=False) is False
    assert fake.read_calls == 3

    # is_enabled_strict ignores both _last_known and _error_until and still raises.
    with pytest.raises(runtime_flags.FlagLookupError):
        runtime_flags.is_enabled_strict("k", default=False)
    assert fake.read_calls == 4

    # clear_cache clears all three dicts.
    runtime_flags.clear_cache()
    assert runtime_flags._cache == {}
    assert runtime_flags._last_known == {}
    assert runtime_flags._error_until == {}


def test_maintenance_guard_holds_last_known_for_600s(monkeypatch):
    from services import maintenance_guard

    t = [6000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    fake.rows[maintenance_guard.MAINTENANCE_FLAG] = {
        "key": maintenance_guard.MAINTENANCE_FLAG,
        "enabled": True,
    }
    monkeypatch.setattr(runtime_flags, "supabase_admin", fake)

    assert maintenance_guard.in_maintenance() is True
    fake.fail = True
    t[0] += 120.0
    assert maintenance_guard.in_maintenance() is True
    t[0] += 500.0  # age = 620s > 600s
    assert maintenance_guard.in_maintenance() is False


@pytest.mark.parametrize("mode", ("sync", "async"))
@pytest.mark.parametrize("extra", ({}, {"last_known_for": 600.0}))
def test_slow_read_does_not_stretch_the_ttl(monkeypatch, mode, extra):
    """The row flips right after a 12 s read snapshots it: "off" must still win
    15 s after that read started, for callers with and without last_known_for."""
    import asyncio

    t = [9000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    fake = _CountingSupabase()
    fake.rows["k"] = {"key": "k", "enabled": True}

    class _SlowOnce:
        def table(self, name):
            q = fake.table(name)
            real = q.execute

            def _exec():
                res = SimpleNamespace(data=[dict(r) for r in real().data])
                if fake.read_calls == 1:
                    t[0] += 12.0
                    fake.rows["k"]["enabled"] = False
                return res

            q.execute = _exec
            return q

    slow = _SlowOnce()
    monkeypatch.setattr(runtime_flags, "supabase_admin", slow)

    def _call():
        if mode == "sync":
            return runtime_flags.is_enabled("k", default=False, on_error=False, **extra)
        return asyncio.run(runtime_flags.ais_enabled(
            "k", default=False, run=_make_arun(slow), on_error=False, **extra))

    assert _call() is True
    t[0] = 9000.0 + runtime_flags._TTL_SECONDS + 0.1
    assert _call() is False


def test_older_slow_read_does_not_replace_a_newer_last_known(monkeypatch):
    """Flag switched off by SQL: a read that started before the switch and lands
    after a newer one must not come back as last-known during an outage."""
    import asyncio

    t = [9500.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])

    async def _scenario():
        release = asyncio.Event()

        async def _old(_build):
            await release.wait()
            return SimpleNamespace(data=[{"enabled": True}])

        async def _new(_build):
            return SimpleNamespace(data=[{"enabled": False}])

        async def _down(_build):
            raise RuntimeError("down")

        async def _read(run):
            return await runtime_flags.ais_enabled(
                "k", default=False, run=run, on_error=False, last_known_for=600.0)

        old = asyncio.create_task(_read(_old))
        await asyncio.sleep(0)
        t[0] += 2.0
        assert await _read(_new) is False
        release.set()
        await old
        t[0] += 60.0
        assert await _read(_down) is False

    asyncio.run(_scenario())
