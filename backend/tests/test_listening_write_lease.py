"""LISTENLEASE-0105: route behaviour of the Listening write lease and CAS.

The SQL (check order, serialization of a save against a takeover, renew) is
proved against a real PostgreSQL in test_migration_512_listening_answer_write_lease.py.
This file proves what the ROUTES add on top, against an in-memory database
whose RPCs mirror those functions: legacy attempts untouched (FR-001), the
409 mapping and 422 rules (FR-002), admission switch and renew (FR-003), the
token on first submit / abandon with the receipt retry and the timed-mock
deadline exception (FR-006), logging without secrets (FR-008) and the
`write_guarded` read (FR-009).
"""

from __future__ import annotations

import asyncio
import copy
import logging
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from routers import listening
from routers.listening import attempts as attempts_mod
from services import listening_blackeye as blackeye
from services import mock_correction_service

from test_class_archive_listening_submit_snapshot import (
    GRADED_ROWS, _DB as _BaseDB, _Query as _BaseQuery, _wire,
)
from explanation_rows_fake import paper_without_explanations  # noqa: F401

ATT = "att-1"
TOKEN = str(uuid.UUID(int=1))
OTHER_TOKEN = str(uuid.UUID(int=2))
FUTURE = "2999-01-01T00:00:00+00:00"
PAST = "2000-01-01T00:00:00+00:00"
SECRET_ANSWER = "SECRET_ANSWER_TEXT"


def _digest_or_none(token):
    return None if token is None else attempts_mod._lease_digest(token)


class _Query(_BaseQuery):
    def is_(self, field, value):
        assert value == "null"
        self.filters.append(("null", field, None))
        return self

    def _holds(self, row):
        rest = []
        for flt in self.filters:
            if flt[0] == "null":
                if row.get(flt[1]) is not None:
                    return False
            else:
                rest.append(flt)
        saved, self.filters = self.filters, rest
        try:
            return super()._holds(row)
        finally:
            self.filters = saved


class _DB(_BaseDB):
    """Mirrors fn_upsert_listening_answer (guarded attempts refused),
    fn_upsert_listening_answer_cas and the take / renew functions of 512."""

    def __init__(self, attempt):
        super().__init__(attempt)
        self.rpc_calls: list = []

    def table(self, name):
        return _Query(self, name)

    @staticmethod
    def _res(data):
        return SimpleNamespace(execute=lambda: SimpleNamespace(data=data))

    def rpc(self, name, params):
        self.rpc_calls.append((name, copy.deepcopy(params)))
        row = self.row
        if name == "fn_upsert_listening_answer":
            if row["status"] != "in_progress" or row.get("write_guard_at"):
                return self._res(None)
            self._put(row, params["p_q_num"], params["p_user_answer"])
            return self._res(len(row["answers"]))
        if name == "fn_listening_take_write_lease":
            if row["status"] != "in_progress" or (not row.get("write_guard_at") and not params["p_allow_new"]):
                return self._res(None)
            row["write_guard_at"] = row.get("write_guard_at") or "2026-11-30T00:00:00+00:00"
            raw = str(uuid.uuid4())
            row["write_lease_token_sha256"] = attempts_mod._lease_digest(raw)   # the raw token is never stored
            row["write_lease_expires_at"] = FUTURE
            return self._res({"lease_token": raw, "expires_at": FUTURE})
        if name == "fn_listening_renew_write_lease":
            if not row.get("write_guard_at") or row.get("write_lease_token_sha256") != _digest_or_none(params["p_token"]):
                return self._res(None)
            return self._res(FUTURE)
        assert name == "fn_upsert_listening_answer_cas"
        if row["status"] != "in_progress":
            return self._res({"ok": False, "reason": "not_open"})
        if not row.get("write_guard_at"):
            return self._res({"ok": False, "reason": "not_guarded"})
        if params["p_token"] is None:
            return self._res({"ok": False, "reason": "lease_required"})
        if row.get("write_lease_token_sha256") != _digest_or_none(params["p_token"]):
            return self._res({"ok": False, "reason": "lease_lost"})
        if row.get("write_lease_expires_at", FUTURE) < "2026-11-30":   # PAST fixture = expired
            return self._res({"ok": False, "reason": "lease_expired"})
        stored = next((a["user_answer"] for a in row["answers"] if a["q_num"] == params["p_q_num"]), None)
        if stored is not None and stored == params["p_user_answer"]:
            return self._res({"ok": True, "applied": False, "answer_count": len(row["answers"])})
        if stored != params["p_base_value"]:
            return self._res({"ok": False, "reason": "answer_conflict", "stored_value": stored})
        self._put(row, params["p_q_num"], params["p_user_answer"])
        return self._res({"ok": True, "applied": True, "answer_count": len(row["answers"])})

    @staticmethod
    def _put(row, q_num, answer):
        kept = [a for a in row["answers"] if a["q_num"] != q_num]
        kept.append({"q_num": q_num, "user_answer": answer, "answered_at": "2026-11-30T00:00:01+00:00"})
        row["answers"] = sorted(kept, key=lambda a: a["q_num"])


