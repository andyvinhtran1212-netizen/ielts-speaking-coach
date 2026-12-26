"""Tests for 1160 / D-1518 PR 1 Commit 2: remove silent 1,000-row PostgREST caps.

Uses a capped fake PostgREST DB that enforces the REAL 1,000-row ceiling per
`.execute()` call (even when `.limit(10_000)` or `.range(0, 9999)` is passed)
AND shuffles rows before applying `.order(...)` clauses so missing tie-breakers
or missing pagination immediately fail.
"""
from __future__ import annotations

import asyncio
from datetime import datetime, timezone
import random
from types import SimpleNamespace

from fastapi import HTTPException
import pytest

from routers.admin import ai_usage as ai_usage_router
from services import grammar_diagnostic_service as gds
from services import mock_correction_service as mcs
from services.quiz_service import _common as quiz_common
from services.quiz_service import sentence_lab


def _run(coro):
    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(coro)
    finally:
        loop.close()


class _CappedShuffleQuery:
    POSTGREST_CAP = 1000

    def __init__(self, table_name: str, db: _CappedShuffleDB):
        self._table = table_name
        self._db = db
        self._eqs: list[tuple[str, object]] = []
        self._ins: list[tuple[str, set[object]]] = []
        self._gtes: list[tuple[str, object]] = []
        self._orders: list[tuple[str, bool]] = []
        self._range: tuple[int, int] | None = None
        self._limit: int | None = None
        self._count_exact = False
        self._update_payload: dict | None = None

    def select(self, *_args, **kwargs):
        self._count_exact = kwargs.get("count") == "exact"
        return self

    def update(self, payload: dict):
        self._update_payload = dict(payload)
        return self

    def eq(self, col, val):
        self._eqs.append((col, val))
        return self

    def in_(self, col, vals):
        self._ins.append((col, set(vals)))
        return self

    def gte(self, col, val):
        self._gtes.append((col, val))
        return self

    def order(self, col, *, desc: bool = False, nullsfirst: bool = False):
        self._orders.append((col, bool(desc)))
        return self

    def range(self, start: int, end: int):
        self._range = (start, end)
        return self

    def limit(self, n: int):
        self._limit = n
        return self

    def execute(self):
        rows = [dict(r) for r in self._db.tables.get(self._table, [])]
        for col, val in self._eqs:
            rows = [r for r in rows if r.get(col) == val]
        for col, vals in self._ins:
            rows = [r for r in rows if r.get(col) in vals]
        for col, val in self._gtes:
            rows = [r for r in rows if r.get(col) is not None and r.get(col) >= val]

        if self._update_payload is not None:
            matched_ids = {r.get("id") for r in rows}
            updated = []
            for row in self._db.tables.get(self._table, []):
                if row.get("id") in matched_ids:
                    row.update(self._update_payload)
                    updated.append(dict(row))
            return SimpleNamespace(data=updated, count=len(updated))

        total = len(rows)
        self._db.rng.shuffle(rows)
        for col, desc in reversed(self._orders):
            rows.sort(key=lambda r: (r.get(col) is None, r.get(col) or ""), reverse=desc)

        if self._range is not None:
            lo, hi = self._range
            window = min(hi - lo + 1, self.POSTGREST_CAP)
            rows = rows[lo:lo + window]
        elif self._limit is not None:
            rows = rows[:min(self._limit, self.POSTGREST_CAP)]
        else:
            rows = rows[:self.POSTGREST_CAP]
        return SimpleNamespace(data=rows, count=total if self._count_exact else None)


class _CappedShuffleDB:
    def __init__(self, tables: dict[str, list[dict]], seed: int = 1160):
        self.tables = tables
        self.rng = random.Random(seed)

    def table(self, name: str) -> _CappedShuffleQuery:
        return _CappedShuffleQuery(name, self)


