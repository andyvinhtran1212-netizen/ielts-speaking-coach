import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readingTopicLabel } from '../lib/reading-topic-label.mjs';

describe('D-216 readingTopicLabel', () => {
  test('formats hyphen, underscore, and IELTS topic slugs cleanly', () => {
    assert.equal(readingTopicLabel('social-sciences'), 'Social sciences');
    assert.equal(readingTopicLabel('ielts-tips'), 'IELTS tips');
    assert.equal(readingTopicLabel('urban_planning'), 'Urban planning');
  });

  test('returns empty string for empty, null, or undefined values', () => {
    assert.equal(readingTopicLabel(''), '');
    assert.equal(readingTopicLabel('   '), '');
    assert.equal(readingTopicLabel(null), '');
    assert.equal(readingTopicLabel(undefined), '');
  });
});