def _attempt(**over):
    row = {"id": ATT, "user_id": "u1", "test_id": "t1", "status": "in_progress",
           "scoring_policy": "diagnostic", "sitting_id": None, "class_assignment_item_id": None,
           "started_at": "2026-11-03T00:00:00+00:00", "resume_expires_at": FUTURE,
           "answers": [{"q_num": 1, "user_answer": "alpha", "answered_at": "2026-11-03T00:00:00+00:00"}]}
    row.update(over)
    return row


def _guarded(**over):
    lease = {"write_guard_at": "2026-11-30T00:00:00+00:00", "write_lease_token_sha256": attempts_mod._lease_digest(TOKEN),
             "write_lease_expires_at": FUTURE}
    return _attempt(**{**lease, **over})


@pytest.fixture
def wire(monkeypatch):
    def make(row, policy="diagnostic", flag=True):
        db = _DB(row)
        _wire(monkeypatch, db, policy)
        monkeypatch.setattr(attempts_mod.blackeye, "attempt_is_blackeye", lambda *_a, **_k: False)
        monkeypatch.setattr(attempts_mod, "require_resume_active", lambda _a: None)
        monkeypatch.setattr(attempts_mod.settings, "LISTENING_WRITE_GUARD_ENABLED", flag)
        monkeypatch.setattr(attempts_mod.settings, "LISTENING_WRITE_LEASE_SECONDS", 60)
        return db
    return make


def _save(**fields):
    body = listening.TestAttemptAnswerPatchRequest(**{"q_num": 1, "user_answer": "x", **fields})
    return asyncio.run(listening.patch_listening_test_attempt_answer(ATT, body, authorization="Bearer t"))


def _error(call):
    with pytest.raises(HTTPException) as caught:
        call()
    return caught.value


def _reason(exc):
    assert exc.status_code == 409
    assert exc.headers["Cache-Control"] == "private, no-store"
    return exc.detail["reason"]


def test_request_model_distinguishes_a_missing_base_from_null():
    omitted = listening.TestAttemptAnswerPatchRequest(q_num=1, user_answer="a")
    null = listening.TestAttemptAnswerPatchRequest(q_num=1, user_answer="a", base_value=None)
    assert "base_value" not in omitted.model_fields_set and "base_value" in null.model_fields_set


# FR-001: an attempt that never took a lease is byte-for-byte today's behaviour.
def test_legacy_attempt_ignores_base_value_and_token_and_answers_as_before(wire):
    db = wire(_attempt())
    out = _save(user_answer="beta", base_value="whatever", lease_token="not-a-uuid")
    assert out == {"attempt_id": ATT, "answer_count": 1, "performance_event_recorded": False}
    assert [c[0] for c in db.rpc_calls] == ["fn_upsert_listening_answer"]
    assert db.row["answers"][0]["user_answer"] == "beta"


