"""Tests for CONTENT-READ-BURST-1 (Mục 700 · D-824)."""

from __future__ import annotations

import asyncio
import logging
import threading

import pytest
from fastapi import HTTPException

from routers import course_learner, reading_student
from services import content_read_monitor as mon


@pytest.fixture(autouse=True)
def _clean_monitor():
    mon.reset_for_tests()
    yield
    mon.reset_for_tests()


def test_41_distinct_items_emit_exactly_one_warning_and_no_email_or_content():
    rows: list[dict] = []
    base = 1_700_000_000.0

    # Mix kinds; test/{id} and test/{id}/boot both pass kind='reading_test' with same id -> 1 item.
    assert mon.note_open("u1", "reading_test", "rdg-same", role="student", now=base, background=False, writer=rows.append) is False
    assert mon.note_open("u1", "reading_test", "rdg-same", role="student", now=base + 1, background=False, writer=rows.append) is False
    for i in range(1, 39):
        assert mon.note_open("u1", "reading_vocab", f"v-{i}", role="student", now=base + i, background=False, writer=rows.append) is False
    assert mon.note_open("u1", "quiz_bank", "q-1", role="student", now=base + 40, background=False, writer=rows.append) is False
    assert rows == []  # exactly 40 distinct items does NOT cross > 40

    # 41st distinct item triggers exactly 1 row.
    assert mon.note_open("u1", "course_lesson", "IELTS:L1", role="student", now=base + 41, background=False, writer=rows.append) is True
    assert len(rows) == 1
    row = rows[0]
    assert row["level"] == "warning"
    assert row["source"] == "backend"
    assert row["user_id"] == "u1"
    assert row["message"] == "Một tài khoản mở nhiều bài khác nhau trong một giờ"
    assert row["extra"]["unique_count"] == 41
    assert row["extra"]["by_kind"] == {
        "course_lesson": 1,
        "quiz_bank": 1,
        "reading_test": 1,
        "reading_vocab": 38,
    }
    serialized = str(row).lower()
    assert "@" not in serialized
    assert "email" not in serialized
    assert "rdg-same" not in serialized

    # More distinct items within 6h cooldown do NOT emit a second row.
    for i in range(42, 60):
        assert mon.note_open("u1", "reading_skill", f"s-{i}", role="student", now=base + i, background=False, writer=rows.append) is False
    assert len(rows) == 1

    # After 6h cooldown passes, a new alert may fire if still > 40 within the new 60-min window.
    later = base + 6 * 3600 + 10
    for i in range(41):
        mon.note_open("u1", "listening_test", f"l-{i}", role="student", now=later + i, background=False, writer=rows.append)
    assert len(rows) == 2


def test_200_opens_of_same_item_emit_zero_rows():
    rows: list[dict] = []
    base = 1_700_000_000.0
    for i in range(200):
        assert mon.note_open("u1", "reading_test", "same-test", role="student", now=base + i, background=False, writer=rows.append) is False
    assert rows == []


def test_two_accounts_do_not_sum():
    rows: list[dict] = []
    base = 1_700_000_000.0
    for i in range(30):
        assert mon.note_open("u-a", "reading_test", f"t-{i}", role="student", now=base + i, background=False, writer=rows.append) is False
        assert mon.note_open("u-b", "reading_test", f"t-{i}", role="student", now=base + i, background=False, writer=rows.append) is False
    assert rows == []


def test_items_older_than_60_minutes_expire():
    rows: list[dict] = []
    base = 1_700_000_000.0
    for i in range(30):
        mon.note_open("u1", "reading_test", f"old-{i}", role="student", now=base + i, background=False, writer=rows.append)
    after_window = base + 3601
    for i in range(15):
        assert mon.note_open("u1", "reading_test", f"new-{i}", role="student", now=after_window + i, background=False, writer=rows.append) is False
    assert rows == []


