"""TRẢ BÀI — mở lại một mục tự luận đã nộp ở lượt N+1 (Mục 1226 · D-1595).

Bảng giả từ chối `on_conflict` không khớp chỉ mục duy nhất thật trên Postgres
(migration 230: `course_writing_drafts` có khoá duy nhất
`(class_assignment_item_id, attempt_no)`). Bài cũ KHÔNG bị gỡ khỏi mục; lượt
cũ vẫn gắn ở `attempt_no = N`, và các mặt đọc bỏ qua dòng có
`attempt_no <= returned_attempt_no`.
"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from services import class_assignment_service as cas
from services.class_assignment_service import (
    ReturnNotPossible,
    return_item_to_student,
)
from services.quiz_service import analytics as q_analytics
from services.quiz_service import read_play as q_read_play
from services.quiz_service import sentence_lab as q_lab
from services.quiz_service import sessions as q_sessions
from services.quiz_service._common import (
    COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
    course_returned_attempt_no,
    course_writing_row_after_return,
)

# Real unique constraints from backend/migrations/.
_UNIQUE_INDEXES: dict[str, set[str]] = {
    "course_writing_drafts": {"class_assignment_item_id,attempt_no"},
    "class_assignment_items": {"id"},
    "course_writing_submissions": {"id"},
}


class _Resp:
    def __init__(self, data):
        self.data = data


class _Table:
    """Bảng giả kiểm `eq`/`is_`/`in_`, kiểm `on_conflict` khớp unique index thật."""

    def __init__(self, name, rows, log, *, fail_upsert=None, fail_update=None):
        self._name = name
        self._rows = rows
        self._log = log
        self._fail_upsert = fail_upsert
        self._fail_update = fail_update
        self._filters = []
        self._patch = None
        self._upsert = None

    def select(self, *_a, **_k):
        return self

    def limit(self, *_a):
        return self

    def order(self, *_a, **_k):
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def update(self, patch):
        self._patch = patch
        return self

    def upsert(self, row, on_conflict=None):
        self._upsert = (row, on_conflict)
        return self

    def eq(self, field, value):
        self._filters.append(("eq", field, value))
        return self

    def is_(self, field, value):
        self._filters.append(("is", field, value))
        return self

    def in_(self, field, values):
        self._filters.append(("in", field, set(values)))
        return self

    def _matching(self):
        out = self._rows
        for op, f, v in self._filters:
            if op == "eq":
                out = [r for r in out if r.get(f) == v]
            elif op == "is":
                out = [r for r in out if (r.get(f) is None if v == "null" else r.get(f) is not None)]
            elif op == "in":
                out = [r for r in out if r.get(f) in v]
        return out

    def execute(self):
        if self._upsert is not None:
            row, conflict = self._upsert
            allowed = _UNIQUE_INDEXES.get(self._name, set())
            if not conflict or conflict not in allowed:
                raise RuntimeError(
                    f"there is no unique or exclusion constraint matching "
                    f"ON CONFLICT ({conflict!r}) on {self._name}"
                )
            if self._fail_upsert and self._fail_upsert(self._name, row):
                raise RuntimeError("draft_upsert_failed")
            cols = [c.strip() for c in conflict.split(",")]
            for r in self._rows:
                if all(r.get(c) == row.get(c) for c in cols):
                    r.update(row)
                    break
            else:
                self._rows.append(dict(row))
            self._log.append((self._name, "upsert", dict(row), conflict))
            return _Resp([dict(row)])
        hit = self._matching()
        if self._patch is None:
            return _Resp([dict(r) for r in hit])
        if self._fail_update and self._fail_update(self._name, self._patch):
            raise RuntimeError("item_update_failed")
        for r in hit:
            r.update(self._patch)
        self._log.append((self._name, dict(self._patch), len(hit)))
        return _Resp([dict(r) for r in hit])


def _db(items, subs, log=None, drafts=None, *, fail_upsert=None, fail_update=None, extra=None):
    log = [] if log is None else log
    tables = {
        "class_assignment_items": items,
        "course_writing_submissions": subs,
        "course_writing_drafts": drafts if drafts is not None else [],
        **(extra or {}),
    }
    db = type("DB", (), {})()
    db.table = lambda n: _Table(
        n, tables.setdefault(n, []), log,
        fail_upsert=fail_upsert, fail_update=fail_update,
    )
    db._log = log
    db._tables = tables
    return db


def _writing_asg(**over):
    due = (datetime.now(timezone.utc) + timedelta(days=3)).isoformat()
    return {
        "id": "a1",
        "skill": "course",
        "content_id": "b1",
        "status": "published",
        "due_at": due,
        "content_config": {
            "weight_policy": COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
            "section_counts": {"writing": 2},
        },
        **over,
    }


def _item(**over):
    return {
        "id": "it1",
        "assignment_id": "a1",
        "student_id": "st1",
        "state": "graded",
        "submitted_at": "2026-08-07T01:22:06Z",
        "updated_at": "2026-08-07T01:22:06Z",
        "artifact_kind": "course_writing",
        "artifact_id": "w1",
        "opened_at": "2026-08-05T15:51:54Z",
        "passed_at": "2026-08-07T01:22:06Z",
        "score": 80.0,
        "mastery": {
            "attempts": [{"phase": "run", "pct": 80, "completed": True, "passed": True}],
            "active_section_attempt_no": 1,
        },
        **over,
    }


def _sub(**over):
    return {
        "id": "w1",
        "class_assignment_item_id": "it1",
        "attempt_no": 1,
        "user_id": "u1",
        "bank_id": "b1",
        "total": 2,
        "clean": 2,
        "graded_at": "2026-08-07T01:22:06Z",
        "items": [
            {"qid": "E1", "answer": "i find the new timetable confusing", "ok": True},
            {"qid": "E2", "answer": "air pollution make him tired", "ok": True},
        ],
        **over,
    }


def test_returning_opens_next_attempt_keeps_old_submission_and_preserves_history():
    items, subs, drafts = [_item()], [_sub()], []
    out = return_item_to_student(
        _db(items, subs, drafts=drafts),
        item_id="it1", clear_score=True, assignment=_writing_asg(),
    )

    assert out["artifact_id"] == "w1"
    assert out["attempt_no"] == 2
    assert out["returned_attempt_no"] == 1
    assert out["draft_restored"] == 2
    assert items[0]["submitted_at"] is None
    assert items[0]["passed_at"] is None
    assert items[0]["score"] is None
    assert items[0]["state"] == "opened"
    assert items[0]["artifact_kind"] is None and items[0]["artifact_id"] is None
    # Mastery history is untouched; next attempt fields + returned_attempt_no are set.
    assert items[0]["mastery"]["attempts"] == [
        {"phase": "run", "pct": 80, "completed": True, "passed": True}
    ]
    assert items[0]["mastery"]["active_section_attempt_no"] == 2
    assert items[0]["mastery"]["section_attempt_pending"] is True
    assert items[0]["mastery"]["returned_attempt_no"] == 1
    assert items[0]["mastery"]["section_attempt_started_at"] == out["changed_at"]
    # Old submission remains attached to the item at attempt_no=1 (NOT detached).
    assert subs[0]["class_assignment_item_id"] == "it1"
    assert subs[0]["attempt_no"] == 1
    # Draft is seeded under composite key (class_assignment_item_id, attempt_no=2).
    assert len(drafts) == 1
    assert drafts[0]["class_assignment_item_id"] == "it1"
    assert drafts[0]["attempt_no"] == 2
    assert drafts[0]["answers"] == {
        "E1": "i find the new timetable confusing",
        "E2": "air pollution make him tired",
    }


def test_save_draft_after_return_rejects_missing_or_stale_attempt_no(monkeypatch):
    items, subs, drafts = [_item()], [_sub()], []
    db = _db(items, subs, drafts=drafts)
    return_item_to_student(db, item_id="it1", clear_score=True, assignment=_writing_asg())

    monkeypatch.setattr(q_lab, "supabase_admin", db)
    monkeypatch.setattr(q_lab, "_bank_meta_or_404", lambda *_a, **_k: {"id": "b1", "area": "course"})
    monkeypatch.setattr(q_lab, "_assignment_item_for", lambda *_a, **_k: dict(items[0]))

    for bad_attempt_no in (None, 1):
        with pytest.raises(HTTPException) as exc:
            q_lab.save_course_writing_draft(
                user_id="u1",
                bank_id="b1",
                answers={"E1": "stale tab overwrite"},
                assignment_item_id="it1",
                expected_attempt_no=bad_attempt_no,
            )
        assert exc.value.status_code == 409
    # Seeded draft at attempt 2 must remain intact.
    assert drafts[0]["answers"]["E1"] == "i find the new timetable confusing"


def test_single_attempt_action_is_continue_after_return_and_review_after_due():
    asg = _writing_asg(content_config={
        "weight_policy": COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
        "section_counts": {"writing": 2},
        "completion_mode": "single_attempt",
    })
    items, subs, drafts = [_item()], [_sub()], []
    return_item_to_student(_db(items, subs, drafts=drafts),
                           item_id="it1", clear_score=True, assignment=asg)
    assert q_read_play.course_assignment_action(items[0], asg) == "continue"

    past_asg = {**asg, "due_at": (datetime.now(timezone.utc) - timedelta(days=1)).isoformat()}
    assert q_read_play.course_assignment_action(items[0], past_asg) == "review"


@pytest.mark.parametrize("mode,next_action", [("single_attempt", "completed"), ("mastery", "passed")])
def test_teacher_table_shows_a_returned_item_as_in_progress(mode, next_action):
    config = {**_writing_asg()["content_config"], "completion_mode": mode}
    asg = _writing_asg(content_config=config)
    done = {"phase": "run", "attempt_no": 1, "pct": 80, "completed": True,
            "next_action": next_action,
            "sections": {"writing": {"completed": True, "pct": 80, "weight": 100}}}
    items = [_item(mastery={"attempts": [done], "active_section_attempt_no": 1})]
    before = q_read_play.course_admin_summary(items[0], asg)
    assert before["state"] in {"completed", "passed"} and before["sections_done"] == 1

    return_item_to_student(_db(items, [_sub()]), item_id="it1", clear_score=True, assignment=asg)
    after = q_read_play.course_admin_summary(items[0], asg)
    assert after["state"] == "in_progress"
    assert after["next_action"] is None
    assert after["sections_done"] == 0
    assert [row["key"] for row in after["missing_sections"]] == ["writing"]
    assert after["attempts"] == 1 and after["latest_pct"] == 80.0


def test_reconcile_and_student_projection_ignore_attempts_up_to_returned_attempt_no(monkeypatch):
    # Attempt 1 failed, attempt 2 passed, teacher returned attempt 2 -> returned_attempt_no=2.
    items = [_item(
        artifact_id="w2",
        mastery={
            "attempts": [
                {"phase": "run", "pct": 40, "completed": True, "passed": False},
                {"phase": "run", "pct": 90, "completed": True, "passed": True},
            ],
            "active_section_attempt_no": 2,
        },
    )]
    subs = [
        _sub(id="w1", attempt_no=1, clean=0, total=2),
        _sub(id="w2", attempt_no=2, clean=2, total=2, items=[{"qid": "E1", "answer": "second try", "ok": True}]),
    ]
    drafts = []
    asg = _writing_asg()
    db = _db(items, subs, drafts=drafts, extra={"class_assignments": [asg]})
    return_item_to_student(db, item_id="it1", clear_score=True, assignment=asg)

    assert course_returned_attempt_no(items[0]) == 2
    assert course_writing_row_after_return(subs[0], items[0]) is False
    assert course_writing_row_after_return(subs[1], items[0]) is False
    assert course_writing_row_after_return({"attempt_no": 3}, items[0]) is True

    monkeypatch.setattr(q_sessions, "_multisection_bank_ids", lambda *_a, **_k: set())
    monkeypatch.setattr(q_sessions, "_bank_shapes", lambda *_a, **_k: {"b1": (set(), 2)})

    fixed = q_sessions.reconcile_course_items(db, ["a1"])
    assert fixed == 0
    assert items[0]["submitted_at"] is None

    handins, stale = q_sessions.course_item_handins(db, ["a1"], items, student_id="st1")
    assert handins == {} and stale is False


def test_return_resubmit_and_return_again_reaches_attempt_3():
    asg = _writing_asg()
    items, subs, drafts = [_item()], [_sub()], []
    db = _db(items, subs, drafts=drafts)

    out1 = return_item_to_student(db, item_id="it1", clear_score=True, assignment=asg)
    assert out1["attempt_no"] == 2
    assert out1["returned_attempt_no"] == 1

    # Simulate student submitting attempt 2.
    subs.append(_sub(id="w2", attempt_no=2, items=[{"qid": "E1", "answer": "second draft", "ok": True}]))
    items[0].update({
        "state": "graded",
        "submitted_at": "2026-08-08T01:00:00Z",
        "updated_at": "2026-08-08T01:00:00Z",
        "artifact_kind": "course_writing",
        "artifact_id": "w2",
        "passed_at": "2026-08-08T01:00:00Z",
        "score": 90.0,
        "mastery": {**items[0]["mastery"], "section_attempt_pending": False},
    })

    out2 = return_item_to_student(db, item_id="it1", clear_score=True, assignment=asg)
    assert out2["attempt_no"] == 3
    assert out2["returned_attempt_no"] == 2
    assert items[0]["mastery"]["active_section_attempt_no"] == 3
    assert items[0]["mastery"]["returned_attempt_no"] == 2
    assert {(d["class_assignment_item_id"], d["attempt_no"]) for d in drafts} == {
        ("it1", 2),
        ("it1", 3),
    }


def test_step_2_and_step_3_failures_keep_item_submitted_and_retry_creates_one_draft():
    asg = _writing_asg()
    items, subs, drafts = [_item()], [_sub()], []
    db_fail_draft = _db(items, subs, drafts=drafts,
                        fail_upsert=lambda n, _r: n == "course_writing_drafts")
    with pytest.raises(RuntimeError, match="draft_upsert_failed"):
        return_item_to_student(db_fail_draft, item_id="it1", clear_score=True, assignment=asg)
    assert items[0]["submitted_at"] == "2026-08-07T01:22:06Z"
    assert drafts == []

    db_fail_item = _db(items, subs, drafts=drafts,
                       fail_update=lambda n, _p: n == "class_assignment_items")
    with pytest.raises(RuntimeError, match="item_update_failed"):
        return_item_to_student(db_fail_item, item_id="it1", clear_score=True, assignment=asg)
    assert items[0]["submitted_at"] == "2026-08-07T01:22:06Z"
    assert len(drafts) == 1

    out = return_item_to_student(_db(items, subs, drafts=drafts),
                                 item_id="it1", clear_score=True, assignment=asg)
    assert out["attempt_no"] == 2
    assert len(drafts) == 1
    assert items[0]["submitted_at"] is None


def test_mixed_sections_unreadable_sections_and_timed_assignments_are_refused():
    # Mixed quiz + writing.
    items, subs, drafts = [_item()], [_sub()], []
    mixed_asg = _writing_asg(content_config={
        "weight_policy": COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
        "section_counts": {"quiz": 10, "writing": 2},
    })
    with pytest.raises(ReturnNotPossible, match="Bài này còn phần khác ngoài tự luận"):
        return_item_to_student(_db(items, subs, drafts=drafts),
                               item_id="it1", clear_score=True, assignment=mixed_asg)
    assert items[0]["submitted_at"] is not None and drafts == []

    # Unreadable/empty sections.
    empty_asg = _writing_asg(content_config={}, content_id=None)
    with pytest.raises(ReturnNotPossible, match="Bài này còn phần khác ngoài tự luận"):
        return_item_to_student(_db(items, subs, drafts=drafts),
                               item_id="it1", clear_score=True, assignment=empty_asg)
    assert items[0]["submitted_at"] is not None and drafts == []

    # Timed assignment.
    timed_asg = _writing_asg(content_config={
        "weight_policy": COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
        "section_counts": {"writing": 2},
        "time_limit_minutes": 30,
    })
    with pytest.raises(ReturnNotPossible, match="Bài có giới hạn thời gian"):
        return_item_to_student(_db(items, subs, drafts=drafts),
                               item_id="it1", clear_score=True, assignment=timed_asg)
    assert items[0]["submitted_at"] is not None and drafts == []


def test_draft_seed_picks_latest_graded_attempt_up_to_n_not_stale_artifact_id():
    # artifact_id points to attempt 1 (reconcile stamp), while attempt 2 is graded.
    items = [_item(
        artifact_id="w1",
        mastery={
            "attempts": [{"phase": "run", "pct": 40}, {"phase": "run", "pct": 90}],
            "active_section_attempt_no": 2,
        },
    )]
    subs = [
        _sub(id="w1", attempt_no=1, items=[{"qid": "E1", "answer": "attempt 1 text", "ok": False}]),
        _sub(id="w2", attempt_no=2, items=[{"qid": "E1", "answer": "attempt 2 text", "ok": True}]),
    ]
    drafts = []
    return_item_to_student(_db(items, subs, drafts=drafts),
                           item_id="it1", clear_score=True, assignment=_writing_asg())
    assert drafts[0]["attempt_no"] == 3
    assert drafts[0]["answers"] == {"E1": "attempt 2 text"}


def test_pending_new_attempt_refuses_return_and_keeps_draft():
    items = [_item(mastery={"active_section_attempt_no": 2, "section_attempt_pending": True})]
    drafts = [{"class_assignment_item_id": "it1", "attempt_no": 2, "answers": {"E1": "wip"}}]
    with pytest.raises(ReturnNotPossible, match="Em này đang làm lượt mới rồi"):
        return_item_to_student(_db(items, [_sub()], drafts=drafts),
                               item_id="it1", clear_score=True, assignment=_writing_asg())
    assert drafts[0]["answers"] == {"E1": "wip"}
    assert items[0]["submitted_at"] is not None


def test_regrade_old_attempt_after_return_leaves_item_score_empty(monkeypatch):
    items = [_item(
        submitted_at=None,
        score=None,
        passed_at=None,
        mastery={"active_section_attempt_no": 2, "section_attempt_pending": True, "returned_attempt_no": 1},
    )]
    subs = [_sub(id="w1", attempt_no=1, clean=0, total=1,
                 items=[{"qid": "E1", "answer": "broken", "ok": None}])]
    db = _db(items, subs)
    monkeypatch.setattr(q_sessions, "bank_has_mcq", lambda *_a: False)
    monkeypatch.setattr(
        q_sessions.course_writing_grader, "grade",
        AsyncMock(return_value=([{"qid": "E1", "answer": "broken", "ok": True}], "mock-model")),
    )
    out = asyncio.run(q_sessions.regrade_failed_course_writing(db=db, submission_id="w1", commit=True))
    assert out[0]["fixed"] is True
    assert items[0]["score"] is None


def test_a_never_submitted_item_is_refused():
    items = [_item(submitted_at=None, state="opened", artifact_kind=None, artifact_id=None)]
    with pytest.raises(ReturnNotPossible, match="chưa nộp"):
        return_item_to_student(_db(items, []), item_id="it1", clear_score=True)


@pytest.mark.parametrize("kind", ["session", "reading_attempt",
                                  "listening_attempt", "quiz_session", None])
def test_kinds_whose_evidence_would_reopen_the_ledger_are_refused(kind):
    items = [_item(artifact_kind=kind, artifact_id="x1")]
    with pytest.raises(ReturnNotPossible, match="Chưa trả được"):
        return_item_to_student(_db(items, []), item_id="it1", clear_score=True)
    assert items[0]["submitted_at"] == "2026-08-07T01:22:06Z"


def test_a_hand_in_or_updated_at_moving_between_read_and_write_stops_the_return():
    for field in ("submitted_at", "updated_at"):
        items = [_item()]

        class _Moving(_Table):
            def execute(self):
                if self._patch is not None and self._name == "class_assignment_items":
                    for r in self._rows:
                        r[field] = "2026-08-07T09:00:00Z"
                return super().execute()

        tables = {"class_assignment_items": items, "course_writing_submissions": [_sub()],
                  "course_writing_drafts": []}
        db = type("DB", (), {})()
        db.table = lambda n, t=tables: _Moving(n, t[n], [])
        with pytest.raises(ReturnNotPossible, match="vừa đổi ở nơi khác"):
            return_item_to_student(db, item_id="it1", clear_score=True, assignment=_writing_asg())


def test_an_empty_submission_does_not_stamp_an_empty_draft_over_the_old_one():
    drafts = [{"class_assignment_item_id": "it1", "attempt_no": 2, "user_id": "u1", "bank_id": "b1",
               "answers": {"E1": "thứ duy nhất còn sót lại của em ấy"}}]
    out = return_item_to_student(
        _db([_item()], [_sub(items=[])], drafts=drafts),
        item_id="it1", clear_score=True, assignment=_writing_asg(),
    )
    assert out["draft_restored"] == 0
    assert drafts[0]["answers"] == {"E1": "thứ duy nhất còn sót lại của em ấy"}


def test_a_submission_that_cannot_be_read_stops_the_return_before_any_write():
    items = [_item()]
    with pytest.raises(ReturnNotPossible, match="Không đọc được bài đã nộp"):
        return_item_to_student(_db(items, []), item_id="it1", clear_score=True)
    assert items[0]["submitted_at"] == "2026-08-07T01:22:06Z"


def test_analytics_helper_ignores_returned_writing_submission(monkeypatch):
    asg = _writing_asg()
    items = [_item(submitted_at=None, passed_at=None, mastery={
        "attempts": [{"phase": "run", "attempt_no": 1, "pct": 80, "completed": True,
                      "next_action": "passed"}],
        "active_section_attempt_no": 2,
        "section_attempt_pending": True,
        "returned_attempt_no": 1,
    })]
    subs = [_sub(id="w1", attempt_no=1)]
    db = _db(items, subs, extra={"class_assignments": [asg]})
    monkeypatch.setattr(q_analytics, "supabase_admin", db)
    monkeypatch.setattr(q_analytics, "_course_stage_count", lambda *_a: (0, 2, True))
    monkeypatch.setattr(q_analytics, "_report_pages", lambda table, *_a, **_k: (
        items if table == "class_assignment_items"
        else [{"id": "st1", "user_id": "u1"}] if table == "students"
        else subs if table == "course_writing_submissions"
        else []
    ))
    rep = q_analytics.course_attempt_report(bank_id="b1", assignment_id="a1")
    assert rep["students"][0]["wrote"] is False
    assert rep["students"][0]["state"] == "doing"

    # Attempt 2 (> returned_attempt_no=1) IS counted.
    subs.append(_sub(id="w2", attempt_no=2))
    rep2 = q_analytics.course_attempt_report(bank_id="b1", assignment_id="a1")
    assert rep2["students"][0]["wrote"] is True


def test_the_returnable_list_is_deliberately_short():
    assert cas._RETURNABLE_KINDS == {"course_writing"}
