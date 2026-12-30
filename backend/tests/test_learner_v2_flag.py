"""LEARNERCORE-0063 FR-072 / FR-073 / FR-074: the new learner UI flag.

learner_v2_enabled = runtime_flags('learner_v2_all')
                     OR (runtime_flags('learner_v2')
                         AND (users.feature_flags.learner_v2 is True
                              OR an online-course entitlement))

The online-course branch is BUYER-LEARNER-V2-ACCESS-1 (D-354).

Both runtime keys default off and deny on a lookup error. /auth/me returns the
field from both the sync and the USE_ASYNC_DB branch; the admin route writes
only users.feature_flags.learner_v2 and answers with the stored value.
"""

from __future__ import annotations

import asyncio
import itertools

import pytest
from sqlalchemy import text
from fastapi import HTTPException

from services import feature_flags, runtime_flags

COMBOS = list(itertools.product((False, True), repeat=3))  # all, per_user, switch


def _expected(all_on: bool, per_user: bool, switch: bool) -> bool:
    return all_on or (per_user and switch)


class _Res:
    def __init__(self, data):
        self.data = data


class _Q:
    """Minimal chain for runtime_flags / users reads and the users update."""

    def __init__(self, db, table):
        self.db, self.table, self.key, self.payload = db, table, None, None

    def select(self, *_a, **_k):
        return self

    def eq(self, _col, val):
        self.key = val
        return self

    def limit(self, _n):
        return self

    def order(self, *_a, **_k):
        return self

    def in_(self, _col, vals):
        self.key = list(vals)
        return self

    def update(self, payload):
        self.payload = payload
        return self

    def execute(self):
        if self.table in self.db.fail:
            raise RuntimeError("db down")
        self.db.calls.append((self.table, self.key, self.payload is not None))
        if self.table == "runtime_flags":
            row = self.db.flags.get(self.key)
            return _Res([] if row is None else [{"enabled": row}])
        if self.table == "users":
            user = self.db.users.get(self.key)
            if self.payload is not None:
                if user is not None:
                    user.update(self.payload)
                return _Res([])
            return _Res([] if user is None else [dict(user)])
        if self.table == "entitlements":
            return _Res([{"id": f"e-{i}", "user_id": self.key, "product_id": pid}
                         for i, pid in enumerate(self.db.owned.get(self.key, []))])
        if self.table == "course_products":
            return _Res([{"id": pid, "kind": self.db.products[pid]}
                         for pid in self.key if pid in self.db.products])
        raise AssertionError(self.table)


class _DB:
    def __init__(self, *, flags=None, users=None, fail=(), owned=None, products=None):
        self.flags = dict(flags or {})
        self.owned = {k: list(v) for k, v in (owned or {}).items()}
        self.products = dict(products or {"p-online": "online", "p-class": "class"})
        self.users = {k: dict(v) for k, v in (users or {}).items()}
        self.fail = set(fail)
        self.calls: list = []

    def table(self, name):
        return _Q(self, name)


@pytest.fixture(autouse=True)
def _cold_cache():
    runtime_flags.clear_cache()
    feature_flags.clear_buyer_cache()
    yield
    runtime_flags.clear_cache()
    feature_flags.clear_buyer_cache()


def _db_for(monkeypatch, all_on, per_user, switch, *, fail=(), owned=()):
    from services import entitlements

    db = _DB(
        flags={"learner_v2_all": all_on, "learner_v2": switch},
        users={"u-1": {"id": "u-1", "feature_flags": {"learner_v2": per_user}}},
        fail=fail,
        owned={"u-1": list(owned)},
    )
    monkeypatch.setattr(runtime_flags, "supabase_admin", db)
    monkeypatch.setattr(feature_flags, "supabase_admin", db)
    monkeypatch.setattr(entitlements, "supabase_admin", db)
    return db


async def _run(build):
    return build(feature_flags.supabase_admin).execute()


# ── feature_flags helpers ─────────────────────────────────────────────────────


@pytest.mark.parametrize("all_on,per_user,switch", COMBOS)
def test_sync_helper_matches_fr072(monkeypatch, all_on, per_user, switch):
    _db_for(monkeypatch, all_on, per_user, switch)
    assert feature_flags.is_learner_v2_enabled("u-1") is _expected(all_on, per_user, switch)


@pytest.mark.parametrize("all_on,per_user,switch", COMBOS)
def test_async_helper_matches_fr072(monkeypatch, all_on, per_user, switch):
    _db_for(monkeypatch, all_on, per_user, switch)
    got = asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run))
    assert got is _expected(all_on, per_user, switch)


