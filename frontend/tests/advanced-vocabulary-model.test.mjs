import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { buildSpeakingLadders } from '../lib/advanced-vocabulary-model.mjs';

// Invented blocks in each authoring format. That every real lesson has a ladder
// is checked by `publish_private_content.py --check`.
const paragraph = (text) => ({ type: 'paragraph', text });
const heading = (text) => ({ type: 'heading', text });
const bands = (...numbers) => numbers.map((n) => paragraph(`Band ${n}: The lamp was very bright, version ${n}.`));
const FIVE = [1, 2, 3, 4, 5];

describe('Advanced Vocabulary Speaking authoring variants', () => {
  test('parses the Example Band 6 → 7 → 8 format', () => {
    const ladders = buildSpeakingLadders([
      heading('Upgrade the sentence'),
      ...FIVE.flatMap((n) => [paragraph(`Example ${n} — Lamps`), ...bands(6, 7, 8)]),
    ]);
    assert.equal(ladders.length, 5);
    assert.deepEqual(ladders[0].bands.map((row) => row.band), ['Band 6', 'Band 7', 'Band 8']);
    assert.match(ladders[0].title, /Ví dụ 1/);
  });

  test('parses bare repeated Band 7 → 8 pairs instead of rendering blank', () => {
    const ladders = buildSpeakingLadders([heading('Upgrade'), ...FIVE.flatMap(() => bands(7, 8))]);
    assert.equal(ladders.length, 5);
    assert.deepEqual(ladders[0].bands.map((row) => row.band), ['Band 7', 'Band 8']);
  });

  test('parses Sentence labels and keeps all five ladders', () => {
    const ladders = buildSpeakingLadders(FIVE.flatMap((n) => [paragraph(`Sentence ${n}`), ...bands(6, 7, 8)]));
    assert.equal(ladders.length, 5);
    assert.deepEqual(ladders[4].bands.map((row) => row.band), ['Band 6', 'Band 7', 'Band 8']);
  });

  test('blocks without a band line give no ladder', () => {
    assert.deepEqual(buildSpeakingLadders([heading('Upgrade'), paragraph('Talk about a lamp.')]), []);
  });
});
