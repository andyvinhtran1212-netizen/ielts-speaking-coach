import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FullTestResultBehavior } from '@/app/(authed-full-test-result)/speaking/full-test/result/full-test-result-behavior';
import { SpeakingResultBehavior } from '@/app/(authed-speaking-result)/tests/mock/speaking-report/speaking-result-behavior';

const nav = vi.hoisted(() => ({ params: 'p1=s-p1&p2=s-p2&p3=s-p3' }));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(nav.params),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-s088' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'off', accountId: 'learner-s088' }),
}));

beforeEach(() => {
  nav.params = 'p1=s-p1&p2=s-p2&p3=s-p3';
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({
      auth: { getSession: async () => ({ data: { session: { user: { id: 'learner-s088' } } } }) },
    }),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S088: Grammar Wiki links on Speaking full-test result and mock speaking report', () => {
  it('renders Grammar Wiki links from top-level /api/grammar/categories array (via window.api.getWith) on /speaking/full-test/result', async () => {
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/grammar/categories') {
        return [
          {
            slug: 'foundations',
            articles: [{ slug: 'articles', category: 'foundations', title: 'Mạo từ (a / an / the)' }],
          },
          {
            slug: 'error-clinic',
            articles: [{ slug: 'preposition-errors', category: 'error-clinic', title: 'Lỗi dùng giới từ' }],
          },
        ];
      }
      return {
        result_status: 'ready',
        results_ready: true,
        chain_verified: true,
        overall_band: 7.0,
        band_fc: 7.0,
        band_lr: 7.0,
        band_gra: 6.5,
        band_p: 7.5,
        parts: [1, 2, 3].map((part) => ({
          part,
          session_id: `s-p${part}`,
          topic: `Topic ${part}`,
          status: 'completed',
          questions_count: part === 2 ? 1 : 5,
          band_avg: 7.0,
        })),
        top_strengths: ['Ý rõ ràng'],
        top_improvements: ['Mở rộng ví dụ'],
        top_grammar_issues: [
          'Use the present perfect for experiences',
          'Wrong preposition after the verb',
          'Speak for the full two minutes',
          'Adjust your pace',
          'Try to speak more fluently',
        ],
        pronunciation: null,
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { base: '', getWith } });

    const { container } = render(<FullTestResultBehavior />);

    await waitFor(() => {
      expect(screen.getByText('Lỗi ngữ pháp tái diễn')).toBeTruthy();
      expect(screen.getByRole('link', { name: /Lỗi dùng giới từ/ })).toBeTruthy();
    });

    const perfectLink = screen.getByRole('link', { name: /Present Perfect/ });
    expect(perfectLink.getAttribute('href')).toBe('/grammar/tenses/present-perfect');
    expect(perfectLink.getAttribute('target')).toBe('_blank');

    const prepLink = screen.getByRole('link', { name: /Lỗi dùng giới từ/ });
    expect(prepLink.getAttribute('href')).toBe('/grammar/error-clinic/preposition-errors');
    expect(getWith.mock.calls.some(([p]) => p === '/api/grammar/categories')).toBe(true);

    expect(container.querySelectorAll('.grammar-item__wiki')).toHaveLength(2);
    expect(screen.getByText('Speak for the full two minutes')).toBeTruthy();
    expect(screen.getByText('Adjust your pace')).toBeTruthy();
    expect(screen.getByText('Try to speak more fluently')).toBeTruthy();
  });

  it('renders /speaking/full-test/result immediately while /api/grammar/categories is pending, then enriches links when it resolves', async () => {
    let resolveCategories!: (value: unknown) => void;
    const categoriesPromise = new Promise((resolve) => {
      resolveCategories = resolve;
    });
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/grammar/categories') return categoriesPromise;
      return {
        result_status: 'ready',
        results_ready: true,
        chain_verified: true,
        overall_band: 7.0,
        band_fc: 7.0,
        band_lr: 7.0,
        band_gra: 6.5,
        band_p: 7.5,
        parts: [1, 2, 3].map((part) => ({
          part,
          session_id: `s-p${part}`,
          topic: `Topic ${part}`,
          status: 'completed',
          questions_count: part === 2 ? 1 : 5,
          band_avg: 7.0,
        })),
        top_strengths: ['Ý rõ ràng'],
        top_improvements: ['Mở rộng ví dụ'],
        top_grammar_issues: [
          'Use the present perfect for experiences',
          'Wrong preposition after the verb',
        ],
        pronunciation: null,
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { base: '', getWith } });

    render(<FullTestResultBehavior />);

    // Primary test result must render immediately without waiting on categoriesPromise.
    await waitFor(() => {
      expect(screen.getByText('Lỗi ngữ pháp tái diễn')).toBeTruthy();
    });
    expect(screen.getByRole('link', { name: /Present Perfect/ })).toBeTruthy();
    // Preposition article uses default fallback title until categories resolve with Vietnamese title.
    expect(screen.getByRole('link', { name: /Preposition Errors/ })).toBeTruthy();

    resolveCategories([
      {
        slug: 'error-clinic',
        articles: [{ slug: 'preposition-errors', category: 'error-clinic', title: 'Lỗi dùng giới từ' }],
      },
    ]);

    await waitFor(() => {
      expect(screen.getByRole('link', { name: /Lỗi dùng giới từ/ })).toBeTruthy();
    });
  });

  it('renders Grammar Wiki links for matching teacher practice steps on /tests/mock/speaking-report fail-soft without categories API', async () => {
    nav.params = 'sitting=sit-s088';
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/grammar/categories') throw new Error('offline');
      return {
        per_skill_notes: {
          speaking: {
            intro: 'Cải thiện rõ rệt ở Part 2.',
            bands: { fc: 6.5, lr: 6.5, gra: 6.0, p: 6.5 },
            sections: [
              {
                title: 'Nhầm tính từ và trạng từ',
                advice: 'Khi mô tả động từ cần phân biệt rõ tính từ và trạng từ.',
              },
              {
                title: 'Mở rộng ý',
                advice: 'Nói thêm chi tiết cho câu trả lời Part 3.',
                grammar_slug: 'complex-sentence',
                grammar_category: 'sentence-structures',
              },
              {
                title: 'Gợi ý chưa khớp slug',
                advice: 'Speak for the full two minutes.',
                grammar_slug: 'made-up',
                grammar_category: 'nope',
              },
            ],
          },
        },
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { base: '', getWith } });

    const { container } = render(<SpeakingResultBehavior />);

    await waitFor(() => {
      expect(screen.getByText('Ưu tiên luyện tiếp')).toBeTruthy();
    });

    const adjAdvLink = screen.getByRole('link', { name: /Adjective vs\. Adverb/ });
    expect(adjAdvLink.getAttribute('href')).toBe('/grammar/modifiers/adjective-vs-adverb');
    expect(adjAdvLink.getAttribute('target')).toBe('_blank');

    const complexLink = screen.getByRole('link', { name: /Complex Sentence/ });
    expect(complexLink.getAttribute('href')).toBe('/grammar/sentence-structures/complex-sentence');

    expect(container.querySelectorAll('.spr-plan__wiki')).toHaveLength(2);
    expect(screen.getByText('Speak for the full two minutes.')).toBeTruthy();
  });

  it('renders /tests/mock/speaking-report immediately while /api/grammar/categories is pending and enriches articles outside fallback when array resolves', async () => {
    nav.params = 'sitting=sit-s088';
    let resolveCategories!: (value: unknown) => void;
    const categoriesPromise = new Promise((resolve) => {
      resolveCategories = resolve;
    });
    const getWith = vi.fn(async (path: string) => {
      if (path === '/api/grammar/categories') return categoriesPromise;
      return {
        per_skill_notes: {
          speaking: {
            intro: 'Cải thiện rõ rệt.',
            bands: { fc: 6.5, lr: 6.5, gra: 6.0, p: 6.5 },
            sections: [
              {
                title: 'Ôn giới từ',
                advice: 'Xem lại cách dùng in/on/at.',
                grammar_slug: 'prepositions',
                grammar_category: 'parts-of-speech',
              },
              {
                title: 'Mở rộng ý',
                advice: 'Dùng câu phức.',
                grammar_slug: 'complex-sentence',
                grammar_category: 'sentence-structures',
              },
            ],
          },
        },
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { base: '', getWith } });

    render(<SpeakingResultBehavior />);

    // Primary teacher report must appear while /api/grammar/categories is still pending.
    await waitFor(() => {
      expect(screen.getByText('Cải thiện rõ rệt.')).toBeTruthy();
      expect(screen.getByText('Xem lại cách dùng in/on/at.')).toBeTruthy();
    });
    expect(screen.getByRole('link', { name: /Complex Sentence/ })).toBeTruthy();
    expect(screen.queryByRole('link', { name: /Giới từ \(Prepositions\)/ })).toBeNull();

    // Real top-level array resolves with article outside GRAMMAR_META_FALLBACK -> enriches dynamically.
    resolveCategories([
      {
        slug: 'parts-of-speech',
        articles: [{
          slug: 'prepositions',
          category: 'parts-of-speech',
          title: 'Giới từ (Prepositions)',
        }],
      },
    ]);

    await waitFor(() => {
      const link = screen.getByRole('link', { name: /Giới từ \(Prepositions\)/ });
      expect(link.getAttribute('href')).toBe('/grammar/parts-of-speech/prepositions');
    });
  });
});
