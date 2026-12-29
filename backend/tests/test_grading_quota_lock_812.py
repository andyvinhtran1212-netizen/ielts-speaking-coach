"""Mục 812 — Per-user lock serializes daily grading quota check and insert."""

from __future__ import annotations

import threading

from fastapi import HTTPException

from routers import grading as mod


def _run_pair(fn_a, fn_b):
    results = [None, None]

    def _wrap(idx, fn):
        try:
            fn()
            results[idx] = 200
        except HTTPException as exc:
            results[idx] = exc.status_code

    t1 = threading.Thread(target=_wrap, args=(0, fn_a))
    t2 = threading.Thread(target=_wrap, args=(1, fn_b))
    t1.start()
    t2.start()
    t1.join(timeout=10)
    t2.join(timeout=10)
    assert not t1.is_alive() and not t2.is_alive()
    return results


def test_concurrent_same_user_cannot_bypass_daily_quota(monkeypatch):
    guard = threading.Lock()
    counts = {"u-1": 4}
    recorded: list[str] = []
    barrier = threading.Barrier(2, timeout=0.3)

    monkeypatch.setattr(mod.settings, "MAX_GRADINGS_PER_USER_PER_DAY", 5)

    def _fake_enforce(user_id: str, daily_limit: int) -> None:
        with guard:
            used = counts[user_id]
        if used >= daily_limit:
            raise HTTPException(status_code=429, detail="rate_limit_exceeded")
        # Wait right between read and write so an unlocked flow lets both pass.
        try:
            barrier.wait()
        except threading.BrokenBarrierError:
            pass

    def _fake_record(user_id: str) -> None:
        with guard:
            counts[user_id] += 1
            recorded.append(user_id)

    monkeypatch.setattr(mod, "enforce_grading_rate_limit", _fake_enforce)
    monkeypatch.setattr(mod, "record_grading_attempt", _fake_record)

    statuses = _run_pair(
        lambda: mod._check_and_count_grading("u-1"),
        lambda: mod._check_and_count_grading("u-1"),
    )
    assert sorted(statuses) == [200, 429], f"expected [200, 429], got {statuses}"
    assert counts["u-1"] == 5
    assert recorded == ["u-1"]
    assert mod._grading_quota_locks == {}


def test_concurrent_different_users_do_not_block_each_other(monkeypatch):
    guard = threading.Lock()
    counts = {"u-1": 0, "u-2": 0}
    recorded: list[str] = []
    barrier = threading.Barrier(2, timeout=5.0)

    monkeypatch.setattr(mod.settings, "MAX_GRADINGS_PER_USER_PER_DAY", 5)

    def _fake_enforce(user_id: str, daily_limit: int) -> None:
        with guard:
            used = counts[user_id]
        assert used < daily_limit
        barrier.wait()

    def _fake_record(user_id: str) -> None:
        with guard:
            counts[user_id] += 1
            recorded.append(user_id)

    monkeypatch.setattr(mod, "enforce_grading_rate_limit", _fake_enforce)
    monkeypatch.setattr(mod, "record_grading_attempt", _fake_record)

    statuses = _run_pair(
        lambda: mod._check_and_count_grading("u-1"),
        lambda: mod._check_and_count_grading("u-2"),
    )
    assert statuses == [200, 200]
    assert counts == {"u-1": 1, "u-2": 1}
    assert sorted(recorded) == ["u-1", "u-2"]
    assert mod._grading_quota_locks == {}
