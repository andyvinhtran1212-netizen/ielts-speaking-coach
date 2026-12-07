import { act, cleanup, render, screen, within } from '@testing-library/react';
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
    expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('grammar');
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
    expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('vocabulary');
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
    expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('class');
  });

  it('QuizProgressPage resolves initial <aver-chrome active> from searchParams', async () => {
    setupApi('grammar');
    const element = QuizProgressPage({ searchParams: Promise.resolve({ skill_area: 'grammar' }) });
    const inner = (element.props as any).children;
    const resolved = await (inner.type as (props: any) => Promise<any>)(inner.props);
    await act(async () => {
      render(resolved);
    });
    expect(document.querySelector('aver-chrome')?.getAttribute('active')).toBe('grammar');
    expect(await screen.findByText('Câu đã nắm')).toBeTruthy();
  });
});
