// DICT-VARIANT-LABEL-1 (#171): neutral "Khác cách viết" label on legacy and lexical-v2 dictation views.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { DictationComparison, DICTATION_VARIANT_LABEL } from '@/components/dictation-evidence';
import { LEXICAL_DICTATION_POLICY } from '@/lib/listening-dictation-controller.mjs';

afterEach(() => { cleanup(); });

describe('DictationComparison spelling variants (#171)', () => {
  it('legacy grade.diff marks spelling variants neutrally and keeps regular wrong red', () => {
    const grade = {
      grading_version: 'legacy-whitespace-v1',
      score: 0.5,
      correct_words: 2,
      total_words: 4,
      diff: [
        { op: 'match', expected: 'The', actual: 'The' },
        { op: 'wrong', expected: 'centre', actual: 'center' },
        { op: 'wrong', expected: 'cat', actual: 'dog' },
        { op: 'match', expected: 'runs', actual: 'runs' },
      ],
    };
    const { container } = render(<DictationComparison grade={grade} />);
    const variantSpan = container.querySelector('.is-variant') as HTMLElement;
    const wrongSpan = container.querySelector('.is-wrong') as HTMLElement;

    expect(variantSpan).toBeTruthy();
    expect(variantSpan.getAttribute('title')).toBe(DICTATION_VARIANT_LABEL);
    expect(variantSpan.style.color).toBe('var(--av-text-muted)');
    expect(variantSpan.textContent).toContain('Khác cách viết (vd 15/fifteen) — hiện vẫn tính là sai');
    expect(variantSpan.textContent).not.toMatch(/không bị trừ điểm/i);

    expect(wrongSpan).toBeTruthy();
    expect(wrongSpan.getAttribute('title')).toBe('Sai từ');
    expect(wrongSpan.textContent).toContain('dog');

    // Score & counts untouched on the grade object.
    expect(grade.score).toBe(0.5);
    expect(grade.correct_words).toBe(2);
    expect(grade.total_words).toBe(4);
  });

  it('a variant before a full stop is still labelled a variant, with the word as typed (683)', () => {
    const { container } = render(<DictationComparison grade={{
      grading_version: 'legacy-whitespace-v1',
      diff: [
        { op: 'match', expected: 'the', actual: 'the' },
        { op: 'wrong', expected: 'centre.', actual: 'Center.' },
      ],
    }} />);
    expect(container.querySelector('.is-variant')?.textContent).toContain('Khác cách viết');
    expect(container.querySelector('.is-variant s')?.textContent).toBe('Center.');
    expect(screen.queryByTitle('Sai từ')).toBeNull();
  });

  it('lexical-v2 marks BOTH reference and user sides neutrally for paired variant wrong ops while keeping regular wrong red', () => {
    const grade = {
      grading_version: LEXICAL_DICTATION_POLICY,
      score: 0.25,
      correct_words: 1,
      total_words: 4,
      reference_segments: [
        { kind: 'lexical', raw: 'The', start: 0, end: 3 },
        { kind: 'whitespace', raw: ' ', start: 3, end: 4 },
        { kind: 'lexical', raw: 'fifteen', start: 4, end: 11 },
        { kind: 'whitespace', raw: ' ', start: 11, end: 12 },
        { kind: 'lexical', raw: 'café', start: 12, end: 16 },
        { kind: 'whitespace', raw: ' ', start: 16, end: 17 },
        { kind: 'lexical', raw: 'cat', start: 17, end: 20 },
      ],
      user_segments: [
        { kind: 'lexical', raw: 'The', start: 0, end: 3 },
        { kind: 'whitespace', raw: ' ', start: 3, end: 4 },
        { kind: 'lexical', raw: '15', start: 4, end: 6 },
        { kind: 'whitespace', raw: ' ', start: 6, end: 7 },
        { kind: 'lexical', raw: 'cafe', start: 7, end: 11 },
        { kind: 'whitespace', raw: ' ', start: 11, end: 12 },
        { kind: 'lexical', raw: 'dog', start: 12, end: 15 },
      ],
      diff: [
        { op: 'match', expected: 'The', actual: 'The', expected_span: { segment_index: 0, start: 0, end: 3 }, actual_span: { segment_index: 0, start: 0, end: 3 } },
        { op: 'wrong', expected: 'fifteen', actual: '15', expected_span: { segment_index: 2, start: 4, end: 11 }, actual_span: { segment_index: 2, start: 4, end: 6 } },
        { op: 'wrong', expected: 'café', actual: 'cafe', expected_span: { segment_index: 4, start: 12, end: 16 }, actual_span: { segment_index: 4, start: 7, end: 11 } },
        { op: 'wrong', expected: 'cat', actual: 'dog', expected_span: { segment_index: 6, start: 17, end: 20 }, actual_span: { segment_index: 6, start: 12, end: 15 } },
      ],
    };
    const { container } = render(<DictationComparison grade={grade} />);
    const refSide = container.querySelector('[data-dictation-side="reference"]')!;
    const userSide = container.querySelector('[data-dictation-side="user"]')!;

    const refVariants = Array.from(refSide.querySelectorAll('[data-variant="true"]')) as HTMLElement[];
    const userVariants = Array.from(userSide.querySelectorAll('[data-variant="true"]')) as HTMLElement[];
    expect(refVariants.map((el) => el.textContent)).toEqual(['fifteen', 'café']);
    expect(userVariants.map((el) => el.textContent)).toEqual(['15', 'cafe']);
    for (const el of [...refVariants, ...userVariants]) {
      expect(el.style.color).toBe('var(--av-text-muted)');
      expect(el.getAttribute('title')).toBe(DICTATION_VARIANT_LABEL);
    }

    const refWrong = refSide.querySelector('.is-wrong') as HTMLElement;
    const userWrong = userSide.querySelector('.is-wrong') as HTMLElement;
    expect(refWrong.textContent).toBe('cat');
    expect(userWrong.textContent).toBe('dog');
    expect(refWrong.style.color).toBe('var(--av-error)');
    expect(userWrong.style.color).toBe('var(--av-error)');

    expect(screen.getByText(/Khác cách viết \(vd 15\/fifteen\) — hiện vẫn tính là sai/)).toBeTruthy();
    expect(container.textContent).not.toMatch(/không bị trừ điểm/i);
  });
});
