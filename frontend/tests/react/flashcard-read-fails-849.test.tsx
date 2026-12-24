// Mục 849 (D-1079) F-1: BOTH FlashcardStacksV2 (new) and flashcards.js (legacy)
// must show "Chưa đếm được" + keep open action usable when card_count is null/count_failed,
// and show the empty state ONLY when card_count is literally 0.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

import { FlashcardStacksV2 } from '@/components/learner/vocabulary/flashcard-stacks-v2';
// @ts-expect-error -- plain browser module without type declarations
import { mount as mountLegacyFlashcards } from '../../public/js/vocab-modules/flashcards.js';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'serif' }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => auth,
}));
vi.mock('@/lib/auth-api', () => ({
  getCurrentUser: vi.fn(async () => ({ id: 'u-1', flashcard_enabled: true })),
}));

const mockGetBrowserJson = vi.fn();
vi.mock('@/lib/browser-api', () => ({
  getBrowserJson: (...args: unknown[]) => mockGetBrowserJson(...args),
  postBrowserJsonAtWith: vi.fn(),
}));

const BASE = 'https://api.test';

function makeStacks(allCount: number | null, allFailed: boolean, manualCount: number | null = 2, manualFailed = false) {
  return {
    stacks: [
      { id: 'auto:due', name: 'Đến hạn hôm nay', type: 'auto', card_count: allCount, count_failed: allFailed },
      { id: 'auto:all_vocab', name: 'Tất cả từ vựng', type: 'auto', card_count: allCount, count_failed: allFailed },
      { id: 'auto:recent', name: 'Mới thêm gần đây', type: 'auto', card_count: allCount, count_failed: allFailed },
      { id: 'auto:needs_review', name: 'Cần ôn tập', type: 'auto', card_count: 0, count_failed: false },
      { id: 'st-1', name: 'Work', type: 'manual', card_count: manualCount, count_failed: manualFailed },
    ],
  };
}

describe('FlashcardStacksV2 F-1 read-failure handling (Mục 849)', () => {
  beforeEach(() => {
    mockGetBrowserJson.mockReset();
    Object.assign(window, { api: { delete: vi.fn() } });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as { api?: unknown }).api;
  });

  it('shows Chưa đếm được and keeps Ôn thẻ links openable when auto:all_vocab count fails', async () => {
    mockGetBrowserJson.mockResolvedValue(makeStacks(null, true, null, true));
    render(<FlashcardStacksV2 />);

    await waitFor(() => {
      expect(screen.getAllByText('Chưa đếm được').length).toBeGreaterThanOrEqual(4);
    });
    expect(screen.queryByText('Bạn chưa có thẻ nào')).toBeNull();
    expect(screen.getByText('Chưa đọc được số này. Tải lại trang để thử lại.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Ôn thẻ: Work' })).toBeTruthy();
  });

  it('still shows empty state when auto:all_vocab count is literally 0', async () => {
    mockGetBrowserJson.mockResolvedValue(makeStacks(0, false, 0, false));
    render(<FlashcardStacksV2 />);

    expect(await screen.findByText('Bạn chưa có thẻ nào')).toBeTruthy();
  });

  it('remains compatible with old numeric payloads without count_failed', async () => {
    mockGetBrowserJson.mockResolvedValue({
      stacks: [
        { id: 'auto:all_vocab', name: 'Tất cả từ vựng', type: 'auto', card_count: 5 },
      ],
    });
    render(<FlashcardStacksV2 />);

    expect(await screen.findByText('5 thẻ')).toBeTruthy();
    expect(screen.queryByText('Chưa đếm được')).toBeNull();
  });
});

describe('legacy flashcards.js F-1 read-failure handling (Mục 849)', () => {
  let container: HTMLElement;
  let handle: { unmount?: () => void } | undefined;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    Object.assign(window, {
      api: { base: BASE },
      getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } }),
    });
  });
  afterEach(() => {
    handle?.unmount?.();
    handle = undefined;
    container.remove();
    vi.unstubAllGlobals();
    delete (window as { api?: unknown }).api;
    delete (window as { getSupabase?: unknown }).getSupabase;
  });

  it('shows Chưa đếm được, hides empty state, and keeps cards enabled when count is null/failed', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === `${BASE}/auth/me`) return new Response(JSON.stringify({ flashcard_enabled: true }), { status: 200 });
      if (url === `${BASE}/api/flashcards/stacks`) return new Response(JSON.stringify(makeStacks(null, true, null, true)), { status: 200 });
      return new Response('{}', { status: 404 });
    }));
    handle = await mountLegacyFlashcards(container, { embedded: true });

    await waitFor(() => {
      expect(container.textContent).toContain('Chưa đếm được');
    });
    expect(container.textContent).not.toContain('Bạn chưa có thẻ flashcard nào.');
    expect(container.textContent).toContain('Chưa đọc được số này. Tải lại trang để thử lại.');
    const manualCard = container.querySelector('[data-stack-id="st-1"]');
    expect(manualCard?.classList.contains('disabled')).toBe(false);
  });

  it('shows empty state when auto:all_vocab count is literally 0', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === `${BASE}/auth/me`) return new Response(JSON.stringify({ flashcard_enabled: true }), { status: 200 });
      if (url === `${BASE}/api/flashcards/stacks`) return new Response(JSON.stringify(makeStacks(0, false, 0, false)), { status: 200 });
      return new Response('{}', { status: 404 });
    }));
    handle = await mountLegacyFlashcards(container, { embedded: true });

    await waitFor(() => {
      expect(container.textContent).toContain('Bạn chưa có thẻ flashcard nào.');
    });
  });
});
