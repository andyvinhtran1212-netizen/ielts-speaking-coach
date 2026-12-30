// Item 1224: AuthProvider may take up to 8 s to name the account (item 1208).
// A browser that remembers learner_v2 as on keeps the v2 loading frame all that
// time, so the old page never shows in between. The real AuthProvider, hint
// storage and /auth/me single flight; the lazy pages are stand-ins.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
// The switches preload these chunks while they wait; a real import can still be
// loading when the last test ends, and vitest then fails the run.
vi.mock('@/app/(authed-home)/home/today-v2', () => ({ default: () => null }));
vi.mock('@/app/(authed-my-class)/course/assigned/assigned-v2', () => ({ default: () => null }));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => window.location.pathname }));
// Every lazy page shows its account; the waiting frame shows its title.
const stand = vi.hoisted(() => () => function Lazy({ accountId, title }: { accountId?: string; title?: string }) {
  return <p>{accountId ? `new page of ${accountId}` : title}</p>;
});
vi.mock('next/dynamic', () => ({ default: stand }));
vi.mock('@/components/learner/lazy-page', () => ({ lazyPage: stand }));

import { AssignedTreeSwitch } from '@/app/(authed-my-class)/course/assigned/assigned-tree-switch';
import { HomeTreeSwitch } from '@/app/(authed-home)/home/home-tree-switch';
import { PracticeListSwitch } from '@/components/learner/practice-list/practice-list-switch';
import { LEARNER_V2_HINT_PREFIX } from '@/components/learner/skill-hub/use-learner-v2';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const PROFILE = {
  id: 'a', email: 'a@x.test', display_name: 'a', avatar_url: null, role: 'student', is_active: true, onboarding_completed: true,
  target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
  learner_v2_enabled: true,
};
const NEVER = Infinity;
const after = <T,>(ms: number, value: T) => new Promise<T>((resolve) => { if (ms !== NEVER) setTimeout(() => resolve(value), ms); });

/** When the session, the activation check and the profile answer, counted from each request. */
let delays: { session: number; check: number; profile: number };
let shown: string[];

/** Step by 100 ms and write down everything the learner sees on the way. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 100) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(100, left)); });
    const now = document.body.textContent || '';
    if (shown.at(-1) !== now) shown.push(now);
  }
}

const old = <p>old page</p>;
const PAGES = [
  ['/home', () => <HomeTreeSwitch>{old}</HomeTreeSwitch>],
  ['/course/assigned', () => <AssignedTreeSwitch>{old}</AssignedTreeSwitch>],
  ['/reading/test', () => <PracticeListSwitch page="reading-tests">{old}</PracticeListSwitch>],
] as const;

beforeEach(() => {
  vi.useFakeTimers();
  delays = { session: 0, check: 0, profile: 0 };
  shown = [];
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  window.sessionStorage.clear();
  window.localStorage.clear();
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}a`, '1');
  // What supabase-js keeps: the hint is read for this account before the session is.
  window.localStorage.setItem('sb-test-auth-token', JSON.stringify({ user: { id: 'a' }, access_token: 'tok', refresh_token: 'r' }));
  const session = { user: { id: 'a', email: 'a@x.test' }, access_token: 'tok' };
  const getWith = vi.fn((path: string) => {
    if (path === '/auth/check-active') return after(delays.check, { is_active: true });
    if (path === '/auth/me') return after(delays.profile, PROFILE);
    return Promise.resolve({});
  });
  let reads = 0; // only the first read, AuthProvider's own, is slow
  Object.assign(window, {
    api: { base: 'https://api.test', get: getWith, getWith },
    getSupabase: () => ({ auth: {
      getSession: () => { const wait = reads++ ? 0 : delays.session; return after(wait, { data: { session } }); },
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    } }),
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  setAuthMeAccount(null);
  delete (window as { api?: unknown }).api;
  delete (window as { getSupabase?: unknown }).getSupabase;
});

describe.each(PAGES)('%s', (path, tree) => {
  const open = () => {
    window.history.replaceState(null, '', path);
    render(<AuthProvider activationGate>{tree()}</AuthProvider>);
  };

  it('a check that answers after 7.9 s goes from the frame to the new page', async () => {
    delays = { session: 0, check: 7_900, profile: 1_000 };
    open();
    await pass(12_000);
    expect(shown.at(-1)).toBe('new page of a');
    expect(shown).not.toContain('old page');
  });

  it('a 2 s session read and a check that hangs until its 8 s limit never show the old page', async () => {
    delays = { session: 2_000, check: NEVER, profile: 1_000 };
    open();
    await pass(9_900);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatch(/^Đang mở/);
    await pass(3_000);
    expect(shown.at(-1)).toBe('new page of a');
    expect(shown).not.toContain('old page');
  });

  it('no session after 12 s: the old page', async () => {
    delays.session = NEVER;
    open();
    await pass(11_900);
    expect(shown).not.toContain('old page');
    await pass(200);
    expect(shown.at(-1)).toBe('old page');
  });
});

describe.each(PAGES.slice(0, 2))('%s, which waits for the profile', (path, tree) => {
  const open = () => {
    window.history.replaceState(null, '', path);
    render(<AuthProvider activationGate>{tree()}</AuthProvider>);
  };

  it('an account at 7 s and no profile: the old page at 11 s', async () => {
    delays = { session: 7_000, check: 0, profile: NEVER };
    open();
    await pass(10_900);
    expect(shown).not.toContain('old page');
    await pass(300);
    expect(shown.at(-1)).toBe('old page');
  });

  it('an account after the old page is up does not bring the frame back; the profile opens the new page', async () => {
    delays = { session: 13_000, check: 0, profile: 2_000 };
    open();
    await pass(20_000);
    expect(shown).toHaveLength(3);
    expect(shown[0]).toMatch(/^Đang mở/);
    expect(shown.slice(1)).toEqual(['old page', 'new page of a']);
  });
});
