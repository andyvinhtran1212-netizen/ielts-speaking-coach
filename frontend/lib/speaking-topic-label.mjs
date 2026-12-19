// SPK-RAW-ENGLISH-LABELS-1 (D-340): display label for a stored Speaking topic.
// Only the text shown to the learner changes; the stored/sent value (e.g. the
// "Luyện lại chủ đề này" POST /sessions body) stays the raw topic.
// Keep this table identical to backend/services/speaking_topic_label.py.

/** @type {Readonly<Record<string, string>>} */
export const SPEAKING_TOPIC_LABELS = Object.freeze({
  'Custom questions': 'Câu hỏi tự soạn',
});

/**
 * @param {unknown} topic
 * @returns {string}
 */
export function topicLabel(topic) {
  if (typeof topic !== 'string') return '';
  return Object.prototype.hasOwnProperty.call(SPEAKING_TOPIC_LABELS, topic) ? SPEAKING_TOPIC_LABELS[topic] : topic;
}
