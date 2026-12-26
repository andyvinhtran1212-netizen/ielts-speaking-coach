"""COURSEACCESS-0055 G04-T04 — scripts/enrollment_sweep.py (plan 5.11)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import logging
from pathlib import Path

import pytest
from postgrest.exceptions import APIError

from config import Settings
from scripts import enrollment_sweep as sweep
from services import course_expiry_mail
from services import enrollment_orders as eo
from services import learner_email
from tests._commerce_fake_db import FakeDB

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def world(monkeypatch):
    db = FakeDB(handlers={
        "fn_enrollment_orders_expire": lambda p: {"expired": 2},
        "fn_enrollment_order_pay_reminders": lambda p: {"queued": 1},
        "fn_credit_expire_reservations": lambda p: {"expired": 3},
        "fn_credit_expire_entitlements": lambda p: {"closed": 1, "carried": 0, "carry_expired": 0},
        "fn_course_open_alerts_enqueue": lambda p: 0,  # step 5, G04-T17
    })
    monkeypatch.setattr(eo, "supabase_admin", db)
    monkeypatch.setattr(course_expiry_mail, "supabase_admin", db)
    mail = []

    async def dispatch(limit=50, **kw):
        mail.append(limit)
        db.calls.append(("dispatch_mail", "run"))
        return learner_email.DispatchSummary()

    monkeypatch.setattr(learner_email, "dispatch_due", dispatch)
    monkeypatch.setattr(eo.settings, "ENROLL_PAY_REMINDER_HOURS_BEFORE", 24)
    monkeypatch.setattr(eo.settings, "ENROLL_PAY_REMINDER_MIN_AGE_HOURS", 6)
    return {"db": db, "mail": mail}


def test_steps_run_in_order_with_config_values(world, caplog):
    with caplog.at_level(logging.INFO):
        assert sweep.run() == 0
    names = [n for n, _ in world["db"].rpcs]
    assert names == ["fn_enrollment_orders_expire", "fn_enrollment_order_pay_reminders",
                     "fn_credit_expire_reservations", "fn_credit_expire_entitlements",
                     "fn_course_open_alerts_enqueue"]
    reminders = world["db"].rpcs[1][1]
    assert (reminders["p_hours_before"], reminders["p_min_age_hours"]) == (24, 6)
    lifecycle = world["db"].rpcs[3][1]
    assert lifecycle["p_user_id"] is None
    assert lifecycle["p_carry_percent"] == eo.settings.CREDIT_CARRY_PERCENT
    assert lifecycle["p_carry_valid_days"] == eo.settings.CREDIT_CARRY_VALID_DAYS
    assert world["mail"] == [50]
    assert "[enroll] expired count=2" in caplog.text and "[enroll] pay_reminder queued=1" in caplog.text


def test_a_failing_step_does_not_stop_the_others(world):
    world["db"].handlers["fn_enrollment_orders_expire"] = lambda p: RuntimeError("down")
    assert sweep.run() == 1
    assert len(world["db"].rpcs) == 5 and world["mail"] == [50]


def test_missing_lifecycle_function_is_skipped_not_failed(world, caplog):
    world["db"].handlers["fn_credit_expire_entitlements"] = \
        lambda p: APIError({"code": "PGRST202", "message": "Could not find the function"})
    with caplog.at_level(logging.INFO):
        assert sweep.run() == 0
    assert "[credits] lifecycle skipped=no_function" in caplog.text


def test_course_expiring_step_runs_after_open_alerts_and_before_the_dispatch(world, caplog):
    db = world["db"]
    db.handlers["fn_course_open_alerts_enqueue"] = lambda p: db.calls.append(("open_alerts", "rpc")) or 0
    with caplog.at_level(logging.INFO):
        assert sweep.run() == 0
    calls = db.calls
    first_read = calls.index(("entitlements", "select"))
    assert calls.index(("open_alerts", "rpc")) < first_read < calls.index(("dispatch_mail", "run"))
    assert "[enroll] course_expiring candidates=0 queued=0 duplicate=0 skipped=0" in caplog.text


def test_a_failing_course_expiring_step_does_not_stop_the_dispatch(world):
    world["db"].broken.add("entitlements")
    assert sweep.run() == 1
    assert world["mail"] == [50]


def test_no_mail_skips_the_dispatch(world):
    assert sweep.run(no_mail=True) == 0
    assert world["mail"] == []


def test_unconfigured_mail_fails_the_run(world, monkeypatch):
    async def dispatch(limit=50, **kw):
        return learner_email.DispatchSummary(unconfigured=("RESEND_API_KEY",))

    monkeypatch.setattr(learner_email, "dispatch_due", dispatch)
    assert sweep.run() == 1


def test_railway_cron_file():
    config = json.loads((ROOT / "railway.enrollment-sweep.json").read_text())
    assert config["deploy"]["startCommand"] == "python -m scripts.enrollment_sweep"
    assert config["deploy"]["cronSchedule"] == "*/5 * * * *"
    assert config["deploy"]["restartPolicyType"] == "NEVER"


# ── COMMERCE-RETENTION-GAPS-1 (#309): outbox retention purge ─────────────────

def _iso(days_ago: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days_ago)).isoformat()


def test_outbox_retention_scrubs_old_terminal_rows_and_preserves_dedupe(world, monkeypatch, caplog):
    monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", 90)
    world["db"].tables["learner_email_outbox"] = [
        # 1. User row sent 91d ago -> payload emptied, row + dedupe_key kept.
        {
            "id": "out-user-old", "status": "sent", "template": "order_created",
            "user_id": "u-1", "to_email": None, "dedupe_key": "order:1:created",
            "payload": {"order_code": "AVER-111111"}, "sent_at": _iso(91), "created_at": _iso(92),
        },
        # 2. User row sent 89d ago (even though created 95d ago!) -> untouched because sent uses sent_at.
        {
            "id": "out-user-recent-sent", "status": "sent", "template": "order_created",
            "user_id": "u-2", "to_email": None, "dedupe_key": "order:2:created",
            "payload": {"order_code": "AVER-222222"}, "sent_at": _iso(89), "created_at": _iso(95),
        },
        # 3. course_open_alert sent 91d ago -> payload emptied & to_email replaced, dedupe_key kept.
        {
            "id": "out-alert-old", "status": "sent", "template": "course_open_alert",
            "user_id": None, "to_email": "guest@example.com", "dedupe_key": "open_alert:abc",
            "payload": {"alert_id": "abc", "unsubscribe_token": "tok"},
            "sent_at": _iso(91), "created_at": _iso(92),
        },
        # 4. pending row created 120d ago -> untouched.
        {
            "id": "out-pending", "status": "pending", "template": "course_open_alert",
            "user_id": None, "to_email": "waiting@example.com", "dedupe_key": "open_alert:pend",
            "payload": {"alert_id": "pend"}, "sent_at": None, "created_at": _iso(120),
        },
        # 5. skipped row created 91d ago (sent_at is NULL) -> uses created_at -> scrubbed.
        {
            "id": "out-skipped-old", "status": "skipped", "template": "course_open_alert",
            "user_id": None, "to_email": "skip@example.com", "dedupe_key": "open_alert:skip",
            "payload": {"alert_id": "skip"}, "sent_at": None, "created_at": _iso(91),
        },
        # 6. failed row created 91d ago (sent_at is NULL) -> uses created_at -> scrubbed.
        {
            "id": "out-failed-old", "status": "failed", "template": "order_confirmed",
            "user_id": "u-3", "to_email": None, "dedupe_key": "order:3:confirmed",
            "payload": {"order_code": "AVER-333333"}, "sent_at": None, "created_at": _iso(91),
        },
        # 7. skipped row created 89d ago -> untouched.
        {
            "id": "out-skipped-new", "status": "skipped", "template": "order_confirmed",
            "user_id": "u-4", "to_email": None, "dedupe_key": "order:4:confirmed",
            "payload": {"order_code": "AVER-444444"}, "sent_at": None, "created_at": _iso(89),
        },
    ]

    with caplog.at_level(logging.INFO):
        assert sweep.run() == 0

    by_id = {r["id"]: r for r in world["db"].tables["learner_email_outbox"]}
    assert len(by_id) == 7  # zero deletes

    assert by_id["out-user-old"]["payload"] == {}
    assert by_id["out-user-old"]["to_email"] is None
    assert by_id["out-user-old"]["dedupe_key"] == "order:1:created"

    assert by_id["out-user-recent-sent"]["payload"] == {"order_code": "AVER-222222"}

    assert by_id["out-alert-old"]["payload"] == {}
    assert by_id["out-alert-old"]["to_email"] == "erased@erased.invalid"
    assert by_id["out-alert-old"]["dedupe_key"] == "open_alert:abc"

    assert by_id["out-pending"]["payload"] == {"alert_id": "pend"}
    assert by_id["out-pending"]["to_email"] == "waiting@example.com"

    assert by_id["out-skipped-old"]["payload"] == {}
    assert by_id["out-skipped-old"]["to_email"] == "erased@erased.invalid"
    assert by_id["out-skipped-old"]["dedupe_key"] == "open_alert:skip"

    assert by_id["out-failed-old"]["payload"] == {}
    assert by_id["out-failed-old"]["dedupe_key"] == "order:3:confirmed"

    assert by_id["out-skipped-new"]["payload"] == {"order_code": "AVER-444444"}

    assert "[enroll] outbox_retention scrubbed=4 days=90" in caplog.text
    assert "guest@example.com" not in caplog.text
    assert "AVER-111111" not in caplog.text

    # Second run is idempotent (0 updates).
    caplog.clear()
    with caplog.at_level(logging.INFO):
        sweep.purge_outbox_retention()
    assert "[enroll] outbox_retention scrubbed=0 days=90" in caplog.text


@pytest.mark.parametrize("raw", [0, "0", "", "   ", None, -1, 3651, "abc", True, 90.5])
def test_outbox_retention_disabled_values_leave_rows_untouched_with_one_log(world, monkeypatch, caplog, raw):
    monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", raw)
    world["db"].tables["learner_email_outbox"] = [
        {
            "id": "out-old", "status": "sent", "template": "order_created",
            "user_id": "u-1", "to_email": None, "dedupe_key": "order:1:created",
            "payload": {"secret": "keep"}, "sent_at": _iso(400), "created_at": _iso(400),
        },
    ]
    with caplog.at_level(logging.INFO):
        sweep.purge_outbox_retention()
    assert world["db"].tables["learner_email_outbox"][0]["payload"] == {"secret": "keep"}
    retention_logs = [r for r in caplog.records if "outbox_retention" in r.getMessage() or "LEARNER_OUTBOX_RETENTION_DAYS" in r.getMessage()]
    assert len(retention_logs) == 1
    assert not any(table == "learner_email_outbox" for table, _ in world["db"].calls)


@pytest.mark.parametrize("raw", ["0", "", "-5", "3651", "abc", "1" * 5000])
def test_settings_validator_disables_outbox_retention_instead_of_defaulting(caplog, raw):
    with caplog.at_level(logging.WARNING):
        cfg = Settings(LEARNER_OUTBOX_RETENTION_DAYS=raw)
    assert cfg.LEARNER_OUTBOX_RETENTION_DAYS is None
    assert len([r for r in caplog.records if "LEARNER_OUTBOX_RETENTION_DAYS" in r.getMessage()]) == 1


def test_settings_validator_accepts_valid_outbox_retention_bounds():
    assert Settings(LEARNER_OUTBOX_RETENTION_DAYS="1").LEARNER_OUTBOX_RETENTION_DAYS == 1
    assert Settings(LEARNER_OUTBOX_RETENTION_DAYS="3650").LEARNER_OUTBOX_RETENTION_DAYS == 3650
    assert Settings().LEARNER_OUTBOX_RETENTION_DAYS is None


def test_outbox_retention_unset_runs_full_sweep_with_zero_outbox_writes(world, monkeypatch, caplog):
    monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", Settings().LEARNER_OUTBOX_RETENTION_DAYS)
    world["db"].tables["learner_email_outbox"] = [
        {
            "id": "out-old", "status": "sent", "template": "order_created",
            "user_id": "u-1", "to_email": None, "dedupe_key": "order:1:created",
            "payload": {"order_code": "AVER-KEEP"}, "sent_at": _iso(400), "created_at": _iso(400),
        },
        {
            "id": "out-alert", "status": "sent", "template": "course_open_alert",
            "user_id": None, "to_email": "guest@example.com", "dedupe_key": "alert:keep",
            "payload": {"alert_id": "keep"}, "sent_at": _iso(400), "created_at": _iso(400),
        },
    ]
    with caplog.at_level(logging.INFO):
        assert sweep.run() == 0
    assert not any(table == "learner_email_outbox" for table, _ in world["db"].calls)
    assert world["db"].tables["learner_email_outbox"][0]["payload"] == {"order_code": "AVER-KEEP"}
    assert world["db"].tables["learner_email_outbox"][1]["to_email"] == "guest@example.com"
    assert "[enroll] outbox_retention skipped=disabled" in caplog.text


def test_outbox_retention_dry_run_reports_exact_count_with_zero_writes_or_pii(world, monkeypatch, caplog):
    monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", 90)
    world["db"].tables["learner_email_outbox"] = [
        {
            "id": "out-old-user", "status": "sent", "template": "order_created",
            "user_id": "u-1", "to_email": None, "dedupe_key": "order:1:created",
            "payload": {"order_code": "AVER-SECRET-1"}, "sent_at": _iso(91), "created_at": _iso(92),
        },
        {
            "id": "out-old-alert-email-only", "status": "sent", "template": "course_open_alert",
            "user_id": None, "to_email": "private-guest@example.com", "dedupe_key": "alert:1",
            "payload": {}, "sent_at": _iso(95), "created_at": _iso(95),
        },
        {
            "id": "out-failed-old", "status": "failed", "template": "order_confirmed",
            "user_id": "u-2", "to_email": None, "dedupe_key": "order:2:confirmed",
            "payload": {"order_code": "AVER-SECRET-2"}, "sent_at": None, "created_at": _iso(95),
        },
        {
            "id": "out-recent", "status": "sent", "template": "order_created",
            "user_id": "u-3", "to_email": None, "dedupe_key": "order:3:created",
            "payload": {"order_code": "AVER-RECENT"}, "sent_at": _iso(10), "created_at": _iso(10),
        },
        {
            "id": "out-scrubbed", "status": "sent", "template": "order_created",
            "user_id": "u-4", "to_email": None, "dedupe_key": "order:4:created",
            "payload": {}, "sent_at": _iso(200), "created_at": _iso(200),
        },
    ]
    with caplog.at_level(logging.INFO):
        assert sweep.run(dry_run_retention=True) == 0
    writes = [(t, op) for t, op in world["db"].calls if t == "learner_email_outbox" and op != "select"]
    assert writes == []
    by_id = {r["id"]: r for r in world["db"].tables["learner_email_outbox"]}
    assert by_id["out-old-user"]["payload"] == {"order_code": "AVER-SECRET-1"}
    assert by_id["out-old-alert-email-only"]["to_email"] == "private-guest@example.com"
    assert by_id["out-failed-old"]["payload"] == {"order_code": "AVER-SECRET-2"}
    assert "[enroll] outbox_retention dry_run=true would_scrub=3 days=90" in caplog.text
    assert "private-guest@example.com" not in caplog.text
    assert "AVER-SECRET-1" not in caplog.text
    assert "AVER-SECRET-2" not in caplog.text


def test_outbox_retention_skips_many_scrubbed_pages_with_bounded_reads(world, monkeypatch):
    monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", 90)
    old_ts = _iso(250)
    rows = [
        {
            "id": f"out-done-{i:04d}", "status": "sent", "template": "order_created",
            "user_id": "u-1", "to_email": None, "dedupe_key": f"order:{i}:done",
            "payload": {}, "sent_at": old_ts, "created_at": old_ts,
        }
        for i in range(1500)
    ]
    rows.append({
        "id": "out-user-pending", "status": "sent", "template": "order_created",
        "user_id": "u-2", "to_email": None, "dedupe_key": "order:unscrubbed:user",
        "payload": {"order_code": "AVER-PENDING"}, "sent_at": old_ts, "created_at": old_ts,
    })
    rows.append({
        "id": "out-alert-email-only", "status": "sent", "template": "course_open_alert",
        "user_id": None, "to_email": "leftover@example.com", "dedupe_key": "alert:unscrubbed",
        "payload": {}, "sent_at": old_ts, "created_at": old_ts,
    })
    world["db"].tables["learner_email_outbox"] = rows
    assert sweep.purge_outbox_retention() == 2
    selects = [c for c in world["db"].calls if c == ("learner_email_outbox", "select")]
    updates = [c for c in world["db"].calls if c == ("learner_email_outbox", "update")]
    assert len(selects) == 2  # 1 page for 'sent' + 1 for 'skipped'/'failed' (never scanned 3 scrubbed pages)
    assert len(updates) == 2
    by_id = {r["id"]: r for r in rows}
    assert by_id["out-user-pending"]["payload"] == {}
    assert by_id["out-alert-email-only"]["to_email"] == "erased@erased.invalid"


def test_outbox_retention_main_cli_dry_run_flag(world, monkeypatch, caplog):
    monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", 90)
    world["db"].tables["learner_email_outbox"] = [
        {
            "id": "out-cli", "status": "sent", "template": "order_created",
            "user_id": "u-1", "to_email": None, "dedupe_key": "order:cli",
            "payload": {"order_code": "AVER-CLI"}, "sent_at": _iso(100), "created_at": _iso(100),
        },
    ]
    with caplog.at_level(logging.INFO):
        assert sweep.main(["--no-mail", "--dry-run-retention"]) == 0
    assert world["db"].tables["learner_email_outbox"][0]["payload"] == {"order_code": "AVER-CLI"}
    assert "[enroll] outbox_retention dry_run=true would_scrub=1 days=90" in caplog.text


def test_outbox_retention_runs_even_with_no_mail(world, monkeypatch):
    monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", 90)
    world["db"].tables["learner_email_outbox"] = [
        {
            "id": "out-old", "status": "sent", "template": "order_created",
            "user_id": "u-1", "to_email": None, "dedupe_key": "order:1:created",
            "payload": {"order_code": "AVER-999999"}, "sent_at": _iso(91), "created_at": _iso(91),
        },
    ]
    assert sweep.run(no_mail=True) == 0
    assert world["mail"] == []
    assert world["db"].tables["learner_email_outbox"][0]["payload"] == {}


def test_outbox_retention_keyset_handles_tied_timestamps_and_concurrent_delete(world, monkeypatch):
    monkeypatch.setattr(sweep.settings, "LEARNER_OUTBOX_RETENTION_DAYS", 90)
    tied_ts = _iso(200)
    rows = [
        {
            "id": f"out-done-{i:04d}", "status": "sent", "template": "order_created",
            "user_id": "u-1", "to_email": None, "dedupe_key": f"order:{i}:done",
            "payload": {}, "sent_at": tied_ts, "created_at": tied_ts,
        }
        for i in range(500)
    ]
    target = {
        "id": "out-done-0500", "status": "sent", "template": "order_created",
        "user_id": "u-2", "to_email": None, "dedupe_key": "order:500:pending",
        "payload": {"order_code": "AVER-KEYSET"}, "sent_at": tied_ts, "created_at": tied_ts,
    }
    rows.append(target)
    db = world["db"]
    db.tables["learner_email_outbox"] = rows

    # Simulate concurrent deletion of an already-scrubbed page-1 row before page 2 runs.
    orig_table = db.table
    select_calls = {"n": 0}

    class _ConcurrentTable:
        def __init__(self, inner):
            self._inner = inner

        def __getattr__(self, name):
            attr = getattr(self._inner, name)
            if name == "execute":
                def _exec():
                    is_select = self._inner._update is None and self._inner._insert is None
                    res = attr()
                    if is_select:
                        select_calls["n"] += 1
                        if select_calls["n"] == 1:
                            db.tables["learner_email_outbox"].pop(0)
                    return res
                return _exec
            if callable(attr):
                def _wrapped(*args, **kwargs):
                    out = attr(*args, **kwargs)
                    return self if out is self._inner else out
                return _wrapped
            return attr

    def _table(name):
        inner = orig_table(name)
        return _ConcurrentTable(inner) if name == "learner_email_outbox" else inner

    monkeypatch.setattr(db, "table", _table)
    sweep.purge_outbox_retention()
    assert select_calls["n"] == 2  # 1 filtered page for 'sent' + 1 for 'skipped'/'failed'
    assert target["payload"] == {}
