import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { weakestKps } from '../lib/weakest-kps.mjs';

describe('weakestKps shared helper (#144 / #145 / #146)', () => {
  test('orders finite scores ascending (most negative first) without mutating input', () => {
    const input = [
      { ref_slug: 'a', score: -0.3, evidence_count: 1 },
      { ref_slug: 'b', score: -1.5, evidence_count: 1 },
      { ref_slug: 'c', score: -0.8, evidence_count: 1 },
    ];
    const snapshot = JSON.stringify(input);
    const out = weakestKps(input);
    assert.deepEqual(out.map((item) => item.ref_slug), ['b', 'c', 'a']);
    assert.equal(JSON.stringify(input), snapshot);
    assert.notEqual(out, input);
  });

  test('breaks score ties by descending evidence_count (missing/non-finite counts as 0)', () => {
    const input = [
      { ref_slug: 'low-ev', score: -1.0, evidence_count: null },
      { ref_slug: 'high-ev', score: -1.0, evidence_count: 5 },
      { ref_slug: 'mid-ev', score: -1.0, evidence_count: 2 },
      { ref_slug: 'nan-ev', score: -1.0, evidence_count: Number.NaN },
      { ref_slug: 'weaker', score: -1.2, evidence_count: 0 },
    ];
    assert.deepEqual(
      weakestKps(input, 3).map((item) => item.ref_slug),
      ['weaker', 'high-ev', 'mid-ev'],
    );
  });

  test('ranks missing, string, NaN, and +/-Infinity scores last and preserves extra fields', () => {
    const input = [
      { ref_slug: 'nan', score: Number.NaN, category: 'c', anchor: 'a' },
      { ref_slug: 'inf', score: Number.POSITIVE_INFINITY },
      { ref_slug: 'neg-inf', score: Number.NEGATIVE_INFINITY },
      { ref_slug: 'str', score: /** @type {any} */ ('-9.9') },
      { ref_slug: 'missing' },
      { ref_slug: 'valid-2', score: -0.2, category: 'verbs', anchor: 'sec-1' },
      { ref_slug: 'valid-1', score: -1.1, category: 'tenses', anchor: 'sec-2' },
    ];
    const out = weakestKps(input);
    assert.deepEqual(out.slice(0, 2).map((item) => item.ref_slug), ['valid-1', 'valid-2']);
    assert.equal(out[0].category, 'tenses');
    assert.equal(out[0].anchor, 'sec-2');
    assert.deepEqual(weakestKps(input.slice(0, 2), 3).length, 2);
  });

  test('returns full sorted copy when n is omitted and handles empty input', () => {
    const input = [
      { ref_slug: 'a', score: -0.1 },
      { ref_slug: 'b', score: -0.9 },
      { ref_slug: 'c', score: -0.5 },
      { ref_slug: 'd', score: -0.2 },
    ];
    assert.equal(weakestKps(input).length, 4);
    assert.deepEqual(weakestKps(input).map((x) => x.ref_slug), ['b', 'c', 'd', 'a']);
    assert.deepEqual(weakestKps([]), []);
  });
});