# FR-001/FR-002: the legacy function refuses an attempt that became guarded after the read.
def test_a_legacy_write_that_lost_the_race_to_a_takeover_is_lease_required(wire, monkeypatch):
    db = wire(_attempt())
    original = db.rpc

    def guard_then_write(name, params):
        if name == "fn_upsert_listening_answer":
            db.row.update(write_guard_at="2026-11-30T00:00:00+00:00", write_lease_token_sha256=attempts_mod._lease_digest(TOKEN),
                          write_lease_expires_at=FUTURE)
        return original(name, params)
    monkeypatch.setattr(db, "rpc", guard_then_write)
    assert _reason(_error(lambda: _save(user_answer="sneaky"))) == "lease_required"
    assert db.row["answers"][0]["user_answer"] == "alpha"


# FR-002: every guarded refusal maps to its 409 and writes nothing.
@pytest.mark.parametrize("fields,reason", [
    ({}, "lease_required"),                                               # old / cached tab
    ({"lease_token": OTHER_TOKEN, "base_value": "alpha"}, "lease_lost"),
])
def test_guarded_save_without_the_current_token_is_refused(wire, fields, reason):
    db = wire(_guarded())
    assert _reason(_error(lambda: _save(**fields))) == reason
    assert db.row["answers"][0]["user_answer"] == "alpha"


def test_guarded_save_conflict_returns_the_stored_value(wire):
    db = wire(_guarded())
    exc = _error(lambda: _save(lease_token=TOKEN, base_value="stale", user_answer="mine"))
    assert _reason(exc) == "answer_conflict" and exc.detail["stored_value"] == "alpha"
    assert db.row["answers"][0]["user_answer"] == "alpha"


def test_guarded_save_expired_token_is_lease_expired(wire):
    db = wire(_guarded(write_lease_expires_at=PAST))
    assert _reason(_error(lambda: _save(lease_token=TOKEN, base_value="alpha"))) == "lease_expired"


def test_guarded_save_with_the_right_base_writes_and_a_retry_is_acknowledged(wire):
    db = wire(_guarded())
    first = _save(lease_token=TOKEN, base_value="alpha", user_answer="beta")
    assert first["answer_count"] == 1 and db.row["answers"][0]["user_answer"] == "beta"
    again = _save(lease_token=TOKEN, base_value="alpha", user_answer="beta")   # lost response, retried
    assert again["answer_count"] == 1 and again["performance_event_recorded"] is False
    assert db.row["answers"][0]["user_answer"] == "beta"


def test_guarded_save_null_base_means_no_answer_yet(wire):
    db = wire(_guarded())
    assert _save(q_num=2, lease_token=TOKEN, base_value=None, user_answer="new")["answer_count"] == 2
    assert _reason(_error(lambda: _save(q_num=3, lease_token=TOKEN, base_value="x"))) == "answer_conflict"


def test_guarded_save_aligns_blank_empty_string_and_null_cas_bases_without_overwriting_non_blank(wire, monkeypatch):
    # 1. Question 1 was cleared to "" in fn_upsert_listening_answer_cas; saving with base_value="" or None succeeds.
    db = wire(_guarded(answers=[{"q_num": 1, "user_answer": "", "answered_at": "2026-11-03T00:00:00+00:00"}]))
    out = _save(q_num=1, lease_token=TOKEN, base_value=None, user_answer="restored")
    assert out["answer_count"] == 1 and db.row["answers"][0]["user_answer"] == "restored"

    # Clear back to "" and overwrite with explicit base_value="".
    _save(q_num=1, lease_token=TOKEN, base_value="restored", user_answer="")
    assert db.row["answers"][0]["user_answer"] == ""
    _save(q_num=1, lease_token=TOKEN, base_value="", user_answer="again")
    assert db.row["answers"][0]["user_answer"] == "again"

    # 2. Untouched question 2 (stored_value is None) accepts base_value="" as blank equivalence.
    assert _save(q_num=2, lease_token=TOKEN, base_value="", user_answer="from-empty-base")["answer_count"] == 2
    assert next(a["user_answer"] for a in db.row["answers"] if a["q_num"] == 2) == "from-empty-base"

    # 3. Atomic race guard: if another writer saves a non-blank answer before the second CAS check,
    #    the second CAS call still rejects with 409 answer_conflict and preserves the concurrent answer.
    db_race = wire(_guarded(answers=[{"q_num": 1, "user_answer": "", "answered_at": "2026-11-03T00:00:00+00:00"}]))
    orig_rpc = db_race.rpc
    calls = 0

    def race_on_second_cas(name, params):
        nonlocal calls
        res = orig_rpc(name, params)
        if name == "fn_upsert_listening_answer_cas":
            calls += 1
            if calls == 1:
                db_race.row["answers"][0]["user_answer"] = "concurrent-tab"
        return res

    monkeypatch.setattr(db_race, "rpc", race_on_second_cas)
    exc = _error(lambda: _save(q_num=1, lease_token=TOKEN, base_value=None, user_answer="mine"))
    assert _reason(exc) == "answer_conflict" and exc.detail["stored_value"] == "concurrent-tab"
    assert db_race.row["answers"][0]["user_answer"] == "concurrent-tab"


