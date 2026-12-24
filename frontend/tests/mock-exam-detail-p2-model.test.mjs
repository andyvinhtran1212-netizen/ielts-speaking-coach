import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildLegacyMockRedirectTarget,
  computeAnalysisSummary,
  INSUFFICIENT_ANALYTICS_COPY,
  makeReleaseRequestKey,
  normalizeReviewRosterSummary,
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
});

test('computeAnalysisSummary reports insufficient copy below threshold and never 0', () => {
  const rows = normalizeReviewRosterSummary([
    { sitting_id: 's1', status: 'reviewed', final_bands: { listening: 6.5, overall: 6.5 } },
    { sitting_id: 's2', status: 'released', final_bands: { listening: 7.0, overall: 7.0 } },
  ]);
  const summary = computeAnalysisSummary(rows, 5);
  assert.equal(summary.overall.sufficient, false);
  assert.equal(summary.overall.average, null);
  assert.equal(summary.skills[0].sufficient, false);
  assert.equal(summary.skills[0].average, null);
  assert.equal(INSUFFICIENT_ANALYTICS_COPY, 'Chưa đủ bài để tính');
});

test('computeAnalysisSummary computes rounded averages when sample meets threshold', () => {
  const rows = normalizeReviewRosterSummary([
    { sitting_id: 's1', status: 'released', final_bands: { listening: 6.0, overall: 6.0 } },
    { sitting_id: 's2', status: 'released', final_bands: { listening: 6.5, overall: 6.5 } },
    { sitting_id: 's3', status: 'reviewed', final_bands: { listening: 7.0, overall: 7.0 } },
    { sitting_id: 's4', status: 'reviewed', final_bands: { listening: 7.5, overall: 7.5 } },
    { sitting_id: 's5', status: 'released', final_bands: { listening: 8.0, overall: 8.0 } },
  ]);
  const summary = computeAnalysisSummary(rows, 5);
  assert.equal(summary.overall.sufficient, true);
  assert.equal(summary.overall.average, 7.0);
  assert.equal(summary.skills[0].average, 7.0);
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

test('shouldRotateReleaseRequestKey rotates only on 409 running or stopped', () => {
  assert.match(makeReleaseRequestKey(), /^rel-/);
  assert.equal(shouldRotateReleaseRequestKey({ status: 409, message: 'Đợt trả đang chạy' }), true);
  assert.equal(shouldRotateReleaseRequestKey({ status: 409, message: 'Đợt trả đã dừng giữa chừng' }), true);
  assert.equal(shouldRotateReleaseRequestKey({ status: 409, message: 'Tên kỳ thi không khớp' }), false);
  assert.equal(shouldRotateReleaseRequestKey({ status: 500, message: 'đang chạy' }), false);
});
