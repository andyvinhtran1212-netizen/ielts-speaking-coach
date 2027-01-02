"""Mục 832 — Per-assignment lock prevents concurrent release-mode PATCHes clobbering omitted fields."""

from __future__ import annotations

import asyncio
import threading
from types import SimpleNamespace

from routers import admin_class_assignments as mod


class _FakeReleaseDB:
    def __init__(self, rows: dict[str, dict], on_read=None):
        self._guard = threading.Lock()
        self.rows = {k: dict(v) for k, v in rows.items()}
        self._on_read = on_read

    def rpc(self, name: str, params: dict):
        assert name == "fn_course_release_mode_set"

        def _exec():
            with self._guard:
                row = self.rows[params["p_assignment_id"]]
                row["result_release_mode"] = params["p_mode"]
                row["release_default_level"] = params["p_default_level"]
                row["release_expected_at"] = params["p_expected_at"]
                return SimpleNamespace(data={"status": "updated", "assignment": dict(row)})

        return SimpleNamespace(execute=_exec)


def _patch_scope(monkeypatch):
    from services import staff_scope

    class _Scope:
        user_id = "teacher-1"

        def assert_cohort(self, _cohort_id):
            return None

    async def _resolve(_auth):
        return _Scope()

    monkeypatch.setattr(staff_scope, "resolve_staff_scope", _resolve)


def _run_pair(fn_a, fn_b):
    results = [None, None]

    def _wrap(idx, fn):
        results[idx] = asyncio.run(fn())

    t1 = threading.Thread(target=_wrap, args=(0, fn_a))
    t2 = threading.Thread(target=_wrap, args=(1, fn_b))
    t1.start()
    t2.start()
    t1.join(timeout=10)
    t2.join(timeout=10)
    assert not t1.is_alive() and not t2.is_alive()
    return results


def test_concurrent_release_mode_patches_preserve_both_updated_fields(monkeypatch):
    barrier = threading.Barrier(2, timeout=0.3)
    db = _FakeReleaseDB({
        "asg-1": {
            "id": "asg-1",
            "result_release_mode": "teacher_release",
            "release_default_level": "score",
            "release_expected_at": "2026-12-20T00:00:00+00:00",
        }
    })

    def _fake_require(_cohort_id: str, assignment_id: str) -> dict:
        with db._guard:
            snap = dict(db.rows[assignment_id])
        try:
            barrier.wait()
        except threading.BrokenBarrierError:
            pass
        return snap

    _patch_scope(monkeypatch)
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "_require_staff_release_assignment", _fake_require)

    new_expected = "2026-12-30T10:00:00+00:00"
    _run_pair(
        lambda: mod.set_assignment_release_mode(
            "cohort-1", "asg-1",
            mod.ReleaseModeBody(mode="teacher_release", default_level="full"),
            authorization="Bearer t",
        ),
        lambda: mod.set_assignment_release_mode(
            "cohort-1", "asg-1",
            mod.ReleaseModeBody(mode="teacher_release", expected_at=new_expected),
            authorization="Bearer t",
        ),
    )

    final_row = db.rows["asg-1"]
    assert final_row["release_default_level"] == "full", f"lost default_level update: {final_row}"
    assert final_row["release_expected_at"] == new_expected, f"lost expected_at update: {final_row}"
    assert mod._release_mode_locks == {}


def test_concurrent_release_mode_different_assignments_do_not_block(monkeypatch):
    barrier = threading.Barrier(2, timeout=5.0)
    db = _FakeReleaseDB({
        "asg-1": {"id": "asg-1", "result_release_mode": "teacher_release", "release_default_level": "score", "release_expected_at": None},
        "asg-2": {"id": "asg-2", "result_release_mode": "teacher_release", "release_default_level": "score", "release_expected_at": None},
    })

    def _fake_require(_cohort_id: str, assignment_id: str) -> dict:
        with db._guard:
            snap = dict(db.rows[assignment_id])
        barrier.wait()
        return snap

    _patch_scope(monkeypatch)
    monkeypatch.setattr(mod, "supabase_admin", db)
    monkeypatch.setattr(mod, "_require_staff_release_assignment", _fake_require)

    r1, r2 = _run_pair(
        lambda: mod.set_assignment_release_mode(
            "cohort-1", "asg-1",
            mod.ReleaseModeBody(mode="teacher_release", default_level="full"),
            authorization="Bearer t",
        ),
        lambda: mod.set_assignment_release_mode(
            "cohort-1", "asg-2",
            mod.ReleaseModeBody(mode="teacher_release", default_level="score_correctness"),
            authorization="Bearer t",
        ),
    )
    assert r1["assignment"]["release_default_level"] == "full"
    assert r2["assignment"]["release_default_level"] == "score_correctness"
    assert mod._release_mode_locks == {}
