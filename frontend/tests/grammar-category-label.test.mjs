import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { categoryLabel } from '../lib/grammar-breadcrumb.mjs';

describe('categoryLabel (GW-EXERCISES-COPY-1)', () => {
  test('capitalizes standalone ielts word to IELTS while preserving hyphen-to-space sentence casing', () => {
    assert.equal(categoryLabel('ielts-grammar-lab'), 'IELTS grammar lab');
    assert.equal(categoryLabel('grammar-for-writing'), 'Grammar for writing');
    assert.equal(categoryLabel('ielts'), 'IELTS');
    assert.equal(categoryLabel('tips-for-IELTS-writing'), 'Tips for IELTS writing');
  });

  test('returns empty string for empty, null, or undefined inputs', () => {
    assert.equal(categoryLabel(''), '');
    assert.equal(categoryLabel('   '), '');
    assert.equal(categoryLabel(null), '');
    assert.equal(categoryLabel(undefined), '');
  });

  test('does not alter ielts embedded inside another word', () => {
    assert.equal(categoryLabel('prielts'), 'Prielts');
    assert.equal(categoryLabel('pre-prielts-words'), 'Pre prielts words');
  });
});
