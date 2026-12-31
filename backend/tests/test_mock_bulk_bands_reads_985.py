"""Mục 985 · D-1265 (MOCK-BULK-BANDS-READS-1) tests.

Verifies:
  1. 24-student non-blind bulk_save_final_bands runs in ~100 DB calls (408 before):
     6 preloads, then 4 per student (review, sitting, Writing approval, guarded update).
  2. Blind-trial mode passes sittings_by_id into _strip_unreviewed_writing_drafts
     (no further sitting read) while keeping _reviewed_essay_statuses fresh, with
     a separately measured ceiling and both reviewed & unreviewed writing pairs.
  3. Missing batch rows preserve exact single-row semantics (missing sitting,
     missing L/R attempt or score=None, missing essay band, status lookup None).
  4. Failing any single batch preload logs EXACTLY 1 warning and falls back to
     per-row reads ONLY for that failed table without losing correctness.
  5. Concurrent review edits (fresh band update & claim stolen before UPDATE)
     are never overwritten with stale batch data.
"""

from __future__ import annotations

import copy
import logging
from types import SimpleNamespace
from uuid import UUID

import pytest

from services import essay_service, mock_review_workflow as mrw

_ADMIN_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1"
_ADMIN_2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2"


class _CountingQuery:
    def __init__(self, db: _CountingDB, table: str):
        self.db = db
        self.table = table
        self.op = "select"
        self.payload = None
        self.filters: list[tuple] = []
        self._limit = None
        self._range = None

    def select(self, *_a, **_k):
        self.op = "select"
        return self

    def update(self, payload):
        self.op = "update"
        self.payload = payload
        return self

    def eq(self, col, val):
        self.filters.append(("eq", col, val))
        return self

    def neq(self, col, val):
        self.filters.append(("neq", col, val))
        return self

    def in_(self, col, vals):
        self.filters.append(("in", col, [str(v) for v in vals]))
        return self

    def is_(self, col, val):
        self.filters.append(("is", col, val))
        return self

    def limit(self, n):
        self._limit = n
        return self

    def range(self, start, end):
        self._range = (start, end)
        return self

    def _matches(self, row: dict) -> bool:
        for kind, col, val in self.filters:
            rv = row.get(col)
            if kind == "eq" and str(rv) != str(val):
                return False
            if kind == "neq" and str(rv) == str(val):
                return False
            if kind == "in" and str(rv) not in val:
                return False
            if kind == "is" and val == "null" and rv is not None:
                return False
        return True

    def execute(self):
        self.db.queries.append((self.table, self.op, tuple(self.filters)))
        if self.db.on_query is not None:
            self.db.on_query(self.table, self.op, self.filters)
        is_bulk = self._range is not None and any(k == "in" for k, _, _ in self.filters)
        if self.op == "select" and is_bulk and self.table in self.db.fail_bulk_tables:
            raise RuntimeError(f"boom bulk {self.table}")
        if self.op == "select" and self.table in self.db.fail_tables:
            raise RuntimeError(f"boom {self.table}")

        rows = self.db.tables.setdefault(self.table, [])
        if self.op == "select":
            matched = [copy.deepcopy(r) for r in rows if self._matches(r)]
            if self._range is not None:
                start, end = self._range
                matched = matched[start : end + 1]
            if self._limit is not None:
                matched = matched[: self._limit]
            return SimpleNamespace(data=matched)
        if self.op == "update":
            updated = []
            for r in rows:
                if self._matches(r):
                    r.update(copy.deepcopy(self.payload))
                    updated.append(copy.deepcopy(r))
            return SimpleNamespace(data=updated)
        return SimpleNamespace(data=[])


class _CountingDB:
    def __init__(self, tables: dict[str, list[dict]]):
        self.tables = copy.deepcopy(tables)
        self.queries: list[tuple] = []
        self.fail_bulk_tables: set[str] = set()
        self.fail_tables: set[str] = set()
        self.on_query = None

    def table(self, name: str) -> _CountingQuery:
        return _CountingQuery(self, name)


def _uid(prefix: int, n: int) -> str:
    return f"{prefix:08x}-0000-4000-8000-{n:012d}"


