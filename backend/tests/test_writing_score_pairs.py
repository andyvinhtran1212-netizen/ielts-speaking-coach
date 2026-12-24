"""SCOREPAIR-0102 backend suite — scenarios, failure isolation, scope & reconcile."""

from __future__ import annotations

import json
import logging
from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from routers import admin_instructor_queue, admin_writing
from scripts import writing_score_pairs_reconcile as reconcile_script
from services import cohort_assignment_service, instructor_workflow, runtime_flags, writing_score_pairs


class _NotProxy:
    def __init__(self, query: "_FakeQuery"):
        self._query = query

    def is_(self, col: str, val: object):
        self._query._filters.append(("not_is", col, val))
        return self._query


class _FakeQuery:
    def __init__(self, db: "_FakeScorePairDB", table: str):
        self._db = db
        self._table = table
        self._op = "select"
        self._payload = None
        self._filters: list[tuple[str, str, object]] = []
        self._limit: int | None = None
        self._range: tuple[int, int] | None = None
        self._order_by: tuple[str, bool] | None = None
        self._on_conflict: str | None = None
        self._ignore_duplicates = False
        self.not_ = _NotProxy(self)

    def select(self, _cols: str = "*"):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = deepcopy(payload)
        return self

    def upsert(self, payload, *, on_conflict: str = "", ignore_duplicates: bool = False):
        self._op = "upsert"
        self._payload = deepcopy(payload)
        self._on_conflict = on_conflict
        self._ignore_duplicates = ignore_duplicates
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = deepcopy(payload)
        return self

    def eq(self, col: str, val: object):
        self._filters.append(("eq", col, val))
        return self

    def in_(self, col: str, vals):
        self._filters.append(("in", col, list(vals)))
        return self

    def is_(self, col: str, val: object):
        self._filters.append(("is", col, val))
        return self

    def gte(self, col: str, val: object):
        self._filters.append(("gte", col, val))
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def order(self, col: str, desc: bool = False):
        self._order_by = (col, desc)
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self._filters:
            rv = row.get(col)
            if kind == "eq":
                if (str(rv) if rv is not None else None) != (str(val) if val is not None else None):
                    return False
            elif kind == "in":
                if rv not in val and (str(rv) if rv is not None else None) not in [str(x) for x in val]:
                    return False
            elif kind == "is":
                if val in (None, "null") and rv is not None:
                    return False
            elif kind == "not_is":
                if val in (None, "null") and rv is None:
                    return False
            elif kind == "gte":
                if rv is None:
                    return False
                rv_dt = writing_score_pairs.parse_utc_datetime(rv)
                val_dt = writing_score_pairs.parse_utc_datetime(val)
                if rv_dt is not None and val_dt is not None:
                    if rv_dt < val_dt:
                        return False
                elif str(rv) < str(val):
                    return False
        return True

    def execute(self):
        self._db.query_log.append((self._table, self._op))
        if self._db.fail_on.get((self._table, self._op)):
            raise RuntimeError(f"injected failure on {self._table}.{self._op}")
        rows = self._db.tables.setdefault(self._table, [])

        if self._op == "select":
            matched = [deepcopy(r) for r in rows if self._matches(r)]
            if self._order_by is not None:
                col, desc = self._order_by
                matched.sort(
                    key=lambda r: (
                        (0, float(r.get(col)))
                        if isinstance(r.get(col), (int, float))
                        else (1, str(r.get(col) or ""))
                    ),
                    reverse=desc,
                )
            if self._range is not None:
                start, end = self._range
                matched = matched[start:end + 1]
            if self._limit is not None:
                matched = matched[:self._limit]
            return SimpleNamespace(data=matched)

        if self._op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(deepcopy(self._payload))
                    updated.append(deepcopy(r))
            return SimpleNamespace(data=updated)

        if self._op == "insert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for item in items:
                row = deepcopy(item)
                if "id" not in row:
                    if self._table in ("writing_ai_score_snapshots", "writing_score_pairs"):
                        row["id"] = self._db.next_id(self._table)
                    else:
                        row["id"] = str(uuid4())
                if self._table == "writing_score_pairs":
                    key = row.get("delivery_key")
                    if any(existing.get("delivery_key") == key for existing in rows):
                        raise RuntimeError("23505 duplicate key value violates unique constraint")
                rows.append(row)
                inserted.append(deepcopy(row))
            return SimpleNamespace(data=inserted)

        if self._op == "upsert":
            items = self._payload if isinstance(self._payload, list) else [self._payload]
            inserted = []
            for item in items:
                row = deepcopy(item)
                if self._on_conflict == "delivery_key" and self._ignore_duplicates:
                    if any(existing.get("delivery_key") == row.get("delivery_key") for existing in rows):
                        continue
                if "id" not in row:
                    row["id"] = self._db.next_id(self._table)
                rows.append(row)
                inserted.append(deepcopy(row))
            return SimpleNamespace(data=inserted)

        raise AssertionError(f"Unsupported op {self._op}")


class _FakeScorePairDB:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "runtime_flags":                [],
            "users":                        [],
            "writing_essays":               [],
            "writing_feedback":             [],
            "writing_feedback_current":     [],
            "writing_ai_score_snapshots":   [],
            "writing_score_pairs":          [],
            "writing_assignments":          [],
            "class_assignment_items":       [],
            "class_assignments":            [],
            "cohorts":                      [],
            "students":                     [],
            "student_cohort_memberships":   [],
            "instructor_reviews":           [],
        }
        self._seq: dict[str, int] = {}
        self.fail_on: dict[tuple[str, str], bool] = {}
        self.query_log: list[tuple[str, str]] = []

    def next_id(self, table: str) -> int:
        self._seq[table] = self._seq.get(table, 0) + 1
        return self._seq[table]

    def table(self, name: str) -> _FakeQuery:
        return _FakeQuery(self, name)

    def rpc(self, name: str, params: dict):
        db = self

        class _RpcCall:
            def execute(self_inner):
                assert name == "fn_deliver_writing_essay"
                eid = params["p_essay_id"]
                essay = next((e for e in db.tables["writing_essays"] if str(e["id"]) == str(eid)), None)
                if not essay:
                    return SimpleNamespace(data=[{"ok": False, "reason": "not_found"}])
                if essay["status"] != "reviewed":
                    return SimpleNamespace(data=[{"ok": False, "reason": "not_reviewed", "status": essay["status"]}])
                essay["status"] = "delivered"
                essay["delivered_at"] = db.next_delivered_at()
                essay["delivery_method"] = params["p_method"]
                essay["hide_subbands"] = bool(params.get("p_hide_subbands", False))
                return SimpleNamespace(data=[{"ok": True, "status": "delivered"}])

        return _RpcCall()

    def next_delivered_at(self) -> str:
        n = self.next_id("_delivered_ts")
        return f"2026-12-07T04:{10 + n:02d}:00+00:00"


