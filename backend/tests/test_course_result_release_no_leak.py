"""Behavioral no-leak and pass/fail parity tests for COURSETESTRELEASE-0082 (G11-T22).

Covers:
  - State machine & wave-1 contract (`plan.md` 5.5.3 / 5.5.6)
  - Fail-closed on unexpected read error vs NO_GATE on missing 473/522 schema
  - Zero-leak redaction on learner read paths (`plan.md` 5.5.5, FR-080..FR-102)
  - Pass/fail byte-for-byte parity (FR-094) across unreleased teacher_release items
  - KP evidence skipped for single_attempt items (FR-090 / Andy #21a)
"""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from fastapi import HTTPException

from services import course_result_release as rel
from services import student_assigned
from services.account_export import _redact_unreleased_course_tests

NOW = datetime(2026, 12, 24, 10, 0, 0, tzinfo=timezone.utc)


@pytest.fixture(autouse=True)
def _reset_release_schema_cache():
    rel.reset_missing_schema_cache()
    yield
    rel.reset_missing_schema_cache()
# Relative to the real clock: some cases read the gate without a pinned "now".
FUTURE_DUE = (datetime.now(timezone.utc) + timedelta(days=30)).isoformat()
PAST_DUE = "2026-12-20T10:00:00+00:00"

LEAK_KEYS = {
    "score", "correct", "pct", "accuracy", "total_correct", "total_wrong",
    "is_correct", "answer", "accept", "explain", "why_wrong", "right",
}


def _assert_no_non_null_leaks(obj, *, path="$", allow=frozenset()):
    if isinstance(obj, dict):
        for k, v in obj.items():
            if k in LEAK_KEYS and k not in allow:
                assert v is None, f"Leak at {path}.{k} = {v!r}"
            _assert_no_non_null_leaks(v, path=f"{path}.{k}", allow=allow)
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _assert_no_non_null_leaks(item, path=f"{path}[{idx}]", allow=allow)


def _strip_ident(obj):
    if isinstance(obj, dict):
        return {
            k: _strip_ident(v)
            for k, v in obj.items()
            if k not in {
                "item_id", "id", "client_id", "submitted_at", "updated_at",
                "user_id", "student_id", "session_id", "sessions",
                "class_assignment_item_id",
            }
        }
    if isinstance(obj, list):
        return [_strip_ident(x) for x in obj]
    return obj


_ROW_CAP = 1000


class _FakeQuery:
    def __init__(self, rows, err=None):
        self._rows = list(rows)
        self._err = err
        self._filters = []
        self._in_filters = []
        self._limit = None
        self._range = None

    def range(self, start, end):
        self._range = (start, end)
        return self

    def select(self, *_a, **_kw):
        return self

    def eq(self, col, val):
        self._filters.append((col, val))
        return self

    def in_(self, col, vals):
        self._in_filters.append((col, {str(v) for v in vals}))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def order(self, *_a, **_kw):
        return self

    def execute(self):
        if self._err is not None:
            raise self._err
        out = []
        for r in self._rows:
            if any(str(r.get(c)) != str(v) for c, v in self._filters):
                continue
            if any(str(r.get(c)) not in vs for c, vs in self._in_filters):
                continue
            out.append(dict(r))
        if self._range is not None:
            out = out[self._range[0]:self._range[1] + 1]
        if self._limit is not None:
            out = out[:self._limit]
        return SimpleNamespace(data=out[:_ROW_CAP])   # PostgREST cuts silently


class _FakeDB:
    def __init__(self, tables, errors=None):
        self._tables = tables
        self._errors = errors or {}

    def table(self, name):
        rows = self._tables.get(name)
        if rows is None and name == "students":
            rows = [{"id": i["student_id"], "user_id": "u1"}
                    for i in self._tables.get("class_assignment_items", []) if i.get("student_id")]
        return _FakeQuery(rows or [], self._errors.get(name))


def _asg(mode="teacher_release", due_at=FUTURE_DUE, opens_at=None, expected=None, scheduled=None):
    return {
        "id": "asg-1",
        "cohort_id": "coh-1",
        "title": "Midterm",
        "skill": "course",
        "content_id": "bank-1",
        "content_config": {"completion_mode": "single_attempt", "pass_pct": 80, "time_limit_minutes": 60},
        "due_at": due_at,
        "opens_at": opens_at,
        "publish_at": "2026-12-01T00:00:00+00:00",
        "result_release_mode": mode,
        "release_expected_at": expected,
        "release_scheduled_at": scheduled,
    }


def _item(item_id, *, passed=True, submitted_at="2026-12-24T09:00:00+00:00"):
    pct = 90 if passed else 30
    correct = 18 if passed else 6
    return {
        "id": item_id,
        "assignment_id": "asg-1",
        "student_id": f"stu-{item_id}",
        "state": "submitted",
        "opened_at": "2026-12-24T08:00:00+00:00",
        "submitted_at": submitted_at,
        "passed_at": "2026-12-24T09:00:00+00:00" if passed else None,
        "score": pct,
        "mastery": {
            "attempts": [{
                "phase": "run",
                "pct": pct,
                "correct": correct,
                "total": 20,
                "answered_count": 19,
                "blank_count": 1,
                "next_action": "passed" if passed else "retry_full",
                "passed": passed,
                "sessions": [f"sess-{item_id}"],
            }],
        },
    }


# ── State machine & fail-closed contract ────────────────────────────────────


def test_wave1_state_machine_and_course_test_block():
    asg = _asg(opens_at="2026-12-25T00:00:00+00:00", expected="2026-12-28T09:00:00+00:00")
    assert rel.course_test_state({"opened_at": None, "submitted_at": None}, asg, [], now=NOW) == "not_open"

    asg_open = _asg(due_at=PAST_DUE)
    # Wave 1 never returns `absent`.
    assert rel.course_test_state({"opened_at": None, "submitted_at": None}, asg_open, [], now=NOW) == "open"
    assert rel.course_test_state({"opened_at": "2026-12-24T08:00:00+00:00", "submitted_at": None}, asg_open, [], now=NOW) == "in_progress"

    it = _item("p1", passed=True)
    blk_wait = rel.course_test_block(it, _asg(expected="2026-12-28T09:00:00+00:00"), [], now=NOW)
    assert blk_wait["state"] == "awaiting_release"
    assert blk_wait["release"] is None
    assert blk_wait["result"] is None
    assert blk_wait["attempt_kind"] == "initial"
    assert blk_wait["late_until"] is None
    assert blk_wait["late_minutes"] is None
    assert blk_wait["expected_release_at"] == "2026-12-28T09:00:00+00:00"
    assert blk_wait["answered_count"] == 19
    assert blk_wait["blank_count"] == 1
    _assert_no_non_null_leaks(blk_wait)

    # Released at level 1 -> result populated with rounded pct, no band.
    release_row = {"level": "score", "level_rank": 1, "created_at": "2026-12-24T10:00:00+00:00", "note": "Good work"}
    blk_rel = rel.course_test_block(it, _asg(), [release_row], now=NOW, released_by_name="Teacher A")
    assert blk_rel["state"] == "released"
    assert blk_rel["result"] == {"correct": 18, "total": 20, "pct": 90}
    assert blk_rel["release"]["released_by_name"] == "Teacher A"
    assert "band" not in blk_rel

    # Total 0 never renders 0/0.
    it_zero = _item("z1", passed=False)
    it_zero["mastery"]["attempts"][0]["total"] = 0
    blk_zero = rel.course_test_block(it_zero, _asg(), [release_row], now=NOW)
    assert blk_zero["result"] is None


