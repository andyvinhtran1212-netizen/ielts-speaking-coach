// V2-LOAD-SETTLE-1 (1026): /home and /profile show the v2 page the moment its
// code and the profile are here; /profile no longer paints the old page first
// for an account this browser remembers as v2; code that cannot be loaded goes
// to the route's error screen; the phone notice of a full test is measured
// before the first paint. Real hint storage, real /auth/me single flight and
// the real lazy page; auth and the two pages themselves are stubs.
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => '/profile' }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
const auth = vi.hoisted(() => ({ status: 'signed-in' as string, user: { id: 'a', email: 'a@example.test' } as { id: string; email: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));

/** How the page's code arrives: 'ok', or a load that fails. */
const code = vi.hoisted(() => ({ fails: false, asked: 0 }));
const stub = vi.hoisted(() => (name: string) => () => {
  const Page = ({ accountId }: { accountId: string }) => `${name} of ${accountId}`;
  return {
    get default() {
      code.asked += 1;
      if (code.fails) throw new Error('ChunkLoadError');
      return Page;
    },
  };
});
vi.mock('@/app/(authed)/profile/profile-v2', () => stub('new profile')());
vi.mock('@/app/(authed-home)/home/today-v2', () => stub('today')());

import { LEARNER_V2_HINT_PREFIX, LEARNER_V2_HINT_WAIT_MS } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';
import { useFullTestGate } from '@/lib/use-full-test-gate';

type Answer = { v2: boolean } | 'hang';
let answer: Answer;
let reads: number;
let release: (() => void) | null;

const remember = (id: string, value: '1' | '0') => window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}${id}`, value);
const hint = (id: string) => window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}${id}`);
const me = (v2: boolean) => ({
  id: auth.user?.id, email: 'a@example.test', display_name: 'Minh', avatar_url: null, role: 'student', is_active: true,
  onboarding_completed: true, target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
  learner_v2_enabled: v2, flags: { learner_v2: v2 },
});

class RouteBoundary extends Component<{ children: ReactNode }, { failed: string | null }> {
  state = { failed: null as string | null };
  static getDerivedStateFromError(error: Error) { return { failed: error.message }; }
  render() { return this.state.failed ? <p>route error: {this.state.failed}</p> : this.props.children; }
}

/** Fresh modules, so `lazyPage` has not kept code from an earlier test. */
async function open(which: 'profile' | 'home') {
  vi.resetModules();
  const single = await import('@/lib/auth/auth-me-single-flight.mjs');
  single.setAuthMeAccount(auth.user?.id ?? null);
  const Switch = which === 'profile'
    ? (await import('@/app/(authed)/profile/profile-tree-switch')).ProfileTreeSwitch
    : (await import('@/app/(authed-home)/home/home-tree-switch')).HomeTreeSwitch;
  // Everything the page ever put on screen, frame by frame.
  const seen: string[] = [];
  const watch = new MutationObserver(() => seen.push(document.body.textContent ?? ''));
  watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  render(<RouteBoundary><Switch><p>old page</p></Switch></RouteBoundary>);
  seen.push(document.body.textContent ?? '');
  return seen;
}

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, '', '/profile');
  auth.status = 'signed-in';
  auth.user = { id: 'a', email: 'a@example.test' };
  code.fails = false;
  code.asked = 0;
  answer = { v2: true };
  reads = 0;
  release = null;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  (window as { getSupabase?: unknown }).getSupabase = () => ({
    auth: { getSession: async () => ({ data: { session: { access_token: 'tok' } } }) },
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      getWith: vi.fn((path: string) => {
        if (path !== '/auth/me') return Promise.resolve({});
        reads += 1;
        const now = answer;
        return new Promise((resolve) => { if (now !== 'hang') release = () => resolve(me(now.v2)); });
      }),
    },
  });
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  window.localStorage.clear();
  setAuthMeAccount(null);
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  delete (window as { getSupabase?: unknown }).getSupabase;
  vi.restoreAllMocks();
});

describe('/profile', () => {
  it('remembered as v2: the opening frame, then the new page; the old page never shows', async () => {
    remember('a', '1');
    const seen = await open('profile');
    expect((await screen.findByRole('status')).textContent).toContain('Đang mở Hồ sơ');
    await waitFor(() => expect(release).not.toBeNull());
    await act(async () => { release?.(); });
    expect(await screen.findByText('new profile of a')).toBeTruthy();
    expect(seen.join('\n')).not.toContain('old page');
    expect(reads).toBe(1);
  });

  it('the new page is not opened before the profile says so', async () => {
    remember('a', '1');
    answer = 'hang';
    await open('profile');
    await screen.findByRole('status');
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.queryByText(/new profile/)).toBeNull();
  });

  it('turned off since: the old page, and the browser remembers that', async () => {
    remember('a', '1');
    answer = { v2: false };
    await open('profile');
    await waitFor(() => expect(release).not.toBeNull());
    await act(async () => { release?.(); });
    expect(await screen.findByText('old page')).toBeTruthy();
    expect(hint('a')).toBe('0');
    expect(screen.queryByText(/new profile/)).toBeNull();
  });

  it('no profile after four seconds: the old page', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    remember('a', '1');
    answer = 'hang';
    await open('profile');
    await act(async () => { await vi.advanceTimersByTimeAsync(LEARNER_V2_HINT_WAIT_MS + 20); });
    expect(screen.getByText('old page')).toBeTruthy();
  });

  it('not remembered: the old page at once, no read of its own and none of the new code', async () => {
    const seen = await open('profile');
    expect(seen[0]).toBe('old page');
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(screen.getByText('old page')).toBeTruthy();
    expect([reads, code.asked]).toEqual([0, 0]);
  });
});

describe('code that cannot be loaded', () => {
  it.each(['home', 'profile'] as const)('/%s goes to the route error screen, not to an empty page', async (which) => {
    remember('a', '1');
    code.fails = true;
    window.history.replaceState(null, '', `/${which}`);
    await open(which);
    await waitFor(() => expect(release).not.toBeNull());
    await act(async () => { release?.(); });
    expect(await screen.findByText('route error: ChunkLoadError')).toBeTruthy();
  });
});

it('/home: Today is on screen without a timer once the profile and the code are here', async () => {
  remember('a', '1');
  window.history.replaceState(null, '', '/home');
  await open('home');
  await waitFor(() => expect(release).not.toBeNull());
  vi.useFakeTimers();
  await act(async () => { release?.(); });
  expect(screen.getByText('today of a')).toBeTruthy();
});

it('a full test page knows the screen width in its first painted frame', async () => {
  vi.stubGlobal('innerWidth', 390);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', false);
  const host = document.body.appendChild(document.createElement('div'));
  const Page = () => <p>{useFullTestGate().decision}</p>;
  // A mutation callback runs right after the task that drew the page, before the
  // browser can paint; an effect that waits for the paint has not run by then.
  const firstFrame = new Promise<string | null>((resolve) => {
    new MutationObserver((_, watch) => { watch.disconnect(); resolve(host.textContent); }).observe(host, { childList: true });
  });
  const root = createRoot(host);
  root.render(<Page />);
  expect(await firstFrame).toBe('blocked');
  root.unmount();
  host.remove();
  vi.unstubAllGlobals();
});
