"""CLASS-START-CLOSES-PRACTICE-1 (D-1245): the page can say which open attempt a start
closes, and work for a class or practice never closes a mock exam attempt.

Both skills run their real routes on an in-memory database that applies the filters
the routes send.
"""
from __future__ import annotations

import asyncio
import copy
import uuid
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from routers import listening as lr
from routers.listening import attempts as la
from routers import reading_student as rs
from services import mock_attempt_flags, mock_paper_policy
from tests.test_listening_abandon_attempt import _DB, _Query
from tests.test_reading_student_nonblocking import SITTING, U1, U2, _call, _Env, _run

CLASS_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"
CLASS_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"


def _policy(states):
    """``guard_owned_attempt`` with the exam states of ``states`` (sitting id → state)."""
    def guard(_db, skill, attempt, *, purpose="resume"):
        state = states.get(attempt.get("sitting_id"), "running")
        if state == "ended":
            raise mock_paper_policy.PaperPolicyError({"reason": "sitting_not_active"}, 409)
        if state == "unreadable":
            raise mock_paper_policy.unavailable(purpose, skill, attempt["test_id"])
    return guard


# ── Reading ───────────────────────────────────────────────────────────


@pytest.fixture
def reading(monkeypatch):
    env = _Env(monkeypatch)
    env.states = {}
    monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", _policy(env.states))
    return env


def _boot(env, **params):
    response = _run(env, lambda c: _call(c, "boot", params=params))
    assert response.status_code == 200, response.text
    return response.json()


def _start(env, **params):
    return _run(env, lambda c: _call(c, "start", params=params))


def _statuses(env):
    return {row["id"]: row["status"] for row in env.db.rows("reading_test_attempts")}


def test_reading_class_work_names_the_practice_attempt_it_would_close(reading):
    mine = reading.attempt(updated_at="2026-12-25T01:00:00+00:00")
    for q_num, text in ((1, "TRUE"), (2, "cat"), (3, "  ")):
        reading.answer(mine["id"], q_num, text)
    body = _boot(reading, class_item=CLASS_A)
    assert body["in_progress"] is None
    assert body["other_open_attempt"] == {
        "source": "self", "answered": 2, "updated_at": "2026-12-25T01:00:00+00:00", "closable": True,
        "closes": [{"attempt_id": mine["id"], "source": "self", "answered": 2}]}
    assert _start(reading, class_item=CLASS_A).status_code == 200
    assert _statuses(reading)[mine["id"]] == "abandoned"


def test_reading_class_b_names_the_class_a_attempt(reading):
    reading.attempt(class_assignment_item_id=CLASS_A)
    other = _boot(reading, class_item=CLASS_B)["other_open_attempt"]
    assert (other["source"], other["class_item"], other["answered"]) == ("class", CLASS_A, 0)


def test_reading_practice_page_resumes_class_work_and_says_so(reading):
    work = reading.attempt(class_assignment_item_id=CLASS_A)
    body = _boot(reading)
    assert (body["in_progress"]["attempt_id"], body["in_progress"]["source"]) == (work["id"], "class")
    assert "other_open_attempt" not in body


@pytest.mark.parametrize("seed", [
    lambda env: None,
    lambda env: env.attempt(expired=True),
    lambda env: env.attempt(U2),
    lambda env: env.attempt(status="submitted"),
])
def test_reading_field_is_absent_without_an_own_open_attempt(reading, seed):
    seed(reading)
    assert "other_open_attempt" not in _boot(reading, class_item=CLASS_A)


def test_reading_running_mock_exam_refuses_the_start_and_stays_open(reading):
    exam = reading.attempt(sitting_id=SITTING)
    assert _boot(reading, class_item=CLASS_A)["other_open_attempt"] == {
        "source": "mock", "answered": None, "updated_at": None, "closable": False}
    response = _start(reading, class_item=CLASS_A)
    assert (response.status_code, response.json()["detail"]) == (409, {"reason": "mock_attempt_open"})
    assert _statuses(reading) == {exam["id"]: "in_progress"}


@pytest.mark.parametrize("expired,state", [(True, "running"), (False, "ended")])
def test_reading_mock_exam_that_is_over_does_not_lock_the_test(reading, expired, state):
    exam = reading.attempt(sitting_id=SITTING, expired=expired)
    reading.states[SITTING] = state
    assert "other_open_attempt" not in _boot(reading, class_item=CLASS_A)
    assert _start(reading, class_item=CLASS_A).status_code == 200
    assert _statuses(reading)[exam["id"]] == "abandoned"


