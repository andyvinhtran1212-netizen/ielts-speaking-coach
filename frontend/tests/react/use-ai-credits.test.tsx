import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// TOPBAR-CREDITS-1 (item 691): the number of AI grading credits on the learner bar.

const nav = vi.hoisted(() => ({ path: '/home' }));
vi.mock('next/navigation', () => ({ usePathname: () => nav.path }));

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: '' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'A', email: 'a@example.test' } }),
}));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  LEARNER_V2_HINT_WAIT_MS: 1000,
  useLocationSearch: () => '',
  useLearnerV2HintWait: () => ({ state: 'loading', accountId: 'A', waiting: true }),
}));

const PATH = '/api/me/credits/summary';
type Answer = { resolve: (body: unknown) => void; reject: (error: Error) => void };
let answers: Answer[];
let getWith: ReturnType<typeof vi.fn>;
let Bar: (props: { account: string | null }) => React.ReactNode;

beforeEach(async () => {
  vi.resetModules(); // the count lives as long as the tab
  nav.path = '/home';
  answers = [];
  getWith = vi.fn(() => new Promise((resolve, reject) => { answers.push({ resolve, reject }); }));
  Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
  const { useAiCredits } = await import('@/lib/use-ai-credits');
  const { AiCreditsIndicator } = await import('@/components/ui/shell/ai-credits');
  Bar = function CreditsBar({ account }) {
    return <div data-testid="bar"><AiCreditsIndicator credits={useAiCredits(account)} /></div>;
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as any).api;
});

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve)); });
const answer = async (index: number, body: unknown) => { answers[index].resolve(body); await settle(); };
const shown = () => screen.getByTestId('bar').textContent;
const metered = (remaining: number) => ({ status: 'metered', remaining });

it.each([
  ['a metered account', metered(12), 'Lượt chấm AI còn Lượt AI 12'],
  ['a metered account with none left', metered(0), 'Lượt chấm AI còn Lượt AI 0'],
  ['an account that is not metered', { status: 'not_metered', remaining: null }, ''],
  ['an account with no usable pack', { status: 'none', remaining: 0 }, ''],
  ['a balance the server could not read', { status: 'unknown', remaining: null }, ''],
  ['a metered answer without a number', { status: 'metered', remaining: null }, ''],
])('%s', async (_name, body, text) => {
  render(<Bar account="A" />);
  await settle();
  expect(getWith.mock.calls.map(([path]) => path)).toEqual([PATH]);
  expect(shown()).toBe(''); // nothing while loading: no dash, no made-up 0
  await answer(0, body);
  expect(shown()).toBe(text);
});

it('a failed read hides the number', async () => {
  render(<Bar account="A" />);
  await settle();
  answers[0].reject(new Error('503'));
  await settle();
  expect(shown()).toBe('');
});

it('a read that never answers ends, so the next page reads again', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const view = render(<Bar account="A" />);
  await wait(0);
  await wait(15_000);
  nav.path = '/writing';
  view.rerender(<Bar account="A" />);
  await wait(0);
  expect(getWith).toHaveBeenCalledTimes(2);
  answers[1].resolve(metered(4));
  await wait(0);
  expect(shown()).toBe('Lượt chấm AI còn Lượt AI 4');
});

it('signed out: nothing is read', async () => {
  render(<Bar account={null} />);
  await settle();
  expect(getWith).not.toHaveBeenCalled();
});

it('another account: the old number goes at once, and its late answer is ignored', async () => {
  const view = render(<Bar account="A" />);
  await settle();
  await answer(0, metered(12));
  nav.path = '/speaking';
  view.rerender(<Bar account="A" />);
  await settle(); // a second read for A is on its way
  view.rerender(<Bar account="B" />);
  expect(shown()).toBe('');
  await settle();
  await answer(2, metered(3));
  await answer(1, metered(11));
  expect(shown()).toContain('3');
  expect(shown()).not.toContain('11');
});

it('another page reads again and keeps the number meanwhile', async () => {
  const view = render(<Bar account="A" />);
  await settle();
  await answer(0, metered(12));
  nav.path = '/writing/dashboard';
  view.rerender(<Bar account="A" />);
  await settle();
  expect(getWith).toHaveBeenCalledTimes(2);
  expect(shown()).toContain('12');
  await answer(1, metered(11));
  expect(shown()).toContain('11');
});

it('two frames share one read', async () => {
  render(<Bar account="A" />);
  const second = render(<div><Bar account="A" /></div>);
  await settle();
  expect(getWith).toHaveBeenCalledTimes(1);
  second.unmount();
});

it('coming back to the tab reads again only after a minute; coming back from the page cache always does', async () => {
  const now = vi.spyOn(Date, 'now');
  now.mockReturnValue(1_000_000);
  render(<Bar account="A" />);
  await settle();
  await answer(0, metered(12));

  now.mockReturnValue(1_059_000);
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  expect(getWith).toHaveBeenCalledTimes(1);

  now.mockReturnValue(1_060_000);
  document.dispatchEvent(new Event('visibilitychange'));
  await settle();
  expect(getWith).toHaveBeenCalledTimes(2);
  await answer(1, metered(10));
  expect(shown()).toContain('10');

  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  await settle();
  expect(getWith).toHaveBeenCalledTimes(3);
  now.mockRestore();
});

const onTheBar = () => document.querySelector('header [data-credits]')?.textContent;

it('the review frame puts the number on its bar', async () => {
  const { default: ReviewV2Frame } = await import('@/components/review-v2/review-v2-frame');
  render(<ReviewV2Frame accountId="A" learner={{ name: 'Minh Anh', email: 'a@example.test', initials: 'MA' }} isAdmin={false}><p>Bài chữa</p></ReviewV2Frame>);
  await settle();
  await answer(0, metered(7));
  expect(onTheBar()).toContain('7');
});

it('a skill page that is still opening puts the number on its bar', async () => {
  const { SkillHubSwitch } = await import('@/components/learner/skill-hub/skill-hub-switch');
  render(<SkillHubSwitch skill="speaking"><p>Trang cũ</p></SkillHubSwitch>);
  await settle();
  await answer(0, metered(8));
  expect(onTheBar()).toContain('8');
});
