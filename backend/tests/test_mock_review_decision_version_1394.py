"""Mục 1394 (D-1855) Commit 2: decision_version optimistic concurrency tests.

Covers:
  - GET /admin/mock-reviews/{id} returning decision_version
  - Exact 3-field hash normalization (final_bands, examiner_comment_vi, retest_flags)
  - Excludes updated_at, required_skills, blankable_skills, ai_draft, per_skill_notes
  - POST final-bands & POST release with stale/matching/omitted decision_version
  - 0-row CAS retry loop + exact check order (404 -> 403 -> status 409 -> review_changed 409)
  - Idempotent retry (200) when identical content already saved as reviewed
  - Release retry recomputes _writing_pending_tasks and incomplete release (874) skips hash
"""
from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import UUID

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from routers import admin_mock_reviews as router_mod
from services import mock_exam_service as svc
from services import mock_review_workflow as wf


ADMIN_1 = "00000000-0000-4000-8000-000000000001"
ADMIN_2 = "00000000-0000-4000-8000-000000000002"
REVIEW_ID = "00000000-0000-4000-8000-000000000010"
SITTING_ID = "00000000-0000-4000-8000-000000000020"
EXAM_ID = "00000000-0000-4000-8000-000000000030"
USER_ID = "00000000-0000-4000-8000-000000000040"


class _VersionQuery:
    def __init__(self, db: "_VersionDB", table: str):
        self.db = db
        self.table = table
        self.op = None
        self.payload = None
        self.filters: list[tuple[str, str, object]] = []
        self.in_filters: list[tuple[str, list]] = []
        self.limit_n = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def update(self, payload: dict):
        self.op = "update"
        self.payload = deepcopy(payload)
        return self

    def eq(self, col: str, val):
        self.filters.append(("eq", col, val))
        return self

    def neq(self, col: str, val):
        self.filters.append(("neq", col, val))
        return self

    def in_(self, col: str, vals):
        self.in_filters.append((col, list(vals)))
        return self

    def limit(self, n: int):
        self.limit_n = n
        return self

    def _matches(self, row: dict) -> bool:
        for op, col, val in self.filters:
            if op == "eq" and row.get(col) != val:
                return False
            if op == "neq" and row.get(col) == val:
                return False
        for col, vals in self.in_filters:
            if row.get(col) not in vals:
                return False
        return True

    def execute(self):
        if self.db.before_execute:
            self.db.before_execute(self)
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "select":
            matched = [deepcopy(r) for r in rows if self._matches(r)]
            if self.limit_n is not None:
                matched = matched[: self.limit_n]
            return SimpleNamespace(data=matched)
        if self.op == "update":
            if self.table == "mock_exam_reviews":
                self.db.review_update_filters.append(list(self.filters))
            changed = []
            for r in rows:
                if self._matches(r):
                    r.update(deepcopy(self.payload))
                    r["updated_at"] = self.db.next_ts()
                    changed.append(deepcopy(r))
            return SimpleNamespace(data=changed)
        raise AssertionError(f"Unsupported op {self.op!r}")


class _VersionDB:
    def __init__(self, *, status: str = "claimed", claimed_by: str = ADMIN_1,
                 final_bands=None, comment=None, retest_flags=None,
                 sitting_status: str = "under_review", sealed: bool = True):
        self.tick = 1
        self.review_update_filters: list[list[tuple[str, str, object]]] = []
        self.before_execute = None
        self.tables = {
            "mock_exam_reviews": [{
                "id": REVIEW_ID,
                "sitting_id": SITTING_ID,
                "status": status,
                "claimed_by": claimed_by,
                "final_bands": deepcopy(final_bands) if final_bands is not None else {},
                "examiner_comment_vi": comment,
                "retest_flags": deepcopy(retest_flags) if retest_flags is not None else {},
                "ai_draft": {"listening": {"band": 6.0}, "reading": {"band": 6.0}},
                "per_skill_notes": {},
                "updated_at": "2026-12-30T11:00:00.000001+00:00",
            }],
            "mock_exam_sittings": [{
                "id": SITTING_ID,
                "mock_exam_id": EXAM_ID,
                "user_id": USER_ID,
                "status": sitting_status,
                "sealed": sealed,
                "needs_retest": False,
                "essay_task1_id": None,
                "essay_task2_id": None,
                "speaking_session_ids": [],
                "writing_submission": {},
            }],
            "mock_exams": [{
                "id": EXAM_ID,
                "exam_mode": "sequential",
                "listening_test_id": "l-1",
                "reading_test_id": "r-1",
                "writing_task1_prompt_id": "w-1",
                "writing_task2_prompt_id": "w-2",
                "speaking_topic_set": None,
            }],
            "users": [{"id": USER_ID, "display_name": "Hoc Vien Gia"}],
            "writing_essays": [],
        }

    def next_ts(self) -> str:
        self.tick += 1
        return f"2026-12-30T11:00:00.{self.tick:06d}+00:00"

    def table(self, name: str) -> _VersionQuery:
        return _VersionQuery(self, name)


