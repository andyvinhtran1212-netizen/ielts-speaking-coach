import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMocks = vi.hoisted(() => ({
  getLearnerAttempts: vi.fn(),
  getLearnerSpeakingProgress4w: vi.fn(),
}));

vi.mock('@/lib/admin-learners-api', () => apiMocks);
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-1' } }),
}));

import {
  SpeakingProgress4wView,
  type Progress4wPayload,
} from '@/components/learner/speaking-progress-4w-card';
import { LearnerAttemptsTab } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/learner-attempts-tab';

const TREND_PAYLOAD: Progress4wPayload = {
  min_sessions: 2,
  min_answers: 5,
  no_account: false,
  weeks: [
    { label: '3 tuần trước', start: '2026-04-06', end: '2026-04-12', band_p: 6.0, band_fc: 5.5, wpm: 118, n_sessions: 2, n_answers: 5 },
    { label: '2 tuần trước', start: '2026-04-13', end: '2026-04-19', band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0 },
    { label: 'Tuần trước', start: '2026-04-20', end: '2026-04-26', band_p: 6.5, band_fc: 6.0, wpm: 126, n_sessions: 2, n_answers: 5 },
    { label: '7 ngày qua', start: '2026-04-27', end: '2026-05-03', band_p: 7.0, band_fc: 6.5, wpm: 132, n_sessions: 2, n_answers: 6 },
  ],
  summary: {
    band_p: { first_week: 0, last_week: 3, first: 6.0, last: 7.0, delta: 1.0 },
    band_fc: { first_week: 0, last_week: 3, first: 5.5, last: 6.5, delta: 1.0 },
    wpm: { first_week: 0, last_week: 3, first: 118, last: 132, delta: 14 },
  },
};

const EMPTY_PAYLOAD: Progress4wPayload = {
  min_sessions: 2,
  min_answers: 5,
  no_account: false,
  weeks: [
    { label: '3 tuần trước', start: '2026-04-06', end: '2026-04-12', band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0 },
    { label: '2 tuần trước', start: '2026-04-13', end: '2026-04-19', band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0 },
    { label: 'Tuần trước', start: '2026-04-20', end: '2026-04-26', band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0 },
    { label: '7 ngày qua', start: '2026-04-27', end: '2026-05-03', band_p: null, band_fc: null, wpm: null, n_sessions: 0, n_answers: 0 },
  ],
  summary: { band_p: null, band_fc: null, wpm: null },
};

const ATTEMPTS_OK = {
  items: [
    {
      source: 'speaking',
      id: 'sess-1',
      skill: 'speaking',
      title: 'Speaking Part 2',
      state: 'graded',
      result_text: '6.5',
      submitted_at: '2026-04-28T03:00:00Z',
      open_href: '/admin/speaking/sessions/sess-1',
    },
  ],
  next_cursor: null,
  writing_repeated_errors: null,
  weak_grammar_groups: null,
  sources_failed: [],
};

afterEach(() => {
  cleanup();
  apiMocks.getLearnerAttempts.mockReset();
  apiMocks.getLearnerSpeakingProgress4w.mockReset();
});

describe('SpeakingProgress4wView staff audience (#437, D-491)', () => {
  it('renders staff copy without "bạn" or #catalog link for both trend and empty states', () => {
    const { container, rerender } = render(
      <SpeakingProgress4wView payload={TREND_PAYLOAD} audience="staff" />,
    );
    expect(screen.getByRole('heading', { name: 'Speaking 4 tuần qua' })).toBeTruthy();
    expect(container.textContent?.toLowerCase()).not.toContain('bạn');
    expect(container.querySelector('a[href="#catalog"]')).toBeNull();

    rerender(<SpeakingProgress4wView payload={EMPTY_PAYLOAD} audience="staff" />);
    expect(screen.getByRole('heading', { name: 'Speaking 4 tuần qua' })).toBeTruthy();
    expect(container.textContent?.toLowerCase()).not.toContain('bạn');
    expect(container.querySelector('a[href="#catalog"]')).toBeNull();
  });

  it('shows unactivated notice when no_account is true', () => {
    render(
      <SpeakingProgress4wView
        payload={{ ...EMPTY_PAYLOAD, no_account: true }}
        audience="staff"
      />,
    );
    expect(screen.getByTestId('speaking-progress-4w-no-account')).toBeTruthy();
    expect(screen.getByText('Học viên chưa kích hoạt tài khoản.')).toBeTruthy();
  });
});

describe('LearnerAttemptsTab Speaking 4w integration (#437, D-491)', () => {
  it('isolates 503 error to the Speaking block while attempts table still renders, and retries', async () => {
    apiMocks.getLearnerAttempts.mockResolvedValue(ATTEMPTS_OK);
    apiMocks.getLearnerSpeakingProgress4w
      .mockRejectedValueOnce(Object.assign(new Error('Không tải được tiến bộ Speaking.'), { status: 503 }))
      .mockResolvedValueOnce(TREND_PAYLOAD);

    render(<LearnerAttemptsTab learnerRef="u-1" />);

    await waitFor(() => {
      expect(screen.getByText(/Chưa tải được tiến bộ Speaking/)).toBeTruthy();
    });
    expect(screen.getByText('Speaking Part 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => {
      expect(screen.getByTestId('speaking-progress-4w-card')).toBeTruthy();
    });
  });

  it('aborts in-flight request when switching learners', async () => {
    const signals: AbortSignal[] = [];
    apiMocks.getLearnerAttempts.mockResolvedValue(ATTEMPTS_OK);
    apiMocks.getLearnerSpeakingProgress4w.mockImplementation((ref: string, signal: AbortSignal) => {
      signals.push(signal);
      if (ref === 'u-1') return new Promise(() => {});
      return Promise.resolve(TREND_PAYLOAD);
    });

    const { rerender } = render(<LearnerAttemptsTab learnerRef="u-1" />);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);

    rerender(<LearnerAttemptsTab learnerRef="u-2" />);
    expect(signals[0].aborted).toBe(true);
    await waitFor(() => {
      expect(screen.getByTestId('speaking-progress-4w-card')).toBeTruthy();
    });
  });

  it('hides the block and makes zero Speaking API calls when showSpeakingProgress4w is false', async () => {
    apiMocks.getLearnerAttempts.mockResolvedValue(ATTEMPTS_OK);

    render(<LearnerAttemptsTab learnerRef="u-1" showSpeakingProgress4w={false} />);

    await waitFor(() => {
      expect(screen.getByText('Speaking Part 2')).toBeTruthy();
    });
    expect(apiMocks.getLearnerSpeakingProgress4w).not.toHaveBeenCalled();
    expect(screen.queryByRole('heading', { name: 'Speaking 4 tuần qua' })).toBeNull();
  });
});