@pytest.mark.parametrize("all_on,per_user,switch", COMBOS)
def test_per_user_value_passed_in_skips_the_users_read(monkeypatch, all_on, per_user, switch):
    db = _db_for(monkeypatch, all_on, not per_user, switch)  # row disagrees on purpose
    assert feature_flags.is_learner_v2_enabled("u-1", per_user=per_user) is _expected(
        all_on, per_user, switch)
    assert not any(t == "users" for t, *_ in db.calls)


def test_missing_runtime_rows_deny(monkeypatch):
    db = _db_for(monkeypatch, False, True, False)
    db.flags = {}
    assert feature_flags.is_learner_v2_enabled("u-1") is False
    assert asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run)) is False


def test_runtime_lookup_error_denies_even_for_an_opted_in_learner(monkeypatch):
    _db_for(monkeypatch, True, True, True, fail={"runtime_flags"})
    assert feature_flags.is_learner_v2_enabled("u-1") is False
    assert asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run)) is False


def test_users_lookup_error_denies(monkeypatch):
    _db_for(monkeypatch, False, True, True, fail={"users"})
    assert feature_flags.is_learner_v2_enabled("u-1") is False


def test_truthy_non_boolean_opt_in_is_not_enough(monkeypatch):
    db = _db_for(monkeypatch, False, True, True)
    db.users["u-1"]["feature_flags"] = {"learner_v2": "true"}
    assert feature_flags.is_learner_v2_enabled("u-1") is False


# ── BUYER-LEARNER-V2-ACCESS-1 (D-354): an online-course buyer is opted in ────


def _both(per_user=None):
    """(sync, async) answers for u-1 against the patched fake DB."""
    sync = feature_flags.is_learner_v2_enabled("u-1", per_user=per_user)
    feature_flags.clear_buyer_cache()
    got = asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run, per_user=per_user))
    return sync, got


def _entitlement_reads(db):
    return sum(1 for t, *_ in db.calls if t == "entitlements")


@pytest.mark.parametrize("per_user", (None, False))
def test_buyer_with_switch_on_gets_the_new_ui(monkeypatch, per_user):
    _db_for(monkeypatch, False, False, True, owned=["p-online"])
    assert _both(per_user) == (True, True)


@pytest.mark.parametrize("per_user", (None, False))
def test_buyer_with_switch_off_stays_on_the_old_ui_without_reading_entitlements(
        monkeypatch, per_user):
    db = _db_for(monkeypatch, False, False, False, owned=["p-online"])
    assert _both(per_user) == (False, False)
    assert _entitlement_reads(db) == 0
    assert not any(t == "users" for t, *_ in db.calls)  # switch is read first


@pytest.mark.parametrize("owned", ([], ["p-class"]))
def test_class_learner_who_never_bought_online_is_unchanged(monkeypatch, owned):
    _db_for(monkeypatch, False, False, True, owned=owned)
    assert _both() == (False, False)
    _db_for(monkeypatch, False, True, True, owned=owned)  # opted-in class learner
    assert _both() == (True, True)


def test_class_learner_who_also_bought_is_on_without_an_entitlement_read(monkeypatch):
    db = _db_for(monkeypatch, False, True, True, owned=["p-class", "p-online"])
    assert _both() == (True, True)
    assert _entitlement_reads(db) == 0
    feature_flags.clear_buyer_cache()
    db = _db_for(monkeypatch, False, False, True, owned=["p-class", "p-online"])
    assert _both() == (True, True)


@pytest.mark.parametrize("table", ("entitlements", "course_products"))
def test_entitlement_read_error_denies_and_is_not_cached(monkeypatch, table):
    db = _db_for(monkeypatch, False, False, True, owned=["p-online"], fail={table})
    assert _both() == (False, False)  # no raise
    db.fail.clear()
    # The failure was not cached: the next request reads again and opens.
    assert feature_flags.is_learner_v2_enabled("u-1") is True
    assert asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run)) is True


def test_buyer_yes_is_cached_for_sixty_seconds(monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(feature_flags.time, "monotonic", lambda: now[0])
    db = _db_for(monkeypatch, False, False, True, owned=["p-online"])
    assert feature_flags.is_learner_v2_enabled("u-1") is True
    reads = _entitlement_reads(db)
    assert reads == 1
    now[0] += 59
    assert feature_flags.is_learner_v2_enabled("u-1") is True
    assert asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run)) is True
    assert _entitlement_reads(db) == reads  # both answered from the cache
    now[0] += 1.5  # past 60 s
    assert asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run)) is True
    assert _entitlement_reads(db) == reads + 1