def _build_class_db(count: int = 24) -> tuple[_CountingDB, list[str]]:
    exam_id = _uid(1, 1)
    tables: dict[str, list[dict]] = {
        "mock_exams": [{
            "id": exam_id,
            "exam_mode": "full",
            "speaking_topic_set": None,
            "listening_test_id": "lt-1",
            "reading_test_id": "rt-1",
            "is_open": False,
            "writing_started_at": None,
        }],
        "mock_exam_sittings": [],
        "mock_exam_reviews": [],
        "listening_test_attempts": [],
        "reading_test_attempts": [],
        "writing_feedback_current": [],
        "writing_essays": [],
    }
    sids: list[str] = []
    for i in range(1, count + 1):
        sid = _uid(2, i)
        rid = _uid(3, i)
        la = _uid(4, i)
        ra = _uid(5, i)
        t1 = _uid(6, i * 2 - 1)
        t2 = _uid(6, i * 2)
        sids.append(sid)
        tables["listening_test_attempts"].append({"id": la, "score": 30, "band_estimate": 7.0})
        tables["reading_test_attempts"].append({"id": ra, "score": 28, "band_estimate": 6.5})
        tables["writing_feedback_current"].extend([
            {"essay_id": t1, "overall_band_score": 6.0},
            {"essay_id": t2, "overall_band_score": 6.5},
        ])
        tables["writing_essays"].extend([
            {"id": t1, "status": "reviewed", "deleted_at": None},
            {"id": t2, "status": "reviewed", "deleted_at": None},
        ])
        tables["mock_exam_sittings"].append({
            "id": sid,
            "mock_exam_id": exam_id,
            "assigned_skills": None,
            "writing_not_applicable_at": None,
            "listening_attempt_id": la,
            "reading_attempt_id": ra,
            "essay_task1_id": t1,
            "essay_task2_id": t2,
        })
        tables["mock_exam_reviews"].append({
            "id": rid,
            "sitting_id": sid,
            "status": "claimed",
            "claimed_by": _ADMIN_1,
            "ai_draft": {"listening": 7.0, "reading": 6.5, "writing": 6.5},
            "final_bands": {},
            "per_skill_notes": {},
        })
    return _CountingDB(tables), sids


def _build_mixed_db() -> tuple[_CountingDB, list[str]]:
    exam_lrw = _uid(10, 1)
    exam_full = _uid(10, 2)
    tables: dict[str, list[dict]] = {
        "mock_exams": [
            {
                "id": exam_lrw, "exam_mode": "full", "speaking_topic_set": None,
                "listening_test_id": "lt", "reading_test_id": "rt",
                "is_open": False, "writing_started_at": None,
            },
            {
                "id": exam_full, "exam_mode": "full", "speaking_topic_set": "set-1",
                "listening_test_id": "lt", "reading_test_id": "rt",
                "is_open": False, "writing_started_at": None,
            },
        ],
        "mock_exam_sittings": [],
        "mock_exam_reviews": [],
        "listening_test_attempts": [],
        "reading_test_attempts": [],
        "writing_feedback_current": [],
        "writing_essays": [],
    }
    sids: list[str] = []

    def add_case(n: int, *, exam_id=exam_lrw, status="claimed", owner=_ADMIN_1,
                 l_row=(30, 7.0), r_row=(28, 6.5), t1_band=6.0, t2_band=6.5,
                 t1_status="reviewed", t2_status="reviewed",
                 assigned=None, draft=None, final_bands=None, add_review=True,
                 has_t2=True):
        sid = _uid(20, n)
        la = _uid(24, n) if l_row is not None else None
        ra = _uid(25, n) if r_row is not None else None
        t1 = _uid(26, n * 2 - 1)
        t2 = _uid(26, n * 2) if has_t2 else None
        sids.append(sid)
        if l_row is not None:
            tables["listening_test_attempts"].append({"id": la, "score": l_row[0], "band_estimate": l_row[1]})
        if r_row is not None:
            tables["reading_test_attempts"].append({"id": ra, "score": r_row[0], "band_estimate": r_row[1]})
        if t1_band is not None:
            tables["writing_feedback_current"].append({"essay_id": t1, "overall_band_score": t1_band})
        if t2 and t2_band is not None:
            tables["writing_feedback_current"].append({"essay_id": t2, "overall_band_score": t2_band})
        tables["writing_essays"].append({"id": t1, "status": t1_status, "deleted_at": None})
        if t2:
            tables["writing_essays"].append({"id": t2, "status": t2_status, "deleted_at": None})
        tables["mock_exam_sittings"].append({
            "id": sid, "mock_exam_id": exam_id,
            "assigned_skills": assigned, "writing_not_applicable_at": None,
            "listening_attempt_id": la, "reading_attempt_id": ra,
            "essay_task1_id": t1, "essay_task2_id": t2,
        })
        if add_review:
            tables["mock_exam_reviews"].append({
                "id": _uid(23, n), "sitting_id": sid,
                "status": status, "claimed_by": owner,
                "ai_draft": draft if draft is not None else {"listening": 7.0, "reading": 6.5, "writing": 6.5},
                "final_bands": final_bands or {}, "per_skill_notes": {},
            })

    add_case(1, exam_id=exam_lrw)                                                     # full LRW
    add_case(2, exam_id=exam_full)                                                    # missing Speaking
    add_case(3, l_row=(2, None), draft={"reading": 6.5, "writing": 6.5})             # L unconvertible (blankable)
    add_case(4, has_t2=False, draft={"listening": 7.0, "reading": 6.5})              # W 1 essay (blankable)
    add_case(5, assigned=["writing"], draft={"writing": 6.5})                         # single-skill retake
    add_case(6, status="queued", owner=None)                                          # queued
    add_case(7, owner=_ADMIN_2)                                                       # other admin
    add_case(8, status="released")                                                    # released
    add_case(9, add_review=False)                                                     # no review row
    add_case(10, exam_id=exam_full, draft={"listening": 7.0, "reading": 6.5, "writing": 6.5, "speaking": 7.0})
    add_case(11, t1_status="reviewed", t2_status="graded")                            # blind: unreviewed T2
    return _CountingDB(tables), sids


