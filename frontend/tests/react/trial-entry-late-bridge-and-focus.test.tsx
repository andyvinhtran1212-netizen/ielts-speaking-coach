// PUBLICSITE-0059 FR-021 (G05-T21 / PR #2822): real AuthProvider late runtime bridge recovery & focus preservation.
import { Activity, type ReactNode } from 'react';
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

  it('aborts Account A in-flight /api/trial/status on switch to Account B so a late 401 session_displaced never signs out Account B', async () => {
    vi.resetModules();
    (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
    await import('@/public/js/api.js');
    let authListener: ((event: string, session: unknown) => void) | null = null;
    let activeToken = 'tok-a';
    const signOutSpy = vi.fn(async () => ({ error: null }));
    const displacedEvents: Event[] = [];
    const onDisplaced = (e: Event) => { displacedEvents.push(e); };
    window.addEventListener('aver:session-displaced', onDisplaced);

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => ({
            data: { session: { user: { id: 'u-a', email: 'a@test.example' }, access_token: activeToken } },
          })),
          onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
            authListener = cb;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
          signOut: signOutSpy,
        },
      }),
    });

    let resolveStatusA!: (resp: Response) => void;
    let signalA: AbortSignal | undefined;
    let statusCalls = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/api/trial/public-config')) {
        return Promise.resolve(new Response(JSON.stringify(OPEN_CONFIG), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }));
      }
      if (url.endsWith('/api/trial/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          signalA = init?.signal;
          return new Promise<Response>((res) => { resolveStatusA = res; });
        }
        return Promise.resolve(new Response(JSON.stringify({ open: true, eligible: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }));
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      render(
        <HomeFrame>
          <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        </HomeFrame>,
      );
      await flushMicrotasks();
      expect(statusCalls).toBe(1);

      // User signs in as Account B while Account A's /api/trial/status is still in flight.
      activeToken = 'tok-b';
      await act(async () => {
        authListener?.('SIGNED_IN', {
          user: { id: 'u-b', email: 'b@test.example' },
          access_token: 'tok-b',
        });
      });
      await flushMicrotasks();
      expect(signalA?.aborted).toBe(true);
      expect(statusCalls).toBe(2);

      // Account A's stale 401 session_displaced resolves late; it must never displace Account B.
      await act(async () => {
        resolveStatusA(new Response(
          JSON.stringify({ detail: { error_code: 'session_displaced', displaced_at: '2026-12-03T10:00:00Z' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ));
      });
      await flushMicrotasks();

      expect(displacedEvents).toHaveLength(0);
      expect(signOutSpy).not.toHaveBeenCalled();
      expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    } finally {
      window.removeEventListener('aver:session-displaced', onDisplaced);
      vi.unstubAllGlobals();
      delete (window as any).__AVER_RUNTIME_CONFIG__;
    }
  });

  it('synchronously aborts Account A before React commits on session switch and preserves session_displaced for Account B', async () => {
    vi.resetModules();
    (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
    await import('@/public/js/api.js');
    let authListener: ((event: string, session: unknown) => void) | null = null;
    let activeToken = 'tok-a';
    const signOutSpy = vi.fn(async () => ({ error: null }));
    const displacedEvents: Event[] = [];
    const onDisplaced = (e: Event) => { displacedEvents.push(e); };
    window.addEventListener('aver:session-displaced', onDisplaced);

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => ({
            data: { session: { user: { id: 'u-a', email: 'a@test.example' }, access_token: activeToken } },
          })),
          onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
            authListener = cb;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
          signOut: signOutSpy,
        },
      }),
    });

    let resolveStatusA!: (resp: Response) => void;
    let resolveStatusB!: (resp: Response) => void;
    let signalA: AbortSignal | undefined;
    let statusCalls = 0;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.endsWith('/api/trial/public-config')) {
        return Promise.resolve(new Response(JSON.stringify(OPEN_CONFIG), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }));
      }
      if (url.endsWith('/api/trial/status')) {
        statusCalls += 1;
        if (statusCalls === 1) {
          signalA = init?.signal;
          return new Promise<Response>((res) => { resolveStatusA = res; });
        }
        return new Promise<Response>((res) => { resolveStatusB = res; });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    try {
      render(
        <HomeFrame>
          <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        </HomeFrame>,
      );
      await flushMicrotasks();
      expect(statusCalls).toBe(1);

      // Switch to Account B OUTSIDE act() so React has not committed useLayoutEffect cleanup yet.
      activeToken = 'tok-b';
      authListener?.('SIGNED_IN', {
        user: { id: 'u-b', email: 'b@test.example' },
        access_token: 'tok-b',
      });
      // Synchronous abort fires immediately at the session-switch receiver, prior to React commit.
      expect(signalA?.aborted).toBe(true);

      // Account A's delayed 401 session_displaced arrives before commit: must neither fire event nor sign out B.
      resolveStatusA(new Response(
        JSON.stringify({ detail: { error_code: 'session_displaced', displaced_at: '2026-12-03T10:00:00Z' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      ));
      await flushMicrotasks();
      expect(displacedEvents).toHaveLength(0);
      expect(signOutSpy).not.toHaveBeenCalled();

      // Now let React commit Account B and dispatch Account B's /api/trial/status -> real session_displaced still works.
      await act(async () => { await flushMicrotasks(); });
      expect(statusCalls).toBe(2);
      await act(async () => {
        resolveStatusB(new Response(
          JSON.stringify({ detail: { error_code: 'session_displaced', displaced_at: '2026-12-03T10:05:00Z' } }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ));
        await flushMicrotasks();
      });
      expect(displacedEvents).toHaveLength(1);
      expect(signOutSpy).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener('aver:session-displaced', onDisplaced);
      vi.unstubAllGlobals();
      delete (window as any).__AVER_RUNTIME_CONFIG__;
    }
  });

  it('keeps sessionGeneration, trial fetch count, and CTA focus unchanged on same-session echoes, yet aborts on new same-user session_id', async () => {
    const b64 = (obj: Record<string, unknown>) =>
      btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const makeJwt = (sub: string, sessionId: string) =>
      `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, session_id: sessionId })}.sig`;

    let authListener: ((event: string, session: unknown) => void) | null = null;
    const calls: string[] = [];
    const signals: AbortSignal[] = [];
    const sessionU1Sid1 = { user: { id: 'u-same', email: 'same@test.example' }, access_token: makeJwt('u-same', 'sid-1') };

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => ({ data: { session: sessionU1Sid1 } })),
          onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
            authListener = cb;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
        },
      }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: async (path: string, _hdrs?: unknown, opts?: { signal?: AbortSignal }) => {
          calls.push(path);
          if (opts?.signal) signals.push(opts.signal);
          if (path === '/api/trial/public-config') return OPEN_CONFIG;
          if (path === '/api/trial/status') return { open: true, eligible: true };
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

    expect(calls).toEqual(['/api/trial/public-config', '/api/trial/status']);
    const trialCta = screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ });
    trialCta.focus();
    expect(document.activeElement).toBe(trialCta);

    // Same session_id refresh: preserves focus and triggers zero extra fetches.
    calls.length = 0;
    await act(async () => {
      authListener?.('TOKEN_REFRESHED', { user: { id: 'u-same', email: 'same@test.example' }, access_token: makeJwt('u-same', 'sid-1') });
      authListener?.('SIGNED_IN', { user: { id: 'u-same', email: 'same@test.example' }, access_token: makeJwt('u-same', 'sid-1') });
    });
    await flushMicrotasks();

    expect(calls).toEqual([]);
    expect(screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBe(trialCta);
    expect(document.activeElement).toBe(trialCta);

    // Same user with a brand-new login session_id: triggers switch, updates sessionId, and refreshes trial state.
    const prevEpoch = (window as any).__averAuthSessionState.epoch;
    await act(async () => {
      authListener?.('SIGNED_IN', { user: { id: 'u-same', email: 'same@test.example' }, access_token: makeJwt('u-same', 'sid-2') });
    });
    await flushMicrotasks();
    await flushMicrotasks();

    expect((window as any).__averAuthSessionState.epoch).toBeGreaterThan(prevEpoch);
    expect((window as any).__averAuthSessionState.sessionId).toBe('sid-2');
    expect(calls).toEqual(['/api/trial/public-config', '/api/trial/status']);
  });

  it('M4: pauses stale trial CTA on Activity reveal before getSession resolves, and republishes state + refreshes once when INITIAL_SESSION settles first', async () => {
    const activeSession = { user: { id: 'u-act-1', email: 'a1@test.example' }, access_token: 'tok-act-1' };
    let authListener: ((event: string, session: unknown) => void) | null = null;
    let resolveRevealGetSession!: (v: unknown) => void;
    let getSessionCount = 0;
    let eligible = true;
    const statusCalls: string[] = [];

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(() => {
            getSessionCount += 1;
            if (getSessionCount === 1) return Promise.resolve({ data: { session: activeSession } });
            return new Promise((resolve) => { resolveRevealGetSession = resolve; });
          }),
          onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
            authListener = cb;
            return { data: { subscription: { unsubscribe: vi.fn() } } };
          },
        },
      }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: async (path: string) => {
          if (path === '/api/trial/public-config') return OPEN_CONFIG;
          if (path === '/api/trial/status') {
            statusCalls.push(path);
            return { open: true, eligible };
          }
          throw new Error(`unexpected ${path}`);
        },
      },
    });

    const view = render(
      <Activity mode="visible">
        <HomeFrame>
          <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        </HomeFrame>
      </Activity>,
    );
    await flushMicrotasks();
    await flushMicrotasks();
    expect(screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeTruthy();
    expect(statusCalls).toHaveLength(1);

    // Hide Activity -> clears live session state and transitions to paused/initial-loading.
    view.rerender(
      <Activity mode="hidden">
        <HomeFrame>
          <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        </HomeFrame>
      </Activity>,
    );
    expect((window as any).__averAuthSessionState).toBeNull();

    // Reveal Activity while deferred getSession() is still pending: stale CTA must stay hidden (paused).
    eligible = false;
    statusCalls.length = 0;
    view.rerender(
      <Activity mode="visible">
        <HomeFrame>
          <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        </HomeFrame>
      </Activity>,
    );
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    expect(statusCalls).toHaveLength(0);

    // INITIAL_SESSION fires BEFORE getSession() resolves: must restore __averAuthSessionState & trigger 1 fresh trial-status read.
    await act(async () => {
      authListener?.('INITIAL_SESSION', activeSession);
    });
    await flushMicrotasks();
    await flushMicrotasks();

    expect((window as any).__averAuthSessionState?.accountId).toBe('u-act-1');
    expect(statusCalls).toHaveLength(1);
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();

    // Deferred getSession() later settles with the same session -> zero duplicate /api/trial/status read.
    await act(async () => {
      resolveRevealGetSession({ data: { session: activeSession } });
    });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(statusCalls).toHaveLength(1);
  });

  it('resubscribes onAuthStateChange and revalidates getSession() when React Activity transitions hidden -> visible', async () => {
    let activeSession: unknown = { user: { id: 'u-act-1', email: 'a1@test.example' }, access_token: 'tok-act-1' };
    let authListener: ((event: string, session: unknown) => void) | null = null;
    let subscribeCount = 0;
    let unsubscribeCount = 0;
    let getSessionCount = 0;

    Object.defineProperty(window, 'getSupabase', {
      configurable: true,
      value: () => ({
        auth: {
          getSession: vi.fn(async () => {
            getSessionCount += 1;
            return { data: { session: activeSession } };
          }),
          onAuthStateChange: (cb: (event: string, session: unknown) => void) => {
            subscribeCount += 1;
            authListener = cb;
            return {
              data: {
                subscription: {
                  unsubscribe: () => {
                    unsubscribeCount += 1;
                    if (authListener === cb) authListener = null;
                  },
                },
              },
            };
          },
        },
      }),
    });
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        getWith: async (path: string) => {
          if (path === '/api/trial/public-config') return OPEN_CONFIG;
          if (path === '/api/trial/status') return { open: true, eligible: false };
          throw new Error(`unexpected ${path}`);
        },
      },
    });

    const view = render(
      <Activity mode="visible">
        <HomeFrame>
          <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        </HomeFrame>
      </Activity>,
    );
    await flushMicrotasks();
    await flushMicrotasks();
    expect(subscribeCount).toBe(1);
    expect(getSessionCount).toBe(1);
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();

    // Hide Activity: cleanup unsubscribes auth listener and resets attachment guard.
    view.rerender(
      <Activity mode="hidden">
        <HomeFrame>
          <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        </HomeFrame>
      </Activity>,
    );
    expect(unsubscribeCount).toBe(1);

    // Session is signed out while Activity is hidden; revealing must call getSession() and drop stale signed-in state.
    activeSession = null;
    view.rerender(
      <Activity mode="visible">
        <HomeFrame>
          <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        </HomeFrame>
      </Activity>,
    );
    await flushMicrotasks();
    await flushMicrotasks();

    expect(subscribeCount).toBe(2);
    expect(getSessionCount).toBe(2);
    expect(screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeTruthy();

    // Newly attached onAuthStateChange listener also handles subsequent sign-in events.
    await act(async () => {
      authListener?.('SIGNED_IN', { user: { id: 'u-act-2', email: 'a2@test.example' }, access_token: 'tok-act-2' });
    });
    await flushMicrotasks();
    await flushMicrotasks();
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
  });
});