def test_reading_unreadable_exam_state_closes_nothing(reading):
    exam = reading.attempt(sitting_id=SITTING)
    reading.states[SITTING] = "unreadable"
    assert "other_open_attempt" not in _boot(reading, class_item=CLASS_A)
    with pytest.raises(mock_paper_policy.PaperPolicyError) as refused:  # main.py answers 503
        _start(reading, class_item=CLASS_A)
    assert refused.value.status_code == 503
    assert _statuses(reading) == {exam["id"]: "in_progress"}


@pytest.mark.parametrize("moment", ["update", "select"])
def test_reading_exam_opening_during_the_start_is_409_not_503(reading, moment):
    """The exam opens after the check (``select``) or after the close (``update``)."""
    mine = reading.attempt()
    opened = []

    def open_exam():
        if not opened:
            with reading.db.lock:
                for row in reading.db.tables["reading_test_attempts"]:
                    if row["id"] == mine["id"]:
                        row["status"] = "abandoned"
                opened.append(reading.attempt(sitting_id=SITTING)["id"])

    reading.db.hooks.append((lambda q: (q.name, q.op) == ("reading_test_attempts", moment), open_exam))
    response = _start(reading, class_item=CLASS_A)
    assert (response.status_code, response.json()["detail"]) == (409, {"reason": "mock_attempt_open"})
    assert _statuses(reading)[opened[0]] == "in_progress"


def test_reading_field_costs_two_reads_and_a_failed_read_still_opens_the_test(reading):
    reading.attempt()
    reading.db.statements.clear()
    _boot(reading, class_item=CLASS_B)
    with_field = [s for s in reading.db.statements if s[0].startswith("reading_test_attempts")
                  or s[0] == "reading_attempt_answers"]
    assert len(with_field) <= 3  # the resume read that was there, and two more

    def broken(query):
        return query.name == "reading_attempt_answers"

    def fail():
        raise RuntimeError("read failed")

    reading.db.hooks.append((broken, fail))
    body = _boot(reading, class_item=CLASS_B)
    assert body["test"]["test_id"] and "other_open_attempt" not in body


# The start reads the attempts again and closes only what the learner agreed to (HOLD on #4072).


def _start_agreed(env, agreed, **params):
    body = {"purpose": "practice", "agreed_to_close": agreed}
    return _run(env, lambda c: _call(c, "start", params=params, json=body))


def _agree(row, answered):
    return {"attempt_id": row["id"], "answered": answered}


def test_reading_start_refuses_when_the_page_could_not_read_the_attempt(reading):
    mine = reading.attempt()
    reading.answer(mine["id"], 1, "TRUE")
    response = _start_agreed(reading, [], class_item=CLASS_A)
    assert response.status_code == 409
    detail = response.json()["detail"]
    assert detail["reason"] == "other_attempt_open"
    assert detail["other_open_attempt"]["closes"] == [{"attempt_id": mine["id"], "source": "self", "answered": 1}]
    assert _statuses(reading) == {mine["id"]: "in_progress"}
    assert _start_agreed(reading, [_agree(mine, 1)], class_item=CLASS_A).status_code == 200
    assert _statuses(reading)[mine["id"]] == "abandoned"


def test_reading_start_refuses_an_answer_saved_after_the_question(reading):
    mine = reading.attempt()
    for q_num in (1, 2, 3):
        reading.answer(mine["id"], q_num, "TRUE")
    assert _start_agreed(reading, [_agree(mine, 2)]).status_code == 409
    assert _statuses(reading) == {mine["id"]: "in_progress"}


@pytest.mark.parametrize("over", [{}, {"expired": True}])
def test_reading_start_needs_no_question_for_an_empty_or_expired_attempt(reading, over):
    mine = reading.attempt(**over)
    if over:
        reading.answer(mine["id"], 1, "TRUE")
        assert "other_open_attempt" not in _boot(reading, class_item=CLASS_A)
    assert _start_agreed(reading, [], class_item=CLASS_A).status_code == 200
    assert _statuses(reading)[mine["id"]] == "abandoned"


@pytest.mark.parametrize("table", ["reading_test_attempts", "reading_attempt_answers"])
def test_reading_start_closes_nothing_when_the_attempt_cannot_be_read(reading, table):
    mine = reading.attempt()
    reading.answer(mine["id"], 1, "TRUE")

    def fail():
        raise RuntimeError("read failed")

    reading.db.hooks.append((lambda query: query.name == table, fail))
    with pytest.raises(mock_paper_policy.PaperPolicyError) as refused:
        _start_agreed(reading, [_agree(mine, 1)])
    assert refused.value.status_code == 503
    assert _statuses(reading) == {mine["id"]: "in_progress"}


