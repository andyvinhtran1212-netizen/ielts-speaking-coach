import assert from 'node:assert/strict';
import test from 'node:test';

import topicMap from '../lib/speaking-topic-vocab-map.json' with { type: 'json' };
import {
  buildSpeakingVocabHintsPath,
  normalizeSpeakingTopicKey,
  resolveSpeakingTopicVocab,
  shouldShowSpeakingVocabHints,
} from '../lib/speaking-topic-vocab-hints.mjs';

const VALID_CODE_RE = /^T(?:0[1-9]|[12][0-9]|30)$/;

test('speaking-topic-vocab-map uses normalized keys and valid T01-T30 codes', () => {
  const entries = Object.entries(topicMap);
  assert.ok(entries.length >= 100, `expected >= 100 mapped topics, got ${entries.length}`);
  for (const [key, entry] of entries) {
    assert.equal(key, normalizeSpeakingTopicKey(key), `unnormalized map key: ${key}`);
    const code = typeof entry === 'string' ? entry : entry?.code;
    assert.match(code, VALID_CODE_RE, `invalid ADV code for ${key}: ${code}`);
  }
});

test('duplicate/variant topic strings resolve to the same code and ignore full-test concatenated topics', () => {
  const first = resolveSpeakingTopicVocab('Shoes');
  const second = resolveSpeakingTopicVocab('  shoes  ');
  assert.deepEqual(first, { code: 'T30', headwords: [] });
  assert.deepEqual(second, first);

  assert.deepEqual(resolveSpeakingTopicVocab('Cities.'), { code: 'T09', headwords: [] });
  assert.deepEqual(resolveSpeakingTopicVocab('CITIES'), { code: 'T09', headwords: [] });
  assert.deepEqual(resolveSpeakingTopicVocab('“Cities!”'), { code: 'T09', headwords: [] });
  assert.deepEqual(
    resolveSpeakingTopicVocab('A long\u2013term goal you would like to achieve.'),
    { code: 'T14', headwords: [] },
  );
  assert.deepEqual(
    resolveSpeakingTopicVocab('Doctors biology and medical research'),
    { code: 'T23', headwords: [] },
  );
  assert.deepEqual(
    resolveSpeakingTopicVocab('“Children’s habits”', { "“children's habits!”": 'T01' }),
    { code: 'T01', headwords: [] },
  );

  assert.equal(resolveSpeakingTopicVocab('Work ||| Cities ||| Sports'), null);
  assert.equal(resolveSpeakingTopicVocab('Cities. ||| Sports'), null);
  assert.equal(resolveSpeakingTopicVocab('Completely unknown topic xyz'), null);
});

test('shouldShowSpeakingVocabHints allows only self-practice Part 2/3 with mapped topics', () => {
  const p2 = shouldShowSpeakingVocabHints({
    part: 2,
    mode: 'practice',
    isClassAssignment: false,
    topic: 'A city you have been to and would like to visit again',
  });
  assert.deepEqual(p2, { code: 'T09', headwords: [] });
  assert.equal(buildSpeakingVocabHintsPath(p2, 6), '/api/advanced-vocab/hints/T09?n=6');

  const p3 = shouldShowSpeakingVocabHints({
    part: 3,
    mode: 'practice',
    isClassAssignment: false,
    topic: 'Artificial intelligence',
  });
  assert.deepEqual(p3, { code: 'T21', headwords: [] });

  assert.equal(shouldShowSpeakingVocabHints({ part: 1, mode: 'practice', isClassAssignment: false, topic: 'Cities' }), null);
  assert.equal(shouldShowSpeakingVocabHints({ part: 2, mode: 'test_full', isClassAssignment: false, topic: 'Cities' }), null);
  assert.equal(shouldShowSpeakingVocabHints({ part: 3, mode: 'test_part', isClassAssignment: false, topic: 'Cities' }), null);
  assert.equal(shouldShowSpeakingVocabHints({ part: 2, mode: 'practice', isClassAssignment: true, topic: 'Cities' }), null);
  assert.equal(shouldShowSpeakingVocabHints({ part: 2, mode: 'practice', isClassAssignment: false, topic: 'Unmapped XYZ' }), null);
});