def _client(monkeypatch, db: _VersionDB, admin_id: str = ADMIN_1) -> TestClient:
    monkeypatch.setattr(wf, "supabase_admin", db)
    monkeypatch.setattr(svc, "supabase_admin", db)
    monkeypatch.setattr(router_mod, "require_admin", AsyncMock(return_value={"id": admin_id}))
    monkeypatch.setattr(wf, "_unconvertible_skills_detail", lambda _sid, exam=None: {})
    monkeypatch.setattr(wf, "_writing_pending_tasks", lambda _sid, **_kw: [])
    app = FastAPI()
    app.include_router(router_mod.router)
    return TestClient(app)


def test_decision_version_normalization_and_excluded_fields():
    base = {
        "final_bands": {"listening": 6, "reading": 6.0, "writing": 6.5, "overall": 6},
        "examiner_comment_vi": None,
        "retest_flags": {"reading": False},
        "updated_at": "2026-12-30T11:00:00.000001+00:00",
        "ai_draft": {"writing": {"band": 5.0}},
        "per_skill_notes": {"speaking": {"intro": "old"}},
        "required_skills": ["listening", "reading", "writing"],
        "blankable_skills": ["writing"],
    }
    equivalent = {
        "final_bands": {"listening": 6.0, "reading": 6, "writing": 6.5, "overall": 6.0},
        "examiner_comment_vi": "",
        "retest_flags": {},
        "updated_at": "2026-12-30T12:59:59.999999+00:00",
        "ai_draft": {"writing": {"band": 7.5}},
        "per_skill_notes": {"writing_timing": {"task1": {"active_seconds": 90}}},
        "required_skills": ["listening", "reading"],
        "blankable_skills": [],
    }
    assert wf.compute_decision_version(base) == wf.compute_decision_version(equivalent)

    # Each of the 3 decision fields MUST change the hash.
    assert wf.compute_decision_version({**base, "final_bands": {**base["final_bands"], "listening": 5.5}}) != wf.compute_decision_version(base)
    assert wf.compute_decision_version({**base, "examiner_comment_vi": "Khác"}) != wf.compute_decision_version(base)
    assert wf.compute_decision_version({**base, "retest_flags": {"reading": True}}) != wf.compute_decision_version(base)


def test_stale_tab_cannot_overwrite_bands_and_returns_review_changed(monkeypatch):
    db = _VersionDB(status="claimed")
    client = _client(monkeypatch, db)
    monkeypatch.setattr(wf, "_unconvertible_skills_detail", lambda _sid, exam=None: {"writing": "incomplete_writing"})

    initial = client.get(f"/admin/mock-reviews/{REVIEW_ID}")
    assert initial.status_code == 200
    v0 = initial.json()["decision_version"]
    assert isinstance(v0, str) and len(v0) == 64

    # Tab A saves Nghe 6, Đọc 6, Viết 6.5
    r1 = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "reading": 6, "writing": 6.5},
        "decision_version": v0,
    })
    assert r1.status_code == 200, r1.text

    # Stale Tab B saves Nghe 5, Đọc 6, Viết blank using old v0
    r2 = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 5, "reading": 6},
        "decision_version": v0,
    })
    assert r2.status_code == 409, r2.text
    detail = r2.json()["detail"]
    assert detail["code"] == "review_changed"
    assert isinstance(detail["message"], str) and detail["message"]

    saved = db.tables["mock_exam_reviews"][0]["final_bands"]
    assert saved["listening"] == 6.0
    assert saved["reading"] == 6.0
    assert saved["writing"] == 6.5
    assert saved["overall"] == 6.0