def _seed_class_essay(
    db: _FakeScorePairDB,
    *,
    essay_id: str | None = None,
    status: str = "reviewed",
    task_type: str = "task2",
    overall: float = 6.5,
    bands: tuple[float | None, float | None, float | None, float | None] = (7.0, 6.0, 6.5, 6.5),
    cohort_id: str | None = None,
    with_cohort: bool = True,
    with_snapshot: bool = True,
    sitting_id: str | None = None,
    review_mode: str | None = None,
    fb_source: str | None = "ai_pro",
    delivered_at: str | None = None,
    delivery_method: str | None = None,
) -> dict:
    eid = essay_id or str(uuid4())
    fb_id = str(uuid4())
    cohort = cohort_id or str(uuid4())
    wa_id = str(uuid4())
    ca_id = str(uuid4())
    essay = {
        "id":              eid,
        "status":          status,
        "current_version": 1,
        "task_type":       task_type,
        "delivered_at":    delivered_at,
        "sitting_id":      sitting_id,
        "review_mode":     review_mode,
        "delivery_method": delivery_method,
    }
    fb = {
        "id":                      fb_id,
        "essay_id":                eid,
        "version":                 1,
        "parent_version":          None,
        "source":                  fb_source,
        "overall_band_score":      overall,
        "band_main_criterion":     bands[0],
        "band_coherence_cohesion": bands[1],
        "band_lexical_resource":   bands[2],
        "band_grammatical_range":  bands[3],
        "prompt_version":          "writing-v3",
        "model_used":              "gemini-2.5-pro",
        "created_at":              "2026-12-07T01:00:00+00:00",
    }
    db.tables["writing_essays"].append(essay)
    db.tables["writing_feedback"].append(fb)
    db.tables["writing_feedback_current"].append(fb)

    snap_id = None
    if with_snapshot:
        snap_id = db.next_id("writing_ai_score_snapshots")
        db.tables["writing_ai_score_snapshots"].append({
            "id":                  snap_id,
            "essay_id":            eid,
            "writing_feedback_id": fb_id,
            "feedback_version":    1,
            "source":              fb_source or "legacy",
            "overall":             overall,
            "band_main":           bands[0],
            "band_cc":             bands[1],
            "band_lr":             bands[2],
            "band_gra":            bands[3],
            "prompt_version_base": "writing-v3",
            "model_used":          "gemini-2.5-pro",
            "task_type":           task_type,
            "legacy":              fb_source is None,
            "captured_late":       False,
            "captured_at":         "2026-12-07T01:00:01+00:00",
        })

    if with_cohort:
        db.tables["writing_assignments"].append({"id": wa_id, "essay_id": eid})
        db.tables["class_assignment_items"].append({
            "id":             str(uuid4()),
            "assignment_id":  ca_id,
            "artifact_kind":  "writing_assignment",
            "artifact_id":    wa_id,
        })
        db.tables["class_assignments"].append({"id": ca_id, "cohort_id": cohort})

    return {"essay_id": eid, "fb_id": fb_id, "snap_id": snap_id, "cohort_id": cohort, "essay": essay}


def _set_flag(db: _FakeScorePairDB, enabled: bool | None):
    runtime_flags.clear_cache()
    db.tables["runtime_flags"] = (
        []
        if enabled is None
        else [{"key": "writing_score_pairs_record", "enabled": enabled}]
    )


@pytest.fixture
def patched_db(monkeypatch):
    db = _FakeScorePairDB()
    monkeypatch.setattr(runtime_flags, "supabase_admin", db)
    monkeypatch.setattr(writing_score_pairs, "supabase_admin", db)
    monkeypatch.setattr(instructor_workflow, "supabase_admin", db)
    monkeypatch.setattr(admin_writing, "supabase_admin", db)
    monkeypatch.setattr(reconcile_script, "supabase_admin", db)
    monkeypatch.setattr("services.writing_assignment_status_sync.supabase_admin", db)
    yield db
    runtime_flags.clear_cache()


# ── FR-007: Flag gating & fail-closed lookup ────────────────────────────────


def test_flag_off_and_lookup_error_skip_without_writing_pair(patched_db):
    seeded = _seed_class_essay(patched_db, status="delivered", delivered_at="2026-12-07T04:00:00+00:00")

    _set_flag(patched_db, False)
    out_off = writing_score_pairs.record_delivery(
        seeded["essay_id"],
        reviewer_id=str(uuid4()),
        reviewer_role="admin",
        delivery_path="admin_mark_delivered",
    )
    assert out_off == {"status": "skipped_flag_off", "pair_id": None}

    _set_flag(patched_db, None)
    out_missing = writing_score_pairs.record_delivery(
        seeded["essay_id"],
        reviewer_id=str(uuid4()),
        reviewer_role="admin",
        delivery_path="admin_mark_delivered",
    )
    assert out_missing == {"status": "skipped_flag_off", "pair_id": None}

    runtime_flags.clear_cache()
    patched_db.fail_on[("runtime_flags", "select")] = True
    out_err = writing_score_pairs.record_delivery(
        seeded["essay_id"],
        reviewer_id=str(uuid4()),
        reviewer_role="admin",
        delivery_path="admin_mark_delivered",
    )
    assert out_err == {"status": "skipped_flag_off", "pair_id": None}
    assert patched_db.tables["writing_score_pairs"] == []


# ── Scenario 1: instructor keeps AI score + identical retry is duplicate ─────


def test_scenario1_instructor_deliver_records_pair_and_retry_is_duplicate(patched_db):
    _set_flag(patched_db, True)
    inst_id = str(uuid4())
    rev_id = str(uuid4())
    patched_db.tables["users"].append({"id": inst_id, "role": "instructor"})
    seeded = _seed_class_essay(patched_db, status="graded", bands=(7.0, 6.0, 6.5, 6.5), overall=6.5)
    patched_db.tables["instructor_reviews"].append({
        "id":              rev_id,
        "essay_id":        seeded["essay_id"],
        "status":          "claimed",
        "claimed_by":      inst_id,
        "created_at":      "2026-12-07T01:00:00+00:00",
        "updated_at":      "2026-12-07T01:00:00+00:00",
        "delivered_at":    None,
        "instructor_note": None,
    })

    delivered = instructor_workflow.deliver(
        rev_id, inst_id, "Good structure", expected_essay_id=seeded["essay_id"],
    )
    assert delivered.status.value == "delivered"

    pairs = patched_db.tables["writing_score_pairs"]
    assert len(pairs) == 1
    pair = pairs[0]
    assert pair["reviewer_role"] == "instructor"
    assert pair["reviewer_can_edit_bands"] is False
    assert pair["delivery_path"] == "instructor_review"
    assert pair["context"] == "class_assignment"
    assert pair["cohort_id"] == seeded["cohort_id"]
    assert pair["current_source"] == "ai_pro"
    assert pair["teacher_overall"] == 6.5
    assert pair["teacher_main"] == 7.0
    assert pair["ai_first_snapshot_id"] == seeded["snap_id"]
    assert pair["ai_before_edit_snapshot_id"] == seeded["snap_id"]
    assert patched_db.tables["writing_feedback"][0]["prompt_version"] == "writing-v3-instructor"

    # Identical retry (same expected_essay_id + instructor_note) produces duplicate, no 2nd pair.
    instructor_workflow.deliver(
        rev_id, inst_id, "Good structure", expected_essay_id=seeded["essay_id"],
    )
    assert len(patched_db.tables["writing_score_pairs"]) == 1


