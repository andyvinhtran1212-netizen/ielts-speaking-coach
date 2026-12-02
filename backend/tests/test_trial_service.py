"""0047 FR-020: GET /api/trial/status ordering and shapes; cap_reason."""
import pytest
from fastapi import FastAPI, HTTPException
from starlette.testclient import TestClient

from routers import trial as R
from services import trial_service as T

AUTH = {"id": "u1", "email": "a@x.com", "email_confirmed_at": "t", "app_metadata": {"provider": "google"}}


@pytest.fixture
def client(monkeypatch):
    calls = {"db": 0}

    async def user(authorization):
        if not authorization:
            raise HTTPException(401, "no")
        return AUTH

    async def sel(_):
        calls["db"] += 1
        return {"role": "user", "is_active": False, "first_activated_at": None, "suspended_at": None}

    async def live(env=None):
        calls["db"] += 1
        return True, None

    async def inert(env=None):
        return None

    async def hit(user_id, env=None, now=None):
        calls["hit"] = calls.get("hit", 0) + 1

    async def elig(*_):
        calls["db"] += 1
        return True

    monkeypatch.setattr(R, "get_supabase_user", user)
    async def susp(_):
        calls["db"] += 1
        return False

    monkeypatch.setattr(T, "_select_user", sel)
    monkeypatch.setattr(T, "select_suspended", susp)
    monkeypatch.setattr(T, "closed_without_schema", inert)
    monkeypatch.setattr(T, "live_state", live)
    monkeypatch.setattr(T, "read_hit", hit)
    monkeypatch.setattr(T, "is_trial_eligible", elig)
    monkeypatch.delenv("TRIAL_KILL_SWITCH", raising=False)
    monkeypatch.delenv("AI_KILL_SWITCH", raising=False)
    app = FastAPI()
    app.include_router(R.router)
    c = TestClient(app)
    c.calls = calls
    return c


H = {"authorization": "Bearer x"}


def test_kill_switch_is_constant_before_jwt_and_touches_no_db(client, monkeypatch):
    monkeypatch.setenv("TRIAL_KILL_SWITCH", "garbage")
    for headers in ({}, H):
        r = client.get("/api/trial/status", headers=headers)
        assert r.status_code == 200 and r.json() == {"open": False, "reason": "paused"}
    assert client.calls["db"] == 0


def test_no_jwt_is_401_even_when_flag_off(client):
    assert client.get("/api/trial/status").status_code == 401


def test_open_and_eligible(client):
    r = client.get("/api/trial/status", headers=H)
    assert r.status_code == 200 and r.json() == {"open": True, "eligible": True}


@pytest.mark.parametrize("reason", ["disabled", "daily_cap", "total_cap", "paused"])
def test_closed_states_are_200_not_404_503(client, monkeypatch, reason):
    async def inert(env=None):
        return False, reason if reason in ("disabled", "paused") else None

    async def live(env=None):
        return False, reason
    if reason in ("disabled", "paused"):
        monkeypatch.setattr(T, "closed_without_schema", inert)
    else:
        monkeypatch.setattr(T, "live_state", live)
    body = client.get("/api/trial/status", headers=H).json()
    assert body["open"] is False and body["reason"] == reason
    assert ("reopens_at" in body) == (reason == "daily_cap")


def test_not_eligible_is_200_false_and_suspended_is_403(client, monkeypatch):
    async def no(*_):
        return False
    monkeypatch.setattr(T, "is_trial_eligible", no)
    assert client.get("/api/trial/status", headers=H).json()["eligible"] is False

    async def sus(_):
        return True
    monkeypatch.setattr(T, "select_suspended", sus)
    assert client.get("/api/trial/status", headers=H).status_code == 403


def test_read_failure_is_503_trial_unavailable(client, monkeypatch):
    async def bad(_):
        raise T.TrialUnavailable("x")
    monkeypatch.setattr(T, "select_suspended", bad)
    r = client.get("/api/trial/status", headers=H)
    assert r.status_code == 503 and r.json()["detail"] == "trial_unavailable"


LIM = {"day_cap_anthropic": 5, "day_cap_openai": 2, "day_cap_total": 7,
       "total_cap_anthropic": 150, "total_cap_openai": 60, "total_cap_total": 210}


