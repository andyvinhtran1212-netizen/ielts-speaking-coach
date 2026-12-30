import { useEffect } from 'react';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/speaking',
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({
  whenGlobalReady: async () => true,
}));

import { SkillHubSwitch } from '@/components/learner/skill-hub/skill-hub-switch';
import { LEARNER_V2_ACCOUNT_WAIT_MS } from '@/components/learner/skill-hub/use-learner-v2';
import { LEARNER_V2_HINT_PREFIX, useLearnerV2Hint } from '@/components/learner/skill-hub/use-learner-v2';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

function makeProfile(learnerV2: boolean) {
  return {
    id: 'learner-1',
    email: 'a@example.test',
    display_name: 'Minh Anh',
    avatar_url: null,
    role: 'student',
    is_active: true,
    onboarding_completed: true,
    target_band: null,
    exam_date: null,
    self_level: null,
    preferred_topics: [],
    permissions: [],
    vocab_bank_enabled: true,
    d1_enabled: true,
    d3_enabled: true,
    flashcard_enabled: true,
    vocab_curated_enabled: true,
    learner_v2_enabled: learnerV2,
    flags: { learner_v2: learnerV2 },
  };
}

let authStateListener: ((event: string, session: unknown) => void) | null = null;

function installSupabase(signedIn = true) {
  authStateListener = null;
  const session = signedIn
    ? { access_token: 'tok-1', user: { id: 'learner-1', email: 'a@example.test' } }
    : null;
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: {
      getSession: async () => ({ data: { session } }),
      onAuthStateChange: (cb: (event: string, s: unknown) => void) => {
        authStateListener = cb;
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
      signOut: async () => ({ error: null }),
    },
  });
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/speaking');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
  vi.restoreAllMocks();
});

it('HUB-V2-NO-FLASH-1: hint=on with profile=off calls /auth/me once via sharedAuthMe, sets hint=0, and shows classic tree', async () => {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  installSupabase(true);
  const authMeSpy = vi.fn(async () => makeProfile(false));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => (path === '/auth/me' ? authMeSpy() : {})),
      get: vi.fn(async () => ({})),
    },
  });

  render(
    <AuthProvider>
      <SkillHubSwitch skill="speaking">
        <p>classic speaking</p>
      </SkillHubSwitch>
    </AuthProvider>,
  );

  await screen.findByText('Đang mở Speaking');
  await screen.findByText('classic speaking');
  expect(authMeSpy).toHaveBeenCalledTimes(1);
  expect(window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}learner-1`)).toBe('0');
});

it('HUB-V2-NO-FLASH-1: hint=on with profile=on calls /auth/me once across switch and LearnerFrame without extra fetch', async () => {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  installSupabase(true);
  const authMeSpy = vi.fn(async () => makeProfile(true));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => (path === '/auth/me' ? authMeSpy() : {})),
      get: vi.fn(async (path: string) => ({
        skill: 'speaking',
        credits: null,
        resume: [],
        starter: null,
        suggestions: [],
        catalog: [],
        catalog_href: '/speaking?view=all',
        history: [],
        history_href: '/speaking?view=all',
        access: { blocked: false },
        degraded: [],
        path,
      })),
    },
  });

  const view = render(
    <AuthProvider>
      <SkillHubSwitch skill="speaking">
        <p>classic speaking</p>
      </SkillHubSwitch>
    </AuthProvider>,
  );

  await screen.findByRole('region', { name: 'Lịch sử và kết quả gần đây' });
  expect(view.container.querySelector('.av2-root')).toBeTruthy();
  expect(screen.queryByText('classic speaking')).toBeNull();
  expect(authMeSpy).toHaveBeenCalledTimes(1);
});

it('HUB-V2-NO-FLASH-1: AuthProvider sign-out clears all aver:learner_v2_hint:* keys', async () => {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-2`, '0');
  window.localStorage.setItem('keep:other', 'yes');
  installSupabase(true);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { getWith: vi.fn(async () => makeProfile(true)), get: vi.fn(async () => ({})) },
  });

  render(
    <AuthProvider>
      <p>authed</p>
    </AuthProvider>,
  );
  await waitFor(() => expect(authStateListener).toBeTruthy());

  await act(async () => {
    authStateListener?.('SIGNED_OUT', null);
  });

  expect(window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}learner-1`)).toBeNull();
  expect(window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}learner-2`)).toBeNull();
  expect(window.localStorage.getItem('keep:other')).toBe('yes');
});

