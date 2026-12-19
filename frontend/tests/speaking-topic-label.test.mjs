// SPK-RAW-ENGLISH-LABELS-1 (D-340) + SPK-FULLTEST-TOPIC-JOIN-1 (D-348):
// display-only label for stored Speaking topics.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { SPEAKING_TOPIC_LABELS, topicLabel } from '../lib/speaking-topic-label.mjs';

const { cases } = JSON.parse(
  readFileSync(new URL('./fixtures/speaking-topic-label-cases.json', import.meta.url), 'utf8'),
);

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

test('shared cases (same file as the backend test): Full Test topics join with " · "', () => {
  assert.ok(cases.length >= 5);
  for (const c of cases) {
    assert.equal(topicLabel(c.in), c.out, JSON.stringify(c.in));
  }
});

test('no shown label keeps the "|||" separator', () => {
  for (const c of cases) assert.ok(!topicLabel(c.in).includes('|||'), JSON.stringify(c.in));
});
