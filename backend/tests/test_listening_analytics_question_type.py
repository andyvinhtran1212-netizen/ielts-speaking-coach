"""LIS-QTYPE-WEAK-1 (backlog 351): `GET /api/listening/analytics` returns
``by_question_type``, the learner's accuracy per question type across tests.

TESTPOLICY-0057: behaviour through the route with the in-memory fake of
test_listening_analytics_vn_day (it really applies ``.in_``/``.is_``), plus the
pure helpers of services/listening_question_type_stats.
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone

from routers import listening as listening_router
from services import listening_drill_import
from services import listening_question_type_stats as stats
from test_listening_analytics_vn_day import _freeze_clock, _patch_env

NOW = datetime(2026, 12, 20, 8, 0, tzinfo=timezone.utc)


def _iso(days_ago: float) -> str:
    return (NOW - timedelta(days=days_ago)).isoformat().replace("+00:00", "Z")


EDITED_LONG_AGO = _iso(60)


def _exercises(content_id: str, *, form_kind: str = "form_completion",
               updated_at: str = EDITED_LONG_AGO) -> list[dict]:
    """q1-4 form gaps (template_kind), q5-6 MCQ (variant only), q7 open rubric."""
    return [
        {"id": f"{content_id}-a", "content_id": content_id, "updated_at": updated_at, "payload": {
            "variant": "dictation_gap_fill", "template_kind": form_kind,
            "questions": [{"q_num": n} for n in (1, 2, 3, 4)]}},
        {"id": f"{content_id}-b", "content_id": content_id, "updated_at": updated_at, "payload": {
            "variant": "mcq_3option", "questions": [{"q_num": 5}, {"q_num": 6}]}},
        {"id": f"{content_id}-c", "content_id": content_id, "updated_at": updated_at, "payload": {
            "variant": "dictation_short_answer",
            "questions": [{"q_num": 7, "response_type": "open_rubric"}]}},
    ]


def _details(form_right: int, mcq_right: int = 2) -> list[dict]:
    rows = [{"q_num": n, "correct": n <= form_right} for n in (1, 2, 3, 4)]
    rows += [{"q_num": n, "correct": (n - 4) <= mcq_right} for n in (5, 6)]
    rows.append({"q_num": 7, "correct": False})                      # open rubric: never counted
    rows.append({"q_num": 4, "correct": None, "self_check": True})   # self check: never counted
    return rows


def _attempt(idx, test_id, days_ago, details, **extra):
    score = sum(1 for row in details if row.get("correct") is True)
    return {"id": f"att-{idx}", "user_id": "user-1", "test_id": test_id, "status": "submitted",
            "score": score, "grading_details": details, "created_at": _iso(days_ago),
            "submitted_at": _iso(days_ago), "scoring_policy": "diagnostic", **extra}


def _db(attempts, *, tests=("t1", "t2", "t3"), extra_tests=(), drop_content=()):
    test_rows = [{"id": t, "test_id": t.upper(), "title": t, "test_type": "full"} for t in tests]
    test_rows += list(extra_tests)
    content, exercises = [], []
    for row in test_rows:
        if row["id"] in drop_content:
            continue
        content.append({"id": f"c-{row['id']}", "test_id": row["id"]})
        exercises += _exercises(f"c-{row['id']}")
    return {"listening_tests": test_rows, "listening_test_attempts": attempts,
            "listening_content": content, "listening_exercises": exercises}


def _run(monkeypatch, canned, time_range="30d"):
    _freeze_clock(monkeypatch, NOW)
    _patch_env(monkeypatch, canned)
    return asyncio.run(listening_router.get_listening_analytics(
        time_range=time_range, authorization="Bearer u1"))["by_question_type"]


def _base_attempts():
    # 3 tests: form 2 + 2 + 1 = 5 of 12 right; MCQ 2 + 1 + 1 = 4 of 6 right.
    return [_attempt(1, "t1", 1, _details(2, 2)), _attempt(2, "t2", 2, _details(2, 1)),
            _attempt(3, "t3", 3, _details(1, 1))]


def test_weak_type_needs_ten_questions_on_three_tests(monkeypatch):
    block = _run(monkeypatch, _db(_base_attempts()))
    items = {item["type"]: item for item in block["items"]}

    assert set(items) == {"form_completion", "mcq_3option"}   # open_rubric never listed
    form = items["form_completion"]
    assert (form["questions"], form["correct"], form["tests"]) == (12, 5, 3)   # self-check row left out
    assert form["accuracy"] == 0.4167
    assert form["enough_data"] is True and form["weak"] is True
    assert form["practice_skill"] == "form"

    mcq = items["mcq_3option"]
    assert (mcq["questions"], mcq["tests"]) == (6, 3)
    assert mcq["enough_data"] is False and mcq["weak"] is False
    assert mcq["practice_skill"] is None   # a link is a recommendation: weak types only
    assert form["tentative_questions"] == 0 and block["tentative_questions"] == 0

    assert block["attempts_used"] == 3 and block["degraded"] is False
    assert [item["type"] for item in block["items"]] == ["form_completion", "mcq_3option"]


def test_report_only_practice_and_retries_are_left_out(monkeypatch):
    attempts = _base_attempts() + [
        _attempt(4, "t4", 1, _details(0, 0), scoring_policy="report_only"),
        _attempt(5, "t5", 1, _details(0, 0)),                 # quick-practice test
        _attempt(6, "t1", 0.5, _details(0, 0)),               # retry of t1: not the first submission
    ]
    extra = [{"id": "t4", "test_id": "T4", "title": "t4", "test_type": "full"},
             {"id": "t5", "test_id": "T5", "title": "t5", "test_type": "practice"}]
    block = _run(monkeypatch, _db(attempts, extra_tests=extra))
    form = {item["type"]: item for item in block["items"]}["form_completion"]
    assert (form["questions"], form["correct"], form["tests"]) == (12, 5, 3)
    assert block["attempts_used"] == 3


def test_three_attempts_on_one_test_never_flag_a_type(monkeypatch):
    attempts = [_attempt(1, "t1", 3, _details(0, 0)), _attempt(2, "t1", 2, _details(0, 0)),
                _attempt(3, "t1", 1, _details(0, 0))]
    block = _run(monkeypatch, _db(attempts))
    form = {item["type"]: item for item in block["items"]}["form_completion"]
    assert (form["questions"], form["tests"]) == (4, 1)
    assert form["weak"] is False and block["attempts_used"] == 1


def test_a_sealed_mock_attempt_changes_nothing(monkeypatch):
    before = _run(monkeypatch, _db(_base_attempts()))
    mock = _attempt(9, "t1", 0.1, _details(0, 0), sitting_id="sitting-sealed")
    early_mock = _attempt(10, "t2", 5, _details(4, 2), sitting_id="sitting-released")
    after = _run(monkeypatch, _db(_base_attempts() + [mock, early_mock]))
    assert after == before


def test_content_edited_after_submission_never_earns_a_weak_label_or_drill(monkeypatch):
    """HOLD on #3431: after the attempts, t1-t3 are edited so q1-4 become a map
    task. The saved rows carry no type, so those answers must not be counted as
    map questions behind "Hay sai" or a practice link."""
    canned = _db(_base_attempts())
    canned["listening_exercises"] = []
    for test in ("t1", "t2", "t3"):
        canned["listening_exercises"] += _exercises(f"c-{test}", form_kind="plan_label", updated_at=_iso(0.01))
    block = _run(monkeypatch, canned)
    items = {item["type"]: item for item in block["items"]}

    assert "form_completion" not in items
    plan = items["plan_label"]
    assert (plan["questions"], plan["tentative_questions"]) == (0, 12)
    assert plan["accuracy"] is None and plan["weak"] is False and plan["practice_skill"] is None
    assert block["tentative_questions"] == 18   # 12 map/form + 6 MCQ rows from edited blocks
    assert not any(item["weak"] or item["practice_skill"] for item in block["items"])


def test_only_the_edited_block_turns_tentative(monkeypatch):
    canned = _db(_base_attempts())
    for row in canned["listening_exercises"]:
        if row["id"].endswith("-b"):   # the MCQ block of every test is edited later
            row["updated_at"] = _iso(0.01)
    block = _run(monkeypatch, canned)
    items = {item["type"]: item for item in block["items"]}
    assert items["form_completion"]["weak"] is True
    assert items["form_completion"]["practice_skill"] == "form"
    assert (items["mcq_3option"]["questions"], items["mcq_3option"]["tentative_questions"]) == (0, 6)


def test_frozen_paper_uses_the_attempts_snapshot(monkeypatch):
    attempt = _attempt(1, "t1", 1, _details(0, 0), paper_revision=3)
    canned = _db([attempt])
    canned["mock_paper_attempt_snapshots"] = [{
        "skill": "listening", "attempt_id": "att-1", "paper_id": "t1", "paper_revision": 3,
        "paper_row": {"id": "t1"}, "source_rows": [],
        "marking_rows": [{"payload": {"template_kind": "matching",
                                      "questions": [{"q_num": n} for n in range(1, 7)]}}],
    }]
    block = _run(monkeypatch, canned)
    items = {item["type"]: item for item in block["items"]}
    # The current content says form/MCQ; the snapshot of this attempt says matching.
    assert set(items) == {"matching"}
    # A snapshot is what the learner answered: certain, even if content changed later.
    assert items["matching"]["questions"] == 6 and items["matching"]["tentative_questions"] == 0


def test_unreadable_test_content_degrades_without_failing(monkeypatch):
    canned = _db(_base_attempts(), drop_content=("t3",))
    canned["mock_paper_attempt_snapshots"] = []
    canned["listening_test_attempts"].append(_attempt(8, "t4", 1, _details(4, 2), paper_revision=2))
    canned["listening_tests"].append({"id": "t4", "test_id": "T4", "title": "t4", "test_type": "full"})
    block = _run(monkeypatch, canned)
    form = {item["type"]: item for item in block["items"]}["form_completion"]
    # t3 lost its content and t4 its snapshot: both skipped, t1 + t2 still counted.
    assert (form["questions"], form["tests"]) == (8, 2)
    assert block["degraded"] is True and block["attempts_used"] == 2


def test_window_is_thirty_days_and_thirty_attempts(monkeypatch):
    tests = [f"t{n}" for n in range(1, 36)]
    attempts = [_attempt(n, f"t{n}", n * 0.5, _details(4, 2)) for n in range(1, 36)]
    attempts.append(_attempt(99, "t1", 40, _details(0, 0)))   # older first submission of t1
    block = _run(monkeypatch, _db(attempts, tests=tests), time_range="all")
    assert block["window_days"] == 30
    # t1's first submission is 40 days old, so t1 drops out; 34 remain, capped at 30.
    assert block["attempts_used"] == 30
    form = {item["type"]: item for item in block["items"]}["form_completion"]
    assert form["tests"] == 30 and form["accuracy"] == 1.0

    short = _run(monkeypatch, _db(attempts, tests=tests), time_range="7d")
    assert short["window_days"] == 7
    # The 7-day query never reads the 40-day-old t1 attempt: t1..t14 count.
    assert short["attempts_used"] == 14


def test_response_lists_the_block_even_without_attempts(monkeypatch):
    block = _run(monkeypatch, _db([]))
    assert block["items"] == [] and block["attempts_used"] == 0 and block["degraded"] is False
    assert (block["min_questions"], block["min_tests"], block["weak_below"]) == (10, 3, 0.6)
    json.dumps(block)


# ── Pure helpers ───────────────────────────────────────────────────────────


def test_drill_map_points_only_at_real_skill_keys():
    skill_keys = set(listening_drill_import._RENDER_TO_SKILL.values())
    assert set(stats.DRILL_SKILL_BY_TYPE.values()) <= skill_keys
    # Every drill renders through a template_kind that maps back to its own skill.
    for render, marker in listening_drill_import._RENDER_TO_MARKER.items():
        from services.listening_convert import _MARKER_TO_TYPE
        _variant, template_kind = _MARKER_TO_TYPE[marker]
        assert stats.drill_skill_for(template_kind) == listening_drill_import._RENDER_TO_SKILL[render]


def test_ambiguous_or_unknown_types_get_no_practice_link():
    assert stats.drill_skill_for("dictation_gap_fill") is None
    assert stats.drill_skill_for("multi_gap_completion") is None
    assert stats.drill_skill_for("something_new") is None
    assert stats.drill_skill_for(None) is None


def test_type_order_is_response_type_then_template_kind_then_variant():
    rows = [
        {"payload": {"variant": "dictation_gap_fill", "template_kind": "table_completion",
                     "questions": [{"q_num": 1}, {"q_num": 2, "response_type": "single_choice"}]}},
        {"payload": {"variant": "matching", "questions": [{"q_num": 3}, {"q_num": "4"}]}},
        {"payload": {"questions": [{"q_num": 5}]}},
    ]
    assert stats.question_types_from_exercises(rows) == {
        1: "table_completion", 2: "mcq_3option", 3: "matching"}


def test_aliases_fold_into_one_type():
    rows = [{"payload": {"variant": "dictation_short_answer", "questions": [{"q_num": 1}]}},
            {"payload": {"template_kind": "short_answer", "questions": [{"q_num": 2}]}},
            {"payload": {"variant": "mcq_letter_label", "questions": [{"q_num": 3}]}},
            {"payload": {"questions": [{"q_num": 4, "response_type": "map_label"}]}}]
    assert stats.question_types_from_exercises(rows) == {
        1: "short_answer", 2: "short_answer", 3: "plan_label", 4: "plan_label"}
    assert set(stats.TYPE_ALIASES.values()) <= set(stats.DRILL_SKILL_BY_TYPE)


def test_at_most_eight_types_weakest_first():
    attempts = []
    for test in ("a", "b", "c"):
        details, types = [], {}
        q = 0
        for index in range(10):
            for answer in range(4):
                q += 1
                types[q] = f"type_{index}"
                details.append({"q_num": q, "correct": answer < (index % 5)})
        attempts.append({"test_id": test, "grading_details": details, "types": types})
    items = stats.aggregate_question_types(attempts)
    assert len(items) == 8
    accuracies = [item["accuracy"] for item in items]
    assert accuracies == sorted(accuracies)
    assert items[0]["weak"] is True and items[-1]["weak"] is False


def test_unscored_and_technical_rows_are_not_graded():
    assert stats.is_graded_row({"q_num": 1, "correct": True})
    assert stats.is_graded_row({"q_num": 1, "correct": False})
    assert not stats.is_graded_row({"q_num": 1, "correct": None})
    assert not stats.is_graded_row({"q_num": 1, "correct": False, "self_check": True})
    assert not stats.is_graded_row({"q_num": 1, "correct": False, "state": "unscored"})
    assert not stats.is_graded_row({"q_num": 1, "correct": False, "state": "technical_error"})


# ── Latency fix after #3431 (staging warm GET +~400 ms) ──────────────────────

def _queries(monkeypatch, canned):
    from test_listening_analytics_vn_day import _FakeSupabaseAdmin
    seen: list = []
    real_table = _FakeSupabaseAdmin.table

    def table(self, name):
        query = real_table(self, name)
        seen.append((name, query))
        return query

    monkeypatch.setattr(_FakeSupabaseAdmin, "table", table)
    return _run(monkeypatch, canned), seen


def test_exercise_read_takes_only_the_type_fields_not_the_whole_payload(monkeypatch):
    canned = _db(_base_attempts())
    for row in canned["listening_exercises"]:
        row["payload"]["transcript"] = "x" * 50_000          # what the block must not pull
    block, seen = _queries(monkeypatch, canned)
    exercise_queries = [q for name, q in seen if name == "listening_exercises"]
    assert len(exercise_queries) == 1
    columns = [c.strip() for c in exercise_queries[0].columns.split(",")]
    assert "payload" not in columns                          # whole JSON column never selected
    assert not any("transcript" in c for c in columns)
    # Same answer as reading the full payload.
    form = {item["type"]: item for item in block["items"]}["form_completion"]
    assert (form["questions"], form["correct"], form["tests"]) == (12, 5, 3)


def test_pinned_attempts_share_one_snapshot_query_without_source_rows(monkeypatch):
    attempts = [_attempt(n, f"t{n}", n, _details(0, 0), paper_revision=1) for n in (1, 2, 3)]
    canned = _db(attempts)
    canned["mock_paper_attempt_snapshots"] = [{
        "skill": "listening", "attempt_id": f"att-{n}", "paper_id": f"t{n}", "paper_revision": 1,
        "paper_row": {"id": f"t{n}"}, "source_rows": [{"transcript": "x" * 50_000}],
        "marking_rows": [{"payload": {"template_kind": "matching",
                                      "questions": [{"q_num": q} for q in range(1, 7)]}}],
    } for n in (1, 2, 3)]
    block, seen = _queries(monkeypatch, canned)
    snapshot_queries = [q for name, q in seen if name == "mock_paper_attempt_snapshots"]
    assert len(snapshot_queries) == 1
    assert "source_rows" not in snapshot_queries[0].columns and "*" not in snapshot_queries[0].columns
    matching = {item["type"]: item for item in block["items"]}["matching"]
    assert (matching["questions"], matching["tests"], matching["tentative_questions"]) == (18, 3, 0)


def test_a_snapshot_for_another_revision_degrades_that_attempt_only(monkeypatch):
    attempts = [_attempt(1, "t1", 1, _details(0, 0), paper_revision=2), *_base_attempts()[1:]]
    canned = _db(attempts)
    canned["mock_paper_attempt_snapshots"] = [{
        "skill": "listening", "attempt_id": "att-1", "paper_id": "t1", "paper_revision": 1,
        "marking_rows": [{"payload": {"template_kind": "matching", "questions": [{"q_num": 1}]}}],
    }]
    block = _run(monkeypatch, canned)
    assert block["degraded"] is True and block["attempts_used"] == 2
    assert "matching" not in {item["type"] for item in block["items"]}
