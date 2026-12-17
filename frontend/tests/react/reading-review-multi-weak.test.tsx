import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingReviewWorkspace } from '@/app/(reading-review)/reading/review/reading-review-workspace';
import { READING_MULTI_WEAK_TIMEOUT_MS } from '@/lib/reading-review-multi-weak.mjs';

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
    attempt_id: 'attempt-current',
    status: 'submitted',
    test_id: 'RD-MW-1',
    title: 'Reading Multi-Weak Fixture',
    score: 4,
    max_score: 10,
    band_estimate: 5.5,
    skill_breakdown: {
      inference: { correct: 1, total: 5 },
      scanning: { correct: 2, total: 4 },
    },
    passages: [
      { passage_order: 1, title: 'Passage 1', body_markdown: 'Sample reading passage body.' },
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
        prompt: 'What does the author imply?',
      },
    ],
    ...overrides,
  };
}

function diagnosticSkill(
  skillTag: string,
  {
    level = 'weak',
    current = [1, 4],
    aggregate = [4, 12, 33],
    direction = 'declining',
    deltaPct = -12,
  }: {
    level?: 'weak' | 'watch' | 'strong';
    current?: [number, number];
    aggregate?: [number, number, number];
    direction?: 'improving' | 'declining' | 'stable' | 'first_attempt';
    deltaPct?: number | null;
  } = {},
) {
  return {
    skill_tag: skillTag,
    label: skillTag,
    diagnostic_level: level,
    current: {
      correct: current[0],
      total: current[1],
      accuracy_pct: Math.round((current[0] / current[1]) * 100),
    },
    aggregate: {
      correct: aggregate[0],
      total: aggregate[1],
      accuracy_pct: aggregate[2],
    },
    trend: {
      direction,
      delta_pct: deltaPct,
      previous_accuracy_pct: deltaPct === null ? null : aggregate[2] - deltaPct,
      attempts_seen: 3,
    },
  };
}

beforeEach(() => {
  authState = { status: 'signed-in', user: { id: 'learner-1' } };
  window.history.replaceState(null, '', '/reading/review?attempt_id=attempt-current&from=full');
  getWith = vi.fn();
  post = vi.fn();
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith, post } });
  Object.defineProperty(window, 'renderMarkdown', { configurable: true, value: (text: string) => text });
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

