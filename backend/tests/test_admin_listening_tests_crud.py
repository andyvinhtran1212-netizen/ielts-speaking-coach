"""Tests for Sprint 13.4 — admin CRUD endpoints on listening_tests.

Pins:
  * GET /admin/listening/tests — list + status filter + search + audio_ready
  * GET /admin/listening/tests/{id} — detail bundles sections + content_ids
  * PATCH /admin/listening/tests/{id} — metadata allow-list
  * PATCH /admin/listening/tests/{id}/status — transitions
  * DELETE /admin/listening/tests/{id} — soft-archive cascade to sections
"""

from __future__ import annotations

import asyncio
from copy import deepcopy
import json
from uuid import uuid4

import pytest
from fastapi import HTTPException

from routers import listening as listening_router


# ── Fake Supabase client with the surface this router uses ───────────────────


class _Resp:
    def __init__(self, data, count=None):
        self.data = data
        self.count = count


class _Query:
    """Mimics Supabase python client chains: select/insert/update/delete/eq/
    in_/ilike/order/range/limit/execute. State is per-query; commits land
    on the parent fake's tables.
    """

    def __init__(self, fake, name):
        self.fake = fake
        self.name = name
        self._mode = "select"
        self._payload: dict | None = None
        self._filters_eq: list[tuple[str, object]] = []
        self._filters_neq: list[tuple[str, object]] = []
        self._filters_in: list[tuple[str, list]] = []
        self._filters_ilike: list[tuple[str, str]] = []
        self._range: tuple[int, int] | None = None
        self._order: str | None = None
        self._desc: bool = False

    def or_(self, expression):
        self.blackeye_filters = getattr(self, "blackeye_filters", []) + [expression]
        return self

    def select(self, *_a, **kw):
        self._mode = "select"
        return self

    def insert(self, payload):
        self._mode = "insert"
        self._payload = payload
        return self

    def update(self, payload):
        self._mode = "update"
        self._payload = payload
        return self

    def delete(self):
        self._mode = "delete"
        return self

    def eq(self, col, val):
        self._filters_eq.append((col, val))
        return self

    def neq(self, col, val):
        self._filters_neq.append((col, val))
        return self

    def in_(self, col, vals):
        self._filters_in.append((col, list(vals)))
        return self

    def ilike(self, col, pattern):
        self._filters_ilike.append((col, pattern))
        return self

    def order(self, col, desc=False):
        self._order = col
        self._desc = desc
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def limit(self, *_a, **_kw):
        return self

    def _match(self, row: dict) -> bool:
        from blackeye_query_double import matches_blackeye_filter
        if not all(matches_blackeye_filter(row, e) for e in getattr(self, "blackeye_filters", [])):
            return False
        for col, val in self._filters_eq:
            if row.get(col) != val:
                return False
        for col, val in self._filters_neq:
            if row.get(col) == val:
                return False
        for col, vals in self._filters_in:
            if row.get(col) not in vals:
                return False
        for col, pattern in self._filters_ilike:
            pat = pattern.replace("%", "").lower()
            val = str(row.get(col) or "").lower()
            if pat not in val:
                return False
        return True

    def execute(self):
        rows = self.fake.tables.setdefault(self.name, [])
        if self._mode == "insert":
            payloads = (
                self._payload if isinstance(self._payload, list) else [self._payload]
            )
            for p in payloads:
                rows.append(dict(p))
            return _Resp(payloads)
        if self._mode == "update":
            matched = [r for r in rows if self._match(r)]
            for r in matched:
                r.update(self._payload or {})
            return _Resp(matched)
        if self._mode == "delete":
            keep = [r for r in rows if not self._match(r)]
            removed = [r for r in rows if self._match(r)]
            self.fake.tables[self.name] = keep
            self.fake.events.append(("delete", self.name))
            if self.name == "listening_tests":
                # Migration 066: a deleted test takes its own sections with it.
                gone = {r.get("id") for r in removed}
                self.fake.tables["listening_content"] = [
                    r for r in self.fake.tables["listening_content"]
                    if r.get("test_id") not in gone
                ]
            return _Resp(removed)
        # select
        matched = [r for r in rows if self._match(r)]
        if self._order:
            matched.sort(
                key=lambda r: r.get(self._order) or "",
                reverse=self._desc,
            )
        count = len(matched)
        if self._range:
            start, end = self._range
            matched = matched[start:end + 1]
        return _Resp(matched, count=count)


class _FakeStorageBucket:
    """Sprint 13.5.4 — minimal storage stub for hard-delete tests."""
    def __init__(self, fake, name):
        self.fake = fake
        self.name = name

    def remove(self, paths):
        for p in paths:
            self.fake.removed_storage.append((self.name, p))
            self.fake.events.append(("storage_remove", p))
        return {"data": [{"name": p} for p in paths]}


class _FakeStorage:
    def __init__(self, fake): self.fake = fake
    def from_(self, name): return _FakeStorageBucket(self.fake, name)


class _FakeRpcCall:
    def __init__(self, fake: "_FakeAdmin", fn_name: str, params: dict):
        self.fake = fake
        self.fn_name = fn_name
        self.params = params

    def execute(self):
        if self.fn_name == "fn_hard_delete_listening_test":
            res = (
                self.fake.table("listening_tests")
                .delete()
                .eq("id", self.params.get("p_test_id"))
                .execute()
            )
            return _Resp(bool(res.data))
        raise RuntimeError(
            f"Could not find the function public.{self.fn_name} in the schema cache (PGRST202)"
        )


