// SPEAKING-UNFINISHED-SAME-TOPIC-1 (item 1318), part C: the room says how long
// to speak before and while the learner records. The real public controller and
// page shell run; the recorder is replaced by one the test ticks by hand.
import { readFileSync } from 'node:fs';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PracticeFullTestBridge } from '@/app/(authed-practice)/practice/session/practice-full-test-bridge';
import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { PracticeSessionBoot } from '@/app/(authed-practice)/practice/session/practice-session-boot';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { installPracticePlayerController } from '@/lib/practice-player-lifecycle.mjs';

const runtime = vi.hoisted(() => ({ router: { push: vi.fn(), replace: vi.fn() }, bootstrap: null as any }));
vi.mock('next/navigation', () => ({ useRouter: () => runtime.router }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/lib/practice-session-bootstrap.mjs', async (original) => ({
  ...await original<typeof import('@/lib/practice-session-bootstrap.mjs')>(),
  loadPracticeBootstrap: vi.fn(async () => runtime.bootstrap),
}));

const script = readFileSync('public/js/practice.js', 'utf8');
const win = () => window as any;
let player: ReturnType<typeof installPracticePlayerController>;
let take: { onTick(seconds: number): void } | null;

beforeEach(() => {
  take = null;
  window.sessionStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  const pen = new Proxy({}, { get: () => () => {}, set: () => true });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => pen) as any);
  const actual = window;
  vi.stubGlobal('window', new Proxy(actual, {
    get: (target, key) => (key === 'location'
      ? { replace: vi.fn(), reload: vi.fn(), search: '?session_id=session-one', pathname: '/practice/session' }
      : Reflect.get(target, key, target)),
  }));
  win().getSupabase = () => ({ auth: {
    getSession: async () => ({ data: { session: { user: { id: 'owner-A', email: null } } } }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: vi.fn() } } }),
  } });
  win().api = Object.fromEntries(['get', 'post', 'getWith', 'postWith', 'uploadWith'].map((method) => [method, vi.fn(async () => [])]));
  win().aver = { reportError: vi.fn() };
  let recording = false;
  win().PracticeRecorder = {
    start: async (options: any) => { take = options; recording = true; return true; },
    stop: () => { recording = false; return true; }, reset: () => { recording = false; }, release: vi.fn(), destroy: vi.fn(),
    isStarting: () => false, isRecording: () => recording, getStream: () => null, getAnalyser: () => null, getElapsed: () => 0,
  };
  win().PracticeSubmission = { ownerId: 'owner-A', submit: vi.fn(), destroy: vi.fn() };
  new Function('window', script)(window);
  player = installPracticePlayerController(window);
});
afterEach(() => {
  cleanup();
  player.cleanup();
  for (const key of ['PracticeApp', 'PracticeRecorder', 'PracticeSubmission', 'PracticeFullTest', 'api', 'getSupabase', '__AVER_RUNTIME_CONFIG__', 'aver']) delete win()[key];
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const shown = (name: string) => {
  const node = document.querySelector<HTMLElement>(`[${name}]`)!;
  expect(node.getAttribute('role')).toBeNull();
  expect(node.getAttribute('aria-live')).toBeNull();
  for (let at: HTMLElement | null = node; at; at = at.parentElement) if (at.style.display === 'none') return '';
  return node.textContent;
};
async function open(sessionData: any, room: boolean) {
  win().__AVER_RUNTIME_CONFIG__ = { examRoomSurfaces: room ? ['speaking'] : [] };
  runtime.bootstrap = {
    source: 'next-native-bootstrap-v1', rendererAffinity: 'next', sessionId: 'session-one', userId: 'owner-A',
    sessionData: { mode: 'practice', part: 1, responses: [], ...sessionData },
    questions: Array.from({ length: sessionData.mode === 'test_full' ? 9 : 1 }, (_, i) => ({ id: `q${i}`, question_text: 'What do you enjoy doing?' })),
  };
  render(<AuthProvider><PracticePageShell player={player.controller} /><PracticeFullTestBridge /><PracticeSessionBoot /></AuthProvider>);
  await waitFor(() => expect(['prep', 'mode-choice']).toContain(player.controller.getStateSnapshot()));
  if (player.controller.getStateSnapshot() === 'mode-choice') await act(async () => { win().PracticeApp.chooseModeAndStart('visual'); });
  await waitFor(() => expect(player.controller.getStateSnapshot()).toBe('prep'));
}
// The room takes the tab's right to write a moment after it opens.
const record = async () => {
  await waitFor(() => expect((document.getElementById('prep-start-btn') as HTMLButtonElement).disabled).toBe(false));
  await act(async () => { win().PracticeApp.goToRecording(); });
  await waitFor(() => expect(take).toBeTruthy());
};
const tick = (seconds: number) => act(() => { take!.onTick(seconds); });

it.each([[false, 'practice'], [true, 'practice'], [false, 'test_part'], [true, 'test_part']])('room %s, %s, Part 1: told before recording, then counted down', async (room, mode) => {
  await open({ mode }, room);
  const start = document.getElementById('prep-start-btn')!;
  expect(shown('data-prep-min-hint')).toBe('Mỗi câu cần nói ít nhất 15 giây.');
  expect(document.querySelector('[data-prep-min-hint]')!.nextElementSibling).toBe(start);
  expect(shown('data-rec-min-hint')).toBe('');
  await record();
  expect(shown('data-prep-min-hint')).toBe('');
  expect(shown('data-rec-min-hint')).toBe('Nói ít nhất 15 giây để được chấm. Còn 15 giây nữa là đủ.');
  tick(9);
  expect(shown('data-rec-min-hint')).toBe('Nói ít nhất 15 giây để được chấm. Còn 6 giây nữa là đủ.');
  tick(15);
  expect(shown('data-rec-min-hint')).toBe('Đã đủ thời gian tối thiểu. Bạn có thể dừng hoặc nói tiếp.');
});

it('Part 3 uses its own minimum', async () => {
  await open({ part: 3 }, false);
  expect(shown('data-prep-min-hint')).toBe('Mỗi câu cần nói ít nhất 25 giây.');
  await record();
  tick(20);
  expect(shown('data-rec-min-hint')).toBe('Nói ít nhất 25 giây để được chấm. Còn 5 giây nữa là đủ.');
});

it.each([
  ['a Full Test', { mode: 'test_full' }], ['homework', { class_assignment_item_id: 'item' }],
  ['a mock exam', { mode: 'test_part', sitting_id: 'sitting' }],
])('%s says nothing', async (_what, sessionData) => {
  await open(sessionData, false);
  expect(shown('data-prep-min-hint')).toBe('');
  await record();
  tick(9);
  expect(shown('data-rec-min-hint')).toBe('');
});
