"""0047 FR-020/021/035: open state, kill switch, paused config, limits."""
from datetime import datetime, timezone

import pytest

from services import trial_service as T

SALT = "s" * 32
ENV_OK = {n: "5" for n in T.BUDGET_ENV}
ENV_OK.update({"TURNSTILE_SECRET_KEY": "k", "TURNSTILE_SITE_KEY": "k",
               "TRIAL_ANTHROPIC_API_KEY": "ta", "TRIAL_OPENAI_API_KEY": "to",
               "ANTHROPIC_API_KEY": "pa", "OPENAI_API_KEY": "po", "TRIAL_HASH_SALT": SALT})


@pytest.mark.parametrize("raw,on", [(None, False), ("off", False), (" OFF ", False), ("", False),
                                    ("on", True), ("1", True), ("yes", True), ("garbage", True)])
def test_trial_kill_switch(raw, on):
    env = {} if raw is None else {"TRIAL_KILL_SWITCH": raw}
    assert T.kill_switch_on(env) is on


def test_platform_kill_switch_also_blocks_trial():
    assert T.kill_switch_on({"AI_KILL_SWITCH": "on"}) is True
    assert T.kill_switch_on({"AI_KILL_SWITCH": "off"}) is False


@pytest.mark.parametrize("flag,kill,cap,want", [
    (True, False, None, (True, None)),
    (None, False, None, (False, "disabled")),   # missing/read error counts as off
    (False, False, None, (False, "disabled")),
    (True, True, None, (False, "paused")),
    (False, True, None, (False, "paused")),     # kill switch wins
    (True, False, "daily_cap", (False, "daily_cap")),
    (True, False, "total_cap", (False, "total_cap")),
])
def test_trial_open(flag, kill, cap, want):
    assert T.trial_open(flag_enabled=flag, kill=kill, closed_reason=cap) == want


def test_misconfigured_ok_and_each_missing_piece_pauses():
    assert T.misconfigured(ENV_OK, invariant_ok=True, captcha_required=True) is False
    assert T.misconfigured(ENV_OK, invariant_ok=None, captcha_required=True) is True
    assert T.misconfigured(ENV_OK, invariant_ok=True, captcha_required=False) is True
    for name in list(T.SECRET_ENV) + list(T.BUDGET_ENV) + ["TRIAL_HASH_SALT"]:
        env = {k: v for k, v in ENV_OK.items() if k != name}
        assert T.misconfigured(env, invariant_ok=True, captcha_required=True) is True, name
    for bad in ("0", "-1", "nan", "inf", "abc", " "):
        env = {**ENV_OK, T.BUDGET_ENV[0]: bad}
        assert T.misconfigured(env, invariant_ok=True, captcha_required=True) is True, bad
    assert T.misconfigured({**ENV_OK, "TRIAL_HASH_SALT": "short"}, invariant_ok=True, captcha_required=True)


def test_trial_key_equal_to_platform_key_pauses():
    env = {**ENV_OK, "TRIAL_ANTHROPIC_API_KEY": "pa"}
    assert T.misconfigured(env, invariant_ok=True, captcha_required=True) is True


def test_status_payload_reopens_at_only_for_daily_cap():
    now = datetime(2026, 12, 1, 15, 0, tzinfo=timezone.utc)  # 22:00 VN
    body = T.status_payload(open_=False, reason="daily_cap", eligible=True, now=now)
    assert body["reopens_at"].startswith("2026-12-02T00:00:00+07:00")
    assert "reopens_at" not in T.status_payload(open_=False, reason="total_cap", eligible=True, now=now)
    assert T.status_payload(open_=True, reason=None, eligible=False, now=now) == {"open": True, "eligible": False}


def test_build_limits_defaults_and_fail_closed_caps():
    lim = T.build_limits("speaking", ENV_OK)
    assert (lim["day_count"], lim["total_count"], lim["in_flight_hours"]) == (5, 20, 4)
    assert lim["reserve_anthropic_usd"] == 0.05 and lim["reserve_openai_usd"] == 0.012
    w = T.build_limits("writing", ENV_OK)
    assert (w["day_count"], w["total_count"], w["reserve_anthropic_usd"]) == (1, 5, 0.34)
    assert T.build_limits("speaking", {**ENV_OK, "TRIAL_SPEAKING_PER_DAY": "2"})["day_count"] == 2
    with pytest.raises(T.TrialUnavailable):
        T.build_limits("speaking", {k: v for k, v in ENV_OK.items() if k != T.BUDGET_ENV[0]})
    with pytest.raises(ValueError):
        T.build_limits("grammar", ENV_OK)


def test_request_key_must_be_uuid4_and_hash_needs_salt():
    assert T.valid_request_key("3f2b8c1e-9d4a-4b6f-8a1c-0e5d7f9a1b2c")
    assert T.valid_request_key("3F2B8C1E-9D4A-4B6F-8A1C-0E5D7F9A1B2C") == "3f2b8c1e-9d4a-4b6f-8a1c-0e5d7f9a1b2c"
    for bad in (None, "", 5, "3f2b8c1e-9d4a-1b6f-8a1c-0e5d7f9a1b2c", "not-a-uuid"):
        assert T.valid_request_key(bad) is None
    assert len(T.hash_value("a@x.com", ENV_OK)) == 64
    with pytest.raises(T.TrialUnavailable):
        T.hash_value("a@x.com", {})
