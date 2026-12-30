// A browser that remembers learner_v2 as on opens the v2 page while /auth/me is
// still being read. The way back to the classic page must survive that: after a
// rollback the v2 page may throw, or the profile may fail once.
import { act, cleanup, render, screen } from '@testing-library/react';
import { Component, useEffect, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => '/speaking' }));
const auth = vi.hoisted(() => ({ current: { status: 'signed-in', user: { id: 'a', email: 'a@x.test' } } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.current }));
const page = vi.hoisted(() => ({ mounts: [] as string[], breaks: [] as string[] }));
// Every lazy page is this probe; the waiting frame shows its title.
vi.mock('@/components/learner/lazy-page', () => ({
  lazyPage: () => function Lazy({ accountId }: { accountId: string }) { return <Probe accountId={accountId} />; },
}));
vi.mock('next/dynamic', () => ({ default: () => function Frame({ title }: { title: string }) { return <p>{title}</p>; } }));

function Probe({ accountId }: { accountId: string }) {
  useEffect(() => { page.mounts.push(accountId); }, [accountId]);
  if (page.breaks.includes(accountId)) throw new Error('v2 page broke');
  return <p>new page of {accountId}</p>;
}

import { LearnerPageSwitch } from '@/components/learner/learner-page-switch';
import { PracticeListSwitch } from '@/components/learner/practice-list/practice-list-switch';
import { SkillHubSwitch } from '@/components/learner/skill-hub/skill-hub-switch';
import { LEARNER_V2_HINT_PREFIX, LEARNER_V2_HINT_WAIT_MS, PROFILE_RETRY_MS } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const profile = (id: string, on: boolean) => ({
  id, email: `${id}@x.test`, display_name: id, avatar_url: null, role: 'student', is_active: true, onboarding_completed: true,
  target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: [],
  vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
  learner_v2_enabled: on,
});

class RouteBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p>route error</p> : this.props.children; }
}