def _count(db, table, op="select"):
    return sum(1 for t, o, _ in db.queries if t == table and o == op)


def test_24_students_non_blind_read_budget_and_constant_preload(monkeypatch):
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    for count in (24, 40):
        db, sids = _build_class_db(count)
        monkeypatch.setattr(mrw, "supabase_admin", db)
        res = mrw.bulk_save_final_bands(sids, _ADMIN_1)
        assert len(res["saved"]) == count
        assert res["skipped"] == []
        # 6 preloads whatever the class size; the sitting and its Writing approval
        # are read again per student, scores and bands are not.
        per_student = ("mock_exam_reviews", "mock_exam_sittings", "writing_essays")
        assert len([t for t, _, _ in db.queries if t not in per_student]) == 4
        assert _count(db, "mock_exam_sittings") == 1 + count
        assert _count(db, "writing_essays") == 1 + count
        assert _count(db, "mock_exam_reviews") == count
        assert len(db.queries) == 6 + 4 * count   # 102 for 24 students


@pytest.mark.parametrize("blind", [False, True])
def test_essay_reopened_for_grading_mid_batch_is_not_signed_off(monkeypatch, blind):
    """reviewed -> grading after the preload: that student is skipped, the rest are saved."""
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: blind)
    db, sids = _build_class_db(3)
    target = sids[1]

    def reopen(table, op, filters):
        if table == "mock_exam_reviews" and op == "select" and ("eq", "sitting_id", target) in filters:
            essay_id = next(s for s in db.tables["mock_exam_sittings"] if s["id"] == target)["essay_task2_id"]
            next(e for e in db.tables["writing_essays"] if e["id"] == essay_id)["status"] = "grading"

    db.on_query = reopen
    monkeypatch.setattr(mrw, "supabase_admin", db)
    out = mrw.bulk_save_final_bands(sids, _ADMIN_1)

    assert out["saved"] == [s for s in sids if s != target]
    assert [s["sitting_id"] for s in out["skipped"]] == [target]
    assert "Writing chưa duyệt xong" in out["skipped"][0]["reason"]
    review = next(r for r in db.tables["mock_exam_reviews"] if r["sitting_id"] == target)
    assert review["final_bands"] == {} and review["status"] == "claimed"


