"""Display label for a stored Speaking topic (SPK-RAW-ENGLISH-LABELS-1, D-340).

Only what the learner reads changes; the stored topic value is untouched.
SPK-FULLTEST-TOPIC-JOIN-1 (D-348): a Full Test stores its part topics joined by
"|||"; for display the parts are trimmed, blanks and repeats dropped (first
occurrence wins), each part labelled, then joined with " · ".
Keep the rules identical to frontend/lib/speaking-topic-label.mjs; both tests
read frontend/tests/fixtures/speaking-topic-label-cases.json.
"""

SPEAKING_TOPIC_LABELS: dict[str, str] = {
    "Custom questions": "Câu hỏi tự soạn",
}

FULL_TEST_TOPIC_SEPARATOR = "|||"


def _label_one(topic: str) -> str:
    return SPEAKING_TOPIC_LABELS.get(topic, topic)


def topic_label(topic) -> str:
    """Return the display label for a stored topic; '' for a missing topic."""
    if not isinstance(topic, str):
        return ""
    if FULL_TEST_TOPIC_SEPARATOR not in topic:
        return _label_one(topic)
    parts: list[str] = []
    for raw in topic.split(FULL_TEST_TOPIC_SEPARATOR):
        part = raw.strip()
        if part and part not in parts:
            parts.append(part)
    return " · ".join(_label_one(p) for p in parts)