def test_missing_schema_disables_gate_but_other_errors_fail_closed():
    class MissingColErr(Exception):
        code = "42703"

    class TimeoutErr(Exception):
        code = "57014"

    it = _item("m1")
    db_missing = _FakeDB(
        {"class_assignment_items": [it]},
        errors={"class_assignments": MissingColErr('column class_assignments.result_release_mode does not exist')},
    )
    assert rel.result_gate("m1", item=it, db=db_missing, now=NOW) == rel.NO_GATE

    db_down = _FakeDB(
        {"class_assignment_items": [it]},
        errors={"class_assignments": TimeoutErr("statement timeout")},
    )
    g = rel.result_gate("m1", item=it, db=db_down, now=NOW)
    assert g.applies is True and g.sealed_score is True and g.state == "awaiting_release"

    # Legacy NULL / immediate assignment returns NO_GATE with zero extra queries.
    db_boom = _FakeDB({}, errors={"course_result_releases": RuntimeError("must not be called")})
    assert rel.result_gate("m1", item=it, assignment=_asg(mode=None), db=db_boom, now=NOW) == rel.NO_GATE
    assert rel.result_gate("m1", item=it, assignment=_asg(mode="immediate"), db=db_boom, now=NOW) == rel.NO_GATE


# ── Pass/fail pair byte-for-byte parity (FR-094) ───────────────────────────


def test_pass_fail_pair_identical_on_unreleased_teacher_release():
    asg = _asg()
    pass_item = _item("pass", passed=True)
    fail_item = _item("fail", passed=False)
    db = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [pass_item, fail_item],
        "course_result_releases": [],
    })

    # 1. strip_mastery_for_gate (used by get_bank_for_play, FR-084 / FR-091 / FR-093)
    def build_mastery(it):
        g = rel.result_gate(it["id"], item=it, assignment=asg, db=db, now=NOW)
        return rel.strip_mastery_for_gate({
            "item_id": it["id"],
            "passed_at": it["passed_at"],
            "near_threshold": 70,
            "course_action": "review" if it["passed_at"] else "continue",
            "review_only": bool(it["passed_at"]),
            "expiry_pending": False,
            "answers_sealed": False,
            "attempts": it["mastery"]["attempts"],
        }, g, submitted=True)

    m_pass = build_mastery(pass_item)
    m_fail = build_mastery(fail_item)
    _assert_no_non_null_leaks(m_pass)
    _assert_no_non_null_leaks(m_fail)
    assert json.dumps(_strip_ident(m_pass), sort_keys=True) == json.dumps(_strip_ident(m_fail), sort_keys=True)

    # 2. _decorate (FR-088 / FR-091 / FR-102)
    from routers import class_student
    with patch.object(class_student, "bank_has_writing", return_value=False), \
         patch.object(class_student, "course_assignment_action_with_session_truth", side_effect=["review", "continue"]), \
         patch.object(class_student, "supabase_admin", db):
        d_pass = class_student._decorate(pass_item, asg, NOW, releases=[])
        d_fail = class_student._decorate(fail_item, asg, NOW, releases=[])
    _assert_no_non_null_leaks(d_pass)
    _assert_no_non_null_leaks(d_fail)
    assert d_pass["course_action"] == d_fail["course_action"] == "review"
    assert json.dumps(_strip_ident(d_pass), sort_keys=True) == json.dumps(_strip_ident(d_fail), sort_keys=True)
    # student_assigned routes awaiting_release into awaiting_review (FR-099)
    assert student_assigned.group_for(d_pass, accepting=True) == "awaiting_review"
    assert student_assigned.group_for(d_fail, accepting=True) == "awaiting_review"

    # 3. begin_course_full_retry always returns identical 409 result_not_released (FR-092)
    from services.quiz_service import sentence_lab
    errs = []
    for it in (pass_item, fail_item):
        with patch.object(sentence_lab, "_assignment_item_for", return_value=it), \
             patch.object(sentence_lab, "supabase_admin", db):
            with pytest.raises(HTTPException) as exc:
                sentence_lab.begin_course_full_retry(user_id="u", bank_id="bank-1", assignment_item_id=it["id"])
            errs.append((exc.value.status_code, exc.value.detail))
    assert errs[0] == errs[1] == (409, {"code": "result_not_released", "message": "Kết quả bài kiểm tra đang chờ giáo viên công bố."})

    # 4. end_session redacts totals identically (FR-081)
    from services.quiz_service import sessions
    with patch.object(sessions, "supabase_admin", db):
        e_pass = sessions._redact_session_for_gate(
            {"id": "s1", "class_assignment_item_id": "pass", "total_correct": 18, "total_wrong": 2, "accuracy": 0.9}, "u",
        )
        e_fail = sessions._redact_session_for_gate(
            {"id": "s2", "class_assignment_item_id": "fail", "total_correct": 6, "total_wrong": 14, "accuracy": 0.3}, "u",
        )
    _assert_no_non_null_leaks(e_pass)
    _assert_no_non_null_leaks(e_fail)
    assert json.dumps(_strip_ident(e_pass), sort_keys=True) == json.dumps(_strip_ident(e_fail), sort_keys=True)


# ── Level progression on course_answer_report (FR-083 / FR-064) ────────────


def test_course_answer_report_respects_release_levels():
    from services.quiz_service import analytics
    asg_open_due = _asg(due_at=PAST_DUE)
    asg_future_due = _asg(due_at=FUTURE_DUE)
    it = _item("r1", passed=True)

    # Level 0 & Level 1 -> sealed: true, zero questions
    for releases in ([], [{"item_id": "r1", "level": "score", "level_rank": 1, "created_at": "2026-12-24T10:00:00+00:00"}]):
        db = _FakeDB({
            "class_assignments": [asg_future_due],
            "class_assignment_items": [it],
            "course_result_releases": releases,
        })
        with patch.object(analytics, "_course_review_gate", return_value=None), \
             patch.object(analytics, "_assignment_item_for_review", return_value=it), \
             patch.object(analytics, "supabase_admin", db):
            rep = analytics.course_answer_report(user_id="u1", bank_id="bank-1", assignment_item_id="r1")
        assert rep["sealed"] is True and rep["questions"] == []
        assert rep["state"] == ("awaiting_release" if not releases else "released")

    # Level 2 -> answers stripped, is_correct kept; Level 3 before due_at -> answers stripped + answers_release_at
    for asg, lvl, expect_answers in (
        (asg_open_due, 2, False),
        (asg_future_due, 3, False),
        (asg_open_due, 3, True),
    ):
        db = _FakeDB({
            "class_assignments": [asg],
            "class_assignment_items": [it],
            "course_result_releases": [{"item_id": "r1", "level": rel.RANK_LEVEL[lvl], "level_rank": lvl, "created_at": "2026-12-24T10:00:00+00:00"}],
        })
        def _fake_pages(table, *_a, **_kw):
            if table == "quiz_sessions":
                return [{"id": "s1", "user_id": "u1", "kind": "run", "class_assignment_item_id": "r1", "duration_sec": 100, "ended_at": "2026-12-24T09:00:00+00:00"}]
            if table == "quiz_attempts":
                return [{"session_id": "s1", "qid": "Q1", "answer_given": "0", "is_correct": True, "response_time_ms": 1000, "created_at": "2026-12-24T08:05:00+00:00"}]
            if table == "quiz_questions":
                return [{"qid": "Q1", "item_key": "k1", "type": "mcq", "counts_toward_mastery": True, "prompt": "P?", "options": ["A", "B"], "answer": 0, "explain": "Exp", "why_wrong": {"1": "No"}}]
            return []

        with patch.object(analytics, "_course_review_gate", return_value=None), \
             patch.object(analytics, "_assignment_item_for_review", return_value=it), \
             patch.object(analytics, "_bank_meta_for_review_or_404", return_value={"id": "bank-1", "title": "T"}), \
             patch.object(analytics, "_report_pages", side_effect=_fake_pages), \
             patch.object(analytics, "supabase_admin", db):
            rep = analytics.course_answer_report(user_id="u1", bank_id="bank-1", assignment_item_id="r1")
        assert len(rep["questions"]) == 1
        q = rep["questions"][0]
        assert q["is_correct"] is True
        if expect_answers:
            assert q["answer"] == 0 and q["explain"] == "Exp"
            assert not rep.get("answers_sealed")
        else:
            assert q["answer"] is None and q["explain"] is None and q["why_wrong"] is None
            assert rep["answers_sealed"] is True


