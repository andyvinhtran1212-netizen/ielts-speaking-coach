import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  analysisEditorKind,
  analysisFormValues,
  applyAnalysisFormEdit,
} from '../lib/admin-writing-grade-model.mjs';

const KEY = 'recurring';

function recurring(overrides = {}) {
  return {
    summary: 'Lỗi mạo từ giảm.',
    improvements: ['Dùng mạo từ đúng hơn', 'Câu ghép rõ hơn'],
    stillRecurring: ['Thì quá khứ', 'Chia động từ'],
    model_note: 'keep-me',
    ...overrides,
  };
}

describe('WR-GRADE-RECURRING-FORM-1', () => {
  test('line lists only when both lists are arrays of strings; other shapes → JSON; null → JSON', () => {
    assert.equal(analysisEditorKind(KEY, recurring()), 'form');
    assert.equal(analysisEditorKind(KEY, recurring({ improvements: [], stillRecurring: [] })), 'form');
    assert.equal(analysisEditorKind(KEY, recurring({ stillRecurring: 'Thì quá khứ' })), null);
    assert.equal(analysisEditorKind(KEY, recurring({ stillRecurring: { pattern: 'x' } })), null);
    assert.equal(analysisEditorKind(KEY, recurring({ stillRecurring: 3 })), null);
    assert.equal(analysisEditorKind(KEY, recurring({ stillRecurring: undefined })), null);
    assert.equal(analysisEditorKind(KEY, recurring({ improvements: ['ok', { a: 1 }] })), null);
    assert.equal(analysisEditorKind(KEY, recurring({ summary: 5 })), null);
    assert.equal(analysisEditorKind(KEY, null), null);
    assert.equal(analysisEditorKind(KEY, ['a']), null);
  });

  test('round trip without edits is deep equal (unknown keys kept)', () => {
    const value = recurring();
    const result = applyAnalysisFormEdit(KEY, value, analysisFormValues(KEY, value));
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, recurring());
  });

  test('added, edited and dropped lines come out as a trimmed string array without empty lines', () => {
    const value = recurring();
    const form = analysisFormValues(KEY, value);
    const result = applyAnalysisFormEdit(KEY, value, {
      ...form,
      improvements: ['  Dùng mạo từ đúng hơn hẳn ', '', '   ', 'Mới thêm  '],
      stillRecurring: ['Chia động từ'],
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.value, recurring({
      improvements: ['Dùng mạo từ đúng hơn hẳn', 'Mới thêm'],
      stillRecurring: ['Chia động từ'],
    }));
  });

  test('untouched lists with padded or empty lines are kept as is when only the summary changes', () => {
    const value = recurring({ improvements: ['  Better articles  ', ''], stillRecurring: [' Thì quá khứ'] });
    const untouched = applyAnalysisFormEdit(KEY, value, analysisFormValues(KEY, value));
    assert.equal(untouched.value, value, 'same object when nothing changed');
    const summaryOnly = applyAnalysisFormEdit(KEY, value, { ...analysisFormValues(KEY, value), summary: 'Tóm tắt mới.' });
    assert.equal(summaryOnly.ok, true);
    assert.deepEqual(summaryOnly.value, { ...value, summary: 'Tóm tắt mới.' });
  });

  test('dropping a line then restoring it gives the original array back', () => {
    const value = recurring();
    const restored = applyAnalysisFormEdit(KEY, value, { ...analysisFormValues(KEY, value), stillRecurring: ['Thì quá khứ', 'Chia động từ'] });
    assert.equal(restored.value, value, 'same object when nothing changed');
  });

  test('a summary of only spaces is blocked when it had text', () => {
    const value = recurring();
    const result = applyAnalysisFormEdit(KEY, value, { ...analysisFormValues(KEY, value), summary: '  ' });
    assert.equal(result.ok, false);
    assert.deepEqual(result.missingFields, ['summary']);
  });
});
