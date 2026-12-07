import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { HomeBehavior } from '@/app/(authed-home)/home/home-behavior';
import { HomeShell } from '@/app/(authed-home)/home/page-shell';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-streak-test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  window.history.replaceState(null, '', '/home');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('renders Speaking and Writing hero stats without the old streak box on /home', async () => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        if (path === '/api/student/home-summary') {
          return {
            student: { name: 'Minh Anh' },
            streak: { current_days: 7 },
            totals: { speaking_sessions: 5, writing_essays: 3 },
            skills: {
              writing: { status: 'coming_soon' },
              speaking: { status: 'coming_soon' },
              grammar: { status: 'coming_soon' },
              vocabulary: { status: 'coming_soon' },
              reading: { status: 'coming_soon' },
              listening: { status: 'coming_soon' },
            },
          };
        }
        if (path === '/api/student/permissions') return { writing: true };
        return {};
      }),
    },
  });

  const { container } = render(
    <>
      <HomeShell />
      <HomeBehavior />
    </>,
  );

  expect(container.querySelector('#hero-sessions .value-num')?.classList.contains('is-loading')).toBe(true);
  expect(container.querySelector('#hero-essays .value-num')?.classList.contains('is-loading')).toBe(true);

  await waitFor(() => {
    expect(container.querySelector('#hero-sessions .value-num')?.textContent).toBe('5');
  });
  expect(container.querySelector('#hero-sessions .value-num')?.classList.contains('is-loading')).toBe(false);
  expect(container.querySelector('#hero-essays .value-num')?.textContent).toBe('3');
  expect(container.querySelector('#hero-essays .value-num')?.classList.contains('is-loading')).toBe(false);
  expect(container.querySelector('#hero-streak')).toBeNull();
  expect(screen.queryByText(/^Streak$/i)).toBeNull();
  expect(screen.queryByText(/chuỗi ngày/i)).toBeNull();
});
