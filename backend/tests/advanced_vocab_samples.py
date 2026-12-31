"""Thirty invented Advanced Vocabulary lessons, for tests of their readers.

Every word, passage and key below is fake. The shape follows a real lesson:
24 words, a pool with several items per word, and the seven activities.
"""
from __future__ import annotations

from pathlib import Path

import pytest

from services import advanced_vocab_service as service
from services import private_content
from tests.private_content_samples import sample_store

LESSON_IDS = tuple(f"ADV-T{number:02d}" for number in range(1, 31))
SOURCE_PACKAGE = "invented-package"
EDITORIAL_NOTE = "Editorial note: 3Y (1, 4, 5)"


def headword(lesson_id: str, number: int) -> str:
    return f"Sample{lesson_id[-2:]}{chr(ord('a') + number - 1)}"


def _word(lesson_id: str, number: int) -> dict:
    name = headword(lesson_id, number)
    return {
        "lexeme_id": f"lex_{name.lower()}", "headword": name,
        "body_markdown": f"### {name}\n\nnghĩa mẫu {number}\n", "definition_vi": f"nghĩa mẫu {number}",
        "part_of_speech": "noun", "pronunciation": "/sæmpl/", "example": f"An invented sentence {number}.",
        "common_error": f"An invented mistake {number}.",
        "audio_headword": f"assets/vocab-audio/{name.lower()}.mp3",
        "audio_example": f"assets/vocab-audio/{name.lower()}_example.mp3",
        "audio_provenance": {"engine": "kokoro"},
    }


def _items(word: dict, number: int) -> list[dict]:
    common = {"lexeme_id": word["lexeme_id"], "headword": word["headword"], "points": 1,
              "hint": f"starts with {word['headword'][0]}", "explain": f"Invented note {number}."}
    item_id = f"{word['headword']}-item"
    return [
        {**common, "item_id": f"{item_id}-1", "type": "mcq", "input": "choice", "skill": "meaning",
         "prompt": f"Pick invented meaning {number}.", "options": ["one", "two", "three", "four"],
         "answer": number % 4},
        {**common, "item_id": f"{item_id}-2", "type": "boolean", "input": "boolean", "skill": "judgement",
         "prompt": f"Invented claim {number}.", "answer": number % 2},
        {**common, "item_id": f"{item_id}-3", "type": "gap_text", "input": "text", "skill": "recall",
         "prompt": f"Fill invented gap {number}: ____.", "accept": [word["headword"]], "case_sensitive": False},
        {**common, "item_id": f"{item_id}-4", "type": "spelling", "input": "text", "skill": "spelling",
         "prompt": "Type the word {{audio}}", "accept": [word["headword"]], "case_sensitive": False},
        {"item_id": f"{item_id}-5", "type": "match", "input": "match", "skill": "meaning", "points": 1,
         "prompt": "Match the invented pairs.", "pairs": [{"left": "a", "right": "b"}]},
    ]


def _questions(count: int, *, with_options: int) -> list[dict]:
    return [
        {"question_number": number, "question_type": "multiple_choice" if number == with_options else "short_answer",
         "stem": f"Invented question {number}?",
         "options": [{"key": key, "text": f"Invented option {key}"} for key in "ABC"]
         if number == with_options else []}
        for number in range(1, count + 1)
    ]


def _solutions(questions: list[dict]) -> dict[str, dict]:
    return {
        str(row["question_number"]): {
            "answer": "A" if row["options"] else f"key {row['question_number']}",
            "evidence": f"Invented evidence {row['question_number']}.",
            "source_answer": "earlier key", "source_evidence": "earlier evidence",
            "correction_reason": "invented correction",
        }
        for row in questions
    }


def _blocks(*texts: str) -> list[dict]:
    return [{"type": "paragraph", "source_index": index, "text": text} for index, text in enumerate(texts)]


def _writing() -> dict:
    def section(heading: str) -> dict:
        return {"heading": heading, "blocks": _blocks(f"Invented notes for {heading}")}

    def task(name: str, illustrations: list[str]) -> dict:
        return {"title": f"Invented {name}", "prompt": _blocks("Invented prompt"), "illustrations": illustrations,
                "model_answers": [{"band": band, "blocks": _blocks("Invented answer")} for band in ("7.0", "8.0")]}

    return {
        "prompt_analysis": [section("(g) Task 1 words"), section("(h) Task 1 order"), section("(9) Task 2 view")],
        "outline": [section("(c) Task 1 outline"), section("(4) Task 2 outline")],
        "tasks": {"task_1": task("task 1", ["figures/sample.svg", "figures/sample.png"]),
                  "task_2": task("task 2", [])},
    }


