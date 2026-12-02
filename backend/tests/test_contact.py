"""ENROLL-0060 T07 (FR-043): POST /api/contact (DB mocked; the SQL, its limits and
its privileges are covered by test_migration_390_contact_messages.py)."""
from __future__ import annotations

import logging

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from routers import contact as R

USER_ID = "11111111-1111-1111-1111-111111111111"
GOOD = {"name": " Minh Anh ", "email": " khach@example.test ", "topic": "enrollment",
        "body": "  Em muốn hỏi về khoá IELTS 6.5 ạ.  ", "website": ""}


class _Call:
    def __init__(self, db, name, params):
        self.db, self.name, self.params = db, name, params

    def execute(self):
        self.db.calls.append((self.name, self.params))
        if isinstance(self.db.result, Exception):
            raise self.db.result
        return type("R", (), {"data": self.db.result})()


class _DB:
    def __init__(self):
        self.calls: list[tuple[str, dict]] = []
        self.result = {"allowed": True, "retry_after_s": 0}

    def rpc(self, name, params):
        return _Call(self, name, params)


@pytest.fixture
def client(monkeypatch):
    app = FastAPI()
    app.include_router(R.router)
    db = _DB()
    monkeypatch.setattr(R, "supabase_admin", db)

    async def _user(authorization):
        if authorization != "Bearer good":
            raise HTTPException(401, "Token không hợp lệ hoặc đã hết hạn")
        return {"id": USER_ID, "email": "hocvien@example.test"}

    monkeypatch.setattr(R, "get_supabase_user", _user)
    c = TestClient(app)
    c.db = db
    return c


def test_anonymous_send_is_202_and_stores_trimmed_values(client):
    response = client.post("/api/contact", json=GOOD, headers={"X-Real-IP": "203.0.113.7"})
    assert response.status_code == 202 and response.json() == {"ok": True}
    (name, params), = client.db.calls
    assert name == "fn_contact_submit"
    assert params["p_name"] == "Minh Anh" and params["p_email"] == "khach@example.test"
    assert params["p_body"] == "Em muốn hỏi về khoá IELTS 6.5 ạ." and params["p_topic"] == "enrollment"
    assert params["p_user_id"] is None
    assert len(params["p_ip_hash"]) == 32 and "203.0.113.7" not in params["p_ip_hash"]


def test_a_valid_token_attributes_the_row_and_a_stale_one_is_ignored(client):
    client.post("/api/contact", json=GOOD, headers={"Authorization": "Bearer good"})
    assert client.db.calls[-1][1]["p_user_id"] == USER_ID
    response = client.post("/api/contact", json=GOOD, headers={"Authorization": "Bearer stale"})
    assert response.status_code == 202 and client.db.calls[-1][1]["p_user_id"] is None


def test_filled_honeypot_looks_like_success_and_writes_nothing(client):
    response = client.post("/api/contact", json={**GOOD, "website": "http://spam.test"})
    assert response.status_code == 202 and response.json() == {"ok": True}
    assert client.db.calls == []


@pytest.mark.parametrize("patch,field", [
    ({"name": "   "}, "name"), ({"name": "n" * 121}, "name"),
    ({"email": "no-at-sign"}, "email"), ({"email": "a@b"}, "email"), ({"email": "x" * 250 + "@ex.test"}, "email"),
    ({"body": "ngắn"}, "body"), ({"body": "x" * 4001}, "body"), ({"body": "         "}, "body"),
])
def test_wrong_lengths_and_emails_are_422_before_any_db_call(client, patch, field):
    response = client.post("/api/contact", json={**GOOD, **patch})
    assert response.status_code == 422 and client.db.calls == []
    assert response.json()["detail"]["field"] == field


@pytest.mark.parametrize("payload", [
    {**GOOD, "topic": "billing"}, {**GOOD, "extra": 1},
    {k: v for k, v in GOOD.items() if k != "topic"},
])
def test_unknown_topic_extra_field_or_missing_field_is_422(client, payload):
    assert client.post("/api/contact", json=payload).status_code == 422 and client.db.calls == []