@pytest.mark.parametrize("total_rows", [1001, 2500])
def test_grammar_diagnostic_reads_all_exposure_history_past_1000(monkeypatch, total_rows):
    """The very last exposure item past 1,000/2,500 must still exclude that item."""
    items = [
        {
            "item_id": f"item-{i:05d}",
            "attribute_id": "M01",
            "stimulus_family": f"fam-{i:05d}",
            "parallel_set_id": None,
            "phase_allowed": ["BASELINE"],
            "difficulty": 1,
            "process": "P1",
            "prompt": f"Q{i}",
            "options": [{"key": "A", "text": "a"}],
            "correct_key": "A",
        }
        for i in range(total_rows)
    ]
    exposures = [
        {
            "id": f"exp-{i:05d}",
            "user_id": "u-1",
            "item_id": f"item-{i:05d}",
            "stimulus_family": f"fam-{i:05d}",
            "parallel_set_id": None,
        }
        for i in range(total_rows)
    ]
    db = _CappedShuffleDB({
        "grammar_exposure_events": exposures,
        "grammar_diagnostic_sessions": [{"id": "gs-1", "user_id": "u-1", "status": "in_progress"}],
    })
    session = {
        "id": "gs-1",
        "user_id": "u-1",
        "release_id": "rel-1",
        "status": "in_progress",
        "test_length": "QUICK",
        "objective_limit": 18,
        "current_phase": "BASELINE",
    }
    monkeypatch.setattr(gds, "supabase_admin", db)
    monkeypatch.setattr(gds, "_session", lambda *_a, **_k: session)
    monkeypatch.setattr(gds, "_require_session_accepting", lambda *_a, **_k: None)
    monkeypatch.setattr(gds, "_release_by_id", lambda *_a, **_k: {"id": "rel-1"})
    monkeypatch.setattr(gds, "_content", lambda *_a, **_k: {"items": items, "by_id": {i["item_id"]: i for i in items}})
    monkeypatch.setattr(gds, "_responses", lambda *_a, **_k: [])
    monkeypatch.setattr(gds, "_exposures", lambda *_a, **_k: [])
    monkeypatch.setattr(gds, "_practice_exposure", lambda *_a, **_k: {"item_ids": set(), "stimulus_families": set(), "parallel_set_ids": set()})
    monkeypatch.setattr(gds, "_eligible", lambda *_a, **_k: True)
    monkeypatch.setattr(gds, "_selection_attribute", lambda *_a, **_k: ["M01"])

    # Since ALL total_rows items are already in exposure history, next_item MUST exhaust (409),
    # proving item-(total_rows-1) past the 1,000-row cap was NOT missed.
    with pytest.raises(HTTPException) as exc_info:
        gds.next_item("u-1", "gs-1")
    assert exc_info.value.status_code == 409
    assert exc_info.value.detail["error_code"] == "diagnostic_exhausted"


def test_grammar_diagnostic_raises_503_when_exposure_exceeds_safety_cap(monkeypatch):
    # Use a lightweight fake that returns full 1,000-row pages without allocating 20k dicts twice.
    class _InfiniteExposuresDB:
        def table(self, name):
            if name == "grammar_diagnostic_sessions":
                return _CappedShuffleQuery(name, _CappedShuffleDB({}))
            class _Q:
                def select(self, *_a, **_k): return self
                def eq(self, *_a, **_k): return self
                def order(self, *_a, **_k): return self
                def range(self, lo, hi):
                    self._lo = lo
                    return self
                def execute(self):
                    return SimpleNamespace(data=[
                        {"id": f"e-{self._lo + i:06d}", "item_id": f"i-{i}", "stimulus_family": "f", "parallel_set_id": None}
                        for i in range(1000)
                    ])
            return _Q()

    session = {
        "id": "gs-1",
        "user_id": "u-1",
        "release_id": "rel-1",
        "status": "in_progress",
        "test_length": "QUICK",
        "objective_limit": 18,
        "current_phase": "BASELINE",
    }
    monkeypatch.setattr(gds, "supabase_admin", _InfiniteExposuresDB())
    monkeypatch.setattr(gds, "_session", lambda *_a, **_k: session)
    monkeypatch.setattr(gds, "_require_session_accepting", lambda *_a, **_k: None)
    monkeypatch.setattr(gds, "_release_by_id", lambda *_a, **_k: {"id": "rel-1"})
    monkeypatch.setattr(gds, "_content", lambda *_a, **_k: {"items": [], "by_id": {}})
    monkeypatch.setattr(gds, "_responses", lambda *_a, **_k: [])
    monkeypatch.setattr(gds, "_exposures", lambda *_a, **_k: [])
    monkeypatch.setattr(gds, "_practice_exposure", lambda *_a, **_k: {"item_ids": set(), "stimulus_families": set(), "parallel_set_ids": set()})

    with pytest.raises(HTTPException) as exc_info:
        gds.next_item("u-1", "gs-1")
    assert exc_info.value.status_code == 503
    assert exc_info.value.detail["error_code"] == "exposure_history_unavailable"


@pytest.mark.parametrize("total_rows", [1001, 2500])
def test_course_live_required_sections_reads_past_1000(monkeypatch, total_rows):
    questions = [
        {
            "id": f"q-{i:05d}",
            "bank_id": "bank-1",
            "type": "writing" if i == total_rows - 1 else "mcq",
            "counts_toward_mastery": True,
        }
        for i in range(total_rows)
    ]
    db = _CappedShuffleDB({
        "quiz_banks": [{"id": "bank-1", "meta": {}}],
        "quiz_questions": questions,
        "course_pronunciation_sets": [],
    })
    monkeypatch.setattr(quiz_common, "supabase_admin", db)
    required = quiz_common._course_live_required_sections("bank-1")
    assert required == ["quiz", "writing"]


