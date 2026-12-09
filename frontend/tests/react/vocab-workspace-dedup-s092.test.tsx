import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import VocabPracticePage from '@/app/(authed-vocab-practice)/vocabulary/practice/page';
import { VocabularyHubBehavior } from '@/app/(authed-vocabulary-hub)/vocabulary/hub/vocabulary-hub-behavior';

vi.mock('client-only', () => ({}));

const mocks = vi.hoisted(() => ({
  view: 'sets',
  auth: { status: 'signed-in', user: { id: 'learner-s092' } as { id: string } | null },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(`view=${mocks.view}`),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => mocks.auth }));
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: async () => ({ flashcard_enabled: true, d1_enabled: true, vocab_curated_enabled: false }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const CATALOG = {
  sets: [{
    id: 'set-s092',
    title: 'Academic Environment',
    description: 'Bộ từ chủ đề môi trường',
    status: 'published',
    version: 1,
    published_revision: 1,
    library: false,
    course_ids: ['course-1'],
    cohort_ids: [],
    card_ids: ['c1', 'c2'],
    cards: [],
    progress: [],
    mode_counts: { flashcards: 2, learn: 2, cloze: 2, test: 2 },
  }],
  courses: [{ id: 'course-1', name: 'IELTS Core' }],
  cohorts: [],
  sessions: [{
    id: 'sess-s092',
    set_id: 'set-s092',
    title: 'Phiên nhớ từ vựng 1',
    revision: 1,
    mode: 'learn',
    completed: false,
    answered: 1,
    total: 2,
    correct: null,
  }],
};

beforeEach(() => {
  mocks.view = 'sets';
  mocks.auth = { status: 'signed-in', user: { id: 'learner-s092' } };
  vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200 })));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('K-D52-S092: remove duplicate destination links in Vocabulary hub and practice', () => {
  it('renders only the title link for each SetTile on /vocabulary/hub?view=sets (no "Mở bộ từ" duplicate)', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { getWith: vi.fn(async (url: string) => (url.includes('home-summary') ? {} : CATALOG)) },
    });

    const { container } = render(<VocabularyHubBehavior />);
    const setLink = await screen.findByRole('link', { name: 'Academic Environment' });
    expect(setLink.getAttribute('href')).toBe('/vocabulary/sets/set-s092');
    expect(container.querySelectorAll('a[href="/vocabulary/sets/set-s092"]')).toHaveLength(1);
    expect(screen.queryByRole('link', { name: /Mở bộ từ/ })).toBeNull();
  });

  it('renders only the session title link on /vocabulary/hub?view=review and keeps one /vocabulary/practice CTA', async () => {
    mocks.view = 'review';
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { getWith: vi.fn(async (url: string) => (url.includes('home-summary') ? {} : CATALOG)) },
    });

    const { container } = render(<VocabularyHubBehavior />);
    const sessLink = await screen.findByRole('link', { name: 'Phiên nhớ từ vựng 1' });
    expect(sessLink.getAttribute('href')).toBe('/vocabulary/study/sess-s092');
    expect(container.querySelectorAll('a[href="/vocabulary/study/sess-s092"]')).toHaveLength(1);
    expect(screen.queryByRole('link', { name: 'Mở phiên' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Quick Check theo chủ đề' }).getAttribute('href')).toBe('/vocabulary/practice');
  });

  it('removes the duplicate /vocabulary/practice card ("Chọn chủ đề luyện") from /vocabulary/hub?view=lookup', async () => {
    mocks.view = 'lookup';
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: { getWith: vi.fn(async () => CATALOG) },
    });

    const { container } = render(<VocabularyHubBehavior />);
    await screen.findByRole('heading', { name: 'Tra cứu và thư viện mở' });
    expect(screen.getByRole('link', { name: 'Tra cứu từ vựng' }).getAttribute('href')).toBe('/vocabulary');
    expect(screen.getByRole('link', { name: 'Mở thư viện kỳ thi' }).getAttribute('href')).toBe('/vocabulary/exam');
    expect(container.querySelectorAll('a[href="/vocabulary/practice"]')).toHaveLength(0);
    expect(screen.queryByRole('link', { name: 'Chọn chủ đề luyện' })).toBeNull();
  });

  it('renders only the hero /quiz/progress?skill_area=vocab link on /vocabulary/practice', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      writable: true,
      value: {
        getWith: vi.fn(async (url: string) => (
          url.includes('/api/quiz/progress')
            ? { totals: { words_mastered: 3 }, banks: [] }
            : [{ id: 'bank-1', code: 'VOCAB-01', title: 'Academic Words 1', words_count: 10 }]
        )),
      },
    });

    const { container } = render(<VocabPracticePage />);
    await waitFor(() => {
      expect(screen.getByText('Academic Words 1')).toBeTruthy();
    });

    const progressLinks = container.querySelectorAll('a[href="/quiz/progress?skill_area=vocab"]');
    expect(progressLinks).toHaveLength(1);
    expect(screen.getByRole('link', { name: /Xem toàn bộ tiến độ/ })).toBe(progressLinks[0]);
    expect(screen.queryByRole('link', { name: /Xem câu cần ôn và lịch sử luyện tập/ })).toBeNull();
  });
});
