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
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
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
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const tree = (
    <AuthProvider>
      <HintProbe id="learner-1" />
      <SkillHubSwitch skill="speaking">
        <p>classic speaking</p>
      </SkillHubSwitch>
    </AuthProvider>
  );
  const html = renderToString(tree);
  expect(html).toContain('null');
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);

  let root: ReturnType<typeof hydrateRoot> | null = null;
  try {
    await act(async () => {
      root = hydrateRoot(container, tree);
    });
    expect(container.querySelector('[data-testid="hint-probe"]')?.textContent).toBe('on');
    expect(errorSpy).not.toHaveBeenCalled();
  } finally {
    await act(async () => {
      root?.unmount();
    });
    container.remove();
  }
});
