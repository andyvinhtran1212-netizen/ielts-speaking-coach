// Item 479 (WR-PENDING-FULLBLEED-1): the v2 waiting screen keeps the way back to the class.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('next/dynamic', async () => {
  const { lazy, Suspense } = await import('react');
  return {
    default: (loader: () => Promise<any>) => {
      const Lazy = lazy(async () => {
        const mod = await loader();
        return { default: mod.default ?? mod };
      });
      return (props: any) => <Suspense fallback={null}><Lazy {...props} /></Suspense>;
    },
  };
});
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-479' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'on', accountId: 'learner-479' }),
}));

import { WritingResultBehavior } from '@/app/(authed-writing-result)/writing/result/writing-result-behavior';

function mount(query: string, status: string) {
  nav.params = new URLSearchParams(query);
  const get = vi.fn(async (path: string) => {
    if (path === '/api/writing/my-essays/essay-479') {
      return { essay: { id: 'essay-479', status, review_mode: null, task_type: 'task2', created_at: '2026-12-22T03:00:00Z' }, feedback: null };
    }
    return {};
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post: vi.fn(), postWith: vi.fn() } });
  render(<WritingResultBehavior />);
}

beforeEach(() => {
  Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches: false }) });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('v2 waiting screen, back link', () => {
  it.each(['pending', 'grading', 'graded', 'reviewed'])('%s, opened from the class: back to "Lớp học của tôi"', async (status) => {
    mount('id=essay-479&from=my-class', status);
    expect(await screen.findByRole('list', { name: 'Tiến trình bài viết' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Lớp học của tôi' }).getAttribute('href')).toBe('/course/assigned');
    expect(screen.queryByRole('link', { name: 'Quay lại' })).toBeNull();
  });

  it('opened from anywhere else: back to the Writing dashboard', async () => {
    mount('id=essay-479', 'graded');
    expect((await screen.findByRole('link', { name: 'Quay lại' })).getAttribute('href')).toBe('/writing/dashboard');
    expect(screen.queryByRole('link', { name: 'Lớp học của tôi' })).toBeNull();
  });
});
