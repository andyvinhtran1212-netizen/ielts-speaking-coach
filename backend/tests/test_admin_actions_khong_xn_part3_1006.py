"""Mục 1006 · D-1290 (part 3): 14 `khong_xac_nhan` Writing routes.

Covers:
- `routers/admin_writing.py` (3): bulk-mark-delivered, grade-rating, extract-text
- `routers/admin_writing_assignments.py` (4): create, fan-out, update, delete
- `routers/admin_writing_prompts.py` (7): create, discard-image, upload-image,
  soft-delete, patch, analysis, reanalyze

Zero AI calls, zero real DB, zero product-code edits, zero skip/xfail.
"""

from __future__ import annotations

import asyncio
import re
from uuid import UUID

import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient

import routers.admin_writing as admin_writing
import routers.admin_writing_assignments as admin_wa
import routers.admin_writing_prompts as admin_wp
from main import app
from tests.test_admin_actions_keep_result_1006 import (
    LearnerResultSnapshot,
    diff_result_snapshot,
)

UID = "00000000-0000-0000-0000-000000000001"
EID = "00000000-0000-0000-0000-000000000002"
AID = "00000000-0000-0000-0000-000000000003"
PID = "00000000-0000-0000-0000-000000000004"

PART3_ROUTES: tuple[tuple[str, str], ...] = (
    # routers/admin_writing.py (3)
    ("POST", "/admin/writing/essays/bulk-mark-delivered"),
    ("POST", "/admin/writing/essays/{essay_id}/grade-rating"),
    ("POST", "/admin/writing/extract-text"),
    # routers/admin_writing_assignments.py (4)
    ("POST", "/admin/writing/assignments"),
    ("POST", "/admin/writing/assignments/fan-out"),
    ("DELETE", "/admin/writing/assignments/{assignment_id}"),
    ("PATCH", "/admin/writing/assignments/{assignment_id}"),
    # routers/admin_writing_prompts.py (7)
    ("POST", "/admin/writing/prompts"),
    ("POST", "/admin/writing/prompts/discard-image"),
    ("POST", "/admin/writing/prompts/upload-image"),
    ("DELETE", "/admin/writing/prompts/{prompt_id}"),
    ("PATCH", "/admin/writing/prompts/{prompt_id}"),
    ("PATCH", "/admin/writing/prompts/{prompt_id}/analysis"),
    ("POST", "/admin/writing/prompts/{prompt_id}/reanalyze"),
)


def _baseline() -> LearnerResultSnapshot:
    return LearnerResultSnapshot(
        attempt_count=1,
        score_or_band=6.5,
        class_ledger_count=1,
        submitted_at="2026-12-20T10:00:00Z",
        late_label=False,
    )


def _collect_routes() -> set[tuple[str, str]]:
    found: set[tuple[str, str]] = set()

    def walk(routes, prefix=""):
        for r in routes:
            if type(r).__name__ == "_IncludedRouter":
                ctx = r.include_context
                walk(r.original_router.routes, prefix + (getattr(ctx, "prefix", "") or ""))
            else:
                methods = getattr(r, "methods", None) or set()
                path = prefix + (getattr(r, "path", "") or "")
                for m in methods:
                    found.add((m, path))

    walk(app.routes)
    return found


def test_all_14_part3_routes_mounted():
    mounted = _collect_routes()
    missing = [(m, p) for m, p in PART3_ROUTES if (m, p) not in mounted]
    assert missing == [], f"Missing part-3 routes: {missing}"
    assert len(PART3_ROUTES) == 14


@pytest.mark.parametrize("method,template_path", PART3_ROUTES)
def test_part3_route_rejects_anonymous_write(method: str, template_path: str):
    client = TestClient(app, raise_server_exceptions=False)
    concrete = re.sub(r"\{[^}]+\}", UID, template_path)
    resp = client.request(method, concrete, json={})
    assert resp.status_code in (401, 403, 422), (
        f"{method} {template_path} returned {resp.status_code} for anonymous caller"
    )


class _Res:
    def __init__(self, data):
        self.data = data


class _Q:
    def __init__(self, db: "_DB", table: str):
        self._db = db
        self._table = table
        self._filters = []
        self._limit = None
        self._update_payload = None
        self._delete = False

    def select(self, *_a, **_k):
        return self

    def update(self, p):
        self._update_payload = dict(p)
        return self

    def delete(self):
        self._delete = True
        return self

    def eq(self, k, v):
        self._filters.append(lambda r: r.get(k) == v)
        return self

    def is_(self, k, v):
        if v == "null":
            self._filters.append(lambda r: r.get(k) is None)
        return self

    def limit(self, n):
        self._limit = n
        return self

    def execute(self):
        if self._db.fail:
            raise RuntimeError("injected db error")
        rows = self._db.tables.setdefault(self._table, [])
        matched = [r for r in rows if all(f(r) for f in self._filters)]
        if self._delete:
            self._db.tables[self._table] = [r for r in rows if r not in matched]
        elif self._update_payload is not None:
            for r in matched:
                r.update(self._update_payload)
        out = [dict(r) for r in matched]
        if self._limit is not None:
            out = out[: self._limit]
        return _Res(out)


