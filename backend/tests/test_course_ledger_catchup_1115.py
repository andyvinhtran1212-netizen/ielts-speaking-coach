"""1115 · COURSE-LEDGER-CATCHUP-1 (D-1450) behavioral tests.

Pure in-memory fake DB; zero network, zero real AI, zero source-reading regex tests.
"""

from __future__ import annotations

import asyncio
import copy
from unittest.mock import AsyncMock, patch

import pytest
from fastapi import HTTPException

from services import quiz_service as qs
from services.quiz_service import _common as qcom
from services.quiz_service import read_play as qrp
from services.quiz_service import sentence_lab as qsl
from services.quiz_service import sessions as qss

ASG = "asg-1"
BANK = "bank-1"
USER = "user-1"
STU = "stu-1"


class _Res:
    def __init__(self, data):
        self.data = data


class _Query:
    def __init__(self, db, table):
        self.db = db
        self.table = table
        self.filters = []
        self.op = "select"
        self.payload = None
        self.cap = None
        self.window = None

    def select(self, *_a, **_k):
        return self

    def eq(self, col, val):
        self.filters.append(lambda r: r.get(col) == val)
        return self

    def in_(self, col, vals):
        allowed = set(vals)
        self.filters.append(lambda r: r.get(col) in allowed)
        return self

    def is_(self, col, val):
        if str(val).lower() == "null":
            self.filters.append(lambda r: r.get(col) is None)
        return self

    def order(self, *_a, **_k):
        return self

    def limit(self, n):
        self.cap = n
        return self

    def range(self, start, end):
        self.window = (start, end)
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def insert(self, payload):
        self.op = "insert"
        self.payload = payload
        return self

    def execute(self):
        self.db.reads.append(self.table) if self.op == "select" else self.db.writes.append((self.table, self.op))
        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "insert":
            item = copy.deepcopy(self.payload)
            item.setdefault("id", f"{self.table}-{len(rows) + 1}")
            rows.append(item)
            return _Res([copy.deepcopy(item)])
        hit = [r for r in rows if all(f(r) for f in self.filters)]
        if self.op == "update":
            if self.db.fail_update_once and self.table == "class_assignment_items":
                self.db.fail_update_once = False
                raise RuntimeError("transient db error")
            for r in hit:
                r.update(copy.deepcopy(self.payload))
            self.db.updates.append((self.table, [r["id"] for r in hit], copy.deepcopy(self.payload)))
            return _Res(copy.deepcopy(hit))
        if self.window is not None:
            start, end = self.window
            hit = hit[start : end + 1]
        if self.cap is not None:
            hit = hit[: self.cap]
        return _Res(copy.deepcopy(hit))


class _DB:
    def __init__(self, tables):
        self.tables = tables
        self.reads: list[str] = []
        self.writes: list[tuple[str, str]] = []
        self.updates: list[tuple[str, list[str], dict]] = []
        self.fail_update_once = False

    def table(self, name):
        return _Query(self, name)


def _snap_config(counts, weights=None, *, pass_pct=70, mode="mastery"):
    if weights is None:
        w = round(100 / len(counts), 2)
        weights = {k: w for k in counts}
    return {
        "weight_policy": qcom.COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
        "completion_mode": mode,
        "pass_pct": pass_pct,
        "section_counts": counts,
        "section_weights": weights,
    }


def _settled_mastery(pct=85.0, *, action="passed", at="2026-12-20T10:00:00+00:00", sids=("qs-1",)):
    return {
        "threshold": 70,
        "attempts": [
            {
                "phase": "run",
                "attempt_no": 1,
                "sessions": list(sids),
                "completed": True,
                "pct": pct,
                "at": at,
                "next_action": action,
                "sections": {
                    "quiz": {"completed": True, "pct": 80.0, "correct": 8, "total": 10, "weight": 50},
                    "writing": {"completed": True, "pct": 90.0, "correct": 9, "total": 10, "weight": 50},
                },
            }
        ],
    }


# ── Commit 1: mastery receipt repair + retry + 409 refresh ───────────────────

def test_settled_mastery_passed_repairs_submitted_at_with_attempt_at(monkeypatch):
    at = "2026-12-20T10:05:00+00:00"
    db = _DB({
        "class_assignments": [{"id": ASG, "content_id": BANK, "skill": "course", "content_config": _snap_config({"quiz": 10, "writing": 10}, {"quiz": 50, "writing": 50})}],
        "class_assignment_items": [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": at, "score": 85.0,
            "updated_at": at, "mastery": _settled_mastery(85.0, action="passed", at=at),
        }],
        "course_writing_submissions": [],
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
    })
    monkeypatch.setattr(qcom, "supabase_admin", db)
    marked = []

    def _mark(_db, **kw):
        marked.append(kw)
        db.tables["class_assignment_items"][0]["submitted_at"] = kw["now"]
        return True

    monkeypatch.setattr(qcom, "mark_item_submitted", _mark)
    payload = qcom.refresh_course_completion(user_id=USER, bank_id=BANK, item_id="i1", assignment_id=ASG)
    assert payload["passed"] is True
    assert len(marked) == 1
    assert marked[0]["now"] == at
    assert marked[0]["artifact_kind"] == "quiz_session" and marked[0]["artifact_id"] == "qs-1"