def test_not_a_buyer_is_never_cached_so_a_confirmed_order_counts_at_once(monkeypatch):
    """D-354 HOLD: a no read before the order was confirmed (order page,
    /auth/me, check-active) must not survive the confirmation, or the first
    "Bắt đầu học" click lands on /course/assigned."""
    now = [1000.0]
    monkeypatch.setattr(feature_flags.time, "monotonic", lambda: now[0])
    db = _db_for(monkeypatch, False, False, True, owned=[])
    assert feature_flags.is_learner_v2_enabled("u-1") is False
    assert asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run)) is False
    assert _entitlement_reads(db) == 2  # each no is a fresh read
    db.owned["u-1"] = ["p-online"]  # order confirmed; no time passes
    assert asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run)) is True
    assert feature_flags.is_learner_v2_enabled("u-1") is True
    assert _entitlement_reads(db) == 3  # the yes is now cached


def _route_users(monkeypatch, db, *, is_active):
    from config import settings
    from routers import auth as auth_module
    from services import activation_gate

    db.users["u-1"].update({"email": "u1@example.test", "is_active": is_active})

    async def _user(_authorization):
        return {"id": "u-1"}

    async def _aexecute(build, **_k):
        return build(db).execute()

    monkeypatch.setattr(settings, "USE_ASYNC_DB", False)
    monkeypatch.setattr(auth_module, "get_supabase_user", _user)
    monkeypatch.setattr(auth_module, "aexecute", _aexecute)
    monkeypatch.setattr(activation_gate, "supabase_admin", db)
    return auth_module, activation_gate


@pytest.mark.parametrize("owned,expected", ((["p-online"], True), ([], False)))
def test_check_active_reports_learner_v2_for_a_buyer(monkeypatch, owned, expected):
    db = _db_for(monkeypatch, False, False, True, owned=owned)
    auth_module, _ = _route_users(monkeypatch, db, is_active=True)
    out = asyncio.run(auth_module.check_active(authorization="Bearer x"))
    assert out == {"is_active": True, "suspended": False, "learner_v2_enabled": expected}


def test_check_active_buyer_with_switch_off_is_false(monkeypatch):
    db = _db_for(monkeypatch, False, False, False, owned=["p-online"])
    auth_module, _ = _route_users(monkeypatch, db, is_active=True)
    out = asyncio.run(auth_module.check_active(authorization="Bearer x"))
    assert out["learner_v2_enabled"] is False


def test_inactive_buyer_is_let_into_the_open_routes_instead_of_403(monkeypatch, live_activation_gate):
    """Chosen behaviour (D-354): an account with online access whose is_active
    is off gets ``inactive_open`` on the FR-094 routes (/home, /start, /account,
    /profile, /help), like an opted-in learner, instead of the 403."""
    db = _db_for(monkeypatch, False, False, True, owned=["p-online"])
    auth_module, activation_gate = _route_users(monkeypatch, db, is_active=False)
    assert asyncio.run(activation_gate.aopen_learner_status("u-1")) == activation_gate.OPEN_INACTIVE
    out = asyncio.run(auth_module.check_active(authorization="Bearer x"))
    assert out == {"is_active": False, "suspended": False, "learner_v2_enabled": True}

    feature_flags.clear_buyer_cache()
    db.owned["u-1"] = []  # the same inactive account without a purchase
    with pytest.raises(HTTPException) as exc:
        asyncio.run(activation_gate.aopen_learner_status("u-1"))
    assert exc.value.status_code == 403


# ── /auth/me, both DB branches ────────────────────────────────────────────────


@pytest.mark.parametrize("use_async", (False, True))
@pytest.mark.parametrize("all_on,per_user,switch", COMBOS)
def test_auth_me_field_in_both_branches(monkeypatch, use_async, all_on, per_user, switch):
    from config import settings
    from routers import auth as auth_module

    db = _db_for(monkeypatch, all_on, per_user, switch)
    monkeypatch.setattr(settings, "USE_ASYNC_DB", use_async)
    if use_async:
        async def _aexecute(build, **_k):
            return build(db).execute()
        monkeypatch.setattr(auth_module, "aexecute", _aexecute)
        got = asyncio.run(feature_flags.ais_learner_v2_enabled(
            "u-1", run=_aexecute, per_user=per_user))
    else:
        got = auth_module._me_sync_learner_v2("u-1", per_user)
    assert got is _expected(all_on, per_user, switch)


