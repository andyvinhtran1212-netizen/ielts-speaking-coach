"""D-417 LIS-RESUME-EVENT-1: a resume offer writes one analytics event."""
from __future__ import annotations

import json
import threading
import time
from concurrent.futures import wait
from datetime import datetime, timedelta, timezone

from routers.listening import attempts as attempts_mod
from test_student_listening_full_test import _patch, _run, _seed_test
from routers import listening as listening_router


def _record(monkeypatch, *, fail=False):
    events = []

    def fake_fire(name, data, user_id):
        if fail:
            raise RuntimeError("analytics down")
        events.append((name, data, user_id))

    monkeypatch.setattr(attempts_mod, "fire_event", fake_fire)
    return events


def _seed_attempt(fake, test, **extra):
    started = (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat()
    row = {"id": "solo", "test_id": test["id"], "user_id": "user-1", "status": "in_progress",
           "sitting_id": None, "started_at": started, "playback_started_at": started,
           "answers": [{"q_num": 1, "user_answer": "Brighton"}, {"q_num": 2, "user_answer": " "}],
           **extra}
    fake.tables["listening_test_attempts"].append(row)
    return row


def _drain():
    lock = getattr(attempts_mod, "_RESUME_EVENT_LOCK", None)
    if lock is None:  # writes were synchronous
        return
    with lock:
        pending = set(attempts_mod._RESUME_EVENT_INFLIGHT)
    wait(pending, timeout=5)


def _get(test, authz, **kw):
    out = _run(listening_router.get_in_progress_listening_attempt(
        test_id=test["id"], authorization=authz, **kw))
    _drain()
    return out


def test_resume_offer_writes_an_event_without_pii(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_attempt(fake, test, class_assignment_item_id="item-1")
    events = _record(monkeypatch)
    out = _get(test, authz, sitting_id=None)
    assert out["attempt"]["attempt_id"] == "solo"
    assert len(events) == 1
    name, data, user_id = events[0]
    assert name == "listening_resume_offered" and user_id == "user-1"
    assert data["attempt_id"] == "solo" and data["test_id"] == test["id"]
    assert data["class_item"] is True and data["answered"] == 1
    assert data["has_playback_anchor"] is True and 290 <= data["since_start_s"] <= 400
    assert set(data) <= {"attempt_id", "test_id", "test_type", "class_item", "answered",
                         "since_start_s", "has_playback_anchor"}
    blob = json.dumps(data).lower()
    assert "@" not in blob and "email" not in blob and "name" not in blob


def test_each_get_is_one_event_so_measures_count_distinct(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_attempt(fake, test)
    events = _record(monkeypatch)
    _get(test, authz, standalone=True)
    _get(test, authz, standalone=True)
    assert [(e[1]["attempt_id"], e[2]) for e in events] == [("solo", "user-1")] * 2


def test_no_event_without_a_resumable_attempt(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    events = _record(monkeypatch)
    assert _get(test, authz, standalone=True) == {"attempt": None}
    expired = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    _seed_attempt(fake, test, resume_expires_at=expired)
    assert _get(test, authz, standalone=True) == {"attempt": None}
    assert events == []


def test_no_event_for_a_mock_sitting(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_attempt(fake, test, id="mock-att", sitting_id="sit-1")
    fake.tables["mock_exam_sittings"] = [{
        "id": "sit-1", "mock_exam_id": "exam-1", "user_id": "user-1",
        "status": "in_progress", "listening_attempt_id": "mock-att"}]
    fake.tables["mock_exams"] = [{
        "id": "exam-1", "status": "published", "exam_mode": "sequential",
        "active_section": "listening", "listening_test_id": test["id"],
        "listening_started_at": datetime.now(timezone.utc).isoformat()}]
    events = _record(monkeypatch)
    assert _get(test, authz, sitting_id="sit-1")["attempt"]["attempt_id"] == "mock-att"
    assert events == []


def test_no_event_for_black_eye(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_attempt(fake, test, class_assignment_item_id=None)
    monkeypatch.setattr(attempts_mod.blackeye, "is_blackeye", lambda _t: True)
    monkeypatch.setattr(attempts_mod.blackeye, "require_published", lambda *_a: None)
    monkeypatch.setattr(attempts_mod.blackeye, "state", lambda *_a: {"attempt_id": "solo"})
    events = _record(monkeypatch)
    _get(test, authz, standalone=True)
    assert events == []


def test_a_failing_event_write_leaves_the_response_unchanged(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_attempt(fake, test)
    _record(monkeypatch)
    fixed_now = "2026-12-21T00:00:00+00:00"
    calm = _get(test, authz, standalone=True)
    _record(monkeypatch, fail=True)
    failing = _get(test, authz, standalone=True)
    calm["attempt"]["server_now"] = failing["attempt"]["server_now"] = fixed_now
    assert failing == calm


def test_resume_returns_while_the_event_write_is_still_pending(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_attempt(fake, test)
    started, release, written = threading.Event(), threading.Event(), []

    def held_fire(name, data, user_id):
        started.set()
        assert release.wait(3), "write never released"
        written.append(name)

    monkeypatch.setattr(attempts_mod, "fire_event", held_fire)
    try:
        t0 = time.monotonic()
        out = _run(listening_router.get_in_progress_listening_attempt(
            test_id=test["id"], authorization=authz, standalone=True))
        assert time.monotonic() - t0 < 1.5  # did not wait for the held write
        assert out["attempt"]["attempt_id"] == "solo"
        assert started.wait(5) and written == []  # response is back, write still held
    finally:
        release.set()
        _drain()
    assert written == ["listening_resume_offered"]


def test_events_over_the_in_flight_bound_are_dropped(monkeypatch):
    fake, authz = _patch(monkeypatch)
    test = _seed_test(fake)
    _seed_attempt(fake, test)
    release, written = threading.Event(), []

    def held_fire(name, data, user_id):
        release.wait(5)
        written.append(name)

    monkeypatch.setattr(attempts_mod, "fire_event", held_fire)
    monkeypatch.setattr(attempts_mod, "_RESUME_EVENT_MAX_INFLIGHT", 2)
    try:
        for _ in range(4):
            out = _run(listening_router.get_in_progress_listening_attempt(
                test_id=test["id"], authorization=authz, standalone=True))
            assert out["attempt"]["attempt_id"] == "solo"
        with attempts_mod._RESUME_EVENT_LOCK:
            assert len(attempts_mod._RESUME_EVENT_INFLIGHT) == 2
    finally:
        release.set()
        _drain()
    assert len(written) == 2
