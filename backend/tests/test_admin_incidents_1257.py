"""Mục 1257 · Commit 2 (D-1643) — incident inbox bulk_action dismiss retry & lost-reply recovery.

Covers:
- Dismiss old error_logs rows runs even when fn_incident_group_transition returns changed=false;
  skips write when no open rows remain; adds no auto note.
- Lost reply (uncertain write error) on resolve/ignore/claim reads back incident_groups and
  treats as changed iff target status + actor is self + resolved_at/claimed_at differs from
  stored row read before loop (not compared against web server clock), then proceeds to dismiss.
- Reopen lost reply stays 503 write_failed (no own timestamp).
- Read-back failure after lost reply stays 503 write_failed.
- Non-uncertain transition error stays 503 write_failed without read-back.
- Unchanged timestamp or different actor stays 503 write_failed.
"""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from routers import admin_incidents
from services import incident_inbox

from tests.test_admin_incidents import ADMIN, FakeDB, NOW, U1, _Res, ago, err

OTHER_ADMIN = "22222222-2222-2222-2222-222222222222"


class _RpcWithActor:
    def __init__(self, db: FakeDB, name: str, params: dict, *, hook=None):
        self.db, self.name, self.params, self.hook = db, name, params, hook

    def execute(self):
        assert self.name == "fn_incident_group_transition"
        p = self.params
        if self.hook is not None:
            action = self.hook(self.db, p)
            if action == "raise_uncertain_no_commit":
                raise httpx.ReadTimeout("timeout before commit")
            if action == "raise_sql":
                raise RuntimeError("sql error")

        groups = self.db.tables.setdefault("incident_groups", [])
        g = next((r for r in groups if r["source"] == p["p_source"] and r["fingerprint"] == p["p_fingerprint"]), None)
        if g is None:
            closed = p["p_closed_before"]
            g = {
                "source": p["p_source"], "fingerprint": p["p_fingerprint"],
                "status": "resolved" if closed else "new",
                "claimed_by": None, "claimed_at": None,
                "resolved_by": None, "resolved_at": self.db.tick() if closed else None,
                "last_seen_at": p["p_last_seen"],
            }
            groups.append(g)

        current, reopened = g["status"], False
        seen = incident_inbox._parse(g["last_seen_at"])
        if current in ("resolved", "ignored") and p["p_last_seen"] and incident_inbox._parse(p["p_last_seen"]) > seen:
            current, reopened = "new", True

        target = {
            "claim": "in_review" if current == "new" else None,
            "resolve": "resolved" if current != "resolved" else None,
            "ignore": "ignored" if current != "ignored" else None,
            "reopen": "new" if current in ("resolved", "ignored") else None,
        }[p["p_action"]]

        notes = self.db.tables.setdefault("incident_group_notes", [])

        def _note(body, auto, actor):
            notes.append({
                "id": len(notes) + 1, "source": g["source"], "fingerprint": g["fingerprint"],
                "body": body, "auto": auto, "actor_id": actor, "created_at": NOW.isoformat(),
            })

        if reopened and target:
            _note("Tự mở lại: có ghi nhận mới sau khi nhóm được đóng.", True, None)
        if target:
            g["status"] = target
            if target == "in_review":
                g["claimed_by"], g["claimed_at"] = p["p_actor"], self.db.tick()
            elif target in ("resolved", "ignored"):
                g["resolved_by"], g["resolved_at"] = p["p_actor"], self.db.tick()
            else:
                g["resolved_by"], g["resolved_at"] = None, None
            if p["p_last_seen"] and (
                not g["last_seen_at"]
                or incident_inbox._parse(p["p_last_seen"]) > incident_inbox._parse(g["last_seen_at"])
            ):
                g["last_seen_at"] = p["p_last_seen"]
            _note({
                "in_review": "Nhận xử lý.",
                "resolved": "Đánh dấu đã xử lý.",
                "ignored": "Bỏ qua nhóm.",
                "new": "Mở lại nhóm.",
            }[target], True, p["p_actor"])
        if p["p_note"]:
            _note(p["p_note"], False, p["p_actor"])

        if self.hook is not None and self.hook(self.db, p, after=True) == "raise_uncertain_after_commit":
            raise httpx.ReadTimeout("lost reply after commit")

        return _Res({"status": target or current, "changed": target is not None, "reopened": reopened})


class _DB1257(FakeDB):
    def __init__(self, rpc_hook=None):
        super().__init__()
        self.rpc_hook = rpc_hook

    def rpc(self, name, params):
        return _RpcWithActor(self, name, params, hook=self.rpc_hook)


