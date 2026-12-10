import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  canEditMistakeCards,
  removeMistakeAtIndex,
  shiftSentenceRewriteAddresses,
  updateMistakeEntry,
  validateMistakeEntry,
} from '../lib/admin-writing-grade-model.mjs';

function sampleMistake(overrides = {}) {
  return {
    original: 'People goes to work.',
    mistakeType: 'Subject-Verb Agreement',
    explanation: 'Số nhiều dùng go.',
    suggestion: 'People go to work.',
    criterion: 'grammaticalRange',
    severity: 'high',
    customTag: 'keep-me',
    ...overrides,
  };
}

describe('admin-writing-grade mistake card helpers', () => {
  test('canEditMistakeCards accepts arrays and falls back on non-arrays', () => {
    assert.equal(canEditMistakeCards([sampleMistake()]), true);
    assert.equal(canEditMistakeCards([]), true);
    assert.equal(canEditMistakeCards(null), false);
    assert.equal(canEditMistakeCards(undefined), false);
    assert.equal(canEditMistakeCards({ items: [] }), false);
    assert.equal(canEditMistakeCards('raw'), false);
  });

  test('removeMistakeAtIndex deletes item without mutating and preserves empty array []', () => {
    const original = [sampleMistake({ original: 'A' }), sampleMistake({ original: 'B' })];
    const snapshot = JSON.stringify(original);

    const once = removeMistakeAtIndex(original, 0);
    assert.equal(once.length, 1);
    assert.equal(once[0].original, 'B');
    assert.equal(JSON.stringify(original), snapshot);

    const emptied = removeMistakeAtIndex(once, 0);
    assert.deepEqual(emptied, []);
    assert.notEqual(emptied, null);
  });

  test('updateMistakeEntry edits original/suggestion/explanation while keeping mistakeType, criterion, and extra fields', () => {
    const items = [sampleMistake(), sampleMistake({ original: 'Second' })];
    const snapshot = JSON.stringify(items);

    const updated = updateMistakeEntry(items, 0, {
      original: 'People goes daily.',
      suggestion: 'People go daily.',
      explanation: 'Chủ ngữ số nhiều.',
    });

    assert.equal(updated.ok, true);
    assert.equal(updated.items[0].original, 'People goes daily.');
    assert.equal(updated.items[0].suggestion, 'People go daily.');
    assert.equal(updated.items[0].explanation, 'Chủ ngữ số nhiều.');
    assert.equal(updated.items[0].mistakeType, 'Subject-Verb Agreement');
    assert.equal(updated.items[0].criterion, 'grammaticalRange');
    assert.equal(updated.items[0].severity, 'high');
    assert.equal(updated.items[0].customTag, 'keep-me');
    assert.equal(JSON.stringify(items), snapshot);
  });

  test('validateMistakeEntry and updateMistakeEntry reject empty required fields', () => {
    for (const field of ['original', 'mistakeType', 'explanation', 'suggestion', 'criterion']) {
      const check = validateMistakeEntry(sampleMistake({ [field]: '   ' }));
      assert.equal(check.ok, false);
      assert.ok(check.missingFields.includes(field));
    }
    const blocked = updateMistakeEntry([sampleMistake()], 0, {
      original: 'Valid',
      suggestion: '   ',
      explanation: 'Valid explanation',
    });
    assert.equal(blocked.ok, false);
    assert.deepEqual(blocked.missingFields, ['suggestion']);
    assert.match(blocked.error, /Câu sửa/);
  });

  test('shiftSentenceRewriteAddresses removes deleted index and shifts higher indices cleanly', () => {
    const rewrites = [
      { original_sentence: 'S1', rewritten_sentence: 'R1', mistakes_addressed: [0, 2, 3], note: 'keep' },
      { original_sentence: 'S2', rewritten_sentence: 'R2', mistakes_addressed: [1] },
    ];
    const before = JSON.stringify(rewrites);

    const shifted = shiftSentenceRewriteAddresses(rewrites, 1);
    assert.deepEqual(shifted, [
      { original_sentence: 'S1', rewritten_sentence: 'R1', mistakes_addressed: [0, 1, 2], note: 'keep' },
      { original_sentence: 'S2', rewritten_sentence: 'R2', mistakes_addressed: [] },
    ]);
    assert.equal(JSON.stringify(rewrites), before);
  });
});
