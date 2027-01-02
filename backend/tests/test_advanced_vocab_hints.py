"""Tests for GET /api/advanced-vocab/hints/{code} and speaking topic vocab map (SPK-ADV-VOCAB-HINTS-1)."""

from __future__ import annotations

import json
import re
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from main import app
from routers import advanced_vocab as mod
from services import advanced_vocab_service as service
from tests.advanced_vocab_samples import _sample_package, headword, sample_lessons  # noqa: F401

pytestmark = pytest.mark.usefixtures("sample_lessons")

_MAP_PATH = (
    Path(__file__).resolve().parents[2]
    / "frontend"
    / "lib"
    / "speaking-topic-vocab-map.json"
)
_VALID_CODE_RE = re.compile(r"^T(?:0[1-9]|[12][0-9]|30)$")


async def _auth(_authorization: str | None = None):
    return {"id": "00000000-0000-0000-0000-000000001090", "email": "learner@example.com"}


def test_hints_route_requires_auth():
    client = TestClient(app)
    resp = client.get("/api/advanced-vocab/hints/T01")
    assert resp.status_code == 401


def test_hints_route_returns_6_safe_items_with_public_audio_urls():
    client = TestClient(app)
    with patch.object(mod, "get_supabase_user", side_effect=_auth):
        resp = client.get("/api/advanced-vocab/hints/T01?n=6", headers={"Authorization": "Bearer tok"})

    assert resp.status_code == 200
    body = resp.json()
    assert body["code"] == "T01"
    assert body["lesson_id"] == "ADV-T01"
    assert body["title"] == "Invented topic 01"
    assert len(body["items"]) == 6

    serialized = json.dumps(body)
    for forbidden in ("activities", "adaptive_quiz", "controlled_rewrite", "audio_provenance", "assets/vocab-audio/"):
        assert forbidden not in serialized

    for item in body["items"]:
        assert "lexeme_id" not in item
        assert item["headword"]
        assert item["meaning_vi"]
        assert item["audio_headword"].startswith("/assets/advanced-vocab/versions/ADV-T01/")
        assert item["audio_headword"].endswith(".mp3")
        assert "/vocab/" in item["audio_headword"]


def test_hints_route_caps_n_at_6_and_supports_preferred_headwords():
    client = TestClient(app)
    first, second = headword("ADV-T01", 20), headword("ADV-T01", 9)
    with patch.object(mod, "get_supabase_user", side_effect=_auth):
        capped = client.get("/api/advanced-vocab/hints/T21?n=20", headers={"Authorization": "Bearer tok"})
        ordered = client.get(
            f"/api/advanced-vocab/hints/T01?n=6&headwords={first},UnknownWord,{second}",
            headers={"Authorization": "Bearer tok"},
        )
        invalid_n = client.get("/api/advanced-vocab/hints/T01?n=0", headers={"Authorization": "Bearer tok"})

    assert capped.status_code == 200
    assert len(capped.json()["items"]) == 6

    assert ordered.status_code == 200
    headwords = [item["headword"] for item in ordered.json()["items"]]
    assert len(headwords) == 6
    assert headwords[0] == first
    assert headwords[1] == second
    assert "UnknownWord" not in headwords

    assert invalid_n.status_code == 422


def test_hints_route_returns_404_for_unknown_code():
    client = TestClient(app)
    with patch.object(mod, "get_supabase_user", side_effect=_auth):
        for bad in ("T00", "T31", "T99", "ADV-T01", "unknown_code"):
            resp = client.get(f"/api/advanced-vocab/hints/{bad}", headers={"Authorization": "Bearer tok"})
            assert resp.status_code == 404, bad
            assert bad not in resp.text


def test_hints_loader_uses_lru_cache_and_returns_isolated_copies():
    service._load_static_hints_payload.cache_clear()
    first = service.topic_hints("T08", n=6)
    second = service.topic_hints("t08", n=6)
    info = service._load_static_hints_payload.cache_info()

    assert info.misses == 1
    assert info.hits >= 1
    assert first == second

    first["items"][0]["headword"] = "MUTATED"
    third = service.topic_hints("T08", n=6)
    assert third["items"][0]["headword"] != "MUTATED"


def test_speaking_topic_vocab_map_codes_and_normalized_duplicates():
    raw = json.loads(_MAP_PATH.read_text(encoding="utf-8"))
    assert len(raw) >= 100
    seen_normalized: dict[str, str] = {}
    for topic, entry in raw.items():
        norm = " ".join(topic.strip().lower().split())
        assert topic == norm, f"Unnormalized key in map: {topic!r}"
        code = entry["code"] if isinstance(entry, dict) else entry
        assert _VALID_CODE_RE.fullmatch(code), f"Invalid code {code!r} for {topic!r}"
        if norm in seen_normalized:
            assert seen_normalized[norm] == code
        seen_normalized[norm] = code
        payload = service.topic_hints(code, n=6)
        assert len(payload["items"]) == 6

    # Duplicate/whitespace variants map identically
    assert raw["shoes"]["code"] == raw["fashion and design"]["code"] == "T30"
