import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import {
  analysisCardFormValues,
  applyAnalysisCardEdit,
  canEditAnalysisCards,
  collectAnalysisCards,
  createAnalysisCardEntries,
  setAnalysisCardRemoved,
  validateAnalysisEntry,
} from '../lib/admin-writing-grade-model.mjs';

function word(overrides = {}) {
  return {
    original: 'good',
    context: 'It is a good idea.',
    suggestions: ['beneficial', 'advantageous'],
    category: 'adjective',
    aiNote: 'keep-me',
    ...overrides,
  };
}

function lexical(words = [word(), word({ original: 'big', suggestions: [] })], extra = {}) {
  return { wordsToUpgrade: words, summaryNote: 'outer key kept', ...extra };
}

function editAll(value) {
  return createAnalysisCardEntries(value, 'lexical').map((entry) => {
    const result = applyAnalysisCardEdit('lexical', entry.data, analysisCardFormValues('lexical', entry.data));
    assert.equal(result.ok, true, result.error);
    return { ...entry, data: result.item };
  });
}

describe('WR-GRADE-LEXICAL-CARDS-1 lexical card helpers', () => {
  test('cards open only when every word has the 4 keys with the right types', () => {
    assert.equal(canEditAnalysisCards('lexical', lexical()), true);
    assert.equal(canEditAnalysisCards('lexical', { wordsToUpgrade: [] }), true);
    assert.equal(canEditAnalysisCards('lexical', null), false);
    assert.equal(canEditAnalysisCards('lexical', [word()]), false);
    assert.equal(canEditAnalysisCards('lexical', 'Use better words.'), false);
    assert.equal(canEditAnalysisCards('lexical', { upgrades: [word()] }), false);
    const { category, ...noCategory } = word();
    void category;
    assert.equal(canEditAnalysisCards('lexical', lexical([noCategory])), false);
    assert.equal(canEditAnalysisCards('lexical', lexical([word({ suggestions: 'beneficial' })])), false);
    assert.equal(canEditAnalysisCards('lexical', lexical([word({ suggestions: ['ok', 3] })])), false);
    assert.equal(canEditAnalysisCards('lexical', lexical([word({ context: null })])), false);
    assert.equal(canEditAnalysisCards('lexical', lexical(['good'])), false);
  });

  test('round trip without edits is deep equal (unknown keys inside and outside kept)', () => {
    const value = lexical();
    assert.deepEqual(collectAnalysisCards(value, editAll(value), 'lexical'), value);
  });

  test('suggestions are edited one per line: trimmed, empty lines dropped, other keys untouched', () => {
    const original = word();
    const result = applyAnalysisCardEdit('lexical', original, {
      ...analysisCardFormValues('lexical', original),
      suggestions: '  favourable \n\n   \nworthwhile  ',
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.item.suggestions, ['favourable', 'worthwhile']);
    assert.equal(result.item.aiNote, 'keep-me');
    assert.equal(result.item.context, original.context);
    assert.deepEqual(analysisCardFormValues('lexical', original).suggestions, 'beneficial\nadvantageous');
  });

  test('original, context or category of only spaces blocks the edit', () => {
    for (const key of ['original', 'context', 'category']) {
      const result = applyAnalysisCardEdit('lexical', word(), { ...analysisCardFormValues('lexical', word()), [key]: '   ' });
      assert.equal(result.ok, false, key);
      assert.deepEqual(result.missingFields, [key]);
    }
  });

  test('an old card with suggestions [] still saves; a card just edited needs at least one suggestion', () => {
    const old = word({ suggestions: [] });
    assert.equal(validateAnalysisEntry('lexical', old).ok, true);
    assert.equal(applyAnalysisCardEdit('lexical', old, analysisCardFormValues('lexical', old)).ok, true);
    const edited = applyAnalysisCardEdit('lexical', old, { ...analysisCardFormValues('lexical', old), context: 'New context.' });
    assert.equal(edited.ok, false);
    assert.deepEqual(edited.missingFields, ['suggestions']);
    const cleared = applyAnalysisCardEdit('lexical', word(), { ...analysisCardFormValues('lexical', word()), suggestions: ' \n ' });
    assert.equal(cleared.ok, false);
    assert.deepEqual(cleared.missingFields, ['suggestions']);
    const fixed = applyAnalysisCardEdit('lexical', old, { ...analysisCardFormValues('lexical', old), context: 'New context.', suggestions: 'large' });
    assert.equal(fixed.ok, true);
    assert.deepEqual(fixed.item.suggestions, ['large']);
  });

  test('dropping every card saves { wordsToUpgrade: [] } with the outer keys, never null', () => {
    const value = lexical();
    let entries = createAnalysisCardEntries(value, 'lexical');
    for (const entry of entries) entries = setAnalysisCardRemoved(entries, entry.id, true);
    assert.deepEqual(collectAnalysisCards(value, entries, 'lexical'), { wordsToUpgrade: [], summaryNote: 'outer key kept' });
  });

  test('null stays null', () => {
    assert.deepEqual(createAnalysisCardEntries(null, 'lexical'), []);
    assert.equal(collectAnalysisCards(null, [], 'lexical'), null);
  });

  test('drop card i then undo restores the original deep equal, in order', () => {
    const value = lexical([word({ original: 'a' }), word({ original: 'b' }), word({ original: 'c' })]);
    for (let i = 0; i < 3; i += 1) {
      const entries = createAnalysisCardEntries(value, 'lexical');
      const dropped = setAnalysisCardRemoved(entries, entries[i].id, true);
      assert.deepEqual(collectAnalysisCards(value, dropped, 'lexical').wordsToUpgrade, value.wordsToUpgrade.filter((_, idx) => idx !== i));
      assert.deepEqual(collectAnalysisCards(value, setAnalysisCardRemoved(dropped, entries[i].id, false), 'lexical'), value);
    }
  });
});

describe('learner result page with { wordsToUpgrade: [] }', () => {
  const context = vm.createContext({ window: {} });
  vm.runInContext(readFileSync(new URL('../public/js/writing-renderers.js', import.meta.url), 'utf8'), context);
  const renderers = context.window.WritingRenderers;

  test('the lexical renderer shows the empty state instead of breaking', () => {
    const html = renderers.SECTION_RENDERERS.lexical({ wordsToUpgrade: [] });
    assert.equal(html, renderers.emptyShape());
    assert.ok(!/\[object Object\]|undefined/.test(html));
  });
});
