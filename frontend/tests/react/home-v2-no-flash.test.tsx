// HOME-V2-NO-FLASH-1 — /home holds a v2 "Đang mở Hôm nay" frame (not the old
// tree) while a remembered learner_v2 'on' hint waits for /auth/me, reads
// /auth/me itself exactly once, writes the hint, and falls back after 4 s.
// Real hint storage and the real /auth/me single flight; auth and Today mocked.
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
  cleanup();
  window.localStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

it('(1) hint on, profile not back yet: the v2 "Đang mở Hôm nay" frame, never the old tree', async () => {
  remember('learner-1', '1');
  answers['learner-1'] = 'hang';
  render(<Home />);
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain(OPENING);
  expect(screen.queryByText(LEGACY)).toBeNull();
});

it('(2) the profile comes back on: Today v2 replaces the frame', async () => {
  remember('learner-1', '1');
  answers['learner-1'] = profile('learner-1', true);
  render(<Home />);
  expect(await screen.findByText('today for learner-1')).toBeTruthy();
  expect(screen.queryByText(LEGACY)).toBeNull();
  expect(hint('learner-1')).toBe('1');
});

it('(3) the profile comes back off: the old tree, and the hint becomes off', async () => {
  remember('learner-1', '1');
  answers['learner-1'] = profile('learner-1', false);
  render(<Home />);
  expect(await screen.findByText(LEGACY)).toBeTruthy();
  await waitFor(() => expect(hint('learner-1')).toBe('0'));
  expect(screen.queryByText(/today for/)).toBeNull();
});

it('(4) no profile after 4 seconds: the old tree', async () => {
  vi.useFakeTimers();
  remember('learner-1', '1');
  answers['learner-1'] = 'hang';
  render(<Home />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(screen.getByRole('status').textContent).toContain(OPENING);
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_V2_HINT_WAIT_MS); });
  expect(screen.getByText(LEGACY)).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
});

it('(5) no hint: the old tree as before, and /home reads nothing itself', async () => {
  answers['learner-1'] = profile('learner-1', true);
  render(<Home />);
  expect(screen.getByText(LEGACY)).toBeTruthy();
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(screen.getByText(LEGACY)).toBeTruthy();
  expect(authMeCalls).toEqual([]);
});

it('(6) auth still loading with a remembered on hint: the waiting frame', async () => {
  remember('learner-1', '1');
  auth.status = 'initial-loading';
  auth.user = null;
  render(<Home />);
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain(OPENING);
  expect(screen.queryByText(LEGACY)).toBeNull();
  expect(authMeCalls).toEqual([]);
});

it('(7) ?classic: no waiting, the old tree straight away', async () => {
  window.history.replaceState(null, '', '/home?classic');
  remember('learner-1', '1');
  answers['learner-1'] = 'hang';
  render(<Home />);
  expect(screen.getByText(LEGACY)).toBeTruthy();
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  expect(screen.queryByRole('status')).toBeNull();
  expect(authMeCalls).toEqual([]);
});

it('(8) account change starts a new 4-second wait for the new account and follows its hint', async () => {
  vi.useFakeTimers();
  remember('learner-1', '1');
  remember('learner-2', '1');
  answers['learner-1'] = 'hang';
  answers['learner-2'] = 'hang';
  const view = render(<Home />);
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_V2_HINT_WAIT_MS + 10); });
  expect(screen.getByText(LEGACY)).toBeTruthy(); // learner-1 timed out

  // A → B after A fell back: B gets its own full wait, then falls back too.
  signIn('learner-2');
  view.rerender(<Home />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(screen.getByRole('status').textContent).toContain(OPENING);
  expect(screen.queryByText(LEGACY)).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_V2_HINT_WAIT_MS - 100); });
  expect(screen.getByRole('status').textContent).toContain(OPENING);
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(screen.getByText(LEGACY)).toBeTruthy();

  // A switch in the middle of a wait does not inherit the old timer.
  signIn('learner-1');
  view.rerender(<Home />);
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); }); // learner-1 waits 3 s
  signIn('learner-2');
  view.rerender(<Home />);
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); }); // learner-1's timer would have fired at 1 s
  expect(screen.getByRole('status').textContent).toContain(OPENING);
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_V2_HINT_WAIT_MS - 2000 + 10); });
  expect(screen.getByText(LEGACY)).toBeTruthy();

  // An account with no hint: as before.
  signIn('learner-3');
  view.rerender(<Home />);
  await act(async () => { await vi.advanceTimersByTimeAsync(10); });
  expect(screen.getByText(LEGACY)).toBeTruthy();
  expect(hint('learner-3')).toBeNull();
});

it('(8b) "on" arriving after the fallback but before the network gives up still opens Today, with no second read', async () => {
  vi.useFakeTimers();
  remember('learner-1', '1');
  let release!: (value: unknown) => void;
  (window.api.getWith as ReturnType<typeof vi.fn>).mockImplementation((path: string) => {
    if (path !== '/auth/me') return Promise.resolve({});
    authMeCalls.push(auth.user?.id ?? '');
    return new Promise((resolve) => { release = resolve; });
  });
  render(<Home />);
  await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_V2_HINT_WAIT_MS + 10); });
  expect(screen.getByText(LEGACY)).toBeTruthy();
  await act(async () => { release(profile('learner-1', true)); await vi.advanceTimersByTimeAsync(10); });
  expect(screen.getByText('today for learner-1')).toBeTruthy();
  expect(authMeCalls).toEqual(['learner-1']);
});

it('(8c) the previous account\'s late answer never changes the new account\'s screen', async () => {
  remember('learner-1', '1');
  remember('learner-2', '1');
  const pending: Record<string, (value: unknown) => void> = {};
  (window.api.getWith as ReturnType<typeof vi.fn>).mockImplementation((path: string) => {
    if (path !== '/auth/me') return Promise.resolve({});
    const who = auth.user?.id ?? '';
    authMeCalls.push(who);
    return new Promise((resolve) => { pending[who] = resolve; });
  });
  const view = render(<Home />);
  await waitFor(() => expect(authMeCalls).toEqual(['learner-1']));
  signIn('learner-2');
  view.rerender(<Home />);
  await waitFor(() => expect(authMeCalls).toEqual(['learner-1', 'learner-2']));
  await act(async () => { pending['learner-1'](profile('learner-1', true)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(screen.getByRole('status').textContent).toContain(OPENING);
  expect(screen.queryByText(/today for/)).toBeNull();
  await act(async () => { pending['learner-2'](profile('learner-2', false)); });
  expect(await screen.findByText(LEGACY)).toBeTruthy();
  expect(hint('learner-2')).toBe('0');
});

it('(9) while waiting, /auth/me is read exactly once', async () => {
  remember('learner-1', '1');
  let release!: (value: unknown) => void;
  (window.api.getWith as ReturnType<typeof vi.fn>).mockImplementation((path: string) => {
    if (path !== '/auth/me') return Promise.resolve({});
    authMeCalls.push('learner-1');
    return new Promise((resolve) => { release = resolve; });
  });
  render(<Home />);
  await screen.findByRole('status');
  await waitFor(() => expect(authMeCalls).toHaveLength(1));
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(authMeCalls).toHaveLength(1);
  await act(async () => { release(profile('learner-1', true)); });
  expect(await screen.findByText('today for learner-1')).toBeTruthy();
  expect(authMeCalls).toHaveLength(1);
});
