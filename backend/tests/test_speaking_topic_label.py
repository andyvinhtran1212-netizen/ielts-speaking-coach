"""SPK-RAW-ENGLISH-LABELS-1 (D-340): display label for stored Speaking topics."""

from services import pdf_generator
from services.speaking_topic_label import SPEAKING_TOPIC_LABELS, topic_label


def test_custom_questions_reads_vietnamese():
    assert topic_label("Custom questions") == "Câu hỏi tự soạn"


def test_other_topics_and_non_strings_untouched():
    assert topic_label("Describe a place you like to relax") == "Describe a place you like to relax"
    assert topic_label("custom questions") == "custom questions"
    assert topic_label("—") == "—"
    assert topic_label(None) is None


def test_table_matches_frontend_table():
    # Same content as frontend/lib/speaking-topic-label.mjs (asserted there too).
    assert SPEAKING_TOPIC_LABELS == {"Custom questions": "Câu hỏi tự soạn"}


def test_pdf_generator_uses_the_shared_helper():
    assert pdf_generator.topic_label is topic_label