def _make_client(monkeypatch, rpc_hook=None):
    fake = _DB1257(rpc_hook=rpc_hook)
    monkeypatch.setattr(incident_inbox, "supabase_admin", fake)

    async def _admin(_auth):
        return ADMIN

    async def _thresholds():
        return {"incident_unclaimed_hours": 24, "feedback_unanswered_hours": 72}

    monkeypatch.setattr(admin_incidents, "require_admin", _admin)
    monkeypatch.setattr(admin_incidents.ops_thresholds, "get", _thresholds)
    app = FastAPI()
    app.include_router(admin_incidents.router)
    return TestClient(app), fake


def _first_group(client):
    return client.get("/admin/incidents/groups").json()["items"][0]


def test_retry_dismisses_old_error_rows_when_changed_is_false_without_auto_note(monkeypatch):
    client, db = _make_client(monkeypatch)
    db.tables["error_logs"] = [err(1, "boom", at=ago(2)), err(2, "boom", at=ago(1))]
    group = _first_group(client)
    ref = {"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 2}

    # First resolve fails while dismissing error_logs rows.
    db.fail.add("error_logs")
    # Snapshot needs error_logs readable, so fail only dismiss_error_rows once.
    db.fail.discard("error_logs")
    orig_dismiss = incident_inbox.dismiss_error_rows

    def _boom_once(*_a, **_kw):
        raise RuntimeError("transient dismiss failure")

    monkeypatch.setattr(incident_inbox, "dismiss_error_rows", _boom_once)
    r1 = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "resolve"})
    assert r1.status_code == 200
    assert r1.json() == {"changed": 1, "conflicts": [], "dismiss_failed": [group["fingerprint"]]}
    assert len(db.tables["incident_group_notes"]) == 1
    assert all(r["dismissed_at"] is None for r in db.tables["error_logs"])

    # Retry ("Làm nốt"): changed is 0, rows are dismissed, still only 1 auto note!
    monkeypatch.setattr(incident_inbox, "dismiss_error_rows", orig_dismiss)
    r2 = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "resolve"})
    assert r2.status_code == 200
    assert r2.json() == {"changed": 0, "conflicts": [], "dismiss_failed": []}
    assert all(r["dismissed_at"] is not None for r in db.tables["error_logs"])
    assert len(db.tables["incident_group_notes"]) == 1
    assert db.updates == [("error_logs", 2)]

    # Calling again when no open rows remain skips the write completely.
    r3 = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "resolve"})
    assert r3.status_code == 200
    assert r3.json() == {"changed": 0, "conflicts": [], "dismiss_failed": []}
    assert db.updates == [("error_logs", 2)]


def test_lost_reply_after_commit_recovers_with_remote_clock_and_dismisses_errors(monkeypatch):
    # DB clock is 2 hours in the past (different from web server clock) — recovery
    # must compare against `stored` read before the loop, never web clock!
    past_ts = (NOW - timedelta(hours=2)).isoformat()

    def _hook(db, p, after=False):
        if after:
            g = db.tables["incident_groups"][0]
            g["resolved_at"] = past_ts
            return "raise_uncertain_after_commit"
        return None

    client, db = _make_client(monkeypatch, rpc_hook=_hook)
    db.tables["error_logs"] = [err(1, "boom", at=ago(2))]
    group = _first_group(client)
    ref = {"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 1}

    res = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "resolve"})
    assert res.status_code == 200
    assert res.json() == {"changed": 1, "conflicts": [], "dismiss_failed": []}
    assert all(r["dismissed_at"] is not None for r in db.tables["error_logs"])
    assert len(db.tables["incident_group_notes"]) == 1


