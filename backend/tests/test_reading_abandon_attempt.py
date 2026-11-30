"""EXAMREAD-0067 FR-012 / FR-005: POST /api/reading/test/attempts/{id}/abandon
and the server-decided ``submit_deadline_passed``.

Behaviour checks against an in-memory table that applies the same filters the
route sends (``eq``, ``is_``, ``gt``), so the conditional UPDATE is exercised,
not mocked: the 200/401/404/409 branches, the time_limit boundary against
`submit`'s grace window, a submit racing the abandon in both orders, and that
the evidence receipt is written only when this request's UPDATE changed a row.
"""
from __future__ import annotations

import asyncio
import copy
import json
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from routers import reading_student as rs
from services import core_attempt_observation as obs
from services import mock_paper_policy

USER = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"
ATTEMPT = "33333333-3333-4333-8333-333333333333"
TEST = "44444444-4444-4444-8444-444444444444"
LIMIT_MIN = 60
LIMIT_S = LIMIT_MIN * 60


def _ago(seconds: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(seconds=seconds)).isoformat()


def _ahead(seconds: float) -> str:
    return _ago(-seconds)


def _dt(value):
    return datetime.fromisoformat(value) if isinstance(value, str) else value


class _Query:
    def __init__(self, db, table):
        self.db, self.table = db, table
        self.filters, self.patch, self.limit_n = [], None, None

    def select(self, _cols="*", count=None):
        return self

    def update(self, patch):
        self.patch = patch
        return self

    def eq(self, col, value):
        self.filters.append(lambda r: r.get(col) == value)
        return self

    def is_(self, col, value):
        assert value == "null"
        self.filters.append(lambda r: r.get(col) is None)
        return self

    def gt(self, col, value):
        self.filters.append(lambda r: r.get(col) is not None and _dt(r[col]) > _dt(value))
        return self

    def limit(self, n):
        self.limit_n = n
        return self

    def execute(self):
        self.db.calls.append((self.table, "update" if self.patch else "select"))
        if self.patch is not None and self.db.before_update:
            hook, self.db.before_update = self.db.before_update, None
            hook(self.db)
        rows = [r for r in self.db.tables.setdefault(self.table, []) if all(f(r) for f in self.filters)]
        if self.patch is not None:
            for r in rows:
                r.update(self.patch)
        if self.limit_n is not None:
            rows = rows[: self.limit_n]
        out = type("Res", (), {})()
        out.data = [copy.deepcopy(r) for r in rows]
        return out


class _DB:
    def __init__(self, rows):
        self.tables = {
            "reading_test_attempts": rows,
            "reading_tests": [{"id": TEST, "test_id": "cam-r1", "time_limit_minutes": LIMIT_MIN}],
        }
        self.calls = []
        self.before_update = None

    def table(self, name):
        return _Query(self, name)

    @property
    def attempt(self):
        return self.tables["reading_test_attempts"][0]

    def updates(self):
        return [c for c in self.calls if c[1] == "update"]


def _attempt(**over):
    row = {
        "id": ATTEMPT, "test_id": TEST, "user_id": USER, "anon_id": None, "status": "in_progress",
        "sitting_id": None, "class_assignment_item_id": None, "attempt_purpose": "practice",
        "started_at": _ago(600), "resume_expires_at": _ahead(3600), "updated_at": _ago(600),
        "renderer_affinity": "next",
    }
    row.update(over)
    return row


@pytest.fixture
def db(monkeypatch):
    database = _DB([_attempt()])
    users = {"Bearer u": {"id": USER}, "Bearer other": {"id": OTHER}}

    async def fake_auth(authorization):
        if authorization not in users:
            raise HTTPException(401, "Authentication required")
        return users[authorization]

    monkeypatch.setattr(rs, "supabase_admin", database)
    monkeypatch.setattr(rs, "_require_auth", fake_auth)
    monkeypatch.setattr(mock_paper_policy, "load_marking_snapshot", lambda *_a, **_k: None)
    return database


@pytest.fixture
def receipts(monkeypatch):
    calls = []

    async def record(rows, **fields):
        calls.append((rows, fields))

    monkeypatch.setattr(obs, "record_explicit_exam_abandonment", record)
    return calls


def _abandon(token="Bearer u"):
    return asyncio.run(rs.abandon_reading_test_attempt(asyncio.run(_uuid()), authorization=token))


async def _uuid():
    import uuid
    return uuid.UUID(ATTEMPT)


def _body(response) -> dict:
    assert response.headers["cache-control"] == "private, no-store"
    return json.loads(response.body)


def _refusal(token="Bearer u") -> tuple[int, object]:
    with pytest.raises(HTTPException) as exc:
        _abandon(token)
    return exc.value.status_code, exc.value.detail


def test_abandon_closes_the_own_self_selected_attempt_with_one_conditional_update(db, receipts):
    assert _body(_abandon()) == {"attempt_id": ATTEMPT, "status": "abandoned"}
    assert db.attempt["status"] == "abandoned"
    assert len(db.updates()) == 1
    assert len(receipts) == 1 and receipts[0][1]["surface"] == "reading_exam"
    assert receipts[0][1]["test_id"] == TEST and receipts[0][1]["user_id"] == USER


