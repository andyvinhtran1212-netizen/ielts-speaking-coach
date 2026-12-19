"""Display label for a stored Speaking topic (SPK-RAW-ENGLISH-LABELS-1, D-340).

Only what the learner reads changes; the stored topic value is untouched.
Keep this table identical to frontend/lib/speaking-topic-label.mjs.
"""

SPEAKING_TOPIC_LABELS: dict[str, str] = {
    "Custom questions": "Câu hỏi tự soạn",
}


def topic_label(topic):
    """Return the Vietnamese label for a known raw topic, else the topic itself."""
    if not isinstance(topic, str):
        return topic
    return SPEAKING_TOPIC_LABELS.get(topic, topic)
