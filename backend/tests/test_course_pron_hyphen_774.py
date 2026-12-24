"""Mục 774 (D-966, COURSE-PRON-HYPHEN-OMISSION-1): hyphenated Azure words and insertions.

Covers every requirement from 774.md ("Xong khi") and all cases in 774-ca-thu.py:
- All 300 sentences in backend/data/course_pronunciation/*.json score 100.0 with no
  weak_words both when compounds arrive as one Azure word and when split.
- Mispronounced, omitted, completely dropped, and half-spoken compound words.
- Repeated word marked Insertion before/after the expected word keeps score 90.0 and
  routes Insertion words straight into insertions without replacing expected words.
- Non-Insertion extra words ("big") land in insertions without lowering accuracy.
- Batch sentences sharing a hyphenated word keep each sentence's own Azure word.
- "opened in twenty twenty-four" with only "twenty-four" reports one "twenty-four"
  and one omitted "twenty"; with both returns 90.0 / 100.0.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from services import course_pronunciation as cp

DATA_DIR = Path(__file__).resolve().parents[1] / "data" / "course_pronunciation"


def _dec(text: str, order: int = 1) -> SimpleNamespace:
    return SimpleNamespace(
        sentence={"id": f"S{order}", "order": order, "text": text},
        audio=[0] * 2_000,
    )


def _words(*entries: tuple[str, float, str]) -> dict:
    return {
        "words": [
            {"word": word, "accuracy_score": score, "error_type": err, "phonemes": []}
            for word, score, err in entries
        ]
    }


def _collect_sentences(node, out: list[str]) -> None:
    if isinstance(node, dict):
        if isinstance(node.get("text"), str) and "order" in node:
            out.append(node["text"])
        for value in node.values():
            _collect_sentences(value, out)
    elif isinstance(node, list):
        for value in node:
            _collect_sentences(value, out)


def test_all_300_course_pronunciation_sentences_pass_compound_and_split():
    sentences: list[str] = []
    for path in sorted(DATA_DIR.glob("*.json")):
        _collect_sentences(json.loads(path.read_text(encoding="utf-8")), sentences)

    assert len(sentences) == 300
    for text in sentences:
        for pattern in (r"[A-Za-z0-9'’-]+", r"[A-Za-z0-9'’]+"):
            spoken = [(token, 100, "None") for token in re.findall(pattern, text)]
            result = cp._align_sentence_results([_dec(text)], _words(*spoken))[0]
            assert result["weak_words"] == [], (text, pattern, result["weak_words"])
            assert result["accuracy_score"] == 100.0, (text, pattern, result["accuracy_score"])
            assert result["completeness_score"] == 100.0, (text, pattern, result["completeness_score"])
            assert "insertions" not in result, (text, pattern, result.get("insertions"))


@pytest.mark.parametrize(
    ("text", "spoken", "exp_acc", "exp_comp", "exp_weak", "exp_ins"),
    [
        # Hyphenated compound mispronounced / omitted / dropped / half-spoken.
        (
            "a second-hand car",
            (("a", 90, "None"), ("second-hand", 40, "Mispronunciation"), ("car", 90, "None")),
            73.3,
            100.0,
            [("second-hand", "Mispronunciation")],
            [],
        ),
        (
            "a second-hand car",
            (("a", 90, "None"), ("second-hand", 0, "Omission"), ("car", 90, "None")),
            60.0,
            66.7,
            [("second-hand", "Omission")],
            [],
        ),
        (
            "a second-hand car",
            (("a", 90, "None"), ("car", 90, "None")),
            45.0,
            50.0,
            [("second", "Omission"), ("hand", "Omission")],
            [],
        ),
        (
            "a second-hand car",
            (("a", 90, "None"), ("second", 90, "None"), ("car", 90, "None")),
            67.5,
            75.0,
            [("hand", "Omission")],
            [],
        ),
        # Insertion never steals the slot of an expected word.
        (
            "The cat sat.",
            (("the", 90, "None"), ("the", 50, "Insertion"), ("cat", 90, "None"), ("sat", 90, "None")),
            90.0,
            100.0,
            [],
            ["the"],
        ),
        (
            "The cat sat.",
            (("the", 50, "Insertion"), ("the", 90, "None"), ("cat", 90, "None"), ("sat", 90, "None")),
            90.0,
            100.0,
            [],
            ["the"],
        ),
        (
            "The cat sat.",
            (("the", 90, "None"), ("cat", 0, "Omission"), ("dog", 80, "Insertion"), ("sat", 90, "None")),
            60.0,
            66.7,
            [("cat", "Omission")],
            ["dog"],
        ),
        # Compound spoken for spaced words and extra non-Insertion word.
        (
            "well known people",
            (("well-known", 90, "None"), ("people", 90, "None")),
            90.0,
            100.0,
            [],
            [],
        ),
        (
            "The cat sat.",
            (("the", 90, "None"), ("big", 90, "None"), ("cat", 90, "None"), ("sat", 90, "None")),
            90.0,
            100.0,
            [],
            ["big"],
        ),
        # Repeated numeric prefix: "twenty" vs "twenty-four".
        (
            "It opened in twenty twenty-four.",
            (("it", 90, "None"), ("opened", 90, "None"), ("in", 90, "None"), ("twenty-four", 90, "None")),
            72.0,
            80.0,
            [("twenty", "Omission")],
            [],
        ),
        (
            "It opened in twenty twenty-four.",
            (
                ("it", 90, "None"),
                ("opened", 90, "None"),
                ("in", 90, "None"),
                ("twenty", 90, "None"),
                ("twenty-four", 90, "None"),
            ),
            90.0,
            100.0,
            [],
            [],
        ),
    ],
)
def test_hyphen_and_insertion_cases(text, spoken, exp_acc, exp_comp, exp_weak, exp_ins):
    row = cp._align_sentence_results([_dec(text)], _words(*spoken))[0]
    assert row["accuracy_score"] == exp_acc
    assert row["completeness_score"] == exp_comp
    assert [(w["word"], w["error_type"]) for w in row["weak_words"]] == exp_weak
    assert [w["word"] for w in row.get("insertions", [])] == exp_ins


def test_twenty_twenty_four_keeps_one_twenty_four_and_one_omitted_twenty():
    row = cp._align_sentence_results(
        [_dec("It opened in twenty twenty-four.")],
        _words(
            ("it", 90, "None"),
            ("opened", 90, "None"),
            ("in", 90, "None"),
            ("twenty-four", 90, "None"),
        ),
    )[0]
    assert [(w["word"], w["error_type"]) for w in row["words"]] == [
        ("it", "None"),
        ("opened", "None"),
        ("in", "None"),
        ("twenty-four", "None"),
        ("twenty", "Omission"),
    ]


def test_compound_deduplicates_only_within_same_sentence_in_batch():
    rows = cp._align_sentence_results(
        [_dec("It is well-known.", 1), _dec("Well-known people came.", 2)],
        _words(
            ("it", 90, "None"),
            ("is", 90, "None"),
            ("well-known", 90, "None"),
            ("well-known", 60, "None"),
            ("people", 90, "None"),
            ("came", 90, "None"),
        ),
    )
    assert (rows[0]["accuracy_score"], rows[0]["completeness_score"]) == (90.0, 100.0)
    assert rows[0]["weak_words"] == []
    assert [w["word"] for w in rows[0]["words"]] == ["it", "is", "well-known"]
    assert (rows[1]["accuracy_score"], rows[1]["completeness_score"]) == (80.0, 100.0)
    assert [(w["word"], w["error_type"]) for w in rows[1]["weak_words"]] == [("well-known", "None")]
    assert [w["word"] for w in rows[1]["words"]] == ["well-known", "people", "came"]
