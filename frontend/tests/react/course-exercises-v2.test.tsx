// /course/exercises under learner_v2: the page picks one tree with the real
// latch, and the same CourseBehavior runs in both shells.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/dynamic', async () => {
  const { lazy, Suspense, createElement } = await import('react');
  return { default: (load: () => Promise<any>, options?: { loading?: () => any }) => {
    const Lazy = lazy(async () => ({ default: await load() }));
    return (props: any) => createElement(Suspense, { fallback: options?.loading?.() ?? null }, createElement(Lazy, props));
  } };
});
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: React.ReactNode }) => <main data-testid="v2-frame">{children}</main>,
}));
const auth = vi.hoisted(() => ({ status: 'signed-in' as string, id: 'learner-a' as string | null }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: auth.status, user: auth.id ? { id: auth.id, email: null } : null }),
}));
const learner = vi.hoisted(() => ({ state: 'on' as 'on' | 'off' | 'pending' }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLocationSearch: () => window.location.search,
  useLearnerV2: () => ({ state: learner.state, accountId: auth.status === 'signed-in' ? auth.id : null }),
}));

import CourseExercisesPage from '@/app/(authed)/course/exercises/page';

const mcq = (i: number) => ({ qid: `Q${i}`, type: 'mcq', subtype: 'A1', skill: 'X', item_key: `k${i}`,
  prompt: `Question ${i}?`, options: ['one', 'two', 'three', 'four'], answer: 0, explain: 'Because.', points: 1 });
const essay = { qid: 'E1', type: 'writing', prompt: 'Write one sentence.', subtype: 'E1' };

type Sent = { account: string | null; path: string; keepalive: boolean };
let sent: Sent[];
let writingOnly: boolean;
let api: Record<string, ReturnType<typeof vi.fn>>;

beforeAll(() => { window.scrollTo = vi.fn() as any; });
beforeEach(() => {
  auth.status = 'signed-in'; auth.id = 'learner-a'; learner.state = 'on'; sent = []; writingOnly = false;
  window.history.replaceState(null, '', '/course/exercises?bank=bank-1&class_item=item-1');
  // Records who is signed in when a request STARTS: that is whose token it takes.
  const record = (keepalive: boolean) => vi.fn(async (path: string, body: any) => {
    sent.push({ account: auth.id, path, keepalive });
    if (path === '/api/quiz/sessions') return { session_id: `sess-${auth.id}` };
    if (path.endsWith('/progress')) return { ok: true, attempts: body.attempts.length };
    return {};
  });
  api = {
    get: vi.fn(async (path: string) => {
      if (path.includes('/course-resume')) return { session_id: null, answered: [], completed: [], item_id: null };
      if (path.startsWith('/api/quiz/course/writing')) return { questions: writingOnly ? [essay] : [], submitted: false, item_id: 'item-1', draft: null };
      if (path.startsWith('/api/quiz/course/pronunciation')) return { exercise: null, latest_attempt: null };
      return { bank: { id: 'bank-1', title: 'Buổi 1' }, questions: writingOnly ? [essay] : [1, 2, 3].map(mcq), mastery: null };
    }),
    // A profile that never answers: the late one is driven by `learner.state`.
    getWith: vi.fn(() => new Promise(() => {})),
    post: record(false), postWith: record(true), patch: vi.fn(async () => ({})),
  };
  (window as any).api = api;
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 't' } } }) } });
});
afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks(); });

const starts = () => sent.filter((row) => row.path === '/api/quiz/sessions');
const settle = () => act(async () => { await new Promise((done) => setTimeout(done, 30)); });

it('v2 shell: one heading, the question, the answer and the next question', async () => {
  render(<CourseExercisesPage />);
  expect(await screen.findByText('Question 1?')).toBeTruthy();
  expect(screen.getByTestId('v2-frame')).toBeTruthy();
  expect(document.querySelector('aver-chrome')).toBeNull();
  expect(screen.getAllByRole('heading', { level: 1 }).map((node) => node.textContent)).toEqual(['Buổi 1']);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /one/ })); });
  expect(await screen.findByText('Chính xác')).toBeTruthy();
  expect(screen.getByText('Because.')).toBeTruthy();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Câu tiếp' })); });
  expect(await screen.findByText('Question 2?')).toBeTruthy();
});

it.each(['flag off', 'view=all'])('%s keeps the old page', async (why) => {
  if (why === 'flag off') learner.state = 'off';
  else window.history.replaceState(null, '', '/course/exercises?bank=bank-1&view=all');
  render(<CourseExercisesPage />);
  expect(await screen.findByText('Question 1?')).toBeTruthy();
  expect(document.querySelector('.cx-wrap')).not.toBeNull();
  expect(screen.queryByTestId('v2-frame')).toBeNull();
});

it('starts nothing while the profile is late, then exactly one session', async () => {
  learner.state = 'pending';
  const view = render(<CourseExercisesPage />);
  await settle();
  expect(api.get).not.toHaveBeenCalled();
  expect(starts()).toHaveLength(0);
  learner.state = 'on';
  view.rerender(<CourseExercisesPage />);
  await screen.findByText('Question 1?');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /two/ })); });
  for (const state of ['pending', 'off'] as const) {
    learner.state = state;
    view.rerender(<CourseExercisesPage />);
  }
  await settle();
  expect(screen.getByText('Chưa đúng')).toBeTruthy();
  expect(screen.getByTestId('v2-frame')).toBeTruthy();
  expect(starts()).toHaveLength(1);
});

it('a late profile change keeps the typed sentence', async () => {
  writingOnly = true;
  const view = render(<CourseExercisesPage />);
  await waitFor(() => expect(document.querySelector('.cw-write')).not.toBeNull());
  const box = () => document.querySelector('.cw-write') as HTMLTextAreaElement;
  fireEvent.input(box(), { target: { value: 'I have lived here since 2020.' } });
  for (const state of ['pending', 'off'] as const) {
    learner.state = state;
    view.rerender(<CourseExercisesPage />);
    expect(box().value).toBe('I have lived here since 2020.');
  }
});

it.each(['on', 'off'] as const)('another account: nothing of the first one is sent with the new token (learner_v2 %s)', async (state) => {
  learner.state = state;
  const view = render(<CourseExercisesPage />);
  await screen.findByText('Question 1?');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /one/ })); });
  await screen.findByText('Chính xác');

  auth.id = 'learner-b';
  view.rerender(<CourseExercisesPage />);
  await waitFor(() => expect(starts().map((row) => row.account)).toEqual(['learner-a', 'learner-b']));
  await settle();
  expect(sent.filter((row) => row.path.includes('sess-learner-a') && row.account !== 'learner-a')).toEqual([]);
});

it('leaving the page with the same account still sends the queued answer', async () => {
  const view = render(<CourseExercisesPage />);
  await screen.findByText('Question 1?');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: /one/ })); });
  await screen.findByText('Chính xác');
  sent.length = 0;
  view.unmount();
  expect(sent).toEqual([{ account: 'learner-a', path: '/api/quiz/sessions/sess-learner-a/progress', keepalive: true }]);
});