def test_course_live_required_sections_raises_500_past_safety_cap(monkeypatch):
    class _OverflowDB:
        def table(self, name):
            if name != "quiz_questions":
                return _CappedShuffleDB({"quiz_banks": [{"id": "bank-1", "meta": {}}]}).table(name)
            class _Q:
                def select(self, *_a, **_k): return self
                def eq(self, *_a, **_k): return self
                def order(self, *_a, **_k): return self
                def range(self, lo, hi):
                    self._lo = lo
                    return self
                def execute(self):
                    return SimpleNamespace(data=[
                        {"id": f"q-{self._lo + i:06d}", "type": "mcq", "counts_toward_mastery": True}
                        for i in range(1000)
                    ])
            return _Q()

    monkeypatch.setattr(quiz_common, "supabase_admin", _OverflowDB())
    with pytest.raises(HTTPException) as exc_info:
        quiz_common._course_live_required_sections("bank-1")
    assert exc_info.value.status_code == 500


@pytest.mark.parametrize("total_rows", [1001, 2500])
def test_course_verdict_reads_all_quiz_questions_past_1000(monkeypatch, total_rows):
    """Verify course_verdict reads past 1,000 quiz_questions (the last question is graded)."""
    questions = [
        {
            "id": f"q-{i:05d}",
            "qid": f"qid-{i:05d}",
            "bank_id": "bank-1",
            "answer": "A",
            "type": "mcq",
            "counts_toward_mastery": True,
        }
        for i in range(total_rows)
    ]
    db = _CappedShuffleDB({
        "quiz_sessions": [{
            "id": "qs-1",
            "user_id": "u-1",
            "bank_id": "bank-1",
            "class_assignment_item_id": "item-1",
            "kind": "run",
            "ended_by": "completed",
            "created_at": "2026-12-20T00:00:00+00:00",
            "ended_at": "2026-12-20T00:10:00+00:00",
            "duration_sec": 600,
        }],
        "class_assignments": [{
            "id": "asg-1",
            "cohort_id": "coh-1",
            "content_id": "bank-1",
            "status": "published",
            "pass_pct": 80,
            "course_config": {},
        }],
        "class_assignment_items": [{
            "id": "item-1",
            "assignment_id": "asg-1",
            "passed_at": None,
            "submitted_at": None,
            "mastery": {"attempts": []},
            "score": None,
            "updated_at": "2026-12-20T00:00:00+00:00",
            "opened_at": None,
            "timed_limit_minutes": None,
            "timed_expires_at": None,
        }],
        "quiz_questions": questions,
        "quiz_attempts": [{
            "session_id": "qs-1",
            "qid": f"qid-{total_rows - 1:05d}",
            "answer_given": "A",
            "created_at": "2026-12-20T00:05:00+00:00",
        }],
    })
    monkeypatch.setattr(sentence_lab, "supabase_admin", db)
    monkeypatch.setattr(
        sentence_lab,
        "_assignment_item_for",
        lambda *_a, **_k: {
            "id": "item-1",
            "assignment_id": "asg-1",
            "content_id": "bank-1",
            "passed_at": None,
            "mastery": {"attempts": []},
        },
    )
    monkeypatch.setattr(sentence_lab, "mastery_config", lambda *_a, **_k: {"pass_pct": 80, "max_attempts": 3})
    monkeypatch.setattr(sentence_lab, "course_completion_mode", lambda *_a, **_k: "best_of")
    monkeypatch.setattr(sentence_lab, "assignment_timer_state", lambda *_a, **_k: {"is_timed": False, "invalid": False})
    monkeypatch.setattr(sentence_lab, "_course_rows_for_attempt", lambda *_a, **_k: ([], []))
    monkeypatch.setattr(sentence_lab, "_course_section_weights", lambda *_a, **_k: {"quiz": 1.0})
    monkeypatch.setattr(sentence_lab, "mark_item_submitted", lambda *_a, **_k: None)

    # With 1 saved attempt (qid-(total_rows-1)), the missing-question count proves
    # ALL total_rows questions past the 1,000-row PostgREST cap were loaded.
    with pytest.raises(HTTPException) as exc_info:
        sentence_lab.course_verdict(
            user_id="u-1",
            bank_id="bank-1",
            session_ids=["qs-1"],
        )
    assert exc_info.value.status_code == 422
    assert f"thiếu {total_rows - 1} câu" in str(exc_info.value.detail)