# ── Scenario 2: admin edits one criterion then mark-delivered & bulk ─────────


def test_scenario2_admin_mark_delivered_and_bulk_record_pairs(patched_db):
    _set_flag(patched_db, True)
    admin_id = str(uuid4())
    seeded = _seed_class_essay(patched_db, status="reviewed", overall=6.5, bands=(7.0, 6.0, 6.5, 6.5))
    composed_id = str(uuid4())
    composed = {
        "id":                      composed_id,
        "essay_id":                seeded["essay_id"],
        "version":                 2,
        "parent_version":          1,
        "source":                  "composed",
        "overall_band_score":      6.5,
        "band_main_criterion":     7.0,
        "band_coherence_cohesion": 7.0,  # edited by admin
        "band_lexical_resource":   6.5,
        "band_grammatical_range":  6.5,
    }
    patched_db.tables["writing_feedback"].append(composed)
    seeded["essay"]["current_version"] = 2

    from main import app
    client = TestClient(app)
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value={"id": admin_id})):
        r = client.post(
            f"/admin/writing/essays/{seeded['essay_id']}/mark-delivered",
            json={"method": "google_docs_paste"},
            headers={"Authorization": "Bearer fake"},
        )
    assert r.status_code == 200
    assert len(patched_db.tables["writing_score_pairs"]) == 1
    pair = patched_db.tables["writing_score_pairs"][0]
    assert pair["reviewer_id"] == admin_id
    assert pair["reviewer_role"] == "admin"
    assert pair["reviewer_can_edit_bands"] is True
    assert pair["delivery_path"] == "admin_mark_delivered"
    assert pair["current_version"] == 2
    assert pair["current_source"] == "composed"
    assert pair["teacher_cc"] == 7.0
    assert pair["ai_first_snapshot_id"] == seeded["snap_id"]
    assert pair["ai_before_edit_snapshot_id"] == seeded["snap_id"]

    # Bulk mark-delivered: 1 reviewed essay + 1 unreviewed skipped essay
    bulk_ok = _seed_class_essay(patched_db, status="reviewed")
    bulk_skip = _seed_class_essay(patched_db, status="graded")
    with patch("routers.admin_writing.require_admin", new=AsyncMock(return_value={"id": admin_id})):
        r_bulk = client.post(
            "/admin/writing/essays/bulk-mark-delivered",
            json={"essay_ids": [bulk_ok["essay_id"], bulk_skip["essay_id"]]},
            headers={"Authorization": "Bearer fake"},
        )
    assert r_bulk.status_code == 200
    body = r_bulk.json()
    assert body["delivered"] == [bulk_ok["essay_id"]]
    assert body["skipped_count"] == 1
    assert len(patched_db.tables["writing_score_pairs"]) == 2
    assert patched_db.tables["writing_score_pairs"][1]["essay_id"] == bulk_ok["essay_id"]
    assert patched_db.tables["writing_score_pairs"][1]["reviewer_id"] == admin_id


@pytest.mark.asyncio
async def test_admin_queue_deliver_records_admin_role_via_users_table(patched_db):
    _set_flag(patched_db, True)
    admin_id = str(uuid4())
    rev_id = str(uuid4())
    patched_db.tables["users"].append({"id": admin_id, "role": "admin"})
    seeded = _seed_class_essay(patched_db, status="graded")
    patched_db.tables["instructor_reviews"].append({
        "id": rev_id, "essay_id": seeded["essay_id"], "status": "claimed",
        "claimed_by": admin_id, "created_at": "2026-12-07T01:00:00+00:00",
        "updated_at": "2026-12-07T01:00:00+00:00",
    })
    with patch("routers.admin_instructor_queue.require_admin", new=AsyncMock(return_value={"id": admin_id})), \
         patch("routers.admin_instructor_queue.observe_writing_batch", new=AsyncMock()):
        res = await admin_instructor_queue.deliver_review(
            rev_id, admin_instructor_queue.DeliverRequest(instructor_note="Note"), "Bearer fake",
        )
    assert res.status.value == "delivered"
    pair = patched_db.tables["writing_score_pairs"][0]
    assert pair["reviewer_role"] == "admin"
    assert pair["reviewer_can_edit_bands"] is True
    assert pair["delivery_path"] == "instructor_review"


# ── Scenario 3, 4 & Edge Cases: ancestor chain, GC version reuse, legacy ─────


def test_scenario3_regrade_then_edit_and_orphan_gc_version_reuse(patched_db):
    _set_flag(patched_db, True)
    seeded = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T04:00:00+00:00",
    )
    eid = seeded["essay_id"]
    # Orphan snapshot from a crashed regrade at version 2 (writing_feedback row deleted by GC).
    orphan_snap_id = patched_db.next_id("writing_ai_score_snapshots")
    patched_db.tables["writing_ai_score_snapshots"].append({
        "id": orphan_snap_id, "essay_id": eid, "writing_feedback_id": str(uuid4()),
        "feedback_version": 2, "source": "ai_pro", "overall": 5.0,
        "legacy": False, "captured_late": False,
    })
    # Reused version 2 (live regrade AI) + its snapshot, then composed version 3.
    v2_fb_id = str(uuid4())
    v2 = {
        "id": v2_fb_id, "essay_id": eid, "version": 2, "parent_version": 1,
        "source": "ai_pro", "overall_band_score": 7.0,
        "band_main_criterion": 7.0, "band_coherence_cohesion": 7.0,
        "band_lexical_resource": 7.0, "band_grammatical_range": 7.0,
    }
    v2_snap_id = patched_db.next_id("writing_ai_score_snapshots")
    patched_db.tables["writing_ai_score_snapshots"].append({
        "id": v2_snap_id, "essay_id": eid, "writing_feedback_id": v2_fb_id,
        "feedback_version": 2, "source": "ai_pro", "overall": 7.0,
        "band_main": 7.0, "band_cc": 7.0, "band_lr": 7.0, "band_gra": 7.0,
        "legacy": False, "captured_late": False,
    })
    v3 = {
        "id": str(uuid4()), "essay_id": eid, "version": 3, "parent_version": 2,
        "source": "composed", "overall_band_score": 7.5,
        "band_main_criterion": 7.5, "band_coherence_cohesion": 7.5,
        "band_lexical_resource": 7.5, "band_grammatical_range": 7.5,
    }
    patched_db.tables["writing_feedback"].extend([v2, v3])
    seeded["essay"]["current_version"] = 3

    out = writing_score_pairs.record_delivery(
        eid, reviewer_id=str(uuid4()), reviewer_role="admin",
        delivery_path="admin_mark_delivered",
    )
    assert out["status"] == "recorded"
    pair = patched_db.tables["writing_score_pairs"][0]
    assert pair["ai_first_snapshot_id"] == seeded["snap_id"]
    assert pair["ai_before_edit_snapshot_id"] == v2_snap_id
    assert pair["ai_first_snapshot_id"] != orphan_snap_id


