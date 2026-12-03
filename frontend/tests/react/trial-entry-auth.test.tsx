// PUBLICSITE-0059 FR-021 (G05-T21 / PR #2822): HomeFrame + useTrialEntry auth transitions & fail-closed status handling.
import type { ReactNode } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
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
vi.mock('@/lib/auth/auth-provider', () => ({
  AuthProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAuth: () => authState.current,
}));

const authState = vi.hoisted(() => ({
  current: { status: 'initial-loading', user: null } as {
    status: 'initial-loading' | 'signed-in' | 'signed-out';
    user: { id: string; email: string | null } | null;
  },
}));

import { HomeFrame } from '@/app/(marketing)/home-frame';
import { HomeHeroActions } from '@/app/(marketing)/home-hero-actions';
import { TrialLimitText } from '@/app/(marketing)/trial-entry';

const OPEN_CONFIG = {
  writing: { open: true, reason: null, per_user_daily: { task1: 2, task2: 3 } },
  speaking: { open: true, reason: null, per_user_daily: { part2: 4 } },
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
}

function renderHome() {
  return render(
    <HomeFrame>
      <HomeHeroActions
        coursesHref="/courses"
        secondaryHref="/library"
        secondaryLabel="Đọc thử Thư viện miễn phí"
      />
      <TrialLimitText lead="Tài khoản miễn phí được chấm thử." />
    </HomeFrame>,
  );
}

