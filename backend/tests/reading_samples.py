"""Invented Reading files for tests.

The real Reading files carry answer keys and live in the private content repo
(docs/PRIVATE_CONTENT.md). These have the same shape: a passage, a skill
exercise and two 40-question tests that together use every question type.
"""
from __future__ import annotations

import yaml


def _file(front: dict, body: str = "") -> str:
    return f"---\n{yaml.safe_dump(front, sort_keys=False, allow_unicode=True)}---\n{body}\n"


def _options(*texts: str, labels: str = "ABCDEFGH") -> list[dict]:
    return [{"label": label, "text": text} for label, text in zip(labels, texts)]


def _question(question_type: str, answer, skill_tag: str = "detail", **extra) -> dict:
    return {
        "question_type": question_type,
        "prompt": f"Invented {question_type} prompt",
        "answer": answer,
        "skill_tag": skill_tag,
        "explanation": "Invented explanation.",
        **extra,
    }


def l1_passage() -> str:
    return _file({
        "content_type": "reading_passage_l1",
        "title": "The Village Kite Day",
        "slug": "sample-village-kite-day",
        "difficulty_level": "intermediate",
        "topic_tags": ["culture"],
        "estimated_minutes": 5,
        "published": True,
        "glossary": [{"term": "breeze", "definition": "gió nhẹ", "example": "A breeze moved the kites."}],
        "questions": [
            {"q_num": 1, **_question("true_false_not_given", "TRUE")},
            {"q_num": 2, **_question("mcq_single", "B", options=_options("Rain", "Paper", "Boats"))},
        ],
    }, "Every spring the village flies paper kites in the breeze.")


def l2_exercise() -> str:
    headings = [
        {"label": "i", "text": "A quiet start"},
        {"label": "ii", "text": "A busy market"},
        {"label": "iii", "text": "A late return"},
    ]
    return _file({
        "content_type": "reading_skill_exercise",
        "title": "Skimming: The Lantern Market",
        "slug": "sample-skim-lantern-market",
        "skill_focus": "skimming",
        "difficulty_level": "intermediate",
        "topic_tags": ["culture"],
        "estimated_minutes": 5,
        "published": True,
        "questions": [
            {"q_num": 1, **_question("matching_headings", "ii", "skimming", options=headings)},
            {"q_num": 2, **_question("matching_headings", "iii", "skimming", options=headings)},
        ],
    }, "The market sells lanterns.\n\nThe sellers go home at midnight.")


def _full_test(test_id: str, slug: str, published: bool, parts: list[list[dict]]) -> str:
    passages, q_num = [], 0
    for order, part in enumerate(parts, start=1):
        questions = []
        for question in part:
            q_num += 1
            questions.append({"q_num": q_num, **question})
        passages.append({
            "passage_order": order,
            "slug": f"{slug}-p{order}",
            "title": f"Invented passage {order}",
            "topic_tags": ["culture"],
            "body_markdown": "A The first paragraph.\n\nB The second paragraph.\n",
            "questions": questions,
        })
    return _file({
        "content_type": "reading_full_test",
        "test_id": test_id,
        "title": f"Invented Reading test {test_id}",
        "module": "academic",
        "time_limit_minutes": 60,
        "passage_count": len(parts),
        "total_questions": q_num,
        "band_target": 7.0,
        "published": published,
        "passages": passages,
    })


def _summary(first: int, answers: list[str], options: list[dict] | None = None) -> list[dict]:
    """One flowing summary: the first gap carries the text and any word bank."""
    gaps = " then ".join(f"{{{{{first + i}}}}}" for i in range(len(answers)))
    lead = {"template": {"summary_text": f"The kite needs {gaps}."}}
    if options:
        lead["options"] = options
    return [
        {**_question("summary_completion", answer), "prompt": "(see summary above)", **(lead if i == 0 else {})}
        for i, answer in enumerate(answers)
    ]


def l3_basic_test() -> str:
    """Published 13/13/14 test with the original question types."""
    headings = [{"label": label, "text": f"Heading {label}"} for label in ("i", "ii", "iii", "iv", "v", "vi")]
    choices = _options("paper", "string", "wood", "glue")
    return _full_test("SAMPLE-READ-001", "sample-t1", True, [
        [_question("matching_headings", a, "skimming", options=headings) for a in ("i", "ii", "iii", "iv", "v")]
        + [_question("true_false_not_given", a) for a in ("TRUE", "FALSE", "NOT GIVEN", "TRUE")]
        + [_question("short_answer", a) for a in ("kite", "rope", "bamboo", "wind")],
        [_question("matching_headings", a, "skimming", options=headings) for a in ("vi", "v", "iv", "iii", "ii", "i")]
        + [_question("mcq_single", a, options=choices) for a in ("A", "B", "C")]
        + [_question("sentence_completion", a) for a in ("lantern", "market", "river")]
        + [_question("short_answer", "midnight")],
        [_question("yes_no_not_given", a, "writer_view_TFNG") for a in ("YES", "NO", "NOT GIVEN", "YES", "NO")]
        + [_question("mcq_single", a, options=choices) for a in ("D", "C", "B", "A")]
        + _summary(36, ["frame", "tail", "thread", "colour", "breeze"]),
    ])


def l3_all_types_test() -> str:
    """Unpublished 13/13/14 test with the seven later question types."""
    five = _options("one", "two", "three", "four", "five")
    paragraphs = {"paragraph_labels": ["A", "B", "C", "D"]}
    return _full_test("SAMPLE-READ-002", "sample-t2", False, [
        [_question("matching_information", a, "scanning", template=paragraphs) for a in ("B", "A", "C")]
        + [_question("mcq_multi", a, options=five, template={"choose": 2}, alternatives=[])
           for a in (["B", "C"], ["A", "D"], ["C", "E"], ["A", "B"])]
        + [_question("yes_no_not_given", a, "writer_view_TFNG") for a in ("YES", "NO", "NOT GIVEN") * 2],
        [_question("matching_features", a, "scanning", options=five) for a in "ABCDE"]
        + [_question("matching_sentence_endings", a, options=five) for a in "EDCBA"]
        + [_question("short_answer", a) for a in ("kite", "rope", "bamboo")],
        _summary(27, list("ABCDEF"), _options("paper", "string", "wood", "glue", "paint", "wind"))
        + [_question("flow_chart_completion", a) for a in ("cut", "fold", "tie", "dry", "fly")]
        + [_question("diagram_label_completion", a) for a in ("spine", "bridle", "tail")],
    ])
