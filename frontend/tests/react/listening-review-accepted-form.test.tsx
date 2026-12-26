import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as const,
  user: { id: 'review-owner' },
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

const NOTE = 'Cách viết của bạn khác đáp án mẫu nhưng vẫn được tính đúng.';
const item = (q_num: number, fields: Record<string, unknown>) => ({
  q_num, question_type: 'form_completion', section: '1', ...fields,
});

describe('ListeningReviewWorkspace accepted written form (LIS-REVIEW-ACCEPTED-FORM-1)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/listening/review?attempt_id=attempt-forms&from=full');
    const getWith = vi.fn(async (path: string) => (path.includes('/review') ? {
      attempt_id: 'attempt-forms', test_id: 'ILR-LIS-AF01', title: 'Accepted form', status: 'submitted',
      preview: false, score: 2, max_score: 4, band_estimate: null, audio_url: '', audio_duration: 0,
      sections: [{ section_num: 1, title: 'Part 1', transcript: 'Speaker: sample.' }],
      review: [
        item(1, { correct: true, user_answer: 'fifteen', expected: '15', accepted_form: true }),
        item(2, { correct: true, user_answer: '15', expected: '15', accepted_form: false }),
        // The note never appears on a card that did not count.
        item(3, { correct: false, user_answer: '50', expected: '15', accepted_form: true }),
        item(4, { correct: false, user_answer: '', expected: '15' }),
      ],
    } : { items: [] }));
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
    delete (window as any).api;
    delete (window as any).AverFeedback;
  });

  it('explains only the correct answer that was written differently from the key', async () => {
    const view = render(<ListeningReviewWorkspace />);
    // The page opens on the answers to look at again; the note is on a correct card.
    fireEvent.click(await screen.findByRole('button', { name: /^Tất cả/ }));
    expect(await screen.findAllByText(NOTE)).toHaveLength(1);
    const card = view.container.querySelector('#listening-review-q-1') as HTMLElement;
    expect(within(card).getByText(NOTE)).toBeTruthy();
    expect(within(card).getByText('✓ Đúng')).toBeTruthy();
    expect(within(card).getByText('fifteen')).toBeTruthy();
  });
});
