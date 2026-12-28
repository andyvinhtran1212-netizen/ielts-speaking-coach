// DICT-VARIANT-LABEL-1 (#171): pure variant matcher + JSON sync check.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

import frontendVariants from '../lib/spelling-variants.json' with { type: 'json' };
import { spellingVariantOf } from '../lib/dictation-variants.mjs';

const backendPath = new URL('../../backend/data/spelling_variants.json', import.meta.url);
const backendVariants = JSON.parse(readFileSync(backendPath, 'utf8'));

describe('spellingVariantOf (#171)', () => {
  it('matches diacritics, approved UK/US pairs, and single-token numbers 0–20/tens/hundred', () => {
    assert.equal(spellingVariantOf('café', 'cafe'), true);
    assert.equal(spellingVariantOf('naïve', 'naive'), true);
    assert.equal(spellingVariantOf('centre', 'center'), true);
    assert.equal(spellingVariantOf('Colour', 'color'), true);
    assert.equal(spellingVariantOf('fifteen', '15'), true);
    assert.equal(spellingVariantOf('15', 'fifteen'), true);
    assert.equal(spellingVariantOf('zero', '0'), true);
    assert.equal(spellingVariantOf('ninety', '90'), true);
    assert.equal(spellingVariantOf('hundred', '100'), true);
  });

  it('ignores punctuation at either end, as the grader does (683)', () => {
    for (const [a, b] of [['centre.', 'center.'], ['centre', 'center,'], ['fifteen,', '15'], ['café!', 'cafe'], ['¿Colour…', 'color?!']]) {
      assert.equal(spellingVariantOf(a, b), true, `${a} / ${b}`);
      assert.equal(spellingVariantOf(b, a), true, `${b} / ${a}`);
    }
    const different = [
      ['its.', "it's."],
      ['its.', 'it\u2019s.'],
      ["it's.", 'it\u2019s'],
      ['centre.', 'centre'],
      ['twenty-five.', '25'],
      ['.', ','],
      ['river.', 'centre.'],
    ];
    for (const [a, b] of different) {
      assert.equal(spellingVariantOf(a, b), false, `${a} / ${b}`);
      assert.equal(spellingVariantOf(b, a), false, `${b} / ${a}`);
    }
  });

  it('rejects contractions, apostrophe omissions, compound 21–99, and forbidden meaning-different pairs', () => {
    assert.equal(spellingVariantOf('do not', "don't"), false);
    assert.equal(spellingVariantOf('Its', "It's"), false);
    assert.equal(spellingVariantOf('Im', "I'm"), false);
    assert.equal(spellingVariantOf('twenty-five', '25'), false);
    assert.equal(spellingVariantOf('twenty five', '25'), false);
    assert.equal(spellingVariantOf('015', 'fifteen'), false);
    assert.equal(spellingVariantOf('cafe', 'cafe'), false);
    assert.equal(spellingVariantOf('cat', 'dog'), false);

    const forbidden = [
      ['check', 'cheque'],
      ['draft', 'draught'],
      ['story', 'storey'],
      ['curb', 'kerb'],
      ['four', 'for'],
      ['tonne', 'ton'],
      ['whisky', 'whiskey'],
      ['tyre', 'tire'],
      ['programme', 'program'],
      ['metre', 'meter'],
      ['metres', 'meters'],
      ['practise', 'practice'],
      ['licence', 'license'],
    ];
    for (const [a, b] of forbidden) {
      assert.equal(spellingVariantOf(a, b), false, `${a}/${b}`);
      assert.equal(spellingVariantOf(b, a), false, `${b}/${a}`);
    }
  });
});

describe('spelling-variants.json sync (#171)', () => {
  it('frontend copy matches backend/data/spelling_variants.json byte-for-structure', () => {
    assert.deepEqual(frontendVariants, backendVariants);
    const seen = new Set();
    for (const pair of backendVariants.pairs) {
      assert.equal(Array.isArray(pair) && pair.length === 2, true);
      const [uk, us] = pair;
      assert.equal(typeof uk === 'string' && typeof us === 'string' && uk !== us, true);
      assert.equal(seen.has(uk.toLowerCase()), false, `duplicate ${uk}`);
      assert.equal(seen.has(us.toLowerCase()), false, `duplicate ${us}`);
      seen.add(uk.toLowerCase());
      seen.add(us.toLowerCase());
    }
  });
});
