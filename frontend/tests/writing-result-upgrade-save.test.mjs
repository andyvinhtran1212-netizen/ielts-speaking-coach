import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { writingUpgradeSaveRows } from '../lib/writing-result-model.mjs';

describe('D-162 writingUpgradeSaveRows', () => {
  test('reads all 4 lexical shapes and skips string elements', () => {
    const shapes = [
      ['skip-string', { originalWord: 'big', suggestedUpgrade: 'substantial' }],
      { wordsToUpgrade: ['skip', { original: 'good', upgrade: 'exemplary' }] },
      { upgrades: ['skip', { word: 'bad', suggestion: 'detrimental' }] },
      { suggestions: ['skip', { from: 'many', upgraded: 'numerous' }] },
    ];
    const expected = [
      { headword: 'substantial', original: 'big' },
      { headword: 'exemplary', original: 'good' },
      { headword: 'detrimental', original: 'bad' },
      { headword: 'numerous', original: 'many' },
    ];
    shapes.forEach((shape, i) => {
      const rows = writingUpgradeSaveRows(shape);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].entry.headword, expected[i].headword);
      assert.equal(rows[0].original, expected[i].original);
    });
  });

  test('supports all legacy single upgrade fields (to, improved) and suggestions array', () => {
    const rows = writingUpgradeSaveRows({
      wordsToUpgrade: [
        { from: 'help', to: 'facilitate' },
        { word: 'make better', improved: 'enhance' },
        { originalWord: 'important', suggestions: ['pivotal'] },
      ],
    });
    assert.deepEqual(
      rows.map((r) => [r.entry.headword, r.original]),
      [
        ['facilitate', 'help'],
        ['enhance', 'make better'],
        ['pivotal', 'important'],
      ],
    );
  });

  test('picks suggestions round-robin up to 8 rows across 3 source words x 3 suggestions', () => {
    const rows = writingUpgradeSaveRows({
      wordsToUpgrade: [
        { original: 'important', suggestions: ['pivotal', 'crucial', 'paramount'] },
        { original: 'big', suggestions: ['substantial', 'considerable', 'immense'] },
        { original: 'fast', suggestions: ['rapid', 'swift', 'expeditious'] },
      ],
    });
    assert.equal(rows.length, 8);
    assert.deepEqual(
      rows.map((r) => [r.entry.headword, r.original]),
      [
        ['pivotal', 'important'],
        ['substantial', 'big'],
        ['rapid', 'fast'],
        ['crucial', 'important'],
        ['considerable', 'big'],
        ['swift', 'fast'],
        ['paramount', 'important'],
        ['immense', 'big'],
      ],
    );
  });

  test('deduplicates headwords case-insensitively keeping first original', () => {
    const rows = writingUpgradeSaveRows({
      wordsToUpgrade: [
        { original: 'important', suggestions: ['Pivotal', 'vital'] },
        { original: 'key', suggestions: ['pivotal', 'essential'] },
      ],
    });
    assert.deepEqual(
      rows.map((r) => [r.entry.headword, r.original]),
      [
        ['Pivotal', 'important'],
        ['vital', 'important'],
        ['essential', 'key'],
      ],
    );
  });

  test('drops candidates over 100 chars and returns [] for empty or non-array inputs', () => {
    const over100 = 'a'.repeat(101);
    const exact100 = 'b'.repeat(100);
    const rows = writingUpgradeSaveRows([
      { original: 'long', suggestions: [over100, exact100] },
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].entry.headword, exact100);

    for (const empty of [null, undefined, '', 'prose', 42, {}, [], { wordsToUpgrade: [] }, { wordsToUpgrade: ['only-str'] }]) {
      assert.deepEqual(writingUpgradeSaveRows(empty), []);
    }
  });
});