def test_admin_and_teacher_roles_excluded_both_explicit_and_db_lookup():
    rows: list[dict] = []
    base = 1_700_000_000.0
    for r in ("admin", "instructor", "teacher"):
        for i in range(50):
            assert mon.note_open(f"staff-{r}", "reading_test", f"t-{i}", role=r, now=base + i, background=False, writer=rows.append) is False
    assert rows == []

    lookups = 0

    def fake_lookup(uid: str) -> str:
        nonlocal lookups
        lookups += 1
        return "admin" if uid == "db-admin" else "instructor"

    for i in range(50):
        mon.note_open("db-admin", "reading_test", f"t-{i}", now=base + i, background=False, writer=rows.append, role_lookup=fake_lookup)
        mon.note_open("db-teacher", "reading_test", f"t-{i}", now=base + i, background=False, writer=rows.append, role_lookup=fake_lookup)
    assert rows == []
    assert lookups == 2  # cached after first threshold crossing


def test_403_and_404_routes_do_not_count_and_200_counts(monkeypatch):
    calls: list[tuple[str, str, str]] = []
    monkeypatch.setattr(mon, "note_open", lambda uid, kind, item_id, **kw: calls.append((uid, kind, item_id)) or False)

    # Reading 403 -> does not call note_open
    async def fake_auth(_auth):
        return {"id": "u1", "email": "learner@example.com"}

    def deny_reading(*args, **kwargs):
        raise HTTPException(403, "forbidden")

    monkeypatch.setattr(reading_student, "_require_auth", fake_auth)
    monkeypatch.setattr(reading_student, "_build_reading_test_detail", deny_reading)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(reading_student.get_reading_test("t-locked", authorization="Bearer tok"))
    assert exc.value.status_code == 403
    assert calls == []

    # Reading 200 -> /test/{id} and /test/{id}/boot both record ("u1", "reading_test", "t-ok")
    monkeypatch.setattr(reading_student, "_build_reading_test_detail", lambda *a, **kw: {"id": "t-ok"})
    monkeypatch.setattr(reading_student, "_fetch_in_progress_payload", lambda *a, **kw: None)
    assert asyncio.run(reading_student.get_reading_test("t-ok", authorization="Bearer tok")) == {"id": "t-ok"}
    boot = asyncio.run(reading_student.boot_reading_test("t-ok", authorization="Bearer tok"))
    assert boot["test"] == {"id": "t-ok"}
    assert calls == [("u1", "reading_test", "t-ok"), ("u1", "reading_test", "t-ok")]

    # Course lesson 404 -> does not call note_open
    async def fake_course_auth(_auth):
        return {"id": "u1"}

    async def fake_course(_code):
        return {"id": "c1", "code": "IELTS"}

    async def allow_access(_uid, _course):
        return None

    monkeypatch.setattr(course_learner, "get_supabase_user", fake_course_auth)
    monkeypatch.setattr(course_learner, "_course_or_404", fake_course)
    monkeypatch.setattr(course_learner, "_require_access", allow_access)
    monkeypatch.setattr(course_learner, "_build_lesson", lambda *a: None)
    with pytest.raises(HTTPException) as exc404:
        asyncio.run(course_learner.course_lesson("IELTS", "MISSING", authorization="Bearer tok"))
    assert exc404.value.status_code == 404
    assert len(calls) == 2

    # Course lesson 200 -> records ("u1", "course_lesson", "IELTS:L1")
    monkeypatch.setattr(course_learner, "_build_lesson", lambda *a: {"lesson_code": "L1"})
    assert asyncio.run(course_learner.course_lesson("IELTS", "L1", authorization="Bearer tok")) == {"lesson_code": "L1"}
    assert calls[-1] == ("u1", "course_lesson", "IELTS:L1")


