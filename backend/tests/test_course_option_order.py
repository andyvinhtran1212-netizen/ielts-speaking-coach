"""Mục 776 (D-968): server-defined deterministic option order for Course MCQs."""

from __future__ import annotations

import itertools
from unittest.mock import patch

from services.quiz_service import _common as common
from services.quiz_service import analytics
from tests.master30_samples import bank_rows


def _best_four_letter_cycle(answers: list[int]) -> int:
    return max(
        sum(ans == pat[idx % 4] for idx, ans in enumerate(answers))
        for pat in itertools.product(range(4), repeat=4)
    )


def _bank_mcqs(number: int) -> list[dict]:
    return [{
        "qid": row["id"], "type": "mcq", "prompt": row["de"], "options": row["pa"],
        "answer": row["dap_an"], "explain": row["giai_thich"],
        "why_wrong": {str(i): text for i, text in enumerate(row["bay"]) if text},
    } for row in bank_rows(number) if isinstance(row.get("dap_an"), int)]


def test_bank_questions_keep_correct_grading_traps_and_authored_orders():
    total = 0
    fixed_ids: set[str] = set()
    for number in range(1, 31):
        shown_answers: list[int] = []
        for row in _bank_mcqs(number):
            total += 1
            order = common.course_option_order(row)
            if order is None:
                fixed_ids.add(row["qid"])
            else:
                assert sorted(order) == list(range(len(row["options"])))
                assert common.course_option_order(row) == order
            shown = common.course_question_as_shown(row)
            assert shown["options"][shown["answer"]] == row["options"][row["answer"]]
            assert (
                {shown["options"][int(k)]: v for k, v in shown["why_wrong"].items()}
                == {row["options"][int(k)]: v for k, v in row["why_wrong"].items()}
            )
            shown_answers.append(shown["answer"])
        best = _best_four_letter_cycle(shown_answers)
        assert best * 5 < len(shown_answers) * 3

    assert total == 2700
    # Explanations that name an option by letter keep the authored order.
    assert fixed_ids == {f"B{number:02d}-A1-{i:03d}" for number in range(1, 31) for i in range(0, 90, 10)}


def test_letter_reference_cases_stay_in_authored_order():
    for row in (
        {
            "qid": "B09-D4-04",
            "type": "mcq",
            "prompt": "Chọn đáp án đúng",
            "options": ["opt 0", "opt 1", "opt 2", "opt 3"],
            "answer": 1,
            "explain": "A đúng với số ban đầu nhưng bỏ sót bước sau.",
            "why_wrong": {},
        },
        {
            "qid": "B10-B2-05",
            "type": "mcq",
            "prompt": "Chọn đáp án đúng",
            "options": ["opt 0", "opt 1", "opt 2", "opt 3"],
            "answer": 0,
            "explain": "Chỉ despite of không khả dụng; A–C đều có thể dùng.",
            "why_wrong": {},
        },
    ):
        assert common.course_option_order(row) is None
        assert common.course_question_as_shown(row) == row


def test_student_payload_preview_and_report_share_same_order_and_handle_in_progress_answers():
    # Pick a qid whose order differs from identity so remapping is exercised.
    row = {
        "qid": "ORD-TEST-0",
        "item_key": "tense",
        "type": "mcq",
        "subtype": "A1",
        "prompt": "Choose the right verb.",
        "options": ["alpha", "beta", "gamma", "delta"],
        "answer": 1,
        "explain": "Beta is correct.",
        "why_wrong": {"0": "trap alpha", "2": "trap gamma", "3": "trap delta"},
        "counts_toward_mastery": True,
        "order": 1,
    }
    for n in range(100):
        candidate = {**row, "qid": f"ORD-TEST-{n}"}
        order = common.course_option_order(candidate)
        if order is not None and order != [0, 1, 2, 3]:
            row = candidate
            break
    else:
        raise AssertionError("could not find non-identity option_order")

    expected_order = common.course_option_order(row)
    assert expected_order is not None

    # Learner payload carries option_order and still withholds answer/explain/why_wrong.
    student_q = common._student_question(row, course=True)
    assert student_q["option_order"] == expected_order
    for withheld in ("answer", "explain", "why_wrong", "hint", "accept"):
        assert withheld not in student_q

    # Teacher preview helper returns options, answer, and why_wrong in the same order.
    preview_q = common.course_question_as_shown(row)
    assert preview_q["options"] == [row["options"][i] for i in expected_order]
    assert preview_q["options"][preview_q["answer"]] == "beta"

    # In-progress attempt saved with authored index "2" ("gamma") is graded on authored
    # index and reported in the learner's display order with matching text and trap.
    tables = {
        "class_assignment_items": [{"id": "item-1", "student_id": "stu-1", "mastery": {}}],
        "quiz_sessions": [{
            "id": "sess-1", "user_id": "user-1", "kind": "run",
            "class_assignment_item_id": "item-1", "duration_sec": 30, "ended_at": None,
        }],
        "quiz_attempts": [{
            "session_id": "sess-1", "qid": row["qid"], "is_correct": True,
            "answer_given": "2", "response_time_ms": 4000, "created_at": "2026-12-24T00:00:00Z",
        }],
        "quiz_questions": [row],
    }

    def fake_report_pages(table, *_a, **_k):
        return [dict(r) for r in tables.get(table, [])]

    class _Chain:
        def __init__(self, data): self._data = data
        def select(self, *_a, **_k): return self
        def eq(self, *_a, **_k): return self
        def limit(self, *_a, **_k): return self
        def execute(self): return type("Resp", (), {"data": self._data})()

    fake_sb = type("DB", (), {
        "table": lambda self, name: _Chain(
            [{"id": "bank-1", "title": "Course"}] if name == "quiz_banks"
            else [{"id": "assign-1", "content_config": {}}] if name == "class_assignments"
            else []
        ),
    })()

    with (
        patch.object(analytics, "supabase_admin", fake_sb),
        patch.object(analytics, "_report_pages", side_effect=fake_report_pages),
    ):
        report = analytics.course_answer_report(
            bank_id="bank-1", user_id="user-1", assignment_id="assign-1",
        )

    assert len(report["questions"]) == 1
    item = report["questions"][0]
    assert item["options"] == preview_q["options"]
    assert item["answer"] == preview_q["answer"]
    assert item["answer_text"] == "beta"
    assert item["picked"] == expected_order.index(2)
    assert item["picked_text"] == "gamma"
    assert item["is_correct"] is False
    assert item["why_wrong"] == "trap gamma"


def test_capitalised_and_fifth_letter_references_keep_the_authored_order():
    base = {"qid": "LETTER-REF", "type": "mcq", "prompt": "Pick one",
            "options": ["one", "two", "three", "four", "five"], "answer": 4, "why_wrong": {}}
    assert common.course_option_order({**base, "explain": "Thì quá khứ đơn."}) is not None
    for text in ("Chọn A vì đúng thì.", "Đáp án trên sai.", "Câu A sai.", "E sai vì thiếu động từ.",
                 "Phương án (E) sai.", "Đáp án là E.", "A–E đều dùng được."):
        assert common.course_option_order({**base, "explain": text}) is None, text