def test_auth_me_response_model_defaults_to_false():
    from models.auth import AuthMeResponse

    assert AuthMeResponse.model_fields["learner_v2_enabled"].default is False


# ── POST /admin/users/{user_id}/learner-v2-flag ───────────────────────────────


U1 = "00000000-0000-4000-8000-000000000001"


class _FakeEngine:
    """Applies the route's UPDATE the way Postgres would: jsonb_set on one key."""

    def __init__(self, users=None, fail=False):
        self.users = users or {}
        self.fail = fail
        self.statements = []

    def begin(self):
        engine = self

        class _Conn:
            async def __aenter__(self):
                if engine.fail:
                    raise RuntimeError("db down: password=secret")
                return self

            async def __aexit__(self, *_exc):
                return False

            async def execute(self, statement, params):
                engine.statements.append((str(statement), dict(params)))
                row = engine.users.get(params["user_id"])

                class _Result:
                    def first(self_inner):
                        if row is None:
                            return None
                        flags = dict(row.get("feature_flags") or {})
                        flags["learner_v2"] = params["enabled"]
                        row["feature_flags"] = flags
                        return (flags,)
                return _Result()
        return _Conn()


def _admin_route(monkeypatch, engine, *, admin=True):
    from routers import admin_flags

    async def _fake_admin(_authorization):
        if not admin:
            raise HTTPException(403, "Admin only")
        return {"id": "admin-1"}

    monkeypatch.setattr(admin_flags, "require_admin", _fake_admin)
    monkeypatch.setattr(admin_flags, "_db_engine", engine)

    class _NoPostgrest:
        def table(self, name):
            raise AssertionError(f"the flag route must not read-modify-write via PostgREST ({name})")

    monkeypatch.setattr(admin_flags, "supabase_admin", _NoPostgrest())
    return admin_flags


@pytest.mark.parametrize("enabled", (True, False))
def test_admin_sets_flag_and_returns_stored_value(monkeypatch, enabled):
    engine = _FakeEngine(users={U1: {"feature_flags": {"vocab_enabled": True, "learner_v2": not enabled}}})
    admin_flags = _admin_route(monkeypatch, engine)
    out = asyncio.run(admin_flags.admin_set_learner_v2_flag(
        U1, admin_flags.LearnerV2FlagPayload(enabled=enabled), authorization="Bearer x"))
    assert out == {"user_id": U1, "learner_v2": enabled}
    assert engine.users[U1]["feature_flags"] == {"vocab_enabled": True, "learner_v2": enabled}
    # One statement, no read before the write.
    assert len(engine.statements) == 1
    assert engine.statements[0][1] == {"enabled": enabled, "user_id": U1}


def test_admin_flag_sql_touches_only_the_learner_v2_key():
    from routers import admin_flags

    sql = " ".join(str(admin_flags._SET_LEARNER_V2_SQL).split())
    assert "jsonb_set(COALESCE(feature_flags, '{}'::jsonb), '{learner_v2}'," in sql
    assert "WHERE id = CAST(:user_id AS uuid)" in sql and "RETURNING feature_flags" in sql
    assert sql.count("feature_flags =") == 1


def test_admin_flag_answer_comes_from_the_stored_row(monkeypatch):
    engine = _FakeEngine(users={U1: {"feature_flags": {}}})
    admin_flags = _admin_route(monkeypatch, engine)

    async def _stored_false(_uid, _enabled):  # write lost: the stored row says false
        return {"learner_v2": False}

    monkeypatch.setattr(admin_flags, "_set_learner_v2", _stored_false)
    out = asyncio.run(admin_flags.admin_set_learner_v2_flag(
        U1, admin_flags.LearnerV2FlagPayload(enabled=True), authorization="Bearer x"))
    assert out == {"user_id": U1, "learner_v2": False}


def test_admin_flag_rejects_non_admin(monkeypatch):
    engine = _FakeEngine(users={U1: {"feature_flags": {}}})
    admin_flags = _admin_route(monkeypatch, engine, admin=False)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_flags.admin_set_learner_v2_flag(
            U1, admin_flags.LearnerV2FlagPayload(enabled=True), authorization="Bearer x"))
    assert exc.value.status_code == 403
    assert engine.statements == []