@pytest.mark.parametrize("route, library, kind", [
    ("get_vocab_passage", "l1_vocab", "reading_vocab"),
    ("get_skill_exercise", "l2_skill", "reading_skill"),
])
def test_practice_passage_routes_answer_and_count_one_open_of_their_own_kind(
    monkeypatch, route, library, kind,
):
    """Both routes share one loader: each must return the passage and count itself once."""
    class _Questions:
        def __getattr__(self, _name):
            return lambda *_a, **_k: self

        def execute(self):
            return type("Resp", (), {"data": []})()

    async def _auth(_authorization):
        return {"id": "u-practice"}

    opens = []
    monkeypatch.setattr(reading_student, "_require_auth", _auth)
    monkeypatch.setattr(reading_student, "supabase_admin",
                        type("DB", (), {"table": lambda _self, _name: _Questions()})())
    monkeypatch.setattr(reading_student, "_fetch_published_passage",
                        lambda slug, lib: {"id": "p-1", "slug": slug, "library": lib})
    monkeypatch.setattr(reading_student.content_read_monitor, "note_open",
                        lambda *args, **_k: opens.append(args))

    passage = asyncio.run(getattr(reading_student, route)("unit-one", authorization="Bearer t"))

    assert passage["library"] == library
    assert opens == [("u-practice", kind, "unit-one")]


def test_error_logs_write_failure_is_swallowed_and_route_returns_200(monkeypatch):
    def boom(_payload):
        raise RuntimeError("supabase down")

    base = 1_700_000_000.0
    for i in range(41):
        mon.note_open("u1", "reading_test", f"t-{i}", role="student", now=base + i, background=False, writer=boom)

    # Also verify route stays 200 when monitor insert throws.
    async def fake_auth(_auth):
        return {"id": "u1"}

    monkeypatch.setattr(reading_student, "_require_auth", fake_auth)
    monkeypatch.setattr(reading_student, "_build_reading_test_detail", lambda *a, **kw: {"id": "t-42"})
    monkeypatch.setattr(mon, "_default_insert_error_log", boom)
    monkeypatch.setattr(mon, "_default_lookup_role", lambda _uid: "student")
    resp = asyncio.run(reading_student.get_reading_test("t-42", authorization="Bearer tok"))
    assert resp == {"id": "t-42"}


def test_daily_peak_summary_logs_counts_and_pid_without_user_ids(caplog):
    caplog.set_level(logging.INFO, logger=mon.__name__)
    day1 = 1_700_000_000.0  # 2023-11-14 UTC
    day2 = day1 + 86400.0
    rows: list[dict] = []

    for i in range(41):
        mon.note_open("secret-user-41", "reading_test", f"a-{i}", role="student", now=day1 + i, background=False, writer=rows.append)
    for i in range(25):
        mon.note_open("secret-user-25", "reading_test", f"b-{i}", role="student", now=day1 + i, background=False, writer=rows.append)
    for i in range(12):
        mon.note_open("secret-user-12", "reading_test", f"c-{i}", role="student", now=day1 + i, background=False, writer=rows.append)
    for i in range(5):
        mon.note_open("secret-user-5", "reading_test", f"d-{i}", role="student", now=day1 + i, background=False, writer=rows.append)

    # Day rollover emits the completed day's aggregate summary line.
    mon.note_open("secret-user-new", "reading_test", "x-1", role="student", now=day2, background=False, writer=rows.append)
    summary_lines = [r.getMessage() for r in caplog.records if "content_read_burst_daily" in r.getMessage()]
    assert len(summary_lines) == 1
    line = summary_lines[0]
    assert "pid=" in line
    assert "tracked_users=4" in line
    assert "ge_10=3" in line
    assert "ge_20=2" in line
    assert "ge_30=1" in line
    assert "ge_40=1" in line
    assert "secret-user" not in line


