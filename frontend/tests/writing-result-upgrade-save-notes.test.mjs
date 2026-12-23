// Item 636: a suggestion that is only an instruction in brackets is not offered as a word to save.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { writingUpgradeSaveRows } from '../lib/writing-result-model.mjs';

const pairs = (value) => writingUpgradeSaveRows(value).map((row) => [row.entry.headword, row.original]);
const CLICHE = {
  original: "In today's modern world",
  context: '(opening cliché)',
  suggestions: ['(remove entirely)', '(start with the substantive claim)', 'Contemporary society'],
  category: 'Cliché → Direct claim',
};

describe('writingUpgradeSaveRows skips instructions in brackets', () => {
  test('the sample block from the grading prompt offers the real phrase', () => {
    const rows = pairs({ wordsToUpgrade: [
      { original: 'things', suggestions: ['factors', 'considerations', 'dimensions', 'variables'] },
      { original: 'good', suggestions: ['beneficial', 'advantageous', 'conducive to growth', 'salutary'] },
      CLICHE,
    ] });
    assert.equal(rows.length, 8);
    assert.deepEqual(rows.filter(([headword]) => headword.startsWith('(')), []);
    assert.deepEqual(rows[2], ['Contemporary society', "In today's modern world"]);
  });

  test('a real suggestion behind two instructions is taken in the first round', () => {
    const others = Array.from({ length: 8 }, (_, i) => ({ original: `word${i}`, suggestions: [`first${i}`, `second${i}`] }));
    const rows = pairs({ wordsToUpgrade: [CLICHE, ...others] });
    assert.equal(rows.length, 8);
    assert.deepEqual(rows[0], ['Contemporary society', "In today's modern world"]);
  });

  test('a single-value suggestion that is only an instruction gives no row', () => {
    for (const note of ['(remove entirely; start with the substantive claim)', '  (remove entirely).  ', '(remove entirely)']) {
      assert.deepEqual(pairs([{ original: 'cliché', suggestedUpgrade: note }]), [], note);
    }
  });

  test('a suggestion with brackets around part of it is kept', () => {
    assert.deepEqual(
      pairs([{ original: 'good', suggestions: ['conducive (to growth)', '(highly) effective (method)', '(very) useful'] }]).map(([, original]) => original),
      ['good', 'good', 'good'],
    );
  });

  test('nothing but instructions gives no rows', () => {
    assert.deepEqual(pairs({ wordsToUpgrade: [
      { original: 'a', suggestions: ['(remove entirely)', '(rewrite)'] },
      { original: 'b', upgrade: '(cut this)' },
    ] }), []);
  });
});
