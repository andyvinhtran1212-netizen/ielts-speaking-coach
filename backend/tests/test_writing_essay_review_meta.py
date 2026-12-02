"""RESULTSHEET-0065 FR-051 (H55): GET /my-essays/{id} also returns the read-only
``review_mode`` and ``credit_source`` on ``essay``. ``review_mode`` is null only when the
column is NULL (class/admin flow); when it cannot be read (missing column, error,
unrecognised value) the key is absent. ``credit_source`` is null when unknown. A read
problem never fails the request."""
from __future__ import annotations

import asyncio
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).parent.parent))

from routers import writing_student as ws_module  # noqa: E402
from services import credits  # noqa: E402
from services import entitlements as ent_module  # noqa: E402

_STUDENT = {"id": "student-1", "user_id": "user-1"}
_OTHER = {"id": "student-2", "user_id": "user-2"}
_ESSAY_ID = "essay-1"
_ENT = "ent-1"
_PRODUCT = "prod-1"


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _Builder:
    def __init__(self, client, table):
        self.client, self.table = client, table
        self.action, self.cols, self.filters = "select", None, []

    def select(self, cols, *_a, **_k): self.action, self.cols = "select", cols; return self
    def update(self, payload, *_a, **_k): self.action = "update"; return self
    def eq(self, col, val): self.filters.append(("eq", col, val)); return self
    def in_(self, col, vals): self.filters.append(("in", col, list(vals))); return self
    def is_(self, *_a, **_k): return self
    def order(self, *_a, **_k): return self
    def limit(self, *_a, **_k): return self

    def execute(self):
        self.client.calls.append((self.table, self.action, self.cols))
        return self.client.respond(self)


class _Client:
    """One essay owned by student-1. ``review_mode`` is None for a NULL column;
    ``fail`` names tables whose reads raise (a missing column or an outage)."""

    def __init__(self, *, status="delivered", review_mode=None, reservations=(),
                 product_kind="online", fail=()):
        self.status, self.review_mode = status, review_mode
        self.reservations, self.product_kind, self.fail = list(reservations), product_kind, set(fail)
        self.calls: list[tuple] = []

    def table(self, name):
        return _Builder(self, name)

    def respond(self, b):
        class _R:
            pass
        r = _R()
        r.data = []
        if b.table in self.fail and not (b.table == "writing_essays" and "review_mode" not in (b.cols or "")):
            raise RuntimeError(f"{b.table} unavailable")
        owner = dict((col, val) for op, col, val in b.filters if op == "eq").get("student_id")
        if b.table == "writing_essays" and b.action == "select":
            if owner != _STUDENT["id"]:
                return r
            if b.cols == "review_mode":
                r.data = [{"review_mode": self.review_mode}]
            elif b.cols and "instructor_note" in b.cols and "task_type" not in b.cols:
                r.data = [{"instructor_note": None}]
            else:
                r.data = [{"id": _ESSAY_ID, "task_type": "task2", "prompt_text": "Q",
                           "prompt_image_url": None, "essay_text": "E", "status": self.status,
                           "created_at": "2026-10-30T00:00:00Z", "delivered_at": None,
                           "hide_subbands": False, "is_flagged": False, "flag_reasons": [],
                           "flagged_at": None, "error_message": None}]
        elif b.table == "credit_reservations":
            wanted = {col: val for op, col, val in b.filters if op == "eq"}
            assert wanted == {"resource_type": "writing_essay", "resource_id": _ESSAY_ID}
            statuses = next(v for op, col, v in b.filters if op == "in" and col == "status")
            r.data = [dict(x) for x in self.reservations if x["status"] in statuses]
        elif b.table == "entitlements":
            r.data = [{"product_id": _PRODUCT}]
        elif b.table == "course_products":
            r.data = [{"id": _PRODUCT, "kind": self.product_kind}]
        return r