# ── Account data export redaction (FR-097) ──────────────────────────────────


@pytest.mark.asyncio
async def test_account_export_redacts_unreleased_teacher_release_rows():
    class _FakeResult:
        def __init__(self, rows):
            self._rows = rows

        def first(self):
            return self._rows[0] if self._rows else None

        def mappings(self):
            return SimpleNamespace(all=lambda: self._rows)

    class _FakeConn:
        async def execute(self, sql, params=None):
            s = str(sql)
            if "information_schema.columns" in s:
                return _FakeResult([(1,)])
            if "FROM public.class_assignments" in s:
                return _FakeResult([{"id": "asg-1", "result_release_mode": "teacher_release"}])
            if "FROM public.course_result_releases" in s:
                return _FakeResult([])
            return _FakeResult([])

    data = {
        "class_assignment_items.student_id": [
            {"id": "i-gated", "assignment_id": "asg-1", "score": 90, "mastery": {"attempts": []}, "passed_at": "t"},
            {"id": "i-legacy", "assignment_id": "asg-old", "score": 80, "mastery": {"ok": 1}, "passed_at": "t"},
        ],
        "quiz_sessions.user_id": [
            {"id": "s-gated", "class_assignment_item_id": "i-gated", "total_correct": 18, "total_wrong": 2, "accuracy": 0.9},
            {"id": "s-legacy", "class_assignment_item_id": "i-legacy", "total_correct": 8, "total_wrong": 2, "accuracy": 0.8},
        ],
        "quiz_attempts.user_id": [
            {"id": "a1", "session_id": "s-gated", "is_correct": True},
            {"id": "a2", "session_id": "s-legacy", "is_correct": False},
        ],
        "kp_evidence.user_id": [
            {"id": "kp1", "source": "quiz", "created_at": "t", "signal": 1, "context": {"session_id": "s-gated"}},
            {"id": "kp2", "source": "quiz", "created_at": "t", "signal": -1, "context": {"session_id": "s-legacy"}},
        ],
    }
    present = {"class_assignments", "course_result_releases"}
    await _redact_unreleased_course_tests(_FakeConn(), data, present)

    gated_item = data["class_assignment_items.student_id"][0]
    legacy_item = data["class_assignment_items.student_id"][1]
    assert gated_item["score"] is None and gated_item["mastery"] is None and gated_item["withheld_until_released"] is True
    assert legacy_item["score"] == 80 and "withheld_until_released" not in legacy_item

    assert data["quiz_sessions.user_id"][0]["accuracy"] is None
    assert data["quiz_sessions.user_id"][1]["accuracy"] == 0.8
    assert data["quiz_attempts.user_id"][0]["is_correct"] is None
    assert data["quiz_attempts.user_id"][1]["is_correct"] is False
    assert "signal" not in data["kp_evidence.user_id"][0]
    assert data["kp_evidence.user_id"][0]["withheld_until_released"] is True
    assert data["kp_evidence.user_id"][1]["signal"] == -1


def test_audit_fixes_c1_c2_m1_m3_m4_m5_m6():
    # C2: partial item dict missing assignment_id reloads instead of returning NO_GATE.
    asg = _asg()
    full_item = _item("c2-1", passed=True)
    partial_item = {"id": "c2-1", "submitted_at": "2026-12-24T09:00:00+00:00"}
    db = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [full_item],
        "course_result_releases": [],
    })
    g = rel.result_gate("c2-1", item=partial_item, db=db, now=NOW)
    assert g.applies is True and g.sealed_score is True

    # M6: missing-schema error is cached per client instance.
    class MissingColErr(Exception):
        code = "42703"

    calls = {"n": 0}
    class _CountingDB:
        def table(self, _name):
            calls["n"] += 1
            return _FakeQuery([], MissingColErr("column result_release_mode does not exist"))

    cdb = _CountingDB()
    rel.reset_missing_schema_cache()
    assert rel.result_gate("m6-1", item=full_item, db=cdb, now=NOW) == rel.NO_GATE
    assert rel.result_gate("m6-1", item=full_item, db=cdb, now=NOW) == rel.NO_GATE
    assert calls["n"] == 1
    rel.reset_missing_schema_cache()

    # C1 + M3: _decorate with narrow assignment projection still seals score/passed_at/state.
    from routers import class_student
    narrow_asg = {k: v for k, v in asg.items() if k != "result_release_mode"}
    graded_item = {**full_item, "state": "graded"}
    with patch.object(class_student, "bank_has_writing", return_value=False), \
         patch.object(class_student, "course_assignment_action_with_session_truth", return_value="review"), \
         patch.object(class_student, "supabase_admin", db):
        dec = class_student._decorate(graded_item, narrow_asg, NOW)
    assert dec["score"] is None and dec["passed_at"] is None
    assert dec["state"] == "submitted" and dec["course_action"] == "review"

    # M1 (resume refuses when the gate cannot be read): see
    # test_resume_refuses_when_the_give_cannot_be_read.
    from services.quiz_service import sessions

    # M4: unsubmitted teacher_release item preserves open session progress on F5 (is_correct=None).
    open_item = {**_item("m4-1", passed=False, submitted_at=None), "passed_at": None, "score": None, "mastery": {}}
    db_open = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [open_item],
        "quiz_sessions": [{
            "id": "open-sess-1", "user_id": "u1", "bank_id": "bank-1",
            "class_assignment_item_id": "m4-1", "ended_at": None, "ended_by": None,
            "created_at": "2026-12-24T08:05:00+00:00", "kind": "run",
        }],
        "quiz_attempts": [{
            "session_id": "open-sess-1", "qid": "Q1", "is_correct": True,
            "created_at": "2026-12-24T08:06:00+00:00",
        }],
    })
    with patch.object(sessions, "_bank_meta_or_404", return_value={"id": "bank-1", "skill_area": "course"}), \
         patch.object(sessions, "_assignment_item_for", return_value=open_item), \
         patch.object(sessions, "supabase_admin", db_open), \
         patch.object(sessions, "_course_mcq_order", return_value=["Q1"]), \
         patch.object(sessions, "_course_answered_qids", return_value=set()):
        res = sessions.get_course_resume(user_id="u1", bank_id="bank-1", assignment_item_id="m4-1")
    assert res["session_id"] == "open-sess-1"
    assert res["answered"] == [{"qid": "Q1", "is_correct": None}]
    assert res["answers_sealed"] is True

    # M5: student_progress excludes sealed bank from words_mastered and ignores None accuracy.
    from services.quiz_service import analytics
    prog_db = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [full_item],
        "course_result_releases": [],
        "quiz_banks": [{"id": "bank-1", "code": "B1", "title": "T", "skill_area": "course", "words_count": 20}],
        "quiz_sessions": [{
            "id": "s-sealed", "bank_id": "bank-1", "class_assignment_item_id": "c2-1",
            "user_id": "u1", "code": "B1", "accuracy": 0.9, "words_mastered": 18,
            "total_questions": 20, "total_correct": 18, "duration_sec": 300,
            "ended_at": "2026-12-24T09:00:00+00:00", "ended_by": "completed",
        }],
    })
    prog_db.rpc = lambda _name, _params: SimpleNamespace(
        execute=lambda: SimpleNamespace(data=[{"bank_id": "bank-1", "mastered": 18, "in_progress": 2}]),
    )
    # Attach fluent helpers needed by student_progress on _FakeQuery.
    def _noop_chain(self, *_a, **_kw):
        return self
    def _not_obj(self):
        return SimpleNamespace(is_=lambda *_a, **_kw: self)
    seen_mastered_banks = []
    with patch.object(_FakeQuery, "order", _noop_chain, create=True), \
         patch.object(_FakeQuery, "not_", property(_not_obj), create=True), \
         patch.object(analytics, "supabase_admin", prog_db), \
         patch.object(analytics, "_bank_ids_for_skill", return_value=None), \
         patch.object(analytics, "mastered_item_keys", side_effect=lambda _db, _u, bids: seen_mastered_banks.append(list(bids)) or set()):
        prog = analytics.student_progress("u1")
    assert prog["totals"]["avg_accuracy"] is None
    assert prog["recent_sessions"][0]["accuracy"] is None
    assert seen_mastered_banks == [[]]
    assert seen_mastered_banks == [[]]


