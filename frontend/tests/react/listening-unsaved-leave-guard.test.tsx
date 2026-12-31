import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { navigationGuardBlocks } from '@/lib/navigation-guard';

// LISTENING-UNSAVED-LEAVE-GUARD-1 (D-330, backlog 301): the normal Listening
// surface asks before leaving while answers are unsaved, and never once the
// attempt is submitting or finished.

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-1', email: 'learner1@aver.test' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
// Records what the page asks for while keeping the real guard behaviour.
const guardRequests = vi.hoisted(() => [] as boolean[]);
vi.mock('@/lib/use-unsaved-answers-leave-guard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-unsaved-answers-leave-guard')>();
  return {
    useUnsavedAnswersLeaveGuard: (active: boolean) => {
      guardRequests.push(active);
      actual.useUnsavedAnswersLeaveGuard(active);
    },
  };
});

const paper = {
  id: 'lis-guard-1',
  title: 'Listening Leave Guard Test',
  test_type: 'practice',
  audio_url: 'https://fixture.test/audio.mp3',
  sections: [{
    section_num: 1,
    title: 'Part 1',
    exercises: [{
      id: 'ex-1',
      exercise_type: 'dictation_gap_fill',
      payload: { questions: [{ q_num: 1, prompt: 'First word ____' }, { q_num: 2, prompt: 'Second word ____' }] },
    }],
  }],
};

const attempt = { attempt_id: 'att-1', started_at: new Date().toISOString(), answers: [], renderer_affinity: 'next', attempt_purpose: 'practice' };

type Deferred = { resolve(value?: unknown): void; reject(error: unknown): void };
let saves: Deferred[];
let api: Record<string, any>;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  saves = [];
  guardRequests.length = 0;
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
  api = {
    base: 'https://api.aver.test',
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: 'att-1', protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt };
      return { attempt_id: 'att-1', status: 'in_progress' };
    }),
    get: vi.fn(async (path: string) => (path.includes('/in-progress') ? { attempt } : paper)),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) throw Object.assign(new Error('Not found'), { status: 404 });
      if (path.endsWith('/submit')) return { attempt_id: 'att-1', score: 0, total: 2, band: 0, answers: [] };
      return attempt;
    }),
    // Every answer save waits until the test settles it.
    patchWith: vi.fn(() => new Promise((resolve, reject) => { saves.push({ resolve, reject }); })),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', {
    configurable: true,
    value: { attach: vi.fn(async () => {}), sectionElapsedSeconds: vi.fn(() => 0) },
  });
});

afterEach(async () => {
  cleanup();
  // The page keeps its writing lock until its last saves have answered.
  await flush();
  for (const save of saves) save.resolve({ ok: true });
  await flush();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  delete (navigator as any).onLine;
  window.history.replaceState(null, '', '/');
});

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) await act(async () => { await Promise.resolve(); });
}

async function openAndResume(examRoom = false, url = '/listening/test/session?id=lis-guard-1') {
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: examRoom ? ['listening'] : [] };
  window.history.replaceState(null, '', url);
  const view = render(<ListeningTestSession />);
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  const input = (await screen.findByLabelText('Answer 1')) as HTMLInputElement;
  await flush();
  return { input, view };
}

async function typeAndSave(input: HTMLInputElement, value: string) {
  fireEvent.change(input, { target: { value } });
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  await flush();
}

function beforeUnloadBlocked() {
  const event = new Event('beforeunload', { cancelable: true }) as BeforeUnloadEvent;
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

describe('LISTENING-UNSAVED-LEAVE-GUARD-1 normal surface', () => {
  it('asks before leaving while an answer is pending and stops once the server acknowledges it', async () => {
    const { input } = await openAndResume();
    expect(navigationGuardBlocks()).toBe(false);

    await typeAndSave(input, 'library');
    expect(saves).toHaveLength(1);
    expect(beforeUnloadBlocked()).toBe(true);
    expect(navigationGuardBlocks()).toBe(true);

    await act(async () => { saves[0].resolve({ ok: true }); });
    await flush();
    expect(document.querySelector('.ft-unsaved-note')).toBeNull();
    expect(beforeUnloadBlocked()).toBe(false);
    expect(navigationGuardBlocks()).toBe(false);
  });

  it('keeps asking while a save failed, and the Retry strip stays', async () => {
    const { input } = await openAndResume();
    await typeAndSave(input, 'museum');
    await act(async () => { saves[0].reject(Object.assign(new Error('Bad request'), { status: 400 })); });
    await flush();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    await flush();
    for (const save of saves.slice(1)) await act(async () => { save.reject(Object.assign(new Error('Bad request'), { status: 400 })); });
    await flush();

    expect(screen.getAllByRole('button', { name: 'Retry' }).length).toBeGreaterThan(0);
    expect(navigationGuardBlocks()).toBe(true);
  });

  it('removes the guard when the page unmounts', async () => {
    const { input, view } = await openAndResume();
    await typeAndSave(input, 'harbour');
    expect(navigationGuardBlocks()).toBe(true);
    view.unmount();
    expect(navigationGuardBlocks()).toBe(false);
  });

  it('does not ask while submitting or after the result shows', async () => {
    const { input } = await openAndResume();
    await typeAndSave(input, 'station');
    expect(navigationGuardBlocks()).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'Submit answers' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(dialog.querySelectorAll('button')[dialog.querySelectorAll('button').length - 1]!);
    await flush();
    // The pending save is still in flight while the submit waits for it.
    expect(document.querySelector('.ft-unsaved-note')).not.toBeNull();
    expect(navigationGuardBlocks()).toBe(false);
    expect(beforeUnloadBlocked()).toBe(false);

    await act(async () => { saves[0].resolve({ ok: true }); });
    await flush(16);
    expect(api.postWith.mock.calls.some(([path]: [string]) => path.endsWith('/submit'))).toBe(true);
    expect(navigationGuardBlocks()).toBe(false);
    expect(beforeUnloadBlocked()).toBe(false);
  });
});

describe('LISTENING-UNSAVED-LEAVE-GUARD-1 exam room', () => {
  it('leaves the leave prompt to the exam-room shell and never adds its own guard', async () => {
    const { input } = await openAndResume(true);
    await typeAndSave(input, 'library');
    expect(saves.length + api.putWith.mock.calls.length).toBeGreaterThan(0);
    expect(guardRequests.length).toBeGreaterThan(0);
    expect(guardRequests.every((active) => active === false)).toBe(true);
  });

  it('the browser asks before leaving only while an answer is unsaved', async () => {
    const { input } = await openAndResume(true);
    expect(beforeUnloadBlocked()).toBe(false);
    await typeAndSave(input, 'library');
    expect(saves).toHaveLength(1);
    expect(beforeUnloadBlocked()).toBe(true);
    await act(async () => { saves[0].resolve({ ok: true }); });
    await flush();
    expect(beforeUnloadBlocked()).toBe(false);
  });
});
