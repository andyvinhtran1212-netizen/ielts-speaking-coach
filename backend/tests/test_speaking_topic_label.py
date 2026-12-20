"""SPK-RAW-ENGLISH-LABELS-1 (D-340) + SPK-FULLTEST-TOPIC-JOIN-1 (D-348):
display label for stored Speaking topics."""

import json
from pathlib import Path

import pytest

from services import pdf_generator
from services.speaking_topic_label import SPEAKING_TOPIC_LABELS, topic_label

_CASES_FILE = (
    Path(__file__).resolve().parents[2]
    / "frontend" / "tests" / "fixtures" / "speaking-topic-label-cases.json"
)
_CASES = json.loads(_CASES_FILE.read_text(encoding="utf-8"))["cases"]


def test_custom_questions_reads_vietnamese():
    assert topic_label("Custom questions") == "Câu hỏi tự soạn"


def test_other_topics_untouched_and_missing_topic_is_empty():
    assert topic_label("Describe a place you like to relax") == "Describe a place you like to relax"
    assert topic_label("custom questions") == "custom questions"
    assert topic_label("—") == "—"
    assert topic_label(None) == ""


def test_table_matches_frontend_table():
    # Same content as frontend/lib/speaking-topic-label.mjs (asserted there too).
    assert SPEAKING_TOPIC_LABELS == {"Custom questions": "Câu hỏi tự soạn"}


@pytest.mark.parametrize("case", _CASES, ids=lambda c: repr(c["in"]))
def test_shared_cases_match_frontend(case):
    assert topic_label(case["in"]) == case["out"]
    assert "|||" not in topic_label(case["in"])


def test_pdf_generator_uses_the_shared_helper():
    assert pdf_generator.topic_label is topic_label
