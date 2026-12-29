import assert from 'node:assert/strict';
import test from 'node:test';

import {
  bandMismatchFieldText,
  normalizeReviewRoster,
  releaseMismatchSummary,
  speakingSavedMismatchText,
} from '../lib/admin-mock-reviews-model.mjs';

function makeRosterRow(id, name, bandMismatches) {
  const base = {
    sitting_id: id,
    review_id: `rev-${id}`,
    student_name: name,
    sitting_status: 'submitted',
    listening: { score: 23, max: 40, band: 6 },
    reading: { score: 23, max: 40, band: 6 },
    writing: { task1_wc: 160, task2_wc: 260, task1_essay_id: null, task2_essay_id: null, band: 6, band_is_final: true },
    speaking: { count: 1, band: 6, band_is_final: true },
    review_status: 'reviewed',
    claimed: true,
    needs_retest: false,
    retest_flags: {},
  };
  if (bandMismatches !== undefined) base.band_mismatches = bandMismatches;
  return base;
}

test('field and speaking-saved copy read bandMismatches verbatim', () => {
  const detail = {
    review: {
      bandMismatches: [
        { skill: 'speaking', final: 6, graded: 7 },
        { skill: 'writing', final: 6, graded: 7 },
      ],
    },
  };
  assert.equal(bandMismatchFieldText(detail, 'speaking'), 'Bài chấm đang là 7.0, khác band đã chốt 6.0.');
  assert.equal(bandMismatchFieldText(detail, 'writing'), 'Bài chấm đang là 7.0, khác band đã chốt 6.0.');
  assert.equal(bandMismatchFieldText(detail, 'reading'), '');
  assert.equal(
    speakingSavedMismatchText(detail),
    'Đã lưu bài chấm Speaking 7.0. Band đã chốt vẫn là 6.0. Muốn đổi, bạn sửa ô Speaking rồi bấm Lưu & chốt band.',
  );
  assert.equal(speakingSavedMismatchText({ review: { bandMismatches: [] } }), null);
});

test('releaseMismatchSummary handles missing field as unknown and caps at 5 lines', () => {
  const missing = normalizeReviewRoster({ roster: [makeRosterRow('s1', 'Em A', undefined)] });
  assert.equal(missing.rows[0].bandMismatches, null);
  assert.deepEqual(releaseMismatchSummary(missing.rows), { unknown: true, lines: [], remaining: 0 });

  const many = normalizeReviewRoster({
    roster: Array.from({ length: 7 }, (_, i) =>
      makeRosterRow(`s${i}`, `Em ${i + 1}`, [{ skill: 'speaking', final: 6, graded: 7 }]),
    ),
  });
  const summary = releaseMismatchSummary(many.rows);
  assert.equal(summary.unknown, false);
  assert.equal(summary.lines.length, 5);
  assert.equal(summary.lines[0], 'Em 1: Speaking chốt 6.0, bài chấm 7.0');
  assert.equal(summary.remaining, 2);
});
