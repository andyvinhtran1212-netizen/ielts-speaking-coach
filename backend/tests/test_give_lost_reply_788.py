"""Tests for Mục 788 (D-985) — CLASS-GIVE-LOST-REPLY-1 (backend portion)."""

from __future__ import annotations

import asyncio
import uuid

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from routers import admin_class_assignments as adm

RID = "11111111-1111-4111-8111-111111111111"
SK = {
    "speaking": dict(skill="speaking", kind="daily", content_id="t", mode="practice", part=1),
    "reading": dict(skill="reading", kind="daily", content_id="t"),
    "listening": dict(skill="listening", kind="daily", content_id="t"),
}


@pytest.fixture
def env(monkeypatch):
    store: list[dict] = []

    class Q:
        def __init__(self, table: str):
            self.table = table
            self.filters: list = []

        def select(self, *_a, **_k):
            return self

        def eq(self, key, val):
            self.filters.append(lambda r: r.get(key) == val)
            return self

        def contains(self, key, val):
            self.filters.append(
                lambda r: all((r.get(key) or {}).get(a) == b for a, b in val.items())
            )
            return self

        def limit(self, *_a):
            return self

        def execute(self):
            if self.table == "class_assignments":
                rows = store
            elif self.table.endswith("_tests"):
                rows = [
                    {
                        "id": "t",
                        "title": "T",
                        "status": "published",
                        "is_public": True,
                        "assembled_audio_storage_path": "x",
                    }
                ]
            else:
                rows = []
            return type("R", (), {"data": [r for r in rows if all(f(r) for f in self.filters)]})()

    db = type("D", (), {"table": lambda _self, name: Q(name)})()

    async def ok(_a):
        return {"id": "ad"}

    monkeypatch.setattr(adm, "supabase_admin", db)
    monkeypatch.setattr(adm, "require_admin", ok)
    monkeypatch.setattr(adm, "_require_cohort", lambda c: {"id": c, "is_active": True})
    monkeypatch.setattr(adm, "_require_active_cohort", lambda c: None)
    monkeypatch.setattr(adm, "_paged", lambda *_a, **_k: [])
    monkeypatch.setattr(adm, "_resolve_speaking_topic", lambda c, b: ("t", {"topic": "x"}))
    monkeypatch.setattr(adm.blackeye, "is_blackeye", lambda r: False)

    def create(_db, **k):
        row = {
            "id": str(len(store)),
            "cohort_id": k["cohort_id"],
            "skill": k["skill"],
            "content_config": k["content_config"],
        }
        store.append(row)
        return row

    monkeypatch.setattr(adm, "create_class_assignment", create)

    def give(skill: str, **kw):
        return asyncio.run(
            adm.create_assignment(
                "c",
                adm.AssignmentCreate(title=kw.pop("title", "A"), **SK[skill], **kw),
                None,
            )
        )

    return store, give


@pytest.mark.parametrize("skill", list(SK))
def test_give_request_id_retry_all_four_cases(env, skill):
    store, give = env
    # 1) Same give_request_id + same content -> one assignment, replayed=True.
    first = give(skill, give_request_id=RID)
    second = give(skill, give_request_id=RID)
    assert len(store) == 1
    assert second["replayed"] is True
    assert second["id"] == first["id"]

    # 2) Same give_request_id + different content -> 409 conflict.
    with pytest.raises(HTTPException) as exc:
        give(skill, give_request_id=RID, title="B")
    assert exc.value.status_code == 409
    assert len(store) == 1

    # 3) New give_request_id -> creates second assignment.
    give(skill, give_request_id=str(uuid.uuid4()))
    assert len(store) == 2

    # 4) No give_request_id -> legacy behavior (always creates a new row, no key stamped).
    give(skill)
    give(skill)
    assert len(store) == 4
    assert "give_request_id" not in store[-1]["content_config"]


def test_grammar_diagnostic_still_rejects_give_request_id():
    with pytest.raises(ValidationError):
        adm.AssignmentCreate(
            title="Diagnostic",
            skill="grammar",
            kind="daily",
            give_request_id=RID,
        )
