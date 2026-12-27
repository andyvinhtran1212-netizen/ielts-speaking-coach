"""Regression tests for Mục 1210 (D-1576) Commit 3 — _issue_code_and_assign compensation."""

from __future__ import annotations

import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers.admin import access_code_admin  # noqa: E402


class _FakeTable:
    def __init__(self, store: dict[str, list[dict]], name: str, *, fail_op: str | None = None):
        self._store = store
        self._name = name
        self._fail_op = fail_op
        self._op: str | None = None
        self._payload = None
        self._filters: list[tuple[str, object]] = []

    def select(self, *_a, **_kw):
        self._op = "select"
        return self

    def insert(self, payload):
        self._op = "insert"
        self._payload = payload
        return self

    def upsert(self, payload, **_kw):
        self._op = "upsert"
        self._payload = payload
        return self

    def update(self, payload):
        self._op = "update"
        self._payload = payload
        return self

    def eq(self, col, val):
        self._filters.append((col, val))
        return self

    def in_(self, col, vals):
        self._filters.append((col, set(vals)))
        return self

    def execute(self):
        if self._fail_op and self._op == self._fail_op:
            raise RuntimeError(f"boom on {self._name}.{self._op}")
        rows = self._store.setdefault(self._name, [])
        if self._op == "select":
            return SimpleNamespace(data=[])
        if self._op == "insert":
            row = {**self._payload, "id": "code-new-1"}
            rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        if self._op == "upsert":
            row = dict(self._payload)
            rows.append(row)
            return SimpleNamespace(data=[dict(row)])
        if self._op == "update":
            updated = []
            for row in rows:
                if all(row.get(c) == v for c, v in self._filters):
                    row.update(self._payload)
                    updated.append(dict(row))
            return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class _FakeDB:
    def __init__(self, fail_map: dict[str, str]):
        self.store: dict[str, list[dict]] = {"access_codes": [], "user_code_assignments": []}
        self._fail_map = fail_map

    def table(self, name: str):
        return _FakeTable(self.store, name, fail_op=self._fail_map.get(name))


def test_issue_code_and_assign_revokes_new_code_when_assignment_fails(monkeypatch):
    # Fails on old code: the newly inserted access_codes row stayed is_active=True, is_revoked=False.
    fake_db = _FakeDB({"user_code_assignments": "upsert"})
    monkeypatch.setattr(access_code_admin, "supabase_admin", fake_db)

    with pytest.raises(RuntimeError, match="boom on user_code_assignments.upsert"):
        access_code_admin._issue_code_and_assign(
            user_id="u-target",
            admin_id="adm-1",
            reason="cohort add",
            code_type="direct",
            cohort_id="c-1",
        )

    assert len(fake_db.store["access_codes"]) == 1
    minted = fake_db.store["access_codes"][0]
    assert minted["is_revoked"] is True
    assert minted["is_active"] is False


def test_issue_code_and_assign_cleans_up_code_and_assignment_on_timeout_without_masking_error(monkeypatch):
    fake_db = _FakeDB({})
    orig_assign = access_code_admin._assign_user_to_code

    def _commit_then_timeout(code_id, user_id, admin_id, reason):
        orig_assign(code_id, user_id, admin_id, reason)
        raise TimeoutError("simulated read timeout after upsert")

    monkeypatch.setattr(access_code_admin, "supabase_admin", fake_db)
    monkeypatch.setattr(access_code_admin, "_assign_user_to_code", _commit_then_timeout)

    with pytest.raises(TimeoutError, match="simulated read timeout"):
        access_code_admin._issue_code_and_assign(
            user_id="u-target",
            admin_id="adm-1",
            reason="cohort add",
            code_type="direct",
            cohort_id="c-1",
        )

    minted = fake_db.store["access_codes"][0]
    assert minted["is_revoked"] is True
    assert minted["is_active"] is False
    assignment = fake_db.store["user_code_assignments"][0]
    assert assignment["is_active"] is False
    assert assignment["revoked_at"] is not None


def test_issue_code_and_assign_cleanup_failure_never_masks_original_error(monkeypatch):
    fake_db = _FakeDB({"user_code_assignments": "upsert", "access_codes": "update"})
    monkeypatch.setattr(access_code_admin, "supabase_admin", fake_db)

    with pytest.raises(RuntimeError, match="boom on user_code_assignments.upsert"):
        access_code_admin._issue_code_and_assign(
            user_id="u-target",
            admin_id="adm-1",
            reason="cohort add",
            code_type="direct",
            cohort_id="c-1",
        )


def test_cleanup_touches_only_the_code_just_minted(monkeypatch):
    """A learner may already hold other codes: undoing one failed issuance must
    never take those away, nor another person's assignment."""
    fake_db = _FakeDB({"user_code_assignments": "upsert"})
    kept_code = {"id": "code-old", "used_by": "u-target", "is_active": True, "is_revoked": False}
    kept_rows = [
        {"code_id": "code-old", "user_id": "u-target", "is_active": True},
        {"code_id": "code-new-1", "user_id": "u-other", "is_active": True},
    ]
    fake_db.store["access_codes"].append(dict(kept_code))
    fake_db.store["user_code_assignments"].extend(dict(r) for r in kept_rows)
    monkeypatch.setattr(access_code_admin, "supabase_admin", fake_db)

    with pytest.raises(RuntimeError, match="boom on user_code_assignments.upsert"):
        access_code_admin._issue_code_and_assign(user_id="u-target", admin_id="adm-1", reason="cohort add")

    assert fake_db.store["access_codes"][0] == kept_code
    assert fake_db.store["access_codes"][1]["is_revoked"] is True
    assert fake_db.store["user_code_assignments"] == kept_rows