def test_draft_sync_and_blankable_change_do_not_cause_false_409(monkeypatch):
    db = _VersionDB(status="claimed")
    client = _client(monkeypatch, db)
    v0 = client.get(f"/admin/mock-reviews/{REVIEW_ID}").json()["decision_version"]

    # Simulate two Writing essays reviewed -> blankable_skills changes & ai_draft.writing appears
    # right between read and UPDATE of save_final_bands.
    injected = {"done": False}

    def interleave(q: _VersionQuery):
        if (
            not injected["done"]
            and q.table == "mock_exam_reviews"
            and q.op == "update"
            and "final_bands" in (q.payload or {})
        ):
            injected["done"] = True
            wf._merge_review_ai_draft(SITTING_ID, {"writing": {"band": 6.5}})

    db.before_execute = interleave
    monkeypatch.setattr(wf, "_unconvertible_skills_detail", lambda _sid, exam=None: {})

    resp = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "reading": 6, "writing": 6.5},
        "decision_version": v0,
    })
    assert resp.status_code == 200, resp.text
    assert db.tables["mock_exam_reviews"][0]["ai_draft"]["writing"] == {"band": 6.5}
    assert db.tables["mock_exam_reviews"][0]["final_bands"]["writing"] == 6.5


def test_idempotent_retry_with_identical_content_returns_200(monkeypatch):
    db = _VersionDB(status="claimed")
    client = _client(monkeypatch, db)
    v0 = client.get(f"/admin/mock-reviews/{REVIEW_ID}").json()["decision_version"]

    payload = {
        "final_bands": {"listening": 6, "reading": 6, "writing": 6.5},
        "examiner_comment_vi": "Tiến bộ tốt",
        "retest_flags": {"listening": False, "reading": True, "writing": False},
        "decision_version": v0,
    }
    first = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json=payload)
    assert first.status_code == 200

    # Lost response retry with the same stale v0 and identical content -> 200.
    retry = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json=payload)
    assert retry.status_code == 200, retry.text


def test_roster_retest_flag_change_conflicts_open_tab(monkeypatch):
    db = _VersionDB(status="claimed")
    client = _client(monkeypatch, db)
    v0 = client.get(f"/admin/mock-reviews/{REVIEW_ID}").json()["decision_version"]

    wf.set_retest_flags_for_sitting(SITTING_ID, ADMIN_2, {"listening": True})

    r = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "reading": 6, "writing": 6.5},
        "retest_flags": {"listening": False, "reading": False, "writing": False},
        "decision_version": v0,
    })
    assert r.status_code == 409
    assert r.json()["detail"]["code"] == "review_changed"


def test_release_stale_version_leaves_review_and_sitting_untouched(monkeypatch):
    db = _VersionDB(status="reviewed", final_bands={"listening": 6.0, "reading": 6.0, "writing": 6.5, "overall": 6.0})
    client = _client(monkeypatch, db)
    v0 = client.get(f"/admin/mock-reviews/{REVIEW_ID}").json()["decision_version"]

    # Another tab changes comment before release.
    db.tables["mock_exam_reviews"][0]["examiner_comment_vi"] = "Sửa nhận xét"
    db.tables["mock_exam_reviews"][0]["updated_at"] = db.next_ts()

    r = client.post(f"/admin/mock-reviews/{REVIEW_ID}/release", json={"channel": "in_app", "decision_version": v0})
    assert r.status_code == 409
    assert r.json()["detail"]["code"] == "review_changed"
    assert db.tables["mock_exam_reviews"][0]["status"] == "reviewed"
    assert db.tables["mock_exam_sittings"][0]["sealed"] is True