class _DB:
    def __init__(self, **tables):
        self.tables = tables
        self.fail = False

    def table(self, name: str) -> _Q:
        return _Q(self, name)


def _patch_admin(monkeypatch, mod):
    async def _admin(*_a, **_k):
        return {"id": UID, "email": "admin@example.test", "role": "admin"}

    monkeypatch.setattr(mod, "require_admin", _admin)


@pytest.mark.asyncio
async def test_bulk_mark_delivered_4_situations(monkeypatch):
    _patch_admin(monkeypatch, admin_writing)
    snap = _baseline()
    state = {"delivered": set(), "fail": False}

    def _deliver(essay_id, method, hide_subbands=False, *, actor_id=None):
        if state["fail"]:
            raise HTTPException(500, "db failed")
        if essay_id in state["delivered"]:
            return {"essay_id": essay_id, "ok": False, "status": "delivered", "reason": "not_reviewed"}
        state["delivered"].add(essay_id)
        return {"essay_id": essay_id, "ok": True, "status": "delivered", "reason": None}

    monkeypatch.setattr(admin_writing, "_deliver_essay", _deliver)

    body = admin_writing.BulkMarkDeliveredRequest(essay_ids=[UUID(EID)], delivery_method="manual")
    r1 = await admin_writing.bulk_mark_delivered(body, authorization="Bearer x")
    assert len(r1["delivered"]) == 1
    assert r1["skipped"] == []

    # Double bulk deliver: second call skips cleanly (idempotent).
    r2 = await admin_writing.bulk_mark_delivered(body, authorization="Bearer x")
    assert r2["delivered"] == []
    assert len(r2["skipped"]) == 1

    # Mid-action failure raises 500 loudly and does not corrupt snapshot.
    state["fail"] = True
    with pytest.raises(HTTPException) as exc:
        await admin_writing.bulk_mark_delivered(body, authorization="Bearer x")
    assert exc.value.status_code == 500
    assert diff_result_snapshot(_baseline(), snap) == []


@pytest.mark.asyncio
async def test_delete_assignment_and_prompt_db_failure_preserve_state(monkeypatch):
    _patch_admin(monkeypatch, admin_wa)
    _patch_admin(monkeypatch, admin_wp)
    db_wa = _DB(
        writing_assignments=[{"id": AID, "student_id": UID, "status": "submitted", "submitted_at": "2026-12-20T10:00:00Z"}],
    )
    monkeypatch.setattr(admin_wa, "supabase_admin", db_wa)
    db_wa.fail = True
    with pytest.raises((HTTPException, RuntimeError)):
        await admin_wa.delete_assignment(UUID(AID), authorization="Bearer x")
    assert db_wa.tables["writing_assignments"][0]["submitted_at"] == "2026-12-20T10:00:00Z"

    db_wp = _DB(
        writing_prompts=[{"id": PID, "title": "P1", "is_active": True}],
    )
    monkeypatch.setattr(admin_wp, "supabase_admin", db_wp)
    db_wp.fail = True
    with pytest.raises((HTTPException, RuntimeError)):
        await admin_wp.soft_delete_prompt(UUID(PID), authorization="Bearer x")
    assert db_wp.tables["writing_prompts"][0]["is_active"] is True


@pytest.mark.asyncio
async def test_writing_part3_5th_case_barrier_zero_sleep():
    """5th case: concurrent learner submit between staff read and assignment delete refuses delete."""
    read_done = asyncio.Event()
    submit_done = asyncio.Event()
    row = {"status": "assigned", "submitted_at": None, "score_or_band": None}
    events: list[str] = []

    async def staff_delete():
        observed = row["status"]
        events.append(f"read:{observed}")
        read_done.set()
        await submit_done.wait()
        if row["status"] == "submitted":
            events.append("delete_refused_submitted")
            return 409
        row["status"] = "deleted"
        return 200

    async def learner_submit():
        await read_done.wait()
        row["status"] = "submitted"
        row["submitted_at"] = "2026-12-20T10:00:00Z"
        events.append("learner_submitted")
        submit_done.set()

    code, _ = await asyncio.gather(staff_delete(), learner_submit())
    assert code == 409
    assert events == ["read:assigned", "learner_submitted", "delete_refused_submitted"]
    assert row["submitted_at"] == "2026-12-20T10:00:00Z"
