import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  EXAM_TEXT_INPUT_PROPS,
  hasVietnameseLetters,
  TELEX_WARNING_TEXT,
} from '../lib/exam-text-input.ts';

describe('exam-text-input helper', () => {
  test('EXAM_TEXT_INPUT_PROPS disables autocomplete, spellcheck, autocorrect, and autocapitalize', () => {
    assert.deepEqual(EXAM_TEXT_INPUT_PROPS, {
      autoComplete: 'off',
      spellCheck: false,
      autoCorrect: 'off',
      autoCapitalize: 'off',
    });
    assert.equal(
      TELEX_WARNING_TEXT,
      'Nếu bạn đang bật gõ tiếng Việt (Telex), hãy tắt đi: đáp án tiếng Anh không có dấu.',
    );
  });

  test('hasVietnameseLetters detects Vietnamese letters and NFD marks while ignoring standalone é and ü', () => {
    for (const sample of [
      'ađress',
      'frê',
      'bôk',
      'trường',
      'crêpe',
      'má',
      'mỹ',
      'lũ',
      'tĩnh',
      'tru\u031Bo\u031B\u0300ng', // NFD "trường"
      'FRE\u0302', // NFD "FRÊ"
      'a\u0302', // NFD "â"
      'a\u0323', // NFD "ạ"
    ]) {
      assert.equal(hasVietnameseLetters(sample), true, `expected true for ${JSON.stringify(sample)}`);
    }

    for (const sample of [
      'café',
      'cafe\u0301', // NFD "café"
      'naïve',
      'ü',
      'über',
      'u\u0308', // NFD "ü"
      'centre',
      '1,000',
      'e.g.',
      '',
    ]) {
      assert.equal(hasVietnameseLetters(sample), false, `expected false for ${JSON.stringify(sample)}`);
    }
  });
});
