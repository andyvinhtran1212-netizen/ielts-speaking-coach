import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SpeakingShell } from '@/app/(authed-speaking)/speaking/page-shell';
import { SpeakingBehavior } from '@/app/(authed-speaking)/speaking/speaking-behavior';

const state = vi.hoisted(() => ({
  user: { id: '550e8400-e29b-41d4-a716-446655440000' },
  getCalls: [] as string[],
  me: {} as Record<string, unknown>,
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: state.user }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

beforeEach(() => {
  state.getCalls = [];
  state.me = {};
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/speaking');
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (path: string) => {
        state.getCalls.push(path);
        if (path === '/auth/me') {
          return {
            id: state.user.id,
            display_name: 'Lan Anh',
            permissions: ['practice_single'],
            d1_enabled: true,
            d3_enabled: true,
            flashcard_enabled: true,
            ...state.me,
          };
        }
        return {};
      }),
      post: vi.fn(async () => ({})),
    },
  });
});

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('K-D52-S089: Speaking omits dead mtab/flag containers while keeping mode permission gating', () => {
  it('applies mode permissions without mtab, exercises, or flashcards DOM hooks or badge fetches', async () => {
    const { container } = render(<><SpeakingShell /><SpeakingBehavior /></>);

    await waitFor(() => {
      expect(container.querySelector('.perm-locked-dashboard-banner')).not.toBeNull();
    });

    expect(container.querySelector('#greeting-name')?.textContent).toBe('Anh');
    expect(container.querySelector('[id^="mtab-"], #exercises-link-container, #flashcards-link-container, #flashcards-tab-sub')).toBeNull();
    expect(container.textContent).not.toContain('Bài tập từ vựng ngắn');
    expect(container.textContent).not.toContain('Ôn từ vựng theo lịch tự động');
    expect(state.getCalls).not.toContain('/api/flashcards/due/count');

    expect(container.querySelector('.mode-card[data-mode="practice"]')?.getAttribute('aria-disabled')).toBeNull();
    expect(container.querySelector('.mode-card[data-mode="partbpart"]')?.getAttribute('aria-disabled')).toBe('true');
    expect(container.querySelector('.mode-card[data-mode="fulltest"]')?.getAttribute('aria-disabled')).toBe('true');

    expect(container.querySelector('#tab-practice .perm-locked-banner')).toBeNull();
    expect(container.querySelector('#tab-partbpart .perm-locked-banner')).not.toBeNull();
    expect(container.querySelector('#tab-fulltest .perm-locked-banner')).not.toBeNull();
  });

  it('unread permissions show the reload line, with no package or purchase wording (859)', async () => {
    state.me = { permissions: [], permissions_unavailable: true };
    const { container } = render(<><SpeakingShell /><SpeakingBehavior /></>);
    await waitFor(() => {
      expect(container.querySelector('.perm-locked-dashboard-banner')?.textContent).toBe('Chưa đọc được quyền của bạn. Tải lại trang để thử lại.');
    });
    expect(container.querySelector('#tab-fulltest .perm-locked-banner')?.textContent).toBe('Chưa đọc được quyền của bạn. Tải lại trang để thử lại.');
    expect(container.querySelector('.mode-card[data-mode="fulltest"]')?.getAttribute('aria-disabled')).toBe('true');
  });
});
