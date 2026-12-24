import { test } from 'node:test';
import assert from 'node:assert/strict';

import { matchesLevel } from '../lib/grammar-level.mjs';

test('a single level matches only its own filter', () => {
  const levels = ['beginner', 'intermediate', 'advanced'];
  for (const level of levels) {
    assert.deepEqual(levels.filter((chosen) => matchesLevel(level, chosen)), [level]);
  }
});

test('a joined level matches both parts and nothing else', () => {
  assert.equal(matchesLevel('beginner-intermediate', 'beginner'), true);
  assert.equal(matchesLevel('beginner-intermediate', 'intermediate'), true);
  assert.equal(matchesLevel('beginner-intermediate', 'advanced'), false);
});

test('case is ignored, a missing level only shows without a filter', () => {
  assert.equal(matchesLevel('Beginner-Intermediate', 'intermediate'), true);
  for (const level of [null, undefined, '']) {
    assert.equal(matchesLevel(level, 'beginner'), false);
    assert.equal(matchesLevel(level, ''), true);
  }
});
