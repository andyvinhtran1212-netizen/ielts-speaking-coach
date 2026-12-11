import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  hasVietnameseText,
  pickEnglishVoice,
  splitSampleSentences,
} from '../lib/sample-answer-speech.mjs';

describe('sample-answer-speech model', () => {
  test('splitSampleSentences splits on newlines and . ! ? while preserving abbreviations', () => {
    assert.deepEqual(
      splitSampleSentences('Mr. Lee lives in London, e.g. near Soho. Does he like it? Yes!\nAnd Dr. Kim agrees.'),
      [
        'Mr. Lee lives in London, e.g. near Soho.',
        'Does he like it?',
        'Yes!',
        'And Dr. Kim agrees.',
      ],
    );
    assert.deepEqual(splitSampleSentences('  \n\n '), []);
    assert.deepEqual(splitSampleSentences(null), []);
  });

  test('pickEnglishVoice prefers en-GB, falls back to en-*, and returns null when absent', () => {
    const us = { name: 'US', lang: 'en-US', default: true };
    const gb = { name: 'GB', lang: 'en-GB', default: false };
    const vi = { name: 'VI', lang: 'vi-VN', default: false };
    assert.equal(pickEnglishVoice([vi, us, gb]), gb);
    assert.equal(pickEnglishVoice([vi, us]), us);
    assert.equal(pickEnglishVoice([vi]), null);
    assert.equal(pickEnglishVoice([]), null);
  });

  test('hasVietnameseText detects Vietnamese in NFC/NFD while ignoring French café in NFC and NFD', () => {
    assert.equal(hasVietnameseText('Tôi thích cà phê.'), true);
    assert.equal(hasVietnameseText('To\u0302i thích'), true);
    assert.equal(hasVietnameseText('I went to a café.'), false);
    assert.equal(hasVietnameseText('I went to a cafe\u0301.'), false);
    assert.equal(hasVietnameseText(null), false);
  });
});