# ── Every return of course_verdict is gated (FR-082) ────────────────────────


def _verdict_for(*, correct_all, prior=None, timed=False, passed_at=None, releases=(), mode="teacher_release", release_error=None):
    import tests.test_course_mastery_gate as gate
    from services import quiz_service as qs

    sessions = gate._sessions(1)
    item = {"id": "it-1", "assignment_id": "asg-1", "submitted_at": "2026-12-24T09:00:00+00:00",
            "passed_at": passed_at, "score": None, "updated_at": "t0",
            "mastery": {"attempts": [prior]} if prior else None}
    config = {"completion_mode": "single_attempt", "pass_pct": 80}
    if timed:
        config["time_limit_minutes"] = 60
        item.update(opened_at="2026-01-01T00:00:00+00:00", timed_limit_minutes=60,
                    timed_expires_at="2026-01-01T01:00:00+00:00")
    log = []
    db = gate._db(
        log,
        class_assignments=[{"id": "asg-1", "skill": "course", "content_config": config,
                            "result_release_mode": mode, "due_at": PAST_DUE}],
        quiz_sessions=sessions,
        quiz_questions=gate._questions(10),
        quiz_attempts=gate._attempts(sessions, gate._given(10, wrong=0 if correct_all else 8)),
        class_assignment_items=[item],
        course_result_releases=list(releases),
    )
    if release_error is not None:
        orig_table = db.table
        db.table = lambda n: _FakeQuery([], release_error) if n == "course_result_releases" else orig_table(n)
    with patch.object(qs, "supabase_admin", db), \
         patch.object(qs, "_assignment_item_for", lambda *_a, **_k: gate._ITEM), \
         patch.object(qs, "mark_item_submitted", return_value=True):
        out = qs.course_verdict(user_id="u-1", bank_id="bank-1", session_ids=[s["id"] for s in sessions])
    return out, log


def _prior(action, pct):
    return {"phase": "run", "pct": pct, "correct": pct // 10, "total": 10, "answered_count": 10,
            "blank_count": 0, "completed": True, "next_action": action,
            "sessions": ["another-session"], "at": "2026-12-24T09:00:00+00:00"}


@pytest.mark.parametrize("shape", ["first", "already_completed", "timed_pass", "timed_out"])
def test_every_verdict_return_hides_the_result_until_release(shape):
    outs = []
    for good in (True, False):
        kwargs = {"correct_all": good}
        if shape != "first":
            action = {"already_completed": "completed", "timed_pass": "passed", "timed_out": "timed_out"}[shape]
            kwargs["prior"] = _prior(action, 100 if good else 20)
        if shape == "timed_pass":
            kwargs.update(timed=True, passed_at="2026-12-24T09:00:00+00:00")
        outs.append(_verdict_for(**kwargs)[0])
    assert outs[0] == outs[1] == {
        "state": "awaiting_release", "submitted_at": "2026-12-24T09:00:00+00:00",
        "answered_count": 10, "blank_count": 0,
    }


def test_the_recorded_attempt_gives_the_released_result_its_counts():
    _out, log = _verdict_for(correct_all=False)
    saved = next(entry[2] for entry in log if entry[1] == "update" and "mastery" in entry[2])
    item = {"id": "it-1", "submitted_at": "2026-12-24T09:00:00+00:00", "mastery": saved["mastery"]}
    release = {"level": "score", "level_rank": 1, "created_at": "2026-12-24T10:00:00+00:00"}
    block = rel.course_test_block(item, _asg(), [release], now=NOW)
    assert block["result"] == {"correct": 2, "total": 10, "pct": 20}
    assert (block["answered_count"], block["blank_count"]) == (10, 0)


def test_immediate_mode_still_answers_with_the_score():
    out, _log = _verdict_for(correct_all=True, mode="immediate")
    assert out["pct"] == 100.0


def test_mastery_homework_never_reads_or_seals_for_release():
    db = _FakeDB({}, errors={
        "class_assignments": RuntimeError("db down"), "course_result_releases": RuntimeError("db down"),
    })
    for cfg in ({}, {"completion_mode": "mastery"}):
        assert rel.result_gate("m1", item={"id": "m1", "assignment_id": "a", "content_config": cfg},
                               db=db, now=NOW) == rel.NO_GATE


def test_report_does_not_skip_the_gate_when_only_its_first_item_read_fails():
    from services.quiz_service import analytics
    it = _item("r1")
    reads = iter([None, it, it])
    with patch.object(analytics, "_course_review_gate", return_value=None), \
         patch.object(analytics, "_assignment_item_for_review", side_effect=lambda *_a, **_k: next(reads)), \
         patch.object(analytics, "_bank_meta_for_review_or_404", return_value={"id": "bank-1", "title": "T"}), \
         patch.object(analytics, "_report_pages", return_value=[]) as pages, \
         patch.object(analytics, "supabase_admin", _FakeDB({})):
        rep = analytics.course_answer_report(user_id="u1", bank_id="bank-1", assignment_item_id="r1")
    assert rep["questions"] == [] and rep["history"] == []
    pages.assert_not_called()


