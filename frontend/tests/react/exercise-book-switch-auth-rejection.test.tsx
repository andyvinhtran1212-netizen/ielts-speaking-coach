// Real api.js + sharedAuthMe regression for ExerciseBookV2Switch auth/account rejections.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));

const mocks = vi.hoisted(() => ({
  v2State: 'pending' as 'pending' | 'on' | 'off',
  accountId: '00000000-0000-4000-8000-000000000011' as string | null,
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/listening/exercise-book',
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({
    status: mocks.accountId ? 'signed-in' : 'signed-out',
    user: mocks.accountId ? { id: mocks.accountId, email: 'a@example.test' } : null,
  }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: mocks.v2State, accountId: mocks.accountId }),
  useLocationSearch: () => '',
}));

import { ExerciseBookV2Switch } from '@/components/exercise-book/exercise-book-v2-switch';

beforeAll(async () => {
  await import('@/public/js/api.js');
});

describe('ExerciseBookV2Switch real api.js auth/account rejection handling', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let classicMount: ReturnType<typeof vi.fn>;

  function ClassicProbe() {
    useEffect(() => { classicMount(); }, []);
    return <main data-testid="classic-probe">classic</main>;
  }

  beforeEach(() => {
    mocks.v2State = 'pending';
    mocks.accountId = '00000000-0000-4000-8000-000000000011';
    classicMount = vi.fn();
    delete (window as any).__averAuthMeSingleFlight;
    (window as any).__AVER_RUNTIME_CONFIG__ = { apiBase: 'https://api.test' };
    (window as any).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: 'tok-real' } } }) },
    });
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    delete (window as any).__averAuthMeSingleFlight;
    delete (window as any).__AVER_RUNTIME_CONFIG__;
    delete (window as any).getSupabase;
  });

  it('keeps api.js 401 session_displaced handling active and stays gated without mounting classic', async () => {
    const displacedEvents: Event[] = [];
    const onDisplaced = (e: Event) => { e.preventDefault(); displacedEvents.push(e); };
    window.addEventListener('aver:session-displaced', onDisplaced);

    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ detail: { error_code: 'session_displaced', displaced_at: '2026-12-03T10:00:00Z' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );

    try {
      render(
        <ExerciseBookV2Switch kind="assignments">
          <ClassicProbe />
        </ExerciseBookV2Switch>,
      );

      await waitFor(() => expect(displacedEvents).toHaveLength(1));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('exercise-book-switch-loading')).toBeTruthy();
      expect(classicMount).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('aver:session-displaced', onDisplaced);
    }
  });

  it('keeps api.js 401 expired session handling active and stays gated without mounting classic', async () => {
    const expiredEvents: Event[] = [];
    const onExpired = (e: Event) => { e.preventDefault(); expiredEvents.push(e); };
    window.addEventListener('aver:session-expired', onExpired);

    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ detail: 'Invalid token' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    );

    try {
      render(
        <ExerciseBookV2Switch kind="assignments">
          <ClassicProbe />
        </ExerciseBookV2Switch>,
      );

      await waitFor(() => expect(expiredEvents).toHaveLength(1));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('exercise-book-switch-loading')).toBeTruthy();
      expect(classicMount).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('aver:session-expired', onExpired);
    }
  });

  it('keeps api.js 403 account_deletion_pending redirect active and stays gated without mounting classic', async () => {
    const replaceSpy = vi.fn();
    const actualWindow = window;
    vi.stubGlobal('window', new Proxy(actualWindow, {
      get(target, prop) {
        if (prop === 'location') return { pathname: '/listening/exercise-book', search: '', replace: replaceSpy, href: 'https://app.test/listening/exercise-book' };
        return Reflect.get(target, prop, target);
      },
    }));

    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify({ detail: { error_code: 'account_deletion_pending', message: 'Pending deletion' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' },
      }),
    );

    render(
      <ExerciseBookV2Switch kind="assignments">
        <ClassicProbe />
      </ExerciseBookV2Switch>,
    );

    await waitFor(() => expect(replaceSpy).toHaveBeenCalledWith('/account'));
    expect(screen.getByTestId('exercise-book-switch-loading')).toBeTruthy();
    expect(classicMount).not.toHaveBeenCalled();
  });

  it('still falls back and latches classic on transient 503 server error', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: 'backend unavailable' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      }),
    );

    render(
      <ExerciseBookV2Switch kind="assignments">
        <ClassicProbe />
      </ExerciseBookV2Switch>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('classic-probe')).toBeTruthy();
      expect(classicMount).toHaveBeenCalledTimes(1);
    });
  });

  it('aborts stale account A /auth/me on switch to B so delayed A 401 session_displaced cannot sign out B', async () => {
    const displacedEvents: Event[] = [];
    const onDisplaced = (e: Event) => { e.preventDefault(); displacedEvents.push(e); };
    window.addEventListener('aver:session-displaced', onDisplaced);

    let resolveA!: (res: Response) => void;
    let signalA: AbortSignal | undefined;
    let currentToken = 'tok-A';
    (window as any).getSupabase = () => ({
      auth: { getSession: async () => ({ data: { session: { access_token: currentToken } } }) },
    });

    fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
      if (!signalA) {
        signalA = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => { resolveA = resolve; });
      }
      return Promise.resolve(new Response(JSON.stringify({ detail: 'transient' }), { status: 503 }));
    });

    try {
      const view = render(
        <ExerciseBookV2Switch kind="assignments">
          <ClassicProbe />
        </ExerciseBookV2Switch>,
      );

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(signalA?.aborted).toBe(false);

      mocks.accountId = '00000000-0000-4000-8000-000000000022';
      currentToken = 'tok-B';
      view.rerender(
        <ExerciseBookV2Switch kind="assignments">
          <ClassicProbe />
        </ExerciseBookV2Switch>,
      );

      await waitFor(() => expect(signalA?.aborted).toBe(true));

      await act(async () => {
        resolveA(new Response(JSON.stringify({ detail: { error_code: 'session_displaced', displaced_at: '2026-12-03T10:00:00Z' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        }));
        await Promise.resolve();
      });

      await waitFor(() => expect(screen.getByTestId('classic-probe')).toBeTruthy());
      expect(displacedEvents).toHaveLength(0);
    } finally {
      window.removeEventListener('aver:session-displaced', onDisplaced);
    }
  });
});
