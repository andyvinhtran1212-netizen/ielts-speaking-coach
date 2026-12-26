// Mục 1094 (D-1425): the boxed word is the one the learner should have typed,
// so neither the legend nor the screen-reader label may read as "you got it right".
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { DictationDiff, DiffLegend } from '@/components/learner/listening-session/dictation-diff';
import { LEXICAL_DICTATION_POLICY } from '@/lib/listening-dictation-controller.mjs';

afterEach(cleanup);

const words = (list: string[]) => list.map((raw) => ({ kind: 'lexical', raw }));

// Heard "the cat runs", typed "the dog": one right, one wrong, one missed.
const lexical = {
  grading_version: LEXICAL_DICTATION_POLICY,
  reference_segments: words(['the', 'cat', 'runs']),
  user_segments: words(['the', 'dog']),
  diff: [
    { op: 'match', expected: 'the', actual: 'the', expected_span: { segment_index: 0 }, actual_span: { segment_index: 0 } },
    { op: 'wrong', expected: 'cat', actual: 'dog', expected_span: { segment_index: 1 }, actual_span: { segment_index: 1 } },
    { op: 'miss', expected: 'runs', actual: null, expected_span: { segment_index: 2 }, actual_span: null },
  ],
};
const old = {
  grading_version: 'legacy-whitespace-v1',
  user_text: 'the dog',
  diff: lexical.diff.map(({ op, expected, actual }) => ({ op, expected, actual })),
};
const allRight = {
  lexical: { ...lexical, reference_segments: words(['the']), user_segments: words(['the']), diff: lexical.diff.slice(0, 1) },
  old: { ...old, user_text: 'the', diff: old.diff.slice(0, 1) },
};

const row = (label: string) => screen.getByText(label).nextElementSibling?.textContent?.replace(/\s+/g, ' ').trim();

describe('dictation comparison wording', () => {
  it('names the original word as the one to type, for a session graded the current way', () => {
    render(<DictationDiff grade={lexical} />);
    expect(row('Câu gốc')).toBe('the(đúng phải là) cat(thiếu) runs');
    expect(row('Bạn đã gõ')).toBe('the(sai) dog');
  });

  it('says the same for a session graded the old way', () => {
    render(<DictationDiff grade={old} reference="the cat runs" />);
    expect(row('Câu gốc')).toBe('the cat runs');
    expect(row('Đối chiếu')).toBe('the (sai) dog (đúng phải là) cat (thiếu) runs');
  });

  it.each([['current', allRight.lexical], ['old', allRight.old]])('adds no label to a word typed right (%s grading)', (_name, grade) => {
    const { container } = render(<DictationDiff grade={grade} reference="the" />);
    expect(container.textContent).not.toContain('(');
  });

  it.each([['current', lexical], ['old', old]])('explains the box as the replacement for a wrong word (%s grading)', (_name, grade) => {
    const { container } = render(<DiffLegend grades={[grade]} />);
    expect(container.textContent).toBe('Chữ gạch ngang là từ bạn gõ sai hoặc thừa. Khung liền là từ đúng thay cho từ sai. '
      + 'Khung đứt là từ bạn bỏ sót. Dấu câu và từ ngập ngừng in nhạt, không tính điểm.');
  });
});
