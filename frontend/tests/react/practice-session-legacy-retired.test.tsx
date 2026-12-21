// D-442 CORE-PLAYER-LEGACY-RETIRED-GUARD-1, Speaking: a session the server
// pinned to the removed /pages/practice.html must not be sent there (the old
// URL maps back to /practice/session). Same harness as
// practice-session-auth-retention.test.tsx: the real public controller runs.
import { readFileSync } from 'node:fs';
import { StrictMode } from 'react';
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { PracticeSubmissionBridge } from '@/app/(authed-practice)/practice/session/practice-submission-bridge';
import { PracticeFullTestBridge } from '@/app/(authed-practice)/practice/session/practice-full-test-bridge';
import { PracticePageShell } from '@/app/(authed-practice)/practice/session/practice-page-shell';
import { PracticeSessionBoot } from '@/app/(authed-practice)/practice/session/practice-session-boot';
import { AuthProvider } from '@/lib/auth/auth-provider';
import { installPracticePlayerController } from '@/lib/practice-player-lifecycle.mjs';
import { PracticeBootstrapError } from '@/lib/practice-session-bootstrap.mjs';
import { CORE_PLAYER_RETIRED_SPEAKING_MESSAGE } from '@/components/core-player-retired-notice';

const runtime = vi.hoisted(() => ({ router: { push: vi.fn() }, bootstrap: null as any }));
vi.mock('next/navigation', () => ({ useRouter: () => runtime.router }));
vi.mock('next/link', () => ({ default: ({ href, children, ...rest }: any) => <a href={href} {...rest}>{children}</a> }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/lib/practice-session-bootstrap.mjs', async (original) => ({
  ...await original<typeof import('@/lib/practice-session-bootstrap.mjs')>(),
  loadPracticeBootstrap: vi.fn(async () => { if (runtime.bootstrap instanceof Error) throw runtime.bootstrap; return runtime.bootstrap; }),
}));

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

async function mount(withSubmission = false) {
  const view = render(<StrictMode><AuthProvider>
    <PracticePageShell player={player.controller} />
    {withSubmission && <PracticeSubmissionBridge />}
    <PracticeFullTestBridge />
    <PracticeSessionBoot />
  </AuthProvider></StrictMode>);
  return view;
}


it('a session pinned to the retired legacy page shows the notice and never navigates', async () => {
  runtime.bootstrap = new PracticeBootstrapError('renderer_affinity_mismatch', '', { renderer_affinity: 'legacy' });
  await mount();
  await waitFor(() => expect(player.controller.getStateSnapshot()).toBe('error'));
  const panel = document.getElementById('state-error')!;
  expect(panel.classList.contains('active')).toBe(true);
  expect(panel.textContent).toContain(CORE_PLAYER_RETIRED_SPEAKING_MESSAGE);
  // The existing error panel carries the way back to the Speaking list; no new-attempt button.
  expect(panel.querySelector('a[href="/speaking"]')).toBeTruthy();
  expect(panel.textContent).not.toMatch(/Bắt đầu lượt mới/);
  expect(panel.textContent).not.toMatch(/tự đóng/);
  expect(replace).not.toHaveBeenCalled();
  expect(reportError).toHaveBeenCalledTimes(1);
  expect(reportError.mock.calls[0][1]).toEqual({ type: 'core_player_legacy_retired', surface: 'speaking', attempt_id: 'session-one' });
});

it('a Next session opens as before', async () => {
  await mount();
  await waitFor(() => expect(player.controller.getStateSnapshot()).toBe('prep'));
  expect(document.body.textContent).not.toContain(CORE_PLAYER_RETIRED_SPEAKING_MESSAGE);
  expect(replace).not.toHaveBeenCalled();
  expect(reportError).not.toHaveBeenCalled();
});
