// V2-SECOND-LOAD-REST-1 (962): /speaking?tab=partbpart asks for its topics while
// `/auth/me` is still being read. A refused profile, a rollback or another
// account must drop that list. The switch, the lazy page, the frame and the list
// are the real ones.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }), usePathname: () => '/speaking' }));
const auth = vi.hoisted(() => ({ current: { status: 'signed-in', user: { id: 'a', email: 'a@x.test' } } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth.current }));

import { SkillHubSwitch } from '@/components/learner/skill-hub/skill-hub-switch';
import { LEARNER_V2_HINT_PREFIX } from '@/components/learner/skill-hub/use-learner-v2';
import { setAuthMeAccount } from '@/lib/auth/auth-me-single-flight.mjs';

const profile = (id: string, on: boolean) => ({
  id, email: `${id}@x.test`, display_name: id, avatar_url: null, role: 'student', is_active: true, onboarding_completed: true,
  target_band: null, exam_date: null, self_level: null, preferred_topics: [], permissions: ['practice_part', 'practice_single'],
  vocab_bank_enabled: true, d1_enabled: true, d3_enabled: true, flashcard_enabled: true, vocab_curated_enabled: true,
  learner_v2_enabled: on,
});
type Flight = { who: string; signal?: AbortSignal; resolve: (value: unknown) => void; reject: (error: unknown) => void };
let profiles: Flight[];
let lists: Flight[];
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const tree = () => <SkillHubSwitch skill="speaking"><p>old page</p></SkillHubSwitch>;
const topicsOf = (id: string) => [{ id: `t-${id}`, title: `Topic of ${id}`, category: 'Home', part: 1 }];

beforeEach(async () => {
  // Compiled here, so a busy machine does not eat into a test's wait.
  await import('@/components/learner/speaking-setup/speaking-topics');
  auth.current = { status: 'signed-in', user: { id: 'a', email: 'a@x.test' } };
  profiles = []; lists = [];
  delete (globalThis as { __averAuthMeSingleFlight?: unknown }).__averAuthMeSingleFlight;
  setAuthMeAccount('a');
  window.localStorage.clear();
  for (const id of ['a', 'b']) window.localStorage.setItem(`${LEARNER_V2_HINT_PREFIX}${id}`, '1');
  window.history.replaceState(null, '', '/speaking?tab=partbpart');
  const getWith = vi.fn((path: string, _headers?: unknown, options?: { signal?: AbortSignal }) => new Promise((resolve, reject) => {
    const flight = { who: auth.current.user.id, signal: options?.signal, resolve, reject };
    if (path === '/auth/me') profiles.push(flight);
    if (path === '/topics') lists.push(flight);
  }));
  Object.assign(window, {
    api: { get: getWith, getWith },
    getSupabase: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: `tok-${auth.current.user.id}` } } }) } }),
  });
});
afterEach(() => {
  cleanup();
  window.localStorage.clear(); window.history.replaceState(null, '', '/');
  delete (window as { api?: unknown }).api; delete (window as { getSupabase?: unknown }).getSupabase;
});

it('asks for the topics before the profile answers, once, and shows them after it', async () => {
  render(tree());
  await settle();
  expect([profiles.length, lists.length]).toEqual([1, 1]);
  lists[0].resolve(topicsOf('a'));
  await settle();
  expect(screen.queryByText('Topic of a')).toBeNull();
  profiles[0].resolve(profile('a', true));
  await settle();
  expect(screen.getByText('Topic of a')).toBeTruthy();
  expect([profiles.length, lists.length]).toEqual([1, 1]);
});

it.each([401, 403])('a refused profile (%s) drops the list, whichever answers first', async (status) => {
  render(tree());
  await settle();
  profiles[0].reject(Object.assign(new Error('x'), { status }));
  await settle();
  expect(lists[0].signal?.aborted).toBe(true);
  lists[0].resolve(topicsOf('a'));
  await settle();
  expect(screen.queryByText('Topic of a')).toBeNull();
  expect(screen.queryByText('old page')).toBeNull();
});

it('a rollback drops the list and opens the old page', async () => {
  render(tree());
  await settle();
  lists[0].resolve(topicsOf('a'));
  profiles[0].resolve(profile('a', false));
  await settle();
  expect(screen.getByText('old page')).toBeTruthy();
  expect(screen.queryByText('Topic of a')).toBeNull();
});

it('another account while loading: only its own topics are shown', async () => {
  const view = render(tree());
  await settle();
  auth.current = { status: 'signed-in', user: { id: 'b', email: 'b@x.test' } };
  setAuthMeAccount('b');
  view.rerender(tree());
  await settle();
  expect(lists.map((flight) => flight.who)).toEqual(['a', 'b']);
  expect(lists[0].signal?.aborted).toBe(true);
  lists[0].resolve(topicsOf('a'));
  profiles[0].resolve(profile('a', true));
  lists[1].resolve(topicsOf('b'));
  profiles.at(-1)!.resolve(profile('b', true));
  await settle();
  expect(screen.getByText('Topic of b')).toBeTruthy();
  expect(screen.queryByText('Topic of a')).toBeNull();
});