it('HUB-V2-NO-FLASH-1: hydrates SSR output with zero hydration warnings when hint=1 is stored', async () => {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  installSupabase(true);
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(() => new Promise(() => {})),
      get: vi.fn(async () => ({})),
    },
  });
  function HintProbe({ id }: { id: string }) {
    return <span data-testid="hint-probe">{String(useLearnerV2Hint(id))}</span>;
  }
  let classicMountCount = 0;
  let classicRenderCount = 0;
  function ClassicDashboard() {
    classicRenderCount += 1;
    useEffect(() => {
      classicMountCount += 1;
    }, []);
    return <p>classic speaking</p>;
  }
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const tree = (
    <AuthProvider>
      <HintProbe id="learner-1" />
      <SkillHubSwitch skill="speaking">
        <ClassicDashboard />
      </SkillHubSwitch>
    </AuthProvider>
  );
  const html = renderToString(tree);
  expect(html).toContain('null');
  expect(html).not.toContain('classic speaking');
  expect(classicRenderCount).toBe(0);
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);

  let root: ReturnType<typeof hydrateRoot> | null = null;
  try {
    await act(async () => {
      root = hydrateRoot(container, tree);
    });
    expect(container.querySelector('[data-testid="hint-probe"]')?.textContent).toBe('on');
    expect(classicRenderCount).toBe(0);
    expect(classicMountCount).toBe(0);
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      root?.unmount();
    });
    container.remove();
  }
});

