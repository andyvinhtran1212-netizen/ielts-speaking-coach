import test from 'node:test';
import assert from 'node:assert/strict';
import {
  grammarArticleExerciseHref,
  grammarArticleHref,
  grammarLoginHref,
  grammarMode,
  grammarModeHref,
  grammarReturnHref,
  grammarSource,
} from '../lib/grammar-navigation-context.mjs';

test('Grammar mode accepts its actual enum and rejects invalid or duplicate query values', () => {
  assert.equal(grammarMode(new URLSearchParams('mode=learning')), 'learning');
  assert.equal(grammarMode({ mode: 'reference' }), 'reference');
  for (const raw of [undefined, null, { mode: ['learning'] }, { mode: 'roadmap' }, new URLSearchParams('mode=learning&mode=reference')]) {
    assert.equal(grammarMode(raw), 'reference');
    assert.equal(grammarModeHref(raw), '/grammar');
  }
  assert.equal(grammarModeHref({ mode: 'learning', return: 'https://example.invalid' }), '/grammar?mode=learning');
});

test('Only an explicit single learning origin grants the fixed learning return link', () => {
  assert.equal(grammarReturnHref(new URLSearchParams('from=learning')), '/grammar?mode=learning');
  assert.equal(grammarSource({ from: 'learning' }), 'learning');
  for (const raw of [{ from: ['learning'] }, { from: '//example.invalid' }, new URLSearchParams('from=learning&from=learning'), new URLSearchParams('return=https://example.invalid')]) {
    assert.equal(grammarSource(raw), '');
    assert.equal(grammarReturnHref(raw), null);
  }
});

test('Article reading chains encode identity and carry only the allowlisted origin', () => {
  assert.equal(grammarArticleHref('parts of speech', 'noun?from=other', 'learning'), '/grammar/parts%20of%20speech/noun%3Ffrom%3Dother?from=learning');
  assert.equal(grammarArticleHref('tenses', 'present-simple'), '/grammar/tenses/present-simple');
  assert.equal(grammarArticleHref('tenses', 'present-simple', 'https://example.invalid'), '/grammar/tenses/present-simple');
});

test('Article exercise links carry internal return_to and preserve learning origin safely', () => {
  assert.equal(
    grammarArticleExerciseHref('bank-1', 'verbs', 'tenses', ''),
    '/quiz?bank=bank-1&return_to=%2Fgrammar%2Fverbs%2Ftenses',
  );
  assert.equal(
    grammarArticleExerciseHref('bank-1', 'verbs', 'tenses', '?from=learning'),
    '/quiz?bank=bank-1&return_to=%2Fgrammar%2Fverbs%2Ftenses%3Ffrom%3Dlearning',
  );
  assert.equal(
    grammarArticleExerciseHref('bank-1', 'verbs', 'tenses', '?from=https://evil.invalid'),
    '/quiz?bank=bank-1&return_to=%2Fgrammar%2Fverbs%2Ftenses',
  );
  assert.equal(grammarArticleExerciseHref('', 'verbs', 'tenses', ''), '#');
});

test('Grammar login links carry sanitized next= and reject open redirects', () => {
  assert.equal(grammarLoginHref('/grammar?mode=learning'), '/login?next=%2Fgrammar%3Fmode%3Dlearning');
  assert.equal(grammarLoginHref('/grammar/roadmap?foo=1', '/grammar/roadmap'), '/login?next=%2Fgrammar%2Froadmap%3Ffoo%3D1');
  assert.equal(grammarLoginHref('https://evil.invalid/phish', '/grammar/roadmap'), '/login?next=%2Fgrammar%2Froadmap');
  assert.equal(grammarLoginHref('//evil.invalid/phish', '/grammar?mode=learning'), '/login?next=%2Fgrammar%3Fmode%3Dlearning');
  assert.equal(grammarLoginHref('/..//evil.invalid', '/grammar?mode=learning'), '/login?next=%2Fgrammar%3Fmode%3Dlearning');
});
