// Which screen an address of /speaking and /writing/dashboard opens with learner_v2 on.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/writing/dashboard',
}));
vi.mock('@/components/learner/lazy-page', () => ({
  lazyPage: () => function LazyHub({ skill, accountId }: { skill: string; accountId: string }) {
    return <p>hub {skill} for {accountId}</p>;
  },
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'a', email: null as string | null } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
const flag = vi.hoisted(() => ({ on: true }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string) => ({ id, learner_v2_enabled: flag.on, flags: { learner_v2: flag.on } }),
  subscribeAuthMeProfile: () => () => {},
  sharedAuthMe: vi.fn(),
}));

import { SkillHubSwitch } from '@/components/learner/skill-hub/skill-hub-switch';
import { skillScreen, type Skill, type SkillSubScreen } from '@/lib/skill-hub-model.mjs';

const ALL: SkillSubScreen[] = [
  'writing-bank', 'writing-essays', 'speaking-full-test', 'speaking-topics', 'speaking-history',
];

afterEach(() => {
  cleanup();
  auth.user = { id: 'a', email: null };
  flag.on = true;
  window.history.replaceState(null, '', '/');
});

it.each<[Skill, string, string]>([
  ['writing', '', 'hub'],
  ['writing', '?tab=assignments', 'hub'],
  ['writing', '?tab=prompt-bank', 'writing-bank'],
  ['writing', '?view=all&tab=prompt-bank&task=task1', 'writing-bank'],
  ['writing', '?tab=prompt-bank&prompt=p1', 'writing-bank'],
  ['writing', '?tab=essays&filter=pending', 'writing-essays'],
  ['writing', '?view=all', 'writing-essays'],
  ['writing', '?view=all&assignment_id=A1', 'classic'],
  ['writing', '?tab=prompt-bank&self_practice_prompt_id=p1', 'classic'],
  ['writing', '?compose=1&sample=s', 'classic'],
  ['writing', '?tab=tips&tip_task=task_2&tip_type=outline', 'classic'],
  ['speaking', '', 'hub'],
  ['speaking', '?tab=fulltest', 'speaking-full-test'],
  ['speaking', '?view=all&tab=FullTest', 'speaking-full-test'],
  ['speaking', '?view=all&tab=partbpart&part=2', 'speaking-topics'],
  ['speaking', '?tab=practice', 'speaking-topics'],
  ['speaking', '?view=all', 'speaking-topics'],
  ['speaking', '?tab=history', 'speaking-history'],
  ['speaking', '?session_id=s1', 'hub'],
  ['writing', '?essay_id=e1', 'hub'],
  ['writing', '?tab=tips&tip=t1', 'classic'],
  ['listening', '?view=all', 'classic'],
  ['listening', '', 'hub'],
])('%s %s opens %s, and the existing page while that screen is not built', (skill, search, want) => {
  expect(skillScreen(skill, search, ALL)).toBe(want);
  expect(skillScreen(skill, search)).toBe(want === 'hub' ? 'hub' : 'classic');
});

const open = (skill: Skill, url: string) => {
  window.history.replaceState(null, '', url);
  const tree = () => <SkillHubSwitch skill={skill}><p>existing page</p></SkillHubSwitch>;
  const view = render(tree());
  return () => view.rerender(tree());
};

it.each<[Skill, string]>([
  ['writing', '/writing/dashboard?self_practice_prompt_id=p1'],
  ['writing', '/writing/dashboard?compose=1&sample=s'],
])('flag on, %s: %s reaches the page that can open it, not the hub', (skill, url) => {
  open(skill, url);
  expect(screen.getByText('existing page')).toBeTruthy();
  expect(screen.queryByText(/^hub/)).toBeNull();
});

it.each<[Skill, string]>([
  ['speaking', '/speaking?tab=fulltest'],
])('flag on, %s: %s opens its v2 screen; flag off, the existing page', (skill, url) => {
  open(skill, url);
  expect(screen.queryByText('existing page')).toBeNull();
  expect(screen.queryByText(new RegExp(`^hub ${skill}`))).toBeNull();
  expect(screen.getByText(/for a$/)).toBeTruthy();
  cleanup();
  flag.on = false;
  open(skill, url);
  expect(screen.getByText('existing page')).toBeTruthy();
});

it('the existing page rewriting its own address never swaps the tree', () => {
  const rerender = open('writing', '/writing/dashboard?compose=1');
  window.history.replaceState(null, '', '/writing/dashboard');
  rerender();
  expect(screen.getByText('existing page')).toBeTruthy();
});

it('Back and Forward show the screen of the address they reach', () => {
  const pop = (url: string) => act(() => {
    window.history.replaceState(null, '', url);
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  open('writing', '/writing/dashboard?compose=1');
  pop('/writing/dashboard');
  expect(screen.getByText('hub writing for a')).toBeTruthy();
  pop('/writing/dashboard?compose=1');
  expect(screen.getByText('existing page')).toBeTruthy();
});

it('another account signing in reads the address again', () => {
  const rerender = open('writing', '/writing/dashboard?compose=1');
  window.history.replaceState(null, '', '/writing/dashboard');
  auth.user = { id: 'b', email: null };
  rerender();
  expect(screen.getByText('hub writing for b')).toBeTruthy();
});

it('flag off: every address keeps the existing page', () => {
  flag.on = false;
  open('writing', '/writing/dashboard');
  expect(screen.getByText('existing page')).toBeTruthy();
});
