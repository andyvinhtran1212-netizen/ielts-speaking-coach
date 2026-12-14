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

  test('splitSampleSentences splits after closing quotation marks following terminal punctuation', () => {
    assert.deepEqual(
      splitSampleSentences('My teacher said, "Keep practising." That advice helped me improve.'),
      [
        'My teacher said, "Keep practising."',
        'That advice helped me improve.',
      ],
    );
    assert.deepEqual(
      splitSampleSentences('She asked, \u201cReady?\u201d \u201cYes!\u201d he replied.'),
      [
        'She asked, \u201cReady?\u201d',
        '\u201cYes!\u201d he replied.',
      ],
    );
  });

  test('pickEnglishVoice restricts to localService === true, prefers local en-GB, falls back to local en-*, and rejects remote/unknown voices', () => {
    const remoteGb = { name: 'Remote GB', lang: 'en-GB', default: true, localService: false };
    const localUs = { name: 'Local US', lang: 'en-US', default: false, localService: true };
    const localGb = { name: 'Local GB', lang: 'en-GB', default: false, localService: true };
    const unknownUs = { name: 'Unknown US', lang: 'en-US', default: true };
    const vi = { name: 'VI', lang: 'vi-VN', default: false, localService: true };

    assert.equal(pickEnglishVoice([vi, localUs, localGb]), localGb);
    assert.equal(pickEnglishVoice([remoteGb, localUs]), localUs);
    assert.equal(pickEnglishVoice([remoteGb]), null);
    assert.equal(pickEnglishVoice([unknownUs]), null);
    assert.equal(pickEnglishVoice([{ name: 'NonBool', lang: 'en-GB', localService: 'true' }]), null);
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
