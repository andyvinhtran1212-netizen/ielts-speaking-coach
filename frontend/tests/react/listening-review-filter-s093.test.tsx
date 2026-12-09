import { type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';
import { REVIEW_V2_ON, ReviewV2Context } from '@/components/review-v2/review-v2-context';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'review-owner', email: 'hv@example.test' } }),
}));

const V2 = ({ children }: { children: ReactNode }) => (
  <ReviewV2Context.Provider value={REVIEW_V2_ON}>{children}</ReviewV2Context.Provider>
);

function rawReview() {
  return {
    attempt_id: 'att-s093',
    test_id: 'ILR-LIS-S093',
    title: 'Listening S093',
    status: 'submitted',
    preview: false,
    score: 1,
    max_score: 3,
    band_estimate: null,
    audio_url: '',
    audio_duration: 0,
    sections: [{ section_num: 3, transcript: 'Transcript', title: 'Part 3' }],
    review: [
      { q_num: 27, correct: false, user_answer: '', expected: 'B', section: '3' },
      { q_num: 28, correct: false, user_answer: 'A', expected: 'B', section: '3' },
      { q_num: 29, correct: true, user_answer: 'C', expected: 'C', section: '3' },
    ],
    my_flagged_q_nums: [],
  };
}

let getWith: ReturnType<typeof vi.fn>;
const originalScrollIntoView = Element.prototype.scrollIntoView;

describe('ListeningReviewWorkspace filter toggle dedup (K-D52-S093)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/listening/review?attempt_id=att-s093');
    getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/api/review-notes')) return { notes: [] };
      if (path.startsWith('/auth/me')) return null;
      return rawReview();
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { getWith, patchWith: vi.fn(), post: vi.fn() },
    });
    Object.defineProperty(window, 'AverFeedback', {
      configurable: true,
      value: { attachCardFlag: vi.fn(), mountSurvey: vi.fn() },
    });
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/');
    delete (window as any).api;
    delete (window as any).AverFeedback;
    Element.prototype.scrollIntoView = originalScrollIntoView;
  });

  it('when v2 is on, merges wrong filter into 4 buttons without duplicate Cần xem lại and toggles all/wrong', async () => {
    const view = render(<V2><ListeningReviewWorkspace /></V2>);
    await screen.findByText('Listening S093');

    const group = within(screen.getByRole('group', { name: 'Lọc kết quả câu hỏi' }));
    expect(group.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Chỉ câu sai',
      'Bỏ trống',
      'Tất cả',
      'Đúng',
    ]);
    expect(screen.queryByRole('button', { name: 'Cần xem lại' })).toBeNull();
    expect(view.container.querySelector('#listening-review-q-29')).not.toBeNull();

    const wrongBtn = group.getByRole('button', { name: 'Chỉ câu sai' });
    expect(wrongBtn.className).toContain('lr-filter__only-wrong');
    expect(wrongBtn.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(wrongBtn);
    expect(wrongBtn.getAttribute('aria-pressed')).toBe('true');
    expect(
      group.getAllByRole('button').filter((button) => button.getAttribute('aria-pressed') === 'true'),
    ).toHaveLength(1);
    expect(view.container.querySelector('#listening-review-q-27')).not.toBeNull();
    expect(view.container.querySelector('#listening-review-q-28')).not.toBeNull();
    expect(view.container.querySelector('#listening-review-q-29')).toBeNull();
    expect(window.location.search).toBe('?attempt_id=att-s093&only=wrong');

    fireEvent.click(wrongBtn);
    expect(wrongBtn.getAttribute('aria-pressed')).toBe('false');
    expect(view.container.querySelector('#listening-review-q-29')).not.toBeNull();
    expect(window.location.search).toBe('?attempt_id=att-s093');
  });

  it('when v2 is off, keeps Cần xem lại label and omits Chỉ câu sai', async () => {
    render(<ListeningReviewWorkspace />);
    await screen.findByText('Listening S093');

    const group = within(screen.getByRole('group', { name: 'Lọc kết quả câu hỏi' }));
    expect(group.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Cần xem lại',
      'Bỏ trống',
      'Tất cả',
      'Đúng',
    ]);
    expect(screen.queryByRole('button', { name: 'Chỉ câu sai' })).toBeNull();
  });
});