def test_reading_agreement_is_checked_again_when_another_tab_opens_an_attempt(reading):
    mine = reading.attempt()
    opened = []

    def open_another():
        if not opened:
            with reading.db.lock:
                for row in reading.db.tables["reading_test_attempts"]:
                    if row["id"] == mine["id"]:
                        row["status"] = "abandoned"
            opened.append(reading.attempt()["id"])
            reading.answer(opened[0], 1, "TRUE")

    reading.db.hooks.append((lambda q: q.name == "reading_test_attempts" and q.op == "update", open_another))
    response = _start_agreed(reading, [_agree(mine, 0)])
    assert opened and response.status_code == 409
    assert response.json()["detail"]["other_open_attempt"]["closes"][0]["attempt_id"] == opened[0]
    assert _statuses(reading)[opened[0]] == "in_progress"


# ── Listening ─────────────────────────────────────────────────────────


class _ListeningQuery(_Query):
    def insert(self, row):
        self.new_row = row
        return self

    def execute(self):
        if self.db.fail and self.db.fail(self):
            raise RuntimeError("read failed")
        row = getattr(self, "new_row", None)
        if row is None:
            return super().execute()
        self.db.tables[self.table].append(copy.deepcopy(row))
        return SimpleNamespace(data=[copy.deepcopy(row)])


class _ListeningDB(_DB):
    fail = None

    def table(self, name):
        return _ListeningQuery(self, name)


TEST = "44444444-4444-4444-8444-444444444444"


@pytest.fixture
def listening(monkeypatch):
    db = _ListeningDB([])
    db.tables["listening_tests"][0].update(status="published", full_audio_storage_path="a.mp3")
    db.states = {}

    async def auth(_authorization):
        return {"id": U1}

    async def no_gate(*_a, **_k):
        return None

    monkeypatch.setattr(lr, "supabase_admin", db)
    monkeypatch.setattr(lr, "_require_auth", auth)
    monkeypatch.setattr(lr, "_attempt_write_guarded", lambda _id: False)
    monkeypatch.setattr(lr, "assert_mock_content_access", lambda *a, **k: {"attempt_purpose": "practice"},
                        raising=False)
    monkeypatch.setattr(la, "validate_class_item_for_test", lambda *a, **k: None)
    monkeypatch.setattr(la, "ablock_new_work_unless_resuming", no_gate)
    monkeypatch.setattr(la, "admit_start", lambda *a, **k: None)
    monkeypatch.setattr(la.cambridge_access_gate, "require_active_cohort_for_cambridge", lambda *a, **k: None)
    monkeypatch.setattr(la.blackeye, "test_identity", lambda *a, **k: db.tables["listening_tests"][0])
    monkeypatch.setattr(mock_paper_policy, "authorize", lambda *a, **k: {
        "allowed": True, "attempt_purpose": "practice", "paper_revision": 0, "policy_revision": 0})
    monkeypatch.setattr(mock_paper_policy, "guard_owned_attempt", _policy(db.states))
    monkeypatch.setattr(mock_attempt_flags, "review_flag_state",
                        lambda *a, **k: {"flag_protocol": "question-cas-v1", "review_flags": []})
    return db


def _add(db, *, answers=("library", " "), expired=False, guarded=False, **over):
    now = datetime.now(timezone.utc)
    row = {
        "id": str(uuid.uuid4()), "test_id": TEST, "user_id": U1, "status": "in_progress",
        "answers": [{"q_num": n, "user_answer": text} for n, text in enumerate(answers, 1)],
        "sitting_id": None, "class_assignment_item_id": None, "attempt_purpose": "practice",
        "started_at": now.isoformat(), "created_at": now.isoformat(), "updated_at": now.isoformat(),
        "resume_expires_at": (now + timedelta(hours=-1 if expired else 5)).isoformat(),
        "write_guard_at": now.isoformat() if guarded else None, **over,
    }
    db.tables["listening_test_attempts"].append(row)
    return row


def _open(db, **scope):
    args = {"standalone": False, "class_item": None, "sitting_id": None, **scope}
    return asyncio.run(la.get_in_progress_listening_attempt(uuid.UUID(TEST), authorization="Bearer t", **args))


def _begin(db, **scope):
    args = {"standalone": False, "class_item": None, **scope}
    return asyncio.run(la.start_listening_test_attempt(
        uuid.UUID(TEST), body=None, authorization="Bearer t", **args))


def _open_ids(db):
    return {r["id"] for r in db.tables["listening_test_attempts"] if r["status"] == "in_progress"}


