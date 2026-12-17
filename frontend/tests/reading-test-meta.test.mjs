import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { positiveReadingInt, summarizeReadingMeta } from '../lib/reading-test-meta.mjs';

describe('K-D52-S072 reading-test-meta helpers', () => {
  test('positiveReadingInt accepts positive integers and rejects null/zero/negative/non-finite', () => {
    assert.equal(positiveReadingInt(40), 40);
    assert.equal(positiveReadingInt('60'), 60);
    assert.equal(positiveReadingInt(0), null);
    assert.equal(positiveReadingInt(-5), null);
    assert.equal(positiveReadingInt(null), null);
    assert.equal(positiveReadingInt(undefined), null);
    assert.equal(positiveReadingInt('abc'), null);
  });

  test('summarizeReadingMeta formats exact values, ranges, and partial missing metadata without hardcoding', () => {
    assert.deepEqual(summarizeReadingMeta([]), { structureLabel: '—', durationLabel: '—' });

    assert.deepEqual(
      summarizeReadingMeta([{ passageCount: 3, totalQuestions: 40, timeLimitMinutes: 60 }]),
      { structureLabel: '3 đoạn · 40 câu', durationLabel: '60 phút' },
    );

    assert.deepEqual(
      summarizeReadingMeta([
        { passageCount: 2, totalQuestions: 26, timeLimitMinutes: 40 },
        { passageCount: 3, totalQuestions: 40, timeLimitMinutes: 60 },
        { passageCount: null, totalQuestions: null, timeLimitMinutes: null },
      ]),
      { structureLabel: '2–3 đoạn · 26–40 câu', durationLabel: '40–60 phút' },
    );

    assert.deepEqual(
      summarizeReadingMeta([{ passageCount: 1, totalQuestions: null, timeLimitMinutes: 20 }]),
      { structureLabel: '1 đoạn', durationLabel: '20 phút' },
    );
  });
});
