import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildReleaseWritingWarning,
  hasSubmittedWriting,
  hasSubmittedWritingWithBlankFinalBand,
  shouldConfirmBlankWritingSave,
} from '../lib/admin-mock-reviews-model.mjs';

const makeDetail = ({
  status = 'claimed',
  requiredSkills = ['listening', 'reading', 'writing'],
  finalBands = {},
  writingSubmission = { task1: { word_count: 150 } },
  essayTask1Id = null,
  essayTask2Id = null,
} = {}) => ({
  review: { status, finalBands, aiDraft: {}, perSkillNotes: {} },
  sitting: { writingSubmission, essayTask1Id, essayTask2Id },
  requiredSkills,
});

describe('1396 blank Writing helpers', () => {
  test('hasSubmittedWriting is shared by hasSubmittedWritingWithBlankFinalBand', () => {
    assert.equal(hasSubmittedWriting({ task1Wc: 150, task2Wc: 0 }), true);
    assert.equal(hasSubmittedWriting({ task1Wc: 0, task2Wc: 0, task2EssayId: 'e-2' }), true);
    assert.equal(hasSubmittedWriting({ task1Wc: 0, task2Wc: 0, task1EssayId: null, task2EssayId: null }), false);
    assert.equal(hasSubmittedWritingWithBlankFinalBand({
      writingNotApplicable: false,
      writing: { task1Wc: 120, band: null, bandIsFinal: false },
    }), true);
    assert.equal(hasSubmittedWritingWithBlankFinalBand({
      writingNotApplicable: true,
      writing: { task1Wc: 120, band: null, bandIsFinal: false },
    }), false);
  });

  test('shouldConfirmBlankWritingSave covers all 6 required cases', () => {
    // 1. Blank & submitted -> ask
    assert.equal(shouldConfirmBlankWritingSave(makeDetail(), { writing: '' }), true);
    // 2. Blank & not submitted -> do not ask
    assert.equal(shouldConfirmBlankWritingSave(makeDetail({ writingSubmission: { task1: { word_count: 0 } } }), { writing: '' }), false);
    // 3. Writing not applicable (not in required/visible skills) -> do not ask
    assert.equal(shouldConfirmBlankWritingSave(makeDetail({ requiredSkills: ['listening', 'reading'] }), { writing: '' }), false);
    // 4. Already finalised blank earlier -> do not ask again
    assert.equal(shouldConfirmBlankWritingSave(makeDetail({ status: 'reviewed', finalBands: { listening: 6, reading: 6 } }), { writing: '' }), false);
    // 5. Has band -> do not ask
    assert.equal(shouldConfirmBlankWritingSave(makeDetail(), { writing: '6.5' }), false);
    // 6. Just cleared an existing saved band -> MUST ask
    assert.equal(shouldConfirmBlankWritingSave(makeDetail({ status: 'reviewed', finalBands: { listening: 6, reading: 6, writing: 6.5 } }), { writing: '' }), true);
  });

  test('buildReleaseWritingWarning separates blankNoDraft without duplicating blankWithDraft', () => {
    const rows = [
      {
        sittingId: 's-draft',
        studentName: 'Em Có Gợi Ý',
        writingNotApplicable: false,
        writingPending: [],
        writing: { task1Wc: 160, task2Wc: 260, band: 6.5, bandIsFinal: false },
      },
      {
        sittingId: 's-nodraft',
        studentName: 'Em Một Bài Viết',
        writingNotApplicable: false,
        writingPending: [],
        writing: { task1Wc: 0, task2Wc: 250, band: null, bandIsFinal: false },
      },
      {
        sittingId: 's-empty',
        studentName: 'Em Không Nộp',
        writingNotApplicable: false,
        writingPending: [],
        writing: { task1Wc: 0, task2Wc: 0, band: null, bandIsFinal: false },
      },
    ];
    const w = buildReleaseWritingWarning(rows, ['s-draft', 's-nodraft', 's-empty']);
    assert.deepEqual(w.blankWithDraft, ['Em Có Gợi Ý']);
    assert.deepEqual(w.blankNoDraft, ['Em Một Bài Viết']);
  });
});