def test_scenario4_same_job_rerun_uses_first_and_latest_snapshots(patched_db):
    _set_flag(patched_db, True)
    seeded = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T04:00:00+00:00",
    )
    fb = patched_db.tables["writing_feedback"][-1]
    fb["overall_band_score"] = 7.0
    fb["band_main_criterion"] = 7.0
    fb["band_coherence_cohesion"] = 7.0
    fb["band_lexical_resource"] = 7.0
    fb["band_grammatical_range"] = 7.0
    latest_snap = patched_db.next_id("writing_ai_score_snapshots")
    patched_db.tables["writing_ai_score_snapshots"].append({
        "id": latest_snap, "essay_id": seeded["essay_id"],
        "writing_feedback_id": seeded["fb_id"], "feedback_version": 1,
        "source": "ai_pro", "overall": 7.0,
        "band_main": 7.0, "band_cc": 7.0, "band_lr": 7.0, "band_gra": 7.0,
        "legacy": False, "captured_late": False,
    })

    out = writing_score_pairs.record_delivery(
        seeded["essay_id"], reviewer_id=str(uuid4()), reviewer_role="admin",
        delivery_path="admin_mark_delivered",
    )
    assert out["status"] == "recorded"
    pair = patched_db.tables["writing_score_pairs"][0]
    assert pair["ai_first_snapshot_id"] == seeded["snap_id"]
    assert pair["ai_before_edit_snapshot_id"] == latest_snap


def test_legacy_snapshot_deprioritized_and_partial_null_criteria_supported(patched_db):
    _set_flag(patched_db, True)
    seeded = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T04:00:00+00:00",
        fb_source=None, overall=6.0, bands=(None, None, None, None),
    )
    # Second version is non-legacy AI: ai_first prefers non-legacy snapshot.
    v2_fb_id = str(uuid4())
    v2 = {
        "id": v2_fb_id, "essay_id": seeded["essay_id"], "version": 2, "parent_version": 1,
        "source": "ai_pro", "overall_band_score": 6.5,
        "band_main_criterion": None, "band_coherence_cohesion": None,
        "band_lexical_resource": None, "band_grammatical_range": None,
    }
    v2_snap_id = patched_db.next_id("writing_ai_score_snapshots")
    patched_db.tables["writing_ai_score_snapshots"].append({
        "id": v2_snap_id, "essay_id": seeded["essay_id"], "writing_feedback_id": v2_fb_id,
        "feedback_version": 2, "source": "ai_pro", "overall": 6.5,
        "legacy": False, "captured_late": False,
    })
    patched_db.tables["writing_feedback"].append(v2)
    seeded["essay"]["current_version"] = 2

    out = writing_score_pairs.record_delivery(
        seeded["essay_id"], reviewer_id=str(uuid4()), reviewer_role="admin",
        delivery_path="admin_mark_delivered",
    )
    assert out["status"] == "recorded"
    pair = patched_db.tables["writing_score_pairs"][0]
    assert pair["ai_first_snapshot_id"] == v2_snap_id
    assert pair["teacher_overall"] == 6.5
    assert pair["teacher_main"] is None


# ── Out-of-scope: mock, ai_instant, self-practice, unlinked class ────────────


@pytest.mark.parametrize("case,kwargs", [
    ("mock", {"sitting_id": str(uuid4())}),
    ("ai_instant", {"review_mode": "ai_instant"}),
    ("self_practice", {"with_cohort": False}),
])
def test_out_of_scope_essays_create_zero_pairs_on_delivery_and_reconcile(patched_db, case, kwargs):
    _set_flag(patched_db, True)
    seeded = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T04:00:00+00:00", **kwargs,
    )
    out = writing_score_pairs.record_delivery(
        seeded["essay_id"], reviewer_id=str(uuid4()), reviewer_role="admin",
        delivery_path="admin_mark_delivered",
    )
    assert out == {"status": "out_of_scope", "pair_id": None}

    summary = reconcile_script.reconcile(execute=True, db=patched_db)
    assert summary.pairs_recorded == 0
    assert patched_db.tables["writing_score_pairs"] == []
    assert sum(summary.skipped_by_reason.values()) == 1


# ── Scenario 5 & 6: failure isolation + reconcile key parity + revoke/redeliver ─


def test_scenario5_insert_failure_survives_and_reconcile_dedupes_replay(patched_db, caplog):
    _set_flag(patched_db, True)
    inst_id = str(uuid4())
    rev_id = str(uuid4())
    patched_db.tables["users"].append({"id": inst_id, "role": "instructor", "email": "secret@aver.test"})
    seeded = _seed_class_essay(patched_db, status="graded")
    patched_db.tables["instructor_reviews"].append({
        "id": rev_id, "essay_id": seeded["essay_id"], "status": "claimed",
        "claimed_by": inst_id, "created_at": "2026-12-07T01:00:00+00:00",
        "updated_at": "2026-12-07T01:00:00+00:00",
    })

    patched_db.fail_on[("writing_score_pairs", "upsert")] = True
    with caplog.at_level(logging.WARNING):
        delivered = instructor_workflow.deliver(
            rev_id, inst_id, "Note", expected_essay_id=seeded["essay_id"],
        )
    assert delivered.status.value == "delivered"
    assert patched_db.tables["writing_score_pairs"] == []
    assert f"[score-pair] failed essay={seeded['essay_id']}" in caplog.text
    assert "secret@aver.test" not in caplog.text

    # Now reconcile backfills with the exact review:<id>:<ts> key.
    patched_db.fail_on[("writing_score_pairs", "upsert")] = False
    summary = reconcile_script.reconcile(execute=True, db=patched_db)
    assert summary.pairs_recorded == 1
    assert len(patched_db.tables["writing_score_pairs"]) == 1

    # Identical retry of deliver uses the same delivery_key -> duplicate -> still 1 pair.
    instructor_workflow.deliver(
        rev_id, inst_id, "Note", expected_essay_id=seeded["essay_id"],
    )
    assert len(patched_db.tables["writing_score_pairs"]) == 1


def test_scenario6_revoke_then_redeliver_keeps_both_pairs(patched_db):
    _set_flag(patched_db, True)
    admin_id = str(uuid4())
    seeded = _seed_class_essay(patched_db, status="reviewed")
    admin_writing._deliver_essay(seeded["essay_id"], "web_view", actor_id=admin_id)
    assert len(patched_db.tables["writing_score_pairs"]) == 1
    first_pair_id = patched_db.tables["writing_score_pairs"][0]["id"]

    # Revoke & re-deliver at a later timestamp -> adds a second immutable row.
    seeded["essay"]["status"] = "reviewed"
    seeded["essay"]["delivered_at"] = None
    admin_writing._deliver_essay(seeded["essay_id"], "web_view", actor_id=admin_id)
    pairs = patched_db.tables["writing_score_pairs"]
    assert len(pairs) == 2
    assert pairs[0]["id"] == first_pair_id
    assert pairs[1]["id"] != first_pair_id
    assert pairs[0]["delivery_key"] != pairs[1]["delivery_key"]