# FR-002: 422 format validation applies in guarded mode only.
def test_guarded_save_validates_token_format_and_base_presence(wire):
    wire(_guarded())
    assert _error(lambda: _save(lease_token="nope", base_value="alpha")).status_code == 422
    assert _error(lambda: _save(lease_token=TOKEN)).status_code == 422          # token but no base_value
    wire(_attempt())
    assert _save(lease_token="nope")["answer_count"] == 1                        # legacy: ignored


def test_guarded_save_on_a_closed_attempt_is_422_not_a_lease_error(wire):
    db = wire(_guarded(status="submitted"))
    assert _error(lambda: _save(lease_token=TOKEN, base_value="alpha")).status_code == 422
    assert db.rpc_calls == []


# FR-003: admission switch, owner-only take, re-take, renew.
def _take():
    return asyncio.run(listening.take_listening_write_lease(ATT, authorization="Bearer t"))


def _renew(token):
    body = listening.ListeningWriteLeaseRenewRequest(lease_token=token)
    return asyncio.run(listening.renew_listening_write_lease(ATT, body, authorization="Bearer t"))


def test_take_lease_with_admission_off_is_404_and_the_attempt_stays_legacy(wire):
    db = wire(_attempt(), flag=False)
    assert _error(_take).status_code == 404
    assert db.rpc_calls == [] and not db.row.get("write_guard_at")
    assert _save()["answer_count"] == 1                                        # still legacy, no token


def test_take_lease_with_admission_on_guards_the_attempt_and_returns_an_opaque_token(wire):
    db = wire(_attempt())
    import json
    out = json.loads(_take().body)
    assert out["expires_in_seconds"] == 60 and uuid.UUID(out["lease_token"])
    assert db.row["write_guard_at"] and db.rpc_calls[0][1]["p_allow_new"] is True
    # Never stored raw: the owner can read their own attempt row.
    assert db.row["write_lease_token_sha256"] == attempts_mod._lease_digest(out["lease_token"])
    assert out["lease_token"] not in str(db.row.values())


def test_admission_off_never_removes_protection_from_a_guarded_attempt(wire):
    db = wire(_guarded(), flag=False)
    import json
    assert uuid.UUID(json.loads(_take().body)["lease_token"])                  # re-take still works
    assert _reason(_error(lambda: _save(lease_token=TOKEN, base_value="alpha"))) == "lease_lost"
    assert db.rpc_calls[0][1]["p_allow_new"] is False


def test_take_lease_is_not_offered_for_practice_runs_or_closed_attempts(wire, monkeypatch):
    wire(_attempt())
    monkeypatch.setattr(attempts_mod, "_attempt_test_type", lambda _a: "practice")
    assert _error(_take).status_code == 404
    wire(_attempt(status="abandoned"))
    assert _error(_take).status_code == 422