class _FakeAdmin:
    def __init__(self):
        self.tables: dict[str, list[dict]] = {
            "listening_tests":    [],
            "listening_content":  [],
            "listening_exercises": [],
            "listening_test_attempts": [],
            "dictation_attempts": [],
            "listening_attempts": [],
            "class_assignments": [],
        }
        self.removed_storage: list[tuple[str, str]] = []
        self.events: list[tuple[str, str]] = []
        self.storage = _FakeStorage(self)

    def table(self, name):
        return _Query(self, name)

    def rpc(self, fn_name, params=None):
        return _FakeRpcCall(self, fn_name, dict(params or {}))


def _patch(monkeypatch):
    fake = _FakeAdmin()
    monkeypatch.setattr(listening_router, "supabase_admin", fake)

    async def _fake_admin(_authz):
        return {"id": "admin-1", "email": "admin@example.com"}
    monkeypatch.setattr(listening_router, "require_admin", _fake_admin)
    return fake, "Bearer fake-admin"


def _run(coro):
    return asyncio.run(coro)


def _seed_test(fake: _FakeAdmin, **overrides) -> dict:
    row = {
        "id":              str(uuid4()),
        "test_id":         "ILR-LIS-001",
        "title":           "Cambridge Pilot 01",
        "version":         "1.0",
        "band_target":     5.5,
        "accent_profile":  ["BrE"],
        "themes":          {"s1": "Cookery"},
        "status":          "draft",
        # Mig 157 made this NOT NULL DEFAULT 'full', so a row without it does
        # not exist in the real table — and the admin list now defaults to the
        # exam types, which a test_type-less fixture would silently fail.
        "test_type":       "full",
        "created_at":      "2026-05-20T00:00:00Z",
    }
    row.update(overrides)
    fake.tables["listening_tests"].append(row)
    return row


def _seed_section(fake: _FakeAdmin, test_id: str, section_num: int,
                  audio_path: str | None = None) -> dict:
    row = {
        "id":                 str(uuid4()),
        "test_id":            test_id,
        "section_num":        section_num,
        "title":              f"Section {section_num}",
        "status":             "draft",
        "audio_storage_path": audio_path,
        "transcript":         "stub",
    }
    fake.tables["listening_content"].append(row)
    return row


# ── GET /tests list ─────────────────────────────────────────────────────────


def test_list_tests_with_status_filter_and_audio_count(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t1 = _seed_test(fake, test_id="ILR-LIS-001", status="draft")
    t2 = _seed_test(fake, test_id="ILR-LIS-002", status="published")

    # Test 1 has 2/4 sections with audio; Test 2 has 4/4.
    _seed_section(fake, t1["id"], 1, audio_path="cam01/s1.mp3")
    _seed_section(fake, t1["id"], 2, audio_path="cam01/s2.mp3")
    _seed_section(fake, t1["id"], 3, audio_path=None)
    _seed_section(fake, t1["id"], 4, audio_path=None)
    for n in range(1, 5):
        _seed_section(fake, t2["id"], n, audio_path=f"cam02/s{n}.mp3")

    out_all = _run(listening_router.admin_list_listening_tests(
        status="all", search="", limit=20, offset=0, authorization=authz,
    ))
    assert out_all["total"] == 2
    by_test = {r["test_id"]: r for r in out_all["items"]}
    assert by_test["ILR-LIS-001"]["audio_ready_count"] == 2
    assert by_test["ILR-LIS-001"]["section_count"] == 4
    assert by_test["ILR-LIS-002"]["audio_ready_count"] == 4

    out_published = _run(listening_router.admin_list_listening_tests(
        status="published", search="", limit=20, offset=0, authorization=authz,
    ))
    assert [r["test_id"] for r in out_published["items"]] == ["ILR-LIS-002"]


# ── GET /tests/{id} detail ─────────────────────────────────────────────────


def test_get_test_detail_bundles_sections_and_content_ids(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake)
    s1 = _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")
    s2 = _seed_section(fake, t["id"], 2, audio_path=None)
    fake.tables["listening_exercises"].extend([
        {"id": str(uuid4()), "content_id": s1["id"]},
        {"id": str(uuid4()), "content_id": s1["id"]},
        {"id": str(uuid4()), "content_id": s2["id"]},
    ])

    out = _run(listening_router.admin_get_listening_test(
        test_id=t["id"], authorization=authz,
    ))
    assert out["id"] == t["id"]
    assert len(out["sections"]) == 2
    assert out["content_ids"] == [s1["id"], s2["id"]]
    section_one = next(s for s in out["sections"] if s["section_num"] == 1)
    assert section_one["audio_ready"] is True
    assert section_one["exercise_count"] == 2


def test_get_test_detail_404_on_unknown(monkeypatch):
    _, authz = _patch(monkeypatch)
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_get_listening_test(
            test_id="missing", authorization=authz,
        ))
    assert excinfo.value.status_code == 404


# ── PATCH /tests/{id} metadata ─────────────────────────────────────────────