# ── FR-005 & FR-008: Reconcile dry-run, backfill, orphan safety & PII-free report ─


def test_reconcile_dry_run_snapshot_backfill_and_report_pii_free(patched_db, capsys):
    # 1. Retained orphan snapshot only -> 0 missing AI snapshots.
    patched_db.tables["writing_ai_score_snapshots"].append({
        "id": patched_db.next_id("writing_ai_score_snapshots"),
        "essay_id": str(uuid4()), "writing_feedback_id": str(uuid4()),
        "feedback_version": 1, "source": "ai_pro", "overall": 6.0,
        "legacy": False, "captured_late": False,
    })
    s0 = reconcile_script.reconcile(execute=False, db=patched_db)
    assert s0.missing_snapshots_before == 0

    # 2. Live AI row missing snapshot + live AI row whose band updated (6.0 -> 7.0) after snapshot
    #    + pre-109 legacy row (source=None) missing snapshot + delivered essay needing pair.
    missing_snap_essay = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T02:00:00+00:00",
        with_snapshot=False, delivery_method="web_view",
    )
    stale_snap_essay = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T03:00:00+00:00",
        overall=6.0, bands=(6.0, 6.0, 6.0, 6.0), delivery_method="web_view",
    )
    patched_db.tables["writing_feedback"][-1]["overall_band_score"] = 7.0
    patched_db.tables["writing_feedback"][-1]["band_main_criterion"] = 7.0
    legacy_essay = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T03:30:00+00:00",
        fb_source=None, with_snapshot=False, delivery_method="web_view",
    )
    ready_essay = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T03:40:00+00:00",
        delivery_method="web_view",
    )
    no_fb_essay = {
        "id": str(uuid4()), "status": "delivered", "current_version": None,
        "task_type": "task2", "delivered_at": "2026-12-07T03:45:00+00:00",
        "sitting_id": None, "review_mode": None, "delivery_method": "web_view",
    }
    patched_db.tables["writing_essays"].append(no_fb_essay)
    wa_nofb = str(uuid4())
    ca_nofb = str(uuid4())
    patched_db.tables["writing_assignments"].append({"id": wa_nofb, "essay_id": no_fb_essay["id"]})
    patched_db.tables["class_assignment_items"].append({
        "id": str(uuid4()), "assignment_id": ca_nofb,
        "artifact_kind": "writing_assignment", "artifact_id": wa_nofb,
    })
    patched_db.tables["class_assignments"].append({"id": ca_nofb, "cohort_id": str(uuid4())})

    # Dry-run writes nothing, predicts 3 backfills, 1 ready pair, and skips stale/missing.
    dry = reconcile_script.reconcile(execute=False, db=patched_db)
    assert dry.missing_snapshots_before == 3
    assert dry.snapshots_backfilled == 0
    assert dry.pairs_recorded == 0
    assert dry.pairs_would_record == 1
    assert dry.skipped_by_reason == {"no_ai_snapshot": 2, "no_feedback": 1, "stale_ai_snapshot": 1}
    assert patched_db.tables["writing_score_pairs"] == []

    # Execute backfills all 3 snapshots (captured_late=True) then reconstructs all 4 pairs
    # once writing_score_pairs_record flag is enabled.
    _set_flag(patched_db, True)
    done = reconcile_script.reconcile(execute=True, db=patched_db)
    assert done.missing_snapshots_before == 3
    assert done.snapshots_backfilled == 3
    assert done.missing_snapshots_after == 0
    assert done.pairs_recorded == 4
    assert done.pairs_total == 4
    assert done.pairs_reconstructed_total == 4
    assert done.pairs_by_month == {"2026-12": 4}
    assert done.pairs_by_role == {"admin": 4}
    assert done.skipped_by_reason == {"no_feedback": 1}

    late_snaps = [s for s in patched_db.tables["writing_ai_score_snapshots"] if s["captured_late"]]
    assert len(late_snaps) == 3
    assert any(s["essay_id"] == legacy_essay["essay_id"] and s["legacy"] is True and s["source"] == "legacy" for s in late_snaps)
    assert any(s["essay_id"] == missing_snap_essay["essay_id"] for s in late_snaps)
    assert any(s["essay_id"] == stale_snap_essay["essay_id"] and s["overall"] == 7.0 for s in late_snaps)
    assert any(p["essay_id"] == ready_essay["essay_id"] for p in patched_db.tables["writing_score_pairs"])

    # Re-running execute is idempotent: 0 missing snapshots, 0 new pairs.
    again = reconcile_script.reconcile(execute=True, db=patched_db)
    assert again.missing_snapshots_before == 0
    assert again.pairs_recorded == 0
    assert again.pairs_already_present == 4

    # CLI --report prints aggregate counts only (zero email/names/essay content).
    with patch.object(reconcile_script, "supabase_admin", patched_db):
        rc = reconcile_script.main(["--report", "--since", "2026-12-01"])
    assert rc == 0
    out = capsys.readouterr().out
    assert "2026-12=4" in out
    assert "admin=4" in out
    assert "no_feedback=1" in out
    assert "@" not in out


def test_missing_all_snapshots_defers_delivery_until_reconcile_backfill(patched_db):
    """FR-009: if AI snapshot trigger failed on grading, delivery still succeeds,
    defers pair creation rather than writing NULL snapshot pointers, and
    reconcile backfills both snapshot and pair idempotently."""
    _set_flag(patched_db, True)
    admin_id = str(uuid4())
    seeded = _seed_class_essay(patched_db, status="reviewed", with_snapshot=False)

    out = admin_writing._deliver_essay(seeded["essay_id"], "web_view", actor_id=admin_id)
    assert out["ok"] is True
    assert seeded["essay"]["status"] == "delivered"
    assert patched_db.tables["writing_score_pairs"] == []

    done = reconcile_script.reconcile(execute=True, db=patched_db)
    assert done.snapshots_backfilled == 1
    assert done.pairs_recorded == 1
    assert len(patched_db.tables["writing_score_pairs"]) == 1
    pair = patched_db.tables["writing_score_pairs"][0]
    snap = patched_db.tables["writing_ai_score_snapshots"][0]
    assert snap["captured_late"] is True
    assert pair["ai_first_snapshot_id"] == snap["id"]
    assert pair["ai_before_edit_snapshot_id"] == snap["id"]

    # Repeat reconcile writes zero duplicates.
    again = reconcile_script.reconcile(execute=True, db=patched_db)
    assert again.snapshots_backfilled == 0
    assert again.pairs_recorded == 0
    assert len(patched_db.tables["writing_score_pairs"]) == 1