def test_renew_keeps_the_current_token_and_refuses_a_replaced_one(wire):
    wire(_guarded())
    import json
    assert json.loads(_renew(TOKEN).body) == {"expires_in_seconds": 60}
    assert _reason(_error(lambda: _renew(OTHER_TOKEN))) == "lease_lost"
    assert _error(lambda: _renew("nope")).status_code == 422
    wire(_attempt())
    assert _error(lambda: _renew(TOKEN)).status_code == 404                     # never guarded


# FR-008: attempt, question and outcome only.
def test_lease_logs_carry_no_answer_text_base_value_or_token(wire, caplog):
    wire(_guarded())
    caplog.set_level(logging.INFO)
    _error(lambda: _save(lease_token=TOKEN, base_value="stale-base-value", user_answer=SECRET_ANSWER))
    _save(lease_token=TOKEN, base_value="alpha", user_answer=SECRET_ANSWER)
    text = caplog.text
    assert "outcome=answer_conflict" in text and "outcome=ok" in text and ATT in text
    for secret in (SECRET_ANSWER, "stale-base-value", TOKEN):
        assert secret not in text


# FR-006: first submit.
def _submit(token=None, *, body=True):
    payload = listening.ListeningAttemptSubmitRequest(lease_token=token) if body else None
    return asyncio.run(listening.submit_listening_test_attempt(ATT, payload, authorization="Bearer t"))


def test_legacy_submit_is_unchanged_and_writes_no_lease_columns(wire):
    db = wire(_attempt())
    _submit(body=False)
    assert db.row["status"] == "submitted" and "write_lease_token_sha256" not in db.row
    assert all(not any(f[1] == "write_lease_token_sha256" for f in call) for call in db.finalize_calls)


def test_guarded_first_submit_needs_the_current_token(wire):
    db = wire(_guarded())
    assert _reason(_error(lambda: _submit(body=False))) == "lease_required"
    assert _reason(_error(lambda: _submit(OTHER_TOKEN))) == "lease_lost"
    assert db.row["status"] == "in_progress"
    _submit(TOKEN)
    assert db.row["status"] == "submitted"
    assert db.row["write_lease_token_sha256"] is None and db.row["write_lease_expires_at"] is None
    assert any(("eq", "write_lease_token_sha256", attempts_mod._lease_digest(TOKEN)) in call for call in db.finalize_calls)


def test_a_token_that_only_expired_is_accepted_at_submit(wire):
    db = wire(_guarded(write_lease_expires_at=PAST))
    _submit(TOKEN)
    assert db.row["status"] == "submitted"


def test_a_takeover_between_the_check_and_the_settle_is_lease_lost(wire, monkeypatch):
    db = wire(_guarded())
    # Another tab takes over right after the token check, before the settling UPDATE.
    original = attempts_mod._require_current_lease_token

    def check_then_steal(attempt, token):
        original(attempt, token)
        db.row["write_lease_token_sha256"] = attempts_mod._lease_digest(OTHER_TOKEN)
    monkeypatch.setattr(attempts_mod, "_require_current_lease_token", check_then_steal)
    assert _reason(_error(lambda: _submit(TOKEN))) == "lease_lost"
    assert db.row["status"] == "in_progress"


def test_receipt_retry_after_a_settled_sealed_submit_needs_no_token(wire, monkeypatch):
    db = wire(_guarded(sitting_id="sit-1", status="submitted"))
    monkeypatch.setattr(attempts_mod, "_mock_sealed", lambda _a: True)
    out = _submit(body=False)
    assert out["received"] is True and out["sealed"] is True and out["sitting_id"] == "sit-1"
    assert db.finalize_calls == []                                              # never settles twice


def test_timed_mock_deadline_collect_settles_without_a_token(wire, monkeypatch):
    db = wire(_guarded(sitting_id="sit-1"))
    monkeypatch.setattr(attempts_mod, "_mock_sealed", lambda _a: True)
    monkeypatch.setattr(attempts_mod, "_mock_section_deadline_passed", lambda _a: True)
    _submit(body=False)
    assert db.row["status"] == "submitted"
    assert all(not any(f[1] == "write_lease_token_sha256" for f in call) for call in db.finalize_calls)