def test_patch_test_metadata_partial_update(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake)

    body = listening_router.ListeningTestPatchRequest(
        title="Updated title",
        band_target=6.5,
        accent_profile=["BrE", "AmE"],
    )
    out = _run(listening_router.admin_patch_listening_test(
        test_id=t["id"], body=body, authorization=authz,
    ))
    assert out["title"] == "Updated title"
    assert out["band_target"] == 6.5
    assert out["accent_profile"] == ["BrE", "AmE"]
    # Unchanged fields preserved.
    assert out["version"] == "1.0"


def test_patch_test_metadata_rejects_duplicate_test_id(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t1 = _seed_test(fake, test_id="ILR-LIS-001")
    _seed_test(fake, test_id="ILR-LIS-002")

    body = listening_router.ListeningTestPatchRequest(test_id="ILR-LIS-002")
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_patch_listening_test(
            test_id=t1["id"], body=body, authorization=authz,
        ))
    assert excinfo.value.status_code == 422
    assert "đã tồn tại" in str(excinfo.value.detail)


def test_patch_test_metadata_rejects_bad_band(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake)
    body = listening_router.ListeningTestPatchRequest(band_target=10.0)
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_patch_listening_test(
            test_id=t["id"], body=body, authorization=authz,
        ))
    assert excinfo.value.status_code == 422


def _install_policy_writer(monkeypatch, fake, *, fail=None):
    """Model306's allowlist/CAS before writing; track all direct row updates."""
    calls, direct = [], []
    original_update = _Query.update
    def tracked_update(query, payload):
        if query.name == "listening_tests": direct.append(deepcopy(payload))
        return original_update(query, payload)
    monkeypatch.setattr(_Query, "update", tracked_update)
    def rpc(name, params):
        assert name == "fn_mutate_mock_paper_policy"
        calls.append(deepcopy(params))
        def execute():
            if fail: raise RuntimeError(fail)
            patch = params["p_patch"]
            if set(patch) - {"is_public", "exam_only"}:
                raise RuntimeError("invalid_mock_paper_policy_field")
            row = next(row for row in fake.tables["listening_tests"] if row["id"] == params["p_test_id"])
            assert params["p_expected_revision"] == row["policy_revision"]
            row.update(patch)
            row["policy_revision"] += 1
            return _Resp(deepcopy(row))
        return type("RPC", (), {"execute": staticmethod(execute)})()
    fake.rpc = rpc
    return calls, direct


@pytest.mark.parametrize("patch", [{"is_public": True}, {"exam_only": False},
    {"is_public": False, "exam_only": True}])
def test_patch_test_policy_uses_actor_cas_and_canonical_receipt(monkeypatch, patch):
    fake, authz = _patch(monkeypatch)
    row = _seed_test(fake, is_public=False, exam_only=True, policy_revision=7)
    calls, direct = _install_policy_writer(monkeypatch, fake)

    out = _run(listening_router.admin_patch_listening_test(row["id"],
        listening_router.ListeningTestPatchRequest(**patch), authorization=authz))

    assert direct == []
    assert calls == [{"p_skill": "listening", "p_test_id": row["id"], "p_patch": patch,
        "p_actor_id": "admin-1", "p_expected_revision": 7, "p_overlap": None, "p_snapshot_id": None}]
    assert out["policy_revision"] == 8
    assert all(out[field] == value for field, value in patch.items())


@pytest.mark.parametrize("reason,status", [("protected_dependency", 409), ("verification_unavailable", 503)])
def test_patch_test_policy_rpc_failure_never_reports_success_or_direct_writes(monkeypatch, reason, status):
    from services.mock_paper_policy import PaperPolicyError
    fake, authz = _patch(monkeypatch)
    row = _seed_test(fake, is_public=False, exam_only=True, policy_revision=7)
    before = deepcopy(row)
    calls, direct = _install_policy_writer(monkeypatch, fake, fail="mock_paper_policy:" + json.dumps({
        "reason": reason, "current_revision": 7, "dependencies": [{"id": "protected-mock"}]}))

    with pytest.raises(PaperPolicyError) as error:
        _run(listening_router.admin_patch_listening_test(row["id"],
            listening_router.ListeningTestPatchRequest(is_public=True), authorization=authz))

    assert error.value.status_code == status
    assert row == before and direct == [] and len(calls) == 1


def test_patch_test_mixed_policy_metadata_rejected_atomically_by_existing_allowlist(monkeypatch):
    fake, authz = _patch(monkeypatch)
    row = _seed_test(fake, is_public=False, policy_revision=7)
    before = deepcopy(row)
    calls, direct = _install_policy_writer(monkeypatch, fake)

    with pytest.raises(HTTPException) as error:
        _run(listening_router.admin_patch_listening_test(row["id"],
            listening_router.ListeningTestPatchRequest(is_public=True, title="Updated title"), authorization=authz))

    assert error.value.status_code == 422
    assert calls[0]["p_patch"] == {"is_public": True, "title": "Updated title"}
    assert row == before and direct == []


def test_patch_test_policy_missing_revision_cannot_fall_back_to_direct_update(monkeypatch):
    from services.mock_paper_policy import PaperPolicyError
    fake, authz = _patch(monkeypatch)
    row = _seed_test(fake, is_public=False)
    calls, direct = _install_policy_writer(monkeypatch, fake)

    with pytest.raises(PaperPolicyError) as error:
        _run(listening_router.admin_patch_listening_test(row["id"],
            listening_router.ListeningTestPatchRequest(is_public=True), authorization=authz))

    assert error.value.status_code == 503
    assert row["is_public"] is False and calls == [] and direct == []