def test_cap_reason():
    row = lambda d, p, v: {"vn_day": d, "provider": p, "spent_usd": v}  # noqa: E731
    assert T.cap_reason([], LIM, "2026-12-01") is None
    assert T.cap_reason([row("2026-12-01", "anthropic", "4.9999")], LIM, "2026-12-01") is None
    assert T.cap_reason([row("2026-12-01", "anthropic", "5.0000")], LIM, "2026-12-01") == "daily_cap"
    assert T.cap_reason([row("2026-11-30", "anthropic", "5.0000")], LIM, "2026-12-01") is None  # yesterday
    assert T.cap_reason([row("2026-12-01", "anthropic", "4"), row("2026-12-01", "openai", "1.9"),
                         row("2026-12-01", "openai", "1.1")], LIM, "2026-12-01") == "daily_cap"
    assert T.cap_reason([row(f"2026-11-{d:02d}", "anthropic", "5") for d in range(1, 31)],
                        LIM, "2026-12-01") == "total_cap"


# ── reserve / settle wrappers ───────────────────────────────────────────────
import asyncio  # noqa: E402

from tests.test_trial_open import ENV_OK  # noqa: E402

KEY = "3f2b8c1e-9d4a-4b6f-8a1c-0e5d7f9a1b2c"


def _run(coro):
    return asyncio.run(coro)


def test_reserve_grants_and_passes_limits(monkeypatch):
    seen = {}

    async def rpc(name, params):
        seen.update(name=name, **params)
        return {"granted": True, "reason": "ok", "reservation_id": "r1"}
    monkeypatch.setattr(T, "_rpc", rpc)
    out = _run(T.reserve("u1", "speaking", KEY, ENV_OK))
    assert out["reservation_id"] == "r1" and seen["name"] == "fn_trial_reserve"
    assert seen["p_limits"]["day_count"] == 5 and seen["p_request_key"] == KEY


@pytest.mark.parametrize("reason", ["daily_limit", "total_limit", "in_flight", "day_budget",
                                    "total_budget", "blocked", "no_account", "limits_invalid"])
def test_reserve_refusals_are_typed(monkeypatch, reason):
    async def rpc(*_):
        return {"granted": False, "reason": reason}
    monkeypatch.setattr(T, "_rpc", rpc)
    with pytest.raises(T.TrialRefused) as e:
        _run(T.reserve("u1", "writing", KEY, ENV_OK))
    assert e.value.reason == reason


def test_duplicate_carries_the_old_reservation(monkeypatch):
    async def rpc(*_):
        return {"granted": False, "reason": "duplicate", "reservation_id": "r0", "status": "consumed"}
    monkeypatch.setattr(T, "_rpc", rpc)
    with pytest.raises(T.TrialRefused) as e:
        _run(T.reserve("u1", "speaking", KEY, ENV_OK))
    assert e.value.data["reservation_id"] == "r0" and e.value.data["status"] == "consumed"


@pytest.mark.parametrize("payload", [None, [], "x", {"reason": "ok"}])
def test_reserve_bad_shape_and_rpc_error_fail_closed(monkeypatch, payload):
    async def rpc(*_):
        return payload
    monkeypatch.setattr(T, "_rpc", rpc)
    with pytest.raises(T.TrialUnavailable):
        _run(T.reserve("u1", "speaking", KEY, ENV_OK))

    async def boom(*_):
        raise RuntimeError("db")
    monkeypatch.setattr(T, "_rpc", boom)
    with pytest.raises(T.TrialUnavailable):
        _run(T.reserve("u1", "speaking", KEY, ENV_OK))


def test_reserve_rejects_bad_key_and_missing_caps_before_any_rpc(monkeypatch):
    async def rpc(*_):
        raise AssertionError("must not call the database")
    monkeypatch.setattr(T, "_rpc", rpc)
    with pytest.raises(ValueError):
        _run(T.reserve("u1", "speaking", "nope", ENV_OK))
    with pytest.raises(T.TrialUnavailable):
        _run(T.reserve("u1", "speaking", KEY, {}))


def test_settle_validates_outcome_and_wraps_errors(monkeypatch):
    seen = {}

    async def rpc(name, params):
        seen.update(params)
    monkeypatch.setattr(T, "_rpc", rpc)
    _run(T.settle("u1", "r1", "settled", 0.02, None))
    assert seen["p_outcome"] == "settled" and seen["p_actual_openai_usd"] is None
    with pytest.raises(ValueError):
        _run(T.settle("u1", "r1", "success", None, None))

    async def boom(*_):
        raise RuntimeError("db")
    monkeypatch.setattr(T, "_rpc", boom)
    with pytest.raises(T.TrialUnavailable):
        _run(T.settle("u1", "r1", "released", None, None))


# ── closed-state status must not depend on 371 or optional secrets ──────────

class _Missing(Exception):
    pass


class _Q:
    def __init__(self, name, cols):
        self.name, self.cols = name, cols

    def __getattr__(self, _):
        return lambda *a, **k: self

    async def execute(self):
        # Before migration 371: no trial_* table and no first_activated_at column.
        if self.name.startswith("trial_") or "first_activated_at" in self.cols:
            raise _Missing(self.name)

        class R:
            data = [{"suspended_at": None}]
        return R()