def test_the_deadline_exception_never_applies_to_a_standalone_test_or_open_clock(wire, monkeypatch):
    # No sitting: a standalone test has no server timer, whatever its resume expiry says.
    assert attempts_mod._mock_section_deadline_passed(_guarded()) is False
    # A sitting whose section clock still runs, or is unreadable, fails closed.
    from services import mock_exam_service as svc
    monkeypatch.setattr(svc, "get_sitting", lambda _i: {"mock_exam_id": "e1"})
    monkeypatch.setattr(svc, "get_published_exam_by_id", lambda _i: {"exam_mode": "live"})
    monkeypatch.setattr(svc, "section_time_remaining_seconds", lambda _e, _s: 120)
    assert attempts_mod._mock_section_deadline_passed(_guarded(sitting_id="s")) is False
    monkeypatch.setattr(svc, "section_time_remaining_seconds", lambda _e, _s: 0)
    assert attempts_mod._mock_section_deadline_passed(_guarded(sitting_id="s")) is True
    monkeypatch.setattr(svc, "get_sitting", lambda _i: (_ for _ in ()).throw(RuntimeError("down")))
    assert attempts_mod._mock_section_deadline_passed(_guarded(sitting_id="s")) is False


def test_standalone_guarded_attempt_past_its_resume_expiry_is_still_rejected(wire, monkeypatch):
    wire(_guarded())
    monkeypatch.setattr(attempts_mod, "require_resume_active",
                        lambda _a: (_ for _ in ()).throw(HTTPException(410, "expired")))
    assert _error(lambda: _submit(TOKEN)).status_code == 410


# FR-006: abandon.
def _abandon(token=None, *, body=True):
    payload = listening.ListeningAttemptAbandonRequest(lease_token=token) if body else None
    return asyncio.run(listening.abandon_listening_test_attempt(ATT, payload, authorization="Bearer t"))


def test_abandoning_a_guarded_attempt_needs_the_token_and_ends_the_lease(wire, monkeypatch):
    monkeypatch.setattr(attempts_mod, "record_explicit_exam_abandonment", AsyncMock())
    db = wire(_guarded())
    assert _reason(_error(lambda: _abandon(body=False))) == "lease_required"
    assert _reason(_error(lambda: _abandon(OTHER_TOKEN))) == "lease_lost"
    _abandon(TOKEN)
    assert db.row["status"] == "abandoned" and db.row["write_lease_token_sha256"] is None
    _abandon(body=False)                                                        # repeat stays tokenless (200)


def test_abandoning_a_legacy_attempt_is_unchanged(wire, monkeypatch):
    monkeypatch.setattr(attempts_mod, "record_explicit_exam_abandonment", AsyncMock())
    db = wire(_attempt())
    _abandon(body=False)
    assert db.row["status"] == "abandoned" and "write_lease_token_sha256" not in db.row


@pytest.mark.parametrize("flag", [True, False])
def test_the_owner_can_take_the_lease_back_and_abandon_with_admission_on_or_off(wire, monkeypatch, flag):
    """Item 965: "Start a new attempt" closes a guarded attempt this way, whatever the setting says now."""
    monkeypatch.setattr(attempts_mod, "record_explicit_exam_abandonment", AsyncMock())
    import json
    db = wire(_guarded(), flag=flag)
    token = json.loads(_take().body)["lease_token"]
    _abandon(token)
    assert db.row["status"] == "abandoned"
    assert _error(_take).status_code == 422                                     # closed: no lease any more
    _abandon(body=False)                                                        # and the abandon repeats its 200


# FR-009: the resume read says the attempt is guarded.
def test_write_guarded_read_tolerates_a_database_without_the_column(monkeypatch):
    class Boom:
        def table(self, _n):
            raise RuntimeError('column listening_test_attempts.write_guard_at does not exist')
    monkeypatch.setattr(attempts_mod, "supabase_admin", Boom())
    assert attempts_mod._attempt_write_guarded(ATT) is False