@pytest.mark.parametrize("guarded", [False, True])
def test_listening_class_work_names_the_practice_attempt(listening, guarded):
    mine = _add(listening, guarded=guarded)
    body = _open(listening, class_item=CLASS_A)
    assert body == {"attempt": None, "other_open_attempt": {
        "source": "self", "answered": 1, "updated_at": mine["updated_at"], "closable": not guarded,
        **({} if guarded else {"closes": [{"attempt_id": mine["id"], "source": "self", "answered": 1}]})}}
    if guarded:
        with pytest.raises(HTTPException) as refused:
            _begin(listening, class_item=CLASS_A)
        assert refused.value.detail["reason"] == "attempt_guarded"
        assert _open_ids(listening) == {mine["id"]}
    else:
        started = _begin(listening, class_item=CLASS_A)
        assert _open_ids(listening) == {started["attempt_id"]}


def test_listening_class_b_names_the_class_a_attempt(listening):
    _add(listening, class_assignment_item_id=CLASS_A)
    other = _open(listening, class_item=CLASS_B)["other_open_attempt"]
    assert (other["source"], other["class_item"]) == ("class", CLASS_A)


def test_listening_practice_page_resumes_class_work_and_says_so(listening):
    work = _add(listening, class_assignment_item_id=CLASS_A)
    body = _open(listening)
    assert (body["attempt"]["attempt_id"], body["attempt"]["source"]) == (work["id"], "class")
    assert "other_open_attempt" not in body


@pytest.mark.parametrize("over", [None, {"expired": True}, {"user_id": U2}, {"status": "submitted"}])
def test_listening_field_is_absent_without_an_own_open_attempt(listening, over):
    if over:
        _add(listening, **over)
    assert _open(listening, class_item=CLASS_A) == {"attempt": None}


def test_listening_mock_exam_stays_open_and_is_offered_only_inside_the_exam(listening):
    exam = _add(listening, sitting_id=SITTING)
    assert _open(listening) == {"attempt": None}
    assert _open(listening, class_item=CLASS_A) == {"attempt": None}
    started = _begin(listening, class_item=CLASS_A)
    assert _open_ids(listening) == {exam["id"], started["attempt_id"]}
    assert _open(listening, class_item=CLASS_A)["attempt"]["attempt_id"] == started["attempt_id"]
    inside = _open(listening, sitting_id=SITTING)
    assert (inside["attempt"]["attempt_id"], inside["attempt"]["source"]) == (exam["id"], "mock")
    assert "other_open_attempt" not in inside


def test_listening_guarded_attempt_is_named_before_a_newer_unguarded_one(listening):
    _add(listening, guarded=True, updated_at="2026-12-20T00:00:00+00:00")
    _add(listening, class_assignment_item_id=CLASS_A, updated_at="2026-12-25T00:00:00+00:00")
    other = _open(listening, class_item=CLASS_B)["other_open_attempt"]
    assert (other["source"], other["closable"]) == ("self", False)


def test_listening_failed_read_still_opens_the_test(listening):
    _add(listening)
    reads = []

    def second_attempt_read(query):
        if query.table == "listening_test_attempts":
            reads.append(query)
        return len(reads) == 2

    listening.fail = second_attempt_read
    assert _open(listening, class_item=CLASS_A) == {"attempt": None}


@pytest.mark.parametrize("test_type", ["full", "drill", "practice"])
@pytest.mark.parametrize("scope", [
    {}, {"standalone": True}, {"class_item": CLASS_A}, {"class_item": CLASS_B}])
@pytest.mark.parametrize("item", [None, CLASS_A, CLASS_B])
@pytest.mark.parametrize("sitting", [None, SITTING])
def test_listening_page_announces_exactly_what_the_start_closes(listening, test_type, scope, item, sitting):
    """One open attempt of every kind, against every way of opening the page: either
    the page offers it or names it and the start closes it, or neither happens."""
    listening.tables["listening_tests"][0]["test_type"] = test_type
    row = _add(listening, class_assignment_item_id=item, sitting_id=sitting)
    body = _open(listening, **scope)
    listening.calls.clear()
    announced = body["attempt"] is not None or "other_open_attempt" in body
    _begin(listening, **scope)
    assert announced == (row["id"] not in _open_ids(listening))


def test_listening_field_costs_at_most_two_reads(listening):
    _add(listening)
    _open(listening, class_item=CLASS_A)
    assert len(listening.calls) <= 3  # the resume read that was there, and two more


def _begin_agreed(db, agreed, **scope):
    args = {"standalone": False, "class_item": None, **scope}
    body = lr._ListeningAttemptStartRequest(purpose="practice", agreed_to_close=agreed)
    return asyncio.run(la.start_listening_test_attempt(
        uuid.UUID(TEST), body=body, authorization="Bearer t", **args))