class _FakeDB:
    def table(self, name):
        class T_:
            def select(_, cols="*"):
                return _Q(name, cols)
        return T_()


@pytest.fixture
def pre371(monkeypatch):
    import database

    async def get():
        return _FakeDB()

    async def user(authorization):
        return AUTH

    async def flag(key):
        return {T.FLAG_NAME: flag.value}.get(key)
    flag.value = False
    monkeypatch.setattr(database, "get_supabase_async", get)
    monkeypatch.setattr(R, "get_supabase_user", user)
    monkeypatch.setattr(T, "read_flag", flag)
    for n in ("TRIAL_KILL_SWITCH", "AI_KILL_SWITCH", "TRIAL_HASH_SALT"):
        monkeypatch.delenv(n, raising=False)
    app = FastAPI()
    app.include_router(R.router)
    c = TestClient(app)
    c.flag = flag
    return c


def test_flag_off_before_371_is_200_disabled(pre371):
    r = pre371.get("/api/trial/status", headers=H)
    assert r.status_code == 200
    assert r.json() == {"open": False, "reason": "disabled", "eligible": False}


def test_flag_on_but_unconfigured_is_200_paused_without_salt_or_tables(pre371):
    pre371.flag.value = True  # invariant/captcha flags read as None -> paused
    r = pre371.get("/api/trial/status", headers=H)
    assert r.status_code == 200
    assert r.json() == {"open": False, "reason": "paused", "eligible": False}


def test_eligibility_failure_is_false_not_503_when_open(pre371, monkeypatch):
    async def inert(env=None):
        return None

    async def live(env=None):
        return True, None

    async def hit(*_a, **_k):
        return None
    monkeypatch.setattr(T, "closed_without_schema", inert)
    monkeypatch.setattr(T, "live_state", live)
    monkeypatch.setattr(T, "read_hit", hit)
    r = pre371.get("/api/trial/status", headers=H)  # 371 tables missing, no salt
    assert r.status_code == 200 and r.json() == {"open": True, "eligible": False}


# ── FR-038 per-user read budget ─────────────────────────────────────────────

def test_status_has_no_store_headers_on_every_answer(client, monkeypatch):
    ok = client.get("/api/trial/status", headers=H)
    assert ok.headers["cache-control"] == "no-store, private" and ok.headers["vary"] == "Authorization"

    async def limited(*_a, **_k):
        raise T.TrialReadLimited("x")
    monkeypatch.setattr(T, "read_hit", limited)
    r = client.get("/api/trial/status", headers=H)
    assert r.status_code == 429 and r.json()["detail"] == "trial_read_limit"
    assert r.headers["cache-control"] == "no-store, private" and r.headers["retry-after"] == "60"


def test_limit_or_limiter_failure_refuses_without_ledger_or_eligibility(client, monkeypatch):
    seen = []

    async def live(env=None):
        seen.append("ledger")
        return True, None

    async def elig(*_):
        seen.append("eligibility")
        return True
    monkeypatch.setattr(T, "live_state", live)
    monkeypatch.setattr(T, "is_trial_eligible", elig)
    async def hit(*_a, **_k):
        raise T.TrialReadLimited("over budget or counter failed")  # read_hit maps both to this
    monkeypatch.setattr(T, "read_hit", hit)
    assert client.get("/api/trial/status", headers=H).status_code == 429
    assert seen == []


def test_closed_programme_never_touches_the_limiter(client, monkeypatch):
    async def closed(env=None):
        return False, "disabled"

    async def boom(*_a, **_k):
        raise AssertionError("limiter must not run on the inert path")
    monkeypatch.setattr(T, "closed_without_schema", closed)
    monkeypatch.setattr(T, "read_hit", boom)
    assert client.get("/api/trial/status", headers=H).json()["reason"] == "disabled"


class _Table:
    """trial_rate_events with row-level compare-and-set semantics."""

    def __init__(self, db):
        self.db, self.f, self.op, self.payload = db, {}, None, None

    def select(self, _):
        self.op = "select"
        return self

    def insert(self, row):
        self.op, self.payload = "insert", row
        return self

    def update(self, row):
        self.op, self.payload = "update", row
        return self

    def eq(self, k, v):
        self.f[k] = v
        return self

    def limit(self, _):
        return self

    async def execute(self):
        await asyncio.sleep(0)  # yield so concurrent callers interleave
        if self.db.fail:
            raise RuntimeError("down")
        key = (self.f["key_hash"], self.f["window_start"]) if self.op != "insert" else (
            self.payload["key_hash"], self.payload["window_start"])
        row = self.db.rows.get(key)

        class R:
            data = []
        if self.op == "select":
            R.data = [dict(row)] if row else []
        elif self.op == "insert":
            if row:
                raise RuntimeError("duplicate key")
            self.db.rows[key] = dict(self.payload)
        elif self.op == "update":
            if row and row["count"] == self.f["count"]:
                row["count"] = self.payload["count"]
                R.data = [dict(row)]
        return R()


