// LIS-REVIEW-RETRY-FIRST-1 (D-178, backlog 140): the "Thử lại câu sai trước" model.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  listeningHideQuestionMarkers,
  listeningRecheckPath,
  listeningRetryCandidate,
  listeningRetryHides,
  listeningRetryOffered,
  listeningRetryProgress,
  listeningRetryProgressLabel,
  listeningRetryResult,
} from '../lib/listening-review-retry-model.mjs';

const wrong = { q_num: 1, correct: false, user_answer: 'Brighten', question_type: 'dictation_gap_fill' };
const blank = { q_num: 2, correct: false, user_answer: '', question_type: 'dictation_short_answer' };
const right = { q_num: 3, correct: true, user_answer: 'car', question_type: 'dictation_gap_fill' };
const mcq = { q_num: 4, correct: false, user_answer: 'A', question_type: 'mcq_3option' };
const selfCheck = { q_num: 5, correct: null, self_check: true, user_answer: 'x', question_type: 'dictation_gap_fill' };
const keepChange = { q_num: 6, correct: false, user_answer: 'KEEP', question_type: 'keep_change' };
const withOptions = { q_num: 7, correct: false, user_answer: 'B', question_type: 'dictation_gap_fill',
  question_context: { options: [{ letter: 'A', text: 'x' }] } };
const grouped = { q_num: 8, correct: false, user_answer: 'C', unordered_answer_group: { question_numbers: [8, 9] } };
const review = [wrong, blank, right, mcq, selfCheck, keepChange, withOptions, grouped];

test('only wrong or blank typed questions are offered', () => {
  assert.deepEqual(review.filter(listeningRetryCandidate).map((item) => item.q_num), [1, 2]);
});

test('the toggle needs the server owner flag; hidden on preview, report-only, without an attempt or a candidate', () => {
  const data = { attemptId: 'a1', preview: false, scoringPolicy: 'diagnostic', retryAllowed: true, review };
  assert.equal(listeningRetryOffered(data), true);
  assert.equal(listeningRetryOffered({ ...data, preview: true }), false);
  assert.equal(listeningRetryOffered({ ...data, scoringPolicy: 'report_only' }), false);
  assert.equal(listeningRetryOffered({ ...data, attemptId: null }), false);
  assert.equal(listeningRetryOffered({ ...data, review: [right, mcq, selfCheck] }), false);
  assert.equal(listeningRetryOffered(null), false);
  // Fails closed: not the owner, or an older payload without the flag.
  assert.equal(listeningRetryOffered({ ...data, retryAllowed: false }), false);
  const { retryAllowed: _omitted, ...withoutFlag } = data;
  assert.equal(listeningRetryOffered(withoutFlag), false);
});

test('a candidate stays hidden until its one re-try; others never hide; off restores all', () => {
  const results = new Map();
  const on = { on: true, results };
  assert.equal(listeningRetryHides(wrong, on), true);
  assert.equal(listeningRetryHides(blank, on), true);
  for (const item of [right, mcq, selfCheck, keepChange, withOptions, grouped]) {
    assert.equal(listeningRetryHides(item, on), false, `q${item.q_num}`);
  }
  results.set(1, 'incorrect');
  assert.equal(listeningRetryHides(wrong, on), false);
  assert.equal(listeningRetryHides(blank, { on: false, results: new Map() }), false);
});

test('progress counts re-tried and right re-tries of the offered questions', () => {
  const results = new Map([[1, 'correct'], [3, 'correct']]);
  const progress = listeningRetryProgress(review, results);
  assert.deepEqual(progress, { done: 1, correct: 1, total: 2 });
  assert.equal(listeningRetryProgressLabel(progress), 'Nghe lại: 1/2 · đúng 1');
  assert.equal(listeningRetryProgressLabel(listeningRetryProgress(review, new Map())), 'Nghe lại: 0/2');
  assert.equal(listeningRetryProgressLabel(listeningRetryProgress(review, new Map([[2, 'unavailable']]))), 'Nghe lại: 1/2 · đúng 0');
});

test('answer markers are removed from transcript text', () => {
  assert.equal(listeningHideQuestionMarkers('The city is (Q1) Brighton and (Q12) the code'), 'The city is Brighton and the code');
  assert.equal(listeningHideQuestionMarkers(null), '');
});

test('recheck path and result mapping', () => {
  assert.equal(listeningRecheckPath('a b', 3), '/api/listening/tests/attempts/a%20b/questions/3/recheck');
  assert.equal(listeningRetryResult({ q_num: 1, correct: true }, null), 'correct');
  assert.equal(listeningRetryResult({ q_num: 1, correct: false }, null), 'incorrect');
  assert.equal(listeningRetryResult(null, { status: 422 }), 'unavailable');
  assert.equal(listeningRetryResult(null, { status: 500 }), null);
  assert.equal(listeningRetryResult(null, new Error('offline')), null);
  assert.equal(listeningRetryResult({}, null), null);
});
