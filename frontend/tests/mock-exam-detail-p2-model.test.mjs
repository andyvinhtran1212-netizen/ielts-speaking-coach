import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLegacyMockRedirectTarget,
  INSUFFICIENT_ANALYTICS_COPY,
  makeReleaseRequestKey,
  normalizeAnalysis,
  normalizeFinalBands,
  normalizeReleaseOutcome,
  normalizeReleaseRoster,
  RELEASE_INCOMPLETE_COPY,
  releaseRouteUnavailable,
  SCORE_EDIT_FEEDBACK_WARNING,
  scoreEditNeedsFeedbackWarning,
  shouldRotateReleaseRequestKey,
  validateScoreEdit,
} from '../lib/mock-exam-detail-model.mjs';

test('buildLegacyMockRedirectTarget preserves params and skips embed=1', () => {
  assert.equal(
    buildLegacyMockRedirectTarget('mock-reviews', {
      mock_exam_id: 'ex-1',
      review_id: 'rev-9',
      sitting_id: 'sit-4',
    }),
    '/admin/mock-tests/ex-1?tab=cham&review_id=rev-9&sitting_id=sit-4&mock_exam_id=ex-1',
  );
  assert.equal(
    buildLegacyMockRedirectTarget('mock-live', { exam_id: 'ex-2' }),
    '/admin/mock-tests/ex-2?tab=theo-doi',
  );
  assert.equal(
    buildLegacyMockRedirectTarget('mock-exams', { exam_id: 'ex-3' }),
    '/admin/mock-tests/ex-3?tab=de',
  );
  assert.equal(
    buildLegacyMockRedirectTarget('mock-reviews', { mock_exam_id: 'ex-1', embed: '1' }),
    null,
  );
  assert.equal(buildLegacyMockRedirectTarget('mock-live', {}), '/admin/mock-tests');
  assert.equal(buildLegacyMockRedirectTarget('mock-reviews', {}), '/admin/mock-tests');
  assert.equal(buildLegacyMockRedirectTarget('mock-exams', {}), null, 'the paper library stays reachable');
  assert.equal(buildLegacyMockRedirectTarget('mock-exams', { mock_exam_id: ' ' }), null);
});

// Shape of backend `analysis()` (mục 840): a figure under the minimum is null.
const ANALYSIS = {
  band_dist_min_papers: 5,
  band_distribution: { listening: [{ band: 6, count: 2 }, { band: 6.5, count: 3 }], reading: null, writing: null, speaking: null },
  band_median: { listening: 6.5, reading: null, writing: null, speaking: null },
  top_wrong: { listening: [{ q_num: 7, attempted: 5, wrong: 4, blank: 1, expected: 'B', wrong_rate: 0.8, top_wrong_answer: { answer: 'C', count: 3 } }], reading: null },
  by_question_type: { listening: [{ question_type: 'multiple_choice', correct: 6, total: 10, rate: 0.6 }], reading: null },
  pacing: [],
  vs_previous: null,
  writing_criteria_median: { task1: { essays: 2, main_criterion: null, coherence_cohesion: null, lexical_resource: null, grammatical_range: null }, task2: null },
  sources_failed: ['vs_previous'],
};

test('normalizeAnalysis keeps a figure under the minimum null, never 0, and names unread sources', () => {
  const out = normalizeAnalysis(ANALYSIS);
  assert.equal(out.skills[0].median, 6.5);
  assert.deepEqual(out.skills[0].distribution, [{ band: 6, count: 2 }, { band: 6.5, count: 3 }]);
  assert.equal(out.skills[1].median, null);
  assert.equal(out.skills[1].distribution, null);
  assert.equal(out.questions[1].topWrong, null);
  assert.deepEqual(out.questions[0].topWrong, [{ number: '7', wrong: 4, attempted: 5, commonAnswer: 'C' }]);
  assert.equal(out.writing[0].criteria.every((c) => c.median === null), true);
  assert.deepEqual(out.sourcesFailed, ['vs_previous']);
  assert.equal('overall' in out, false);
  assert.equal(normalizeAnalysis({ items: [] }), null);
  assert.equal(INSUFFICIENT_ANALYTICS_COPY, 'Chưa đủ bài để tính');
});

