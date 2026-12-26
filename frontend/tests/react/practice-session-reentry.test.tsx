// SPEAKING-ROOM-REENTRY-1: coming back to a Speaking session page. The real
// public controller and page shell run; only the session read is supplied.
import { readFileSync } from 'node:fs';
import { Activity, StrictMode } from 'react';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PracticeSubmissionBridge } from '@/app/(authed-practice)/practice/session/practice-submission-bridge';
import { PracticeFullTestBridge } from '@/app/(authed-practice)/practice/session/practice-full-test-bridge';
import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { PracticeSessionBoot } from '@/app/(authed-practice)/practice/session/practice-session-boot';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { installPracticePlayerController } from '@/lib/practice-player-lifecycle.mjs';
import { PracticeBootstrapError } from '@/lib/practice-session-bootstrap.mjs';
import { DEFAULT_REQUEST_TIMEOUT_MS } from '@/lib/request-with-timeout.mjs';

const runtime = vi.hoisted(() => ({ router: { push: vi.fn(), replace: vi.fn() }, bootstrap: null as any, frame: null as any }));
vi.mock('next/navigation', () => ({ useRouter: () => runtime.router }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/lib/practice-session-bootstrap.mjs', async (original) => ({
  ...await original<typeof import('@/lib/practice-session-bootstrap.mjs')>(),
  loadPracticeBootstrap: vi.fn(async () => { if (runtime.bootstrap instanceof Error) throw runtime.bootstrap; return runtime.bootstrap; }),
}));

// The room chunk is always the real one. A test that needs it late holds the boot's wait for it:
// holding the module itself is not steady, since the page asks for it twice at the same time and
// Vitest may give the second request the real module while a mock factory is still waiting.
vi.mock('@/lib/request-with-timeout.mjs', async (original) => {
  const real = await original<typeof import('@/lib/request-with-timeout.mjs')>();
  return { ...real, withDeadline: (work: any, options?: any) => real.withDeadline(Promise.all([work, runtime.frame]).then(([value]) => value), options) };
});

const script = readFileSync('public/js/practice.js', 'utf8');
const session = (id: string) => ({ user: { id, email: null } });
let notify: (event: string, session: unknown) => void;
let player: ReturnType<typeof installPracticePlayerController>;
const win = () => window as any;
const replace = vi.fn();
const reload = vi.fn();
const submit = vi.fn();
const reportError = vi.fn();

beforeEach(() => {
  runtime.frame = null;
  window.sessionStorage.clear();
  window.localStorage.clear();
  replace.mockReset(); reload.mockReset(); submit.mockReset();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const actualWindow = window;
  vi.stubGlobal('window', new Proxy(actualWindow, {
    get(target, key) {
      if (key === 'location') return { replace, reload, search: '?session_id=session-one', pathname: '/practice/session' };
      return Reflect.get(target, key, target);
    },
  }));
  win().__AVER_RUNTIME_CONFIG__ = { examRoomSurfaces: ['speaking'] };
  win().getSupabase = () => ({ auth: {
    getSession: async () => ({ data: { session: session('owner-A') } }),
    onAuthStateChange: (fn: typeof notify) => {
      notify = fn;
      return { data: { subscription: { unsubscribe: vi.fn() } } };
    },
  } });
  win().api = Object.fromEntries(['get', 'post', 'getWith', 'postWith', 'uploadWith'].map((method) => [method, vi.fn(async () => [])]));
  win().aver = { reportError }; reportError.mockReset();
  win().PracticeRecorder = { start: vi.fn(), release: vi.fn() };
  win().PracticeSubmission = { ownerId: 'owner-A', submit, destroy: vi.fn() };
  HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  HTMLDialogElement.prototype.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  // Run the whole public controller, including its exported retention method.
  new Function('window', script)(window);
  player = installPracticePlayerController(window);
  runtime.bootstrap = {
    source: 'next-native-bootstrap-v1', rendererAffinity: 'next',
    sessionId: 'session-one', userId: 'owner-A',
    sessionData: { mode: 'test_full', part: 1, responses: [] },
    questions: Array.from({ length: 9 }, (_, i) => ({ id: `question-${i}`, question_text: 'What do you enjoy doing?' })),
  };
});

