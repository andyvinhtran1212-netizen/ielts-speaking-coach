import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingDetail } from '@/app/(authed-reading)/reading/reading-detail';
import { CAMBRIDGE_COHORT_DENIED_MESSAGE } from '@/components/cambridge-cohort-notice';

const state = vi.hoisted(() => ({
  user: { id: 'reading-learner-s024', email: 'learner@example.test' },
  params: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({ useSearchParams: () => state.params }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: state.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  state.params = new URLSearchParams();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('K-D52-S024: ReadingDetail empty/error/cambridge return links respect library and filters', () => {
  it('routes /reading/skill error and empty states to readingSkillReturnHref with active filters preserved', async () => {
    state.params = new URLSearchParams('from=skill&difficulty=intermediate&skill=inference');
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { getWith: vi.fn(async () => { throw Object.assign(new Error('Server error'), { status: 500 }); }) },
    });

    const errView = render(<ReadingDetail library="skill" slug="inference-topic" />);
    const errBack = await screen.findByRole('link', { name: 'Trở về thư viện Luyện theo dạng' });
    expect(errBack.getAttribute('href')).toBe('/reading/skill?difficulty=intermediate&skill=inference');
    errView.unmount();

    state.params = new URLSearchParams();
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { getWith: vi.fn(async () => { throw Object.assign(new Error('Not found'), { status: 404 }); }) },
    });
    render(<ReadingDetail library="skill" slug="missing-skill-article" />);
    const emptyBack = await screen.findByRole('link', { name: 'Trở về thư viện Luyện theo dạng' });
    expect(emptyBack.getAttribute('href')).toBe('/reading/skill');
  });

  it('routes /reading/skill Cambridge 403 notice back link to readingSkillReturnHref', async () => {
    state.params = new URLSearchParams('from=skill&skill=detail');
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: vi.fn(async () => {
          throw Object.assign(new Error(CAMBRIDGE_COHORT_DENIED_MESSAGE), {
            status: 403,
            detail: CAMBRIDGE_COHORT_DENIED_MESSAGE,
          });
        }),
      },
    });

    render(<ReadingDetail library="skill" slug="cambridge-19-test-1-p1" />);
    await screen.findByRole('heading', { name: 'Đề này chưa mở cho bạn' });
    expect(screen.getByRole('link', { name: 'Trở về thư viện Luyện theo dạng' }).getAttribute('href')).toBe('/reading/skill?skill=detail');
  });

  it('routes /reading/vocab empty and error states directly to readingVocabReturnHref instead of /reading', async () => {
    state.params = new URLSearchParams('from=vocab&difficulty=foundation&tag=society');
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { getWith: vi.fn(async () => { throw Object.assign(new Error('Not found'), { status: 404 }); }) },
    });

    const emptyView = render(<ReadingDetail library="vocab" slug="missing-vocab-article" />);
    const emptyBack = await screen.findByRole('link', { name: 'Trở về thư viện Vocab Reading' });
    expect(emptyBack.getAttribute('href')).toBe('/reading/vocab?difficulty=foundation&tag=society');
    emptyView.unmount();

    state.params = new URLSearchParams();
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { getWith: vi.fn(async () => { throw Object.assign(new Error('Denied'), { status: 403 }); }) },
    });
    render(<ReadingDetail library="vocab" slug="vocab-article" />);
    const deniedBack = await screen.findByRole('link', { name: 'Trở về thư viện Vocab Reading' });
    expect(deniedBack.getAttribute('href')).toBe('/reading/vocab');
  });
});