test('normalizeReleaseRoster reads the /roster contract and refuses any other shape', () => {
  const row = (id, status) => ({
    sitting_id: id, review_id: `r-${id}`, student_name: id, sitting_status: 'all_submitted',
    listening: { score: 30, max: 40, band: 7 }, reading: { score: null, max: null, band: null },
    writing: { band: null, band_is_final: false }, speaking: { count: 0, band: null, band_is_final: false },
    review_status: status, retest_flags: {}, retest_skills: [],
  });
  const out = normalizeReleaseRoster({
    roster: [
      row('a', 'reviewed'),
      { ...row('b', 'released'), release_incomplete: true },
      row('c', 'claimed'),
    ],
  });
  assert.deepEqual(
    out.rows.map((r) => [r.isReady, r.isReleased, r.releaseIncomplete]),
    [[true, false, false], [false, true, true], [false, false, false]],
  );
  assert.equal(RELEASE_INCOMPLETE_COPY, 'Đã công bố nhưng học viên chưa xem được. Bấm công bố lại.');
  assert.equal(normalizeReleaseRoster({ items: [] }), null);
});

test('normalizeReleaseOutcome names every skipped learner', () => {
  const rows = [{ sittingId: 's-1', reviewId: 'r', studentName: 'Nguyễn An', isReady: true, isReleased: false }];
  assert.deepEqual(
    normalizeReleaseOutcome({ released: 0, partial: 0, skipped: 1, skipped_items: [{ sitting_id: 's-1', reason: 'Chưa nhận bài.' }] }, rows).skippedItems,
    [{ sittingId: 's-1', studentName: 'Nguyễn An', reason: 'Chưa nhận bài.' }],
  );
  assert.equal(normalizeReleaseOutcome({ ok: true }), null);
});

test('normalizeFinalBands leaves out a skill without a band', () => {
  assert.deepEqual(normalizeFinalBands({ review: { final_bands: { listening: 6.5, writing: null, overall: 6.5 } } }), { listening: 6.5 });
  assert.equal(normalizeFinalBands({}), null);
});

test('score edit validation and feedback warning copy', () => {
  assert.equal(scoreEditNeedsFeedbackWarning('writing'), true);
  assert.equal(scoreEditNeedsFeedbackWarning('speaking'), true);
  assert.equal(scoreEditNeedsFeedbackWarning('listening'), false);
  assert.equal(scoreEditNeedsFeedbackWarning('reading'), false);
  assert.equal(SCORE_EDIT_FEEDBACK_WARNING, 'Điểm trong bài chữa đã trả không đổi theo.');

  assert.equal(validateScoreEdit({ skill: 'reading', band: '6.3', reason: 'Chấm lại' }).ok, false);
  assert.equal(validateScoreEdit({ skill: 'reading', band: '6.5', reason: 'a' }).ok, false);
  assert.deepEqual(validateScoreEdit({ skill: 'writing', band: '7.5', reason: 'Phúc khảo' }), {
    ok: true,
    skill: 'writing',
    band: 7.5,
    reason: 'Phúc khảo',
  });
});

test('the request key changes only on 409 release_in_progress', () => {
  assert.match(makeReleaseRequestKey(), /^rel-/);
  const err = (status, code) => ({ status, detail: { code, message: 'x' } });
  assert.equal(shouldRotateReleaseRequestKey(err(409, 'release_in_progress')), true);
  assert.equal(shouldRotateReleaseRequestKey(err(409, 'partial_release_disabled')), false);
  assert.equal(shouldRotateReleaseRequestKey(err(409, 'audiences_disabled')), false);
  assert.equal(shouldRotateReleaseRequestKey(err(503, 'release_unavailable')), false);
  assert.equal(shouldRotateReleaseRequestKey(new TypeError('Failed to fetch')), false);
  assert.equal(releaseRouteUnavailable(err(409, 'audiences_disabled')), true);
  assert.equal(releaseRouteUnavailable(err(409, 'release_in_progress')), false);
});
