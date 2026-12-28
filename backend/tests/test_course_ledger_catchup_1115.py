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
    # Use the real mark_item_submitted (expects aware datetime, not ISO str!).
    payload = qcom.refresh_course_completion(user_id=USER, bank_id=BANK, item_id="i1", assignment_id=ASG)
    assert payload["passed"] is True
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] == at
    assert row["artifact_kind"] == "quiz_session" and row["artifact_id"] == "qs-1"


def test_reading_listening_only_mastery_passed_does_not_500_without_artifact(monkeypatch):
    at = "2026-12-20T10:05:00+00:00"
    db = _DB({
        "class_assignments": [{
            "id": ASG, "content_id": BANK, "skill": "course",
            "content_config": _snap_config({"reading": 5, "listening": 5}, {"reading": 50, "listening": 50}),
        }],
        "class_assignment_items": [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": at, "score": 90.0,
            "updated_at": at,
            "mastery": {
                "threshold": 70,
                "attempts": [{
                    "phase": "run", "attempt_no": 1, "sessions": [], "completed": True,
                    "pct": 90.0, "at": at, "next_action": "passed",
                    "sections": {
                        "reading": {"completed": True, "pct": 90.0, "correct": 9, "total": 10, "weight": 50},
                        "listening": {"completed": True, "pct": 90.0, "correct": 9, "total": 10, "weight": 50},
                    },
                }],
            },
        }],
        "course_writing_submissions": [],
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
    })
    monkeypatch.setattr(qcom, "supabase_admin", db)
    payload = qcom.refresh_course_completion(user_id=USER, bank_id=BANK, item_id="i1", assignment_id=ASG)
    assert payload["passed"] is True
    assert db.writes == []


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


def test_corrupted_snapshot_raises_reconcile_incomplete():
    bad_cfg = {
        "weight_policy": qcom.COURSE_WEIGHT_POLICY_HYBRID_QUESTION_COUNT_V1,
        "section_counts": "not-a-dict",
        "section_weights": {"quiz": 100},
    }
    db = _two_part_db([{
        "id": "i1", "assignment_id": ASG, "student_id": STU,
        "submitted_at": None, "passed_at": None, "score": None,
        "updated_at": "2026-12-20T09:00:00+00:00", "mastery": {},
    }], cfg=bad_cfg)
    with pytest.raises(qss.ReconcileIncomplete):
        qss.reconcile_course_items(db, [ASG])
    assert db.writes == []


def test_missing_snapshot_falls_back_to_legacy_and_missing_session_ended_at_skips():
    # M1: two quiz sessions, second missing ended_at -> must skip item instead of using older session.
    db_missing_ts = _two_part_db(
        [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00",
            "mastery": {"threshold": 70, "attempts": [{
                "phase": "run", "attempt_no": 1, "sessions": ["qs-1", "qs-2"],
                "completed": False, "pct": None, "at": None,
                "sections": {"quiz": {"completed": True, "pct": 80.0, "correct": 8, "total": 10}},
            }]},
        }],
        writing_rows=[{
            "id": "cw-1", "class_assignment_item_id": "i1", "attempt_no": 1,
            "total": 10, "clean": 9, "duration_sec": 60,
            "graded_at": "2026-12-20T10:30:00+00:00", "items": [{"ok": True}],
        }],
        quiz_sessions=[{"id": "qs-1", "ended_at": "2026-12-20T10:00:00+00:00"}],
    )
    assert qss.reconcile_course_items(db_missing_ts, [ASG]) == 0
    assert db_missing_ts.writes == []

    # Legacy item without snapshot falls back to legacy single-section reconcile.
    db_legacy = _DB({
        "class_assignments": [{"id": ASG, "content_id": BANK, "skill": "course", "content_config": {}}],
        "class_assignment_items": [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00", "mastery": {},
        }],
        "quiz_questions": [{"bank_id": BANK, "type": "writing"}],
        "course_writing_submissions": [{
            "id": "cw-leg", "class_assignment_item_id": "i1",
            "graded_at": "2026-12-20T10:00:00+00:00", "total": 10, "clean": 9,
        }],
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
        "quiz_sessions": [],
    })
    # Does not raise ReconcileIncomplete; repairs i1 via legacy path.
    repaired_legacy = qss.reconcile_course_items(db_legacy, [ASG])
    assert repaired_legacy == 1
    assert db_legacy.tables["class_assignment_items"][0]["submitted_at"] == "2026-12-20T10:00:00+00:00"
    assert db_legacy.tables["class_assignment_items"][0]["artifact_kind"] == "course_writing"
    assert db_legacy.tables["class_assignment_items"][0]["artifact_id"] == "cw-leg"