@pytest.mark.parametrize("user_id", ("nope", "00000000-0000-4000-8000-0000000000ff"))
def test_admin_flag_unknown_user_is_404(monkeypatch, user_id):
    admin_flags = _admin_route(monkeypatch, _FakeEngine())
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_flags.admin_set_learner_v2_flag(
            user_id, admin_flags.LearnerV2FlagPayload(enabled=True), authorization="Bearer x"))
    assert exc.value.status_code == 404


@pytest.mark.parametrize("engine", (_FakeEngine(fail=True), None))
def test_admin_flag_db_error_is_503_without_driver_text(monkeypatch, engine):
    admin_flags = _admin_route(monkeypatch, engine)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(admin_flags.admin_set_learner_v2_flag(
            U1, admin_flags.LearnerV2FlagPayload(enabled=True), authorization="Bearer x"))
    assert exc.value.status_code == 503
    assert "db down" not in str(exc.value.detail) and "secret" not in str(exc.value.detail)


def test_admin_flag_sql_keeps_a_concurrent_key_on_real_postgres():
    """The UPDATE against a real database (skipped unless one is configured):
    a key written between the admin's page load and the click survives."""
    import os

    url = os.environ.get("LEARNER_V2_FLAG_TEST_DATABASE_URL")
    if not url:
        pytest.skip("LEARNER_V2_FLAG_TEST_DATABASE_URL is not configured")
    from sqlalchemy.ext.asyncio import create_async_engine
    from routers import admin_flags

    async def _run():
        engine = create_async_engine(url)
        try:
            async with engine.begin() as conn:
                await conn.execute(text("CREATE SCHEMA IF NOT EXISTS lv2_test"))
                await conn.execute(text("DROP TABLE IF EXISTS lv2_test.users"))
                await conn.execute(text("CREATE TABLE lv2_test.users (id uuid PRIMARY KEY, feature_flags jsonb)"))
                await conn.execute(text("INSERT INTO lv2_test.users VALUES (CAST(:id AS uuid), NULL)"), {"id": U1})
                # The concurrent writer lands first.
                await conn.execute(text(
                    "UPDATE lv2_test.users SET feature_flags = '{\"vocab_curated_enabled\": true}'"))
            sql = text(str(admin_flags._SET_LEARNER_V2_SQL).replace("public.users", "lv2_test.users"))
            async with engine.begin() as conn:
                row = (await conn.execute(sql, {"enabled": True, "user_id": U1})).first()
                await conn.execute(text("DROP SCHEMA lv2_test CASCADE"))
            return row[0]
        finally:
            await engine.dispose()

    assert asyncio.run(_run()) == {"vocab_curated_enabled": True, "learner_v2": True}


# ── FLAG-LAST-KNOWN-1 (1306 PR 2, D-1728) ────────────────────────────────────


@pytest.mark.parametrize("mode", ("sync", "async"))
@pytest.mark.parametrize("flag_key", ("learner_v2_all", "learner_v2"))
def test_learner_v2_runtime_flags_hold_last_known_for_600s(monkeypatch, mode, flag_key):
    t = [7000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    all_on = flag_key == "learner_v2_all"
    switch_on = flag_key == "learner_v2"
    db = _db_for(monkeypatch, all_on, True, switch_on)

    def _check():
        if mode == "sync":
            return feature_flags.is_learner_v2_enabled("u-1")
        return asyncio.run(feature_flags.ais_learner_v2_enabled("u-1", run=_run))

    # Warm the runtime flag cache while DB is healthy.
    assert _check() is True

    # Outage within 600s keeps the last-known True value for the runtime flag.
    db.fail.add("runtime_flags")
    t[0] += 120.0
    assert _check() is True

    # Past 600s, runtime_flags falls back to False (deny).
    t[0] += 500.0  # age = 620s > 600s
    assert _check() is False


def test_learner_v2_per_user_and_buyer_remain_fail_closed(monkeypatch):
    t = [8000.0]
    monkeypatch.setattr(runtime_flags.time, "monotonic", lambda: t[0])
    db = _db_for(monkeypatch, False, True, True)
    assert feature_flags.is_learner_v2_enabled("u-1") is True

    # Even with runtime_flags warm and healthy, users.feature_flags error still denies.
    db.fail.add("users")
    assert feature_flags.is_learner_v2_enabled("u-1") is False

    # Same for buyer entitlement read error (no last-known fallback).
    db.fail.clear()
    db.users["u-1"]["feature_flags"] = {"learner_v2": False}
    db.owned["u-1"] = ["p-online"]
    db.fail.add("entitlements")
    assert feature_flags.is_learner_v2_enabled("u-1") is False
