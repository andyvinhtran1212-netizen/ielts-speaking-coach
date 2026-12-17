import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FlashcardStudyPlayer } from '@/app/(flashcard-study)/vocabulary/flashcards/study/flashcard-study-player';

const scope = vi.hoisted(() => ({ user: { id: 'learner-s019' } as { id: string } | null, status: 'signed-in' }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: scope.status, user: scope.user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function setFlag(on: boolean) {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: on ? ['drill'] : [] };
}

function openStack(stack: string) {
  const location = {
    href: `https://app.invalid/vocabulary/flashcards/study?stack=${encodeURIComponent(stack)}`,
    assign: vi.fn(),
    replace: vi.fn(),
    pathname: '/vocabulary/flashcards/study',
    search: `?stack=${encodeURIComponent(stack)}`,
  };
  vi.stubGlobal('location', location);
}

beforeEach(() => {
  scope.user = { id: 'learner-s019' };
  scope.status = 'signed-in';
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('/api/vocabulary/categories/')) {
      return new Response(JSON.stringify({ category: 'environment', cards: [] }), { status: 200 });
    }
    if (url.includes('/api/vocabulary/exam/')) {
      return new Response(JSON.stringify({ list: 'awl-sublist-1', title: 'AWL Sublist 1', cards: [] }), { status: 200 });
    }
    if (url.includes('/api/flashcards/stacks/')) {
      return new Response(JSON.stringify({ stack_id: 'auto:due', cards: [] }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  }));
  Object.assign(window, {
    getSupabase: () => ({
      auth: {
        getSession: async () => ({
          data: { session: scope.user ? { access_token: 'tok-s019', user: { id: scope.user.id } } : null },
        }),
      },
    }),
    api: { base: 'https://synthetic.invalid' },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
});

describe.each([false, true])('flashcard study empty state returnHref (drill flag=%s)', (drillOn) => {
  it.each([
    { stack: 'examlist:awl-sublist-1', expectedHref: '/vocabulary/exam' },
    { stack: 'wiki:environment', expectedHref: '/vocabulary?cat=environment' },
    { stack: 'auto:due', expectedHref: '/vocabulary/flashcards' },
  ])('points empty state link for $stack to $expectedHref', async ({ stack, expectedHref }) => {
    setFlag(drillOn);
    openStack(stack);
    render(<FlashcardStudyPlayer />);

    await screen.findByText('Chưa có thẻ để học');
    const link = await screen.findByRole('link', { name: 'Chọn bộ khác' });
    expect(link.getAttribute('href')).toBe(expectedHref);
    expect(screen.queryByRole('link', { name: 'Chọn stack khác' })).toBeNull();
  });
});
