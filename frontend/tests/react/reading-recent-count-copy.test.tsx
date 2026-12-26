import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  status: 'signed-in' as 'initial-loading' | 'signed-in' | 'signed-out',
  user: { id: 'learner-rd-recent' } as { id: string } | null,
}));

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import {
  READING_KIND_FULL,
  READING_KIND_MINI,
  ReadingTestBehavior,
} from '@/app/(authed-reading)/reading/test/reading-test-behavior';

const SAMPLE_TESTS = {
  total: 1,
  items: [
    {
      id: 't1',
      test_id: 'AVR-READ-001',
      title: 'Academic Reading Practice 01',
      module: 'academic',
      passage_count: 3,
      total_questions: 40,
      time_limit_minutes: 60,
    },
  ],
};

function historyItem(idx: number, kind: string) {
  return {
    title: `Attempt ${idx}`,
    kind,
    score_text: '30/40',
    href: `/reading/review?attempt_id=att-${idx}`,
    submitted_at: `2026-12-0${Math.min(idx, 9)}T10:00:00+00:00`,
  };
}

function mockApi(history: Array<Record<string, unknown>>) {
  const getWith = vi.fn(async (path: string) => {
    if (path.startsWith('/api/reading/test')) return SAMPLE_TESTS;
    if (path === '/api/student/skill-hub?skill=reading') {
      return { skill: 'reading', resume: [], history };
    }
    throw new Error(`Unexpected GET ${path}`);
  });
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: { getWith } });
  return getWith;
}

beforeEach(() => {
  authState.status = 'signed-in';
  authState.user = { id: 'learner-rd-recent' };
  window.history.replaceState(null, '', '/reading/test');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('READING-RECENT-COUNT-COPY-1 (#107 / D-464)', () => {
  it('pins the two canonical kind constants matching student_skill_hub._TEST_TYPE_LABEL', () => {
    expect(READING_KIND_FULL).toBe('Full test');
    expect(READING_KIND_MINI).toBe('Mini test');
  });

  it('shows "Bài đã làm gần đây" and "5 lượt gần nhất" without subline when all 5 cards are Full test', async () => {
    mockApi([1, 2, 3, 4, 5].map((i) => historyItem(i, 'Full test')));
    render(<ReadingTestBehavior />);
    const heading = await screen.findByRole('heading', { name: 'Bài đã làm gần đây' });
    const section = heading.closest('section')!;
    expect(within(section).getByText('5 lượt gần nhất')).toBeTruthy();
    expect(within(section).queryByText(/Gồm cả Mini test/)).toBeNull();
    expect(within(section).queryByText(/Gồm cả bài luyện khác/)).toBeNull();
    expect(within(section).queryByText(/lượt đã nộp/)).toBeNull();
  });

  it('shows "Gồm cả Mini test" only when a Mini test card is present', async () => {
    mockApi([historyItem(1, 'Mini test')]);
    render(<ReadingTestBehavior />);
    const section = (await screen.findByRole('heading', { name: 'Bài đã làm gần đây' })).closest('section')!;
    expect(within(section).getByText('1 lượt gần nhất')).toBeTruthy();
    expect(within(section).getByText('Gồm cả Mini test')).toBeTruthy();
    expect(within(section).queryByText(/Gồm cả bài luyện khác/)).toBeNull();
  });

  it('shows "Gồm cả bài luyện khác" only when a non-Full/non-Mini card is present', async () => {
    mockApi([historyItem(1, 'Bài luyện')]);
    render(<ReadingTestBehavior />);
    const section = (await screen.findByRole('heading', { name: 'Bài đã làm gần đây' })).closest('section')!;
    expect(within(section).getByText('Gồm cả bài luyện khác')).toBeTruthy();
    expect(within(section).queryByText(/Gồm cả Mini test/)).toBeNull();
  });

  it('joins both notes with " · " when Mini test and Bài luyện are mixed', async () => {
    mockApi([historyItem(1, 'Mini test'), historyItem(2, 'Bài luyện')]);
    render(<ReadingTestBehavior />);
    const section = (await screen.findByRole('heading', { name: 'Bài đã làm gần đây' })).closest('section')!;
    expect(within(section).getByText('2 lượt gần nhất')).toBeTruthy();
    expect(within(section).getByText('Gồm cả Mini test · Gồm cả bài luyện khác')).toBeTruthy();
  });
});
