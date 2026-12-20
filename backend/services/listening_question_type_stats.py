"""Listening analytics: accuracy per question type across tests (LIS-QTYPE-WEAK-1).

Pure helpers for the ``by_question_type`` block of ``GET /api/listening/analytics``.
The route chooses the attempts and loads each test's question types; this module
only counts, so the rules below are testable without a database.

Counting rules (design Bản 3.1, 20/12):
- one row per graded question of a first submitted diagnostic attempt;
- a row counts only when the grader marked it right or wrong: self-check rows
  (``correct`` None), unscored rows and open-rubric/written questions are left
  out of the denominator;
- a type is flagged "weak" only with >= 10 graded questions on >= 3 different
  tests and accuracy below 60 %, in the same non-misleading spirit as
  ``weakest_mode``;
- at most 8 types are returned.
"""

from __future__ import annotations

from typing import Any, Iterable

WINDOW_DAYS = 30
MAX_ATTEMPTS = 30
MIN_QUESTIONS = 10
MIN_TESTS = 3
WEAK_BELOW = 0.6
MAX_TYPES = 8

# Question types the grader never marks right/wrong automatically.
UNGRADED_TYPES = frozenset({"open_rubric", "written"})

# Question type -> drill skill key on /listening/skills (the 11 keys of
# services/listening_drill_import._RENDER_TO_SKILL). A type that is missing here
# gets no practice button: a wrong link is worse than none.
# ``dictation_gap_fill`` is deliberately absent: that variant covers form, note,
# table, sentence, summary and flow-chart gaps alike, so it names no one drill.
DRILL_SKILL_BY_TYPE: dict[str, str] = {
    # template_kind (full / mini / drill exercises)
    "form_completion": "form",
    "notes_completion": "note",
    "table_completion": "table",
    "flow_chart_completion": "flowchart",
    "sentence_completion": "sentence",
    "summary_completion": "summary",
    "short_answer": "short_answer",
    "mcq_3option": "mcq",
    "mcq_multi": "mcq_multi",
    "matching": "matching",
    "plan_label": "map",
}

# Codes that name the same question type as a template_kind above. They are
# folded in before counting, so one type never shows as two rows.
TYPE_ALIASES: dict[str, str] = {
    # variant, when an exercise has no template_kind
    "dictation_short_answer": "short_answer",
    "mcq_letter_label": "plan_label",
    # response_type (practice forms)
    "single_choice": "mcq_3option",
    "multiple_choice": "mcq_multi",
    "map_label": "plan_label",
}


def drill_skill_for(question_type: str | None) -> str | None:
    """The drill skill key for a question type, or None when there is none."""
    if not question_type:
        return None
    return DRILL_SKILL_BY_TYPE.get(question_type)


def question_types_from_exercises(exercise_rows: Iterable[dict]) -> dict[int, str]:
    """Map q_num -> question type from listening_exercises rows (or snapshot
    marking rows).

    Order per question: ``response_type`` -> the exercise's ``template_kind`` ->
    its ``variant``. ``template_kind`` comes before ``variant`` because the
    variant ``dictation_gap_fill`` lumps six completion layouts together.
    Aliases (``TYPE_ALIASES``) fold into their template_kind name.
    """
    out: dict[int, str] = {}
    for row in exercise_rows or ():
        payload = row.get("payload") if isinstance(row, dict) else None
        if not isinstance(payload, dict):
            continue
        template_kind = payload.get("template_kind")
        variant = payload.get("variant")
        for question in payload.get("questions") or ():
            if not isinstance(question, dict):
                continue
            q_num = question.get("q_num")
            if type(q_num) is not int:
                continue
            kind = question.get("response_type") or template_kind or variant
            if isinstance(kind, str) and kind.strip():
                kind = kind.strip()
                out[q_num] = TYPE_ALIASES.get(kind, kind)
    return out


def is_graded_row(row: dict) -> bool:
    """A grading_details row the grader marked right or wrong."""
    if not isinstance(row, dict) or row.get("self_check"):
        return False
    if row.get("state") in {"unscored", "technical_error"}:
        return False
    return isinstance(row.get("correct"), bool)


def aggregate_question_types(attempts: Iterable[dict]) -> list[dict]:
    """Count graded questions per type.

    Each attempt is ``{"test_id", "grading_details", "types": {q_num: type},
    "tentative_types": {q_num: type}}``. ``types`` holds mappings known to be
    the ones the learner answered (a submission snapshot, or exercise rows not
    edited since the submission); ``tentative_types`` holds mappings read from
    rows edited after it, which may no longer describe the question answered.
    Callers pass first submitted attempts only, so each test appears once.

    Only certain rows feed ``questions``/``accuracy``/``weak`` and the practice
    link; tentative rows are only counted in ``tentative_questions``.
    """
    buckets: dict[str, dict[str, Any]] = {}

    def bucket_for(kind: str) -> dict[str, Any]:
        return buckets.setdefault(kind, {"questions": 0, "correct": 0, "tests": set(), "tentative": 0})

    for attempt in attempts:
        types = attempt.get("types") or {}
        tentative_types = attempt.get("tentative_types") or {}
        test_id = attempt.get("test_id")
        for row in attempt.get("grading_details") or ():
            if not is_graded_row(row):
                continue
            q_num = row.get("q_num")
            kind = types.get(q_num)
            if kind and kind not in UNGRADED_TYPES:
                bucket = bucket_for(kind)
                bucket["questions"] += 1
                bucket["correct"] += int(row["correct"])
                bucket["tests"].add(test_id)
                continue
            kind = tentative_types.get(q_num)
            if kind and kind not in UNGRADED_TYPES:
                bucket_for(kind)["tentative"] += 1

    items = []
    for kind, bucket in buckets.items():
        questions = bucket["questions"]
        tests = len(bucket["tests"])
        accuracy = round(bucket["correct"] / questions, 4) if questions else None
        enough = questions >= MIN_QUESTIONS and tests >= MIN_TESTS
        weak = enough and accuracy < WEAK_BELOW
        items.append({
            "type": kind,
            "questions": questions,
            "correct": bucket["correct"],
            "tests": tests,
            "accuracy": accuracy,
            "tentative_questions": bucket["tentative"],
            "enough_data": enough,
            "weak": weak,
            # The practice link is a recommendation: only for a weak type.
            "practice_skill": drill_skill_for(kind) if weak else None,
        })
    # Types with enough data first, weakest first; then the rest, most
    # certain questions first. The type name breaks ties so the order is stable.
    items.sort(key=lambda item: (
        not item["enough_data"],
        item["accuracy"] if item["enough_data"] else -item["questions"],
        item["type"],
    ))
    return items[:MAX_TYPES]