def test_sweep_uses_current_updated_at_and_skips_stamp_on_cas_conflict():
    hist_at = "2026-12-20T10:30:00+00:00"
    db = _two_part_db(
        [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00",
            "mastery": {"threshold": 70, "attempts": [{
                "phase": "run", "attempt_no": 1, "sessions": ["qs-1"],
                "completed": False, "pct": None, "at": None,
                "sections": {"quiz": {"completed": True, "pct": 80.0, "correct": 8, "total": 10}},
            }]},
        }],
        writing_rows=[{
            "id": "cw-1", "class_assignment_item_id": "i1", "attempt_no": 1,
            "total": 10, "clean": 9, "duration_sec": 60,
            "graded_at": hist_at, "items": [{"ok": True}],
        }],
        quiz_sessions=[{"id": "qs-1", "ended_at": "2026-12-20T10:00:00+00:00"}],
    )
    # Normal write: updated_at is current time (NOT hist_at), passed_at stays hist_at.
    assert qss.reconcile_course_items(db, [ASG]) == 1
    mastery_updates = [u for u in db.updates if u[0] == "class_assignment_items" and "mastery" in u[2]]
    assert len(mastery_updates) == 1
    assert mastery_updates[0][2]["passed_at"] == hist_at
    assert mastery_updates[0][2]["updated_at"] != hist_at

    # CAS conflict: simulate updated_at changing before update executes -> 0 stamps.
    db_cas = _two_part_db(
        [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00",
            "mastery": {"threshold": 70, "attempts": [{
                "phase": "run", "attempt_no": 1, "sessions": ["qs-1"],
                "completed": False, "pct": None, "at": None,
                "sections": {"quiz": {"completed": True, "pct": 80.0, "correct": 8, "total": 10}},
            }]},
        }],
        writing_rows=[{
            "id": "cw-1", "class_assignment_item_id": "i1", "attempt_no": 1,
            "total": 10, "clean": 9, "duration_sec": 60,
            "graded_at": hist_at, "items": [{"ok": True}],
        }],
        quiz_sessions=[{"id": "qs-1", "ended_at": "2026-12-20T10:00:00+00:00"}],
    )
    orig_execute = _Query.execute
    concurrent_ts = "2026-12-20T09:05:00+00:00"
    bumped = {"done": False}

    def _racy_execute(self):
        # Simulate another writer advancing updated_at right before our CAS update runs.
        if self.op == "update" and self.table == "class_assignment_items" and not bumped["done"]:
            bumped["done"] = True
            self.db.tables["class_assignment_items"][0]["updated_at"] = concurrent_ts
        return orig_execute(self)

    with patch.object(_Query, "execute", _racy_execute):
        assert qss.reconcile_course_items(db_cas, [ASG]) == 0
    row_cas = db_cas.tables["class_assignment_items"][0]
    assert bumped["done"] is True
    assert row_cas["updated_at"] == concurrent_ts
    assert row_cas["submitted_at"] is None
    assert row_cas["passed_at"] is None


