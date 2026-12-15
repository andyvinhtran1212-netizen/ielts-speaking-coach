"""Tests for Listening client error-log allowlist (LISTENING-CLIENT-ERROR-ALLOWLIST-1 / #195)."""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from fastapi.testclient import TestClient

from main import app
from routers import error_logs as mod


class _Query:
    def __init__(self, db, name):
        self.db = db
        self.name = name
        self._payload = None

    def insert(self, payload):
        self._payload = payload
        return self

    def select(self, *_a, **_k):
        return self

    def gte(self, *_a, **_k):
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, *_a, **_k):
        return self

    def execute(self):
        if self._payload is not None:
            self.db.rows.append(dict(self._payload))
            return type("Resp", (), {"data": [dict(self._payload)]})()
        return type("Resp", (), {"data": list(self.db.rows)})()


class _FakeDB:
    def __init__(self):
        self.rows: list[dict] = []

    def table(self, name):
        assert name == "error_logs"
        return _Query(self, name)


@pytest.fixture
def client(monkeypatch):
    fake = _FakeDB()
    monkeypatch.setattr(mod, "supabase_admin", fake)
    monkeypatch.setattr(mod, "_get_user_optional", AsyncMock(return_value={"id": "user-123"}))
    monkeypatch.setattr(mod, "require_admin", AsyncMock(return_value={"id": "admin-1"}))
    return TestClient(app), fake


def test_listening_safe_extra_keeps_allowlisted_shapes_and_drops_bad_keys_or_values(client):
    http, fake = client
    valid_uuid = "123e4567-e89b-12d3-a456-426614174000"
    valid_fb_id = "fb-1734250000123-abc9xy"

    resp = http.post(
        "/api/error-logs",
        json={
            "message": "TypeError: Cannot read properties of undefined (reading 'answer')",
            "stack": "TypeError at answer=secret",
            "url": "https://staging.averlearning.com/listening/exercise-book/attempts/" + valid_uuid + "/review?answer=library",
            "user_agent": "Mozilla/5.0 Private",
            "extra": {
                "type": "review_notes_load_failed",
                "implementation": "next",
                "environment": "staging",
                "release": "9b1d220fc06f",
                "doc_release": "abcdef1234567",
                "age_ms": 1450,
                "loaded_at": 1734250000,
                "line": 42,
                "col": 7,
                "api_request_id": valid_uuid,
                "api_ref": valid_fb_id,
                "digest": "1984321098",
                "filename": "https://staging.averlearning.com/_next/static/chunks/app/layout-1a2b3c.js?dpl=x",
                # Must all be dropped:
                "detail": "private user text",
                "answer": "library",
                "transcript": "full transcript text",
                "email": "learner@example.com",
            },
        },
    )
    assert resp.status_code == 200
    row = fake.rows[0]
    assert row["message"] == "Listening client error: TypeError"
    assert row["stack"] is None
    assert row["user_agent"] is None
    assert row["url"] == "/listening/exercise-book/attempts/[attemptId]/review"
    assert row["extra"] == {
        "type": "review_notes_load_failed",
        "implementation": "next",
        "environment": "staging",
        "release": "9b1d220fc06f",
        "doc_release": "abcdef1234567",
        "age_ms": 1450,
        "loaded_at": 1734250000,
        "line": 42,
        "col": 7,
        "api_request_id": valid_uuid,
        "api_ref": valid_fb_id,
        "digest": "1984321098",
        "filename": "/_next/static/chunks/app/layout-1a2b3c.js",
    }

    # Verify migration-stats reads Listening's kept implementation/release instead of untagged.
    stats = asyncio.run(mod.error_log_migration_stats(days=7, authorization="Bearer adm"))
    assert stats["rows"] == [
        {"implementation": "next", "release": "9b1d220fc06f", "total": 1, "undismissed": 1, "by_level": {"error": 1}},
    ]


def test_listening_safe_extra_rejects_malformed_values_and_non_str_int_types():
    out = mod._listening_safe_extra({
        "type": "library",  # single word without underscore -> dropped
        "implementation": "other",
        "environment": "local",
        "release": "123e4567-e89b-12d3-a456-426614174000",  # UUID with dashes != git sha
        "doc_release": "not-a-sha!",
        "age_ms": True,  # bool is a subclass of int in Python -> must be dropped
        "loaded_at": -5,
        "line": 12.5,
        "col": "7",
        "api_request_id": "NguyenVanA",
        "api_ref": "learner@example.com",
        "digest": "not-digits",
        "filename": "/api/listening/secret.js",
    })
    assert out is None
    assert mod._listening_safe_extra({"type": {"nested": "a_b"}, "col": ["1"]}) is None
    assert mod._listening_safe_extra({"filename": "/_next/static/../../secret.js"}) is None
    assert mod._listening_safe_extra(["not", "a", "dict"]) is None


def test_listening_route_pattern_and_message_allowlist_rules():
    assert mod._listening_route_pattern("/listening") == "/listening"
    assert mod._listening_route_pattern("/listening/programmes/form/abc?answer=x") == "/listening/programmes/form/[testId]"
    assert mod._listening_route_pattern("https://www.averlearning.com/listening/ielts/80-days/day-12#top") == "/listening/ielts/80-days/[day]"
    assert mod._listening_route_pattern("/listening/unknown/extra/path?q=1") == "/listening/[private]"
    assert mod._listening_route_pattern("/listening/ielts/bad.dot.segment") == "/listening/[private]"
    assert mod._listening_route_pattern("/login?next=/listening") == "/listening/[private]"

    assert mod._listening_safe_message("ChunkLoadError: Loading chunk 123 failed") == "Listening client error: ChunkLoadError"
    assert mod._listening_safe_message("DOMException: The play() request failed") == "Listening client error: DOMException"
    assert mod._listening_safe_message("SYNTHETIC_PRIVATE_NAME answer") == "Listening client error"
    assert mod._listening_safe_message("CustomPageName: answer") == "Listening client error"
    assert mod._listening_safe_message("TypeError_Leak: secret") == "Listening client error"
    assert mod._listening_safe_message("lowercaseError: secret") == "Listening client error"
    assert mod._listening_safe_message("Error: secret") == "Listening client error"


def test_listening_route_patterns_stay_synced_with_route_registry_mjs():
    registry_path = Path(__file__).resolve().parents[2] / "frontend" / "lib" / "route-registry.mjs"
    text = registry_path.read_text(encoding="utf-8")
    registry_routes = {
        m.group(1)
        for m in re.finditer(r"\{\s*route:\s*'([^']+)'", text)
        if m.group(1) == "/listening" or m.group(1).startswith("/listening/")
    }
    assert len(registry_routes) == 27
    assert len(mod._LISTENING_ROUTE_PATTERNS) == 27
    assert set(mod._LISTENING_ROUTE_PATTERNS) == registry_routes
