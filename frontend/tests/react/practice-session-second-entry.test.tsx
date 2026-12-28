// SPEAKING-SECOND-ENTRY-STUCK-1: the learner leaves the Speaking room inside the
// app and comes back. Next hides the page with <Activity> and keeps its refs, so
// the boot must ask for a fresh document instead of standing on "Đang tải…".
import { Activity, StrictMode } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({ auth: { status: 'signed-in', user: { id: 'u1' } } as any, router: { push: vi.fn() } }));
vi.mock('next/navigation', () => ({ useRouter: () => runtime.router }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => runtime.auth }));

import { PracticeSessionBoot } from '@/app/(authed-practice)/practice/session/practice-session-boot';

const w = window as any;
const init = vi.fn(async (_: any) => {});
const reload = vi.fn();
const replace = vi.fn();
const showState = vi.fn();
const retain = vi.fn(() => true);
let search = '';
let calls: string[] = [];
let questions: () => Promise<unknown[]>;
let pending: ((rows: unknown[]) => void)[] = [];

/** Leaves the question request unanswered until `answer()`. */
const holdQuestions = () => { questions = () => new Promise((resolve) => { pending.push(resolve); }); };
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const answer = async (rows: unknown[] = [{ id: 'q' }]) => { pending.splice(0).forEach((resolve) => resolve(rows)); await settle(); };
const open = (id: string) => { search = `?session_id=${id}`; };
const requests = (tail: string) => calls.filter((call) => call.endsWith(tail));
const startedSessions = () => init.mock.calls.map(([bootstrap]) => bootstrap.sessionId);

beforeEach(() => {
  for (const mock of [init, reload, replace, showState, retain]) mock.mockClear();
  runtime.auth = { status: 'signed-in', user: { id: 'u1' } };
  calls = []; pending = [];
  questions = async () => [{ id: 'q' }];
  open('A');
  vi.stubGlobal('window', new Proxy(window, {
    get: (target, key) => (key === 'location'
      ? { reload, replace, search, pathname: '/practice/session' }
      : Reflect.get(target, key, target)),
  }));
  w.PracticeApp = { init, retainExpiredSession: retain };
  w.PracticePlayer = { showState, updateView: () => true };
  w.PracticeRecorder = { start() {} };
  w.PracticeSubmission = { submit() {} };
  w.PracticeFullTest = { restore() {} };
  w.api = {
    get() {}, post() {}, uploadWith() {},
    postWith: async (path: string) => {
      calls.push(path);
      return path.endsWith('/generate') ? [{ id: 'generated' }] : { renderer_affinity: 'next' };
    },
    getWith: async (path: string) => {
      calls.push(path);
      return path.endsWith('/questions') ? questions() : { id: path.split('/')[2], mode: 'practice' };
    },
  };
});

afterEach(() => {
  cleanup();
  for (const key of ['PracticeApp', 'PracticePlayer', 'PracticeRecorder', 'PracticeSubmission', 'PracticeFullTest', 'api']) delete w[key];
  vi.unstubAllGlobals();
});

function room(strict = false) {
  const ui = (mode: 'visible' | 'hidden') => {
    const page = <Activity mode={mode}><PracticeSessionBoot /></Activity>;
    return strict ? <StrictMode>{page}</StrictMode> : page;
  };
  const view = render(ui('visible'));
  return {
    settle,
    leave: async () => { view.rerender(ui('hidden')); await settle(); },
    enter: async (id?: string) => { if (id) open(id); view.rerender(ui('visible')); await settle(); },
    auth: async (value: unknown) => { runtime.auth = value; view.rerender(ui('visible')); await settle(); },
  };
}

it.each([['the same session', 'A'], ['another session', 'B']])('an opened room, left and opened again with %s, loads the page once', async (_, next) => {
  const page = room(); await settle();
  expect(startedSessions()).toEqual(['A']);
  await page.leave();
  expect(reload).not.toHaveBeenCalled();
  await page.enter(next);
  expect(reload).toHaveBeenCalledTimes(1);
  expect(startedSessions()).toEqual(['A']);
});