def _change_before_turn(db, sid, change):
    """Run *change* once, after the preload and before that student's review is read."""
    def hook(table, op, filters):
        if table == "mock_exam_reviews" and op == "select" and ("eq", "sitting_id", sid) in filters:
            db.on_query = None
            change()
    db.on_query = hook


def _row(db, table, row_id):
    return next(r for r in db.tables[table] if r["id"] == row_id)


@pytest.mark.parametrize("blind", [False, True])
@pytest.mark.parametrize("status,saved", [("pending", False), ("reviewed", True)])
def test_essay_handed_in_mid_batch_is_seen(monkeypatch, blind, status, saved):
    """Task 2 is attached after the preload: pending stops the sign-off, reviewed does not."""
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: blind)
    db, sids = _build_class_db(3)
    sitting = _row(db, "mock_exam_sittings", sids[1])
    essay_id, sitting["essay_task2_id"] = sitting["essay_task2_id"], None
    _row(db, "writing_essays", essay_id)["status"] = status
    if not saved:
        db.tables["mock_exam_reviews"][1]["ai_draft"].pop("writing")   # blank Writing would be allowed
    _change_before_turn(db, sids[1], lambda: sitting.update(essay_task2_id=essay_id))
    monkeypatch.setattr(mrw, "supabase_admin", db)
    out = mrw.bulk_save_final_bands(sids, _ADMIN_1)
    assert (sids[1] in out["saved"]) is saved
    assert sids[0] in out["saved"] and sids[2] in out["saved"]
    if saved:
        # Blind trial: the draft band is kept, judged by the essays attached now.
        assert db.tables["mock_exam_reviews"][1]["final_bands"]["writing"] == 6.5
    else:
        assert "Writing chưa duyệt xong" in out["skipped"][0]["reason"]
        assert db.tables["mock_exam_reviews"][1]["status"] == "claimed"


@pytest.mark.parametrize("skill", ["listening", "reading", "writing"])
def test_band_that_appears_mid_batch_is_not_saved_as_blank(monkeypatch, skill):
    """No band at the preload (a blank would be allowed), graded before that student's turn."""
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    db, sids = _build_class_db(3)
    db.tables["mock_exam_reviews"][1]["ai_draft"].pop(skill)
    if skill == "writing":
        for n, essay in enumerate(db.tables["writing_essays"]):
            essay["task_type"] = "task2" if n % 2 else "task1_academic"
        row = db.tables["writing_feedback_current"][3]
        row["overall_band_score"], graded = None, {"overall_band_score": 6.5}
    else:
        row = db.tables[f"{skill}_test_attempts"][1]
        row.update(score=2, band_estimate=None)
        graded = {"score": 30, "band_estimate": 7.0}
    monkeypatch.setattr(mrw, "supabase_admin", db)

    _change_before_turn(db, sids[1], lambda: row.update(graded))
    out = mrw.bulk_save_final_bands(sids, _ADMIN_1)
    assert out["saved"] == [sids[0], sids[2]]
    assert out["skipped"][0]["reason"] == (
        f"Chưa có band tự động cho {skill.capitalize()} — cần mở bài chấm tay.")


def test_24_students_blind_trial_reuses_sittings_map_and_reads_statuses_fresh(monkeypatch):
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: True)
    db, sids = _build_class_db(24)
    # Mark student #2's task2 unreviewed while blind mode is active.
    db.tables["writing_essays"][3]["status"] = "graded"
    monkeypatch.setattr(mrw, "supabase_admin", db)
    res = mrw.bulk_save_final_bands(sids, _ADMIN_1)
    # 1248 refuses unreviewed Writing in bulk save even in blind mode.
    assert len(res["saved"]) == 23
    assert len(res["skipped"]) == 1
    assert res["skipped"][0]["sitting_id"] == sids[1]
    assert "Writing chưa duyệt xong" in res["skipped"][0]["reason"]
    rv1 = next(r for r in db.tables["mock_exam_reviews"] if r["sitting_id"] == sids[0])
    assert rv1["final_bands"]["writing"] == 6.5
    # sittings_by_id was reused in _strip_unreviewed_writing_drafts: one preload, one read per student.
    sitting_reads = sum(1 for t, op, _ in db.queries if t == "mock_exam_sittings" and op == "select")
    assert sitting_reads == 1 + 24
    # writing_essays status lookup remained fresh per student (for saved rows).
    status_reads = sum(1 for t, op, _ in db.queries if t == "writing_essays" and op == "select")
    assert status_reads >= 23
    # Blind mode reads the statuses twice per student: to strip drafts, then to approve.
    assert len(db.queries) <= 175


