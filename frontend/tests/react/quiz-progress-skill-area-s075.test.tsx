import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import QuizProgressPage from '@/app/(authed-quiz-progress)/quiz/progress/page';
import { QuizProgressBehavior } from '@/app/(authed-quiz-progress)/quiz/progress/quiz-progress-behavior';

const state = vi.hoisted(() => ({
  user: { id: 's075-learner' },
  params: new URLSearchParams('skill_area=grammar'),
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => state.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: state.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function setupApi(skill: string) {
  Object.assign(window, {
    api: {
      getWith: vi.fn(async (url: string) => {
        if (url.includes('/mistakes')) {
          return {
            items: [
              {
                bank_id: `bank-${skill}`,
                item_key: skill === 'grammar' ? 'present-simple' : 'ubiquitous',
                code: skill === 'grammar' ? 'G-tenses-present-simple' : 'V01',
                title: skill === 'grammar' ? 'Quick Check — Present Simple' : 'Core Vocab 1',
                skill_area: skill,
                status: 'mastered',
                questions: [{ qid: 'q1', prompt: 'Question **1**', your_answer: 'A', correct_answer: 'B' }],
              },
            ],
          };
        }
        return {
          totals: { sessions: 2, time_sec: 180, words_mastered: 5, avg_accuracy: 0.8 },
          banks: [
            {
              bank_id: `bank-${skill}`,
              code: skill === 'grammar' ? 'G-tenses-present-simple' : 'V01',
              title: skill === 'grammar' ? 'Quick Check — Present Simple' : 'Core Vocab 1',
              skill_area: skill,
              words_count: 10,
              mastered: 5,
              in_progress: 1,
            },
          ],
          recent_sessions: [
            {
              code: skill === 'grammar' ? 'G-tenses-present-simple' : 'V01',
              accuracy: 0.8,
              words_mastered: 2,
              duration_sec: 90,
              ended_at: '2026-12-07T10:00:00Z',
            },
          ],
        };
      }),
    },
  });
}

beforeEach(() => {
  state.user = { id: 's075-learner' };
  state.params = new URLSearchParams('skill_area=grammar');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S075: /quiz/progress labels and <aver-chrome> active tab follow skill_area', () => {
  it('renders Grammar labels instead of vocab labels when skill_area=grammar and syncs <aver-chrome>', async () => {
    setupApi('grammar');
    const view = render(
      <>
        {/* @ts-ignore */}
        <aver-chrome active="vocabulary" />
        <QuizProgressBehavior />
      </>,
    );

    expect(await screen.findByText('Câu đã nắm')).toBeTruthy();
    expect(screen.getByText('câu').parentElement?.textContent).toBe('5câu');
    expect(screen.getByText('Đã nắm 5/10')).toBeTruthy();
    expect(screen.getByText('Mở từng câu để xem đáp án')).toBeTruthy();
    expect(screen.getByText('Học đúng chủ điểm bạn còn thiếu')).toBeTruthy();
    expect(screen.getByText(/Đã nắm · 1 câu sai/)).toBeTruthy();
    expect(within(document.querySelector('.pg-sess') as HTMLElement).getByRole('columnheader', { name: 'Đã nắm' })).toBeTruthy();
    await waitFor(() => expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('grammar'));
    expect(document.body.textContent).not.toMatch(/Từ đã thuộc|Mở từng từ để xem đáp án|Đã thuộc 5\/10/);

    state.params = new URLSearchParams('skill_area=vocab');
    setupApi('vocab');
    view.rerender(
      <>
        {/* @ts-ignore */}
        <aver-chrome active="grammar" />
        <QuizProgressBehavior />
      </>,
    );

    expect(await screen.findByText('Từ đã thuộc')).toBeTruthy();
    expect(screen.getByText('từ').parentElement?.textContent).toBe('5từ');
    expect(screen.getByText('Đã thuộc 5/10')).toBeTruthy();
    expect(screen.getByText('Mở từng từ để xem đáp án')).toBeTruthy();
    await waitFor(() => expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('vocabulary'));
  });

  it('infers course labels and class chrome tab when skill_area is omitted and only course rows exist', async () => {
    state.params = new URLSearchParams();
    setupApi('course');
    render(
      <>
        {/* @ts-ignore */}
        <aver-chrome active="vocabulary" />
        <QuizProgressBehavior />
      </>,
    );

    expect(await screen.findByText('Câu đã nắm')).toBeTruthy();
    expect(screen.getByText('Đã nắm 5/10')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Lớp học', exact: true }).getAttribute('href')).toBe('/course/assigned');
    await waitFor(() => expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('class'));
  });

  it('QuizProgressPage resolves initial <aver-chrome active> from searchParams', async () => {
    setupApi('grammar');
    const element = QuizProgressPage({ searchParams: Promise.resolve({ skill_area: 'grammar' }) });
    const inner = (element.props as any).children;
    const resolved = await (inner.type as (props: any) => Promise<any>)(inner.props);
    await act(async () => {
      render(resolved);
    });
    await waitFor(() => expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('grammar'));
    expect(await screen.findByText('Câu đã nắm')).toBeTruthy();
  });

  it('routes mixed (grammar + course) and empty unfiltered payloads to /grammar/exercises and grammar chrome', async () => {
    state.params = new URLSearchParams();
    Object.assign(window, {
      api: {
        getWith: vi.fn(async (url: string) => {
          if (url.includes('/mistakes')) {
            return {
              items: [
                {
                  bank_id: 'b-grammar',
                  item_key: 'tenses',
                  title: 'Quick Check — Tenses',
                  skill_area: 'grammar',
                  status: 'in_progress',
                  questions: [{ qid: 'qg1', prompt: 'Q1', your_answer: 'a', correct_answer: 'b' }],
                },
                {
                  bank_id: 'b-course',
                  item_key: 'clause-1',
                  title: 'Course Bank',
                  skill_area: 'course',
                  status: 'in_progress',
                  questions: [{ qid: 'qc1', prompt: 'Q2', your_answer: 'c', correct_answer: 'd' }],
                },
              ],
            };
          }
          return {
            totals: { sessions: 2, time_sec: 120, words_mastered: 3, avg_accuracy: 0.7 },
            banks: [
              { bank_id: 'b-grammar', code: 'G1', title: 'Quick Check — Tenses', skill_area: 'grammar', words_count: 5, mastered: 2, in_progress: 1 },
              { bank_id: 'b-course', code: 'C1', title: 'Course Bank', skill_area: 'course', words_count: 4, mastered: 1, in_progress: 1 },
            ],
            recent_sessions: [],
          };
        }),
      },
    });

    const mixedView = render(
      <>
        {/* @ts-ignore */}
        <aver-chrome active="vocabulary" />
        <QuizProgressBehavior />
      </>,
    );

    expect(await screen.findByText('Mục đã nắm')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Luyện tập', exact: true }).getAttribute('href')).toBe('/grammar/exercises');
    expect(screen.getByRole('link', { name: 'Chọn bài luyện', exact: true }).getAttribute('href')).toBe('/grammar/exercises');
    await waitFor(() => expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('grammar'));
    mixedView.unmount();

    Object.assign(window, {
      api: {
        getWith: vi.fn(async (url: string) => (
          url.includes('/mistakes')
            ? { items: [] }
            : { totals: { sessions: 0, time_sec: 0, words_mastered: 0, avg_accuracy: null }, banks: [], recent_sessions: [] }
        )),
      },
    });
    render(
      <>
        {/* @ts-ignore */}
        <aver-chrome active="vocabulary" />
        <QuizProgressBehavior />
      </>,
    );

    expect(await screen.findByText('Mục đã nắm')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Luyện tập', exact: true }).getAttribute('href')).toBe('/grammar/exercises');
    const ctaLinks = screen.getAllByRole('link', { name: 'Chọn bài luyện' });
    expect(ctaLinks.every((link) => link.getAttribute('href') === '/grammar/exercises')).toBe(true);
    await waitFor(() => expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('grammar'));
  });

  it('normalizes repeated/uppercase skill_area and drops hardcoded vocabulary active on Suspense fallback', async () => {
    setupApi('grammar');
    const pageElement = QuizProgressPage({ searchParams: Promise.resolve({ skill_area: ['grammar', 'vocab'] }) });
    const fallbackEl = (pageElement.props as any).fallback;
    const fallbackView = render(fallbackEl);
    expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBeNull();
    fallbackView.unmount();

    const inner = (pageElement.props as any).children;
    const resolved = await (inner.type as (props: any) => Promise<any>)(inner.props);
    const bodyView = render(resolved);
    expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('grammar');
    bodyView.unmount();

    state.params = new URLSearchParams('skill_area=GRAMMAR');
    const getWith = vi.fn(async (url: string) => (
      url.includes('/mistakes')
        ? { items: [] }
        : { totals: { sessions: 0, time_sec: 0, words_mastered: 0, avg_accuracy: null }, banks: [], recent_sessions: [] }
    ));
    Object.assign(window, { api: { getWith } });
    render(<QuizProgressBehavior />);
    await screen.findByText('Câu đã nắm');
    await screen.findByText('Chưa có câu nào cần ôn');
    expect(getWith.mock.calls.some(([url]) => url === '/api/quiz/progress?skill_area=grammar')).toBe(true);
    expect(getWith.mock.calls.some(([url]) => url === '/api/quiz/mistakes?skill_area=grammar')).toBe(true);
  });

  it('shows grammar item_label, truncates prompt <= 40 chars when missing, and keeps vocab/course keys per item skill_area', async () => {
    state.params = new URLSearchParams();
    Object.assign(window, {
      api: {
        getWith: vi.fn(async (url: string) => {
          if (url.includes('/mistakes')) {
            return {
              items: [
                {
                  bank_id: 'b-gr-labeled',
                  item_key: 'ps-adverbs-frequency',
                  item_label: 'Trạng từ tần suất (always/usually/often/never...)',
                  code: 'G-tenses-present-simple',
                  title: 'Quick Check — Present Simple',
                  skill_area: 'grammar',
                  status: 'in_progress',
                  questions: [{ qid: 'qg1', prompt: 'She always walks to work.', your_answer: 'a', correct_answer: 'b' }],
                },
                {
                  bank_id: 'b-gr-missing',
                  item_key: 'unknown-internal-grammar-code',
                  item_label: null,
                  code: 'G-unknown',
                  title: 'Quick Check — Unknown',
                  skill_area: 'grammar',
                  status: 'in_progress',
                  questions: [{
                    qid: 'qg2',
                    prompt: '**By the time** we arrived at the central station, the last train had already left.',
                    your_answer: 'left',
                    correct_answer: 'had left',
                  }],
                },
                {
                  bank_id: 'b-vocab',
                  item_key: 'ubiquitous',
                  item_label: null,
                  code: 'V01',
                  title: 'Academic Vocab',
                  skill_area: 'vocab',
                  status: 'in_progress',
                  questions: [{ qid: 'qv1', prompt: 'Vocab prompt', your_answer: 'a', correct_answer: 'b' }],
                },
                {
                  bank_id: 'b-course',
                  item_key: 'Trục mệnh đề quan hệ',
                  item_label: null,
                  code: 'C01',
                  title: 'Course Grammar',
                  skill_area: 'course',
                  status: 'in_progress',
                  questions: [{ qid: 'qc1', prompt: 'Course prompt', your_answer: 'c', correct_answer: 'd' }],
                },
              ],
            };
          }
          return {
            totals: { sessions: 3, time_sec: 180, words_mastered: 3, avg_accuracy: 0.7 },
            banks: [],
            recent_sessions: [],
          };
        }),
      },
    });

    render(<QuizProgressBehavior />);

    expect(await screen.findByText('Trạng từ tần suất (always/usually/often/never...)')).toBeTruthy();
    expect(screen.queryByText(/ps-adverbs-frequency/)).toBeNull();

    const cards = Array.from(document.querySelectorAll('.pg-mk')) as HTMLElement[];
    const missingHeading = within(cards[1]).getByRole('button').querySelector('.pg-mk__word');
    const missingText = missingHeading?.childNodes[0]?.textContent?.trim() || '';
    expect(missingText.length).toBeLessThanOrEqual(40);
    expect(missingText).toBe('By the time we arrived at the central s…');
    expect(cards[1].textContent).not.toContain('unknown-internal-grammar-code');

    expect(screen.getByText('ubiquitous')).toBeTruthy();
    expect(screen.getByText('Trục mệnh đề quan hệ')).toBeTruthy();
  });
});