describe('ReadingReviewWorkspace multi-attempt weakness block (RD-REVIEW-MULTI-WEAK-1)', () => {
  it('renders up to 3 filtered skills from skills (bypassing truncated focus_skills) with Lượt này, Gộp, trend, and practice links', async () => {
    getWith.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/reading/diagnostic') {
        return Promise.resolve({
          selected_attempt_id: 'attempt-current',
          attempts_considered: 3,
          focus_skills: [
            diagnosticSkill('detail', { current: [0, 2] }),
            diagnosticSkill('inference', { current: [1, 5] }),
            diagnosticSkill('scanning', { level: 'watch', current: [2, 3] }),
          ],
          skills: [
            diagnosticSkill('detail', { current: [0, 2], aggregate: [1, 4, 25] }), // aggregate.total < 5 -> skipped
            diagnosticSkill('scanning', {
              level: 'watch',
              current: [2, 3],
              aggregate: [7, 10, 70],
              direction: 'stable',
              deltaPct: 0,
            }),
            diagnosticSkill('inference', {
              level: 'weak',
              current: [1, 5],
              aggregate: [4, 15, 27],
              direction: 'improving',
              deltaPct: 12,
            }),
            diagnosticSkill('main_idea', { level: 'strong', current: [4, 4], aggregate: [9, 10, 90] }), // >= 75% -> skipped
            diagnosticSkill('writer_view_YNNG', {
              level: 'weak',
              current: [1, 4],
              aggregate: [3, 9, 33],
              direction: 'declining',
              deltaPct: -15,
            }),
            diagnosticSkill('skimming', { level: 'watch', current: [3, 4], aggregate: [18, 25, 72] }), // 4th valid (72%), excluded after sort
          ],
        });
      }
      return Promise.resolve(reviewFixture());
    });

    const view = render(<ReadingReviewWorkspace />);
    const toggle = await screen.findByRole('button', { name: /Điểm yếu qua nhiều lượt/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const panelEl = document.getElementById('rr-multi-weak-panel') as HTMLElement;
    expect(panelEl).toBeTruthy();
    expect(panelEl.hidden).toBe(true);

    const topbarRight = view.container.querySelector('.rr-topbar__right') as HTMLElement;
    const skillsStrip = topbarRight.querySelector('.rr-skills') as HTMLElement;
    const multiWeakSection = topbarRight.querySelector('.rr-multi-weak') as HTMLElement;
    expect(skillsStrip.compareDocumentPosition(multiWeakSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    const panel = within(multiWeakSection);
    expect(panel.getByText('Suy luận')).toBeTruthy();
    expect(panel.getByText('Lượt này 1/5')).toBeTruthy();
    expect(panel.getByText('Gộp 3 lượt gần nhất 4/15 · 27%')).toBeTruthy();
    expect(panel.getByText('Xu hướng: Cải thiện (+12% so với lượt trước)')).toBeTruthy();
    expect(panel.getByText('Xu hướng: Ổn định so với lượt trước')).toBeTruthy();
    expect(panel.getByText('Xu hướng: Giảm (-15% so với lượt trước)')).toBeTruthy();

    expect(panel.getByText('Định vị thông tin')).toBeTruthy();
    expect(panel.getByText('Quan điểm tác giả (Yes / No / Not Given)')).toBeTruthy();
    expect(panel.queryByText('Chi tiết / số liệu')).toBeNull();
    expect(panel.queryByText('Ý chính')).toBeNull();
    expect(panel.queryByText('Đọc lướt ý chính')).toBeNull();

    const practiceLinks = panel.getAllByRole('link', { name: 'Luyện kỹ năng' });
    expect(practiceLinks.map((link) => link.getAttribute('href'))).toEqual([
      '/reading/skill?skill=inference',
      '/reading/skill?skill=writer_view_TFNG',
      '/reading/skill?skill=scanning',
    ]);
    const DE_WORD_RE = /(^|[^\p{L}])đề(?=[^\p{L}]|$)/iu;
    expect(multiWeakSection.textContent || '').not.toMatch(DE_WORD_RE);

    const diagnosticCalls = getWith.mock.calls.filter(([url]) => String(url).startsWith('/api/reading/diagnostic'));
    expect(diagnosticCalls).toHaveLength(1);
    expect(diagnosticCalls[0][0]).toBe('/api/reading/diagnostic');
    expect(diagnosticCalls[0][2]).toEqual({
      noRedirect: true,
      signal: expect.any(AbortSignal),
    });
  });

  it('hides the block completely when attempts_considered is 1', async () => {
    getWith.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/reading/diagnostic') {
        return Promise.resolve({
          selected_attempt_id: 'attempt-current',
          attempts_considered: 1,
          skills: [diagnosticSkill('inference')],
        });
      }
      return Promise.resolve(reviewFixture());
    });

    render(<ReadingReviewWorkspace />);
    await screen.findByText('Reading Multi-Weak Fixture');
    await waitFor(() => {
      expect(getWith.mock.calls.some(([url]) => url === '/api/reading/diagnostic')).toBe(true);
    });
    expect(screen.queryByRole('button', { name: /Điểm yếu qua nhiều lượt/ })).toBeNull();
  });

  it('never calls /api/reading/diagnostic on anonymous links (even while signed in) or admin previews (even with attempt_id)', async () => {
    window.history.replaceState(null, '', '/reading/review?attempt_id=attempt-current&anon=anon-cap-1');
    authState = { status: 'signed-in', user: { id: 'learner-1' } };
    getWith.mockResolvedValue(reviewFixture());

    render(<ReadingReviewWorkspace />);
    await screen.findByText('Reading Multi-Weak Fixture');
    expect(getWith.mock.calls.some(([url]) => String(url).includes('/diagnostic'))).toBe(false);
    expect(screen.queryByRole('button', { name: /Điểm yếu qua nhiều lượt/ })).toBeNull();

    cleanup();
    getWith.mockClear();
    authState = { status: 'signed-in', user: { id: 'admin-1' } };
    window.history.replaceState(null, '', '/reading/review?admin_test_id=RD-MW-1');
    getWith.mockResolvedValue(reviewFixture({ preview: true, attempt_id: 'attempt-preview' }));

    render(<ReadingReviewWorkspace />);
    await screen.findByText('Reading Multi-Weak Fixture');
    expect(getWith.mock.calls.some(([url]) => String(url).includes('/diagnostic'))).toBe(false);
    expect(screen.queryByRole('button', { name: /Điểm yếu qua nhiều lượt/ })).toBeNull();
  });

  it('resets and guards against late first-account diagnostic resolution when auth.user.id switches accounts', async () => {
    let resolveLearner1!: (value: unknown) => void;
    let learner1Signal: AbortSignal | undefined;
    getWith.mockImplementation((endpoint: string, _headers?: unknown, opts?: { signal?: AbortSignal }) => {
      if (endpoint === '/api/reading/diagnostic') {
        if (authState.user?.id === 'learner-1') {
          learner1Signal = opts?.signal;
          return new Promise((resolve) => { resolveLearner1 = resolve; });
        }
        return Promise.resolve({
          selected_attempt_id: 'attempt-current',
          attempts_considered: 3,
          skills: [diagnosticSkill('scanning', { level: 'weak', current: [1, 4] })],
        });
      }
      return Promise.resolve(reviewFixture());
    });

    const view = render(<ReadingReviewWorkspace />);
    await waitFor(() => { expect(learner1Signal).toBeDefined(); });

    authState = { status: 'signed-in', user: { id: 'learner-2' } };
    view.rerender(<ReadingReviewWorkspace />);
    expect(learner1Signal?.aborted).toBe(true);

    const toggle = await screen.findByRole('button', { name: /Điểm yếu qua nhiều lượt/ });
    fireEvent.click(toggle);
    const panel = document.getElementById('rr-multi-weak-panel') as HTMLElement;
    expect(within(panel).getByText('Định vị thông tin')).toBeTruthy();

    await act(async () => {
      resolveLearner1({
        selected_attempt_id: 'attempt-current',
        attempts_considered: 4,
        skills: [diagnosticSkill('inference', { level: 'weak', current: [0, 5] })],
      });
      await Promise.resolve();
    });

    expect(within(panel).getByText('Định vị thông tin')).toBeTruthy();
    expect(within(panel).queryByText('Suy luận')).toBeNull();
  });

  it('shows the Vietnamese fallback after timeout when diagnostic hangs and cleans up timers on unmount', async () => {
    vi.useFakeTimers();
    try {
      let diagnosticSignal: AbortSignal | undefined;
      getWith.mockImplementation((endpoint: string, _headers?: unknown, opts?: { signal?: AbortSignal }) => {
        if (endpoint === '/api/reading/diagnostic') {
          diagnosticSignal = opts?.signal;
          return new Promise(() => {});
        }
        return Promise.resolve(reviewFixture());
      });

      const view = render(<ReadingReviewWorkspace />);
      for (let i = 0; i < 6; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      expect(screen.getByText('What does the author imply?')).toBeTruthy();
      expect(diagnosticSignal).toBeDefined();

      await act(async () => {
        vi.advanceTimersByTime(READING_MULTI_WEAK_TIMEOUT_MS);
        await Promise.resolve();
      });

      expect(diagnosticSignal?.aborted).toBe(true);
      const toggle = screen.getByRole('button', { name: /Điểm yếu qua nhiều lượt/ });
      fireEvent.click(toggle);
      expect(screen.getByRole('status').textContent).toBe('Chưa tải được phân tích nhiều lượt');

      view.unmount();
      getWith.mockClear();
      let pendingSignal: AbortSignal | undefined;
      getWith.mockImplementation((endpoint: string, _headers?: unknown, opts?: { signal?: AbortSignal }) => {
        if (endpoint === '/api/reading/diagnostic') {
          pendingSignal = opts?.signal;
          return new Promise(() => {});
        }
        return Promise.resolve(reviewFixture());
      });

      const view2 = render(<ReadingReviewWorkspace />);
      for (let i = 0; i < 6; i += 1) {
        await act(async () => { await Promise.resolve(); });
      }
      expect(pendingSignal).toBeDefined();
      view2.unmount();
      expect(pendingSignal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows a Vietnamese fallback without blocking review when diagnostic API fails', async () => {
    getWith.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/reading/diagnostic') {
        return Promise.reject(new Error('500 Server Error'));
      }
      return Promise.resolve(reviewFixture());
    });

    render(<ReadingReviewWorkspace />);
    await screen.findByText('What does the author imply?');
    const toggle = await screen.findByRole('button', { name: /Điểm yếu qua nhiều lượt/ });
    fireEvent.click(toggle);
    expect(screen.getByRole('status').textContent).toBe('Chưa tải được phân tích nhiều lượt');
  });

  it('shows a clear empty message when no skill passes the aggregate threshold after filtering', async () => {
    getWith.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/reading/diagnostic') {
        return Promise.resolve({
          selected_attempt_id: 'attempt-current',
          attempts_considered: 4,
          skills: [
            diagnosticSkill('inference', { level: 'strong', current: [4, 4], aggregate: [18, 24, 75] }),
            diagnosticSkill('detail', { level: 'weak', current: [0, 2], aggregate: [1, 4, 25] }),
          ],
        });
      }
      return Promise.resolve(reviewFixture());
    });

    render(<ReadingReviewWorkspace />);
    const toggle = await screen.findByRole('button', { name: /Điểm yếu qua nhiều lượt/ });
    fireEvent.click(toggle);
    expect(
      screen.getByText(
        'Chưa có kỹ năng nào dưới 75% khi gộp 4 lượt gần nhất, trong các kỹ năng có ở lượt này (tính kỹ năng có từ 5 câu trở lên).',
      ),
    ).toBeTruthy();
  });

  it('explains latest-attempt scope and hides aggregate/trend rows when viewing an older attempt', async () => {
    window.history.replaceState(null, '', '/reading/review?attempt_id=attempt-old&from=mock&sitting=sit-9');
    getWith.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/reading/diagnostic') {
        return Promise.resolve({
          selected_attempt_id: 'attempt-newest',
          attempts_considered: 3,
          skills: [
            diagnosticSkill('inference', {
              level: 'weak',
              current: [1, 5],
              aggregate: [4, 15, 27],
              direction: 'declining',
              deltaPct: -10,
            }),
          ],
        });
      }
      return Promise.resolve(reviewFixture({ attempt_id: 'attempt-old' }));
    });

    render(<ReadingReviewWorkspace />);
    const toggle = await screen.findByRole('button', { name: /Điểm yếu qua nhiều lượt/ });
    fireEvent.click(toggle);

    const section = toggle.closest('.rr-multi-weak') as HTMLElement;
    expect(within(section).getByText('Phân tích nhiều lượt tính theo lượt mới nhất')).toBeTruthy();
    expect(within(section).queryByText(/Gộp/)).toBeNull();
    expect(within(section).queryByText(/Xu hướng/)).toBeNull();
    const latestLink = within(section).getByRole('link', { name: 'Mở lượt mới nhất' });
    expect(latestLink.getAttribute('href')).toBe('/reading/review?attempt_id=attempt-newest');
    expect(section.textContent || '').not.toMatch(/(^|[^\p{L}])đề(?=[^\p{L}]|$)/iu);
  });

  it('keeps review interactive without throwing when diagnostic transport returns undefined', async () => {
    getWith.mockResolvedValueOnce(reviewFixture());

    render(<ReadingReviewWorkspace />);
    expect(await screen.findByText('What does the author imply?')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Điểm yếu qua nhiều lượt/ })).toBeNull();
  });

  it('renders latest-vs-previous stable trend copy without claiming multi-attempt stability for 0%, 100%, 50%, 50%', async () => {
    getWith.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/reading/diagnostic') {
        return Promise.resolve({
          selected_attempt_id: 'attempt-current',
          attempts_considered: 4,
          skills: [
            {
              skill_tag: 'inference',
              label: 'inference',
              diagnostic_level: 'weak',
              current: { correct: 2, total: 4, accuracy_pct: 50 },
              aggregate: { correct: 8, total: 16, accuracy_pct: 50 },
              trend: {
                direction: 'stable',
                delta_pct: 0,
                previous_accuracy_pct: 50,
                attempts_seen: 4,
              },
            },
          ],
        });
      }
      return Promise.resolve(reviewFixture());
    });

    render(<ReadingReviewWorkspace />);
    const toggle = await screen.findByRole('button', { name: /Điểm yếu qua nhiều lượt/ });
    fireEvent.click(toggle);

    const panelEl = document.getElementById('rr-multi-weak-panel') as HTMLElement;
    expect(within(panelEl).getByText('Xu hướng: Ổn định so với lượt trước')).toBeTruthy();
    expect(panelEl.textContent || '').not.toMatch(/Ổn định qua \d+ lượt/);
    expect(panelEl.textContent || '').not.toMatch(/(^|[^\p{L}])đề(?=[^\p{L}]|$)/iu);
  });

  it('keeps a skill with strong current attempt (2/2) when aggregate accuracy is weak (3/12)', async () => {
    getWith.mockImplementation((endpoint: string) => {
      if (endpoint === '/api/reading/diagnostic') {
        return Promise.resolve({
          selected_attempt_id: 'attempt-current',
          attempts_considered: 3,
          skills: [
            diagnosticSkill('inference', {
              level: 'strong',
              current: [2, 2],
              aggregate: [3, 12, 25],
              direction: 'improving',
              deltaPct: 25,
            }),
          ],
        });
      }
      return Promise.resolve(reviewFixture());
    });

    render(<ReadingReviewWorkspace />);
    const toggle = await screen.findByRole('button', { name: /Điểm yếu qua nhiều lượt/ });
    fireEvent.click(toggle);

    const panelEl = document.getElementById('rr-multi-weak-panel') as HTMLElement;
    const item = panelEl.querySelector('.rr-multi-weak__item') as HTMLElement;
    expect(item.classList.contains('is-weak')).toBe(true);
    expect(within(panelEl).getByText('Suy luận')).toBeTruthy();
    expect(within(panelEl).getByText('Lượt này 2/2')).toBeTruthy();
    expect(within(panelEl).getByText('Gộp 3 lượt gần nhất 3/12 · 25%')).toBeTruthy();
    expect(within(panelEl).getByText('Xu hướng: Cải thiện (+25% so với lượt trước)')).toBeTruthy();
  });
});