def _get(monkeypatch, student=_STUDENT, metering=True, **kw):
    client = _Client(**kw)
    for module in (ws_module, credits, ent_module):
        monkeypatch.setattr(module, "supabase_admin", client)
    monkeypatch.setattr(ws_module, "attach_signed_image_urls", lambda rows: None)
    monkeypatch.setattr(credits, "_metering_on_or_unknown", lambda: metering)
    return _run(ws_module.get_my_essay(_ESSAY_ID, student=student)), client


def _hold(status, created_at="2026-11-30T10:00:00Z"):
    return {"status": status, "entitlement_id": _ENT, "created_at": created_at}


@pytest.mark.parametrize("review_mode", ["ai_instant", "teacher_review"])
def test_review_mode_is_returned_and_online_credit_for_an_online_product(monkeypatch, review_mode):
    out, _ = _get(monkeypatch, review_mode=review_mode, reservations=[_hold("committed")])
    assert out["essay"]["review_mode"] == review_mode
    assert out["essay"]["credit_source"] == "online"


@pytest.mark.parametrize("kind", ["class", "repractice"])
def test_class_and_repractice_products_mean_class_credit(monkeypatch, kind):
    out, _ = _get(monkeypatch, review_mode="teacher_review", product_kind=kind,
                  reservations=[_hold("committed")])
    assert out["essay"]["credit_source"] == "class"


def test_essay_without_setting_or_hold_returns_nulls(monkeypatch):
    out, _ = _get(monkeypatch)
    assert out["essay"]["review_mode"] is None
    assert out["essay"]["credit_source"] is None
    assert out["essay"]["essay_text"] == "E"


def test_committed_hold_wins_over_open_and_open_is_used_when_alone(monkeypatch):
    out, _ = _get(monkeypatch, reservations=[_hold("open", "2026-11-30T12:00:00Z"), _hold("committed")])
    assert out["essay"]["credit_source"] == "online"
    out, _ = _get(monkeypatch, product_kind="class", reservations=[_hold("open")])
    assert out["essay"]["credit_source"] == "class"


def test_released_or_expired_holds_give_null(monkeypatch):
    out, _ = _get(monkeypatch, reservations=[_hold("released"), _hold("expired")])
    assert out["essay"]["credit_source"] is None


def test_missing_review_mode_column_gives_null_and_the_essay_still_loads(monkeypatch):
    out, _ = _get(monkeypatch, review_mode="ai_instant", fail=["writing_essays"],
                  reservations=[_hold("committed")])
    assert "review_mode" not in out["essay"]
    assert out["essay"]["credit_source"] == "online"
    assert out["essay"]["id"] == _ESSAY_ID


def test_unrecognised_review_mode_value_is_left_out(monkeypatch):
    out, _ = _get(monkeypatch, review_mode="surprise")
    assert "review_mode" not in out["essay"]


@pytest.mark.parametrize("broken", ["credit_reservations", "entitlements", "course_products"])
def test_credit_read_failure_gives_null_and_keeps_review_mode(monkeypatch, broken):
    out, _ = _get(monkeypatch, review_mode="ai_instant", reservations=[_hold("committed")], fail=[broken])
    assert out["essay"]["credit_source"] is None
    assert out["essay"]["review_mode"] == "ai_instant"


def test_metering_off_runs_no_credit_query(monkeypatch):
    out, client = _get(monkeypatch, metering=False, reservations=[_hold("committed")])
    assert out["essay"]["credit_source"] is None
    assert all(table != "credit_reservations" for table, *_ in client.calls)


def test_another_students_essay_is_404_and_reads_nothing_extra(monkeypatch):
    with pytest.raises(HTTPException) as exc:
        _get(monkeypatch, student=_OTHER, review_mode="ai_instant", reservations=[_hold("committed")])
    assert exc.value.status_code == 404


@pytest.mark.parametrize("status", ["grading", "graded", "delivered"])
def test_both_fields_are_present_in_every_status_without_feedback_before_delivery(monkeypatch, status):
    out, _ = _get(monkeypatch, status=status, review_mode="teacher_review", reservations=[_hold("open")])
    assert out["essay"]["review_mode"] == "teacher_review"
    assert out["essay"]["credit_source"] == "online"
    if status != "delivered":
        assert out["feedback"] is None
