import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

import { AdminAccessCodesPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-access-codes-panel';
import { FlashcardStacksV2 } from '@/components/learner/vocabulary/flashcard-stacks-v2';
// @ts-expect-error -- plain browser module without type declarations
import { mount } from '../../public/js/vocab-modules/flashcards.js';

const mockGetBrowserJson = vi.hoisted(() => vi.fn());
const mockGetCurrentUser = vi.hoisted(() => vi.fn());

const mockAuth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u1', email: 'u1@example.test', flashcard_enabled: true } }));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/vocabulary/flashcards',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/lib/browser-api', () => ({
  getBrowserJson: (...args: unknown[]) => mockGetBrowserJson(...args),
  postBrowserJsonAtWith: vi.fn(),
}));
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: (...args: unknown[]) => mockGetCurrentUser(...args),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => mockAuth,
}));

beforeEach(() => {
  mockGetBrowserJson.mockReset();
  mockGetCurrentUser.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

describe('mục 859 Phần E: UI renders read failures truthfully', () => {
  it('AdminAccessCodesPanel distinguishes failed quota/cohort lookups from genuine 0/empty', async () => {
    mockGetBrowserJson.mockImplementation(async (path: string) => {
      if (path === '/admin/access-codes') {
        return [
          {
            id: 'c1',
            code: 'FAIL-CODE',
            code_type: 'direct',
            is_used: true,
            is_revoked: false,
            is_active: true,
            cohort_id: 'co1',
            cohort_name: null,
            cohort_lookup_failed: true,
            assigned_user_count: 2,
            assigned_users: [
              {
                user_id: 'u_fail',
                email: 'fail@example.test',
                quota: { used: null, limit: 5, remaining: null, limit_type: 'per_user_via_code' },
              },
              {
                user_id: 'u_zero',
                email: 'zero@example.test',
                quota: { used: 0, limit: 5, remaining: 5, limit_type: 'per_user_via_code' },
              },
            ],
          },
        ];
      }
      return [];
    });

    render(<AdminAccessCodesPanel profileId="admin-1" cohorts={[]} cohortsError="" expiringDays={7} />);
    expect(await screen.findByText('⚠ Chưa đọc được lớp')).toBeTruthy();
    expect(screen.getByText('Chưa đọc được')).toBeTruthy();
    expect(screen.getByText('0/5 · còn 5')).toBeTruthy();
  });

  it('FlashcardStacksV2 renders Chưa đọc được số thẻ when card_count is null', async () => {
    mockGetCurrentUser.mockResolvedValue({ flashcard_enabled: true });
    mockGetBrowserJson.mockImplementation(async (path: string) => {
      if (path === '/api/flashcards/stacks') {
        return {
          stacks: [
            { id: 'auto:all_vocab', name: 'Tất cả từ vựng', type: 'auto', card_count: null },
            { id: 'auto:due', name: 'Đến hạn hôm nay', type: 'auto', card_count: 0 },
          ],
        };
      }
      return {};
    });

    render(<FlashcardStacksV2 />);
    expect(await screen.findByText('Chưa đọc được số thẻ')).toBeTruthy();
    expect(screen.getByText('Chưa có thẻ nào')).toBeTruthy();
    expect(screen.queryByText('Bạn chưa có thẻ nào')).toBeNull();
  });

  it('legacy flashcards.js does not show empty state when auto:all_vocab card_count is null', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    Object.assign(window, {
      api: { base: 'https://api.test' },
      getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } }),
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'https://api.test/auth/me') {
        return new Response(JSON.stringify({ flashcard_enabled: true }), { status: 200 });
      }
      if (url === 'https://api.test/api/flashcards/stacks') {
        return new Response(JSON.stringify({
          stacks: [{ id: 'auto:all_vocab', name: 'Tất cả từ vựng', type: 'auto', card_count: null }],
        }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }));

    const handle = await mount(container, { embedded: true });
    try {
      await waitFor(() => expect(container.textContent).toContain('Chưa đọc được số thẻ'));
      expect(container.textContent).not.toContain('Bạn chưa có thẻ flashcard nào.');
    } finally {
      handle?.unmount?.();
      container.remove();
    }
  });
});
