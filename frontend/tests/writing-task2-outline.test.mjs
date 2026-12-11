import assert from 'node:assert/strict';
import test from 'node:test';

import {
  clearForeignTask2Outlines,
  clearTask2Outline,
  countMatchingTask2OutlineTips,
  extractCopiedOutlineText,
  hasMatchingTask2OutlineTips,
  isOutlineCopyPaste,
  isSelfPracticeTask2,
  OUTLINE_FIELD_MAX_CHARS,
  outlineStorageKey,
  readTask2Outline,
  shouldCollapseOutlineByDefault,
  writeTask2Outline,
} from '../lib/writing-task2-outline.mjs';

function memoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    get length() { return map.size; },
    key: (i) => Array.from(map.keys())[i] ?? null,
  };
}

test('isSelfPracticeTask2 allows only non-exam self-practice Task 2 sessions', () => {
  assert.equal(isSelfPracticeTask2({ selfPractice: { sessionId: 'sp-1' }, taskType: 'task2' }), true);
  assert.equal(isSelfPracticeTask2({ selfPractice: { sessionId: 'sp-1' }, taskType: 'task_2' }), true);
  assert.equal(isSelfPracticeTask2({ selfPractice: { sessionId: 'sp-1' }, taskType: 'task1_academic' }), false);
  assert.equal(isSelfPracticeTask2({ selfPractice: { sessionId: 'sp-1' }, taskType: 'task1_general' }), false);
  assert.equal(isSelfPracticeTask2({ selfPractice: { sessionId: 'sp-1' }, taskType: 'task2', examOnly: true }), false);
  assert.equal(isSelfPracticeTask2({ selfPractice: { sessionId: 'sp-1' }, taskType: 'task2', assignmentId: 'a-1' }), false);
  assert.equal(isSelfPracticeTask2({ selfPractice: { sessionId: 'sp-1' }, taskType: 'task2', composeScratchpad: true }), false);
  assert.equal(isSelfPracticeTask2({ selfPractice: { sessionId: 'sp-1' }, taskType: 'task2', room: {} }), false);
  assert.equal(isSelfPracticeTask2({ selfPractice: null, taskType: 'task2' }), false);
});

test('persists outline per accountId + sessionId, isolates accounts, and cleans blank/malformed entries', () => {
  const s = memoryStorage();
  assert.equal(writeTask2Outline(s, 'u-1', 'sp-1', {
    thesis: 'Partly agree',
    body1: 'Public transit saves time',
    body2: 'Lower emissions',
  }, 1000), true);

  assert.deepEqual(readTask2Outline(s, 'u-1', 'sp-1'), {
    thesis: 'Partly agree',
    body1: 'Public transit saves time',
    body2: 'Lower emissions',
  });
  assert.equal(readTask2Outline(s, 'u-2', 'sp-1'), null);
  assert.equal(readTask2Outline(s, 'u-1', 'sp-2'), null);

  // Blank outline removes entry.
  assert.equal(writeTask2Outline(s, 'u-1', 'sp-1', { thesis: '  ', body1: '', body2: '' }), false);
  assert.equal(readTask2Outline(s, 'u-1', 'sp-1'), null);
  assert.equal(s.length, 0);

  // Malformed JSON cleans up safely.
  s.setItem(outlineStorageKey('u-1', 'sp-bad'), '{bad');
  assert.equal(readTask2Outline(s, 'u-1', 'sp-bad'), null);
  assert.equal(s.length, 0);

  // Foreign account cleanup preserves own entries and deletes other accounts.
  writeTask2Outline(s, 'u-1', 'sp-own', { thesis: 'Keep', body1: '', body2: '' });
  writeTask2Outline(s, 'u-2', 'sp-other', { thesis: 'Drop', body1: '', body2: '' });
  clearForeignTask2Outlines(s, 'u-1');
  assert.deepEqual(readTask2Outline(s, 'u-1', 'sp-own'), { thesis: 'Keep', body1: '', body2: '' });
  assert.equal(readTask2Outline(s, 'u-2', 'sp-other'), null);

  clearTask2Outline(s, 'u-1', 'sp-own');
  assert.equal(s.length, 0);
});