afterEach(() => {
  cleanup();
  player.cleanup();
  for (const key of ['PracticeApp', 'PracticeRecorder', 'PracticeSubmission', 'PracticeFullTest', 'api', 'getSupabase', '__AVER_RUNTIME_CONFIG__', 'aver']) delete win()[key];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function Page({ mode }: { mode: 'visible' | 'hidden' }) {
  return (
    <StrictMode><AuthProvider><Activity mode={mode}>
      {/* @ts-ignore: the site menu is a custom element. */}
      <aver-chrome />
      <PracticePageShell player={player.controller} />
      <PracticeFullTestBridge />
      <PracticeSessionBoot />
    </Activity></AuthProvider></StrictMode>
  );
}
const menu = () => document.querySelector<HTMLElement>('aver-chrome')!;
const state = () => player.controller.getStateSnapshot();
const roomOff = () => { win().__AVER_RUNTIME_CONFIG__ = { examRoomSurfaces: [] }; };

it('room on: the old menu is gone before the room arrives and the player waits for the room', async () => {
  let arrive = () => {};
  runtime.frame = new Promise<void>((resolve) => { arrive = resolve; });
  const init = vi.spyOn(win().PracticeApp, 'init');
  render(<Page mode="visible" />);
  expect(menu().style.display).toBe('none');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
  expect(init).not.toHaveBeenCalled();
  expect(state()).not.toBe('prep');
  await act(async () => { arrive(); });
  await waitFor(() => expect(state()).toBe('prep'));
  expect(init).toHaveBeenCalledTimes(1);
  expect(init).toHaveBeenCalledWith(expect.objectContaining({ examRoomMode: true }));
  await waitFor(() => expect(document.body.textContent).toContain('Leave test'));
  expect(menu().style.display).toBe('none');
});

it.each(['on', 'off'])('room %s: coming back to a started session loads the page again', async (room) => {
  if (room === 'off') roomOff();
  const view = render(<Page mode="visible" />);
  await waitFor(() => expect(state()).toBe('prep'));
  view.rerender(<Page mode="hidden" />);
  expect(reload).not.toHaveBeenCalled();
  view.rerender(<Page mode="visible" />);
  await waitFor(() => expect(reload).toHaveBeenCalled()); // StrictMode replays effects, so not "once"
});

it('auth refreshes and re-renders during a session never reload the page', async () => {
  const view = render(<Page mode="visible" />);
  await waitFor(() => expect(state()).toBe('prep'));
  act(() => notify('TOKEN_REFRESHED', session('owner-A')));
  act(() => notify('SIGNED_IN', session('owner-A')));
  view.rerender(<Page mode="visible" />);
  expect(reload).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

it.each(['on', 'off'])('room %s: a finished session goes to its result page and shows no error', async (room) => {
  if (room === 'off') roomOff();
  runtime.bootstrap = new PracticeBootstrapError('session_closed', '', { destination: '/result?id=session-one' });
  render(<Page mode="visible" />);
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/result?id=session-one'));
  expect(state()).not.toBe('error');
  expect(reportError).not.toHaveBeenCalled();
});

it('a session that cannot be opened shows the reason under the site menu', async () => {
  runtime.bootstrap = new PracticeBootstrapError('session_not_found', 'Không tìm thấy bài nói này.', { status: 404 });
  render(<Page mode="visible" />);
  await waitFor(() => expect(state()).toBe('error'));
  expect(document.getElementById('state-error')!.textContent).toContain('Không tìm thấy bài nói này.');
  expect(menu().style.display).toBe('');
});

it('room on: a server that never answers gives the menu back, and a late answer still opens the room without it', async () => {
  let answer = (_: unknown) => {};
  const late = runtime.bootstrap;
  runtime.bootstrap = new Promise((resolve) => { answer = resolve; });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    render(<Page mode="visible" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS - 1000); });
    expect(menu().style.display).toBe('none');
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(menu().style.display).toBe('');
    await act(async () => { answer(late); });
    await waitFor(() => expect(document.body.textContent).toContain('Leave test'));
    expect(menu().style.display).toBe('none');
    await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS); });
    expect(menu().style.display).toBe('none');
  } finally { vi.useRealTimers(); }
});

it('a room that is open keeps the menu hidden', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    render(<Page mode="visible" />);
    await waitFor(() => expect(document.body.textContent).toContain('Leave test'));
    await act(async () => { await vi.advanceTimersByTimeAsync(DEFAULT_REQUEST_TIMEOUT_MS); });
    expect(menu().style.display).toBe('none');
  } finally { vi.useRealTimers(); }
});

it('room off: the menu stays and the player is told so', async () => {
  roomOff();
  const init = vi.spyOn(win().PracticeApp, 'init');
  render(<Page mode="visible" />);
  expect(menu().style.display).toBe('');
  await waitFor(() => expect(state()).toBe('prep'));
  expect(init).toHaveBeenCalledWith(expect.objectContaining({ examRoomMode: false }));
  expect(menu().style.display).toBe('');
});

it('leaving the page gives the menu back', () => {
  const view = render(<Page mode="visible" />);
  const element = menu();
  expect(element.style.display).toBe('none');
  view.unmount();
  expect(element.style.display).toBe('');
});

it('result pages replace the finished session in history; other pages are pushed', async () => {
  const init = vi.spyOn(win().PracticeApp, 'init');
  render(<Page mode="visible" />);
  await waitFor(() => expect(init).toHaveBeenCalled());
  const { navigate } = init.mock.calls[0][0] as any;
  runtime.router.push.mockReset(); runtime.router.replace.mockReset();
  navigate('/result?id=1');
  navigate('/speaking/full-test/result?p1=1');
  expect(runtime.router.replace.mock.calls).toEqual([['/result?id=1'], ['/speaking/full-test/result?p1=1']]);
  navigate('/speaking');
  navigate('/practice/session?session_id=2');
  expect(runtime.router.push.mock.calls).toEqual([['/speaking'], ['/practice/session?session_id=2']]);
});
