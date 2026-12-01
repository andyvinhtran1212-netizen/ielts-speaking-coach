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

    async def state(env=None):
        calls["db"] += 1
        return True, None

    async def elig(*_):
        calls["db"] += 1
        return True

    monkeypatch.setattr(R, "get_supabase_user", user)
    async def susp(_):
        calls["db"] += 1
        return False

    monkeypatch.setattr(T, "_select_user", sel)
    monkeypatch.setattr(T, "select_suspended", susp)
    monkeypatch.setattr(T, "current_state", state)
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
    async def state(env=None):
        return False, reason
    monkeypatch.setattr(T, "current_state", state)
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
    async def opened(env=None):
        return True, None
    monkeypatch.setattr(T, "current_state", opened)
    r = pre371.get("/api/trial/status", headers=H)  # 371 tables missing, no salt
    assert r.status_code == 200 and r.json() == {"open": True, "eligible": False}