def test_write_guarded_read_reports_true_only_for_a_guarded_attempt(monkeypatch):
    db = _DB(_guarded())
    monkeypatch.setattr(attempts_mod, "supabase_admin", db)
    assert attempts_mod._attempt_write_guarded(ATT) is True
    db.row.pop("write_guard_at")
    assert attempts_mod._attempt_write_guarded(ATT) is False


# Repo Guard HOLD at c4c2a07: a legacy settle must be bound to "not guarded" at write time.
def _guard_after_read(db, monkeypatch):
    """Another tab takes a lease AFTER the route read the attempt as legacy."""
    original = attempts_mod._legacy_bound

    def read_then_takeover(attempt):
        bound = original(attempt)
        db.row.update(write_guard_at="2026-11-30T00:00:00+00:00", write_lease_token_sha256=attempts_mod._lease_digest(TOKEN),
                      write_lease_expires_at=FUTURE)
        return bound
    monkeypatch.setattr(attempts_mod, "_legacy_bound", read_then_takeover)


def test_legacy_submit_cannot_settle_an_attempt_that_became_guarded_after_the_read(wire, monkeypatch):
    db = wire(_attempt(write_guard_at=None))                 # a database with 512, attempt still legacy
    _guard_after_read(db, monkeypatch)
    assert _reason(_error(lambda: _submit(body=False))) == "lease_required"
    assert db.row["status"] == "in_progress"
    assert any(("null", "write_guard_at", None) in call for call in db.finalize_calls)


def test_legacy_submit_without_migration_512_binds_nothing(wire):
    db = wire(_attempt())                                    # no write_guard_at column at all
    _submit(body=False)
    assert db.row["status"] == "submitted"
    assert all(not any(f[1] == "write_guard_at" for f in call) for call in db.finalize_calls)


def test_deadline_collect_and_receipt_retry_stay_apart_from_the_legacy_bound(wire, monkeypatch):
    db = wire(_guarded(sitting_id="sit-1"))
    monkeypatch.setattr(attempts_mod, "_mock_sealed", lambda _a: True)
    monkeypatch.setattr(attempts_mod, "_mock_section_deadline_passed", lambda _a: True)
    _submit(body=False)                                       # guarded + deadline: settles, no guard filter
    assert db.row["status"] == "submitted"
    assert all(not any(f[1] == "write_guard_at" for f in call) for call in db.finalize_calls)


def test_legacy_abandon_cannot_close_an_attempt_that_became_guarded_after_the_read(wire, monkeypatch):
    monkeypatch.setattr(attempts_mod, "record_explicit_exam_abandonment", AsyncMock())
    db = wire(_attempt(write_guard_at=None))
    _guard_after_read(db, monkeypatch)
    assert _reason(_error(lambda: _abandon(body=False))) == "lease_required"
    assert db.row["status"] == "in_progress"


# Codex P2 at c4c2a07: malformed new fields are ignored for a legacy attempt, at the request boundary too.
@pytest.mark.parametrize("fields", [{"base_value": 123}, {"lease_token": {}}, {"lease_token": 7, "base_value": ["x"]}])
def test_legacy_attempt_ignores_wrongly_typed_new_fields_with_no_422(wire, fields):
    # The request models accept any JSON for the new fields (no boundary 422).
    listening.TestAttemptAnswerPatchRequest(q_num=1, user_answer="a", **fields)
    wire(_attempt())
    assert _save(**fields)["answer_count"] == 1
    listening.ListeningAttemptSubmitRequest(lease_token=fields.get("lease_token", 5))
    listening.ListeningAttemptAbandonRequest(lease_token=fields.get("lease_token", 5))


def test_guarded_attempt_rejects_wrongly_typed_new_fields_with_422(wire):
    wire(_guarded())
    assert _error(lambda: _save(lease_token=TOKEN, base_value=123)).status_code == 422
    assert _error(lambda: _save(lease_token={}, base_value="alpha")).status_code == 422
    assert _error(lambda: _submit_raw({})).status_code == 422                  # submit token of the wrong type


