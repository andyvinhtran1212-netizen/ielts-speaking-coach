import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  analysisCardFormValues,
  analysisEditorKind,
  analysisFormFields,
  analysisFormValues,
  applyAnalysisCardEdit,
  applyAnalysisFormEdit,
  collectAnalysisCards,
  createAnalysisCardEntries,
  setAnalysisCardRemoved,
} from '../lib/admin-writing-grade-model.mjs';

const KEY = 'sentence-structure';

function legacy() {
  return {
    sentenceUpgrades: [
      { original: 'I think it good.', rewritten: 'I believe it is beneficial.', explanation: 'Thiếu động từ.', tag: 'keep' },
      { original: 'Many people.', rewritten: 'Many people agree.', explanation: '' },
    ],
    note: 'outer',
  };
}

function phase15c() {
  return {
    summary: 'Câu còn đơn giản.',
    common_issues: [{ pattern: 'run-on', count: 3, examples: ['a', 'b'] }],
    complexity_indicator: 'low',
    current_essay_observation: 'Bài này dùng nhiều câu đơn.',
    focus_theme: { title: 'Mệnh đề quan hệ', why: 'Giúp nối ý.', this_week_practice: 'Viết 5 câu.', extra: 1 },
    model_note: 'keep-me',
  };
}

describe('WR-GRADE-SENTENCE-STRUCTURE-FORM-1 shapes', () => {
  test('sentenceUpgrades → cards, 1.5c → form, anything else → JSON', () => {
    assert.equal(analysisEditorKind(KEY, legacy()), 'cards');
    assert.equal(analysisEditorKind(KEY, { sentenceUpgrades: [] }), 'cards');
    assert.equal(analysisEditorKind(KEY, phase15c()), 'form');
    assert.equal(analysisEditorKind(KEY, { summary: 'only summary' }), 'form');
    assert.equal(analysisEditorKind(KEY, null), null);
    assert.equal(analysisEditorKind(KEY, 'text'), null);
    assert.equal(analysisEditorKind(KEY, { foo: 1 }), null);
    assert.equal(analysisEditorKind(KEY, { sentenceUpgrades: 'x' }), null);
    assert.equal(analysisEditorKind(KEY, { sentenceUpgrades: [{ original: 1 }] }), null);
    assert.equal(analysisEditorKind(KEY, { ...phase15c(), focus_theme: 'string theme' }), null);
    assert.equal(analysisEditorKind(KEY, { ...phase15c(), summary: 5 }), null);
    assert.equal(analysisEditorKind(KEY, { ...phase15c(), focus_theme: { ...phase15c().focus_theme, why: 2 } }), null);
  });
});

describe('legacy sentenceUpgrades cards', () => {
  test('round trip without edits is deep equal', () => {
    const value = legacy();
    const entries = createAnalysisCardEntries(value, KEY).map((entry) => {
      const result = applyAnalysisCardEdit(KEY, entry.data, analysisCardFormValues(KEY, entry.data));
      assert.equal(result.ok, true, result.error);
      return { ...entry, data: result.item };
    });
    assert.deepEqual(collectAnalysisCards(value, entries, KEY), value);
  });

  test('original / rewritten of only spaces block; an edited card needs an explanation', () => {
    const item = legacy().sentenceUpgrades[0];
    for (const key of ['original', 'rewritten']) {
      const result = applyAnalysisCardEdit(KEY, item, { ...analysisCardFormValues(KEY, item), [key]: '  ' });
      assert.equal(result.ok, false);
      assert.deepEqual(result.missingFields, [key]);
    }
    const old = legacy().sentenceUpgrades[1];
    assert.equal(applyAnalysisCardEdit(KEY, old, analysisCardFormValues(KEY, old)).ok, true);
    const edited = applyAnalysisCardEdit(KEY, old, { ...analysisCardFormValues(KEY, old), rewritten: 'Many people agree with this.' });
    assert.equal(edited.ok, false);
    assert.deepEqual(edited.missingFields, ['explanation']);
  });

  test('drop then undo restores the original; drop all keeps the outer keys', () => {
    const value = legacy();
    const entries = createAnalysisCardEntries(value, KEY);
    const dropped = setAnalysisCardRemoved(entries, 1, true);
    assert.deepEqual(collectAnalysisCards(value, setAnalysisCardRemoved(dropped, 1, false), KEY), value);
    const all = setAnalysisCardRemoved(dropped, 2, true);
    assert.deepEqual(collectAnalysisCards(value, all, KEY), { sentenceUpgrades: [], note: 'outer' });
  });
});

describe('1.5c form', () => {
  test('shows the 5 text fields; unchanged form returns the same object', () => {
    const value = phase15c();
    assert.deepEqual(analysisFormFields(KEY, value).map((field) => field.key), ['summary', 'current_essay_observation', 'title', 'why', 'this_week_practice']);
    const result = applyAnalysisFormEdit(KEY, value, analysisFormValues(KEY, value));
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, phase15c());
  });

  test('editing one box changes only that key; common_issues and complexity_indicator never change', () => {
    const value = phase15c();
    const result = applyAnalysisFormEdit(KEY, value, { ...analysisFormValues(KEY, value), why: '  Nối ý mượt hơn.  ' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, { ...phase15c(), focus_theme: { ...phase15c().focus_theme, why: 'Nối ý mượt hơn.' } });
    const tamper = applyAnalysisFormEdit(KEY, value, { common_issues: 'x', complexity_indicator: 'high' });
    assert.deepEqual(tamper.value, phase15c());
  });

  test('a box of only spaces is blocked when it had text or is required', () => {
    const value = phase15c();
    for (const key of ['summary', 'current_essay_observation', 'title', 'why', 'this_week_practice']) {
      const result = applyAnalysisFormEdit(KEY, value, { ...analysisFormValues(KEY, value), [key]: '   ' });
      assert.equal(result.ok, false, key);
      assert.deepEqual(result.missingFields, [key]);
    }
  });

  test('absent keys are not added and a missing focus_theme hides its fields', () => {
    const value = { summary: 'S' };
    assert.deepEqual(analysisFormFields(KEY, value).map((field) => field.key), ['summary', 'current_essay_observation']);
    const result = applyAnalysisFormEdit(KEY, value, { summary: 'S', current_essay_observation: '  ' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, { summary: 'S' });
  });
});
