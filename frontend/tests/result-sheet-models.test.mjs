import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ESTIMATE_LINE, gradingSourceLine } from '../lib/result-grading-source-model.mjs';
import { AI_GRADING_NOTE, TEACHER_REVIEW_NOTE, pendingProgress } from '../lib/result-pending-model.mjs';
import { RETRY_CREDIT_UNITS, retryCreditLine } from '../lib/retry-credit-model.mjs';

// ── FR-051 ────────────────────────────────────────────────────────────────
test('grading source: the four lines of FR-051 from band_source and review_mode', () => {
  assert.equal(gradingSourceLine({ bandSource: 'ai', reviewMode: 'ai_instant' }).text, 'AI chấm, trả ngay');
  assert.equal(gradingSourceLine({ bandSource: 'ai', reviewMode: 'teacher_review' }).text, 'AI chấm, giáo viên duyệt rồi trả');
  assert.equal(gradingSourceLine({ bandSource: 'ai', reviewMode: null }).text, 'AI chấm, giáo viên duyệt rồi trả');
  for (const reviewMode of ['ai_instant', 'teacher_review', null, undefined]) {
    assert.equal(gradingSourceLine({ bandSource: 'teacher', reviewMode }).text, 'Giáo viên chấm');
  }
});

test('grading source: an absent review_mode claims no return path', () => {
  const line = gradingSourceLine({ bandSource: 'ai' });
  assert.equal(line.text, 'AI chấm');
  assert.doesNotMatch(line.text, /trả ngay|giáo viên/i);
});

test('grading source: the estimate sentence only for an AI band', () => {
  assert.equal(gradingSourceLine({ bandSource: 'ai', reviewMode: 'ai_instant' }).estimate, true);
  assert.equal(gradingSourceLine({ bandSource: 'teacher', reviewMode: 'teacher_review' }).estimate, false);
  assert.match(ESTIMATE_LINE, /ước lượng.*không phải điểm thi/);
});

test('grading source: unknown or missing source gives no line', () => {
  for (const bandSource of ['unknown', null, undefined, '', 'x']) {
    assert.equal(gradingSourceLine({ bandSource, reviewMode: 'ai_instant' }), null);
  }
  assert.equal(gradingSourceLine(null), null);
  assert.equal(gradingSourceLine(undefined), null);
});

test('grading source: entitlement source appended only when known', () => {
  assert.equal(gradingSourceLine({ bandSource: 'ai', reviewMode: 'ai_instant', creditSource: 'online' }).text, 'AI chấm, trả ngay · khoá online');
  assert.equal(gradingSourceLine({ bandSource: 'teacher', creditSource: 'class' }).text, 'Giáo viên chấm · lớp');
  assert.equal(gradingSourceLine({ bandSource: 'ai', reviewMode: 'ai_instant', creditSource: 'weird' }).text, 'AI chấm, trả ngay');
  assert.equal(gradingSourceLine({ bandSource: 'ai', reviewMode: 'ai_instant', creditSource: 'constructor' }).authority, null);
});

// ── FR-052 ────────────────────────────────────────────────────────────────
test('pending: AI grading through the teacher flow has 4 steps, current is the AI step', () => {
  for (const status of ['pending', 'grading']) {
    for (const reviewMode of ['teacher_review', null]) {
      const p = pendingProgress({ status, reviewMode });
      assert.deepEqual(p.steps.map((s) => s.label), ['Đã nộp', 'AI đang chấm', 'Giáo viên đang duyệt', 'Trả kết quả']);
      assert.equal(p.currentIndex, 1);
      assert.equal(p.note, AI_GRADING_NOTE);
    }
  }
});

test('pending: AI grading with ai_instant has 3 steps', () => {
  const p = pendingProgress({ status: 'grading', reviewMode: 'ai_instant' });
  assert.deepEqual(p.steps.map((s) => s.label), ['Đã nộp', 'AI đang chấm', 'Trả kết quả']);
  assert.equal(p.currentIndex, 1);
});

test('pending: an absent review_mode adds no teacher step while the AI works', () => {
  const p = pendingProgress({ status: 'pending' });
  assert.equal(p.steps.some((s) => s.key === 'teacher'), false);
});

test('pending: graded or reviewed means a teacher holds it, whatever the mode field says', () => {
  for (const status of ['graded', 'reviewed']) {
    for (const reviewMode of ['teacher_review', null, undefined]) {
      const p = pendingProgress({ status, reviewMode });
      assert.deepEqual(p.steps.map((s) => s.label), ['Đã nộp', 'AI đã chấm', 'Giáo viên đang duyệt', 'Trả kết quả']);
      assert.equal(p.currentIndex, 2);
      assert.equal(p.note, TEACHER_REVIEW_NOTE);
    }
  }
});

test('pending: delivered, failed and unknown statuses are not a waiting state', () => {
  for (const status of ['delivered', 'failed', '', undefined, 'zzz']) {
    assert.equal(pendingProgress({ status, reviewMode: null }), null);
  }
  assert.equal(pendingProgress(null), null);
});

test('pending: the model never carries a band or feedback field', () => {
  const p = pendingProgress({ status: 'graded', reviewMode: null, overall_band_score: 7, feedback_json: { a: 1 } });
  assert.deepEqual(Object.keys(p).sort(), ['currentIndex', 'note', 'steps']);
});

// ── FR-058 ────────────────────────────────────────────────────────────────
test('retry credit line: units and balance fill the FR-058 sentence', () => {
  assert.equal(
    retryCreditLine(RETRY_CREDIT_UNITS.writing, 5),
    'Làm lại sẽ dùng 1 lượt chấm AI. Bạn còn 5 lượt.',
  );
  assert.equal(
    retryCreditLine(RETRY_CREDIT_UNITS.writing, 5, 'Writing'),
    'Làm lại sẽ dùng 1 lượt chấm AI. Bạn còn 5 lượt chấm Writing.',
  );
  assert.match(retryCreditLine(3, 0), /Bạn còn 0 lượt/);
});

test('retry credit line: units follow the G04 table', () => {
  assert.deepEqual({ ...RETRY_CREDIT_UNITS }, {
    writing: 1, speaking_part2: 1, speaking_cluster: 1, speaking_full_test: 3, writing_full_test: 2,
  });
});

test('retry credit line: an unknown balance or bad units give no line, never a guess', () => {
  for (const balance of [null, undefined, -1, 1.5, '5', NaN]) assert.equal(retryCreditLine(1, balance), null);
  for (const units of [0, -1, null, undefined, 1.5, '1']) assert.equal(retryCreditLine(units, 5), null);
});
