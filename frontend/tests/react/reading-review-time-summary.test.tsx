import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';

let authState: { status: 'signed-in' | 'signed-out'; user: { id: string } | null } = {
  status: 'signed-in',
  user: { id: 'learner-1' },
};

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => authState,
}));

let getWith: ReturnType<typeof vi.fn>;
let post: ReturnType<typeof vi.fn>;

function reviewFixture(overrides: Record<string, unknown> = {}) {
  return {
    attempt_id: 'attempt-time-1',
    status: 'submitted',
    test_id: 'RD-TIME-1',
    title: 'Reading Time Review Fixture',
    score: 27,
    max_score: 40,
    band_estimate: 6.5,
    time_spent_seconds: 3120,
    time_limit_minutes: 60,
    skill_breakdown: { inference: { correct: 2, total: 5 } },
    by_part: {
      p1: { correct: 11, total: 13 },
      p2: { correct: 9, total: 13 },
      p3: { correct: 7, total: 14 },
    },
    passages: [
      { passage_order: 1, title: 'Passage 1', body_markdown: 'Body 1' },
      { passage_order: 2, title: 'Passage 2', body_markdown: 'Body 2' },
      { passage_order: 3, title: 'Passage 3', body_markdown: 'Body 3' },
    ],
    review: [
      {
        q_num: 1,
        passage_order: 1,
        question_type: 'mcq_single',
        skill_tag: 'inference',
        correct: false,
        user_answer: 'A',
        expected: 'B',
        prompt: 'Sample question?',
      },
    ],
    ...overrides,
  };
}

function mockReviewPayload(payload: Record<string, unknown>) {
  getWith.mockImplementation((endpoint: string) => {
    if (endpoint === '/api/reading/diagnostic') {
      return Promise.resolve({ selected_attempt_id: 'attempt-time-1', attempts_considered: 1, skills: [] });
    }
    return Promise.resolve(payload);
  });
}

beforeEach(() => {
  authState = { status: 'signed-in', user: { id: 'learner-1' } };
  window.history.replaceState(null, '', '/reading/review?attempt_id=attempt-time-1&from=full');
  getWith = vi.fn();
  post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (value: string) => value });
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

describe('ReadingReviewWorkspace duration & weakest-passage hint (RD-REVIEW-TIME-1)', () => {
  it('shows wall-clock duration and lowest-accuracy passage suggestion for a standard full test', async () => {
    mockReviewPayload(reviewFixture());
    render(<ReadingReviewWorkspace />);

    const summary = await screen.findByTestId('rr-time-summary');
    expect(summary.textContent).toContain('Từ lúc bắt đầu đến lúc nộp: 52 / 60 phút');
    expect(summary.textContent).toContain('Passage 3');
    expect(summary.textContent).toContain('7/14');
  });

  it('writes a whole band with its decimal, and a dash when there is none', async () => {
    mockReviewPayload(reviewFixture({ band_estimate: 6 }));
    const { container } = render(<ReadingReviewWorkspace />);
    await screen.findByTestId('rr-time-summary');
    expect(container.querySelector('.rr-topbar-summary__band')?.textContent).toBe('Ước tínhBand 6.0');
    cleanup();

    mockReviewPayload(reviewFixture({ band_estimate: null }));
    const none = render(<ReadingReviewWorkspace />);
    await screen.findByTestId('rr-time-summary');
    expect(none.container.querySelector('.rr-topbar-summary__band')?.textContent).toBe('Ước tínhBand —');
  });

  it('uses the mini test own time_limit_minutes', async () => {
    mockReviewPayload(reviewFixture({
      test_type: 'mini',
      time_spent_seconds: 900,
      time_limit_minutes: 20,
      by_part: {
        p1: { correct: 8, total: 10 },
        p2: { correct: 5, total: 10 },
      },
    }));
    render(<ReadingReviewWorkspace />);

    const summary = await screen.findByTestId('rr-time-summary');
    expect(summary.textContent).toContain('Từ lúc bắt đầu đến lúc nộp: 15 / 20 phút');
    expect(summary.textContent).toContain('Passage 2');
  });

  it('hides duration and suggestion on mock attempts (sitting_id)', async () => {
    mockReviewPayload(reviewFixture({ sitting_id: 'sit-123' }));
    render(<ReadingReviewWorkspace />);

    await screen.findByText('BÀN CHỮA BÀI');
    expect(screen.queryByTestId('rr-time-summary')).toBeNull();
    expect(screen.queryByText(/Từ lúc bắt đầu đến lúc nộp/)).toBeNull();
  });

  it('hides duration and suggestion when time values are 0 or null', async () => {
    mockReviewPayload(reviewFixture({ time_spent_seconds: 0, time_limit_minutes: 60 }));
    render(<ReadingReviewWorkspace />);
    await screen.findByText('BÀN CHỮA BÀI');
    expect(screen.queryByTestId('rr-time-summary')).toBeNull();

    cleanup();
    mockReviewPayload(reviewFixture({ time_spent_seconds: 1200, time_limit_minutes: null }));
    render(<ReadingReviewWorkspace />);
    await screen.findByText('BÀN CHỮA BÀI');
    expect(screen.queryByTestId('rr-time-summary')).toBeNull();
  });

  it('hides duration and suggestion on historical attempts missing time_spent_seconds', async () => {
    const legacy = reviewFixture();
    delete (legacy as Record<string, unknown>).time_spent_seconds;
    mockReviewPayload(legacy);
    render(<ReadingReviewWorkspace />);

    await screen.findByText('BÀN CHỮA BÀI');
    expect(screen.queryByTestId('rr-time-summary')).toBeNull();
  });

  it('renders "≥ N phút" without leaking elapsed minutes when rounded minutes exceed time_limit_minutes', async () => {
    mockReviewPayload(reviewFixture({ time_spent_seconds: 3780, time_limit_minutes: 60 }));
    render(<ReadingReviewWorkspace />);

    const summary = await screen.findByTestId('rr-time-summary');
    expect(summary.textContent).toContain('Từ lúc bắt đầu đến lúc nộp: ≥ 60 phút');
    expect(summary.textContent).not.toContain('63');
  });

  it('selects the earlier passage when two passages tie for the lowest accuracy', async () => {
    mockReviewPayload(reviewFixture({
      by_part: {
        p3: { correct: 8, total: 10 },
        p2: { correct: 6, total: 10 },
        p1: { correct: 6, total: 10 },
      },
    }));
    render(<ReadingReviewWorkspace />);

    const summary = await screen.findByTestId('rr-time-summary');
    expect(summary.textContent).toContain('Passage 1');
    expect(summary.textContent).not.toContain('Passage 2');
  });

  it('hides duration and suggestion explicitly on admin preview', async () => {
    window.history.replaceState(null, '', '/reading/review?admin_test_id=RD-TIME-1');
    mockReviewPayload(reviewFixture({
      preview: true,
      attempt_id: null,
      score: null,
      band_estimate: null,
      time_spent_seconds: 600,
      time_limit_minutes: 60,
    }));
    render(<ReadingReviewWorkspace />);

    await screen.findByText(/XEM TRƯỚC/);
    expect(screen.queryByTestId('rr-time-summary')).toBeNull();
  });
});
