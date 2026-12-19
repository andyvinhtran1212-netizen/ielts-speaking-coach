// SPK-RAW-ENGLISH-LABELS-1 (D-340): display-only label for stored Speaking topics.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { SPEAKING_TOPIC_LABELS, topicLabel } from '../lib/speaking-topic-label.mjs';

test('maps the raw "Custom questions" topic to Vietnamese', () => {
  assert.equal(topicLabel('Custom questions'), 'Câu hỏi tự soạn');
});

test('leaves every other topic, and non-strings, untouched', () => {
  assert.equal(topicLabel('Describe a place you like to relax'), 'Describe a place you like to relax');
  assert.equal(topicLabel('custom questions'), 'custom questions');
  assert.equal(topicLabel('toString'), 'toString');
  assert.equal(topicLabel(null), '');
  assert.equal(topicLabel(undefined), '');
});

test('the table is the one the backend PDF uses', () => {
  assert.deepEqual({ ...SPEAKING_TOPIC_LABELS }, { 'Custom questions': 'Câu hỏi tự soạn' });
});
