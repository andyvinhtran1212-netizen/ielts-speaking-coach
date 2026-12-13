import assert from 'node:assert/strict';
import test from 'node:test';

import {
  normalizeTextSize,
  TEXT_SIZE_STORAGE_KEY,
  TEXT_SIZES,
} from '../lib/listening-text-size.mjs';

test('shares the Reading localStorage key and exposes frozen size options', () => {
  assert.equal(TEXT_SIZE_STORAGE_KEY, 'ielts-text-size');
  assert.deepEqual(TEXT_SIZES, ['small', 'medium', 'large']);
  assert.equal(Object.isFrozen(TEXT_SIZES), true);
});

test('normalizeTextSize accepts only small, medium, and large', () => {
  assert.equal(normalizeTextSize('small'), 'small');
  assert.equal(normalizeTextSize('medium'), 'medium');
  assert.equal(normalizeTextSize('large'), 'large');
});

test('normalizeTextSize defaults any missing or invalid value to medium', () => {
  for (const invalid of [undefined, null, '', 'xl', 'LARGE', ' small ', '18px', 16, {}]) {
    assert.equal(normalizeTextSize(invalid), 'medium');
  }
});