def test_missing_newest_ai_regrade_snapshot_defers_without_fallback_until_reconcile(patched_db):
    """When v1 AI has a snapshot, v2 AI regrade lost its snapshot (FR-009), and v3 is
    composed, delivery MUST defer instead of falling back ai_before_edit to v1."""
    _set_flag(patched_db, True)
    inst_id = str(uuid4())
    rev_id = str(uuid4())
    patched_db.tables["users"].append({"id": inst_id, "role": "admin"})
    seeded = _seed_class_essay(patched_db, status="graded")
    eid = seeded["essay_id"]

    v2_fb_id = str(uuid4())
    v2 = {
        "id": v2_fb_id, "essay_id": eid, "version": 2, "parent_version": 1,
        "source": "ai_pro", "overall_band_score": 7.0,
        "band_main_criterion": 7.0, "band_coherence_cohesion": 7.0,
        "band_lexical_resource": 7.0, "band_grammatical_range": 7.0,
        "prompt_version": "writing-v3", "model_used": "gemini-2.5-pro",
    }
    v3 = {
        "id": str(uuid4()), "essay_id": eid, "version": 3, "parent_version": 2,
        "source": "composed", "overall_band_score": 7.5,
        "band_main_criterion": 7.5, "band_coherence_cohesion": 7.5,
        "band_lexical_resource": 7.5, "band_grammatical_range": 7.5,
        "prompt_version": "writing-v3",
    }
    patched_db.tables["writing_feedback"].extend([v2, v3])
    seeded["essay"]["current_version"] = 3
    patched_db.tables["instructor_reviews"].append({
        "id": rev_id, "essay_id": eid, "status": "claimed",
        "claimed_by": inst_id, "created_at": "2026-12-07T01:00:00+00:00",
        "updated_at": "2026-12-07T01:00:00+00:00",
    })

    delivered = instructor_workflow.deliver(
        rev_id, inst_id, "Note", expected_essay_id=eid,
    )
    assert delivered.status.value == "delivered"
    assert patched_db.tables["writing_score_pairs"] == []  # deferred, NOT v1 fallback!

    done = reconcile_script.reconcile(execute=True, db=patched_db)
    assert done.snapshots_backfilled == 1
    assert done.pairs_recorded == 1
    pairs = patched_db.tables["writing_score_pairs"]
    assert len(pairs) == 1
    late_v2_snap = next(
        s for s in patched_db.tables["writing_ai_score_snapshots"]
        if s["writing_feedback_id"] == v2_fb_id
    )
    assert late_v2_snap["captured_late"] is True
    assert pairs[0]["ai_first_snapshot_id"] == seeded["snap_id"]
    assert pairs[0]["ai_before_edit_snapshot_id"] == late_v2_snap["id"]
    assert pairs[0]["teacher_overall"] == 7.5

    # Both replay deliver and re-run reconcile create zero duplicates.
    instructor_workflow.deliver(rev_id, inst_id, "Note", expected_essay_id=eid)
    again = reconcile_script.reconcile(execute=True, db=patched_db)
    assert again.pairs_recorded == 0
    assert len(patched_db.tables["writing_score_pairs"]) == 1


def test_stale_snapshot_after_missed_band_update_defers_until_reconcile(patched_db):
    """If an existing AI row's bands updated (6.5 -> 7.0) while the snapshot trigger
    failed, delivery defers until reconcile captures the 7.0 snapshot."""
    _set_flag(patched_db, True)
    admin_id = str(uuid4())
    seeded = _seed_class_essay(patched_db, status="reviewed", overall=6.5, bands=(7.0, 6.0, 6.5, 6.5))
    fb = patched_db.tables["writing_feedback"][-1]
    fb["overall_band_score"] = 7.0
    fb["band_main_criterion"] = 7.5

    out = admin_writing._deliver_essay(seeded["essay_id"], "web_view", actor_id=admin_id)
    assert out["ok"] is True
    assert patched_db.tables["writing_score_pairs"] == []

    done = reconcile_script.reconcile(execute=True, db=patched_db)
    assert done.snapshots_backfilled == 1
    assert done.pairs_recorded == 1
    pair = patched_db.tables["writing_score_pairs"][0]
    late_snap = [s for s in patched_db.tables["writing_ai_score_snapshots"] if s["captured_late"]][0]
    assert pair["ai_first_snapshot_id"] == seeded["snap_id"]
    assert pair["ai_before_edit_snapshot_id"] == late_snap["id"]
    assert len(patched_db.tables["writing_score_pairs"]) == 1


def test_parse_since_supports_days_and_iso_dates():
    ref = datetime(2026, 12, 7, 12, 0, tzinfo=timezone.utc)
    assert reconcile_script.parse_since("7d", now=ref) == datetime(2026, 11, 30, 12, 0, tzinfo=timezone.utc)
    assert reconcile_script.parse_since("2026-11-20") == datetime(2026, 11, 20, 0, 0, tzinfo=timezone.utc)
    assert reconcile_script.parse_since(None) is None


def test_cohort_fanout_assignment_without_ledger_items_records_and_reconciles(patched_db):
    """Standard class Writing gives from ``cohort_assignment_service.fan_out_assignment``
    store ``cohort_id`` directly on ``writing_assignments`` with zero rows in
    ``class_assignment_items``; both live delivery and reconcile must record them."""
    _set_flag(patched_db, True)
    cohort_id = str(uuid4())
    prompt_id = str(uuid4())
    admin_id = str(uuid4())
    s1_id = str(uuid4())
    s2_id = str(uuid4())

    patched_db.tables["cohorts"].append({"id": cohort_id, "archived_at": None})
    patched_db.tables["students"].extend([
        {"id": s1_id, "instructor_id": None, "cohort_id": cohort_id},
        {"id": s2_id, "instructor_id": None, "cohort_id": cohort_id},
    ])
    patched_db.tables["student_cohort_memberships"].extend([
        {"id": str(uuid4()), "student_id": s1_id, "cohort_id": cohort_id, "is_active": True},
        {"id": str(uuid4()), "student_id": s2_id, "cohort_id": cohort_id, "is_active": True},
    ])

    res = cohort_assignment_service.fan_out_assignment(
        patched_db,
        prompt_ids=[prompt_id],
        cohort_id=cohort_id,
        assigned_by=admin_id,
    )
    assert res["created_count"] == 2
    assert patched_db.tables["class_assignment_items"] == []
    assert patched_db.tables["class_assignments"] == []

    # Link student 1 (live delivery) and student 2 (already delivered before flag/backfill).
    wa1, wa2 = patched_db.tables["writing_assignments"]
    live_essay = _seed_class_essay(patched_db, status="reviewed", with_cohort=False)
    rec_essay = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T03:00:00+00:00",
        with_cohort=False, delivery_method="web_view",
    )
    wa1["essay_id"] = live_essay["essay_id"]
    wa2["essay_id"] = rec_essay["essay_id"]

    # Live admin delivery records pair with cohort_id from writing_assignments.
    out = admin_writing._deliver_essay(live_essay["essay_id"], "web_view", actor_id=admin_id)
    assert out["ok"] is True
    assert len(patched_db.tables["writing_score_pairs"]) == 1
    assert patched_db.tables["writing_score_pairs"][0]["cohort_id"] == cohort_id
    assert patched_db.tables["writing_score_pairs"][0]["context"] == "class_assignment"

    # Reconcile picks up student 2 cleanly and ignores student 1 as already present.
    done = reconcile_script.reconcile(execute=True, db=patched_db)
    assert done.pairs_recorded == 1
    assert done.pairs_already_present == 1
    assert len(patched_db.tables["writing_score_pairs"]) == 2
    assert {p["cohort_id"] for p in patched_db.tables["writing_score_pairs"]} == {cohort_id}


