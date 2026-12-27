// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const routerMock = { push: vi.fn(), replace: vi.fn() };
vi.mock('next/navigation', () => ({
  useRouter: () => routerMock,
}));

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: 'av2-sans' }),
  Source_Serif_4: () => ({ variable: 'av2-serif' }),
}));

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'u-1', email: 'learner@example.com' } }),
}));

vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <>{children}</>,
  useLearnerMe: () => ({ status: 'ready', me: { role: 'student' } }),
}));

import { AccountPage } from '@/app/(authed-v2-account)/account/account-page';
import { TodayV2 } from '@/app/(authed-home)/home/today-v2';
import { SkillHub } from '@/components/learner/skill-hub/skill-hub';

afterEach(() => {
  cleanup();
  delete (window as unknown as { api?: unknown }).api;
  vi.clearAllMocks();
});

describe('CREDIT-BALANCE-BY-SKILL-1 (D-311)', () => {
  it('Writing hub shows out-of-credits (not 120) when metered skill_total is 0', async () => {
    (window as unknown as { api: { get: (path: string) => Promise<unknown> } }).api = {
      get: async () => ({
        skill: 'writing',
        credits: { total: 120, skill_total: 0, metering: 'metered' },
        resume: [],
        starter: null,
        suggestions: [],
        catalog: [],
        catalog_href: '/writing/dashboard?view=all&tab=prompt-bank',
        history: [],
        history_href: '/writing/dashboard?view=all',
        access: { blocked: false },
        degraded: [],
      }),
    };
    render(<SkillHub skill="writing" accountId="u-1" />);
    expect(await screen.findByText(/Bạn đã hết lượt chấm AI/i)).toBeTruthy();
    expect(screen.queryByText(/Lượt chấm AI còn lại:\s*120/)).toBeNull();
  });

  it('Writing hub with not_metered and skill_total 0 shows no out-of-credits warning', async () => {
    (window as unknown as { api: { get: (path: string) => Promise<unknown> } }).api = {
      get: async () => ({
        skill: 'writing',
        credits: { total: 120, skill_total: 0, metering: 'not_metered' },
        resume: [],
        starter: null,
        suggestions: [],
        catalog: [{ group: 'task2', label: 'Task 2', count: 3, done: null, href: '/writing/dashboard?tab=prompt-bank' }],
        catalog_href: '/writing/dashboard?view=all&tab=prompt-bank',
        history: [],
        history_href: '/writing/dashboard?view=all',
        access: { blocked: false },
        degraded: [],
      }),
    };
    render(<SkillHub skill="writing" accountId="u-1" />);
    expect(await screen.findByText(/không trừ lượt chấm AI/i)).toBeTruthy();
    expect(screen.queryByText(/hết lượt/i)).toBeNull();
  });

  it('Today credit card labels single skill and multi-skill balances', async () => {
    const base = {
      student: { name: 'An' },
      state: 'learning',
      access: [],
      orders_open: [],
      assigned: [],
      resume: [],
      new_results: [],
      degraded: [],
    };
    (window as unknown as { api: { getWith: (path: string) => Promise<unknown> } }).api = {
      getWith: async () => ({
        ...base,
        credits: { total: 120, by_kind: { online: 120 }, by_skill: { writing: 0, speaking: 120 }, skill_total: 120 },
      }),
    };
    const { unmount } = render(<TodayV2 accountId="u-1" />);
    expect(await screen.findByText('120 lượt Speaking')).toBeTruthy();
    unmount();

    (window as unknown as { api: { getWith: (path: string) => Promise<unknown> } }).api = {
      getWith: async () => ({
        ...base,
        credits: { total: 120, by_kind: { online: 120 }, by_skill: { writing: 50, speaking: 70 }, skill_total: null },
      }),
    };
    render(<TodayV2 accountId="u-1" />);
    expect(await screen.findByText('120 lượt (tổng)')).toBeTruthy();
  });

  it('/account shows "Writing: N · Speaking: M" only when per-skill balances differ', async () => {
    (window as unknown as { api: { getWith: (path: string) => Promise<unknown> } }).api = {
      getWith: async (path: string) => {
        if (path.startsWith('/api/account/deletion-request')) return { status: 'none' };
        if (path.startsWith('/api/me/credits')) return { balance: 120, items: [], next_cursor: null };
        if (path.startsWith('/api/me/courses')) {
          return {
            items: [],
            credits: { total: 120, by_kind: { online: 120, class: 0 }, by_skill: { writing: 30, speaking: 90 } },
          };
        }
        return {};
      },
    };
    const { unmount } = render(<AccountPage />);
    expect(await screen.findByText('Writing: 30 · Speaking: 90')).toBeTruthy();
    unmount();

    (window as unknown as { api: { getWith: (path: string) => Promise<unknown> } }).api = {
      getWith: async (path: string) => {
        if (path.startsWith('/api/account/deletion-request')) return { status: 'none' };
        if (path.startsWith('/api/me/credits')) return { balance: 80, items: [], next_cursor: null };
        if (path.startsWith('/api/me/courses')) {
          return {
            items: [],
            credits: { total: 80, by_kind: { online: 80, class: 0 }, by_skill: { writing: 80, speaking: 80 } },
          };
        }
        return {};
      },
    };
    render(<AccountPage />);
    expect(await screen.findByText('80')).toBeTruthy();
    expect(screen.queryByText(/Writing: 80 · Speaking: 80/)).toBeNull();
  });
});
