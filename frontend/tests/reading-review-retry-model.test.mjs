// READING-REVIEW-RETRY-FIRST-1 (D-751): what may be tried again, and with which values.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  readingRetryCandidate,
  readingRetryControl,
  readingRetryHides,
  readingRetryOffered,
  readingRetryProgressLabel,
  readingRetryResult,
} from '../lib/reading-review-retry-model.mjs';
import { normalizeReadingReview } from '../lib/reading-review-model.mjs';

const item = (over = {}) => ({ q_num: 1, correct: false, user_answer: 'x', expected: 'y', question_type: 'short_answer', ...over });
const values = (over) => readingRetryControl(item(over))?.choices?.map((choice) => choice.value);

test('choice questions send exactly what the exam room sends', () => {
  assert.deepEqual(values({ question_type: 'true_false_not_given' }), ['TRUE', 'FALSE', 'NOT GIVEN']);
  assert.deepEqual(values({ question_type: 'yes_no_not_given' }), ['YES', 'NO', 'NOT GIVEN']);
  const labelled = [{ label: 'A', text: 'a river' }, { label: 'B', text: 'a lake' }];
  assert.deepEqual(values({ question_type: 'mcq_single', question_context: { options: labelled } }), ['A', 'B']);
  assert.deepEqual(values({ question_type: 'mcq_single', question_context: { options: [{ text: 'a river' }, 'a lake'] } }), ['a river', 'a lake']);
  assert.deepEqual(values({ question_type: 'summary_completion', question_context: { options: labelled } }), ['A', 'B']);
});

test('typed kinds get a text box; the rest are not offered', () => {
  for (const question_type of ['short_answer', 'summary_completion', 'diagram_label_completion', 'table_completion']) {
    assert.deepEqual(readingRetryControl(item({ question_type })), { kind: 'text' });
  }
  for (const question_type of ['matching_headings', 'matching_information', 'matching_features', 'mcq_multi', '', 'unknown']) {
    assert.equal(readingRetryCandidate(item({ question_type })), false, question_type);
  }
  assert.equal(readingRetryCandidate(item({ question_type: 'mcq_single' })), false, 'no options');
  assert.equal(readingRetryCandidate(item({ question_type: 'mcq_single', question_context: { options: ['one'] } })), false);
  assert.equal(readingRetryCandidate(item({ question_type: 'mcq_single', group: 'grouped_mcq_single',
    question_context: { options: ['one', 'two'] } })), false);
});

test('only wrong or blank questions without a guided explanation', () => {
  assert.equal(readingRetryCandidate(item()), true);
  assert.equal(readingRetryCandidate(item({ user_answer: '' })), true);
  assert.equal(readingRetryCandidate(item({ correct: true })), false);
  assert.equal(readingRetryCandidate(item({ web_explanation_object: {} })), false);
});

test('offered only when the server allows it', () => {
  const data = { retryAllowed: true, preview: false, attemptId: 'a', review: [item()] };
  assert.equal(readingRetryOffered(data), true);
  for (const over of [{ retryAllowed: undefined }, { preview: true }, { attemptId: null }, { review: [item({ correct: true })] }]) {
    assert.equal(readingRetryOffered({ ...data, ...over }), false);
  }
});

test('the normalizer needs an explicit true', () => {
  const payload = { status: 'submitted', attempt_id: 'a', score: 0, max_score: 1,
    passages: [{ passage_order: 1 }], review: [{ ...item(), passage_order: 1 }] };
  assert.equal(normalizeReadingReview(payload).retryAllowed, false);
  assert.equal(normalizeReadingReview({ ...payload, retry_allowed: 'yes' }).retryAllowed, false);
  assert.equal(normalizeReadingReview({ ...payload, retry_allowed: true }).retryAllowed, true);
  assert.equal(normalizeReadingReview({ ...payload, retry_allowed: true, preview: true }).retryAllowed, false);
});

test('hides until tried once, and counts without calling it progress', () => {
  const review = [item(), item({ q_num: 2 }), item({ q_num: 3, correct: true })];
  const results = new Map();
  assert.equal(readingRetryHides(review[0], { on: false, results }), false);
  assert.equal(readingRetryHides(review[0], { on: true, results }), true);
  assert.equal(readingRetryHides(review[2], { on: true, results }), false);
  assert.equal(readingRetryProgressLabel(review, results), 'Đọc lại: 0/2');
  results.set(1, 'correct').set(2, 'unavailable');
  assert.equal(readingRetryHides(review[0], { on: true, results }), false);
  assert.equal(readingRetryProgressLabel(review, results), 'Đọc lại: 2/2 · đúng 1');
});

test('404 and 422 open the answer; anything else can be sent again', () => {
  assert.equal(readingRetryResult({ correct: true }, null), 'correct');
  assert.equal(readingRetryResult({ correct: false }, null), 'incorrect');
  for (const status of [404, 422]) assert.equal(readingRetryResult(null, { status }), 'unavailable');
  for (const status of [0, 401, 409, 500, 503]) assert.equal(readingRetryResult(null, { status }), null);
  assert.equal(readingRetryResult({}, null), null);
});
