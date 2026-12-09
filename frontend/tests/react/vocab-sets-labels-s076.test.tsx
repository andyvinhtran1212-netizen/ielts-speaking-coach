import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-vs-1' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));

import { AdminVocabularySetList } from '@/app/(authed-admin)/(vocab)/admin/vocab/sets/sets-console';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-VOCAB-SETS-LABELS — localized AdminVocabularySetList back link', () => {
  it('renders localized back link to /admin/vocab without Vocabulary workspace copy', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async () => ({
          sets: [
            {
              id: 'set-1',
              title: 'Bộ từ IELTS C1',
              status: 'published',
              published_revision: 1,
              library: true,
              course_ids: [],
              cohort_ids: [],
              card_ids: ['c-1'],
            },
          ],
          courses: [],
          cohorts: [],
          sessions: [],
        })),
      },
    });

    render(<AdminVocabularySetList />);

    const backLink = await screen.findByRole('link', { name: '← Không gian Từ vựng' });
    expect(backLink.getAttribute('href')).toBe('/admin/vocab');
    expect(await screen.findByText('Bộ từ IELTS C1')).toBeTruthy();
    expect(screen.queryByText(/Vocabulary workspace/)).toBeNull();
  });
});