def _submit_raw(token):
    payload = listening.ListeningAttemptSubmitRequest(lease_token=token)
    return asyncio.run(listening.submit_listening_test_attempt(ATT, payload, authorization="Bearer t"))


def test_legacy_submit_ignores_a_wrongly_typed_token(wire):
    db = wire(_attempt())
    _submit_raw({"x": 1})
    assert db.row["status"] == "submitted"


# Repo Guard HOLD at 2ade686: the start-over path must not close a guarded attempt either.
def _start_over(world):
    return asyncio.run(world.invoke())


def test_start_over_leaves_a_guarded_attempt_open_and_creates_nothing(monkeypatch):
    from test_core_exam_abandonment_observation import setup
    world = setup(monkeypatch, "listening", enabled=False)
    world.old["write_guard_at"] = "2026-11-30T00:00:00+00:00"
    world.old["resume_expires_at"] = FUTURE
    before = len(world.db.rows)
    exc = _error(lambda: _start_over(world))
    assert _reason(exc) == "attempt_guarded"
    assert world.old["status"] == "in_progress"                 # still open, answers still savable
    assert len(world.db.rows) == before                          # no replacement inserted
    assert world.other["status"] == world.other_test["status"] == "in_progress"


def test_start_over_is_allowed_when_the_guarded_attempt_is_past_its_resume_expiry(monkeypatch):
    from test_core_exam_abandonment_observation import setup
    world = setup(monkeypatch, "listening", enabled=False)
    world.old["write_guard_at"] = "2026-11-30T00:00:00+00:00"
    world.old["resume_expires_at"] = PAST
    world.old["answers"] = [{"q_num": 1, "user_answer": "kept"}]
    reply = _start_over(world)
    assert reply["attempt_id"] != world.old["id"]                # a replacement was created
    assert world.old["status"] == "in_progress"                  # expired row untouched, not closed here
    assert world.old["write_guard_at"] and world.old["answers"] == [{"q_num": 1, "user_answer": "kept"}]


def test_start_over_of_a_legacy_attempt_is_unchanged(monkeypatch):
    from test_core_exam_abandonment_observation import setup
    world = setup(monkeypatch, "listening", enabled=False)
    world.old["write_guard_at"] = None                           # database with 512, attempt legacy
    reply = _start_over(world)
    assert world.old["status"] == "abandoned" and reply["attempt_id"] != world.old["id"]


def test_start_over_cannot_close_an_attempt_that_became_guarded_after_the_check(monkeypatch):
    from test_core_exam_abandonment_observation import setup
    world = setup(monkeypatch, "listening", enabled=False)
    world.old["write_guard_at"] = None
    original = attempts_mod._open_guarded_attempts
    calls = []

    def probe_then_takeover(scope):
        out = original(scope)
        if not calls:                                            # a tab takes a lease right after the first check
            world.old["write_guard_at"] = "2026-11-30T00:00:00+00:00"
            world.old["resume_expires_at"] = FUTURE
        calls.append(1)
        return out
    monkeypatch.setattr(attempts_mod, "_open_guarded_attempts", probe_then_takeover)
    assert _reason(_error(lambda: _start_over(world))) == "attempt_guarded"
    assert world.old["status"] == "in_progress"                  # the bulk UPDATE required "not guarded"


def test_guarded_probe_tolerates_a_database_without_the_column_and_nothing_else(monkeypatch):
    from postgrest.exceptions import APIError

    class Boom:
        def __init__(self, message):
            self.message = message

        def table(self, _n):
            raise APIError({"message": self.message, "code": "42703"})
    monkeypatch.setattr(attempts_mod, "supabase_admin", Boom("column listening_test_attempts.write_guard_at does not exist"))
    assert attempts_mod._open_guarded_attempts(lambda q: q) == (False, [])
    monkeypatch.setattr(attempts_mod, "supabase_admin", Boom("connection reset"))
    with pytest.raises(APIError):
        attempts_mod._open_guarded_attempts(lambda q: q)