def test_repeating_abandon_is_a_200_and_writes_no_second_receipt(db, receipts):
    _abandon()
    stamp = db.attempt["updated_at"]
    assert _body(_abandon()) == {"attempt_id": ATTEMPT, "status": "abandoned"}
    assert db.attempt["updated_at"] == stamp
    assert len(receipts) == 1


def test_no_bearer_is_401_and_a_guest_attempt_is_never_abandoned(db, receipts):
    assert _refusal(token=None)[0] == 401
    db.attempt.update(user_id=None, anon_id="capability")
    assert _refusal()[0] == 404
    assert db.attempt["status"] == "in_progress" and not receipts


def test_someone_elses_attempt_is_404_not_403(db, receipts):
    assert _refusal(token="Bearer other")[0] == 404
    assert db.attempt["status"] == "in_progress" and not receipts


def test_submitted_attempt_is_409_already_submitted(db, receipts):
    db.attempt["status"] = "submitted"
    assert _refusal() == (409, {"reason": "already_submitted"})
    assert db.attempt["status"] == "submitted" and not receipts


@pytest.mark.parametrize("field,value", [("sitting_id", "55555555-5555-4555-8555-555555555555"),
                                         ("class_assignment_item_id", "66666666-6666-4666-8666-666666666666")])
def test_sitting_and_class_item_attempts_are_not_self_selected(db, receipts, field, value):
    db.attempt[field] = value
    assert _refusal() == (409, {"reason": "not_self_selected"})
    assert db.attempt["status"] == "in_progress" and not receipts


def test_resume_window_over_is_409_resume_expired(db, receipts):
    db.attempt["resume_expires_at"] = _ago(1)
    assert _refusal() == (409, {"reason": "resume_expired"})
    assert db.attempt["status"] == "in_progress"


def test_boundary_inside_time_limit_abandons_past_it_is_time_expired(db, receipts):
    db.attempt["started_at"] = _ago(LIMIT_S - 30)
    assert _body(_abandon())["status"] == "abandoned"

    db.attempt.update(status="in_progress", started_at=_ago(LIMIT_S + 30))
    assert _refusal() == (409, {"reason": "time_expired"})
    assert db.attempt["status"] == "in_progress"


def test_inside_the_grace_window_abandon_is_refused_but_submit_would_still_run(db):
    started = _ago(LIMIT_S + 30)
    db.attempt["started_at"] = started
    test = {"time_limit_minutes": LIMIT_MIN}
    assert _refusal() == (409, {"reason": "time_expired"})
    assert rs._submit_deadline_passed(db.attempt, test) is False


def test_submit_wins_the_race_abandon_reads_back_submitted(db, receipts):
    db.before_update = lambda d: d.attempt.update(status="submitted")
    assert _refusal() == (409, {"reason": "already_submitted"})
    assert db.attempt["status"] == "submitted" and not receipts


def test_abandon_wins_the_race_submit_is_refused_and_writes_nothing(db, receipts):
    _abandon()
    before = copy.deepcopy(db.attempt)
    with pytest.raises(HTTPException) as exc:
        rs._submit_reading_test_attempt_sync(ATTEMPT, rs._SubmitRequest(), {"id": USER}, None)
    assert exc.value.status_code == 422
    assert db.attempt == before


def test_a_closed_attempt_keeps_its_answers_untouched_and_has_no_result(db):
    db.attempt.update(score=None, band_estimate=None)
    _abandon()
    assert db.attempt["status"] == "abandoned"
    assert db.attempt["score"] is None and db.attempt["band_estimate"] is None


def test_submit_deadline_passed_uses_submits_comparison():
    test = {"time_limit_minutes": LIMIT_MIN}
    grace = rs._SUBMIT_GRACE_SECONDS
    now = datetime.now(timezone.utc)

    def at(elapsed):
        return {"started_at": (now - timedelta(seconds=elapsed)).isoformat(), "sitting_id": None}

    assert rs._submit_deadline_passed(at(LIMIT_S + grace), test, now=now) is False   # not strictly greater
    assert rs._submit_deadline_passed(at(LIMIT_S + grace + 1), test, now=now) is True
    assert rs._submit_deadline_passed(at(10), test, now=now) is False
    assert rs._submit_deadline_passed({**at(LIMIT_S + grace + 99), "sitting_id": "s"}, test, now=now) is False
    assert rs._submit_deadline_passed({"sitting_id": None}, test, now=now) is False  # no started_at
    assert rs._submit_deadline_passed(at(LIMIT_S + grace + 1), {}, now=now) is False  # no limit


def test_published_test_select_carries_test_type_for_the_full_test_gate(monkeypatch):
    """EXAMREAD-0067 FR-004: the test payload exposes the server's `test_type`."""
    seen = {}

    class Chain:
        def select(self, cols, **_k):
            seen["cols"] = cols
            return self

        def eq(self, *_a):
            return self

        def limit(self, *_a):
            return self

        def execute(self):
            return type("R", (), {"data": [{"id": TEST, "test_type": "full"}]})()

    class Client:
        def table(self, name):
            assert name == "reading_tests"
            return Chain()

    monkeypatch.setattr(rs, "supabase_admin", Client())
    assert rs._fetch_published_test("cam-r1")["test_type"] == "full"
    assert "test_type" in seen["cols"].split(",")