def test_mixed_scenarios_and_blind_mode_match_exact_results(monkeypatch):
    for blind in (False, True):
        monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda b=blind: b)
        db, sids = _build_mixed_db()
        monkeypatch.setattr(mrw, "supabase_admin", db)
        out = mrw.bulk_save_final_bands(sids, _ADMIN_1)
        by_skip = {item["sitting_id"]: item["reason"] for item in out["skipped"]}

        assert sids[0] in out["saved"]          # full LRW
        assert "Speaking" in by_skip[sids[1]]   # missing speaking
        assert sids[2] in out["saved"]          # L unconvertible (blankable)
        assert sids[3] in out["saved"]          # W 1 essay (blankable)
        assert sids[4] in out["saved"]          # retake writing only
        assert by_skip[sids[5]] == "Chưa nhận — bấm Nhận trước."
        assert by_skip[sids[6]] == "Bài này do admin khác nhận — chỉ người nhận mới chốt band được."
        assert by_skip[sids[7]] == "Đã công bố — kết quả không đổi được nữa."
        assert by_skip[sids[8]] == "Chưa có hồ sơ duyệt."
        assert sids[9] in out["saved"]          # second exam in same call
        # 1248 refuses unreviewed Writing Task 2 in both non-blind and blind mode.
        assert "Writing chưa duyệt xong" in by_skip[sids[10]]


def test_missing_batch_rows_vs_error_semantics(monkeypatch):
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    db = _CountingDB({
        "mock_exams": [],
        "mock_exam_sittings": [],
        "listening_test_attempts": [{"id": "l-noscore", "score": None, "band_estimate": None}],
        "reading_test_attempts": [],
        "writing_feedback_current": [],
    })
    monkeypatch.setattr(mrw, "supabase_admin", db)
    # Missing sitting in batch -> all 4 skills required, nothing unconvertible, writing not derivable.
    assert mrw._required_skills("missing-sid", sittings_by_id={}, exams_by_id={}) == mrw._SKILLS
    assert mrw._unconvertible_skills("missing-sid", sittings_by_id={}) == set()
    assert mrw._writing_band_derivable("missing-sid", sittings_by_id={}) is False

    # Missing attempt row OR score=None -> NOT unconvertible (blankable must NOT include L/R).
    s_map = {"s1": {"id": "s1", "listening_attempt_id": "l-noscore", "reading_attempt_id": "r-missing",
                    "essay_task1_id": "e1", "essay_task2_id": "e2"}}
    blank = mrw._unconvertible_skills(
        "s1",
        sittings_by_id=s_map,
        listening_by_id={"l-noscore": {"id": "l-noscore", "score": None, "band_estimate": None}},
        reading_by_id={},
        essay_bands_by_id={},  # missing essay bands -> writing IS unconvertible
    )
    assert blank == {"writing"}

    # _reviewed_essay_statuses returning None -> fail closed (unreviewed).
    assert mrw._both_tasks_reviewed_from_map("e1", "e2", None) is False
    db.fail_tables.add("writing_essays")
    assert mrw._reviewed_essay_statuses(["e1", "e2"]) is None


@pytest.mark.parametrize("fail_table", [
    "mock_exam_sittings",
    "listening_test_attempts",
    "writing_feedback_current",
])
def test_single_failed_batch_logs_once_and_falls_back_cleanly(monkeypatch, caplog, fail_table):
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    db, sids = _build_mixed_db()
    db.fail_bulk_tables.add(fail_table)
    monkeypatch.setattr(mrw, "supabase_admin", db)

    with caplog.at_level(logging.WARNING, logger=mrw.__name__):
        out = mrw.bulk_save_final_bands(sids, _ADMIN_1)

    preload_warns = [r for r in caplog.records if "preload failed" in r.message]
    assert len(preload_warns) == 1
    assert len(out["saved"]) == 5  # sids 0, 2, 3, 4, 9 (1248 skips sid 10)
    assert len(out["skipped"]) == 6  # sids 1, 5, 6, 7, 8, 10