@pytest.mark.parametrize("bad_cohort", [None, "", "not-a-uuid"])
def test_individual_or_invalid_cohort_writing_assignment_stays_out_of_scope(patched_db, bad_cohort):
    """Individual gives (writing_assignments.cohort_id NULL, no ledger row) and
    corrupted cohort IDs remain out_of_scope on both live delivery and reconcile."""
    _set_flag(patched_db, True)
    seeded = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T04:00:00+00:00", with_cohort=False,
    )
    patched_db.tables["writing_assignments"].append({
        "id": str(uuid4()), "essay_id": seeded["essay_id"], "cohort_id": bad_cohort,
    })

    out = writing_score_pairs.record_delivery(
        seeded["essay_id"], reviewer_id=str(uuid4()), reviewer_role="admin",
        delivery_path="admin_mark_delivered",
    )
    assert out == {"status": "out_of_scope", "pair_id": None}

    done = reconcile_script.reconcile(execute=True, db=patched_db)
    assert done.pairs_recorded == 0
    assert done.skipped_by_reason == {"missing_cohort_link": 1}
    assert patched_db.tables["writing_score_pairs"] == []


def test_reconcile_execute_respects_dark_flag_and_force_override(patched_db, capsys):
    """M1: reconcile --execute must NOT write pairs when writing_score_pairs_record
    is OFF unless explicit --force is supplied, while snapshot backfill stays active."""
    _set_flag(patched_db, False)
    seeded = _seed_class_essay(
        patched_db,
        status="delivered",
        delivered_at="2026-12-07T04:00:00+00:00",
        with_snapshot=False,
        delivery_method="web_view",
    )

    off_res = reconcile_script.reconcile(execute=True, db=patched_db)
    assert off_res.snapshots_backfilled == 1
    assert off_res.pairs_skipped_flag_off is True
    assert off_res.pairs_recorded == 0
    assert off_res.skipped_by_reason == {"skipped_flag_off": 1}
    assert patched_db.tables["writing_score_pairs"] == []

    report = reconcile_script.format_report(off_res)
    assert "SKIPPED_FLAG_OFF" in report

    # CLI --execute --force overrides flag-off guard for controlled historical backfill.
    with patch.object(reconcile_script, "supabase_admin", patched_db):
        rc = reconcile_script.main(["--execute", "--force", "--report"])
    assert rc == 0
    assert len(patched_db.tables["writing_score_pairs"]) == 1
    assert patched_db.tables["writing_score_pairs"][0]["essay_id"] == seeded["essay_id"]
    out = capsys.readouterr().out
    assert "recorded=1" in out


def test_reconcile_prefilters_already_paired_essays_and_cron_config_uses_since(patched_db):
    """M2: Railway cron passes bounded --since window, and reconcile pre-filters
    already-paired essays before issuing per-essay context/snapshot queries."""
    cron_cfg = json.loads(
        (Path(__file__).resolve().parent.parent / "railway.score-pairs-reconcile.json").read_text()
    )
    start_cmd = cron_cfg["deploy"]["startCommand"]
    assert "--execute" in start_cmd
    assert "--since " in start_cmd
    assert cron_cfg["deploy"]["cronSchedule"]

    _set_flag(patched_db, True)
    now = datetime.now(timezone.utc)
    recent_iso = (now - timedelta(hours=2)).isoformat()
    old_iso = (now - timedelta(days=10)).isoformat()

    admin_id = str(uuid4())
    inst_id = str(uuid4())
    rev_id = str(uuid4())
    patched_db.tables["users"].append({"id": inst_id, "role": "instructor"})

    # Essay 1: admin-delivered recently and already paired (live).
    e1 = _seed_class_essay(patched_db, status="reviewed")
    admin_writing._deliver_essay(e1["essay_id"], "web_view", actor_id=admin_id)
    e1["essay"]["delivered_at"] = recent_iso
    patched_db.tables["writing_score_pairs"][0]["delivered_at"] = recent_iso
    patched_db.tables["writing_score_pairs"][0]["delivery_key"] = writing_score_pairs.admin_delivery_key(
        e1["essay_id"], recent_iso,
    )

    # Essay 2: instructor-delivered recently and already paired (live).
    e2 = _seed_class_essay(patched_db, status="graded")
    patched_db.tables["instructor_reviews"].append({
        "id": rev_id, "essay_id": e2["essay_id"], "status": "claimed",
        "claimed_by": inst_id, "created_at": recent_iso, "updated_at": recent_iso,
    })
    instructor_workflow.deliver(rev_id, inst_id, "Note", expected_essay_id=e2["essay_id"])

    # Historical old essay outside --since 3d window.
    old_essay = _seed_class_essay(
        patched_db, status="delivered", delivered_at=old_iso, delivery_method="web_view",
    )
    patched_db.tables["writing_feedback"][-1]["created_at"] = old_iso

    patched_db.query_log.clear()
    summary = reconcile_script.reconcile(execute=True, since="3d", db=patched_db)
    assert summary.delivered_essays_scanned == 2
    assert summary.pairs_already_present == 2
    assert summary.pairs_recorded == 0

    queried_tables = {tbl for tbl, _op in patched_db.query_log}
    assert "writing_assignments" not in queried_tables
    assert "class_assignment_items" not in queried_tables
    assert "class_assignments" not in queried_tables
    assert "users" not in queried_tables
    # One bulk lookup on instructor_reviews & bounded window snapshot scan, never N+1 per essay.
    assert patched_db.query_log.count(("instructor_reviews", "select")) <= 1
    assert patched_db.query_log.count(("writing_feedback", "select")) <= 1
    assert patched_db.query_log.count(("writing_ai_score_snapshots", "select")) <= 1
    assert old_essay["essay_id"] not in {p["essay_id"] for p in patched_db.tables["writing_score_pairs"]}