def test_a_missing_release_table_keeps_a_teacher_release_test_sealed():
    """522's table can be absent for a moment (schema cache); never open results."""
    class MissingTable(Exception):
        code = "PGRST205"

    it = _item("t1")
    db = _FakeDB({"class_assignment_items": [it], "class_assignments": [_asg()]}, errors={
        "course_result_releases": MissingTable("Could not find the table 'public.course_result_releases'")})
    rel.reset_missing_schema_cache()
    assert rel.result_gate("t1", item=it, db=db, now=NOW).sealed_score is True
    assert rel.batch_result_gates(["t1"], db=db, now=NOW)["t1"].sealed_score is True


def test_commit_b_n_m2_n_m3_n_m4_n_m5():
    """Ported non-overlapping re-audit fixes N-M2, N-M3, N-M4, N-M5 on top of Commit A."""
    import asyncio
    from services.quiz_service import analytics, sessions

    asg = _asg("teacher_release")
    item_lvl1 = _item("i-nm2", passed=True)
    rel_lvl1 = {
        "id": "r-1", "assignment_id": "asg-1", "item_id": "i-nm2",
        "student_id": "stu-i-nm2", "level": "score", "level_rank": 1,
        "source": "teacher", "created_at": "2026-12-24T09:30:00+00:00",
    }
    db_lvl1 = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [item_lvl1],
        "course_result_releases": [rel_lvl1],
    })
    raw_rows = [{"item_key": "k1", "correct_count": 4, "wrong_count": 0, "status": "mastered", "is_difficult": False}]

    # N-M2: level=1 (score released) still strips word stats in resume and start_session.
    with patch.object(sessions, "supabase_admin", db_lvl1):
        out_resume = sessions._redact_resume_if_gated("u1", "bank-1", raw_rows)
    assert out_resume[0]["correct_count"] is None and out_resume[0]["status"] is None

    db_start = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [item_lvl1],
        "course_result_releases": [rel_lvl1],
        "quiz_sessions": [{"id": "new-s"}],
    })
    with patch.object(sessions, "_bank_meta_or_404", return_value={"id": "bank-1", "code": "B1", "skill_area": "course"}), \
         patch.object(sessions, "_assignment_item_for", return_value=item_lvl1), \
         patch.object(sessions, "get_resume", return_value=raw_rows), \
         patch.object(sessions, "supabase_admin", db_start), \
         patch.object(_FakeQuery, "insert", lambda self, row: SimpleNamespace(execute=lambda: SimpleNamespace(data=[{"id": "new-s"}])), create=True), \
         patch.object(sessions, "assignment_timer_state", return_value={"is_timed": False}):
        out_start = sessions.start_session(user_id="u1", bank_id="bank-1", assignment_item_id="i-nm2")
    assert out_start["resume"][0]["correct_count"] is None and out_start["resume"][0]["status"] is None

    # N-M3: account export redacts quiz_word_stats when a later session overwrote last_session_id on same bank.
    export_data = {
        "class_assignment_items.student_id": [item_lvl1],
        "quiz_sessions.user_id": [
            {"id": "s-sealed", "bank_id": "bank-1", "class_assignment_item_id": "i-nm2", "total_correct": 9, "accuracy": 0.9},
            {"id": "s-later", "bank_id": "bank-1", "class_assignment_item_id": None, "total_correct": 1, "accuracy": 0.2},
        ],
        "quiz_word_stats.user_id": [
            {"bank_id": "bank-1", "last_session_id": "s-later", "correct_count": 9, "wrong_count": 1, "status": "mastered", "is_difficult": False},
            {"bank_id": "bank-other", "last_session_id": "s-other", "correct_count": 5, "wrong_count": 0, "status": "mastered", "is_difficult": False},
        ],
    }

    class _FakeResult:
        def __init__(self, rows):
            self._rows = rows

        def first(self):
            return self._rows[0] if self._rows else None

        def mappings(self):
            return SimpleNamespace(all=lambda: self._rows)

    class _FakeConn:
        async def execute(self, stmt, _params=None):
            sql = str(stmt)
            if "information_schema.columns" in sql:
                return _FakeResult([(1,)])
            if "class_assignments" in sql:
                return _FakeResult([asg])
            if "course_result_releases" in sql:
                return _FakeResult([{"item_id": "i-nm2", "max_rank": 1}])
            return _FakeResult([])

    asyncio.run(_redact_unreleased_course_tests(_FakeConn(), export_data, {"class_assignments", "course_result_releases"}))
    assert export_data["quiz_word_stats.user_id"][0]["correct_count"] is None
    assert export_data["quiz_word_stats.user_id"][0]["withheld_until_released"] is True
    assert export_data["quiz_word_stats.user_id"][1]["correct_count"] == 5

    # N-M4: student_progress redacts per-bank mastered/in_progress counts for sealed banks.
    prog_db = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [_item("p-sealed", passed=True)],
        "course_result_releases": [],
        "quiz_banks": [{"id": "bank-1", "code": "B1", "title": "T", "skill_area": "course", "words_count": 20}],
        "quiz_sessions": [{
            "id": "s-p", "bank_id": "bank-1", "class_assignment_item_id": "p-sealed",
            "user_id": "u1", "code": "B1", "accuracy": 0.9, "words_mastered": 18,
            "total_questions": 20, "total_correct": 18, "duration_sec": 300,
            "ended_at": "2026-12-24T09:00:00+00:00", "ended_by": "completed",
        }],
    })
    prog_db.rpc = lambda _name, _params: SimpleNamespace(
        execute=lambda: SimpleNamespace(data=[{"bank_id": "bank-1", "mastered": 18, "in_progress": 2}]),
    )
    def _noop_chain(self, *_a, **_kw):
        return self
    def _not_obj(self):
        return SimpleNamespace(is_=lambda *_a, **_kw: self)
    seen_banks = []
    with patch.object(_FakeQuery, "not_", property(_not_obj), create=True), \
         patch.object(analytics, "supabase_admin", prog_db), \
         patch.object(analytics, "_bank_ids_for_skill", return_value=None), \
         patch.object(analytics, "mastered_item_keys", side_effect=lambda _db, _u, bids: seen_banks.append(list(bids)) or set()):
        prog = analytics.student_progress("u1")
    assert seen_banks == [[]]
    assert prog["banks"][0]["mastered"] is None and prog["banks"][0]["in_progress"] is None

    # N-M5: is_missing_schema_error rejects uncoded errors and accepts 42703.
    assert rel.is_missing_schema_error(Exception("column result_release_mode does not exist")) is False

    class _Err42703(Exception):
        code = "42703"

    assert rel.is_missing_schema_error(_Err42703("column result_release_mode does not exist")) is True