def _refused(db, agreed, **scope):
    before = _open_ids(db)
    with pytest.raises(HTTPException) as refused:
        _begin_agreed(db, agreed, **scope)
    assert (refused.value.status_code, _open_ids(db)) == (409, before)
    assert refused.value.detail["reason"] == "other_attempt_open"
    return refused.value.detail["other_open_attempt"]


def test_listening_older_attempt_with_answers_is_named_over_a_newer_empty_one(listening):
    old = _add(listening, class_assignment_item_id=CLASS_A, updated_at="2026-12-20T00:00:00+00:00")
    empty = _add(listening, answers=(), updated_at="2026-12-25T00:00:00+00:00")
    other = _open(listening, class_item=CLASS_B)["other_open_attempt"]
    assert (other["source"], other["answered"], other["closable"]) == ("class", 1, True)
    assert other["closes"] == [{"attempt_id": old["id"], "source": "class", "answered": 1},
                               {"attempt_id": empty["id"], "source": "self", "answered": 0}]
    assert _refused(listening, [_agree(empty, 0)], class_item=CLASS_B) == other
    started = _begin_agreed(listening, [_agree(old, 1), _agree(empty, 0)], class_item=CLASS_B)
    assert _open_ids(listening) == {started["attempt_id"]}


@pytest.mark.parametrize("agreed", [0, 1])
def test_listening_start_refuses_more_answers_than_agreed(listening, agreed):
    mine = _add(listening, answers=("a", "b"))
    assert _refused(listening, [_agree(mine, agreed)], class_item=CLASS_A)["answered"] == 2


def test_listening_expired_attempt_needs_no_question(listening):
    old = _add(listening, expired=True)
    started = _begin_agreed(listening, [])
    assert old["id"] not in _open_ids(listening) and started["attempt_id"] in _open_ids(listening)


def test_listening_start_closes_nothing_when_the_attempts_cannot_be_read(listening):
    mine = _add(listening)
    reads = []

    def whole_rows(query):
        if query.table == "listening_test_attempts" and query.patch is None:
            reads.append(query)
        return len(reads) == 2  # the first read looks for guarded attempts

    listening.fail = whole_rows
    with pytest.raises(mock_paper_policy.PaperPolicyError) as refused:
        _begin_agreed(listening, [_agree(mine, 1)])
    assert (refused.value.status_code, _open_ids(listening)) == (503, {mine["id"]})


def test_listening_attempt_opened_after_the_check_stays_open(listening):
    mine = _add(listening)
    opened = []

    def open_another(query):
        if query.table == "listening_test_attempts" and query.patch and not opened:
            opened.append(_add(listening)["id"])
        return False

    listening.fail = open_another
    started = _begin_agreed(listening, [_agree(mine, 1)])
    assert _open_ids(listening) == {opened[0], started["attempt_id"]}


def test_listening_agreement_never_reaches_a_guarded_or_mock_attempt(listening):
    exam = _add(listening, sitting_id=SITTING)
    started = _begin_agreed(listening, [_agree(exam, 9)])
    assert _open_ids(listening) == {exam["id"], started["attempt_id"]}
    guarded = _add(listening, guarded=True)
    with pytest.raises(HTTPException) as refused:
        _begin_agreed(listening, [_agree(guarded, 9)])
    assert refused.value.detail["reason"] == "attempt_guarded"
    assert guarded["id"] in _open_ids(listening)


@pytest.mark.parametrize("guarded", [False, True])
def test_listening_attempt_to_resume_does_not_hide_the_other_one(listening, guarded):
    """A full test open from the library and from an assignment: starting over closes both."""
    listening.tables["listening_tests"][0]["test_type"] = "full"
    other_row = _add(listening, guarded=guarded, created_at="2026-12-20T00:00:00+00:00", answers=("a", "b"))
    mine = _add(listening, class_assignment_item_id=CLASS_A)
    body = _open(listening, class_item=CLASS_A)
    assert body["attempt"]["attempt_id"] == mine["id"]
    named = body["other_open_attempt"]
    assert (named["source"], named["answered"], named["closable"]) == ("self", 2, not guarded)
    if not guarded:
        assert named["closes"] == [{"attempt_id": other_row["id"], "source": "self", "answered": 2}]
        assert len(_refused(listening, [_agree(mine, 1)], class_item=CLASS_A)["closes"]) == 2
        started = _begin_agreed(listening, [_agree(mine, 1), _agree(other_row, 2)], class_item=CLASS_A)
        assert _open_ids(listening) == {started["attempt_id"]}
