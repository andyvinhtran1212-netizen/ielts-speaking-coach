"""Mục 1279 (D-1675, COURSE-EXPIRED-TIE-RENEW-1): expired tie prefers can_renew.

TESTPOLICY-0057 compliant: behavioral tests over real student_course helpers.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

from services import student_course as sc

NOW = datetime(2026, 12, 28, 12, 0, tzinfo=timezone.utc)
PAST = (NOW - timedelta(days=5)).isoformat()
FUTURE = (NOW + timedelta(days=20)).isoformat()


def _item(slug: str, expires_at: str | None, *, can_renew: bool, credits: int, state: str = "expired") -> dict:
    return {
        "kind": "online",
        "course_code": "IELTS-A",
        "product_slug": slug,
        "title": f"Title {slug}",
        "state": state,
        "starts_at": (NOW - timedelta(days=60)).isoformat(),
        "expires_at": expires_at,
        "can_renew": can_renew,
        "credits": {"balance": credits},
    }


def _expired_row(rows: list[dict], monkeypatch) -> dict:
    monkeypatch.setattr(sc, "_progress_map", lambda *_a, **_k: {})
    return sc.build_online("user-1", {"items": rows}, now=NOW)["online"][0]


def test_expired_tie_prefers_renewable_first_order(monkeypatch):
    renewable = _item("open-prod", PAST, can_renew=True, credits=7)
    closed = _item("closed-prod", PAST, can_renew=False, credits=2)
    row = _expired_row([renewable, closed], monkeypatch)
    assert row["can_renew"] is True
    assert row["product_slug"] == "open-prod"
    assert row["credits_left"] == 7


def test_expired_tie_prefers_renewable_second_order(monkeypatch):
    renewable = _item("open-prod", PAST, can_renew=True, credits=7)
    closed = _item("closed-prod", PAST, can_renew=False, credits=2)
    row = _expired_row([closed, renewable], monkeypatch)
    assert row["can_renew"] is True
    assert row["product_slug"] == "open-prod"
    assert row["credits_left"] == 7


def test_expired_tie_both_renewable_keeps_last(monkeypatch):
    first = _item("prod-1", PAST, can_renew=True, credits=3)
    second = _item("prod-2", PAST, can_renew=True, credits=9)
    row = _expired_row([first, second], monkeypatch)
    assert row["can_renew"] is True
    assert row["product_slug"] == "prod-2"
    assert row["credits_left"] == 9


def test_expired_tie_none_renewable_keeps_last(monkeypatch):
    first = _item("prod-1", PAST, can_renew=False, credits=3)
    second = _item("prod-2", PAST, can_renew=False, credits=9)
    row = _expired_row([first, second], monkeypatch)
    assert row["can_renew"] is False
    assert row["product_slug"] == "prod-2"
    assert row["credits_left"] == 9


def test_active_course_tie_keeps_existing_last_row_behavior():
    renewable = _item("open-prod", FUTURE, can_renew=True, credits=7, state="active")
    closed = _item("closed-prod", FUTURE, can_renew=False, credits=2, state="active")
    _exp, picked = sc._latest_expiry_item([renewable, closed])
    assert picked["product_slug"] == "closed-prod"


def test_unlimited_expiry_beats_dated_renewable():
    renewable = _item("open-prod", PAST, can_renew=True, credits=7)
    unlimited = _item("life-prod", None, can_renew=False, credits=1)
    exp, picked = sc._latest_expiry_item([unlimited, renewable], prefer_renewable=True)
    assert exp is None
    assert picked["product_slug"] == "life-prod"