def test_concurrent_edit_uses_fresh_review_and_rejects_stolen_claim(monkeypatch):
    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    db, sids = _build_class_db(2)
    # Give student 1 a live speaking exam where admin 2 steals the claim before write,
    # and student 0 receives a fresh final_band edit before its review read.
    injected = {"done": False, "stolen": False}

    def hook(table, op, filters):
        if table == "mock_exam_reviews" and op == "select" and not injected["done"]:
            injected["done"] = True
            db.tables["mock_exam_reviews"][0]["final_bands"] = {"listening": 8.5}
        if table == "mock_exam_reviews" and op == "update" and not injected["stolen"]:
            # Steal student 1's claim right before its update runs.
            if any(k == "eq" and c == "id" and str(v) == _uid(3, 2) for k, c, v in filters):
                injected["stolen"] = True
                db.tables["mock_exam_reviews"][1]["claimed_by"] = _ADMIN_2

    db.on_query = hook
    monkeypatch.setattr(mrw, "supabase_admin", db)
    out = mrw.bulk_save_final_bands(sids, _ADMIN_1)
    assert out["saved"] == [sids[0]]
    assert db.tables["mock_exam_reviews"][0]["final_bands"]["listening"] == 8.5
    assert out["skipped"] == [{
        "sitting_id": sids[1],
        "reason": "Bài này do admin khác nhận — chỉ người nhận mới chốt band được.",
    }]


@pytest.mark.parametrize("reading_questions", [40, 13])
def test_raw_score_rule_is_settled_once_per_exam_not_per_student(monkeypatch, reading_questions):
    """The question counts live in mock_exam_service, so its client is counted too."""
    from services import mock_exam_service as mse

    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    db, sids = _build_class_db(24)
    db.tables["reading_tests"] = [{"id": "rt-1", "total_questions": reading_questions}]
    db.tables["listening_content"] = [{"id": "lc-1", "test_id": "lt-1"}]
    db.tables["listening_exercises"] = [{"content_id": "lc-1", "payload": {}}]
    monkeypatch.setattr("services.listening_test_grader.collect_answer_key",
                        lambda _rows: {n: "x" for n in range(1, 41)})
    monkeypatch.setattr("services.listening_test_grader.grade_attempt", lambda _a, key: {"max_score": len(key)})
    monkeypatch.setattr(mrw, "supabase_admin", db)
    monkeypatch.setattr(mse, "supabase_admin", db)
    res = mrw.bulk_save_final_bands(sids, _ADMIN_1)
    assert len(res["saved"]) == 24, res["skipped"][:1]
    counts = {t: sum(1 for q, _, _ in db.queries if q == t)
              for t in ("mock_exams", "mock_exam_sittings", "reading_tests", "listening_content", "listening_exercises")}
    assert counts.pop("mock_exam_sittings") == 1 + 24
    assert set(counts.values()) == {1}, counts
    finals = [r["final_bands"] for r in db.tables["mock_exam_reviews"]]
    # A 13-question paper is not on the band table: both papers report raw scores.
    assert all((f.get("reading") is None) == (reading_questions == 13) for f in finals)
    assert all((f.get("listening") is None) == (reading_questions == 13) for f in finals)


def test_unreadable_question_count_is_asked_again_per_student(monkeypatch):
    from services import mock_exam_service as mse

    monkeypatch.setattr(essay_service, "is_mock_blind_trial_active", lambda: False)
    db, sids = _build_class_db(3)
    db.tables["reading_tests"] = [{"id": "rt-1", "total_questions": 13}]
    monkeypatch.setattr(mse, "_listening_total_questions", lambda _tid, **_k: 40)
    failed = []

    def fail_first(table, _op, _filters):
        if table == "reading_tests" and not failed:
            failed.append(1)
            raise RuntimeError("boom")

    db.on_query = fail_first
    monkeypatch.setattr(mrw, "supabase_admin", db)
    monkeypatch.setattr(mse, "supabase_admin", db)
    res = mrw.bulk_save_final_bands(sids, _ADMIN_1)
    assert len(res["saved"]) == 3 and failed
    assert all(r["final_bands"].get("reading") is None for r in db.tables["mock_exam_reviews"])
