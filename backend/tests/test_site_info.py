"""PUBLICSITE-0059 FR-026, plan 5.7 (G05-T23): GET /api/public/site-info.

Empty settings are null (the page hides the line); the two public flags are
false when the row is missing or the lookup fails; bank details never appear;
the answer is kept 60 s per process. Contact values are fake (example.com and
a placeholder number), never a real channel.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import routers.site_info as site_info
from config import settings

URL = "/api/public/site-info"
FIELDS = (
    "SITE_CONTACT_EMAIL", "SITE_CONTACT_PHONE", "SITE_CONTACT_ZALO", "SITE_CONTACT_REPLY_HOURS",
    "SITE_OPERATOR_NAME", "SITE_OPERATOR_ADDRESS", "SITE_OPERATOR_REG_NO", "SITE_OPERATOR_REG_LABEL",
    "ENROLL_OFFICE_HOURS_TEXT", "ENROLL_CONFIRM_SLA_TEXT", "ENROLL_ESCALATE_AFTER_TEXT",
)
ORDER_ENV_NAMES = (
    "ENROLLMENT_PAY_HOURS",
    "ENROLL_BANK_BIN",
    "ENROLL_BANK_NAME",
    "ENROLL_BANK_ACCOUNT_NO",
    "ENROLL_BANK_ACCOUNT_NAME",
)


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    site_info._cache.clear()
    site_info.runtime_flags.clear_cache()
    for name in FIELDS:
        monkeypatch.setattr(settings, name, "")
    monkeypatch.setattr(settings, "ENROLLMENT_PAY_HOURS", 0)
    for name in ORDER_ENV_NAMES[1:]:
        monkeypatch.setattr(settings, name, "")
    flags: dict[str, object] = {}

    def is_enabled(key, default=True, *, on_error=None):
        value = flags.get(key, default)
        if isinstance(value, Exception):
            return on_error if on_error is not None else default
        return value

    def is_enabled_strict(key, default=False):
        value = flags.get(key, default)
        if isinstance(value, Exception):
            raise site_info.runtime_flags.FlagLookupError(key) from value
        return bool(value)

    monkeypatch.setattr(site_info.runtime_flags, "is_enabled", is_enabled)
    monkeypatch.setattr(site_info.runtime_flags, "is_enabled_strict", is_enabled_strict)
    yield flags
    site_info._cache.clear()
    site_info.runtime_flags.clear_cache()


@pytest.fixture()
def client():
    from main import app

    return TestClient(app)


def test_no_settings_every_text_is_null_and_flags_are_off(client):
    r = client.get(URL)
    assert r.status_code == 200
    assert r.json() == {
        "contact": {"email": None, "phone": None, "zalo": None, "reply_hours": None},
        "enroll": {"office_hours": None, "confirm_sla": None, "escalate_after": None},
        "operator": {
            "name": None,
            "address": None,
            "reg_label": None,
            "reg_no": None,
            "phone": None,
            "email": None,
        },
        "login_code_enabled": False,
        "enroll_prelearn_chapter1": False,
        "orders_open": False,
    }
    assert r.headers["cache-control"] == "public, max-age=60"


def test_settings_are_served_trimmed_and_blank_is_null(client, monkeypatch, clean):
    monkeypatch.setattr(settings, "SITE_CONTACT_EMAIL", "  lienhe@example.com ")
    monkeypatch.setattr(settings, "SITE_CONTACT_PHONE", "0900 000 000")  # placeholder, not a real line
    monkeypatch.setattr(settings, "SITE_CONTACT_ZALO", "   ")
    monkeypatch.setattr(settings, "SITE_CONTACT_REPLY_HOURS", "8:00–21:00 mỗi ngày")
    monkeypatch.setattr(settings, "ENROLL_CONFIRM_SLA_TEXT", "trong 4 giờ làm việc")
    clean["email_code_login"] = True
    body = client.get(URL).json()
    assert body["contact"] == {
        "email": "lienhe@example.com", "phone": "0900 000 000", "zalo": None, "reply_hours": "8:00–21:00 mỗi ngày",
    }
    assert body["enroll"] == {"office_hours": None, "confirm_sla": "trong 4 giờ làm việc", "escalate_after": None}
    assert body["login_code_enabled"] is True
    assert body["enroll_prelearn_chapter1"] is False


def test_operator_block_trims_reuses_contact_and_enforces_reg_label_allowlist(client, monkeypatch):
    # Empty env -> every operator field is null
    assert client.get(URL).json()["operator"] == {
        "name": None,
        "address": None,
        "reg_label": None,
        "reg_no": None,
        "phone": None,
        "email": None,
    }

    # Full trimmed values + phone/email reused from SITE_CONTACT_*
    site_info._cache.clear()
    monkeypatch.setattr(settings, "SITE_OPERATOR_NAME", "  Hộ kinh doanh Aver Example  ")
    monkeypatch.setattr(settings, "SITE_OPERATOR_ADDRESS", "  123 Đường Mẫu, Quận 1, TP.HCM ")
    monkeypatch.setattr(settings, "SITE_OPERATOR_REG_NO", "  0312345678  ")
    monkeypatch.setattr(settings, "SITE_OPERATOR_REG_LABEL", "  MST  ")
    monkeypatch.setattr(settings, "SITE_CONTACT_PHONE", "  0900 123 456  ")
    monkeypatch.setattr(settings, "SITE_CONTACT_EMAIL", "  hello@example.com  ")
    assert client.get(URL).json()["operator"] == {
        "name": "Hộ kinh doanh Aver Example",
        "address": "123 Đường Mẫu, Quận 1, TP.HCM",
        "reg_label": "MST",
        "reg_no": "0312345678",
        "phone": "0900 123 456",
        "email": "hello@example.com",
    }

    # Whitespace-only operator fields collapse to null
    site_info._cache.clear()
    monkeypatch.setattr(settings, "SITE_OPERATOR_NAME", "   ")
    monkeypatch.setattr(settings, "SITE_OPERATOR_ADDRESS", "\t\n")
    monkeypatch.setattr(settings, "SITE_OPERATOR_REG_NO", "   ")
    assert client.get(URL).json()["operator"] == {
        "name": None,
        "address": None,
        "reg_label": "MST",
        "reg_no": None,
        "phone": "0900 123 456",
        "email": "hello@example.com",
    }


@pytest.mark.parametrize("raw,expected", [
    ("MST", "MST"),
    ("  MST  ", "MST"),
    ("Số ĐKKD", "Số ĐKKD"),
    ("Số GCN ĐKKD hộ kinh doanh", "Số GCN ĐKKD hộ kinh doanh"),
    ("mst", None),
    ("Số thuế", None),
    ("Tax ID", None),
    ("Số GCN ĐKKD", None),
    ("", None),
    ("   ", None),
])
def test_operator_reg_label_allowlist(client, monkeypatch, raw, expected):
    monkeypatch.setattr(settings, "SITE_OPERATOR_REG_LABEL", raw)
    assert client.get(URL).json()["operator"]["reg_label"] == expected


def test_a_failed_flag_lookup_keeps_the_feature_off(client, clean):
    clean["email_code_login"] = RuntimeError("db down")
    clean["enroll_prelearn_chapter1"] = RuntimeError("db down")
    body = client.get(URL).json()
    assert body["login_code_enabled"] is False
    assert body["enroll_prelearn_chapter1"] is False


def test_a_raising_flag_helper_keeps_the_feature_off(client, monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("unexpected")

    monkeypatch.setattr(site_info.runtime_flags, "is_enabled", boom)
    assert client.get(URL).json()["login_code_enabled"] is False


def test_no_bank_or_order_field_is_ever_served(client, monkeypatch):
    for name in FIELDS:
        monkeypatch.setattr(settings, name, "x")
    text = client.get(URL).text.lower()
    for word in ("bank", "account", "bin", "vietqr", "tai_khoan", "so_tk"):
        assert word not in text, word


def test_the_answer_is_kept_60_seconds(client, monkeypatch):
    now = [1000.0]
    monkeypatch.setattr(site_info.time, "monotonic", lambda: now[0])
    monkeypatch.setattr(settings, "SITE_CONTACT_EMAIL", "a@example.com")
    assert client.get(URL).json()["contact"]["email"] == "a@example.com"
    monkeypatch.setattr(settings, "SITE_CONTACT_EMAIL", "b@example.com")
    now[0] += 59
    assert client.get(URL).json()["contact"]["email"] == "a@example.com"
    now[0] += 2
    assert client.get(URL).json()["contact"]["email"] == "b@example.com"


def test_no_auth_needed_and_exempt_from_the_activation_gate(client):
    from services.activation_gate import ACTIVATION_EXEMPT_ROUTES

    assert client.get(URL).status_code == 200
    assert ("GET", URL) in ACTIVATION_EXEMPT_ROUTES


def test_cold_cache_flag_lookup_does_not_block_the_event_loop(monkeypatch):
    # Codex P1 / CR #2658: the flag reads on a cache miss are synchronous
    # Supabase calls. A parked lookup must not keep /ping from being served.
    import asyncio
    import threading

    import httpx
    from fastapi import FastAPI

    from tests.loop_gate import WAIT, LoopGate, until

    gate = LoopGate()
    loop_thread: list[int] = []

    def slow_is_enabled(key, default=True, *, on_error=None):
        gate.park()
        return False

    monkeypatch.setattr(site_info.runtime_flags, "is_enabled", slow_is_enabled)

    app = FastAPI()
    app.include_router(site_info.router)

    @app.get("/ping")
    async def ping():
        loop_thread.append(threading.get_ident())
        return {"ok": True}

    async def scenario():
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://t") as client:
            slow = asyncio.ensure_future(client.get(URL))
            try:
                reached = await until(lambda: gate.inside >= 1, stop=slow)
                pong = await asyncio.wait_for(client.get("/ping"), WAIT)
                parked = reached and not slow.done() and not gate.released
            finally:
                gate.release()
            return await asyncio.wait_for(slow, WAIT), pong, parked

    info, pong, parked = asyncio.run(scenario())
    assert not gate.timed_out, "the flag lookup ran on the event loop"
    assert parked, "/ping must be served while the flag lookup is still parked"
    assert pong.status_code == 200
    assert info.status_code == 200
    assert info.json()["login_code_enabled"] is False
    assert gate.threads[0] != loop_thread[0]


def _set_ready_order_env(monkeypatch):
    monkeypatch.setattr(settings, "ENROLLMENT_PAY_HOURS", 24)
    monkeypatch.setattr(settings, "ENROLL_BANK_BIN", "970436")
    monkeypatch.setattr(settings, "ENROLL_BANK_NAME", "VCB")
    monkeypatch.setattr(settings, "ENROLL_BANK_ACCOUNT_NO", "0123456789")
    monkeypatch.setattr(settings, "ENROLL_BANK_ACCOUNT_NAME", "CONG TY GIA")


def _assert_no_env_names_or_secrets(raw_text: str):
    forbidden = (
        *ORDER_ENV_NAMES,
        "LEARNER_EMAIL_FROM",
        "RESEND_API_KEY",
        "PUBLIC_SITE_URL",
        "970436",
        "0123456789",
        "CONG TY GIA",
    )
    for token in forbidden:
        assert token not in raw_text, token
        assert token.lower() not in raw_text.lower(), token


def test_orders_open_true_when_flag_enabled_and_all_config_ready(client, monkeypatch, clean):
    _set_ready_order_env(monkeypatch)
    clean["enrollment_orders"] = True
    r = client.get(URL)
    assert r.status_code == 200
    assert r.json()["orders_open"] is True
    _assert_no_env_names_or_secrets(r.text)


def test_orders_open_false_when_flag_disabled(client, monkeypatch, clean):
    _set_ready_order_env(monkeypatch)
    clean["enrollment_orders"] = False
    r = client.get(URL)
    assert r.status_code == 200
    assert r.json()["orders_open"] is False
    _assert_no_env_names_or_secrets(r.text)


@pytest.mark.parametrize("missing_name", ORDER_ENV_NAMES)
def test_orders_open_false_when_any_required_order_var_missing(client, monkeypatch, clean, missing_name):
    _set_ready_order_env(monkeypatch)
    monkeypatch.setattr(settings, missing_name, 0 if missing_name == "ENROLLMENT_PAY_HOURS" else "   ")
    clean["enrollment_orders"] = True
    site_info._cache.clear()
    r = client.get(URL)
    assert r.status_code == 200
    assert r.json()["orders_open"] is False
    _assert_no_env_names_or_secrets(r.text)


def test_orders_open_null_when_orders_enabled_raises_orders_unavailable_without_using_flag_helper(
    client, monkeypatch, clean
):
    _set_ready_order_env(monkeypatch)
    clean["enrollment_orders"] = RuntimeError("db outage")

    called_keys: list[str] = []
    real_flag = site_info._flag

    def spy_flag(key: str) -> bool:
        called_keys.append(key)
        return real_flag(key)

    monkeypatch.setattr(site_info, "_flag", spy_flag)
    r = client.get(URL)
    assert r.status_code == 200
    assert r.json()["orders_open"] is None
    assert "enrollment_orders" not in called_keys
    _assert_no_env_names_or_secrets(r.text)
