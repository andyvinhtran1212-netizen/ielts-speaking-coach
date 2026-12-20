import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as const,
  user: { id: 'review-owner' },
}));
const liveHrefMock = vi.hoisted(() => vi.fn(({ href }: { href: string }) => href));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

vi.mock('@/components/ui/shell/learner-sections', () => ({
  liveHref: (args: { href: string; today: string | null }) => liveHrefMock(args),
}));

import { ListeningReviewWorkspace } from '@/app/(authed-listening-review)/listening/review/listening-review-workspace';

function buildPayload(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'attempt-near-miss',
    test_id: 'ILR-LIS-NM01',
    title: 'Listening Near-Miss Review',
    status: 'submitted',
    preview: false,
    score: 0,
    max_score: 7,
    band_estimate: null,
    audio_url: '',
    audio_duration: 0,
    sections: [{ section_num: 1, title: 'Part 1', transcript: 'Speaker: sample.' }],
    review: [
      { q_num: 1, correct: false, user_answer: 'apple', expected: 'apples', question_type: 'dictation_gap_fill', section: '1' },
      { q_num: 2, correct: false, user_answer: 'form', expected: 'from', question_type: 'dictation_short_answer', section: '1' },
      { q_num: 3, correct: false, user_answer: 'ship', expected: 'shop', question_type: 'dictation_gap_fill', section: '1' },
      { q_num: 4, correct: false, user_answer: 'londons', expected: 'London', question_type: 'dictation_gap_fill', section: '1' },
      {
        q_num: 5,
        correct: false,
        user_answer: 'ocurred',
        expected: 'occurred',
        question_type: 'dictation_gap_fill',
        section: '1',
        web_explanation_object: { remediation: { candidate_error_subtypes: ['L12-NAME_SPELLING'] } },
      },
      { q_num: 6, correct: false, user_answer: 'option', expected: 'options', question_type: 'mcq_3option', section: '1' },
      { q_num: 7, correct: false, user_answer: '24/05', expected: '24/04', question_type: 'dictation_gap_fill', section: '1' },
    ],
    ...overrides,
  };
}

let getWith: ReturnType<typeof vi.fn>;

describe('ListeningReviewWorkspace near-miss spelling UI (D-105)', () => {
  beforeEach(() => {
    liveHrefMock.mockImplementation(({ href }: { href: string }) => href);
    window.history.replaceState(null, '', '/listening/review?attempt_id=attempt-near-miss&from=full');
    getWith = vi.fn(async (path: string) => {
      if (path.includes('/review')) return buildPayload();
      return { items: [] };
    });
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

  it('labels only eligible fill-in near-miss cards, preserves scores, and shows live dictation link', async () => {
    const view = render(<ListeningReviewWorkspace />);
    const summary = await screen.findByText(/2 câu viết gần giống đáp án — kiểm lại chính tả và nghe lại/);
    const summaryContainer = summary.closest('.lr-near-miss-summary') as HTMLElement;
    expect(summaryContainer).toBeTruthy();

    const dictationLink = within(summaryContainer).getByRole('link', { name: /Luyện chép chính tả/ });
    expect(dictationLink.getAttribute('href')).toBe('/listening/dictation');
    expect(liveHrefMock).toHaveBeenCalledWith({ href: '/listening/dictation', today: null });

    for (const qNum of [1, 2]) {
      const card = view.container.querySelector(`#listening-review-q-${qNum}`) as HTMLElement;
      expect(card.dataset.correct).toBe('false');
      expect(within(card).getByText('✗ Sai')).toBeTruthy();
      expect(within(card).getByText('Viết gần giống đáp án (lệch 1 chữ cái)')).toBeTruthy();
      expect(within(card).getByText(/IELTS vẫn tính sai\./)).toBeTruthy();
    }

    for (const qNum of [3, 4, 5, 6, 7]) {
      const card = view.container.querySelector(`#listening-review-q-${qNum}`) as HTMLElement;
      expect(within(card).queryByText(/Viết gần giống đáp án/)).toBeNull();
    }

    expect(view.container.textContent).not.toContain('chỉ sai chính tả');
    expect(view.container.querySelector('.lr-summary')?.textContent).toContain('0/7 câu');
  });

  it('hides the dictation link when liveHref returns null while keeping the near-miss summary', async () => {
    liveHrefMock.mockReturnValue(null);
    const view = render(<ListeningReviewWorkspace />);
    const summary = await screen.findByText(/2 câu viết gần giống đáp án — kiểm lại chính tả và nghe lại/);
    const summaryContainer = summary.closest('.lr-near-miss-summary') as HTMLElement;
    expect(within(summaryContainer).queryByRole('link')).toBeNull();
    expect(view.container.querySelectorAll('.lr-card__near-miss')).toHaveLength(2);
  });

  it('shows web-only near-miss notice without claiming IELTS rules for one_letter yogurt/yoghurt (D-228)', async () => {
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/review')) {
        return buildPayload({
          score: 0,
          max_score: 1,
          review: [
            {
              q_num: 1,
              correct: false,
              user_answer: 'yogurt',
              expected: 'yoghurt',
              alternatives: [],
              question_type: 'dictation_gap_fill',
              section: '1',
            },
          ],
        });
      }
      return { items: [] };
    });

    const view = render(<ListeningReviewWorkspace />);
    const summary = await screen.findByText(/1 câu viết gần giống đáp án — kiểm lại chính tả và nghe lại/);
    expect(summary).toBeTruthy();

    const card = view.container.querySelector('#listening-review-q-1') as HTMLElement;
    expect(card.dataset.correct).toBe('false');
    expect(within(card).getByText('✗ Sai')).toBeTruthy();

    const note = within(card).getByRole('note');
    expect(note.textContent).toBe('Gần giống đáp án. Câu này chưa khớp đáp án của bài trên web.');
    expect(note.textContent).not.toMatch(/IELTS/i);
    expect(note.textContent).not.toContain('vẫn tính sai');
    expect(view.container.querySelector('.lr-summary')?.textContent).toContain('0/1 câu');
  });

  it('hides near-miss summary and badges in admin preview mode', async () => {
    getWith.mockImplementation(async (path: string) => {
      if (path.includes('/preview')) return buildPayload({ preview: true, attempt_id: null, score: null });
      return { items: [] };
    });
    window.history.replaceState(null, '', '/listening/review?admin_test_id=test-1');
    const view = render(<ListeningReviewWorkspace />);
    await screen.findByText(/XEM TRƯỚC/);
    expect(view.container.querySelector('.lr-near-miss-summary')).toBeNull();
    expect(view.container.querySelector('.lr-card__near-miss')).toBeNull();
  });
});
