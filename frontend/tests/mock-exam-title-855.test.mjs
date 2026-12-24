import assert from 'node:assert/strict';
import test from 'node:test';

import { normalizeMockExamState } from '../lib/mock-exam-model.mjs';
import { EXAM_ROOM_STRINGS_EN } from '../lib/exam-room/strings-en.mjs';
import { EXAM_ROOM_STRINGS_VI } from '../lib/exam-room/strings-vi.mjs';

const baseSitting = (examOver = {}) => ({
  sitting: { id: 's-1', status: 'lrw_in_progress' },
  exam: {
    listening_test_id: 'l-1',
    reading_test_code: 'R-01',
    reading_title: 'Reading Paper Title',
    has_speaking: true,
    ...examOver,
  },
  active_section: 'reading',
  section_time_left_seconds: 600,
});

test('855: normalizes examTitle with fallback chain examTitle -> readingTitle -> code', () => {
  const full = normalizeMockExamState(baseSitting({ exam_title: 'IELTS Mock Tháng 12' }));
  assert.equal(full.exam.examTitle, 'IELTS Mock Tháng 12');
  assert.equal(full.exam.examTitle || full.exam.readingTitle || 'CODE', 'IELTS Mock Tháng 12');

  const noReading = normalizeMockExamState(baseSitting({ exam_title: 'Mock Speaking', reading_title: null }));
  assert.equal(noReading.exam.examTitle, 'Mock Speaking');
  assert.equal(noReading.exam.examTitle || noReading.exam.readingTitle || 'CODE', 'Mock Speaking');

  const noTitleWithReading = normalizeMockExamState(baseSitting({ exam_title: null }));
  assert.equal(noTitleWithReading.exam.examTitle, '');
  assert.equal(noTitleWithReading.exam.examTitle || noTitleWithReading.exam.readingTitle || 'CODE', 'Reading Paper Title');

  const neither = normalizeMockExamState(baseSitting({ exam_title: null, reading_title: null }));
  assert.equal(neither.exam.examTitle || neither.exam.readingTitle || 'MOCK-CODE', 'MOCK-CODE');
});

test('855: fiveLeft strings updated to Under 5 minutes / Còn dưới 5 phút', () => {
  assert.equal(EXAM_ROOM_STRINGS_EN.fiveLeft, 'Under 5 minutes');
  assert.equal(EXAM_ROOM_STRINGS_VI.fiveLeft, 'Còn dưới 5 phút');
});