@pytest.mark.parametrize("scenario,expected_score_sealed,expected_corr_sealed,expected_ans_sealed", [
    ("awaiting", True, True, True),
    ("level_1", False, True, True),
    ("level_2", False, False, True),
    ("level_3", False, False, False),
    ("read_error", True, True, True),
])
def test_learner_read_paths_release_matrix(
    scenario, expected_score_sealed, expected_corr_sealed, expected_ans_sealed,
):
    """Matrix: all learner read paths × (awaiting, level 1, level 2, level 3, read error)."""
    import asyncio
    from routers import class_student
    from services.quiz_service import analytics, sessions

    asg = _asg("teacher_release", due_at=PAST_DUE)
    item = {**_item("mtx-1", passed=True), "state": "graded"}
    rank_map = {"level_1": (1, "score"), "level_2": (2, "score_correctness"), "level_3": (3, "full")}
    releases = (
        [{"id": "rel-1", "assignment_id": "asg-1", "item_id": "mtx-1", "student_id": "stu-mtx-1",
          "level": rank_map[scenario][1], "level_rank": rank_map[scenario][0], "source": "teacher",
          "created_at": "2026-12-24T09:30:00+00:00"}]
        if scenario in rank_map else []
    )
    errors = {"course_result_releases": RuntimeError("db boom")} if scenario == "read_error" else {}
    db = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [item],
        "course_result_releases": releases,
        "quiz_banks": [{"id": "bank-1", "code": "B1", "title": "T", "skill_area": "course", "words_count": 20}],
        "quiz_sessions": [{
            "id": "s-mtx", "bank_id": "bank-1", "class_assignment_item_id": "mtx-1",
            "user_id": "u1", "code": "B1", "accuracy": 0.9, "words_mastered": 18,
            "total_questions": 20, "total_correct": 18, "duration_sec": 300,
            "ended_at": "2026-12-24T09:00:00+00:00", "ended_by": "completed", "kind": "run",
        }],
    }, errors=errors)

    # 1. Canonical gate
    g = rel.result_gate("mtx-1", item=item, assignment=asg, db=db, now=NOW)
    assert g.sealed_score is expected_score_sealed
    assert g.sealed_correctness is expected_corr_sealed
    assert g.sealed_answers is expected_ans_sealed

    # 2. class_student._decorate
    with patch.object(class_student, "bank_has_writing", return_value=False), \
         patch.object(class_student, "course_assignment_action_with_session_truth", return_value="review"), \
         patch.object(class_student, "supabase_admin", db):
        dec = class_student._decorate(item, asg, NOW, releases=(None if scenario == "read_error" else releases))
    if expected_score_sealed:
        assert dec["score"] is None and dec["passed_at"] is None and dec["state"] == "submitted"
    else:
        assert dec["score"] == 90 and dec["passed_at"] is not None

    # 3. sessions._redact_resume_if_gated
    ws = [{"item_key": "k1", "correct_count": 4, "wrong_count": 0, "status": "mastered", "is_difficult": False}]
    with patch.object(sessions, "supabase_admin", db):
        red = sessions._redact_resume_if_gated("u1", "bank-1", ws)
    if expected_corr_sealed:
        assert red[0]["correct_count"] is None and red[0]["status"] is None
    else:
        assert red[0]["correct_count"] == 4 and red[0]["status"] == "mastered"

    # 4. analytics.student_progress
    db.rpc = lambda _name, _params: SimpleNamespace(
        execute=lambda: SimpleNamespace(data=[{"bank_id": "bank-1", "mastered": 18, "in_progress": 2}]),
    )
    def _not_obj(self):
        return SimpleNamespace(is_=lambda *_a, **_kw: self)
    with patch.object(_FakeQuery, "not_", property(_not_obj), create=True), \
         patch.object(analytics, "supabase_admin", db), \
         patch.object(analytics, "_bank_ids_for_skill", return_value=None), \
         patch.object(analytics, "mastered_item_keys", return_value=set()):
        prog = analytics.student_progress("u1")
    if expected_score_sealed:
        assert prog["recent_sessions"][0]["accuracy"] is None and prog["banks"][0]["mastered"] is None
    else:
        assert prog["recent_sessions"][0]["accuracy"] == 0.9 and prog["banks"][0]["mastered"] == 18

    # 5. sessions.get_course_resume
    with patch.object(sessions, "_bank_meta_or_404", return_value={"id": "bank-1", "skill_area": "course"}), \
         patch.object(sessions, "_assignment_item_for", return_value=item), \
         patch.object(sessions, "supabase_admin", db), \
         patch.object(sessions, "_course_mcq_order", return_value=["Q1"]), \
         patch.object(sessions, "_course_answered_qids", return_value=set()):
        res = sessions.get_course_resume(user_id="u1", bank_id="bank-1", assignment_item_id="mtx-1")
    assert res["answers_sealed"] is expected_corr_sealed
    # get_course_resume hides last_stage whenever answers_sealed (level < 2).
    if expected_corr_sealed:
        assert res["last_stage"] is None
    else:
        assert res["last_stage"] == {"right": 18, "graded": 20}

    # 6. account_export._redact_unreleased_course_tests
    export_data = {
        "class_assignment_items.student_id": [dict(item)],
        "quiz_sessions.user_id": [{"id": "s-mtx", "bank_id": "bank-1", "class_assignment_item_id": "mtx-1", "total_correct": 18, "accuracy": 0.9}],
        "quiz_word_stats.user_id": [{"bank_id": "bank-1", "last_session_id": "s-later", "correct_count": 18, "status": "mastered"}],
    }

    class _FakeResult:
        def __init__(self, rows):
            self._rows = rows
        def first(self):
            return self._rows[0] if self._rows else None
        def mappings(self):
            return SimpleNamespace(all=lambda: self._rows)

    class _FakeConn:
        async def execute(self, stmt, _params=None):
            s = str(stmt)
            if "information_schema.columns" in s:
                return _FakeResult([(1,)])
            if "class_assignments" in s:
                return _FakeResult([asg])
            if "course_result_releases" in s:
                if scenario == "read_error":
                    raise RuntimeError("db boom")
                return _FakeResult([{"item_id": "mtx-1", "max_rank": rank_map[scenario][0]}] if scenario in rank_map else [])
            return _FakeResult([])

    if scenario == "read_error":
        with pytest.raises(RuntimeError, match="db boom"):
            asyncio.run(_redact_unreleased_course_tests(_FakeConn(), export_data, {"class_assignments", "course_result_releases"}))
    else:
        asyncio.run(_redact_unreleased_course_tests(_FakeConn(), export_data, {"class_assignments", "course_result_releases"}))
        assert (export_data["class_assignment_items.student_id"][0]["score"] is None) is expected_score_sealed
        assert (export_data["quiz_word_stats.user_id"][0]["correct_count"] is None) is expected_corr_sealed

    # 7. analytics.course_answer_report
    def _fake_report_pages(table, *_a, **_kw):
        if table == "quiz_sessions":
            return [{"id": "s-mtx", "user_id": "u1", "kind": "run", "class_assignment_item_id": "mtx-1",
                     "duration_sec": 100, "ended_at": "2026-12-24T09:00:00+00:00"}]
        if table == "quiz_attempts":
            return [{"session_id": "s-mtx", "qid": "Q1", "answer_given": "1", "is_correct": False,
                     "response_time_ms": 1000, "created_at": "2026-12-24T08:05:00+00:00"}]
        if table == "quiz_questions":
            return [{"qid": "Q1", "item_key": "k1", "type": "mcq", "counts_toward_mastery": True,
                     "prompt": "P?", "options": ["A", "B"], "answer": 0, "explain": "Exp",
                     "why_wrong": {"1": "No"}}]
        return []

    with patch.object(analytics, "_course_review_gate", return_value=None), \
         patch.object(analytics, "_assignment_item_for_review", return_value=item), \
         patch.object(analytics, "_bank_meta_for_review_or_404", return_value={"id": "bank-1", "title": "T"}), \
         patch.object(analytics, "_report_pages", side_effect=_fake_report_pages), \
         patch.object(analytics, "supabase_admin", db):
        rep = analytics.course_answer_report(user_id="u1", bank_id="bank-1", assignment_item_id="mtx-1")
    if expected_corr_sealed:
        assert rep["sealed"] is True and rep["questions"] == []
    else:
        assert len(rep["questions"]) == 1
        q = rep["questions"][0]
        assert q["is_correct"] is False
        if expected_ans_sealed:
            assert q["answer"] is None and q["explain"] is None and q["why_wrong"] is None
            assert rep["answers_sealed"] is True
        else:
            assert q["answer"] == 0 and q["explain"] == "Exp" and q["why_wrong"] == "No"
            assert not rep.get("answers_sealed")

    # 8. sentence_lab.course_verdict
    verdict_releases = (
        [{"item_id": "it-1", "level": rank_map[scenario][1], "level_rank": rank_map[scenario][0],
          "created_at": "2026-12-24T09:30:00+00:00"}]
        if scenario in rank_map else ()
    )
    verdict, _log = _verdict_for(
        correct_all=True,
        releases=verdict_releases,
        release_error=(RuntimeError("db boom") if scenario == "read_error" else None),
    )
    if expected_score_sealed:
        assert verdict == {
            "state": "awaiting_release",
            "submitted_at": "2026-12-24T09:00:00+00:00",
            "answered_count": 10,
            "blank_count": 0,
        }
    else:
        assert verdict["pct"] == 100.0
        _assert_no_non_null_leaks(verdict, allow=frozenset({"correct", "pct"}))