def test_settled_mastery_retry_full_does_not_submit(monkeypatch):
    db = _DB({
        "class_assignments": [{"id": ASG, "content_id": BANK, "skill": "course", "content_config": _snap_config({"quiz": 10, "writing": 10}, {"quiz": 50, "writing": 50})}],
        "class_assignment_items": [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": 50.0,
            "updated_at": "2026-12-20T10:00:00+00:00",
            "mastery": _settled_mastery(50.0, action="retry_full"),
        }],
        "course_writing_submissions": [],
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
    })
    monkeypatch.setattr(qcom, "supabase_admin", db)
    marked = []
    monkeypatch.setattr(qcom, "mark_item_submitted", lambda *_a, **kw: marked.append(kw) or True)
    payload = qcom.refresh_course_completion(user_id=USER, bank_id=BANK, item_id="i1", assignment_id=ASG)
    assert payload["next_action"] == "retry_full"
    assert marked == []


def test_submit_course_writing_retries_once_and_refreshes_before_409(monkeypatch):
    db = _DB({
        "quiz_questions": [{"bank_id": BANK, "qid": "w1", "type": "writing", "prompt": "P", "explain": "E", "order": 1}],
        "course_writing_submissions": [],
    })
    monkeypatch.setattr(qsl, "supabase_admin", db)
    monkeypatch.setattr(qsl, "_bank_meta_or_404", lambda *_a, **_k: {"id": BANK, "meta": {}})
    monkeypatch.setattr(
        qsl, "_assignment_item_for",
        lambda *_a, **_k: {"id": "i1", "assignment_id": ASG, "mastery": {}},
    )
    grade_mock = AsyncMock(return_value=([{"qid": "w1", "ok": True, "answer": "ok"}], "fake-model"))
    monkeypatch.setattr(qsl.course_writing_grader, "grade", grade_mock)

    calls = {"n": 0}

    def _flaky_refresh(**_kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise HTTPException(500, "db down")
        return {"completed": True}

    monkeypatch.setattr(qsl, "refresh_course_completion", _flaky_refresh)
    res = asyncio.run(qsl.submit_course_writing(user_id=USER, bank_id=BANK, answers={"w1": "Good sentence."}))
    assert calls["n"] == 2 and res["course"] == {"completed": True}
    assert "completion_pending" not in res
    assert grade_mock.await_count == 1

    # Replay on already-graded submission refreshes ledger before 409 with 0 extra AI calls.
    calls["n"] = 0
    monkeypatch.setattr(qsl, "refresh_course_completion", lambda **_kw: calls.__setitem__("n", calls["n"] + 1) or {"completed": True})
    with pytest.raises(HTTPException) as exc:
        asyncio.run(qsl.submit_course_writing(user_id=USER, bank_id=BANK, answers={"w1": "Good sentence."}))
    assert exc.value.status_code == 409
    assert calls["n"] == 1
    assert grade_mock.await_count == 1  # zero extra AI calls


def test_save_course_section_result_empty_review_does_not_write_and_retries_db_error(monkeypatch):
    db = _DB({
        "course_section_submissions": [{
            "id": "sub-1", "class_assignment_item_id": "i1", "section": "reading",
            "attempt_no": 1, "answers": {"q1": "a"}, "answer_key": [{"id": "q1", "answer": "a"}],
            "total": 1, "correct": 1, "score": 100.0, "duration_sec": 10,
            "submitted_at": "2026-12-20T09:00:00+00:00",
        }],
    })
    monkeypatch.setattr(qrp, "supabase_admin", db)
    item = {"id": "i1", "assignment_id": ASG, "mastery": {}}
    monkeypatch.setattr(qrp, "_assignment_item_for_review", lambda *_a, **_k: item)
    monkeypatch.setattr(qrp, "_assignment_item_for", lambda *_a, **_k: item)
    calls = {"n": 0}
    monkeypatch.setattr(qrp, "refresh_course_completion", lambda **_kw: calls.__setitem__("n", calls["n"] + 1) or {"completed": False})

    # Empty answers -> read-only review (0 refresh calls, 0 writes).
    qrp._save_course_section_result(
        user_id=USER, bank_id=BANK, section="reading", answers={},
        answer_rows=[{"id": "q1", "answer": "a"}], duration_sec=0,
    )
    assert calls["n"] == 0 and db.writes == []

    # Re-sending identical answers -> refreshes completion (retries once on 500, never 4xx).
    def _flaky_500(**_kw):
        calls["n"] += 1
        if calls["n"] == 1:
            raise HTTPException(500, "db blip")
        return {"completed": True}

    monkeypatch.setattr(qrp, "refresh_course_completion", _flaky_500)
    res = qrp._save_course_section_result(
        user_id=USER, bank_id=BANK, section="reading", answers={"q1": "a"},
        answer_rows=[{"id": "q1", "answer": "a"}], duration_sec=10,
    )
    assert calls["n"] == 2 and res["course"] == {"completed": True}


# ── Commit 3: multisection reconcile + read-only projection + guards ─────────

def _two_part_db(items, *, writing_rows=(), quiz_sessions=(), cfg=None):
    return _DB({
        "class_assignments": [{
            "id": ASG, "content_id": BANK, "skill": "course",
            "content_config": cfg or _snap_config({"quiz": 10, "writing": 10}, {"quiz": 50, "writing": 50}),
        }],
        "class_assignment_items": list(items),
        "course_writing_submissions": list(writing_rows),
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
        "quiz_sessions": list(quiz_sessions),
    })


def test_multisection_reconcile_repairs_once_matches_handins_and_skips_unpassed():
    db_write = _two_part_db(
        [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00",
            "mastery": {
                "threshold": 70,
                "attempts": [{
                    "phase": "run", "attempt_no": 1, "sessions": ["qs-1"],
                    "completed": False, "pct": None, "at": None,
                    "sections": {"quiz": {"completed": True, "pct": 80.0, "correct": 8, "total": 10, "duration_sec": 60}},
                }],
            },
        }],
        writing_rows=[{
            "id": "cw-1", "class_assignment_item_id": "i1", "attempt_no": 1,
            "total": 10, "clean": 9, "duration_sec": 120,
            "graded_at": "2026-12-20T10:30:00+00:00", "items": [{"ok": True}],
        }],
        quiz_sessions=[{"id": "qs-1", "ended_at": "2026-12-20T10:00:00+00:00"}],
    )
    db_read = copy.deepcopy(db_write)

    # Read-only projection produces identical score, timestamp, and artifact_kind with 0 writes.
    handins, stale = qss.course_item_handins(
        db_read, [ASG], db_read.tables["class_assignment_items"], student_id=STU,
    )
    assert stale is False and db_read.writes == []
    assert handins["i1"]["score"] == 85.0
    assert handins["i1"]["submitted_at"] == "2026-12-20T10:30:00+00:00"
    assert handins["i1"]["artifact_kind"] == "quiz_session"

    # Write-mode reconcile repairs once; second run does nothing.
    marked = []

    def _mark(_db, **kw):
        marked.append(kw)
        db_write.tables["class_assignment_items"][0]["submitted_at"] = kw["now"].isoformat()
        return True

    with patch.object(qss, "mark_item_submitted", _mark):
        assert qss.reconcile_course_items(db_write, [ASG]) == 1
        assert marked[0]["score"] == 85.0
        assert marked[0]["now"].isoformat() == "2026-12-20T10:30:00+00:00"
        assert marked[0]["artifact_kind"] == "quiz_session"
        db_write.writes.clear()
        assert qss.reconcile_course_items(db_write, [ASG]) == 0
        assert db_write.writes == []