test('shouldCollapseOutlineByDefault collapses at <= 640px and stays open on desktop', () => {
  assert.equal(shouldCollapseOutlineByDefault({ innerWidth: 390 }), true);
  assert.equal(shouldCollapseOutlineByDefault({ innerWidth: 640 }), true);
  assert.equal(shouldCollapseOutlineByDefault({ innerWidth: 1280 }), false);
  assert.equal(shouldCollapseOutlineByDefault({
    innerWidth: 1024,
    matchMedia: (q) => ({ matches: q.includes('640px') }),
  }), true);
});

test('countMatchingTask2OutlineTips includes task_2 and both outlines only', () => {
  const tips = [
    { id: '1', task_type: 'task_2', content_type: 'outline' },
    { id: '2', task_type: 'both', content_type: 'outline' },
    { id: '3', task_type: 'task_1', content_type: 'outline' },
    { id: '4', task_type: 'task_2', content_type: 'tip' },
    { id: '5', task_type: 'both', content_type: 'sample' },
  ];
  assert.equal(countMatchingTask2OutlineTips(tips), 2);
  assert.equal(hasMatchingTask2OutlineTips(tips), true);
  assert.equal(hasMatchingTask2OutlineTips(tips.slice(2)), false);
});

test('extractCopiedOutlineText and isOutlineCopyPaste distinguish self copy/cut vs external or expired paste', () => {
  const fullText = 'Public transport reduces traffic congestion in big cities.';
  const el = { value: fullText, selectionStart: 0, selectionEnd: fullText.length };
  const copied = extractCopiedOutlineText(el, null);
  assert.equal(copied, el.value);
  const fields = { thesis: '', body1: el.value, body2: '' };

  assert.equal(isOutlineCopyPaste(copied, { text: copied, kind: 'copy', copiedAt: 1000 }, fields, 2000), true);
  assert.equal(isOutlineCopyPaste('External AI essay paragraph copied elsewhere', { text: copied, kind: 'copy', copiedAt: 1000 }, fields, 2000), false);
  assert.equal(isOutlineCopyPaste(copied, null, fields, 2000), false);

  // Cut removes text from the outline field before paste, so cut markers still match within TTL.
  assert.equal(isOutlineCopyPaste(copied, { text: copied, kind: 'cut', copiedAt: 1000 }, { thesis: '', body1: '', body2: '' }, 2000), true);
  // Expired markers fail closed.
  assert.equal(isOutlineCopyPaste(copied, { text: copied, kind: 'copy', copiedAt: 1000 }, fields, 1000 + (6 * 60 * 1000)), false);
  assert.equal(isOutlineCopyPaste(copied, { text: copied, kind: 'cut', copiedAt: 1000 }, { thesis: '', body1: '', body2: '' }, 1000 + (6 * 60 * 1000)), false);
});

test('persists hasExternalPaste across reload and blocks outline copy/cut exemption when tainted', () => {
  assert.equal(OUTLINE_FIELD_MAX_CHARS, 2000);
  const s = memoryStorage();
  const pastedNote = 'Externally sourced essay text pasted into the outline before reload.';
  assert.equal(writeTask2Outline(s, 'u-1', 'sp-tainted', {
    thesis: '',
    body1: pastedNote,
    body2: '',
    hasExternalPaste: true,
  }, 1000), true);

  const restored = readTask2Outline(s, 'u-1', 'sp-tainted');
  assert.equal(restored.hasExternalPaste, true);
  assert.equal(
    isOutlineCopyPaste(pastedNote, { text: pastedNote, kind: 'copy', copiedAt: 1000, hasExternalPaste: true }, restored, 2000),
    false,
  );
  assert.equal(
    isOutlineCopyPaste(pastedNote, { text: pastedNote, kind: 'copy', copiedAt: 1000 }, restored, 2000),
    false,
  );
  assert.equal(
    isOutlineCopyPaste(pastedNote, { text: pastedNote, kind: 'cut', copiedAt: 1000, hasExternalPaste: true }, { thesis: '', body1: '', body2: '' }, 2000),
    false,
  );
});