def test_student_progress_for_staff_bypass_and_learner_withheld_flag():
    """admin_student_detail / for_staff=True sees unredacted numbers; learners get withheld_until_released."""
    from services.quiz_service import analytics

    asg = _asg("teacher_release", due_at=PAST_DUE)
    item = _item("staff-1", passed=True)
    db = _FakeDB({
        "class_assignments": [asg],
        "class_assignment_items": [item],
        "course_result_releases": [],
        "quiz_banks": [{"id": "bank-1", "code": "B1", "title": "Course Test", "skill_area": "course", "words_count": 20}],
        "quiz_sessions": [{
            "id": "s-staff", "bank_id": "bank-1", "class_assignment_item_id": "staff-1",
            "user_id": "u1", "code": "B1", "accuracy": 0.9, "words_mastered": 18,
            "total_questions": 20, "total_correct": 18, "duration_sec": 300,
            "ended_at": "2026-12-24T09:00:00+00:00", "ended_by": "completed",
        }],
        "users": [{"id": "u1", "email": "u1@example.com", "display_name": "Hoc Vien"}],
    })
    db.rpc = lambda _name, _params: SimpleNamespace(
        execute=lambda: SimpleNamespace(data=[{"bank_id": "bank-1", "mastered": 18, "in_progress": 2}]),
    )

    def _not_obj(self):
        return SimpleNamespace(is_=lambda *_a, **_kw: self)

    with patch.object(_FakeQuery, "not_", property(_not_obj), create=True), \
         patch.object(analytics, "supabase_admin", db), \
         patch.object(analytics, "_bank_ids_for_skill", return_value=None), \
         patch.object(analytics, "mastered_item_keys", return_value={"k1", "k2"}):
        learner_prog = analytics.student_progress("u1")
        staff_prog = analytics.student_progress("u1", for_staff=True)
        admin_detail = analytics.admin_student_detail("u1", "course")

    # Learner default stays fail-closed and flags withheld rows for UI copy.
    assert learner_prog["totals"]["avg_accuracy"] is None
    assert learner_prog["banks"][0]["mastered"] is None
    assert learner_prog["banks"][0]["in_progress"] is None
    assert learner_prog["banks"][0]["withheld_until_released"] is True
    assert learner_prog["recent_sessions"][0]["accuracy"] is None
    assert learner_prog["recent_sessions"][0]["total_correct"] is None
    assert learner_prog["recent_sessions"][0]["words_mastered"] is None
    assert learner_prog["recent_sessions"][0]["withheld_until_released"] is True

    # Staff view sees unredacted figures and no withheld flag.
    assert staff_prog["totals"]["avg_accuracy"] == 0.9
    assert staff_prog["banks"][0]["mastered"] == 18
    assert staff_prog["banks"][0]["in_progress"] == 2
    assert "withheld_until_released" not in staff_prog["banks"][0]
    assert staff_prog["recent_sessions"][0]["accuracy"] == 0.9
    assert staff_prog["recent_sessions"][0]["total_correct"] == 18
    assert staff_prog["recent_sessions"][0]["words_mastered"] == 18
    assert "withheld_until_released" not in staff_prog["recent_sessions"][0]

    assert admin_detail["banks"][0]["mastered"] == 18
    assert admin_detail["banks"][0]["in_progress"] == 2
    assert "withheld_until_released" not in admin_detail["banks"][0]
    assert admin_detail["recent_sessions"][0]["accuracy"] == 0.9
    assert admin_detail["recent_sessions"][0]["total_correct"] == 18
    assert admin_detail["recent_sessions"][0]["words_mastered"] == 18


# ── Bank-keyed reads find the test from the give, not from item lookups or sessions ──

_WORD_STATS = [{
    "user_id": "u1", "bank_id": "bank-1", "item_key": "k1", "correct_count": 3,
    "wrong_count": 1, "status": "mastered", "is_difficult": False,
}]


def _bank_db(items, *, releases=(), errors=None, asg=None, **tables):
    db = _FakeDB({
        "class_assignments": [asg or _asg("teacher_release", due_at=PAST_DUE)],
        "class_assignment_items": items,
        "course_result_releases": list(releases),
        "quiz_word_stats": _WORD_STATS,
        "quiz_banks": [{"id": "bank-1", "code": "B1", "title": "T", "skill_area": "course",
                        "words_count": 20}],
        **tables,
    }, errors=errors)
    db.rpc = lambda _name, _params: SimpleNamespace(execute=lambda: SimpleNamespace(
        data=[{"bank_id": "bank-1", "mastered": 18, "in_progress": 2}]))
    return db


def _progress(db, **kwargs):
    from services.quiz_service import analytics
    seen = []
    with patch.object(_FakeQuery, "not_", property(
            lambda self: SimpleNamespace(is_=lambda *_a, **_kw: self)), create=True), \
         patch.object(analytics, "supabase_admin", db), \
         patch.object(analytics, "mastered_item_keys",
                      side_effect=lambda _db, _u, bids: seen.append(list(bids)) or set()):
        return analytics.student_progress("u1", **kwargs), seen


@pytest.mark.parametrize("table", ["class_assignments", "students", "class_assignment_items"])
def test_resume_refuses_when_the_give_cannot_be_read(table):
    """Word stats load, the give does not: neither the counts nor blanked rows go out."""
    from fastapi import HTTPException
    from services.quiz_service import sessions

    db = _bank_db([_item("r-1")], errors={table: RuntimeError("boom")})
    with patch.object(sessions, "supabase_admin", db), pytest.raises(HTTPException) as err:
        sessions.get_resume(user_id="u1", bank_id="bank-1")
    assert err.value.status_code == 500


@pytest.mark.parametrize("asg_patch", [
    {}, {"status": "archived"}, {"cohort_id": "a-class-the-learner-left"},
])
def test_resume_stays_sealed_whatever_happened_to_the_give(asg_patch):
    from services.quiz_service import sessions

    asg = {**_asg("teacher_release", due_at=PAST_DUE), **asg_patch}
    with patch.object(sessions, "supabase_admin", _bank_db([_item("r-1")], asg=asg)):
        row = sessions.get_resume(user_id="u1", bank_id="bank-1")[0]
    assert row["item_key"] == "k1"
    assert row["correct_count"] is None and row["wrong_count"] is None and row["status"] is None