def test_patch_test_ordinary_metadata_keeps_existing_writer(monkeypatch):
    fake, authz = _patch(monkeypatch)
    row = _seed_test(fake, policy_revision=7)
    calls, direct = _install_policy_writer(monkeypatch, fake)

    out = _run(listening_router.admin_patch_listening_test(row["id"],
        listening_router.ListeningTestPatchRequest(title="Updated title"), authorization=authz))

    assert calls == [] and direct == [{"title": "Updated title"}]
    assert out["title"] == "Updated title"


# ── PATCH /tests/{id}/status ────────────────────────────────────────────────


def test_patch_test_status_transitions(monkeypatch):
    fake, authz = _patch(monkeypatch)
    # Sprint 13.4.3 — publish gate now requires an audio mode + path.
    # Seed with full_premixed satisfied so the transition is allowed.
    t = _seed_test(
        fake,
        status="draft",
        audio_assembly_mode="full_premixed",
        full_audio_storage_path="tests/x/full.mp3",
    )
    body = listening_router.ListeningTestStatusPatchRequest(status="published")

    out = _run(listening_router.admin_patch_listening_test_status(
        test_id=t["id"], body=body, authorization=authz,
    ))
    assert out["status"] == "published"
    # State persisted on the fake.
    assert fake.tables["listening_tests"][0]["status"] == "published"


def test_patch_test_status_rejects_unknown_value(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake)
    body = listening_router.ListeningTestStatusPatchRequest(status="garbage")
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_patch_listening_test_status(
            test_id=t["id"], body=body, authorization=authz,
        ))
    assert excinfo.value.status_code == 422


# ── DELETE /tests/{id} soft archive ────────────────────────────────────────


def test_delete_test_archives_test_and_sections(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, status="published")
    _seed_section(fake, t["id"], 1, audio_path="a.mp3")
    _seed_section(fake, t["id"], 2, audio_path="b.mp3")

    out = _run(listening_router.admin_delete_listening_test(
        test_id=t["id"], authorization=authz,
    ))
    assert out["status"] == "archived"
    # Parent + every section row flipped.
    assert fake.tables["listening_tests"][0]["status"] == "archived"
    for s in fake.tables["listening_content"]:
        assert s["status"] == "archived"


def test_delete_test_404_on_unknown(monkeypatch):
    _, authz = _patch(monkeypatch)
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_delete_listening_test(
            test_id="missing", authorization=authz,
        ))
    assert excinfo.value.status_code == 404


# ── Sprint 13.5.4 — hard delete + partial unique workflow ─────────────────


def _seed_exercise(fake, content_id: str) -> dict:
    row = {
        "id":         str(uuid4()),
        "content_id": content_id,
        "payload":    {},
    }
    fake.tables["listening_exercises"].append(row)
    return row


def _seed_attempt(fake, test_id: str) -> dict:
    row = {
        "id":      str(uuid4()),
        "test_id": test_id,
        "user_id": str(uuid4()),
        "status":  "submitted",
        "score":   30,
    }
    fake.tables["listening_test_attempts"].append(row)
    return row


def test_hard_delete_removes_test_row(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake)
    out = _run(listening_router.admin_hard_delete_listening_test(
        test_id=t["id"], authorization=authz,
    ))
    assert out["deleted"] is True
    assert out["id"] == t["id"]
    assert out["test_id"] == "ILR-LIS-001"
    # Row physically gone.
    assert fake.tables["listening_tests"] == []


def test_hard_delete_cascade_counts_match_seed(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    s1 = _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")
    s2 = _seed_section(fake, t["id"], 2, audio_path=None)
    _seed_exercise(fake, s1["id"])
    _seed_exercise(fake, s1["id"])
    _seed_exercise(fake, s2["id"])

    out = _run(listening_router.admin_hard_delete_listening_test(
        test_id=t["id"], authorization=authz,
    ))
    assert out["cascade_count"]["content"]   == 2
    assert out["cascade_count"]["exercises"] == 3
    assert out["cascade_count"]["attempts"]  == 0
    delete_idx = fake.events.index(("delete", "listening_tests"))
    storage_indices = [i for i, ev in enumerate(fake.events) if ev[0] == "storage_remove"]
    assert len(storage_indices) == 2
    assert all(delete_idx < idx for idx in storage_indices)


def test_hard_delete_blocks_when_listening_test_attempts_exist(monkeypatch):
    """(a) listening_test_attempts row -> 409; no DB delete, no storage.remove."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")
    _seed_attempt(fake, t["id"])

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 409
    assert "Lưu trữ toàn bundle" in excinfo.value.detail
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []

    assert not any(ev[0] == "delete" for ev in fake.events)


def test_hard_delete_blocks_when_dictation_attempts_exist(monkeypatch):
    """(b) dictation_attempts row -> 409; no DB delete, no storage.remove."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")
    fake.tables["dictation_attempts"].append({
        "id": str(uuid4()),
        "test_id": t["id"],
        "user_id": str(uuid4()),
    })

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 409
    assert "Lưu trữ toàn bundle" in excinfo.value.detail
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []

    assert not any(ev[0] == "delete" for ev in fake.events)