def test_release_retry_recomputes_writing_pending_tasks(monkeypatch):
    db = _VersionDB(status="reviewed", final_bands={"listening": 6.0, "reading": 6.0, "writing": 6.5, "overall": 6.0})
    client = _client(monkeypatch, db)
    v0 = client.get(f"/admin/mock-reviews/{REVIEW_ID}").json()["decision_version"]

    calls = {"n": 0}

    def pending_check(_sid, **_kw):
        calls["n"] += 1
        return [] if calls["n"] == 1 else ["Task 2"]

    monkeypatch.setattr(wf, "_writing_pending_tasks", pending_check)
    monkeypatch.setattr(wf, "_clear_raw_exam_attempt_bands", lambda _sitting: False)

    bumped = {"done": False}

    def bump_once(q: _VersionQuery):
        if not bumped["done"] and q.table == "mock_exam_reviews" and q.op == "update":
            bumped["done"] = True
            db.tables["mock_exam_reviews"][0]["updated_at"] = db.next_ts()

    db.before_execute = bump_once

    r = client.post(f"/admin/mock-reviews/{REVIEW_ID}/release", json={"channel": "in_app", "decision_version": v0})
    assert r.status_code == 409
    assert "Task 2" in r.json()["detail"]
    assert calls["n"] == 2


def test_incomplete_released_resume_skips_decision_version_check(monkeypatch):
    db = _VersionDB(
        status="released",
        final_bands={"listening": 6.0, "reading": 6.0, "writing": 6.5, "overall": 6.0},
        sitting_status="released",
        sealed=True,  # half-finished release (874)
    )
    client = _client(monkeypatch, db)
    r = client.post(f"/admin/mock-reviews/{REVIEW_ID}/release", json={
        "channel": "in_app",
        "decision_version": "0" * 64,
    })
    assert r.status_code == 200, r.text
    assert db.tables["mock_exam_sittings"][0]["sealed"] is False


def test_omitting_decision_version_keeps_legacy_behavior(monkeypatch):
    db = _VersionDB(status="claimed")
    client = _client(monkeypatch, db)

    r1 = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "reading": 6, "writing": 6.5},
    })
    assert r1.status_code == 200

    # Without decision_version, subsequent overwrite still succeeds as before.
    r2 = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 5, "reading": 6, "writing": 6.0},
    })
    assert r2.status_code == 200
    assert db.tables["mock_exam_reviews"][0]["final_bands"]["listening"] == 5.0


@pytest.mark.parametrize("mutation,expected_status", [
    ("deleted", 404),
    ("other_admin", 403),
    ("released", 409),
    ("changed_version", 409),
])
def test_zero_row_cas_check_order(monkeypatch, mutation, expected_status):
    db = _VersionDB(status="claimed")
    client = _client(monkeypatch, db)
    v0 = client.get(f"/admin/mock-reviews/{REVIEW_ID}").json()["decision_version"]

    done = {"flag": False}

    def mutate_before_update(q: _VersionQuery):
        if done["flag"] or q.table != "mock_exam_reviews" or q.op != "update":
            return
        done["flag"] = True
        if mutation == "deleted":
            db.tables["mock_exam_reviews"].clear()
        elif mutation == "other_admin":
            db.tables["mock_exam_reviews"][0]["claimed_by"] = ADMIN_2
        elif mutation == "released":
            db.tables["mock_exam_reviews"][0]["status"] = "released"
        elif mutation == "changed_version":
            db.tables["mock_exam_reviews"][0]["examiner_comment_vi"] = "Mới"
            db.tables["mock_exam_reviews"][0]["updated_at"] = db.next_ts()

    db.before_execute = mutate_before_update

    r = client.post(f"/admin/mock-reviews/{REVIEW_ID}/final-bands", json={
        "final_bands": {"listening": 6, "reading": 6, "writing": 6.5},
        "decision_version": v0,
    })
    assert r.status_code == expected_status, r.text
    if mutation == "changed_version":
        assert r.json()["detail"]["code"] == "review_changed"