it('HUB-V2-NO-FLASH-1: hard refresh via SSR + hydrateRoot holds loading shell across deferred Supabase, activation read, and /auth/me without mounting classic dashboard', async () => {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');

  let sessionPayload: { data: { session: unknown } } | null = null;
  let resolveSession!: (res: { data: { session: unknown } }) => void;
  let resolveActive!: (res: unknown) => void;
  let resolveAuthMe!: (res: unknown) => void;

  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: {
      getSession: () => (
        sessionPayload
          ? Promise.resolve(sessionPayload)
          : new Promise((resolve) => {
            resolveSession = (res) => {
              sessionPayload = res;
              resolve(res);
            };
          })
      ),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      signOut: async () => ({ error: null }),
    },
  });

  const authMeSpy = vi.fn(() => new Promise((resolve) => { resolveAuthMe = resolve; }));
  const checkActiveSpy = vi.fn(() => new Promise((resolve) => { resolveActive = resolve; }));
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn(async (path: string) => {
        if (path === '/auth/check-active') return checkActiveSpy();
        if (path === '/auth/me') return authMeSpy();
        return {};
      }),
      get: vi.fn(async (path: string) => ({
        skill: 'speaking',
        credits: null,
        resume: [],
        starter: null,
        suggestions: [],
        catalog: [],
        catalog_href: '/speaking?view=all',
        history: [],
        history_href: '/speaking?view=all',
        access: { blocked: false },
        degraded: [],
        path,
      })),
    },
  });

  let classicMountCount = 0;
  let classicRenderCount = 0;
  function ClassicDashboard() {
    classicRenderCount += 1;
    useEffect(() => {
      classicMountCount += 1;
    }, []);
    return <p>classic speaking</p>;
  }

  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const tree = (
    <AuthProvider activationGate>
      <SkillHubSwitch skill="speaking">
        <ClassicDashboard />
      </SkillHubSwitch>
    </AuthProvider>
  );

  // SSR pass must withhold ClassicDashboard while auth is initial-loading.
  const html = renderToString(tree);
  expect(html).toContain('Đang mở Speaking');
  expect(html).not.toContain('classic speaking');
  expect(classicRenderCount).toBe(0);

  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);

  let root: ReturnType<typeof hydrateRoot> | null = null;
  try {
    // Phase 1: hydrateRoot completes -> still initial-loading while getSession() is pending.
    await act(async () => {
      root = hydrateRoot(container, tree);
    });
    expect(errorSpy).not.toHaveBeenCalled();
    expect(screen.getByText('Đang mở Speaking')).toBeTruthy();
    expect(classicRenderCount).toBe(0);
    expect(classicMountCount).toBe(0);
    expect(authMeSpy).not.toHaveBeenCalled();

    // Phase 2: getSession() resolves -> activationGate starts deferred /auth/check-active.
    await act(async () => {
      resolveSession({
        data: { session: { access_token: 'tok-1', user: { id: 'learner-1', email: 'a@example.test' } } },
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(checkActiveSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Đang mở Speaking')).toBeTruthy();
    expect(classicRenderCount).toBe(0);
    expect(classicMountCount).toBe(0);
    expect(authMeSpy).not.toHaveBeenCalled();

    // Phase 3: /auth/check-active resolves active -> signed-in, deferred /auth/me starts.
    await act(async () => {
      resolveActive({ is_active: true, suspended: false, learner_v2_enabled: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(authMeSpy).toHaveBeenCalledTimes(1));
    // The remembered hint opens the hub at once; its data does not wait for /auth/me.
    await screen.findByRole('region', { name: 'Lịch sử và kết quả gần đây' });
    expect(classicRenderCount).toBe(0);
    expect(classicMountCount).toBe(0);

    // Phase 4: /auth/me confirms v2 -> the same hub stays, classic never mounted or painted.
    await act(async () => {
      resolveAuthMe(makeProfile(true));
    });
    await screen.findByRole('region', { name: 'Lịch sử và kết quả gần đây' });
    expect(classicRenderCount).toBe(0);
    expect(classicMountCount).toBe(0);
    expect(authMeSpy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('classic speaking')).toBeNull();
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      root?.unmount();
    });
    container.remove();
  }
});

it('HUB-V2-NO-FLASH-1: initial-loading isolates foreign-account hints, opens an address without a new screen on the old page, and falls back after bounded wait', async () => {
  // 1. Persisted Supabase token for learner-b must ignore learner-a hint during initial-loading
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-a`, '1');
  window.localStorage.setItem('sb-test-auth-token', JSON.stringify({ user: { id: 'learner-b' } }));
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: {
      getSession: () => new Promise(() => {}),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      signOut: async () => ({ error: null }),
    },
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { getWith: vi.fn(() => new Promise(() => {})), get: vi.fn(async () => ({})) },
  });

  const foreignView = render(
    <AuthProvider>
      <SkillHubSwitch skill="speaking">
        <p>classic speaking</p>
      </SkillHubSwitch>
    </AuthProvider>,
  );
  expect(screen.getByText('classic speaking')).toBeTruthy();
  foreignView.unmount();
  window.localStorage.clear();

  // 2. An address that has no new screen ignores the saved v2-on hint during initial-loading too (and hydrates SSR cleanly).
  //    /speaking?view=all was that address until it got its own screen (item 554).
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}learner-1`, '1');
  window.history.replaceState(null, '', '/writing/dashboard?tab=tips');
  const oldPageErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const oldPageTree = (
    <AuthProvider>
      <SkillHubSwitch skill="writing">
        <p>classic writing</p>
      </SkillHubSwitch>
    </AuthProvider>
  );
  const oldPageHtml = renderToString(oldPageTree);
  expect(oldPageHtml).not.toContain('classic writing');
  const oldPageContainer = document.createElement('div');
  oldPageContainer.innerHTML = oldPageHtml;
  document.body.appendChild(oldPageContainer);
  let oldPageRoot: ReturnType<typeof hydrateRoot> | null = null;
  try {
    await act(async () => {
      oldPageRoot = hydrateRoot(oldPageContainer, oldPageTree);
    });
    expect(screen.getByText('classic writing')).toBeTruthy();
    expect(oldPageErrorSpy).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      oldPageRoot?.unmount();
    });
    oldPageContainer.remove();
    oldPageErrorSpy.mockRestore();
  }
  window.history.replaceState(null, '', '/speaking');

  // 3. Stalled initial-loading falls back to classic after the longer wait for an unknown account (item 1224)
  vi.useFakeTimers();
  render(
    <AuthProvider>
      <SkillHubSwitch skill="speaking">
        <p>classic speaking</p>
      </SkillHubSwitch>
    </AuthProvider>,
  );
  expect(screen.getByText('Đang mở Speaking')).toBeTruthy();
  expect(screen.queryByText('classic speaking')).toBeNull();

  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_V2_ACCOUNT_WAIT_MS + 10); });
  expect(screen.getByText('classic speaking')).toBeTruthy();
});
