"""Item 440 (ADMIN-ATTENTION-LATENCY-1, D-500): the blocks of Việc cần làm run
side by side without changing the body.

Runs the real service and routes over the in-memory stand-in of
tests/test_admin_attention.py. No network, no AI.
"""

from __future__ import annotations

import functools
import logging
import threading
import time

import pytest

from routers import admin_attention as mod
from services import (
    admin_learner_directory,
    learner_attention,
    learner_care_notes,
    speaking_mock_queue,
    staff_attention,
)
from tests.test_admin_attention import _admin, _teacher
from tests.test_admin_attention import (
    db as _attention_db,  # noqa: F401  (fixture, used through `db`)
)
from tests.test_admin_learners import DEFAULTS, NOW, U_TEACH


@pytest.fixture
def db(_attention_db):  # noqa: F811
    return _attention_db


def _build_admin(workers, **kw):
    return staff_attention.build(cohort_ids=None, viewer_id=None, hide_test=False, thresholds=dict(DEFAULTS),
                                 now=NOW, max_workers=workers, **kw)


def _body(out):
    return {k: v for k, v in out.items() if k != "generated_at"}


# ── Same body as one thread (C4) ──────────────────────────────────────────

@pytest.mark.parametrize("failing", [(), ("essay_regrade_requests",),
                                     ("class_lessons", "user_feedback", "essay_regrade_requests")])
def test_admin_body_is_the_same_on_one_thread_and_on_six(db, failing):
    db.fail.update(failing)
    one = _build_admin(1)
    six = _build_admin(6)
    assert _body(six) == _body(one)
    # sources_failed keeps the row order, whatever finishes first.
    expected = [k for k in staff_attention.QUEUE_ORDER if k in ("regrade_new", "feedback_open")
                and {"regrade_new": "essay_regrade_requests", "feedback_open": "user_feedback"}[k] in failing]
    assert six["sources_failed"][:len(expected)] == expected


def test_teacher_body_is_the_same_on_one_thread_and_on_six(db, monkeypatch):
    real = staff_attention.build
    monkeypatch.setattr(staff_attention, "build", functools.partial(real, max_workers=1))
    one = _teacher(monkeypatch, db, U_TEACH)
    monkeypatch.setattr(staff_attention, "build", functools.partial(real, max_workers=6))
    six = _teacher(monkeypatch, db, U_TEACH)
    assert _body(six) == _body(one)


def test_unreadable_thresholds_come_first_in_sources_failed(db):
    db.fail.add("essay_regrade_requests")
    out = staff_attention.build(cohort_ids=None, viewer_id=None, hide_test=False, thresholds=None, now=NOW)
    assert out["sources_failed"][0] == "thresholds" and "regrade_new" in out["sources_failed"]


# ── Pool (C3) ─────────────────────────────────────────────────────────────

def test_blocks_run_on_at_most_six_threads(db, monkeypatch):
    seen = []
    real_pool = staff_attention.ThreadPoolExecutor

    def pool(*a, **kw):
        seen.append(kw.get("max_workers"))
        return real_pool(*a, **kw)

    monkeypatch.setattr(staff_attention, "ThreadPoolExecutor", pool)
    _build_admin(staff_attention.MAX_WORKERS)
    assert seen and all(1 <= n <= 6 for n in seen)


def test_a_block_that_raises_leaves_the_others_their_numbers(db, monkeypatch):
    def boom(_ctx):
        raise RuntimeError("down")

    monkeypatch.setattr(staff_attention, "review_wait_median_hours", boom)
    out = _build_admin(6)
    assert out["ops_week"]["review_wait_median_hours"] is None
    assert out["sources_failed"] == ["ops_week.review_wait_median_hours"]
    assert out["queues"]["writing_review"]["count"] == 3
    assert out["ops_week"]["inactive_learners"] == 1
    assert out["classes_week"] and out["attention_learners"] is not None


# ── Memo (C2) ─────────────────────────────────────────────────────────────

def _ctx():
    return staff_attention._Ctx(now=NOW, thresholds=dict(DEFAULTS), cohort_ids=None, viewer_id=None,
                                hide_test=False)


def test_two_threads_on_one_key_read_once():
    ctx = _ctx()
    calls = []
    started = threading.Event()

    def read():
        calls.append(1)
        started.set()
        time.sleep(0.05)   # the second thread arrives while this read runs
        return object()

    got = []
    first = threading.Thread(target=lambda: got.append(ctx.memo("people", read)))
    first.start()
    started.wait(1)
    second = threading.Thread(target=lambda: got.append(ctx.memo("people", read)))
    second.start()
    first.join()
    second.join()
    assert len(calls) == 1
    assert len(got) == 2 and got[0] is got[1]