def test_no_4xx_retry_in_submit_course_writing_and_save_course_section_result(monkeypatch):
    db_w = _DB({
        "quiz_questions": [{"bank_id": BANK, "qid": "w1", "type": "writing", "prompt": "P", "explain": "E", "order": 1}],
        "course_writing_submissions": [],
    })
    monkeypatch.setattr(qsl, "supabase_admin", db_w)
    monkeypatch.setattr(qsl, "_bank_meta_or_404", lambda *_a, **_k: {"id": BANK, "meta": {}})
    monkeypatch.setattr(qsl, "_assignment_item_for", lambda *_a, **_k: {"id": "i1", "assignment_id": ASG, "mastery": {}})
    monkeypatch.setattr(qsl.course_writing_grader, "grade", AsyncMock(return_value=([{"qid": "w1", "ok": True, "answer": "ok"}], "m")))
    calls_w = {"n": 0}

    def _err_400(**_kw):
        calls_w["n"] += 1
        raise HTTPException(400, "bad request")

    monkeypatch.setattr(qsl, "refresh_course_completion", _err_400)
    res_w = asyncio.run(qsl.submit_course_writing(user_id=USER, bank_id=BANK, answers={"w1": "Good sentence."}))
    assert calls_w["n"] == 1 and res_w.get("completion_pending") is True

    db_s = _DB({
        "course_section_submissions": [{
            "id": "sub-1", "class_assignment_item_id": "i1", "section": "reading",
            "attempt_no": 1, "answers": {"q1": "a"}, "answer_key": [{"id": "q1", "answer": "a"}],
            "total": 1, "correct": 1, "score": 100.0, "duration_sec": 10,
            "submitted_at": "2026-12-20T09:00:00+00:00",
        }],
    })
    monkeypatch.setattr(qrp, "supabase_admin", db_s)
    item = {"id": "i1", "assignment_id": ASG, "mastery": {}}
    monkeypatch.setattr(qrp, "_assignment_item_for_review", lambda *_a, **_k: item)
    monkeypatch.setattr(qrp, "_assignment_item_for", lambda *_a, **_k: item)
    calls_s = {"n": 0}

    def _err_409(**_kw):
        calls_s["n"] += 1
        raise HTTPException(409, "conflict")

    monkeypatch.setattr(qrp, "refresh_course_completion", _err_409)
    res_s = qrp._save_course_section_result(
        user_id=USER, bank_id=BANK, section="reading", answers={"q1": "a"},
        answer_rows=[{"id": "q1", "answer": "a"}], duration_sec=10,
    )
    assert calls_s["n"] == 1 and res_s.get("completion_pending") is True


def test_fresh_pass_unmocked_mark_item_submitted_and_rl_only_unsettled(monkeypatch):
    # Unsettled fresh pass with quiz + writing using real mark_item_submitted (aware datetime).
    db = _two_part_db(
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
    monkeypatch.setattr(qcom, "supabase_admin", db)
    payload = qcom.refresh_course_completion(user_id=USER, bank_id=BANK, item_id="i1", assignment_id=ASG)
    assert payload["passed"] is True
    row = db.tables["class_assignment_items"][0]
    assert row["submitted_at"] == row["passed_at"]
    assert row["artifact_kind"] == "quiz_session" and row["artifact_id"] == "qs-1"
    assert row["score"] == 85.0

    # Unsettled fresh pass with reading + listening only (no quiz/writing artifact) does not 500.
    db_rl = _DB({
        "class_assignments": [{
            "id": ASG, "content_id": BANK, "skill": "course",
            "content_config": _snap_config({"reading": 5, "listening": 5}, {"reading": 50, "listening": 50}),
        }],
        "class_assignment_items": [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00", "mastery": {},
        }],
        "course_writing_submissions": [],
        "course_section_submissions": [
            {"id": "sr-1", "class_assignment_item_id": "i1", "section": "reading", "attempt_no": 1,
             "correct": 9, "total": 10, "score": 90.0, "duration_sec": 30, "submitted_at": "2026-12-20T10:00:00+00:00"},
            {"id": "sl-1", "class_assignment_item_id": "i1", "section": "listening", "attempt_no": 1,
             "correct": 9, "total": 10, "score": 90.0, "duration_sec": 30, "submitted_at": "2026-12-20T10:10:00+00:00"},
        ],
        "course_pronunciation_submissions": [],
    })
    monkeypatch.setattr(qcom, "supabase_admin", db_rl)
    payload_rl = qcom.refresh_course_completion(user_id=USER, bank_id=BANK, item_id="i1", assignment_id=ASG)
    assert payload_rl["passed"] is True
    row_rl = db_rl.tables["class_assignment_items"][0]
    assert row_rl["score"] == 90.0 and row_rl["passed_at"] is not None
    assert row_rl["submitted_at"] is None


