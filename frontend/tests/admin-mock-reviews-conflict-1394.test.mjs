import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  formatReviewChangedBanner,
  isReviewChangedError,
  normalizeReviewDetail,
} from '../lib/admin-mock-reviews-model.mjs';

const makeDetail = (finalBands, { comment = '', flags = {}, version = 'a'.repeat(64) } = {}) => normalizeReviewDetail({
  decision_version: version,
  review: {
    id: 'r1', sitting_id: 's1', status: 'reviewed', claimed_by: 'a1',
    ai_draft: {}, final_bands: finalBands, per_skill_notes: {}, retest_flags: flags, examiner_comment_vi: comment,
  },
  sitting: {
    id: 's1', student_name: 'Học viên', status: 'all_submitted',
    listening_attempt_id: null, reading_attempt_id: null, essay_task1_id: null, essay_task2_id: null,
    speaking_session_ids: [], writing_submission: {},
  },
  required_skills: ['listening', 'reading', 'writing'],
  blankable_skills: [],
  speaking_machine_bands: null,
});

describe('1394 conflict model helpers', () => {
  test('isReviewChangedError matches only 409 review_changed', () => {
    assert.equal(isReviewChangedError({ status: 409, detail: { code: 'review_changed', message: 'x' } }), true);
    assert.equal(isReviewChangedError({ status: 409, code: 'review_changed' }), true);
    assert.equal(isReviewChangedError({ status: 409, detail: 'other conflict' }), false);
    assert.equal(isReviewChangedError({ status: 400, detail: { code: 'review_changed' } }), false);
    assert.equal(isReviewChangedError(null), false);
  });

  test('formatReviewChangedBanner matches exact Vietnamese message shape', () => {
    const canonical = makeDetail({ listening: 6, reading: 6, writing: 6.5 });
    const msg = formatReviewChangedBanner(
      canonical,
      { listening: '5', reading: '6', writing: '6.5' },
      {},
      '',
    );
    assert.equal(
      msg,
      'Hồ sơ này vừa được lưu ở một tab khác. Band đang lưu: Nghe 6, Đọc 6, Viết 6.5. Ô khác với màn này: Nghe.',
    );
    assert.equal(canonical.decisionVersion, 'a'.repeat(64));
  });
});