def test_course_verdict_raises_500_when_questions_exceed_safety_cap(monkeypatch):
    class _OverflowDB:
        def table(self, name):
            if name == "quiz_questions":
                class _Q:
                    def select(self, *_a, **_k): return self
                    def eq(self, *_a, **_k): return self
                    def order(self, *_a, **_k): return self
                    def range(self, lo, hi):
                        self._lo = lo
                        return self
                    def execute(self):
                        return SimpleNamespace(data=[
                            {"id": f"q-{self._lo + i:06d}", "qid": f"qid-{self._lo + i:06d}", "answer": "A", "type": "mcq", "counts_toward_mastery": True}
                            for i in range(1000)
                        ])
                return _Q()
            base = _CappedShuffleDB({
                "quiz_sessions": [{"id": "qs-1", "user_id": "u-1", "bank_id": "bank-1", "class_assignment_item_id": "item-1", "kind": "run", "ended_by": "completed"}],
                "class_assignments": [{"id": "asg-1", "cohort_id": "coh-1", "content_id": "bank-1", "status": "published", "pass_pct": 80, "course_config": {}}],
                "class_assignment_items": [{"id": "item-1", "assignment_id": "asg-1", "passed_at": None, "submitted_at": None, "mastery": {"attempts": []}, "score": None, "updated_at": "2026-12-20T00:00:00+00:00"}],
            })
            return base.table(name)

    monkeypatch.setattr(sentence_lab, "supabase_admin", _OverflowDB())
    monkeypatch.setattr(
        sentence_lab,
        "_assignment_item_for",
        lambda *_a, **_k: {"id": "item-1", "assignment_id": "asg-1", "content_id": "bank-1", "passed_at": None, "mastery": {"attempts": []}},
    )
    monkeypatch.setattr(sentence_lab, "mastery_config", lambda *_a, **_k: {"pass_pct": 80, "max_attempts": 3})
    monkeypatch.setattr(sentence_lab, "course_completion_mode", lambda *_a, **_k: "best_of")

    with pytest.raises(HTTPException) as exc_info:
        sentence_lab.course_verdict(user_id="u-1", bank_id="bank-1", session_ids=["qs-1"])
    assert exc_info.value.status_code == 500


@pytest.mark.parametrize("total_rows,expected_calls,expected_truncated", [
    (1001, 1001, False),
    (2500, 2500, False),
    (10001, 10000, True),
])
def test_admin_ai_usage_pages_past_1000_and_keeps_10000_cap_flag(
    monkeypatch, total_rows, expected_calls, expected_truncated
):
    ts = "2026-12-20T00:00:00+00:00"
    logs = [
        {
            "id": f"log-{i:05d}",
            "user_id": "u-1",
            "service": "gemini",
            "model": "m",
            "cost_usd_est": 0.001,
            "cost_source": "exact",
            "status": "success",
            "feature": "speaking_grading",
            "created_at": ts,
        }
        for i in range(total_rows)
    ]
    db = _CappedShuffleDB({
        "ai_usage_logs": logs,
        "writing_feedback": [],
        "users": [{"id": "u-1", "email": "s@local", "display_name": "S"}],
    })

    async def _admin(_auth):
        return {"id": "admin", "role": "admin"}

    monkeypatch.setattr(ai_usage_router, "supabase_admin", db)
    monkeypatch.setattr(ai_usage_router, "require_admin", _admin)

    resp = _run(ai_usage_router.get_ai_usage(days=None, authorization="Bearer tok"))
    assert resp["overall"]["calls"] == expected_calls
    assert resp["meta"]["ledger_truncated"] is expected_truncated
    assert resp["meta"]["ledger_returned_rows"] == expected_calls
    assert resp["meta"]["ledger_total_matching_rows"] == total_rows


@pytest.mark.parametrize("total_rows,expected_observed,expected_truncated", [
    (1001, 1001, False),
    (2500, 2500, False),
    (5001, 5000, True),
])
def test_mock_correction_admin_summary_detects_truncation_past_1000_and_5000(
    monkeypatch, total_rows, expected_observed, expected_truncated
):
    ts = "2026-12-20T00:00:00+00:00"
    attempts = [
        {
            "id": f"mia-{i:05d}",
            "learner_id": "u-1",
            "skill": "reading",
            "is_correct": True,
            "revision_count": 0,
            "post_test_confidence": 3,
            "pre_reveal_self_attribution": [],
            "submitted_at": ts,
        }
        for i in range(total_rows)
    ]
    db = _CappedShuffleDB({
        "mock_item_attempts": attempts,
        "mock_correction_sessions": [],
    })
    monkeypatch.setattr(mcs, "supabase_admin", db)
    monkeypatch.setattr(mcs, "_rows_by_ids", lambda *_a, **_k: [])

    out = mcs.admin_performance_summary()
    assert out["summary"]["observed_items"] == expected_observed
    assert out["truncated"] is expected_truncated
