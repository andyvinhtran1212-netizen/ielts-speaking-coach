// Mục 793 · D-994 (Commit 2: SELFCHECK-ALT-GLUED-1):
// Join self-check alternatives with spaced "hoặc", hide when main expected answer
// is not actually shown, skip exact duplicates, and leave machine-graded items untouched.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'review-owner' } }),
}));

let getWith: ReturnType<typeof vi.fn>;

function payload(review: unknown[]) {
  return {
    attempt_id: 'sc-alts-attempt',
    test_id: 'ILR-LIS-SC-TEST',
    title: 'Listening self-check alternatives',
    status: 'submitted',
    preview: false,
    score: null,
    max_score: 0,
    score_mode: 'self_check_only',
    band_estimate: null,
    audio_url: '',
    audio_duration: 0,
    sections: [{ section_num: 1, transcript: '', title: 'Part 1' }],
    review,
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/listening/review?attempt_id=sc-alts-attempt');
  getWith = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
  Object.defineProperty(window, 'AverFeedback', {
    configurable: true,
    value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

describe('SELFCHECK-ALT-GLUED-1 (Mục 793 · D-994)', () => {
  it('joins one or two alternatives with spaced "hoặc" and skips exact duplicates', async () => {
    getWith.mockResolvedValue(payload([
      {
        q_num: 1, self_check: true, correct: null, user_answer: '', expected: 'Westfield ZX4 9QP',
        alternatives: ['9QP'], section: '1', solution: {},
      },
      {
        q_num: 2, self_check: true, correct: null, user_answer: '', expected: 'Westfield ZX4 9QP',
        alternatives: ['9QP', 'Westfield ZX4 9QP', 'ZX4 9QP', '9QP'], section: '1', solution: {},
      },
      {
        q_num: 3, self_check: true, correct: null, user_answer: '', expected: 'Library',
        alternatives: ['Library'], section: '1', solution: {},
      },
    ]));

    const { container } = render(<ListeningReviewWorkspace />);
    await screen.findByRole('button', { name: 'Câu 1 — Tự đối chiếu' });

    const ansText = (q: number) =>
      container.querySelector(`#listening-review-q-${q} .lr-card__ans:not(.is-user)`)?.textContent;

    expect(ansText(1)).toBe('Đáp án tham khảo: Westfield ZX4 9QP hoặc 9QP');
    expect(ansText(2)).toBe('Đáp án tham khảo: Westfield ZX4 9QP hoặc 9QP hoặc ZX4 9QP');
    expect(ansText(3)).toBe('Đáp án tham khảo: Library');
  });

  it('hides alternatives when web explanation, unordered group, or empty expected is shown', async () => {
    getWith.mockResolvedValue(payload([
      {
        q_num: 4, self_check: false, correct: true, user_answer: 'A', expected: 'A',
        alternatives: ['ALT'], section: '1',
        web_explanation_object: { explanation: { why_correct: 'Web object.' } }, solution: {},
      },
      {
        q_num: 5, self_check: true, correct: null, user_answer: '', expected: 'A',
        alternatives: ['ALT'], unordered_answer_group: { question_numbers: [5, 6], accepted_answers: ['A', 'B'] },
        section: '1', solution: {},
      },
      {
        q_num: 6, self_check: true, correct: null, user_answer: '', expected: '',
        alternatives: ['9QP'], section: '1', solution: {},
      },
    ]));

    const { container } = render(<ListeningReviewWorkspace />);
    await screen.findByRole('button', { name: 'Câu 4 — đúng' });

    const ansText = (q: number) =>
      container.querySelector(`#listening-review-q-${q} .lr-card__ans:not(.is-user)`)?.textContent;

    expect(ansText(4)).toBe('Đáp án: Mở theo các bước sửa bài bên dưới');
    expect(ansText(5)).toBe('Đáp án tham khảo: {A, B}');
    expect(ansText(6)).toBe('Đáp án tham khảo: —');
  });

  it('leaves machine-graded answers unchanged without alternatives', async () => {
    getWith.mockResolvedValue({
      ...payload([
        {
          q_num: 7, self_check: false, correct: true, user_answer: 'B', expected: 'B',
          alternatives: ['BEE'], section: '1', solution: {},
        },
      ]),
      score: 1,
      max_score: 1,
      score_mode: 'scored',
    });

    const { container } = render(<ListeningReviewWorkspace />);
    await screen.findByRole('button', { name: 'Câu 7 — đúng' });
    expect(container.querySelector('#listening-review-q-7 .lr-card__ans.is-correct')?.textContent).toBe('Đáp án: B');
  });
});
