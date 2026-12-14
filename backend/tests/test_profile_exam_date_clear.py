"""D-117 (PROFILE-EXAM-DATE-CLEAR-1): clearing exam_date via PATCH /auth/profile."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

import main
import routers.auth as auth_module
from config import settings
from services import activation_gate, feature_flags

ACTIVE, INACTIVE = "u-active", "u-inactive"


class _Result:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, table):
        self.db, self.table, self.filters, self.payload = db, table, {}, None

    def select(self, *_a, **_k):
        return self

    def limit(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self.filters[col] = val
        return self

    def update(self, payload):
        self.payload = payload
        return self

    def execute(self):
        if self.table != "users":
            return _Result([])
        rows = [
            r for r in self.db.users
            if all(r.get(k) == v for k, v in self.filters.items())
        ]
        if self.payload is not None:
            self.db.writes.append(dict(self.payload))
            for r in rows:
                r.update(self.payload)
        return _Result([dict(r) for r in rows])


class _DB:
    def __init__(self):
        self.users = [
            {
                "id": ACTIVE,
                "email": "a@x.test",
                "is_active": True,
                "feature_flags": {},
                "target_band": 6.5,
                "exam_date": "2027-03-14",
                "weekly_goal": 5,
            },
            {
                "id": INACTIVE,
                "email": "i@x.test",
                "is_active": False,
                "feature_flags": {},
                "target_band": 6.5,
                "exam_date": "2027-03-14",
                "weekly_goal": 5,
            },
        ]
        self.writes: list[dict] = []

    def table(self, name):
        return _Query(self, name)


class _AuthResponse:
    status_code = 200

    def __init__(self, user):
        self._user = user

    def json(self):
        return self._user


class _AuthClient:
    is_closed = False

    def __init__(self):
        class _Jar:
            def clear(self):
                pass

        self.cookies = _Jar()

    async def get(self, _url, headers):
        uid = headers["Authorization"].removeprefix("Bearer ")
        return _AuthResponse({"id": uid, "email": f"{uid}@x.test", "user_metadata": {}})


@pytest.fixture
def app(live_activation_gate, monkeypatch):
    db = _DB()
    monkeypatch.setattr(settings, "USE_ASYNC_DB", False, raising=False)
    monkeypatch.setattr(activation_gate, "supabase_admin", db)
    monkeypatch.setattr(auth_module, "supabase_admin", db)
    monkeypatch.setattr(auth_module, "_get_auth_http_client", lambda: _AuthClient())
    monkeypatch.setattr(feature_flags, "is_learner_v2_enabled", lambda _uid, per_user=None: True)
    from services import runtime_flags
    monkeypatch.setattr(runtime_flags, "is_enabled", lambda _key, default=True, **_k: default)

    class Harness:
        users = db
        api = TestClient(main.app, raise_server_exceptions=False)

        @staticmethod
        def call(method, path, uid, **kw):
            return Harness.api.request(method, path, headers={"Authorization": f"Bearer {uid}"}, **kw)

        def row(self, uid):
            return next(r for r in self.users.users if r["id"] == uid)

    return Harness()


def test_only_exam_date_null_clears_column_without_400_and_keeps_target_band(app):
    resp = app.call("PATCH", "/auth/profile", ACTIVE, json={"exam_date": None})
    assert resp.status_code == 200, resp.text
    assert app.users.writes == [{"exam_date": None}]
    assert app.row(ACTIVE)["exam_date"] is None
    assert app.row(ACTIVE)["target_band"] == 6.5
    assert resp.json()["exam_date"] is None
    assert resp.json()["target_band"] == 6.5


def test_omitted_exam_date_preserves_existing_date(app):
    resp = app.call("PATCH", "/auth/profile", ACTIVE, json={"target_band": 7.0})
    assert resp.status_code == 200, resp.text
    assert app.users.writes == [{"target_band": 7.0}]
    assert app.row(ACTIVE)["exam_date"] == "2027-03-14"


def test_target_band_null_still_ignored(app):
    only_null = app.call("PATCH", "/auth/profile", ACTIVE, json={"target_band": None})
    assert only_null.status_code == 400
    assert app.users.writes == []
    assert app.row(ACTIVE)["target_band"] == 6.5

    mixed = app.call("PATCH", "/auth/profile", ACTIVE, json={"target_band": None, "weekly_goal": 6})
    assert mixed.status_code == 200, mixed.text
    assert app.users.writes == [{"weekly_goal": 6}]
    assert app.row(ACTIVE)["target_band"] == 6.5


@pytest.mark.parametrize("blank", ["", "   "])
def test_empty_or_whitespace_exam_date_becomes_none_not_500(app, blank):
    resp = app.call("PATCH", "/auth/profile", ACTIVE, json={"exam_date": blank})
    assert resp.status_code == 200, resp.text
    assert app.users.writes == [{"exam_date": None}]
    assert app.row(ACTIVE)["exam_date"] is None


def test_inactive_learner_v2_may_clear_exam_date_with_null(app):
    resp = app.call("PATCH", "/auth/profile", INACTIVE, json={"exam_date": None})
    assert resp.status_code == 200, resp.text
    assert app.users.writes == [{"exam_date": None}]
    assert app.row(INACTIVE)["exam_date"] is None
    assert app.row(INACTIVE)["target_band"] == 6.5