def test_a_read_that_raises_is_the_one_outcome_for_the_request():
    ctx = _ctx()
    calls = []

    def read():
        calls.append(1)
        if len(calls) == 1:
            raise RuntimeError("down")
        return "ok"

    for _ in range(2):
        with pytest.raises(RuntimeError, match="down"):
            ctx.memo("people", read)
    assert len(calls) == 1


@pytest.mark.parametrize("workers, first, second", [
    (1, "attention_learners", "inactive_learners"),   # one thread: always this order
    (6, "attention_learners", "inactive_learners"),
    (6, "inactive_learners", "attention_learners"),
])
def test_a_transient_directory_failure_blanks_the_same_panels_in_any_order(db, monkeypatch, workers, first, second):
    """The first directory read fails and a second one would succeed. Both
    panels that need it fail together, whichever asks first."""
    reads = []
    real_load = admin_learner_directory.load_people

    def load(**kw):
        reads.append(1)
        if len(reads) == 1:
            raise RuntimeError("blip")
        return real_load(**kw)

    arrived = []
    first_done = threading.Event()
    real_first, real_second = getattr(staff_attention, first), getattr(staff_attention, second)

    def run_first(ctx):
        arrived.append(first)
        try:
            return real_first(ctx)
        finally:
            first_done.set()

    def run_second(ctx):
        assert first_done.wait(5)
        arrived.append(second)
        return real_second(ctx)

    monkeypatch.setattr(admin_learner_directory, "load_people", load)
    monkeypatch.setattr(staff_attention, first, run_first)
    monkeypatch.setattr(staff_attention, second, run_second)
    out = _build_admin(workers)
    assert arrived == [first, second] and len(reads) == 1
    assert out["attention_learners"] is None and out["ops_week"]["inactive_learners"] is None
    assert out["sources_failed"] == ["attention_learners", "ops_week.inactive_learners"]
    assert out["queues"]["writing_review"]["count"] == 3 and out["ops_week"]["on_time_rate"] is not None


def test_a_failed_read_does_not_reach_the_next_request(db, monkeypatch):
    real_load = admin_learner_directory.load_people
    healthy = _body(_build_admin(6))
    reads = []

    def load(**kw):
        reads.append(1)
        if len(reads) == 1:
            raise RuntimeError("blip")
        return real_load(**kw)

    monkeypatch.setattr(admin_learner_directory, "load_people", load)
    failed = _build_admin(6)
    assert failed["sources_failed"] == ["attention_learners", "ops_week.inactive_learners"]
    assert _body(_build_admin(6)) == healthy and len(reads) == 2


def test_each_block_fails_into_its_own_list(db):
    ctx = _ctx()
    value, failed, ms = staff_attention._run_block(ctx, "regrade_new", lambda: 1 / 0, "fallback")
    assert (value, failed) == ("fallback", ["regrade_new"]) and ms >= 0
    assert ctx.failed == []   # nothing leaked into the request list


# ── Log line (C5) ─────────────────────────────────────────────────────────

def test_route_logs_block_names_and_ms_only(db, caplog):
    with caplog.at_level(logging.INFO, logger=mod.logger.name):
        _admin()
    line = next(r.getMessage() for r in caplog.records if "total_ms=" in r.getMessage())
    for name in ("writing_review", "classes_week", "attention_learners", "ops_week.review_wait_median_hours"):
        assert f"'{name}':" in line
    assert "@" not in line and "Lan" not in line and "u-" not in line


def test_timings_name_every_block_that_ran(db):
    timings: dict[str, int] = {}
    _build_admin(6, timings=timings)
    ran = [k for k in staff_attention.QUEUE_ORDER if k not in staff_attention.UNAVAILABLE]
    assert set(timings) == set(ran) | {"classes_week", "attention_learners", "ops_week.on_time_rate",
                                       "ops_week.inactive_learners", "ops_week.review_wait_median_hours"}
    assert all(isinstance(ms, int) and ms >= 0 for ms in timings.values())


def test_no_block_calls_auth_on_the_shared_client(db, monkeypatch):
    """The blocks share ``supabase_admin`` across threads; none may change
    its session (``.auth`` / ``.postgrest.auth``)."""
    touched = []

    class Watch:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            if name in ("auth", "postgrest", "options"):
                touched.append(name)
            return getattr(self._inner, name)

    for module in (staff_attention, admin_learner_directory, learner_attention, learner_care_notes,
                   speaking_mock_queue):
        monkeypatch.setattr(module, "supabase_admin", Watch(module.supabase_admin))
    _build_admin(6)
    assert touched == []