def test_thirty_unpassed_students_trigger_zero_writes_and_constant_reads():
    def _make(n_students):
        items = [
            {
                "id": f"i{k}", "assignment_id": ASG, "student_id": f"s{k}",
                "submitted_at": None, "passed_at": None, "score": 50.0,
                "updated_at": "2026-12-20T09:00:00+00:00",
                "mastery": _settled_mastery(50.0, action="retry_full", sids=(f"qs-{k}",)),
            }
            for k in range(n_students)
        ]
        return _two_part_db(items)

    db30 = _make(30)
    db3 = _make(3)
    assert qss.reconcile_course_items(db30, [ASG]) == 0
    assert qss.reconcile_course_items(db3, [ASG]) == 0
    assert db30.writes == [] and db3.writes == []
    assert len(db30.reads) == len(db3.reads)


def test_reading_listening_only_bank_skipped_without_hurt():
    db = _DB({
        "class_assignments": [{
            "id": ASG, "content_id": BANK, "skill": "course",
            "content_config": _snap_config({"reading": 5, "listening": 5}, {"reading": 50, "listening": 50}),
        }],
        "class_assignment_items": [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00", "mastery": {},
        }],
    })
    assert qss.reconcile_course_items(db, [ASG]) == 0
    assert db.writes == []


def test_edited_bank_keeps_snapshot_multisection_and_blocks_attempt2_mismatch():
    # Snapshot requires quiz + writing; live bank only has writing -> still gated by snapshot!
    db = _two_part_db(
        [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00",
            "mastery": {"active_section_attempt_no": 2, "section_attempt_pending": True, "attempts": [
                {"attempt_no": 1, "completed": True, "pct": 90.0, "at": "2026-12-20T08:00:00+00:00",
                 "sections": {"quiz": {"completed": True, "pct": 90.0, "weight": 50}}, "sessions": ["qs-old"]},
            ]},
        }],
        writing_rows=[{
            "id": "cw-2", "class_assignment_item_id": "i1", "attempt_no": 2,
            "total": 10, "clean": 10, "duration_sec": 30,
            "graded_at": "2026-12-20T11:00:00+00:00", "items": [{"ok": True}],
        }],
    )
    assert qss.reconcile_course_items(db, [ASG]) == 0
    assert db.writes == []
