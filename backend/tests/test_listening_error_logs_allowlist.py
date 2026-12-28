"""Tests for Listening client error-log allowlist (LISTENING-CLIENT-ERROR-ALLOWLIST-1 / #195)."""

from __future__ import annotations

import asyncio
import json
import subprocess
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
        "filename": "next_static_script",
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
    script = (
        "import { pathToFileURL } from 'node:url';"
        "const mod = await import(pathToFileURL(process.argv[1]).href);"
        "console.log(JSON.stringify(mod.ROUTES.map((r) => r.route)));"
    )
    proc = subprocess.run(
        ["node", "--input-type=module", "-e", script, str(registry_path)],
        check=True,
        capture_output=True,
        text=True,
    )
    all_routes = json.loads(proc.stdout)
    registry_routes = {
        route
        for route in all_routes
        if route == "/listening" or route.startswith("/listening/")
    }
    assert len(registry_routes) == 27
    assert len(mod._LISTENING_ROUTE_PATTERNS) == 27
    assert set(mod._LISTENING_ROUTE_PATTERNS) == registry_routes


def test_all_27_concrete_routes_static_precedence_and_double_encoded_listening(client):
    http, fake = client
    concrete_samples = {
        "/listening/exercise-book": "/listening/exercise-book",
        "/listening/exercise-book/tests/test-123": "/listening/exercise-book/tests/[testId]",
        "/listening/exercise-book/attempts/att-1/review": "/listening/exercise-book/attempts/[attemptId]/review",
        "/listening": "/listening",
        "/listening/analytics": "/listening/analytics",
        "/listening/browse": "/listening/browse",
        "/listening/dictation": "/listening/dictation",
        "/listening/general": "/listening/general",
        "/listening/gist": "/listening/gist",
        "/listening/ielts": "/listening/ielts",
        "/listening/mcq": "/listening/mcq",
        "/listening/mini-test": "/listening/mini-test",
        "/listening/practice": "/listening/practice",
        "/listening/skills": "/listening/skills",
        "/listening/tests": "/listening/tests",
        "/listening/tf": "/listening/tf",
        "/listening/general/lesson-9": "/listening/general/[lessonId]",
        "/listening/ielts/abc-lesson": "/listening/ielts/[lessonId]",
        "/listening/ielts/80-days": "/listening/ielts/80-days",
        "/listening/ielts/80-days/day-15": "/listening/ielts/80-days/[day]",
        "/listening/lessons/lesson-42": "/listening/lessons/[lessonId]",
        "/listening/dictation/session": "/listening/dictation/session",
        "/listening/practice-run": "/listening/practice-run",
        "/listening/test/session": "/listening/test/session",
        "/listening/review": "/listening/review",
        "/listening/programmes/form/p-1": "/listening/programmes/form/[testId]",
        "/listening/programmes/result/att-2": "/listening/programmes/result/[attemptId]",
    }
    assert set(concrete_samples.values()) == set(mod._LISTENING_ROUTE_PATTERNS)
    for concrete, expected in concrete_samples.items():
        fake.rows.clear()
        resp = http.post("/api/error-logs", json={"message": "TypeError: x", "url": concrete})
        assert resp.status_code == 200
        assert fake.rows[0]["url"] == expected

    # Double-encoded /listening must still trigger Listening redaction and template match.
    fake.rows.clear()
    resp = http.post(
        "/api/error-logs",
        json={
            "message": "SYNTHETIC_SECRET",
            "stack": "secret stack",
            "url": "/%256cistening/general/lesson-1?answer=secret",
            "extra": {"answer": "secret"},
        },
    )
    assert resp.status_code == 200
    assert fake.rows[0]["message"] == "Listening client error"
    assert fake.rows[0]["stack"] is None
    assert fake.rows[0]["extra"] is None
    assert fake.rows[0]["url"] == "/listening/general/[lessonId]"


def test_malformed_urls_filename_bounds_control_chars_request_id_and_error_prefix(client):
    http, fake = client
    long_chunk = "a" * 260
    valid_uuid = "123e4567-e89b-12d3-a456-426614174000"
    valid_fb_id = "fb-1734250000123-abc9xy"

    # Malformed IPv6 bracketed authority must return 200 (never 500) and drop bad filename.
    resp = http.post(
        "/api/error-logs",
        json={
            "message": "\nTypeError: secret",
            "url": "https://[invalid/listening",
            "request_id": "SyntheticLearnerName",
            "extra": {"filename": "https://[invalid/_next/static/chunks/app.js"},
        },
    )
    assert resp.status_code == 200
    assert fake.rows[0]["message"] == "Listening client error"
    assert fake.rows[0]["url"] == "/listening/[private]"
    assert fake.rows[0]["request_id"] is None
    assert fake.rows[0]["extra"] is None

    # Control characters & >256-char filename dropped; 41-char prefix falls back; valid request_id kept.
    fake.rows.clear()
    resp2 = http.post(
        "/api/error-logs",
        json={
            "message": ("A" * 41) + "Error: secret",
            "url": "/listening/tests",
            "request_id": valid_uuid,
            "extra": {"filename": f"/_next/static/chunks/{long_chunk}.js"},
        },
    )
    assert resp2.status_code == 200
    assert fake.rows[0]["message"] == "Listening client error"
    assert fake.rows[0]["request_id"] == valid_uuid
    assert fake.rows[0]["extra"] is None

    assert mod._listening_safe_extra({"filename": "/_next/static/chunks/a\nb.js"}) is None
    assert mod._listening_safe_extra({"filename": "/_next/static/chunks/a\rb.js"}) is None
    assert mod._listening_safe_extra({"filename": "/_next/static/chunks/a\tb.js"}) is None
    assert mod._listening_safe_extra({"filename": "/_next/static/chunks/a%0ab.js"}) is None

    fake.rows.clear()
    resp3 = http.post(
        "/api/error-logs",
        json={
            "message": "TypeError: detail",
            "url": "/listening/tests",
            "request_id": valid_fb_id,
        },
    )
    assert resp3.status_code == 200
    assert fake.rows[0]["message"] == "Listening client error: TypeError"
    assert fake.rows[0]["request_id"] == valid_fb_id


def test_right_shape_but_unknown_client_text_is_never_stored(client):
    """Synthetic strings that pass every shape check must still be dropped."""
    http, fake = client
    resp = http.post(
        "/api/error-logs",
        json={
            "message": "SyntheticLearnerError: synthetic",
            "url": "/listening/tests",
            "extra": {
                "type": "synthetic_learner_name",
                "filename": "/_next/static/synthetic-learner-name.js",
                "implementation": "next",
            },
        },
    )
    assert resp.status_code == 200
    row = fake.rows[0]
    assert "synthetic" not in json.dumps(row).lower()
    assert row["message"] == "Listening client error"
    assert row["extra"] == {"implementation": "next", "filename": "next_static_script"}


@pytest.mark.parametrize("event_type", sorted(mod._LISTENING_EVENT_TYPES))
def test_known_event_types_stay_traceable(event_type):
    assert mod._listening_safe_extra({"type": event_type}) == {"type": event_type}


def test_known_messages_stay_traceable():
    assert mod._listening_safe_message("Uncaught TypeError: x") == "Listening client error: TypeError"
    assert (
        mod._listening_safe_message("MOCK/LISTENING: no answer save has reached the server")
        == "Listening client error: no_answer_save_reached_server"
    )
    assert mod._listening_safe_message("MOCK/LISTENING: synthetic") == "Listening client error"
