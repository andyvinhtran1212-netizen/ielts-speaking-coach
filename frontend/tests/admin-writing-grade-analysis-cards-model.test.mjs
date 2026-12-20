import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  analysisCardFormValues,
  applyAnalysisCardEdit,
  canEditAnalysisCards,
  collectAnalysisCards,
  createAnalysisCardEntries,
  setAnalysisCardRemoved,
  validateAnalysisEntry,
} from '../lib/admin-writing-grade-model.mjs';

function ideaItem(overrides = {}) {
  return {
    paragraph: 2,
    originalIdea: 'Technology helps students.',
    issue: 'Ý chưa được phát triển.',
    explanation: 'Thiếu ví dụ cụ thể.',
    suggestion: { instruction: 'Thêm ví dụ.', example: 'For instance, online courses...', hint: 'keep-nested' },
    aiTag: 'keep-me',
    ...overrides,
  };
}

function coherenceItem(overrides = {}) {
  return {
    location: 'Đoạn 1, câu 2',
    issue: 'Thiếu từ nối.',
    explanation: 'Hai ý nhảy cóc.',
    suggestion: { instruction: 'Dùng "However".', example: 'However, ...' },
    ...overrides,
  };
}

function editAll(sectionKey, list) {
  const entries = createAnalysisCardEntries(list);
  return entries.map((entry) => {
    const result = applyAnalysisCardEdit(sectionKey, entry.data, analysisCardFormValues(sectionKey, entry.data));
    assert.equal(result.ok, true, result.error);
    return { ...entry, data: result.item };
  });
}