def test_settled_quiz_missing_artifact_logs_warning(monkeypatch, caplog):
    at = "2026-12-20T10:05:00+00:00"
    db = _DB({
        "class_assignments": [{"id": ASG, "content_id": BANK, "skill": "course",
                               "content_config": _snap_config({"quiz": 10, "writing": 10}, {"quiz": 50, "writing": 50})}],
        "class_assignment_items": [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": at, "score": 85.0,
            "updated_at": at, "mastery": _settled_mastery(85.0, action="passed", at=at, sids=()),
        }],
        "course_writing_submissions": [],
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
    })
    monkeypatch.setattr(qcom, "supabase_admin", db)
    with caplog.at_level("WARNING", logger="services.quiz_service"):
        payload = qcom.refresh_course_completion(user_id=USER, bank_id=BANK, item_id="i1", assignment_id=ASG)
    assert payload["passed"] is True
    assert any("lacks artifact_id" in rec.message for rec in caplog.records)


def _one_section_db(section, *, writing_rows=(), quiz_sessions=(), attempts=()):
    """Assigned with one section only; the bank has since gained a writing part."""
    return _DB({
        "class_assignments": [{
            "id": ASG, "content_id": BANK, "skill": "course",
            "content_config": _snap_config({section: 1}, {section: 100}),
        }],
        "class_assignment_items": [{
            "id": "i1", "assignment_id": ASG, "student_id": STU,
            "submitted_at": None, "passed_at": None, "score": None,
            "updated_at": "2026-12-20T09:00:00+00:00", "mastery": {},
        }],
        "quiz_questions": [
            {"bank_id": BANK, "qid": "q1", "type": "mcq"},
            {"bank_id": BANK, "qid": "w1", "type": "writing"},
        ],
        "course_writing_submissions": list(writing_rows),
        "course_section_submissions": [],
        "course_pronunciation_submissions": [],
        "quiz_sessions": list(quiz_sessions),
        "quiz_attempts": list(attempts),
    })


_LATER_WRITING = {
    "id": "cw-late", "class_assignment_item_id": "i1", "attempt_no": 1,
    "graded_at": "2026-12-20T10:00:00+00:00", "total": 10, "clean": 9,
    "duration_sec": 60, "items": [{"ok": True}],
}


@pytest.mark.parametrize("section", ["quiz", "reading", "listening", "pronunciation"])
def test_writing_added_after_assigning_never_hands_in_another_section(section):
    db = _one_section_db(section, writing_rows=[_LATER_WRITING])
    handins, stale = qss.course_item_handins(
        db, [ASG], db.tables["class_assignment_items"], student_id=STU,
    )
    assert handins == {} and stale is False
    assert qss.reconcile_course_items(db, [ASG]) == 0
    assert db.writes == []


@pytest.mark.parametrize("writing_rows", [[], [_LATER_WRITING]])
def test_finished_quiz_is_handed_in_by_the_quiz_even_when_the_bank_gained_writing(writing_rows):
    db = _one_section_db(
        "quiz", writing_rows=writing_rows,
        quiz_sessions=[{
            "id": "qs-1", "kind": "run", "class_assignment_item_id": "i1",
            "ended_by": "completed", "ended_at": "2026-12-20T09:30:00+00:00",
            "total_questions": 1, "total_correct": 1,
        }],
        attempts=[{"session_id": "qs-1", "qid": "q1"}],
    )
    assert qss.reconcile_course_items(db, [ASG]) == 1
    item = db.tables["class_assignment_items"][0]
    assert (item["artifact_kind"], item["artifact_id"]) == ("quiz_session", "qs-1")
    assert item["submitted_at"] == "2026-12-20T09:30:00+00:00"
