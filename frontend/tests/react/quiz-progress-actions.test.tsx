import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QuizProgressBehavior } from '@/app/(authed-quiz-progress)/quiz/progress/quiz-progress-behavior';

const state = vi.hoisted(() => ({
  user: { id: 'quiz-progress-learner' },
  params: new URLSearchParams('skill_area=vocab'),
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => state.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: state.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function setupApi(progressPayload: unknown, mistakesPayload: unknown) {
  Object.assign(window, {
    api: {
      getWith: vi.fn(async (url: string) => (url.includes('/mistakes') ? mistakesPayload : progressPayload)),
      post: vi.fn(),
      postWith: vi.fn(),
      patch: vi.fn(),
      patchWith: vi.fn(),
    },
  });
  vi.stubGlobal('fetch', vi.fn());
}

beforeEach(() => {
  state.user = { id: 'quiz-progress-learner' };
  state.params = new URLSearchParams('skill_area=vocab');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('K-D52-S051: /quiz/progress empty-state and backend-verified mistake retry links', () => {
  it('renders /vocabulary/practice links in both empty states when skill_area is vocab', async () => {
    setupApi(
      { totals: { sessions: 0, time_sec: 0, words_mastered: 0, avg_accuracy: null }, banks: [], recent_sessions: [] },
      { items: [] },
    );

    render(<QuizProgressBehavior />);

    const overview = (await screen.findByText('Chưa có dữ liệu')).closest('section')!;
    const mistakes = (await screen.findByText('Chưa có câu nào cần ôn')).closest('section')!;
    expect(within(overview).getByRole('link', { name: 'Chọn bài luyện' }).getAttribute('href')).toBe('/vocabulary/practice');
    expect(within(mistakes).getByRole('link', { name: 'Chọn bài luyện' }).getAttribute('href')).toBe('/vocabulary/practice');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('renders /grammar/exercises links in both empty states when skill_area is grammar', async () => {
    state.params = new URLSearchParams('skill_area=grammar');
    setupApi(
      { totals: { sessions: 0, time_sec: 0, words_mastered: 0, avg_accuracy: null }, banks: [], recent_sessions: [] },
      { items: [] },
    );

    render(<QuizProgressBehavior />);

    const overview = (await screen.findByText('Chưa có dữ liệu')).closest('section')!;
    const mistakes = (await screen.findByText('Chưa có câu nào cần ôn')).closest('section')!;
    expect(within(overview).getByRole('link', { name: 'Chọn bài luyện Grammar' }).getAttribute('href')).toBe('/grammar/exercises');
    expect(within(mistakes).getByRole('link', { name: 'Chọn bài luyện Grammar' }).getAttribute('href')).toBe('/grammar/exercises');
  });

  it('shows toolbar and per-card retry links only for backend-confirmed open banks', async () => {
    setupApi(
      {
        totals: { sessions: 1, time_sec: 60, words_mastered: 1, avg_accuracy: 0.5 },
        banks: [{ bank_id: 'vocab-bank-1', code: 'V01', title: 'Academic Core', skill_area: 'vocab', words_count: 10, mastered: 1, in_progress: 1 }],
        recent_sessions: [],
      },
      {
        items: [
          {
            bank_id: 'vocab-bank-1',
            item_key: 'ubiquitous',
            code: 'V01',
            title: 'Academic Core',
            skill_area: 'vocab',
            retry_href: '/quiz?bank=vocab-bank-1',
            status: 'in_progress',
            questions: [
              {
                qid: 'q1',
                prompt: 'Pick synonym for **ubiquitous**',
                your_answer: 'rare',
                correct_answer: 'omnipresent',
              },
            ],
          },
        ],
      },
    );

    render(<QuizProgressBehavior />);

    const retryAll = await screen.findByRole('link', { name: /Luyện lại bài có câu sai/ });
    expect(retryAll.getAttribute('href')).toBe('/quiz?bank=vocab-bank-1');

    const card = document.querySelector('.pg-mk') as HTMLElement;
    fireEvent.click(within(card).getByRole('button'));
    expect(within(card).getByRole('link', { name: /Làm bài này lại/ }).getAttribute('href')).toBe('/quiz?bank=vocab-bank-1');
  });

  it('skips hidden/paused and Course banks for the top retry CTA while keeping cards readable', async () => {
    state.params = new URLSearchParams();
    setupApi(
      {
        totals: { sessions: 3, time_sec: 180, words_mastered: 2, avg_accuracy: 0.7 },
        banks: [{ bank_id: 'vocab-bank-2', code: 'V02', title: 'Environment Vocab', skill_area: 'vocab', words_count: 10, mastered: 2, in_progress: 3 }],
        recent_sessions: [],
      },
      {
        items: [
          {
            bank_id: 'course-bank-9',
            item_key: 'clause-1',
            title: 'Course Session 1',
            skill_area: 'course',
            retry_href: null,
            status: 'in_progress',
            questions: [{ qid: 'qc1', prompt: 'Course prompt', your_answer: 'A', correct_answer: 'B' }],
          },
          {
            bank_id: 'paused-grammar-1',
            item_key: 'paused-tenses',
            title: 'Quick Check — Paused',
            skill_area: 'grammar',
            retry_href: null,
            status: 'in_progress',
            questions: [
              {
                qid: 'qg1',
                prompt: 'Grammar prompt',
                your_answer: 'went',
                correct_answer: 'had gone',
                article_url: '/grammar/tenses/past-perfect',
              },
            ],
          },
          {
            bank_id: 'vocab-bank-2',
            item_key: 'mitigate',
            title: 'Environment Vocab',
            skill_area: 'vocab',
            retry_href: '/quiz?bank=vocab-bank-2',
            status: 'in_progress',
            questions: [{ qid: 'qv2', prompt: 'Vocab prompt', your_answer: 'worsen', correct_answer: 'alleviate' }],
          },
        ],
      },
    );

    render(<QuizProgressBehavior />);

    const primary = await screen.findByRole('link', { name: /Luyện lại bài có câu sai/ });
    expect(primary.getAttribute('href')).toBe('/quiz?bank=vocab-bank-2');
    expect(screen.getByRole('link', { name: 'Chọn bài luyện' }).getAttribute('href')).toBe('/vocabulary/practice');

    const cards = Array.from(document.querySelectorAll('.pg-mk')) as HTMLElement[];
    fireEvent.click(within(cards[0]).getByRole('button'));
    expect(within(cards[0]).getByRole('link', { name: /Mở bài trong Lớp học/ }).getAttribute('href')).toBe('/course/assigned');
    expect(cards[0].innerHTML).not.toContain('/quiz?bank=course-bank-9');

    fireEvent.click(within(cards[1]).getByRole('button'));
    expect(cards[1].querySelector('a')?.getAttribute('href')).toBe('/grammar/tenses/past-perfect');
    expect(within(cards[1]).queryByRole('link', { name: /Làm bài này lại/ })).toBeNull();
    expect(cards[1].innerHTML).not.toContain('/quiz?bank=paused-grammar-1');

    fireEvent.click(within(cards[2]).getByRole('button'));
    expect(within(cards[2]).getByRole('link', { name: /Làm bài này lại/ }).getAttribute('href')).toBe('/quiz?bank=vocab-bank-2');
  });

  it('falls back to the skill exercise list when all mistakes belong to hidden or paused banks', async () => {
    state.params = new URLSearchParams('skill_area=grammar');
    setupApi(
      {
        totals: { sessions: 1, time_sec: 90, words_mastered: 0, avg_accuracy: 0.4 },
        banks: [{ bank_id: 'paused-g', code: 'G-tenses-present-simple', title: 'Quick Check — Present Simple', skill_area: 'grammar', words_count: 5, mastered: 0, in_progress: 1 }],
        recent_sessions: [],
      },
      {
        items: [
          {
            bank_id: 'paused-g',
            item_key: 'present-simple',
            title: 'Quick Check — Present Simple',
            skill_area: 'grammar',
            retry_href: null,
            status: 'in_progress',
            questions: [{ qid: 'qp1', prompt: 'She ___ to school.', your_answer: 'go', correct_answer: 'goes' }],
          },
        ],
      },
    );

    render(<QuizProgressBehavior />);

    const fallback = await screen.findByRole('link', { name: 'Chọn bài luyện Grammar' });
    expect(fallback.getAttribute('href')).toBe('/grammar/exercises');
    expect(screen.queryByRole('link', { name: /Luyện lại bài/ })).toBeNull();

    const card = document.querySelector('.pg-mk') as HTMLElement;
    fireEvent.click(within(card).getByRole('button'));
    expect(within(card).queryByRole('link', { name: /Làm bài này lại/ })).toBeNull();
  });

  it('routes course-only mistakes cleanly to /course/assigned without /quiz?bank= links', async () => {
    state.params = new URLSearchParams();
    setupApi(
      {
        totals: { sessions: 1, time_sec: 120, words_mastered: 0, avg_accuracy: 0.6 },
        banks: [{ bank_id: 'course-only', code: 'C1', title: 'Course Set 1', skill_area: 'course', words_count: 4, mastered: 0, in_progress: 1 }],
        recent_sessions: [],
      },
      {
        items: [
          {
            bank_id: 'course-only',
            item_key: 'item-1',
            title: 'Course Set 1',
            skill_area: 'course',
            retry_href: null,
            status: 'in_progress',
            questions: [{ qid: 'qc1', prompt: 'Course prompt', your_answer: 'A', correct_answer: 'B' }],
          },
        ],
      },
    );

    render(<QuizProgressBehavior />);

    const toolbarLinks = await screen.findAllByRole('link', { name: /Mở bài trong Lớp học/ });
    expect(toolbarLinks[0].getAttribute('href')).toBe('/course/assigned');
    expect(screen.queryByRole('link', { name: /Luyện lại bài/ })).toBeNull();
  });
});