type Answer = { resolve: (value: unknown) => void; reject: (error: unknown) => void };
let answers: Answer[];
const hintOf = (id: string) => window.localStorage.getItem(`${LEARNER_V2_HINT_PREFIX}${id}`);
const pass = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const answer = async (id: string, on: boolean) => { answers.at(-1)!.resolve(profile(id, on)); await pass(); };
const fail = async (status: number) => { answers.at(-1)!.reject(Object.assign(new Error('x'), { status })); await pass(); };

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  auth.current = { status: 'signed-in', user: { id: 'a', email: 'a@x.test' } };
  page.mounts = []; page.breaks = []; answers = [];
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  setAuthMeAccount('a');
  window.localStorage.clear();
  window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}a`, '1');
  const getWith = vi.fn((path: string) => path === '/auth/me'
    ? new Promise((resolve, reject) => { answers.push({ resolve, reject }); }) : Promise.resolve({}));
  Object.assign(window, {
    api: { get: getWith, getWith },
    getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: `tok-${auth.current.user.id}` } } }) } }),
  });
});
afterEach(() => {
  cleanup(); vi.useRealTimers(); vi.restoreAllMocks();
  window.localStorage.clear(); window.history.replaceState(null, '', '/');
  delete (window as { api?: unknown }).api; delete (window as { getSupabase?: unknown }).getSupabase;
});

const old = <p>old page</p>;
describe.each([
  ['LearnerPageSwitch', () => <LearnerPageSwitch waitingTitle="Đang mở trang" renderV2={(id) => <Probe accountId={id} />}>{old}</LearnerPageSwitch>],
  ['PracticeListSwitch', () => <PracticeListSwitch page="vocabulary-hub">{old}</PracticeListSwitch>],
  ['SkillHubSwitch', () => <SkillHubSwitch skill="listening">{old}</SkillHubSwitch>],
])('%s', (_name, tree) => {
  const mount = async () => {
    const view = render(<RouteBoundary>{tree()}</RouteBoundary>);
    await pass();
    return view;
  };

  it('opens the new page before the profile answers and never mounts it twice', async () => {
    await mount();
    expect(screen.getByText('new page of a')).toBeTruthy();
    expect(answers).toHaveLength(1);
    await answer('a', true);
    expect(screen.getByText('new page of a')).toBeTruthy();
    expect(page.mounts).toEqual(['a']);
    expect(answers).toHaveLength(1);
  });

  it('a profile that says off goes back to the old page and corrects the hint', async () => {
    await mount();
    await answer('a', false);
    expect(screen.getByText('old page')).toBeTruthy();
    expect(hintOf('a')).toBe('0');
  });

  it('a failed profile keeps the new page and is read again, so a rollback still arrives', async () => {
    await mount();
    await fail(500);
    await pass(PROFILE_RETRY_MS - 100);
    expect(screen.getByText('new page of a')).toBeTruthy();
    expect(answers).toHaveLength(1);
    await pass(200);
    expect(answers).toHaveLength(2);
    await fail(500);
    window.dispatchEvent(new Event('online'));
    await pass();
    expect(answers).toHaveLength(3);
    await answer('a', false);
    expect(screen.getByText('old page')).toBeTruthy();
    expect(page.mounts).toEqual(['a']);
    await pass(120_000);
    expect(answers).toHaveLength(3);
  });

  it('a new page that breaks waits for the profile, and off leads to the old page', async () => {
    page.breaks = ['a'];
    await mount();
    expect(screen.queryByText('route error')).toBeNull();
    expect(screen.queryByText('old page')).toBeNull();
    expect(screen.getByText(/^Đang mở/)).toBeTruthy();
    await answer('a', false);
    expect(screen.getByText('old page')).toBeTruthy();
    expect(hintOf('a')).toBe('0');
  });

  it('a broken new page with a slow profile opens the old page after the wait', async () => {
    page.breaks = ['a'];
    await mount();
    await pass(LEARNER_V2_HINT_WAIT_MS + 10);
    expect(screen.getByText('old page')).toBeTruthy();
  });

  it('a broken new page with the flag really on is a route error, as before', async () => {
    page.breaks = ['a'];
    await mount();
    await answer('a', true);
    expect(screen.getByText('route error')).toBeTruthy();
  });

  it('an account switch while waiting drops the page and the error of the first account', async () => {
    page.breaks = ['a'];
    window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}b`, '1');
    const view = await mount();
    const first = answers[0];
    auth.current = { status: 'signed-in', user: { id: 'b', email: 'b@x.test' } };
    setAuthMeAccount('b');
    view.rerender(<RouteBoundary>{tree()}</RouteBoundary>);
    await pass();
    expect(screen.getByText('new page of b')).toBeTruthy();
    first.resolve(profile('a', false));
    await pass();
    expect(screen.getByText('new page of b')).toBeTruthy();
    await answer('b', true);
    expect(page.mounts).toEqual(['b']);
  });

  it.each([401, 403])('a refused profile (%s) holds the loading frame, never the old page', async (status) => {
    await mount();
    await fail(status);
    await pass(LEARNER_V2_HINT_WAIT_MS + PROFILE_RETRY_MS);
    expect(screen.queryByText('old page')).toBeNull();
    expect(screen.queryByText('new page of a')).toBeNull();
    expect(screen.getByText(/^Đang mở/)).toBeTruthy();
    expect(answers).toHaveLength(1);
  });

  it('without a remembered hint, or with ?view=all, the old page is shown as before', async () => {
    window.history.replaceState(null, '', '/?view=all');
    const forced = await mount();
    expect(screen.getByText('old page')).toBeTruthy();
    forced.unmount();
    window.history.replaceState(null, '', '/');
    window.localStorage.clear();
    await mount();
    expect(screen.getByText('old page')).toBeTruthy();
    expect(page.mounts).toEqual([]);
  });
});
