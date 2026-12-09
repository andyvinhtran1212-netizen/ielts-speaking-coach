import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({
  status: 'signed-in' as const,
  user: { id: 'learner-s053', email: null },
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: vi.fn(async () => ({ id: 'learner-s053', vocab_curated_enabled: true })),
}));

import { VocabUnitLesson } from '@/app/(authed-vocab-curated)/vocabulary/learn/[unitSlug]/vocab-unit-lesson';

function unitFixture(slug = 'mitigate') {
  return {
    unit_slug: slug,
    display_headword: slug,
    target_level: 'Band 7+',
    title_vi: 'Giảm nhẹ tác động',
    learning_goal_vi: 'Dùng đúng mitigate trong Writing và Speaking',
    content: {
      meaning_vi: 'Làm dịu bớt mức độ nghiêm trọng',
      construction: 'mitigate + danh từ trừu tượng',
      usage_vi: 'Thường đi với problem, impact, risk.',
      memory_hook_vi: 'Nghĩ đến mild + gate: mở cổng cho nhẹ bớt.',
    },
    tasks: [],
    sources: [{ title: 'Cambridge Dictionary', url: 'https://dictionary.cambridge.org' }],
  };
}

beforeEach(() => {
  window.history.replaceState(null, '', '/vocabulary/learn/mitigate');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as any).api;
});

describe('K-D52-S053 /vocabulary/learn/[unitSlug] end-of-lesson navigation', () => {
  it('renders Về danh sách, Kho từ vựng, and next pathway unit CTA above Nguồn biên tập', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (path: string) => {
          if (path === '/api/vocabulary/units/mitigate') return unitFixture('mitigate');
          if (path === '/api/vocabulary/pathways') {
            return {
              pathways: [
                {
                  id: 'p1',
                  pathway_slug: 'environment',
                  title_vi: 'Môi trường',
                  units: [
                    { sequence: 1, unit: { unit_slug: 'mitigate', title_vi: 'Giảm nhẹ tác động' } },
                    { sequence: 2, unit: { unit_slug: 'alleviate-risk', title_vi: 'Xoa dịu rủi ro' } },
                  ],
                },
              ],
            };
          }
          if (path === '/api/me/vocabulary/today') return { recommendations: [], due: [], discover: [] };
          throw new Error(`Unexpected path ${path}`);
        }),
      },
    });

    const view = render(<VocabUnitLesson unitSlug="mitigate" />);

    expect(await screen.findByText('Tiếp tục lộ trình học từ')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Về danh sách' }).getAttribute('href')).toBe('/vocabulary/learn');
    expect(screen.getByRole('link', { name: 'Kho từ vựng' }).getAttribute('href')).toBe('/vocabulary/hub');
    expect(screen.getByRole('link', { name: /Bài kế: Xoa dịu rủi ro/ }).getAttribute('href')).toBe('/vocabulary/learn/alleviate-risk');
    expect(screen.getByText('Nguồn biên tập')).toBeTruthy();
    expect(view.container.textContent).not.toContain('Vocab Curated');
    expect(view.container.textContent).not.toContain('Reference Wiki');
  });

  it('falls back gracefully to Về danh sách and Luyện tiếp ở Kho từ vựng when no next unit is available', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (path: string) => {
          if (path === '/api/vocabulary/units/mitigate') return unitFixture('mitigate');
          throw new Error('optional pathways unavailable');
        }),
      },
    });

    render(<VocabUnitLesson unitSlug="mitigate" />);

    expect(await screen.findByText('Hoàn thành bài học này')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Về danh sách' }).getAttribute('href')).toBe('/vocabulary/learn');
    expect(screen.getByRole('link', { name: /Luyện tiếp ở Kho từ vựng/ }).getAttribute('href')).toBe('/vocabulary/hub');
  });

  it('preserves ?recommendation= query id on the next-unit link when queued from today.recommendations', async () => {
    const recId = '11111111-1111-4111-8111-111111111111';
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async (path: string) => {
          if (path === '/api/vocabulary/units/mitigate') return unitFixture('mitigate');
          if (path === '/api/vocabulary/pathways') return { pathways: [] };
          if (path === '/api/me/vocabulary/today') {
            return {
              recommendations: [
                {
                  id: recId,
                  unit: { unit_slug: 'alleviate-risk', title_vi: 'Xoa dịu rủi ro' },
                },
              ],
              due: [],
              discover: [],
            };
          }
          throw new Error(`Unexpected path ${path}`);
        }),
      },
    });

    render(<VocabUnitLesson unitSlug="mitigate" />);

    const nextLink = await screen.findByRole('link', { name: /Bài kế: Xoa dịu rủi ro/ });
    expect(nextLink.getAttribute('href')).toBe(`/vocabulary/learn/alleviate-risk?recommendation=${recId}`);
  });
});