def sample_lesson(lesson_id: str) -> dict:
    vocabulary = [_word(lesson_id, number) for number in range(1, 25)]
    reading, listening = _questions(13, with_options=6), _questions(6, with_options=4)

    def activity(kind: str, **extra) -> dict:
        return {"activity_id": f"{lesson_id}-{kind}", "activity_type": kind, "completion_policy": "required",
                "grading_policy": "automatic", "interaction_policy": "sequential",
                "reveal_policy": "after_submit", **extra}

    lesson = {
        "lesson_id": lesson_id, "topic_code": lesson_id[-3:], "title": f"Invented topic {lesson_id[-2:]}",
        "objectives": ["Invented objective"], "vocabulary": vocabulary,
        "adaptive_quiz": {"items": [item for number, word in enumerate(vocabulary, 1)
                                    for item in _items(word, number)]},
        "media": {"wt1_illustrations": ["figures/sample.svg", "figures/sample.png"]},
        "review": {"checkpoint_review_id": "R01"},
        "provenance": {},
        "activities": [
            activity("vocabulary_reference"), activity("adaptive_practice"),
            activity("controlled_rewrite", submittable=False, content={
                "prompts": _blocks("Phần A", *(f"{number}. Rewrite invented sentence {number}."
                                               for number in range(1, 21))),
                "solutions": _blocks("Invented rewrite key"),
            }),
            activity("reading_lab", content={
                "title": "Invented passage", "module": "ACADEMIC",
                "passages": [{"passage_number": 1, "paragraph": "A", "title": "", "text": "Invented paragraph."}],
                "question_material": ["Questions 1-13", "Invented instructions.",
                                      "Master Answer Key", EDITORIAL_NOTE],
                "questions": reading, "solutions": _solutions(reading),
            }),
            activity("listening_lab", content={
                "title": "Invented talk", "test_id": f"SAMPLE-{lesson_id}", "questions": listening,
                "private_support": {"audio_scripts": [[{"text": "Invented script"}]]},
                "sections": [{"section_id": "S1", "section_number": 1, "figure": "figures/plan.svg",
                              "speakers": [{"name": "Speaker"}],
                              "question_blocks": [{"block_id": "B1", "question_range": "1-6",
                                                   "questions": [dict(row) for row in listening]}]}],
                "solutions": _solutions(listening),
            }) | {"reveal_policy": "after_guided_retry"},
            activity("writing_reference", submittable=False, content=_writing()) | {"grading_policy": "none"},
            activity("speaking_practice", graded_by_default=False, content={"blocks": _blocks("Invented cue", "Band 7: The lamp was bright.", "Band 8: The lamp was dazzling.")}),
        ],
    }
    lesson["provenance"]["content_checksum"] = service.lesson_content_checksum(lesson)
    return lesson


def sample_files() -> dict[str, dict]:
    """The whole package: current lessons, their frozen versions and the manifest."""
    files: dict[str, dict] = {}
    rows = []
    for lesson_id in LESSON_IDS:
        lesson = sample_lesson(lesson_id)
        checksum = lesson["provenance"]["content_checksum"]
        files[f"advanced_vocab/{lesson_id}.json"] = lesson
        files[f"advanced_vocab/versions/{lesson_id}/{checksum}.json"] = lesson
        rows.append({"lesson_id": lesson_id, "title": lesson["title"], "content_checksum": checksum,
                     "vocabulary_count": 24, "common_error_count": 24,
                     "reading_question_count": 13, "listening_question_count": 6, "asset_count": 52})
    files["advanced_vocab/core30-manifest.json"] = {
        "schema_version": 2, "source_package_version": SOURCE_PACKAGE,
        "lesson_count": len(rows), "lessons": rows}
    return files


@pytest.fixture(scope="module")
def _sample_package(tmp_path_factory) -> private_content.PrivateContentStore:
    root: Path = tmp_path_factory.mktemp("advanced-vocab-samples")
    return sample_store(root, sample_files())


@pytest.fixture
def sample_lessons(_sample_package, monkeypatch):
    """Serve the invented lessons instead of the real ones."""
    service._load_static_hints_payload.cache_clear()
    monkeypatch.setattr(private_content, "store", _sample_package)
    yield _sample_package
    service._load_static_hints_payload.cache_clear()