describe('WR-GRADE-COHERENCE-IDEA-CARDS-1 card helpers', () => {
  test('opening and saving every card unchanged sends the original back deep-equal (unknown keys kept)', () => {
    const idea = [ideaItem(), ideaItem({ paragraph: 3, originalIdea: '  padded idea  ' })];
    assert.deepEqual(collectAnalysisCards(idea, editAll('idea-development', idea)), idea);
    const coherence = [coherenceItem(), coherenceItem({ extra: { nested: true } })];
    assert.deepEqual(collectAnalysisCards(coherence, editAll('coherence', coherence)), coherence);
  });

  test('editing keeps paragraph as the same integer and merges suggestion over the original', () => {
    const original = ideaItem();
    const result = applyAnalysisCardEdit('idea-development', original, {
      ...analysisCardFormValues('idea-development', original),
      issue: '  Ý mới  ',
      instruction: 'Hướng mới',
    });
    assert.equal(result.ok, true);
    assert.equal(result.item.paragraph, 2);
    assert.equal(typeof result.item.paragraph, 'number');
    assert.equal(result.item.issue, 'Ý mới');
    assert.equal(result.item.aiTag, 'keep-me');
    assert.deepEqual(result.item.suggestion, { instruction: 'Hướng mới', example: 'For instance, online courses...', hint: 'keep-nested' });
    assert.deepEqual(original, ideaItem(), 'original object is not mutated');
  });

  test('a missing paragraph is not invented', () => {
    const { paragraph, ...noParagraph } = ideaItem();
    void paragraph;
    const result = applyAnalysisCardEdit('idea-development', noParagraph, { ...analysisCardFormValues('idea-development', noParagraph), issue: 'x' });
    assert.equal(result.ok, true);
    assert.equal('paragraph' in result.item, false);
  });

  test('a required field of only spaces blocks the edit (trim before the check)', () => {
    const original = coherenceItem();
    const result = applyAnalysisCardEdit('coherence', original, { ...analysisCardFormValues('coherence', original), issue: '    ' });
    assert.equal(result.ok, false);
    assert.deepEqual(result.missingFields, ['issue']);
    assert.match(result.error, /Vấn đề/);
    assert.equal(result.item, original);

    const ideaResult = applyAnalysisCardEdit('idea-development', ideaItem(), { originalIdea: ' \n ' });
    assert.equal(ideaResult.ok, false);
    assert.deepEqual(ideaResult.missingFields, ['originalIdea']);

    const instr = applyAnalysisCardEdit('coherence', original, { instruction: '  ' });
    assert.equal(instr.ok, false);
    assert.deepEqual(instr.missingFields, ['instruction']);
  });

  test('optional location and example may be empty; Idea also requires originalIdea', () => {
    assert.equal(validateAnalysisEntry('coherence', coherenceItem({ location: '', suggestion: { instruction: 'x', example: '' } })).ok, true);
    assert.equal(validateAnalysisEntry('idea-development', ideaItem({ originalIdea: '' })).ok, false);
    assert.equal(validateAnalysisEntry('coherence', coherenceItem({ originalIdea: undefined })).ok, true);
  });

  test('suggestion without example shows an empty box and saving adds no new key', () => {
    const original = coherenceItem({ suggestion: { instruction: 'Dùng từ nối.' } });
    delete original.location;
    const form = analysisCardFormValues('coherence', original);
    assert.equal(form.example, '');
    assert.equal(form.location, '');
    const unchanged = applyAnalysisCardEdit('coherence', original, form);
    assert.deepEqual(unchanged.item, original);
    const edited = applyAnalysisCardEdit('coherence', original, { ...form, issue: 'Mới', example: '   ' });
    assert.equal(edited.ok, true);
    assert.deepEqual(Object.keys(edited.item.suggestion), ['instruction']);
    assert.equal('location' in edited.item, false);
  });

  test('original array with every card dropped saves []', () => {
    const list = [coherenceItem(), coherenceItem({ issue: 'b' })];
    let entries = createAnalysisCardEntries(list);
    entries = setAnalysisCardRemoved(entries, 1, true);
    entries = setAnalysisCardRemoved(entries, 2, true);
    assert.deepEqual(collectAnalysisCards(list, entries), []);
  });

  test('null section has no cards and stays null', () => {
    assert.equal(canEditAnalysisCards('coherence', null), false);
    assert.equal(canEditAnalysisCards('idea-development', null), false);
    assert.equal(collectAnalysisCards(null, createAnalysisCardEntries(null)), null);
  });

  test('string suggestion or odd shapes keep the JSON editor', () => {
    assert.equal(canEditAnalysisCards('coherence', [coherenceItem({ suggestion: 'Dùng however' })]), false);
    assert.equal(canEditAnalysisCards('idea-development', [ideaItem(), ideaItem({ suggestion: 'x' })]), false);
    assert.equal(canEditAnalysisCards('coherence', ['text']), false);
    assert.equal(canEditAnalysisCards('coherence', [coherenceItem({ issue: 5 })]), false);
    assert.equal(canEditAnalysisCards('coherence', [coherenceItem({ suggestion: { instruction: 1 } })]), false);
    assert.equal(canEditAnalysisCards('coherence', { issue: 'x' }), false);
    assert.equal(canEditAnalysisCards('mistakes', [coherenceItem()]), false);
    assert.equal(canEditAnalysisCards('coherence', [coherenceItem()]), true);
    assert.equal(canEditAnalysisCards('idea-development', [ideaItem()]), true);
    assert.equal(canEditAnalysisCards('coherence', []), true);
  });

  test('dropping card i then undo restores the original deep-equal and in order', () => {
    const list = [ideaItem({ issue: 'a' }), ideaItem({ issue: 'b', paragraph: 3 }), ideaItem({ issue: 'c', paragraph: 4 })];
    for (let i = 0; i < list.length; i += 1) {
      const entries = createAnalysisCardEntries(list);
      const dropped = setAnalysisCardRemoved(entries, entries[i].id, true);
      assert.deepEqual(collectAnalysisCards(list, dropped), list.filter((_, idx) => idx !== i));
      const restored = setAnalysisCardRemoved(dropped, entries[i].id, false);
      assert.deepEqual(collectAnalysisCards(list, restored), list);
    }
  });
});