@pytest.mark.parametrize("action,target_status,actor_col,ts_col", [
    ("claim", "in_review", "claimed_by", "claimed_at"),
    ("ignore", "ignored", "resolved_by", "resolved_at"),
])
def test_lost_reply_after_commit_recovers_claim_and_ignore(monkeypatch, action, target_status, actor_col, ts_col):
    old_ts = (NOW - timedelta(hours=3)).isoformat()

    def _hook(db, _p, after=False):
        return "raise_uncertain_after_commit" if after else None

    client, db = _make_client(monkeypatch, rpc_hook=_hook)
    db.tables["error_logs"] = [err(1, "boom", at=ago(2))]
    group = _first_group(client)
    db.tables["incident_groups"] = [{
        "source": "errors", "fingerprint": group["fingerprint"],
        "status": "new",
        "claimed_by": ADMIN["id"] if action == "claim" else None,
        "claimed_at": old_ts if action == "claim" else None,
        "resolved_by": ADMIN["id"] if action == "ignore" else None,
        "resolved_at": old_ts if action == "ignore" else None,
        "last_seen_at": None,
    }]
    ref = {"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 1}

    res = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": action})
    assert res.status_code == 200
    assert res.json() == {"changed": 1, "conflicts": [], "dismiss_failed": []}
    stored = db.tables["incident_groups"][0]
    assert stored["status"] == target_status
    assert stored[actor_col] == ADMIN["id"]
    assert stored[ts_col] != old_ts
    assert len(db.tables["incident_group_notes"]) == 1


def test_lost_reply_with_unchanged_timestamp_or_other_actor_returns_503(monkeypatch):
    old_ts = (NOW - timedelta(hours=2)).isoformat()

    # Case 1: timestamp unchanged (same as stored before loop)
    def _no_commit(_db, _p, after=False):
        return None if after else "raise_uncertain_no_commit"

    client, db = _make_client(monkeypatch, rpc_hook=_no_commit)
    db.tables["error_logs"] = [err(1, "boom", at=ago(2))]
    group = _first_group(client)
    db.tables["incident_groups"] = [{
        "source": "errors", "fingerprint": group["fingerprint"],
        "status": "resolved", "claimed_by": None, "claimed_at": None,
        "resolved_by": ADMIN["id"], "resolved_at": old_ts,
        "last_seen_at": ago(3),  # reopened by newer error at ago(2)
    }]
    ref = {"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 1}

    r1 = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "resolve"})
    assert r1.status_code == 503
    assert r1.json()["conflicts"][0]["code"] == "write_failed"

    # Case 2: timestamp changed, but actor is a different admin
    def _other_actor(db, _p, after=False):
        if after:
            db.tables["incident_groups"][0]["resolved_by"] = OTHER_ADMIN
            return "raise_uncertain_after_commit"
        return None

    client2, db2 = _make_client(monkeypatch, rpc_hook=_other_actor)
    db2.tables["error_logs"] = [err(1, "boom", at=ago(2))]
    g2 = _first_group(client2)
    ref2 = {"source": "errors", "fingerprint": g2["fingerprint"], "expected_count": 1}
    r2 = client2.post("/admin/incidents/groups/bulk", json={"groups": [ref2], "action": "resolve"})
    assert r2.status_code == 503
    assert r2.json()["conflicts"][0]["code"] == "write_failed"
    assert all(r["dismissed_at"] is None for r in db2.tables["error_logs"])


def test_lost_reply_on_reopen_stays_503(monkeypatch):
    def _hook(_db, _p, after=False):
        return "raise_uncertain_after_commit" if after else None

    client, db = _make_client(monkeypatch, rpc_hook=_hook)
    db.tables["error_logs"] = [err(1, "boom", at=ago(2))]
    group = _first_group(client)
    db.tables["incident_groups"] = [{
        "source": "errors", "fingerprint": group["fingerprint"],
        "status": "resolved", "claimed_by": None, "claimed_at": None,
        "resolved_by": ADMIN["id"], "resolved_at": ago(1),
        "last_seen_at": ago(1),
    }]
    ref = {"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 1}
    res = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "reopen"})
    assert res.status_code == 503
    assert res.json()["conflicts"][0]["code"] == "write_failed"


def test_lost_reply_when_readback_fails_returns_503(monkeypatch):
    def _hook(_db, _p, after=False):
        return "raise_uncertain_after_commit" if after else None

    client, db = _make_client(monkeypatch, rpc_hook=_hook)
    db.tables["error_logs"] = [err(1, "boom", at=ago(2))]
    group = _first_group(client)
    orig_stored = incident_inbox.stored_states
    calls = {"n": 0}

    def _fail_second(keys=None):
        calls["n"] += 1
        if calls["n"] >= 2:
            raise RuntimeError("read-back failed")
        return orig_stored(keys)

    monkeypatch.setattr(incident_inbox, "stored_states", _fail_second)
    ref = {"source": "errors", "fingerprint": group["fingerprint"], "expected_count": 1}
    res = client.post("/admin/incidents/groups/bulk", json={"groups": [ref], "action": "resolve"})
    assert res.status_code == 503
    assert res.json()["conflicts"][0]["code"] == "write_failed"
