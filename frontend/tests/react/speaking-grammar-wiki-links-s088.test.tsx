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
  it('renders Grammar Wiki links for matched top_grammar_issues on /speaking/full-test/result and leaves general notes unlinked', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      json: async () => ({
        categories: [
          {
            slug: 'foundations',
            articles: [{ slug: 'articles', category: 'foundations', title: 'Mạo từ (a / an / the)' }],
          },
          {
            slug: 'error-clinic',
            articles: [{ slug: 'preposition-errors', category: 'error-clinic', title: 'Lỗi dùng giới từ' }],
          },
        ],
      }),
    })));
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        base: '',
        getWith: vi.fn(async () => ({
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
            'Thiếu mạo từ trước danh từ số ít',
            'Lỗi dùng giới từ in/on/at trong cụm chỉ thời gian',
            'Cần giữ nhịp nói ổn định hơn',
          ],
          pronunciation: null,
        })),
      },
    });

    const { container } = render(<FullTestResultBehavior />);

    await waitFor(() => {
      expect(screen.getByText('Lỗi ngữ pháp tái diễn')).toBeTruthy();
    });

    const articlesLink = screen.getByRole('link', { name: /Mạo từ \(a \/ an \/ the\)/ });
    expect(articlesLink.getAttribute('href')).toBe('/grammar/foundations/articles');
    expect(articlesLink.getAttribute('target')).toBe('_blank');

    const prepLink = screen.getByRole('link', { name: /Lỗi dùng giới từ/ });
    expect(prepLink.getAttribute('href')).toBe('/grammar/error-clinic/preposition-errors');

    expect(container.querySelectorAll('.grammar-item__wiki')).toHaveLength(2);
    expect(screen.getByText('Cần giữ nhịp nói ổn định hơn')).toBeTruthy();
  });

  it('renders Grammar Wiki links for matching teacher practice steps on /tests/mock/speaking-report fail-soft without categories API', async () => {
    nav.params = 'sitting=sit-s088';
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        base: '',
        getWith: vi.fn(async () => ({
          per_skill_notes: {
            speaking: {
              intro: 'Cải thiện rõ rệt ở Part 2.',
              bands: { fc: 6.5, lr: 6.5, gra: 6.0, p: 6.5 },
              sections: [
                {
                  title: 'Ôn lại thì quá khứ đơn',
                  advice: 'Khi kể trải nghiệm đã qua cần chia động từ ở thì quá khứ đơn ổn định.',
                },
                {
                  title: 'Mở rộng ý',
                  advice: 'Nói thêm chi tiết cho câu trả lời Part 3.',
                  grammar_slug: 'complex-sentence',
                  grammar_category: 'sentence-structures',
                },
                {
                  title: 'Luyện phát âm mỗi sáng',
                  advice: 'Ghi âm 10 phút và tự nghe lại độ trôi chảy.',
                },
              ],
            },
          },
        })),
      },
    });

    const { container } = render(<SpeakingResultBehavior />);

    await waitFor(() => {
      expect(screen.getByText('Ưu tiên luyện tiếp')).toBeTruthy();
    });

    const pastLink = screen.getByRole('link', { name: /Past Simple/ });
    expect(pastLink.getAttribute('href')).toBe('/grammar/tenses/past-simple');
    expect(pastLink.getAttribute('target')).toBe('_blank');

    const complexLink = screen.getByRole('link', { name: /Complex Sentence/ });
    expect(complexLink.getAttribute('href')).toBe('/grammar/sentence-structures/complex-sentence');

    expect(container.querySelectorAll('.spr-plan__wiki')).toHaveLength(2);
    expect(screen.getByText('Ghi âm 10 phút và tự nghe lại độ trôi chảy.')).toBeTruthy();
  });
});
