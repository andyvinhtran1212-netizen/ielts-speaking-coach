"""ADMIN-ATTENTION-LATENCY-2 PR A (mục 468, D-532): timing instrumentation tests.

Verifies that:
- response bodies of /admin/attention and /instructor/attention are unchanged
  (no timing keys leaked into JSON);
- the existing ``staff_attention`` info log carries block durations, block
  start offsets from request start, memo lock wait, sub-stages, and row counts,
  with zero IDs/emails/names;
- when ``ENABLE_SERVER_TIMING=True``, ``GET /admin/attention`` emits those
  details in ``Server-Timing`` (recorded on the async loop after ``to_thread``),
  while ``GET /instructor/attention`` and other routes keep their original header;
- when ``ENABLE_SERVER_TIMING=False``, no ``Server-Timing`` header is emitted;
- ``_Ctx.memo`` serialises same-key contention (recording ``memo_wait``) and
  never deadlocks on nested different keys.
"""

from __future__ import annotations

import logging
import re
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager

from fastapi.testclient import TestClient

import main
from config import settings
from models.admin_attention import AdminAttentionOut, InstructorAttentionOut
from routers import admin_attention as mod
from services import server_timing, staff_attention
from tests.test_admin_attention import (  # noqa: F401
    DEFAULTS,
    NOW,
    S_LAN,
    U_ADMIN,
    U_TEACH,
    db,
)
from tests.test_admin_learners import _as

_PART_RE = re.compile(r"^\s*([a-z0-9_-]+);dur=([0-9]+(?:\.[0-9]+)?)\s*$")
_REQUIRED_METRICS = {
    "build_ms",
    "memo_wait",
    "n_people",
    "n_att_cw_items",
    "n_att_cw_unledgered",
    "n_att_cw_assignments",
    "n_due_cw_items",
    "n_due_cw_unledgered",
    "n_due_cw_assignments",
    "sub_people",
    "sub_att_cw_items",
    "sub_att_cw_assignments",
    "sub_att_cw_cohorts",
    "sub_att_cw_spk_ev",
    "sub_att_cw_handins",
    "sub_due_cw_items",
    "sub_due_cw_assignments",
    "sub_due_cw_cohorts",
    "sub_due_cw_spk_ev",
    "sub_due_cw_handins",
    "sub_spk_scores",
    "sub_wrt_scores",
    "b_exams_today",
    "s_exams_today",
    "b_writing_review",
    "s_writing_review",
    "b_assignments_overdue",
    "s_assignments_overdue",
    "b_classes_week",
    "s_classes_week",
    "b_attention_learners",
    "s_attention_learners",
    "b_ops_week_on_time_rate",
    "s_ops_week_on_time_rate",
    "b_ops_week_inactive_learners",
    "s_ops_week_inactive_learners",
    "b_ops_week_review_wait_median_hours",
    "s_ops_week_review_wait_median_hours",
}


@contextmanager
def _server_timing_enabled():
    prev = settings.ENABLE_SERVER_TIMING
    settings.ENABLE_SERVER_TIMING = True
    try:
        yield
    finally:
        settings.ENABLE_SERVER_TIMING = prev


