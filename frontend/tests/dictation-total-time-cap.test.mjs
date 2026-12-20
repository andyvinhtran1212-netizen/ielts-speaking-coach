/**
 * DICT-TOTAL-TIME-CAP-1 (D-344, backlog 322): the dictation "Thời gian" total
 * no longer grows with the time a session sat idle. Calls the real controller
 * functions (TESTPOLICY-0057).
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DICTATION_SENTENCE_TIME_CAP_SECONDS,
  dictationCompletionSentences,
  dictationSentenceSeconds,
  dictationTotalSeconds,
  formatDictationTime,
} from '../lib/listening-dictation-controller.mjs';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-19T01:00:00Z');

describe('DICT-TOTAL-TIME-CAP-1', () => {
  test('a sentence left open for 10 hours is sent as 600 seconds', () => {
    assert.equal(DICTATION_SENTENCE_TIME_CAP_SECONDS, 600);
    assert.equal(dictationSentenceSeconds(T0, T0 + 10 * HOUR), 600);
    assert.equal(dictationSentenceSeconds(T0, T0 + 42_400), 42);
    assert.equal(dictationSentenceSeconds(0, T0), 0);
    assert.equal(dictationSentenceSeconds(T0, T0 - 5_000), 0);
  });

  test('resuming after 3 days does not add the 3 days to the total', () => {
    // The session started 3 days ago; each sentence is timed on its own.
    const first = dictationSentenceSeconds(T0, T0 + 40_000);
    const second = dictationSentenceSeconds(T0 + 3 * DAY, T0 + 3 * DAY + 30_000);
    const total = dictationTotalSeconds([{ time_seconds: first }, { time_seconds: second }, null]);
    assert.equal(total, 70);
    assert.equal(formatDictationTime(total), '1 phút 10 giây');
  });

  test('no sentence with a time → no total, shown as "—"', () => {
    assert.equal(dictationTotalSeconds([null, null]), null);
    assert.equal(dictationTotalSeconds([{ time_seconds: null }, null]), null);
    assert.equal(dictationTotalSeconds([]), null);
    assert.equal(formatDictationTime(dictationTotalSeconds([null])), '—');
  });

  test('a restored sentence saved at 5000 s keeps 5000 in the payload and counts 600 in the total', () => {
    const results = [
      { user_text: 'Old one.', listen_count: 4, time_seconds: 5000 },
      { user_text: 'New one.', listen_count: 1, time_seconds: 20 },
    ];
    assert.deepEqual(dictationCompletionSentences(results), [
      { sentence_idx: 0, user_transcript: 'Old one.', listen_count: 4, time_seconds: 5000 },
      { sentence_idx: 1, user_transcript: 'New one.', listen_count: 1, time_seconds: 20 },
    ]);
    assert.equal(dictationTotalSeconds(results), 620);
  });

  test('the completion payload carries exactly the time each sentence was graded with', () => {
    const sent = [
      dictationSentenceSeconds(T0, T0 + 10 * HOUR),
      dictationSentenceSeconds(T0, T0 + 12_000),
    ];
    const results = sent.map((time_seconds, index) => ({ user_text: `S${index}`, listen_count: 1, time_seconds }));
    assert.deepEqual(dictationCompletionSentences(results).map((row) => row.time_seconds), sent);
  });

  test('formats hours as "x giờ y phút" and keeps the shorter formats', () => {
    assert.equal(formatDictationTime(3700), '1 giờ 1 phút');
    assert.equal(formatDictationTime(3600), '1 giờ 0 phút');
    assert.equal(formatDictationTime(45), '45 giây');
    assert.equal(formatDictationTime(125), '2 phút 5 giây');
    assert.equal(formatDictationTime(null), '—');
  });
});
