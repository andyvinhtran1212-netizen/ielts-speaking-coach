"""0047 FR-001 / FR-007 table tests for services.trial_service (pure parts)."""
import pytest

from services import trial_service as T

GOOD_AUTH = {"email": "a@x.com", "email_confirmed_at": "2026-12-01T00:00:00Z",
             "app_metadata": {"provider": "google"}, "user_metadata": {}}


def row(**kw):
    base = {"role": "user", "is_active": False, "first_activated_at": None, "suspended_at": None}
    base.update(kw)
    return base


@pytest.mark.parametrize("r,auth,want", [
    (row(), GOOD_AUTH, T.ELIGIBLE),
    (row(role="student"), GOOD_AUTH, T.ELIGIBLE),
    (row(role=None), GOOD_AUTH, T.FORBIDDEN),
    (row(role="instructor"), GOOD_AUTH, T.FORBIDDEN),
    (row(role="admin"), GOOD_AUTH, T.FORBIDDEN),
    (None, GOOD_AUTH, T.FORBIDDEN),
    (row(is_active=None), GOOD_AUTH, T.FORBIDDEN),
    (row(is_active=True), GOOD_AUTH, T.FORBIDDEN),
    (row(first_activated_at="2026-11-01T00:00:00Z"), GOOD_AUTH, T.FORBIDDEN),
    (row(suspended_at="2026-11-01T00:00:00Z"), GOOD_AUTH, T.FORBIDDEN),
    ({k: v for k, v in row().items() if k != "first_activated_at"}, GOOD_AUTH, T.UNAVAILABLE),
    ({k: v for k, v in row().items() if k != "is_active"}, GOOD_AUTH, T.UNAVAILABLE),
    (row(), {**GOOD_AUTH, "email_confirmed_at": None}, T.FORBIDDEN),
    (row(), {**GOOD_AUTH, "app_metadata": {"provider": "email"}}, T.FORBIDDEN),
    (row(), {**GOOD_AUTH, "app_metadata": {}, "identities": [{"provider": "google"}]}, T.ELIGIBLE),
    # user_metadata is user-editable: never a provider source (SA N15)
    (row(), {**GOOD_AUTH, "app_metadata": {}, "user_metadata": {"provider": "google"}}, T.FORBIDDEN),
])
def test_decide_eligibility_table(r, auth, want):
    assert T.decide_eligibility(r, auth) == want


def test_blocked_and_tombstoned_are_forbidden():
    assert T.decide_eligibility(row(), GOOD_AUTH, trial_blocked=True) == T.FORBIDDEN
    assert T.decide_eligibility(row(), GOOD_AUTH, tombstoned=True) == T.FORBIDDEN


@pytest.mark.parametrize("raw,want", [
    ("A.B+x@Gmail.com", "ab@gmail.com"), ("a.b@googlemail.com", "ab@gmail.com"),
    ("a.b+x@corp.com", "a.b@corp.com"), ("  Me@X.COM ", "me@x.com"),
    ("nope", None), (None, None), ("+x@gmail.com", None),
])
def test_normalize_email(raw, want):
    assert T.normalize_email(raw) == want


@pytest.mark.asyncio
async def test_is_trial_eligible_fails_closed_on_read_error(monkeypatch):
    async def boom(_):
        raise RuntimeError("db down")
    monkeypatch.setattr(T, "_select_user", boom)
    with pytest.raises(T.TrialUnavailable):
        await T.is_trial_eligible("u", GOOD_AUTH)


@pytest.mark.asyncio
async def test_is_trial_eligible_missing_key_is_503_not_eligible(monkeypatch):
    async def u(_):
        return {"role": "user", "is_active": False, "suspended_at": None}

    async def b(*_):
        return False, False
    monkeypatch.setattr(T, "_select_user", u)
    monkeypatch.setattr(T, "_select_trial_block", b)
    with pytest.raises(T.TrialUnavailable):
        await T.is_trial_eligible("u", GOOD_AUTH)


@pytest.mark.asyncio
async def test_is_trial_eligible_happy_and_class_learner(monkeypatch):
    async def b(*_):
        return False, False
    monkeypatch.setattr(T, "_select_trial_block", b)

    async def new(_):
        return row()

    async def learner(_):
        return row(is_active=True, first_activated_at="2026-10-01T00:00:00Z")
    monkeypatch.setattr(T, "_select_user", new)
    assert await T.is_trial_eligible("u", GOOD_AUTH) is True
    monkeypatch.setattr(T, "_select_user", learner)
    assert await T.is_trial_eligible("u", GOOD_AUTH) is False  # FR-002: class learners keep their own path