def test_bounded_user_cap_and_thread_safety():
    rows: list[dict] = []
    base = 1_700_000_000.0
    for i in range(mon.MAX_TRACKED_USERS + 50):
        mon.note_open(f"u-{i}", "reading_test", "t-1", role="student", now=base + i, background=False, writer=rows.append)
    assert len(mon._USER_OPENS) == mon.MAX_TRACKED_USERS
    assert "u-0" not in mon._USER_OPENS

    mon.reset_for_tests()
    errors: list[BaseException] = []

    def worker(offset: int) -> None:
        try:
            for i in range(15):
                mon.note_open("shared", "reading_test", f"t-{offset}-{i}", role="student", now=base + i, background=False, writer=rows.append)
        except BaseException as exc:  # noqa: BLE001
            errors.append(exc)

    threads = [threading.Thread(target=worker, args=(idx,)) for idx in range(4)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert errors == []
    assert len(rows) == 1
    assert rows[0]["extra"]["unique_count"] == 41


def test_admin_35_opens_excluded_from_daily_peaks_at_10_opens(caplog):
    caplog.set_level(logging.INFO, logger=mon.__name__)
    day1 = 1_700_000_000.0
    day2 = day1 + 86400.0
    rows: list[dict] = []
    lookups = 0

    def lookup_admin(_uid: str) -> str:
        nonlocal lookups
        lookups += 1
        return "admin"

    for i in range(35):
        assert mon.note_open(
            "db-admin-35", "reading_test", f"t-{i}",
            now=day1 + i, background=False, writer=rows.append, role_lookup=lookup_admin,
        ) is False

    assert lookups == 1
    assert rows == []
    assert "db-admin-35" not in mon._USER_OPENS
    assert "db-admin-35" not in mon._DAILY_PEAKS

    # Rollover emits zero for every ge_* bucket.
    mon.note_open("learner-day2", "reading_test", "x-1", role="student", now=day2, background=False, writer=rows.append)
    summary_lines = [r.getMessage() for r in caplog.records if "content_read_burst_daily" in r.getMessage()]
    assert len(summary_lines) == 1
    line = summary_lines[0]
    assert "ge_10=0" in line
    assert "ge_20=0" in line
    assert "ge_30=0" in line
    assert "ge_40=0" in line


def test_transient_role_lookup_failure_uses_short_retry_cooldown():
    rows: list[dict] = []
    base = 1_700_000_000.0
    fail = True

    def flaky_lookup(_uid: str) -> str:
        if fail:
            raise RuntimeError("transient db error")
        return "student"

    for i in range(41):
        mon.note_open(
            "flaky-user", "reading_test", f"t-{i}",
            now=base + i, background=False, writer=rows.append, role_lookup=flaky_lookup,
        )
    assert rows == []

    # Immediately (within 5m) still suppressed.
    mon.note_open(
        "flaky-user", "reading_test", "t-42",
        now=base + 60, background=False, writer=rows.append, role_lookup=flaky_lookup,
    )
    assert rows == []

    # After 5m retry cooldown, role lookup succeeds and emits the alert.
    fail = False
    assert mon.note_open(
        "flaky-user", "reading_test", "t-43",
        now=base + mon.ROLE_LOOKUP_RETRY_SECONDS + 41,
        background=False, writer=rows.append, role_lookup=flaky_lookup,
    ) is True
    assert len(rows) == 1


@pytest.mark.parametrize("opens", [10, 41])
def test_failed_role_read_is_not_repeated_during_the_backoff(opens):
    calls: list[str] = []
    base = 1_700_000_000.0

    def failing_lookup(uid: str) -> str:
        calls.append(uid)
        raise RuntimeError("db down")

    def open_item(i: int, at: float) -> None:
        mon.note_open("u-down", "reading_test", f"t-{i}", now=at, background=False,
                      writer=lambda _p: None, role_lookup=failing_lookup)

    for i in range(opens):
        open_item(i, base)
    assert len(calls) == 1
    for i in range(100):  # same item again and again, and new items
        open_item(0, base + i)
        open_item(opens + i, base + i)
    assert len(calls) == 1

    open_item(0, base + mon.ROLE_LOOKUP_RETRY_SECONDS + 1)
    assert len(calls) == 2