describe('HomeFrame + useTrialEntry auth-state transitions', () => {
  beforeEach(() => {
    authState.current = { status: 'initial-loading', user: null };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { api?: unknown }).api;
  });

  it('skips fetching while initial-loading and loads guest config once signed-out', async () => {
    const calls: string[] = [];
    (window as unknown as { api: unknown }).api = {
      getWith: async (path: string) => {
        calls.push(path);
        return OPEN_CONFIG;
      },
    };

    const view = renderHome();
    await flush();
    expect(calls).toEqual([]);
    expect(screen.getByRole('link', { name: 'Đọc thử Thư viện miễn phí' })).toBeTruthy();

    authState.current = { status: 'signed-out', user: null };
    view.rerender(
      <HomeFrame>
        <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        <TrialLimitText lead="Tài khoản miễn phí được chấm thử." />
      </HomeFrame>,
    );
    await flush();
    expect(calls).toEqual(['/api/trial/public-config']);
    expect(screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeTruthy();
  });

  it('resets immediately to paused when switching from guest or user A to ineligible user B and ignores stale responses', async () => {
    const userADeferred = deferred<{ open: boolean; eligible: boolean }>();
    const userBDeferred = deferred<{ open: boolean; eligible: boolean }>();
    let statusCalls = 0;

    (window as unknown as { api: unknown }).api = {
      getWith: (path: string) => {
        if (path === '/api/trial/public-config') return Promise.resolve(OPEN_CONFIG);
        if (path === '/api/trial/status') {
          statusCalls += 1;
          return statusCalls === 1 ? userADeferred.promise : userBDeferred.promise;
        }
        throw new Error(`unexpected path ${path}`);
      },
    };

    // Start as signed-in eligible user A.
    authState.current = { status: 'signed-in', user: { id: 'user-a', email: 'a@test.example' } };
    const view = renderHome();
    await flush();
    expect(screen.getByRole('link', { name: 'Đọc thử Thư viện miễn phí' })).toBeTruthy();

    await act(async () => {
      userADeferred.resolve({ open: true, eligible: true });
      await Promise.resolve();
    });
    expect(screen.getByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeTruthy();

    // Switch immediately to ineligible user B: previous user A 'open' state must reset to 'paused' at once.
    authState.current = { status: 'signed-in', user: { id: 'user-b', email: 'b@test.example' } };
    view.rerender(
      <HomeFrame>
        <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        <TrialLimitText lead="Tài khoản miễn phí được chấm thử." />
      </HomeFrame>,
    );
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Đọc thử Thư viện miễn phí' })).toBeTruthy();

    // Once user B status resolves eligible:false, hero drops to hidden (no trial CTA).
    await act(async () => {
      userBDeferred.resolve({ open: true, eligible: false });
      await Promise.resolve();
    });
    await flush();
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    expect(screen.queryByText(/Mỗi ngày một tài khoản/)).toBeNull();
  });

  it('ignores in-flight user A result if account switched to user B before user A resolved', async () => {
    const userADeferred = deferred<{ open: boolean; eligible: boolean }>();
    const userBDeferred = deferred<{ open: boolean; eligible: boolean }>();
    let statusCalls = 0;

    (window as unknown as { api: unknown }).api = {
      getWith: (path: string) => {
        if (path === '/api/trial/public-config') return Promise.resolve(OPEN_CONFIG);
        if (path === '/api/trial/status') {
          statusCalls += 1;
          return statusCalls === 1 ? userADeferred.promise : userBDeferred.promise;
        }
        throw new Error(`unexpected path ${path}`);
      },
    };

    authState.current = { status: 'signed-in', user: { id: 'user-a', email: 'a@test.example' } };
    const view = renderHome();
    await flush();

    // Switch to user B while user A's status request is still pending.
    authState.current = { status: 'signed-in', user: { id: 'user-b', email: 'b@test.example' } };
    view.rerender(
      <HomeFrame>
        <HomeHeroActions coursesHref="/courses" secondaryHref="/library" secondaryLabel="Đọc thử Thư viện miễn phí" />
        <TrialLimitText lead="Tài khoản miễn phí được chấm thử." />
      </HomeFrame>,
    );
    await flush();

    // Stale user A resolution arrives late; view must remain paused, never open!
    await act(async () => {
      userADeferred.resolve({ open: true, eligible: true });
      await Promise.resolve();
    });
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Đọc thử Thư viện miễn phí' })).toBeTruthy();

    await act(async () => {
      userBDeferred.resolve({ open: true, eligible: false });
      await Promise.resolve();
    });
    await flush();
    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
  });

  it.each([
    { status: 401, detail: 'unauthorized' },
    { status: 403, detail: 'account_suspended' },
    { status: 429, detail: 'trial_read_limit' },
    { status: 503, detail: 'trial_unavailable' },
  ])('fails closed to paused (Library CTA) when signed-in /api/trial/status returns HTTP $status', async (err) => {
    (window as unknown as { api: unknown }).api = {
      getWith: (path: string) => {
        if (path === '/api/trial/public-config') return Promise.resolve(OPEN_CONFIG);
        if (path === '/api/trial/status') return Promise.reject(Object.assign(new Error(`HTTP ${err.status}`), err));
        throw new Error(`unexpected path ${path}`);
      },
    };

    authState.current = { status: 'signed-in', user: { id: 'user-c', email: 'c@test.example' } };
    renderHome();
    await flush();

    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Đọc thử Thư viện miễn phí' })).toBeTruthy();
  });

  it.each([
    {},
    { open: true, eligible: 'true' },
    { open: true, eligible: 1 },
    { open: true, eligible: null },
  ])('fails closed to paused (Library CTA) when signed-in /api/trial/status returns 200 without boolean eligible (%o)', async (body) => {
    (window as unknown as { api: unknown }).api = {
      getWith: (path: string) => {
        if (path === '/api/trial/public-config') return Promise.resolve(OPEN_CONFIG);
        if (path === '/api/trial/status') return Promise.resolve(body);
        throw new Error(`unexpected path ${path}`);
      },
    };

    authState.current = { status: 'signed-in', user: { id: 'user-d', email: 'd@test.example' } };
    renderHome();
    await flush();

    expect(screen.queryByRole('link', { name: /Chấm thử một bài miễn phí/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Đọc thử Thư viện miễn phí' })).toBeTruthy();
  });
});