def _parse_header(header: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for part in header.split(","):
        match = _PART_RE.match(part)
        assert match, f"invalid Server-Timing entry: {part!r}"
        out[match.group(1)] = float(match.group(2))
    return out


def _client() -> TestClient:
    return TestClient(main.app)


def test_admin_attention_header_and_log_have_metrics_without_pii_or_body_changes(db, caplog):
    # Ensure at least one unledgered item triggers Speaking + test_attempt_handins reads
    for item in db.rows.get("class_assignment_items", []):
        if item.get("student_id") == S_LAN:
            item["submitted_at"] = None
            break

    with _server_timing_enabled(), caplog.at_level(logging.INFO, logger=mod.logger.name):
        res = _client().get("/admin/attention", headers={"Authorization": "Bearer admin"})

    assert res.status_code == 200
    body = res.json()
    AdminAttentionOut.model_validate(body)
    assert set(body) == {"queues", "classes_week", "attention_learners", "ops_week", "sources_failed", "generated_at"}
    assert "timings" not in body

    header = res.headers.get("server-timing")
    assert header
    parsed = _parse_header(header)
    assert {"total", "auth", "db", "app"}.issubset(parsed)
    missing = _REQUIRED_METRICS - set(parsed)
    assert not missing, f"missing Server-Timing entries: {sorted(missing)}"
    assert all(v >= 0 for v in parsed.values())
    assert parsed["n_people"] >= 1
    assert parsed["n_att_cw_items"] >= 1
    assert parsed["n_att_cw_unledgered"] >= 1
    assert parsed["n_att_cw_assignments"] >= 1
    assert parsed["n_due_cw_items"] >= 1
    assert parsed["n_due_cw_unledgered"] >= 1
    assert parsed["n_due_cw_assignments"] >= 1
    # Legacy merged keys must not collide across the two class_work blocks.
    for merged in ("n_items", "n_unledgered", "n_assignments", "sub_cw_items", "sub_cw_assignments", "sub_cw_spk_ev", "sub_cw_handins"):
        assert merged not in parsed, f"unexpected merged metric: {merged}"

    logs = [rec.getMessage() for rec in caplog.records if rec.getMessage().startswith("staff_attention ")]
    assert len(logs) == 1
    line = logs[0]
    assert "admin=True" in line
    for key in ("build_ms=", "memo_wait=", "n_people=",
                "n_att_cw_items=", "n_att_cw_unledgered=", "n_att_cw_assignments=",
                "n_due_cw_items=", "n_due_cw_unledgered=", "n_due_cw_assignments=",
                "b_attention_learners=", "s_attention_learners=", "sub_people=",
                "sub_att_cw_items=", "sub_att_cw_handins=", "sub_att_cw_spk_ev=",
                "sub_due_cw_items=", "sub_due_cw_handins=", "sub_due_cw_spk_ev=",
                "sub_spk_scores=", "sub_wrt_scores="):
        assert key in line, f"missing {key!r} in log line: {line}"
    assert "@" not in line
    assert S_LAN not in line
    assert U_ADMIN not in line
    assert "Lan" not in line


def test_instructor_attention_and_other_routes_keep_original_server_timing_header(db, monkeypatch, caplog):
    _as(monkeypatch, db, U_TEACH)
    with _server_timing_enabled(), caplog.at_level(logging.INFO, logger=mod.logger.name):
        inst_res = _client().get("/instructor/attention", headers={"Authorization": "Bearer teacher"})
        other_res = _client().get("/api/reading/test")

    assert inst_res.status_code == 200
    body = inst_res.json()
    InstructorAttentionOut.model_validate(body)
    assert "ops_week" not in body
    assert "timings" not in body

    inst_parsed = _parse_header(inst_res.headers["server-timing"])
    assert set(inst_parsed) == {"total", "auth", "db", "app"}

    assert other_res.status_code == 401
    other_parsed = _parse_header(other_res.headers["server-timing"])
    assert set(other_parsed) == {"total", "auth", "db", "app"}

    logs = [rec.getMessage() for rec in caplog.records if rec.getMessage().startswith("staff_attention ")]
    assert len(logs) == 1 and "admin=False" in logs[0] and "build_ms=" in logs[0]


def test_admin_attention_no_server_timing_header_when_disabled(db):
    assert settings.ENABLE_SERVER_TIMING is False
    res = _client().get("/admin/attention", headers={"Authorization": "Bearer admin"})
    assert res.status_code == 200
    assert "server-timing" not in res.headers


def test_memo_records_lock_wait_and_allows_nested_keys():
    timings = staff_attention.TimingLog()
    ctx = staff_attention._Ctx(
        now=NOW,
        thresholds=dict(DEFAULTS),
        cohort_ids=None,
        viewer_id=None,
        hide_test=False,
        timings=timings,
    )
    entered = threading.Event()
    calls = 0

    def slow_read():
        nonlocal calls
        calls += 1
        entered.set()
        time.sleep(0.05)
        return "value"

    def second_caller():
        entered.wait(timeout=2.0)
        return ctx.memo("shared", slow_read)

    with ThreadPoolExecutor(max_workers=2) as pool:
        f1 = pool.submit(ctx.memo, "shared", slow_read)
        f2 = pool.submit(second_caller)
        assert f1.result(timeout=2.0) == "value"
        assert f2.result(timeout=2.0) == "value"

    assert calls == 1
    assert timings.snapshot()["memo_wait"] >= 15.0

    # Nested memo on distinct keys must not deadlock.
    assert ctx.memo("outer", lambda: ctx.memo("inner", lambda: 42)) == 42


def test_record_detail_ignores_invalid_names_and_is_noop_outside_request():
    server_timing.record_detail("sa_outside", 1.0)
    token = server_timing.start_request()
    try:
        server_timing.record_detail("valid_name", 12.5)
        server_timing.record_detail("Invalid Name;bad", 99.0)
        header = server_timing.format_header(20.0)
    finally:
        server_timing.reset_request(token)
    parsed = _parse_header(header)
    assert parsed["valid_name"] == 12.5
    assert "Invalid" not in header
    assert "99.00" not in header


def test_class_work_records_separate_att_cw_and_due_cw_metric_sets(db):
    from datetime import datetime, timezone
    from services import learner_attention, staff_attention

    timings = staff_attention.TimingLog()
    now = datetime(2026, 12, 22, 10, 0, tzinfo=timezone.utc)
    item_students = list(dict.fromkeys(
        str(r["student_id"]) for r in db.rows.get("class_assignment_items", []) if r.get("student_id")
    ))
    assert len(item_students) >= 1

    learner_attention.assignment_history(
        item_students, now, None, timings=timings, metric_prefix="att_cw",
    )
    learner_attention.class_work(
        item_students[:1], now, None, timings=timings, metric_prefix="due_cw",
    )

    snap = timings.snapshot()
    assert snap["n_att_cw_items"] >= 1
    assert snap["n_due_cw_items"] >= 1
    assert snap["n_att_cw_items"] >= snap["n_due_cw_items"]
    assert "sub_att_cw_items" in snap and "sub_due_cw_items" in snap
    for merged in ("n_items", "n_unledgered", "n_assignments", "sub_cw_items", "sub_cw_assignments"):
        assert merged not in snap, f"unexpected merged metric: {merged}"