def test_over_the_limit_is_429_with_retry_after_and_no_store(client):
    client.db.result = {"allowed": False, "retry_after_s": 1800}
    response = client.post("/api/contact", json=GOOD)
    assert response.status_code == 429 and response.headers["Retry-After"] == "1800"
    assert response.json()["detail"]["error_code"] == "contact_rate_limited"
    assert response.json()["detail"]["retry_after_s"] == 1800


@pytest.mark.parametrize("result", [RuntimeError("function missing"), None, "ok", {"allowed": "yes", "retry_after_s": 0},
                                    {"allowed": True, "retry_after_s": -1}, {"allowed": True}])
def test_database_failure_or_malformed_answer_fails_closed_with_503(client, result):
    client.db.result = result
    response = client.post("/api/contact", json=GOOD)
    assert response.status_code == 503
    assert response.json()["detail"]["error_code"] == "contact_unavailable"


def test_personal_data_is_never_logged(client, caplog):
    client.db.result = RuntimeError("function missing")
    with caplog.at_level(logging.DEBUG):
        client.post("/api/contact", json=GOOD, headers={"X-Real-IP": "203.0.113.7"})
    text = " ".join(rec.getMessage() for rec in caplog.records)
    assert "khach@example.test" not in text and "Minh Anh" not in text and "khoá IELTS" not in text
    assert "203.0.113.7" not in text


def test_an_auth_service_failure_sends_the_message_as_anonymous(client, monkeypatch):
    async def _down(authorization):
        raise HTTPException(502, "auth down")

    monkeypatch.setattr(R, "get_supabase_user", _down)
    response = client.post("/api/contact", json=GOOD, headers={"Authorization": "Bearer good"})
    assert response.status_code == 202 and client.db.calls[-1][1]["p_user_id"] is None


def test_database_error_detail_with_the_row_is_not_logged(client, caplog):
    client.db.result = RuntimeError('Failing row contains (Minh Anh, khach@example.test, secret body)')
    with caplog.at_level(logging.DEBUG):
        assert client.post("/api/contact", json=GOOD).status_code == 503
    assert "khach@example.test" not in caplog.text and "secret body" not in caplog.text


@pytest.mark.parametrize("environment", ["production", "staging"])
def test_a_missing_salt_refuses_in_production_and_staging(client, monkeypatch, environment):
    monkeypatch.setattr(R.settings, "ENVIRONMENT", environment)
    monkeypatch.setattr(R.settings, "CONTACT_IP_SALT", "")
    monkeypatch.setattr(R.settings, "READING_ANON_SALT", "")
    assert client.post("/api/contact", json=GOOD).status_code == 503
    assert client.db.calls == []
    monkeypatch.setattr(R.settings, "CONTACT_IP_SALT", "set-in-env")
    assert client.post("/api/contact", json=GOOD).status_code == 202


def test_the_hash_never_uses_the_service_key(monkeypatch):
    monkeypatch.setattr(R.settings, "ENVIRONMENT", "development")
    monkeypatch.setattr(R.settings, "CONTACT_IP_SALT", "")
    monkeypatch.setattr(R.settings, "READING_ANON_SALT", "")
    monkeypatch.setattr(R.settings, "SUPABASE_SERVICE_KEY", "service-key-a")
    request = type("Q", (), {"headers": {"x-real-ip": "203.0.113.7"}, "client": None})()
    first = R._ip_hash(request)
    monkeypatch.setattr(R.settings, "SUPABASE_SERVICE_KEY", "service-key-b")
    assert R._ip_hash(request) == first


def test_the_contact_route_has_a_small_body_limit_and_a_per_client_budget():
    from starlette.testclient import TestClient as _TC
    from services.request_safety import RequestSafetyMiddleware

    app = FastAPI()
    app.include_router(R.router)
    app.add_middleware(RequestSafetyMiddleware, contact_limit=64, contact_per_client_per_minute=3)
    c = _TC(app)
    assert c.post("/api/contact", content=b"x" * 200, headers={"content-type": "application/json"}).status_code == 413
    assert c.post("/api/contact", json={}).status_code == 422
    assert c.post("/api/contact", json={}).status_code == 422
    assert c.post("/api/contact", json={}).status_code == 429
