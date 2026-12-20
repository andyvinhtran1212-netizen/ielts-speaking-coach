// HOME-V2-PREHYDRATE-HINT-1 (D-357) — the real pre-hydration script marks
// <html data-lv2-hint="on"> on a hard load of /home; HomeTreeSwitch must drop
// the mark as soon as its wait ends (v2 shows or the old tree is the answer)
// and on unmount. Same harness as home-v2-no-flash.test.tsx.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/home',
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const auth = vi.hoisted(() => ({
  status: 'signed-in' as 'signed-in' | 'signed-out' | 'initial-loading',
  user: { id: 'learner-1', email: 'a@example.test' } as { id: string; email: string } | null,
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

// Today itself is covered by today-v2.test.tsx; the waiting frame is the real one.
vi.mock('@/app/(authed-home)/home/today-v2', () => {
  const TodayStub = ({ accountId }: { accountId: string }) => <p>today for {accountId}</p>;
  return { default: TodayStub, TodayV2: TodayStub };
});

import { HomeTreeSwitch } from '@/app/(authed-home)/home/home-tree-switch';
import { LEARNER_V2_HINT_PREFIX, LEARNER_V2_HINT_WAIT_MS } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';
import { LV2_PREHYDRATE_ATTR, LV2_PREHYDRATE_SCRIPT } from '@/lib/auth/learner-v2-prehydrate-script.mjs';

const OPENING = 'Đang mở Hôm nay';
const LEGACY = 'legacy home';

function profile(id: string, learnerV2: boolean) {
  return {
    id,
    email: `${id}@example.test`,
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

let authMeCalls: string[];
/** Per account: the /auth/me answer, or a promise that never settles. */
let answers: Record<string, ReturnType<typeof profile> | 'hang'>;

function hint(id: string) {
  return window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}${id}`);
}

function remember(id: string, value: '1' | '0') {
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}${id}`, value);
}

function signIn(id: string) {
  auth.status = 'signed-in';
  auth.user = { id, email: `${id}@example.test` };
  setAuthMeAccount(id);
}

function Home() {
  return <HomeTreeSwitch><p>{LEGACY}</p></HomeTreeSwitch>;
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/home');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  authMeCalls = [];
  answers = {};
  signIn('learner-1');
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: `tok-${auth.user?.id}` } } }) },
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn((path: string) => {
        if (path !== '/auth/me') return Promise.resolve({});
        const who = auth.user?.id ?? '';
        authMeCalls.push(who);
        const answer = answers[who];
        return answer === 'hang' || !answer ? new Promise(() => {}) : Promise.resolve(answer);
      }),
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  document.documentElement.removeAttribute(LV2_PREHYDRATE_ATTR);
  cleanup();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});


const mark = () => document.documentElement.getAttribute(LV2_PREHYDRATE_ATTR);

/** What the browser does before React: the real script, on this page's storage. */
function runPrehydrateScript() {
  new Function(LV2_PREHYDRATE_SCRIPT)();
}

function session(id: string) {
  window.localStorage.setItem('sb-test-auth-token', JSON.stringify({ user: { id } }));
}

it('(P1) no hint: the script marks nothing and the old tree renders as before', async () => {
  session('learner-1');
  runPrehydrateScript();
  expect(mark()).toBeNull();
  render(<Home />);
  expect(screen.getByText(LEGACY)).toBeTruthy();
  expect(mark()).toBeNull();
});

it('(P2) hint on and the profile says on: the mark stays through the wait, gone once Today shows', async () => {
  session('learner-1');
  remember('learner-1', '1');
  runPrehydrateScript();
  expect(mark()).toBe('on');
  let release: (value: ReturnType<typeof profile>) => void = () => {};
  window.api.getWith = vi.fn((path: string) => {
    if (path !== '/auth/me') return Promise.resolve({});
    authMeCalls.push('learner-1');
    return new Promise((resolve) => { release = resolve; });
  }) as typeof window.api.getWith;
  render(<Home />);
  await screen.findByRole('status');
  expect(mark()).toBe('on');
  await act(async () => { release(profile('learner-1', true)); });
  expect(await screen.findByText('today for learner-1')).toBeTruthy();
  await waitFor(() => expect(mark()).toBeNull());
  expect(authMeCalls).toEqual(['learner-1']);
});

it('(P3) stale on hint but the profile says off: the old tree comes back and the mark goes', async () => {
  session('learner-1');
  remember('learner-1', '1');
  runPrehydrateScript();
  answers['learner-1'] = profile('learner-1', false);
  render(<Home />);
  expect(await screen.findByText(LEGACY)).toBeTruthy();
  await waitFor(() => expect(mark()).toBeNull());
});

it('(P4) no profile within the 4 s wait: the mark goes with the wait, before the script\'s own 6 s', async () => {
  vi.useFakeTimers();
  session('learner-1');
  remember('learner-1', '1');
  runPrehydrateScript();
  answers['learner-1'] = 'hang';
  render(<Home />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(mark()).toBe('on');
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_V2_HINT_WAIT_MS); });
  expect(screen.getByText(LEGACY)).toBeTruthy();
  expect(mark()).toBeNull();
});

it('(P5) leaving /home drops the mark (client navigation unmounts the switch)', async () => {
  session('learner-1');
  remember('learner-1', '1');
  runPrehydrateScript();
  answers['learner-1'] = 'hang';
  const view = render(<Home />);
  await screen.findByRole('status');
  expect(mark()).toBe('on');
  view.unmount();
  expect(mark()).toBeNull();
});

it('(P6) ?classic: the script marks nothing and the old tree shows at once', () => {
  window.history.replaceState(null, '', '/home?classic');
  session('learner-1');
  remember('learner-1', '1');
  runPrehydrateScript();
  expect(mark()).toBeNull();
  render(<Home />);
  expect(screen.getByText(LEGACY)).toBeTruthy();
});

it('(P7) signed out with a leftover on hint: nothing is marked', () => {
  remember('learner-1', '1');
  runPrehydrateScript();
  expect(mark()).toBeNull();
});