def test_hard_delete_blocks_when_listening_attempts_exist_on_exercise(monkeypatch):
    """(c) listening_attempts row on an exercise -> 409; no DB delete, no storage.remove."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    s1 = _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")
    ex = _seed_exercise(fake, s1["id"])
    fake.tables["listening_attempts"].append({
        "id": str(uuid4()),
        "exercise_id": ex["id"],
        "user_id": str(uuid4()),
    })

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 409
    assert "Lưu trữ toàn bundle" in excinfo.value.detail
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []

    assert not any(ev[0] == "delete" for ev in fake.events)


def test_hard_delete_returns_503_when_attempt_check_fails(monkeypatch):
    """(d) Attempt read failure -> 503 fail-closed; no DB delete, no storage.remove."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")

    orig_execute = _Query.execute

    def _failing_execute(self):
        if self.name == "dictation_attempts" and self._mode == "select":
            raise RuntimeError("db read timeout")
        return orig_execute(self)

    monkeypatch.setattr(_Query, "execute", _failing_execute)

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 503
    assert excinfo.value.detail == "Không kiểm được lượt làm liên quan; chưa xoá đề."
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []

    assert not any(ev[0] == "delete" for ev in fake.events)


def test_hard_delete_blocks_active_assignment_before_attempt_or_package_checks(monkeypatch):
    """(f) Active assignment check returns 409 before package or attempt checks."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(
        fake,
        content_package_id=str(uuid4()),
        full_audio_storage_path="cam/full.mp3",
    )
    monkeypatch.setattr(
        listening_router,
        "active_exam_assignment_references",
        lambda *_a: [{"id": "assign-1", "title": "Lớp tuần 4"}],
    )

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 409
    assert "Lớp tuần 4" in excinfo.value.detail
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []

    assert not any(ev[0] == "delete" for ev in fake.events)


def test_hard_delete_blocks_when_content_package_id_is_set(monkeypatch):
    """(g) Package-owned test (content_package_id != None) -> 409; no DB delete, no storage.remove."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(
        fake,
        content_package_id=str(uuid4()),
        full_audio_storage_path="cam/full.mp3",
    )
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 409
    assert "gói nội dung" in excinfo.value.detail
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []

    assert not any(ev[0] == "delete" for ev in fake.events)


@pytest.mark.parametrize(
    ("db_message", "expected_snippet"),
    [
        (
            'ERROR: 23503: violates foreign key constraint "listening_test_attempts_test_id_fkey"',
            "Lưu trữ toàn bundle",
        ),
        (
            'ERROR: 23503: violates foreign key constraint "listening_attempts_exercise_id_fkey"',
            "Lưu trữ toàn bundle",
        ),
        (
            "ERROR: 23503: listening_test_active_assignment",
            "Đề đang được giao trong bài còn nhận nộp",
        ),
        (
            'ERROR: 23503: violates foreign key constraint "class_assignment_content_locks_listening_test_id_fkey"',
            "Đề đang được giao trong bài còn nhận nộp",
        ),
        (
            'ERROR: 23503: violates foreign key constraint "class_assignment_activities_test_id_fkey"',
            "kỳ thi thử",
        ),
        (
            "ERROR: 40001: could not serialize access due to concurrent update",
            "xung đột với cập nhật đồng thời",
        ),
        (
            "ERROR: 40P01: deadlock detected",
            "xung đột với cập nhật đồng thời",
        ),
        (
            "ERROR: 55000: listening_package_child_immutable",
            "gói nội dung",
        ),
        (
            'mock_paper_policy:{"reason": "history_preservation", "current_revision": 1, "dependencies": []}',
            "Lưu trữ toàn bundle",
        ),
        (
            'mock_paper_policy:{"reason": "protected_dependency", "current_revision": 1, "dependencies": [{"type": "class_assignment", "id": "ca-1"}]}',
            "Đề đang được giao trong bài còn nhận nộp",
        ),
        (
            'mock_paper_policy:{"reason": "protected_dependency", "current_revision": 1, "dependencies": [{"type": "mock_exam", "id": "me-1"}]}',
            "kỳ thi thử",
        ),
    ],
)
def test_hard_delete_maps_concurrent_migration_517_db_conflict_to_409_without_touching_storage(
    monkeypatch, db_message, expected_snippet,
):
    """Migration 517 atomic DB conflict on DELETE maps to 409 and never calls storage.remove."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(
        fake,
        full_audio_storage_path="cam/full.mp3",
        assembled_audio_storage_path="cam/assembled.mp3",
    )
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")

    orig_execute = _Query.execute

    def _conflict_delete(self):
        if self.name == "listening_tests" and self._mode == "delete":
            raise RuntimeError(db_message)
        return orig_execute(self)

    monkeypatch.setattr(_Query, "execute", _conflict_delete)

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 409
    assert expected_snippet in excinfo.value.detail
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []



def test_hard_delete_does_not_remove_storage_if_db_delete_raises_unexpected_error(monkeypatch):
    """(h) If DB delete raises an unexpected error, storage.remove is NOT called."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(
        fake,
        full_audio_storage_path="cam/full.mp3",
        assembled_audio_storage_path="cam/assembled.mp3",
    )
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")

    orig_execute = _Query.execute

    def _failing_delete(self):
        if self.name == "listening_tests" and self._mode == "delete":
            raise RuntimeError("db connection reset during delete")
        return orig_execute(self)

    monkeypatch.setattr(_Query, "execute", _failing_delete)

    with pytest.raises(RuntimeError, match="db connection reset during delete"):
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []

def test_hard_delete_blocks_scheduled_future_published_assignment(monkeypatch):
    """A published Listening assignment scheduled for tomorrow (publish_at > now) blocks hard-delete with 409."""
    from datetime import datetime, timedelta, timezone

    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    now = datetime.now(timezone.utc)
    fake.tables["class_assignments"].append(
        {
            "id": "sched-1",
            "title": "Bài giao sáng mai",
            "skill": "listening",
            "content_id": t["id"],
            "status": "published",
            "publish_at": (now + timedelta(days=1)).isoformat(),
            "due_at": (now + timedelta(days=7)).isoformat(),
        }
    )

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 409
    assert "Bài giao sáng mai" in excinfo.value.detail
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []


def test_hard_delete_detects_exercise_attempt_beyond_first_page(monkeypatch):
    """Paging over listening_exercises detects an attempt on an exercise past page 1."""
    fake, authz = _patch(monkeypatch)
    monkeypatch.setattr(listening_router, "_HARD_DELETE_EXERCISE_PAGE_SIZE", 2)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    sec = _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")
    ex_ids = [f"ex-{idx:03d}" for idx in range(5)]
    for ex_id in ex_ids:
        fake.tables["listening_exercises"].append(
            {"id": ex_id, "content_id": sec["id"]}
        )
    # Seed an attempt ONLY on the 5th exercise (page 3 when page_size=2).
    fake.tables["listening_attempts"].append(
        {"id": str(uuid4()), "exercise_id": ex_ids[-1]}
    )

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert excinfo.value.status_code == 409
    assert "Lưu trữ toàn bundle" in excinfo.value.detail
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []


def test_hard_delete_maps_assignment_lookup_and_policy_verification_unavailable_to_503(monkeypatch):
    """Assignment lookup errors and mig 306 verification_unavailable policy errors return 503 with DB & audio intact."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")

    def _fail_gives(*_a):
        raise RuntimeError("postgrest timeout on class_assignments")

    monkeypatch.setattr(listening_router, "active_exam_assignment_references", _fail_gives)
    with pytest.raises(HTTPException) as exc_lookup:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert exc_lookup.value.status_code == 503
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []

    # Now restore assignment lookup and trigger mig 306 top-level AND nested verification_unavailable during DELETE.
    monkeypatch.setattr(listening_router, "active_exam_assignment_references", lambda *_a: [])
    orig_execute = _Query.execute

    for payload in (
        'mock_paper_policy:{"reason": "verification_unavailable", "dependencies": []}',
        'mock_paper_policy:{"operation": "delete", "reason": "protected_dependency", "dependencies": [{"type": "mock_exam", "id": "me-1", "reason": "verification_unavailable"}]}',
    ):
        def _policy_503_delete(self, payload=payload):
            if self.name == "listening_tests" and self._mode == "delete":
                raise RuntimeError(payload)
            return orig_execute(self)

        monkeypatch.setattr(_Query, "execute", _policy_503_delete)
        with pytest.raises(HTTPException) as exc_pol:
            _run(listening_router.admin_hard_delete_listening_test(
                test_id=t["id"], authorization=authz,
            ))
        assert exc_pol.value.status_code == 503
        assert len(fake.tables["listening_tests"]) == 1
        assert fake.removed_storage == []


def test_hard_delete_rpc_zero_row_false_raises_404_without_touching_storage_and_n1_fallback_works(monkeypatch):
    """When fn_hard_delete_listening_test returns False (lost concurrent delete), raise 404
    with 0 storage.remove calls; when RPC is not yet migrated (PGRST202), fall back cleanly."""
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")

    class _FalseRpc:
        def execute(self):
            return _Resp(False)

    monkeypatch.setattr(fake, "rpc", lambda fn, params=None: _FalseRpc())
    with pytest.raises(HTTPException) as exc_lost:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t["id"], authorization=authz,
        ))
    assert exc_lost.value.status_code == 404
    assert fake.removed_storage == []

    # N-1 fallback when fn_hard_delete_listening_test is not yet in schema cache (PGRST202).
    class _MissingRpc:
        def execute(self):
            err = RuntimeError("Could not find the function public.fn_hard_delete_listening_test(p_test_id) in the schema cache")
            err.code = "PGRST202"  # type: ignore[attr-defined]
            raise err

    monkeypatch.setattr(fake, "rpc", lambda fn, params=None: _MissingRpc())
    out = _run(listening_router.admin_hard_delete_listening_test(
        test_id=t["id"], authorization=authz,
    ))
    assert out["deleted"] is True
    assert fake.tables["listening_tests"] == []
    assert {p for (_b, p) in fake.removed_storage} == {"cam/full.mp3", "cam/s1.mp3"}

    # PostgreSQL 42883 missing fn_hard_delete_listening_test also falls back cleanly,
    # whereas a 42883 / PGRST202 for a DIFFERENT function inside the RPC re-raises without touching storage.
    fake2, authz2 = _patch(monkeypatch)
    t2 = _seed_test(fake2, full_audio_storage_path="cam/full2.mp3")
    _seed_section(fake2, t2["id"], 1, audio_path="cam/s2.mp3")

    class _WrongFnMissingRpc:
        def execute(self):
            # Simulate PostgREST / PostgreSQL 42883 raised INSIDE fn_hard_delete_listening_test
            # where details/CONTEXT names fn_hard_delete_listening_test(uuid) as the outer frame!
            err = RuntimeError(
                {
                    "code": "42883",
                    "message": "function public.fn_lock_mock_paper(text, uuid) does not exist",
                    "details": "PL/pgSQL function public.fn_hard_delete_listening_test(uuid) line 12 at PERFORM",
                }
            )
            err.code = "42883"  # type: ignore[attr-defined]
            err.message = "function public.fn_lock_mock_paper(text, uuid) does not exist"  # type: ignore[attr-defined]
            err.details = "PL/pgSQL function public.fn_hard_delete_listening_test(uuid) line 12 at PERFORM"  # type: ignore[attr-defined]
            raise err

    monkeypatch.setattr(fake2, "rpc", lambda fn, params=None: _WrongFnMissingRpc())
    with pytest.raises(RuntimeError, match="fn_lock_mock_paper"):
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t2["id"], authorization=authz2,
        ))
    assert len(fake2.tables["listening_tests"]) == 1
    assert fake2.removed_storage == []
    assert not any(ev[0] == "delete" for ev in fake2.events)

    class _MultilineContext42883Rpc:
        def execute(self):
            err = RuntimeError(
                "ERROR: function public.fn_lock_mock_paper(text, uuid) does not exist\n"
                "CONTEXT: PL/pgSQL function public.fn_hard_delete_listening_test(uuid) line 12 at PERFORM"
            )
            err.code = "42883"  # type: ignore[attr-defined]
            raise err

    monkeypatch.setattr(fake2, "rpc", lambda fn, params=None: _MultilineContext42883Rpc())
    with pytest.raises(RuntimeError, match="fn_lock_mock_paper"):
        _run(listening_router.admin_hard_delete_listening_test(
            test_id=t2["id"], authorization=authz2,
        ))
    assert len(fake2.tables["listening_tests"]) == 1
    assert fake2.removed_storage == []
    assert not any(ev[0] == "delete" for ev in fake2.events)

    class _Pg42883MissingRpc:
        def execute(self):
            err = RuntimeError("function public.fn_hard_delete_listening_test(uuid) does not exist")
            err.code = "42883"  # type: ignore[attr-defined]
            raise err

    monkeypatch.setattr(fake2, "rpc", lambda fn, params=None: _Pg42883MissingRpc())
    out2 = _run(listening_router.admin_hard_delete_listening_test(
        test_id=t2["id"], authorization=authz2,
    ))
    assert out2["deleted"] is True
    assert fake2.tables["listening_tests"] == []
    assert {p for (_b, p) in fake2.removed_storage} == {"cam/full2.mp3", "cam/s2.mp3"}



def test_hard_delete_cleans_up_storage_paths(monkeypatch):
    fake, authz = _patch(monkeypatch)
    t = _seed_test(
        fake,
        full_audio_storage_path="cam/full.mp3",
        assembled_audio_storage_path="cam/assembled.mp3",
    )
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")
    _seed_section(fake, t["id"], 2, audio_path="cam/s2.mp3")

    out = _run(listening_router.admin_hard_delete_listening_test(
        test_id=t["id"], authorization=authz,
    ))
    paths_removed = {p for (_bucket, p) in fake.removed_storage}
    assert paths_removed == {"cam/full.mp3", "cam/assembled.mp3",
                             "cam/s1.mp3",  "cam/s2.mp3"}
    assert out["cascade_count"]["storage_files_removed"] == 4
    assert out["cascade_count"]["storage_files_failed"] == []


def test_hard_delete_skips_null_storage_paths_silently(monkeypatch):
    """Sections without audio (e.g. before upload) must not crash the
    cleanup loop — None values are filtered out.
    """
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake)
    _seed_section(fake, t["id"], 1, audio_path=None)
    _seed_section(fake, t["id"], 2, audio_path=None)

    out = _run(listening_router.admin_hard_delete_listening_test(
        test_id=t["id"], authorization=authz,
    ))
    assert fake.removed_storage == []
    assert out["cascade_count"]["storage_files_removed"] == 0


def test_hard_delete_returns_404_for_unknown_test(monkeypatch):
    _fake, authz = _patch(monkeypatch)
    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id="missing-uuid", authorization=authz,
        ))
    assert excinfo.value.status_code == 404


def test_hard_delete_requires_admin_auth(monkeypatch):
    """Auth helper is patched-in by _patch; flip it to deny and confirm
    the endpoint refuses before touching storage/DB.
    """
    fake = _FakeAdmin()
    _seed_test(fake)
    monkeypatch.setattr(listening_router, "supabase_admin", fake)

    async def _deny(_authz):
        raise HTTPException(401, "missing token")
    monkeypatch.setattr(listening_router, "require_admin", _deny)

    with pytest.raises(HTTPException) as excinfo:
        _run(listening_router.admin_hard_delete_listening_test(
            test_id="anything", authorization=None,
        ))
    assert excinfo.value.status_code == 401
    # Nothing was deleted.
    assert len(fake.tables["listening_tests"]) == 1
    assert fake.removed_storage == []



def test_soft_delete_then_reimport_same_test_id_is_allowed(monkeypatch):
    """Sprint 13.5.4 partial UNIQUE flow: after archive, the convert
    commit dup-check must skip the archived row and let the new draft
    land.
    """
    fake, authz = _patch(monkeypatch)
    old = _seed_test(fake, status="published")
    # Archive the old test (soft delete).
    _run(listening_router.admin_delete_listening_test(
        test_id=old["id"], authorization=authz,
    ))
    assert fake.tables["listening_tests"][0]["status"] == "archived"

    # Re-build the convert/commit body with the same test_id and confirm
    # the duplicate guard now passes (no HTTPException raised on the
    # dup branch). The downstream insert path isn't exercised here; we
    # only pin the guard's status filter.
    res = (
        fake.table("listening_tests")
        .select("id,status")
        .eq("test_id", "ILR-LIS-001")
        .neq("status", "archived")
        .limit(1)
        .execute()
    )
    assert res.data == [], "archived row must not trip the active-dup guard"


def test_hard_delete_then_reimport_works(monkeypatch):
    """Hard delete leaves no row at all, so re-import is trivially
    unblocked — pin the symmetry with the partial-unique workflow.
    """
    fake, authz = _patch(monkeypatch)
    old = _seed_test(fake)
    _run(listening_router.admin_hard_delete_listening_test(
        test_id=old["id"], authorization=authz,
    ))
    res = (
        fake.table("listening_tests")
        .select("id")
        .eq("test_id", "ILR-LIS-001")
        .neq("status", "archived")
        .limit(1)
        .execute()
    )
    assert res.data == []


def test_q_chain_supports_neq_for_dup_guard():
    """Smoke-test the fake supabase chain used by the dup-check —
    `.neq("status", "archived")` must filter on inequality. Sprint
    13.5.4 introduces the .neq filter; the fake didn't support it
    before so we pin the new behaviour explicitly.
    """
    fake = _FakeAdmin()
    fake.tables["listening_tests"] = [
        {"id": "a", "test_id": "X", "status": "draft"},
        {"id": "b", "test_id": "X", "status": "archived"},
    ]
    out = (
        fake.table("listening_tests")
        .select("id,status")
        .eq("test_id", "X")
        .neq("status", "archived")
        .limit(1)
        .execute()
    )
    assert [r["id"] for r in out.data] == ["a"]


def test_hard_delete_storage_failure_does_not_block_db_delete(monkeypatch):
    """A failed storage object removal must be logged and reported in
    the response but never abort the DB cascade — orphan audio is a
    much smaller problem than leaving the DB row.
    """
    fake, authz = _patch(monkeypatch)
    t = _seed_test(fake, full_audio_storage_path="cam/full.mp3")
    _seed_section(fake, t["id"], 1, audio_path="cam/s1.mp3")

    # Monkey-patch the storage bucket's remove() to raise once.
    original_remove = _FakeStorageBucket.remove
    call_count = {"n": 0}
    def flaky_remove(self, paths):
        call_count["n"] += 1
        if call_count["n"] == 1:
            raise RuntimeError("simulated network blip")
        return original_remove(self, paths)
    monkeypatch.setattr(_FakeStorageBucket, "remove", flaky_remove)

    out = _run(listening_router.admin_hard_delete_listening_test(
        test_id=t["id"], authorization=authz,
    ))
    # DB cascade still ran.
    assert out["deleted"] is True
    assert fake.tables["listening_tests"] == []
    # One storage path failed, one succeeded.
    assert out["cascade_count"]["storage_files_removed"] == 1
    assert len(out["cascade_count"]["storage_files_failed"]) == 1


# ── Codex review PR #888 — the admin list must not hide a whole bank ────────


def test_list_defaults_to_every_type_so_no_bank_is_unmanageable(monkeypatch):
    """This endpoint is shared by four clients and only ONE wants a narrow view.

    It used to default to `exam` (full|mini|drill) to keep the imported
    practice bank out of the mock-exam picker. But the tests browser, the audit
    page and the import lookup all call it plain, so that default made the
    entire Luyện nhanh bank invisible in admin — an operator could not audit or
    publish an imported pack at all. Narrowing belongs at the call site.
    """
    fake, authz = _patch(monkeypatch)
    _seed_test(fake, test_id="ILR-LIS-001", status="draft", test_type="full")
    _seed_test(fake, test_id="ILR-LIS-KKR-Gen-Number-p01", status="draft",
               test_type="practice")

    out = _run(listening_router.admin_list_listening_tests(
        status="all", search="", limit=20, offset=0, authorization=authz))
    ids = {r["test_id"] for r in out["items"]}
    assert "ILR-LIS-KKR-Gen-Number-p01" in ids, \
        "a default that hides rows makes the bank unmanageable"
    assert "ILR-LIS-001" in ids


def test_list_still_narrows_on_request(monkeypatch):
    """The mock picker's `exam` scope, and a concrete type, both still work."""
    fake, authz = _patch(monkeypatch)
    _seed_test(fake, test_id="ILR-LIS-001", status="published", test_type="full")
    _seed_test(fake, test_id="ILR-LIS-KKR-p01", status="published", test_type="practice")

    exam = _run(listening_router.admin_list_listening_tests(
        status="all", search="", test_type="exam", limit=20, offset=0, authorization=authz))
    assert [r["test_id"] for r in exam["items"]] == ["ILR-LIS-001"]

    prac = _run(listening_router.admin_list_listening_tests(
        status="all", search="", test_type="practice", limit=20, offset=0,
        authorization=authz))
    assert [r["test_id"] for r in prac["items"]] == ["ILR-LIS-KKR-p01"]
