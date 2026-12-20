// SPK-RAW-ENGLISH-LABELS-1 (D-340): display label for a stored Speaking topic.
// Only the text shown to the learner changes; the stored/sent value (e.g. the
// "Luyện lại chủ đề này" POST /sessions body) stays the raw topic.
// SPK-FULLTEST-TOPIC-JOIN-1 (D-348): a Full Test stores its part topics joined
// by "|||" (questions.py splits it to build questions). For display, the parts
// are trimmed, blanks and repeats dropped (first occurrence wins), each part
// labelled, then joined with " · ". The stored value is never rewritten.
// Keep the rules identical to backend/services/speaking_topic_label.py; both
// tests read the shared cases in frontend/tests/fixtures/speaking-topic-label-cases.json.

/** @type {Readonly<Record<string, string>>} */
export const SPEAKING_TOPIC_LABELS = Object.freeze({
  'Custom questions': 'Câu hỏi tự soạn',
});

export const FULL_TEST_TOPIC_SEPARATOR = '|||';

/** @param {string} topic */
function labelOne(topic) {
  return Object.prototype.hasOwnProperty.call(SPEAKING_TOPIC_LABELS, topic) ? SPEAKING_TOPIC_LABELS[topic] : topic;
}

/**
 * @param {unknown} topic
 * @returns {string}
 */
export function topicLabel(topic) {
  if (typeof topic !== 'string') return '';
  if (!topic.includes(FULL_TEST_TOPIC_SEPARATOR)) return labelOne(topic);
  /** @type {string[]} */
  const parts = [];
  for (const raw of topic.split(FULL_TEST_TOPIC_SEPARATOR)) {
    const part = raw.trim();
    if (part && !parts.includes(part)) parts.push(part);
  }
  return parts.map(labelOne).join(' · ');
}
