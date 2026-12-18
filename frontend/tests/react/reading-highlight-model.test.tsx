// D-242 / READING-HIGHLIGHT-KEEP-1: unit tests for the pure offset-based highlight model.
import { describe, expect, it } from 'vitest';

import {
  addSpan,
  buildScopeRanges,
  clearHighlightStore,
  findSpanIndexAt,
  nodeOffsetToCharOffset,
  offsetsToRange,
  offsetsToRanges,
  rangeToOffsets,
  readHighlightStore,
  readingHighlightScopeKey,
  readingHighlightStorageKey,
  removeSpanAt,
  scopeTextLength,
  writeHighlightStore,
} from '@/lib/reading-highlight-model.mjs';

describe('reading-highlight-model (D-242)', () => {
  it('round-trips offsets across <em> and nested inline markup without losing characters', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>The <em>quick brown</em> fox jumps over the lazy dog.</p>';
    document.body.appendChild(root);
    try {
      const p = root.querySelector('p')!;
      const emText = root.querySelector('em')!.firstChild as Text;
      const tailText = p.childNodes[2] as Text;

      const range = document.createRange();
      range.setStart(emText, 6); // "brown"
      range.setEnd(tailText, 4); // " fox"
      expect(range.toString()).toBe('brown fox');

      const offsets = rangeToOffsets(root, range);
      expect(offsets).toEqual({ start: 10, end: 19 });

      const rebuilt = offsetsToRange(root, offsets!.start, offsets!.end);
      expect(rebuilt).not.toBeNull();
      expect(rebuilt!.toString()).toBe('brown fox');
    } finally {
      root.remove();
    }
  });

  it('merges overlapping and touching spans in addSpan and deletes only the targeted span in removeSpanAt', () => {
    let spans = addSpan([], { start: 2, end: 8 });
    spans = addSpan(spans, { start: 15, end: 22 });
    spans = addSpan(spans, { start: 6, end: 12 }); // overlaps [2, 8] -> [2, 12]
    spans = addSpan(spans, { start: 12, end: 14 }); // touches [2, 12] -> [2, 14]
    expect(spans).toEqual([
      { start: 2, end: 14 },
      { start: 15, end: 22 },
    ]);

    expect(findSpanIndexAt(spans, 7)).toBe(0);
    expect(findSpanIndexAt(spans, 14)).toBe(0);
    expect(findSpanIndexAt(spans, 18)).toBe(1);
    expect(findSpanIndexAt(spans, 30)).toBe(-1);

    const afterRemove = removeSpanAt(spans, 7);
    expect(afterRemove).toEqual([{ start: 15, end: 22 }]);
    // Pure: original array untouched.
    expect(spans).toHaveLength(2);

    // Low #2: removing from an unnormalized list with duplicate spans deletes strictly by index.
    const dupes = [
      { start: 4, end: 10 },
      { start: 4, end: 10 },
    ];
    expect(removeSpanAt(dupes, 6)).toEqual([{ start: 4, end: 10 }]);
  });

  it('returns null when offsets exceed scope text length or are invalid', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>Short text</p>';
    expect(scopeTextLength(root)).toBe(10);
    expect(offsetsToRange(root, 0, 11)).toBeNull();
    expect(offsetsToRange(root, 10, 12)).toBeNull();
    expect(offsetsToRange(root, -1, 4)).toBeNull();
    expect(offsetsToRange(root, 5, 5)).toBeNull();
    expect(offsetsToRange(root, 7, 3)).toBeNull();
  });

  it('excludes SELECT, OPTION, INPUT, TEXTAREA, BUTTON, and [aria-live] so selecting an answer does not shift highlight offsets', () => {
    const root = document.createElement('div');
    root.innerHTML = `
      <p>Choose the right answer:
        <select aria-label="Q1">
          <option value="">--</option>
          <option value="TRUE">TRUE</option>
          <option value="FALSE">FALSE</option>
        </select>
        <input type="text" value="initial" />
        <textarea>draft note</textarea>
        <button type="button">Flag for review</button>
        <span aria-live="polite">Saved 1 answer</span>
        The final keyword stays fixed.
      </p>
    `;
    document.body.appendChild(root);
    try {
      const p = root.querySelector('p')!;
      const finalText = p.lastChild as Text;
      const idx = finalText.nodeValue!.indexOf('keyword');
      const range = document.createRange();
      range.setStart(finalText, idx);
      range.setEnd(finalText, idx + 'keyword'.length);

      const lenBefore = scopeTextLength(root);
      const offsetsBefore = rangeToOffsets(root, range);
      expect(offsetsBefore).not.toBeNull();

      // Mutate form controls and aria-live text (simulating learner selecting an answer / save banner).
      const select = root.querySelector('select') as HTMLSelectElement;
      select.value = 'FALSE';
      const opt = document.createElement('option');
      opt.textContent = 'NOT GIVEN EXTRA LONG OPTION';
      select.appendChild(opt);
      (root.querySelector('input') as HTMLInputElement).value = 'updated long answer';
      root.querySelector('button')!.textContent = 'Flagged';
      root.querySelector('[aria-live]')!.textContent = 'Saving 3 answers now...';

      expect(scopeTextLength(root)).toBe(lenBefore);
      const rebuilt = offsetsToRange(root, offsetsBefore!.start, offsetsBefore!.end);
      expect(rebuilt).not.toBeNull();
      expect(rebuilt!.toString()).toBe('keyword');

      // Anchors inside excluded controls return null.
      expect(nodeOffsetToCharOffset(root, opt.firstChild, 2)).toBeNull();
      expect(nodeOffsetToCharOffset(root, root.querySelector('button')!.firstChild, 1)).toBeNull();
      expect(nodeOffsetToCharOffset(root, root.querySelector('[aria-live]')!.firstChild, 1)).toBeNull();
    } finally {
      root.remove();
    }
  });

  it('splits spans across excluded <button> and [aria-live] subtrees so CSS.highlights never paints excluded controls', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<p>Before <em>control</em> <button type="button">Flag</button> middle <span aria-live="polite">Saved</span> after text.</p>';
    document.body.appendChild(root);
    try {
      const p = root.querySelector('p')!;
      const beforeText = p.firstChild as Text;
      const afterText = p.lastChild as Text;

      const selRange = document.createRange();
      selRange.setStart(beforeText, 0); // "Before "
      selRange.setEnd(afterText, afterText.nodeValue!.length); // " after text."

      const lenBefore = scopeTextLength(root);
      const offsets = rangeToOffsets(root, selRange);
      expect(offsets).not.toBeNull();

      const splitRanges = offsetsToRanges(root, offsets!.start, offsets!.end);
      expect(splitRanges).toHaveLength(3);
      expect(splitRanges.map((r) => r.toString())).toEqual([
        'Before control ',
        ' middle ',
        ' after text.',
      ]);
      for (const r of splitRanges) {
        expect(r.toString()).not.toContain('Flag');
        expect(r.toString()).not.toContain('Saved');
      }

      // Mutate button + aria-live text -> len and rebuilt ranges stay invariant.
      root.querySelector('button')!.textContent = 'Flagged for review';
      root.querySelector('[aria-live]')!.textContent = 'All answers saved 100%';
      expect(scopeTextLength(root)).toBe(lenBefore);

      const built = buildScopeRanges(root, { len: lenBefore, spans: [offsets!] });
      expect(built.valid).toBe(true);
      expect(built.ranges.map((r) => r.toString())).toEqual([
        'Before control ',
        ' middle ',
        ' after text.',
      ]);
    } finally {
      root.remove();
    }
  });

  it('excludes implicit live-region roles (status, alert, log, progressbar) even without aria-live', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<p>Prompt text <small role="status">Saving…</small> <span role="alert">Error</span> <span role="log">Log</span> <span role="progressbar">50%</span> tail word.</p>';
    document.body.appendChild(root);
    try {
      const lenBefore = scopeTextLength(root);
      const p = root.querySelector('p')!;
      const tailText = p.lastChild as Text;
      const tailStart = tailText.nodeValue!.indexOf('tail');
      const r = document.createRange();
      r.setStart(tailText, tailStart);
      r.setEnd(tailText, tailStart + 'tail'.length);
      const offsets = rangeToOffsets(root, r);
      expect(offsets).not.toBeNull();

      // Remove and mutate implicit live-region nodes -> len and rebuilt range stay invariant.
      root.querySelector('[role="status"]')!.textContent = 'Not saved to the server.';
      root.querySelector('[role="alert"]')!.remove();
      expect(scopeTextLength(root)).toBe(lenBefore);

      const rebuilt = buildScopeRanges(root, { len: lenBefore, spans: [offsets!] });
      expect(rebuilt.valid).toBe(true);
      expect(rebuilt.ranges.map((range) => range.toString())).toEqual(['tail']);

      expect(nodeOffsetToCharOffset(root, root.querySelector('[role="status"]')!.firstChild, 1)).toBeNull();
      expect(nodeOffsetToCharOffset(root, root.querySelector('[role="log"]')!.firstChild, 1)).toBeNull();
      expect(nodeOffsetToCharOffset(root, root.querySelector('[role="progressbar"]')!.firstChild, 1)).toBeNull();
    } finally {
      root.remove();
    }
  });

  it('drops stale scope highlights when stored len differs from current DOM text length', () => {
    const root = document.createElement('div');
    root.innerHTML = '<p>Updated passage text edited by admin.</p>';
    const stale = buildScopeRanges(root, { len: 12, spans: [{ start: 0, end: 5 }] });
    expect(stale).toEqual({ valid: false, ranges: [] });

    const valid = buildScopeRanges(root, {
      len: scopeTextLength(root),
      spans: [{ start: 0, end: 7 }],
    });
    expect(valid.valid).toBe(true);
    expect(valid.ranges).toHaveLength(1);
    expect(valid.ranges[0].toString()).toBe('Updated');
  });

  it('drops cross-scope ranges and safely handles corrupted sessionStorage', () => {
    const passage = document.createElement('div');
    passage.textContent = 'Passage text';
    const questions = document.createElement('div');
    questions.textContent = 'Question text';
    document.body.append(passage, questions);
    try {
      const cross = document.createRange();
      cross.setStart(passage.firstChild!, 2);
      cross.setEnd(questions.firstChild!, 4);
      expect(rangeToOffsets(passage, cross)).toBeNull();
      expect(rangeToOffsets(questions, cross)).toBeNull();
    } finally {
      passage.remove();
      questions.remove();
    }

    sessionStorage.clear();
    const key = readingHighlightStorageKey('att-1');
    expect(key).toBe('reading-hl:att-1');
    expect(readingHighlightScopeKey('p', 'p-1')).toBe('p:p-1');
    expect(readingHighlightScopeKey('q', 'p-1')).toBe('q:p-1');

    sessionStorage.setItem(key, '{not-json');
    expect(readHighlightStore(sessionStorage, 'att-1')).toEqual({});

    sessionStorage.setItem(key, JSON.stringify({ scopes: { 'p:p-1': { len: 5, spans: [[0, 99], ['bad']] } } }));
    expect(readHighlightStore(sessionStorage, 'att-1')).toEqual({});

    writeHighlightStore(sessionStorage, 'att-1', {
      'p:p-1': { len: 20, spans: [{ start: 1, end: 6 }] },
    });
    const raw = sessionStorage.getItem(key)!;
    expect(JSON.parse(raw)).toEqual({ v: 1, scopes: { 'p:p-1': { len: 20, spans: [[1, 6]] } } });
    expect(readHighlightStore(sessionStorage, 'att-1')).toEqual({
      'p:p-1': { len: 20, spans: [{ start: 1, end: 6 }] },
    });

    clearHighlightStore(sessionStorage, 'att-1');
    expect(sessionStorage.getItem(key)).toBeNull();
  });
});