class _CounterDB:
    def __init__(self):
        self.rows, self.fail = {}, False

    def table(self, name):
        assert name == "trial_rate_events"
        return _Table(self)


@pytest.fixture
def counter(monkeypatch):
    import database
    db = _CounterDB()

    async def get():
        return db
    monkeypatch.setattr(database, "get_supabase_async", get)
    return db


ENV = {"TRIAL_HASH_SALT": "s" * 32, "TRIAL_READ_PER_MIN": "60"}


def test_sixty_reads_pass_and_the_61st_is_limited_then_resets(counter):
    from datetime import datetime, timezone
    t0 = datetime(2026, 12, 1, 3, 0, 5, tzinfo=timezone.utc)
    for _ in range(60):
        _run(T.read_hit("u1", ENV, t0))
    with pytest.raises(T.TrialReadLimited):
        _run(T.read_hit("u1", ENV, t0))
    _run(T.read_hit("u1", ENV, datetime(2026, 12, 1, 3, 1, 0, tzinfo=timezone.utc)))  # next minute
    _run(T.read_hit("u2", ENV, t0))  # another user has its own budget
    assert all(len(k[0]) == 64 for k in counter.rows)  # HMAC key, never the user id


def test_concurrent_reads_never_share_a_slot(counter):
    async def go():
        res = await asyncio.gather(*[T.read_hit("u1", {**ENV, "TRIAL_READ_PER_MIN": "10"}) for _ in range(30)],
                                   return_exceptions=True)
        return res
    res = _run(go())
    ok = sum(1 for r in res if r is None)
    assert 1 <= ok <= 10  # contention may refuse extra callers (closed), never admit more than the budget
    assert counter.rows and max(r["count"] for r in counter.rows.values()) <= 10


def test_counter_failure_or_missing_salt_is_limited(counter):
    counter.fail = True
    with pytest.raises(T.TrialReadLimited):
        _run(T.read_hit("u1", ENV))
    counter.fail = False
    with pytest.raises(T.TrialReadLimited):
        _run(T.read_hit("u1", {}))


# ── fully registered app: kill switch before router dependencies ────────────

def test_kill_switch_status_skips_the_router_gate_in_the_real_app(monkeypatch, live_activation_gate, live_deletion_gate):
    import main
    from routers import auth as auth_router
    from services import account_deletion_gate

    spies = []

    async def auth_spy(*_a, **_k):
        spies.append("auth")
        raise AssertionError("authentication must not run under the kill switch")

    async def deletion_spy(*_a, **_k):
        spies.append("deletion")
        raise AssertionError("deletion gate must not read the database under the kill switch")
    monkeypatch.setattr(auth_router, "get_supabase_user", auth_spy)
    monkeypatch.setattr(account_deletion_gate, "aensure_not_pending", deletion_spy)
    monkeypatch.setenv("TRIAL_KILL_SWITCH", "on")
    c = TestClient(main.app)
    for headers in ({}, {"authorization": "Bearer abc"}):
        r = c.get("/api/trial/status", headers=headers)
        assert r.status_code == 200 and r.json() == {"open": False, "reason": "paused"}
    assert spies == []


def test_user_lookup_failure_is_503_not_500(client, monkeypatch):
    class Boom(Exception):
        pass

    async def bad(_):
        raise T.TrialUnavailable("wrapped") from Boom("postgrest")
    monkeypatch.setattr(T, "select_suspended", bad)
    assert client.get("/api/trial/status", headers=H).status_code == 503


@pytest.mark.asyncio
async def test_select_suspended_normalizes_ordinary_database_errors(monkeypatch):
    import database

    class Down:
        def table(self, *_):
            raise RuntimeError("postgrest down")

    async def get():
        return Down()
    monkeypatch.setattr(database, "get_supabase_async", get)
    with pytest.raises(T.TrialUnavailable):
        await T.select_suspended("u1")


def test_second_settle_is_not_found_not_unavailable(monkeypatch):
    async def rpc(*_):
        raise RuntimeError('{"code":"P0002","message":"reservation_not_found"}')
    monkeypatch.setattr(T, "_rpc", rpc)
    with pytest.raises(T.TrialRefused) as e:
        _run(T.settle("u1", "r1", "settled", None, None))
    assert e.value.reason == "reservation_not_found"