it('left while A is loading, opened with B: loads the page and never starts A', async () => {
  holdQuestions();
  const page = room(); await settle();
  await page.leave();
  await page.enter('B');
  expect(reload).toHaveBeenCalledTimes(1);
  await answer();
  // The page takes a moment to unload; a sign-in refresh in between starts nothing.
  await page.auth({ status: 'signed-in', user: { id: 'u1' } });
  await page.auth({ status: 'initial-loading', user: null });
  await page.auth({ status: 'signed-in', user: { id: 'u1' } });
  expect(init).not.toHaveBeenCalled();
});

it('left before the scripts are ready: the boot still asks for the session it was opened with', async () => {
  const app = w.PracticeApp; delete w.PracticeApp;
  const page = room(); await settle();
  await page.leave();
  search = '';
  w.PracticeApp = app;
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 300)); });
  expect(calls[0]).toBe('/sessions/A/renderer-affinity');
  expect(replace).not.toHaveBeenCalled();
});

it('left and opened again while the same session is loading: one set of questions, one start', async () => {
  holdQuestions();
  const page = room(); await settle();
  await page.leave();
  await page.enter();
  await answer([]);
  expect(reload).not.toHaveBeenCalled();
  expect(requests('/questions/generate')).toHaveLength(1);
  expect(startedSessions()).toEqual(['A']);
});

it('questions that arrive while the room is hidden: the next visit loads the page', async () => {
  holdQuestions();
  const page = room(); await settle();
  await page.leave();
  await answer();
  expect(init).not.toHaveBeenCalled();
  await page.enter();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(init).not.toHaveBeenCalled();
});

it('a room that failed to open is loaded again, without the old error', async () => {
  questions = async () => { throw Object.assign(new Error('down'), { status: 503 }); };
  const page = room(); await settle();
  expect(showState).toHaveBeenCalledWith('error');
  await page.leave();
  showState.mockClear();
  await page.enter();
  expect(reload).toHaveBeenCalledTimes(1);
  expect(showState).not.toHaveBeenCalled();
});

it('StrictMode: the first visit does not reload and claims the session once', async () => {
  room(true); await settle();
  expect(reload).not.toHaveBeenCalled();
  expect(requests('/renderer-affinity')).toHaveLength(1);
  expect(startedSessions()).toEqual(['A']);
});

it('sign-in changes while the room is shown never reload it', async () => {
  const page = room(); await settle();
  await page.auth({ status: 'signed-in', user: { id: 'u1' } });
  await page.auth({ status: 'signed-out', user: null });
  expect(retain).toHaveBeenCalledTimes(1);
  await page.auth({ status: 'initial-loading', user: null });
  await page.auth({ status: 'signed-in', user: { id: 'u1' } });
  expect(reload).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(startedSessions()).toEqual(['A']);
});

it('a room resumed while loading does not reload on a later sign-in change', async () => {
  holdQuestions();
  const page = room(); await settle();
  await page.leave();
  await page.enter();
  await answer();
  await page.auth({ status: 'initial-loading', user: null });
  await page.auth({ status: 'signed-in', user: { id: 'u1' } });
  expect(reload).not.toHaveBeenCalled();
  expect(startedSessions()).toEqual(['A']);
});

it('signed out by the time they come back: goes to the login page', async () => {
  const page = room(); await settle();
  await page.leave();
  runtime.auth = { status: 'signed-out', user: null };
  await page.enter();
  expect(replace).toHaveBeenCalledWith('/login');
  expect(retain).not.toHaveBeenCalled();
});

it('sign-in still loading when they come back: waits, then loads the page', async () => {
  const page = room(); await settle();
  await page.leave();
  runtime.auth = { status: 'initial-loading', user: null };
  await page.enter('B');
  expect(reload).not.toHaveBeenCalled();
  await page.auth({ status: 'signed-in', user: { id: 'u1' } });
  expect(reload).toHaveBeenCalledTimes(1);
});
