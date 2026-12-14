import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  listeningCardItemText,
  listeningCardScoreText,
  splitListeningCardScore,
} from '../lib/listening-card-facts.mjs';

describe('listening-card-facts model', () => {
  test('listeningCardItemText prefers source_item_count and avoids inventing unsubmitted/self-check counts', () => {
    assert.equal(listeningCardItemText({ source_item_count: 10 }), '10 câu');
    assert.equal(
      listeningCardItemText({ source_item_count: null, user_submitted_attempt_count: 0 }),
      null,
    );
    assert.equal(
      listeningCardItemText({
        source_item_count: null,
        max_score: 8,
        score_mode: 'scored',
        user_submitted_attempt_count: 1,
      }),
      '8 câu chấm điểm',
    );
    assert.equal(
      listeningCardItemText({
        source_item_count: null,
        max_score: 0,
        score_mode: 'self_check_only',
        user_submitted_attempt_count: 1,
      }),
      null,
    );
    assert.equal(
      listeningCardItemText({
        source_item_count: null,
        max_score: 8,
        score_mode: 'self_check_only',
        user_submitted_attempt_count: 1,
      }),
      null,
    );
  });

  test('listeningCardScoreText formats ratio, denominator-free fallback, self_check_only, and mixed note', () => {
    assert.equal(
      listeningCardScoreText({ user_best_score: 7, max_score: 10, score_mode: 'scored' }),
      'Điểm tốt nhất 7/10',
    );
    assert.equal(
      listeningCardScoreText({ user_best_score: 7, max_score: null, score_mode: 'scored' }),
      'Điểm tốt nhất 7',
    );
    assert.equal(
      listeningCardScoreText({ user_best_score: 8, max_score: 0, score_mode: 'scored' }),
      'Điểm tốt nhất 8',
    );
    assert.equal(
      listeningCardScoreText({
        user_best_score: null,
        max_score: 0,
        score_mode: 'self_check_only',
        user_submitted_attempt_count: 1,
      }),
      'Đã làm · Tự đối chiếu',
    );
    assert.equal(
      listeningCardScoreText({
        user_best_score: 7,
        max_score: 10,
        score_mode: 'mixed',
        self_check_count: 2,
      }),
      'Điểm tốt nhất 7/10 · 2 câu tự đối chiếu',
    );
    assert.equal(
      listeningCardScoreText({ user_best_score: null, max_score: null, score_mode: '' }),
      null,
    );
  });

  test('splitListeningCardScore isolates highlighted ratio while keeping self-check plain', () => {
    assert.deepEqual(splitListeningCardScore('Điểm tốt nhất 7/10 · 2 câu tự đối chiếu'), {
      prefix: 'Điểm tốt nhất ',
      highlight: '7/10',
      suffix: ' · 2 câu tự đối chiếu',
    });
    assert.deepEqual(splitListeningCardScore('Đã làm · Tự đối chiếu'), {
      prefix: 'Đã làm · Tự đối chiếu',
      highlight: null,
      suffix: '',
    });
    assert.equal(splitListeningCardScore(null), null);
  });
});
