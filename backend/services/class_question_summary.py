"""Pure aggregation helper for class Listening/Reading question summary (mục 641 · D-769).

No database calls live here: the route loads the ledger-pinned attempt rows
(by ``artifact_id`` from ``class_assignment_items``) and optional question-type
maps from the paper's answer key, then passes them to :func:`summarize_questions`.
"""

from __future__ import annotations

from collections import Counter
from typing import Any, Iterable

MAX_TOP_QUESTIONS = 10
MAX_COMMON_WRONG = 3
MIN_WRONG_ANSWER_COUNT = 2
MAX_WRONG_ANSWER_LEN = 40
BLANK_ANSWER_LABEL = "(bỏ trống)"


def _normalize_wrong_answer(raw: Any) -> str:
    if raw is None:
        return BLANK_ANSWER_LABEL
    if isinstance(raw, list):
        parts = [str(item).strip() for item in raw if str(item).strip()]
        text = ", ".join(parts)
    else:
        text = str(raw)
    normalized = " ".join(text.strip().lower().split())
    if not normalized:
        return BLANK_ANSWER_LABEL
    if len(normalized) > MAX_WRONG_ANSWER_LEN:
        return normalized[:MAX_WRONG_ANSWER_LEN]
    return normalized


def summarize_questions(
    attempts_grading_details: Iterable[Any],
    *,
    question_types: dict[int, str] | None = None,
    has_partial: bool = False,
) -> dict[str, Any]:
    """Aggregate per-question wrong counts across ledger-selected attempts.

    Each element of ``attempts_grading_details`` is the ``grading_details`` list
    of one submitted attempt (one per active learner's ``artifact_id``).

    Rules (Bản 1.1):
    - Skip ``self_check`` rows where ``correct is None`` (does not mark partial).
    - Skip rows lacking an int ``q_num`` (e.g., drill rows), non-dict rows, or
      non-bool ``correct`` values, and set ``partial = True``.
    - Blank wrong answers count as wrong and normalize to ``"(bỏ trống)"``.
    - Only wrong answers appearing at least twice are returned in
      ``common_wrong`` (up to 3, each truncated to 40 characters) so small
      classes cannot easily fingerprint a single learner's typo.
    - Returns up to 10 missed questions ordered by ``(-wrong_rate, q_num)``.
    """
    qtypes = question_types or {}
    submitted = 0
    partial = bool(has_partial)
    buckets: dict[int, dict[str, Any]] = {}

    for details in attempts_grading_details:
        submitted += 1
        if not isinstance(details, list):
            partial = True
            continue
        for row in details:
            if not isinstance(row, dict):
                partial = True
                continue
            q_num = row.get("q_num")
            if type(q_num) is not int or q_num <= 0:
                partial = True
                continue
            correct = row.get("correct")
            if correct is None:
                continue
            if not isinstance(correct, bool):
                partial = True
                continue
            bucket = buckets.get(q_num)
            if bucket is None:
                bucket = {
                    "answered": 0,
                    "wrong": 0,
                    "expected": "",
                    "wrong_answers": Counter(),
                }
                buckets[q_num] = bucket
            bucket["answered"] += 1
            if not bucket["expected"]:
                exp = row.get("expected")
                if exp is not None and str(exp).strip():
                    bucket["expected"] = str(exp).strip()
            if not correct:
                bucket["wrong"] += 1
                bucket["wrong_answers"][_normalize_wrong_answer(row.get("user_answer"))] += 1

    questions: list[dict[str, Any]] = []
    for q_num, bucket in buckets.items():
        wrong = bucket["wrong"]
        answered = bucket["answered"]
        if wrong <= 0 or answered <= 0:
            continue
        common = [
            (ans, cnt)
            for ans, cnt in bucket["wrong_answers"].items()
            if cnt >= MIN_WRONG_ANSWER_COUNT
        ]
        common.sort(key=lambda pair: (-pair[1], pair[0]))
        questions.append({
            "q_num": q_num,
            "question_type": qtypes.get(q_num) or None,
            "wrong": wrong,
            "answered": answered,
            "wrong_rate": round(wrong / answered, 4),
            "expected": bucket["expected"],
            "common_wrong": [ans for ans, _ in common[:MAX_COMMON_WRONG]],
        })

    questions.sort(key=lambda item: (-(item["wrong"] / item["answered"]), item["q_num"]))
    return {
        "submitted": submitted,
        "partial": partial,
        "questions": questions[:MAX_TOP_QUESTIONS],
    }