def test_reconcile_ignores_soft_deleted_essays_null_overall_and_revoked_review(patched_db):
    """Low hygiene checks: soft-deleted essays are excluded, legacy NULL overall_band_score
    AI rows do not fail nightly exit code, and after sync_revoke_review clears a
    previously delivered review, a subsequent admin delivery uses admin_delivery_key."""
    _set_flag(patched_db, True)

    deleted_essay = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T02:00:00+00:00",
        with_snapshot=False, delivery_method="web_view",
    )
    deleted_essay["essay"]["deleted_at"] = "2026-12-07T02:30:00+00:00"

    null_band_essay = _seed_class_essay(
        patched_db, status="reviewed", with_snapshot=False, overall=None,
    )
    assert null_band_essay["essay_id"]

    # Revoked instructor review (status='claimed', delivered_at=None) followed by admin delivery.
    re_delivered = _seed_class_essay(
        patched_db, status="delivered", delivered_at="2026-12-07T05:00:00+00:00",
        delivery_method="web_view",
    )
    stale_inst = str(uuid4())
    patched_db.tables["users"].append({"id": stale_inst, "role": "instructor"})
    patched_db.tables["instructor_reviews"].append({
        "id": str(uuid4()), "essay_id": re_delivered["essay_id"], "status": "delivered",
        "claimed_by": stale_inst, "delivered_at": "2026-12-07T01:00:00+00:00",
        "created_at": "2026-12-07T01:00:00+00:00", "updated_at": "2026-12-07T01:00:00+00:00",
    })
    instructor_workflow.sync_revoke_review(re_delivered["essay_id"])

    with patch.object(reconcile_script, "supabase_admin", patched_db):
        rc = reconcile_script.main(["--execute", "--report"])
    assert rc == 0
    assert len(patched_db.tables["writing_score_pairs"]) == 1
    pair = patched_db.tables["writing_score_pairs"][0]
    assert pair["essay_id"] == re_delivered["essay_id"]
    assert pair["delivery_key"] == writing_score_pairs.admin_delivery_key(
        re_delivered["essay_id"], "2026-12-07T05:00:00+00:00",
    )
    assert pair["reviewer_role"] == "admin"


def test_late_instructor_deliver_retry_and_revoke_redeliver_use_actual_source_key(patched_db):
    """Repo Guard: late retry of instructor_workflow.deliver (>5s after initial
    delivery) refreshes essay.delivered_at while keeping instructor_reviews.delivered_at;
    reconcile must recognize the review:<id>:<ts> key and keep 1 pair (no essay:
    duplicate). Revoke + redeliver later MUST record a distinct 2nd immutable pair."""
    _set_flag(patched_db, True)
    inst_id = str(uuid4())
    admin_id = str(uuid4())
    rev_id = str(uuid4())
    patched_db.tables["users"].extend([
        {"id": inst_id, "role": "instructor"},
        {"id": admin_id, "role": "admin"},
    ])
    seeded = _seed_class_essay(patched_db, status="graded")
    t1_iso = "2026-12-07T04:00:00+00:00"
    t1_retry_iso = "2026-12-07T04:01:30+00:00"  # 90s later (>5s)

    patched_db.tables["instructor_reviews"].append({
        "id": rev_id, "essay_id": seeded["essay_id"], "status": "claimed",
        "claimed_by": inst_id, "created_at": t1_iso, "updated_at": t1_iso,
    })

    # Initial delivery at T1.
    with patch.object(instructor_workflow, "_now_iso", return_value=t1_iso):
        delivered = instructor_workflow.deliver(
            rev_id, inst_id, "Final note", expected_essay_id=seeded["essay_id"],
        )
    assert delivered.delivered_at.isoformat() == t1_iso
    assert len(patched_db.tables["writing_score_pairs"]) == 1
    expected_rev_key = writing_score_pairs.review_delivery_key(rev_id, t1_iso)
    assert patched_db.tables["writing_score_pairs"][0]["delivery_key"] == expected_rev_key

    # Late retry 90s later with unchanged feedback preserves both
    # instructor_reviews.delivered_at == t1_iso and essay.delivered_at == t1_iso (D-1177).
    with patch.object(instructor_workflow, "_now_iso", return_value=t1_retry_iso):
        instructor_workflow.deliver(
            rev_id, inst_id, "Final note", expected_essay_id=seeded["essay_id"],
        )
    assert seeded["essay"]["delivered_at"] == t1_iso
    assert len(patched_db.tables["writing_score_pairs"]) == 1

    # Reconcile sees active instructor_reviews(status='delivered', delivered_at=t1_iso)
    # -> exact review: key already exists -> 0 new pairs, 0 essay: duplicates!
    s1 = reconcile_script.reconcile(execute=True, db=patched_db)
    assert s1.pairs_recorded == 0
    assert s1.pairs_already_present == 1
    assert len(patched_db.tables["writing_score_pairs"]) == 1

    # Now genuinely revoke (clears review status='delivered' & delivered_at) and redeliver.
    seeded["essay"]["status"] = "reviewed"
    seeded["essay"]["delivered_at"] = None
    instructor_workflow.sync_revoke_review(seeded["essay_id"])
    admin_writing._deliver_essay(seeded["essay_id"], "web_view", actor_id=admin_id)
    assert len(patched_db.tables["writing_score_pairs"]) == 2
    assert patched_db.tables["writing_score_pairs"][0]["delivery_key"] == expected_rev_key
    assert patched_db.tables["writing_score_pairs"][1]["delivery_key"].startswith(
        f"essay:{seeded['essay_id']}:"
    )

    s2 = reconcile_script.reconcile(execute=True, db=patched_db)
    assert s2.pairs_recorded == 0
    assert s2.pairs_already_present == 1
    assert len(patched_db.tables["writing_score_pairs"]) == 2


def test_reconcile_since_backfills_older_ai_feedback_snapshot_for_recently_delivered_essay(patched_db):
    """Repo Guard: when AI graded >3 days ago (outside --since 3d feedback created_at)
    with a missing snapshot and the teacher delivered today (inside --since 3d),
    reconcile --execute --since 3d still backfills the snapshot and records 1 pair."""
    _set_flag(patched_db, True)
    now = datetime.now(timezone.utc)
    old_graded_iso = (now - timedelta(days=10)).isoformat()
    recent_delivered_iso = (now - timedelta(hours=2)).isoformat()

    seeded = _seed_class_essay(
        patched_db,
        status="delivered",
        delivered_at=recent_delivered_iso,
        with_snapshot=False,
        delivery_method="web_view",
    )
    patched_db.tables["writing_feedback"][-1]["created_at"] = old_graded_iso

    first = reconcile_script.reconcile(execute=True, since="3d", db=patched_db)
    assert first.snapshots_backfilled == 1
    assert first.pairs_recorded == 1
    assert len(patched_db.tables["writing_score_pairs"]) == 1
    snap = patched_db.tables["writing_ai_score_snapshots"][0]
    assert snap["captured_late"] is True
    assert patched_db.tables["writing_score_pairs"][0]["ai_first_snapshot_id"] == snap["id"]
    assert patched_db.tables["writing_score_pairs"][0]["ai_before_edit_snapshot_id"] == snap["id"]

    # Immediate re-run is idempotent: 0 new snapshots, 0 duplicate pairs.
    second = reconcile_script.reconcile(execute=True, since="3d", db=patched_db)
    assert second.missing_snapshots_before == 0
    assert second.snapshots_backfilled == 0
    assert second.pairs_recorded == 0
    assert second.pairs_already_present == 1
    assert len(patched_db.tables["writing_score_pairs"]) == 1