@pytest.mark.parametrize("case", ["immediate", "released", "someone_else", "not_given"])
def test_resume_is_untouched_when_nothing_is_withheld(case):
    from services.quiz_service import sessions

    item = _item("r-1")
    db = _bank_db(
        [] if case == "not_given" else [item],
        asg=_asg("immediate" if case == "immediate" else "teacher_release", due_at=PAST_DUE),
        releases=[{"item_id": "r-1", "level": "full", "level_rank": 3,
                   "created_at": "2026-12-24T09:30:00+00:00"}] if case == "released" else [],
        **({"students": [{"id": "stu-other", "user_id": "u1"}]} if case == "someone_else" else {}),
    )
    with patch.object(sessions, "supabase_admin", db):
        assert sessions.get_resume(user_id="u1", bank_id="bank-1")[0]["correct_count"] == 3


def test_resume_works_before_migration_473():
    from services.quiz_service import sessions

    class _MissingColumn(Exception):
        code = "42703"

    db = _bank_db([_item("r-1")], errors={
        "class_assignments": _MissingColumn("column class_assignments.result_release_mode does not exist")})
    with patch.object(sessions, "supabase_admin", db):
        assert sessions.get_resume(user_id="u1", bank_id="bank-1")[0]["correct_count"] == 3


def _long_history(sealed_item):
    """1,000 newer sessions fill the first page; the sealed test is the row after them."""
    base = {"user_id": "u1", "code": "B0", "words_mastered": 1, "total_questions": 10,
            "total_correct": 5, "duration_sec": 60, "ended_by": "completed",
            "ended_at": "2026-12-24T09:30:00+00:00"}
    rows = [{**base, "id": f"s-{n}", "bank_id": "bank-0", "class_assignment_item_id": None,
             "accuracy": 0.5} for n in range(_ROW_CAP)]
    return rows + [{**base, "id": "s-sealed", "bank_id": "bank-1", "accuracy": 0.9,
                    "class_assignment_item_id": sealed_item["id"]}]


def test_progress_withholds_a_sealed_bank_whose_session_is_past_the_first_page():
    item = _item("far-1")
    db = _bank_db([item], quiz_sessions=_long_history(item))
    learner, counted = _progress(db)
    assert all(s["bank_id"] == "bank-0" for s in learner["recent_sessions"])
    bank = learner["banks"][0]
    assert bank["mastered"] is None and bank["in_progress"] is None
    assert bank["withheld_until_released"] is True
    assert counted == [[]]
    assert learner["totals"]["avg_accuracy"] == 0.5

    staff, _ = _progress(db, for_staff=True)
    assert staff["banks"][0]["mastered"] == 18


def test_progress_withholds_a_session_tied_to_no_give_on_a_sealed_bank():
    session = {**_long_history(_item("x"))[-1], "class_assignment_item_id": None}
    learner, _ = _progress(_bank_db([_item("u-1")], quiz_sessions=[session]))
    assert learner["recent_sessions"][0]["accuracy"] is None
    assert learner["totals"]["avg_accuracy"] is None


def test_progress_refuses_when_the_give_cannot_be_read():
    from fastapi import HTTPException
    with pytest.raises(HTTPException) as err:
        _progress(_bank_db([_item("p-1")], errors={"class_assignments": RuntimeError("boom")}))
    assert err.value.status_code == 500


def test_a_course_session_never_starts_without_its_give():
    """The second read of the give fails: no untied session, so no per-answer feedback."""
    from fastapi import HTTPException
    from services.quiz_service import sessions

    with patch.object(sessions, "_bank_meta_or_404",
                      return_value={"id": "bank-1", "code": "B1", "skill_area": "course"}), \
         patch.object(sessions, "_assignment_item_for", return_value=None), \
         patch.object(sessions, "supabase_admin", _bank_db([_item("n-1")], releases=[{
             "item_id": "n-1", "level": "full", "level_rank": 3,
             "created_at": "2026-12-24T09:30:00+00:00"}])), \
         pytest.raises(HTTPException) as err:
        sessions.start_session(user_id="u1", bank_id="bank-1")
    assert err.value.status_code == 503


def test_mistakes_drop_word_stats_of_a_bank_with_a_sealed_test():
    """An older open copy stays listed, without the counts the sealed copy also fed."""
    from services.quiz_service import analytics

    open_copy = {**_asg("immediate", due_at=PAST_DUE), "id": "asg-old"}
    db = _bank_db(
        [_item("new-1"), {**_item("old-1"), "assignment_id": "asg-old", "student_id": "stu-new-1"}],
        quiz_attempts=[{"user_id": "u1", "is_correct": False, "bank_id": "bank-1",
                        "session_id": "s-old", "item_key": "k1", "qid": "Q1", "answer_given": "1",
                        "created_at": "2026-12-20T09:00:00+00:00"}],
        quiz_sessions=[{"id": "s-old", "class_assignment_item_id": "old-1"}],
        quiz_questions=[{"bank_id": "bank-1", "qid": "Q1", "item_key": "k1", "type": "mcq",
                         "prompt": "P?", "options": ["A", "B"], "answer": 0}],
    )
    db._tables["class_assignments"].append(open_copy)

    def listed():
        with patch.object(analytics, "supabase_admin", db), \
             patch.object(analytics, "single_attempt_answers_sealed", return_value=False):
            return analytics.student_mistakes("u1")["items"][0]

    assert listed()["status"] is None and listed()["wrong_count"] == 0
    db._tables["class_assignments"][0]["result_release_mode"] = "immediate"
    assert listed()["status"] == "mastered" and listed()["wrong_count"] == 1


@pytest.mark.parametrize("level,rank,due_at,listed", [
    ("score", 1, PAST_DUE, False),
    ("score_correctness", 2, PAST_DUE, False),
    ("full", 3, FUTURE_DUE, False),
    ("full", 3, PAST_DUE, True),
])
def test_mistakes_wait_for_the_level_that_opens_the_answers(level, rank, due_at, listed):
    """Each row shows the right answer, which right/wrong alone never opens (FR-061, FR-064)."""
    from services.quiz_service import analytics

    db = _bank_db(
        [_item("m-1")], asg=_asg("teacher_release", due_at=due_at),
        releases=[{"item_id": "m-1", "level": level, "level_rank": rank,
                   "created_at": "2026-12-24T09:30:00+00:00"}],
        quiz_attempts=[{"user_id": "u1", "is_correct": False, "bank_id": "bank-1",
                        "session_id": "s-1", "item_key": "k1", "qid": "Q1", "answer_given": "1",
                        "created_at": "2026-12-20T09:00:00+00:00"}],
        quiz_sessions=[{"id": "s-1", "class_assignment_item_id": "m-1"}],
        quiz_questions=[{"bank_id": "bank-1", "qid": "Q1", "item_key": "k1", "type": "mcq",
                         "prompt": "P?", "options": ["A", "B"], "answer": 0}],
    )
    with patch.object(analytics, "supabase_admin", db), \
         patch.object(analytics, "single_attempt_answers_sealed", return_value=False):
        assert bool(analytics.student_mistakes("u1")["items"]) is listed
