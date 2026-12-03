// PUBLICSITE-0059 FR-021 (G05-T21 / PR #2822): real AuthProvider late runtime bridge recovery & focus preservation.
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode } & Record<string, unknown>) => (
    <a href={href} {...props}>{children}</a>
  ),
}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

import { HomeFrame } from '@/app/(marketing)/home-frame';
import { HomeHeroActions } from '@/app/(marketing)/home-hero-actions';
import { PublicTopNav } from '@/components/ui/shell/public-top-nav';
import { loadTrialEntry } from '@/lib/trial-entry-model.mjs';

const OPEN_CONFIG = {
  writing: { open: true, reason: null, per_user_daily: { task1: 2, task2: 3 } },
  speaking: { open: true, reason: null, per_user_daily: { part2: 4 } },
};

async function flushMicrotasks() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

describe('PR #2822 — late runtime bridge recovery and focus retention', () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    Reflect.deleteProperty(window, 'api');
    Reflect.deleteProperty(window, 'getSupabase');
    window.sessionStorage.clear();
  });

  it('reconciles a persisted ineligible session when aver:supabase-runtime-ready arrives after >10s timeout', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];

    render(
      <HomeFrame>
        <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
      </HomeFrame>,
    );

    // Advance past AuthProvider's 10s SUPABASE_READY_TIMEOUT_MS without runtime bridge.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });
    expect(calls).toEqual([]);
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();

    // Runtime bridge arrives late (>10s) with a persisted ineligible session.
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => ({
            data: { session: { user: { id: 'u-late', email: 'late@test.example' }, access_token: 'tok-late' } },
          })),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
        },
      }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: async (path: string) => {
          calls.push(path);
          if (path === '/api/trial/public-config') return OPEN_CONFIG;
          if (path === '/api/trial/status') return { open: true, eligible: false };
          throw new Error(`unexpected ${path}`);
        },
      },
    });

    await act(async () => {
      window.dispatchEvent(new Event('aver:supabase-runtime-ready'));
    });
    await flushMicrotasks();

    expect(calls).toContain('/api/trial/status');
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Chấm thử' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Đọc thử Thư viện miễn phí' })).toBeTruthy();
  });

  it('still surfaces the guest trial CTA when aver:supabase-runtime-ready arrives late with no persisted session', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];

    render(
      <HomeFrame>
        <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
      </HomeFrame>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => ({ data: { session: null } })),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
        },
      }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: async (path: string) => {
          calls.push(path);
          if (path === '/api/trial/public-config') return OPEN_CONFIG;
          throw new Error(`unexpected ${path}`);
        },
      },
    });

    await act(async () => {
      window.dispatchEvent(new Event('aver:supabase-runtime-ready'));
    });
    await flushMicrotasks();

    expect(calls).toEqual(['/api/trial/public-config']);
    expect(screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeTruthy();
  });

  it('preserves keyboard focus on the hero Library CTA when trial opens (false -> true)', async () => {
    let resolveConfig!: (value: unknown) => void;
    const configPromise = new Promise((res) => { resolveConfig = res; });

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => ({ data: { session: null } })),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
        },
      }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: async (path: string) => {
          if (path === '/api/trial/public-config') return configPromise;
          throw new Error(`unexpected ${path}`);
        },
      },
    });

    render(
      <HomeFrame>
        <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
      </HomeFrame>,
    );
    await flushMicrotasks();

    const libraryBefore = screen.getByRole('link', { name: 'Đọc thử Thư viện miễn phí' });
    libraryBefore.focus();
    expect(document.activeElement).toBe(libraryBefore);

    await act(async () => {
      resolveConfig(OPEN_CONFIG);
      await Promise.resolve();
    });
    await flushMicrotasks();

    expect(screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeTruthy();
    const libraryAfter = screen.getByRole('link', { name: 'Đọc thử Thư viện' });
    expect(libraryAfter).toBe(libraryBefore);
    expect(document.activeElement).toBe(libraryAfter);
  });

  it('restores focus to the phone-menu trigger when mobileExtraItem disappears while focused, without stealing focus otherwise', () => {
    const view = render(
      <PublicTopNav mobileExtraItem={{ label: 'Chấm thử', href: '/trial/writing' }} />,
    );

    const trigger = document.querySelector('[data-menu-trigger]') as HTMLButtonElement;
    fireEvent.click(trigger);

    const extraLink = screen.getByRole('link', { name: 'Chấm thử' });
    extraLink.focus();
    expect(document.activeElement).toBe(extraLink);

    view.rerender(<PublicTopNav mobileExtraItem={undefined} />);
    expect(screen.queryByRole('link', { name: 'Chấm thử' })).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // If focus is elsewhere (e.g. menu CTA) when mobileExtraItem disappears, keep focus there.
    view.rerender(<PublicTopNav mobileExtraItem={{ label: 'Chấm thử', href: '/trial/writing' }} />);
    const menuLinks = screen.getAllByRole('link', { name: 'Xem các khoá' });
    const ctaLink = menuLinks[menuLinks.length - 1];
    ctaLink.focus();
    expect(document.activeElement).toBe(ctaLink);

    view.rerender(<PublicTopNav mobileExtraItem={undefined} />);
    expect(document.activeElement).toBe(ctaLink);
  });

  it('emits zero trial requests while deferred late getSession() is pending, then loads status on settlement', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    let resolveSession!: (val: unknown) => void;
    const deferredSession = new Promise((res) => { resolveSession = res; });

    render(
      <HomeFrame>
        <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
      </HomeFrame>,
    );

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_500);
    });
    expect(calls).toEqual([]);

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(() => deferredSession),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
        },
      }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: async (path: string) => {
          calls.push(path);
          if (path === '/api/trial/public-config') return OPEN_CONFIG;
          if (path === '/api/trial/status') return { open: true, eligible: false };
          throw new Error(`unexpected ${path}`);
        },
      },
    });

    await act(async () => {
      window.dispatchEvent(new Event('aver:supabase-runtime-ready'));
    });
    await flushMicrotasks();

    // Critical: no guest public-config call or guest CTA while getSession() is still pending.
    expect(calls).toEqual([]);
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();

    await act(async () => {
      resolveSession({
        data: { session: { user: { id: 'u-deferred', email: 'def@test.example' }, access_token: 'tok-def' } },
      });
    });
    await flushMicrotasks();

    expect(calls).toEqual(['/api/trial/public-config', '/api/trial/status']);
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
  });

  it('re-reads /api/trial/status on persisted pageshow even when the same user remains signed in', async () => {
    let eligible = true;
    const calls: string[] = [];

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => ({
            data: { session: { user: { id: 'u-bfcache', email: 'bf@test.example' }, access_token: 'tok-bf' } },
          })),
          onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
        },
      }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: async (path: string) => {
          calls.push(path);
          if (path === '/api/trial/public-config') return OPEN_CONFIG;
          if (path === '/api/trial/status') return { open: true, eligible };
          throw new Error(`unexpected ${path}`);
        },
      },
    });

    render(
      <HomeFrame>
        <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
      </HomeFrame>,
    );
    await flushMicrotasks();
    await flushMicrotasks();
    expect(screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeTruthy();

    eligible = false;
    calls.length = 0;

    await act(async () => {
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
    });
    await flushMicrotasks();
    await flushMicrotasks();

    expect(calls).toEqual(['/api/trial/public-config', '/api/trial/status']);
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
  });

  it('forwards structured 401 session_displaced on /api/trial/status through real api.js while keeping generic 401 paused', async () => {
    await import('@/public/js/api.js');
    const displacedEvents: Event[] = [];
    const onDisplaced = (e: Event) => { e.preventDefault(); displacedEvents.push(e); };
    window.addEventListener('aver:session-displaced', onDisplaced);

    (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: { getSession: async () => ({ data: { session: { access_token: 'tok-status' } } }) },
      }),
    });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify(OPEN_CONFIG), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: 'Invalid token' }), { status: 401, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify(OPEN_CONFIG), { status: 200, headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ detail: { error_code: 'session_displaced', displaced_at: '2026-12-03T10:00:00Z' } }), { status: 401, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    try {
      const genericOut = await loadTrialEntry((window as any).api, true);
      expect(genericOut.view).toBe('paused');
      expect(displacedEvents).toHaveLength(0);

      const displacedOut = await loadTrialEntry((window as any).api, true);
      expect(displacedOut.view).toBe('paused');
      expect(displacedEvents).toHaveLength(1);
    } finally {
      window.removeEventListener('aver:session-displaced', onDisplaced);
      vi.unstubAllGlobals();
      delete (window as any).__AVER_RUNTIME_CONFIG__;
    }
  });
});
