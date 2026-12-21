import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isEnglishOnlyExplanation } from '../lib/reading-detail-model.mjs';

// D-466: an untranslated (English) Reading explanation gets the label
// "Giải thích (tiếng Anh)"; a Vietnamese or mixed one does not.

test('English-only explanation is labelled', () => {
  assert.equal(isEnglishOnlyExplanation('The passage says flour is mixed first.'), true);
  assert.equal(isEnglishOnlyExplanation("Paragraph 2: 'café' is not used here."), false);
});

test('Vietnamese explanation is not labelled', () => {
  assert.equal(isEnglishOnlyExplanation('Đoạn 2 nói bột được trộn trước.'), false);
  assert.equal(isEnglishOnlyExplanation('ĐÚNG VÌ ĐOẠN HAI NÓI VẬY'), false);
});

test('mixed English and Vietnamese with one accented letter is not labelled', () => {
  assert.equal(isEnglishOnlyExplanation('The answer is B because "knead" nghĩa là nhào.'), false);
  assert.equal(isEnglishOnlyExplanation('Paragraph 3, line 2 (xem đoạn 3)'), false);
});

test('empty or missing explanation does not break and is not labelled', () => {
  for (const value of ['', '   ', null, undefined, 42]) {
    assert.equal(isEnglishOnlyExplanation(value), false);
  }
});
