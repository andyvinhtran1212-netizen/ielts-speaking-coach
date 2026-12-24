// Mục 880 (D-1118) — Đợt 4: Phòng Listening (`saveAnswerInRoom` vs `saveAnswer`).
// Purely test-only: mounts the real ListeningTestSession with flag OFF vs flag ON ('listening')
// on a small 100% synthetic test covering all 13 Listening exercise kinds (14 questions).
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';
import { normalizeListeningTest } from '@/lib/listening-test-controller.mjs';
import { localCopyKey, readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import {
  buildSyntheticListeningTest,
  compareListeningSnapshots,
  LISTENING_QUESTION_TYPES_880,
  ListeningFakeServer,
  LT_ATTEMPT_ID,
  LT_OWNER_ID,
  LT_SURFACE,
  LT_TEST_ID,
  runListeningSeededFuzz,
  runListeningSelfTests880,
} from '../helpers/room-same-answers-880.mjs';

vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-listening', email: 'learner-880@example.invalid' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function makeAttempt({
  answers = [{ q_num: 1, user_answer: 'An' }],
  guarded = false,
}: {
  answers?: { q_num: number; user_answer: string }[];
  guarded?: boolean;
} = {}) {
  return {
    attempt_id: LT_ATTEMPT_ID,
    started_at: new Date().toISOString(),
    time_limit_minutes: 60,
    answers,
    renderer_affinity: 'next',
    attempt_purpose: 'practice',
    ...(guarded ? { write_guarded: true } : {}),
  };
}

function setupListeningSession({
  flag,
  server,
  initialAnswers = [{ q_num: 1, user_answer: 'An' }],
  guarded = false,
  onPatchOverride,
}: {
  flag: boolean;
  server: ListeningFakeServer;
  initialAnswers?: { q_num: number; user_answer: string }[];
  guarded?: boolean;
  onPatchOverride?: (url: string, body: { q_num: number; user_answer: string; base_value?: unknown; lease_token?: string }) => Promise<unknown>;
}) {
  Object.assign(window, {
    __AVER_RUNTIME_CONFIG__: { environment: 'staging', examRoomSurfaces: flag ? ['listening'] : [] },
  });
  Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true });
  const testData = buildSyntheticListeningTest();
  const attemptObj = makeAttempt({ answers: initialAnswers, guarded });
  const api = {
    getWith: vi.fn(async (path: string) => {
      if (path.endsWith('/review-flags')) return { attempt_id: LT_ATTEMPT_ID, protocol: 'question-cas-v1', review_flags: [] };
      if (path.includes('/in-progress')) return { attempt: attemptObj };
      return { attempt_id: LT_ATTEMPT_ID, status: server.submits.length ? 'submitted' : 'in_progress' };
    }),
    get: vi.fn(async (path: string) => (path.includes('/in-progress') ? { attempt: attemptObj } : testData)),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string) => {
      if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (path.endsWith('/write-lease')) {
        if (guarded) return { lease_token: server.leaseToken, expires_in_seconds: 60 };
        throw Object.assign(new Error('Not found'), { status: 404 });
      }
      if (path.endsWith('/renew')) return { lease_token: server.leaseToken, expires_in_seconds: 60 };
      if (path.endsWith('/attempts')) return server.createAttempt();
      if (path.endsWith('/submit')) return server.submitAttempt(path);
      return { ok: true };
    }),
    patchWith: vi.fn(async (path: string, body: any) => (
      onPatchOverride ? onPatchOverride(path, body) : server.patchAnswer(path, body)
    )),
    putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
  window.history.replaceState(null, '', `/listening/test/session?id=${LT_TEST_ID}`);
  return api;
}

async function enterListening() {
  fireEvent.click(await screen.findByRole('button', { name: 'Resume test' }));
  await screen.findByLabelText('Answer 1');
  // The tab lock and write lease settle asynchronously before typing is accepted.
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
}

function switchPart(part: number) {
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^Part ${part}\\b`) }));
}

async function fillAll13ListeningKinds() {
  // Part 1: form (1), table (2), notes (3)
  fireEvent.change(screen.getByLabelText('Answer 1'), { target: { value: 'Binh' } });
  fireEvent.change(screen.getByLabelText('Answer 2'), { target: { value: '5' } });
  fireEvent.change(screen.getByLabelText('Answer 3'), { target: { value: 'lobby' } });

  // Part 2: summary (4), sentence (5), flow_chart (6)
  switchPart(2);
  await screen.findByLabelText('Answer 4');
  fireEvent.change(screen.getByLabelText('Answer 4'), { target: { value: 'harbor' } });
  fireEvent.change(screen.getByLabelText('Answer 5'), { target: { value: 'vest' } });
  fireEvent.change(screen.getByLabelText('Answer 6'), { target: { value: 'pass' } });

  // Part 3: mcq_3option (7), mcq_multi (8, 9), matching (10)
  switchPart(3);
  const mcqGroup = await screen.findByRole('radiogroup', { name: 'Question 7' });
  const mcq7 = within(mcqGroup).getAllByRole('radio');
  fireEvent.click(mcq7[1]);
  const multi = within(screen.getByRole('group', { name: 'Answers 8 to 9' })).getAllByRole('checkbox');
  fireEvent.click(multi[0]);
  fireEvent.click(multi[2]);
  fireEvent.click(screen.getByRole('radio', { name: 'Question 10: C' }));

  // Part 4: mcq_letter_label (11), plan_label (12), keep_change (13), plain short_answer (14)
  switchPart(4);
  await screen.findByLabelText('Answer 11');
  fireEvent.change(screen.getByLabelText('Answer 11'), { target: { value: 'B' } });
  fireEvent.change(screen.getByLabelText('Answer 12'), { target: { value: 'A' } });
  fireEvent.click(screen.getByRole('radio', { name: 'CHANGE — Question 13' }));
  fireEvent.change(screen.getByLabelText('Corrected value — Question 13'), { target: { value: 'North Gate' } });
  // Immediate submit right after last keystroke before 500ms debounce!
  fireEvent.change(screen.getByLabelText('Answer 14'), { target: { value: ' harbor’s dock ' } });
}

async function clickSubmitAndConfirm(flag: boolean) {
  const open = await waitFor(() => {
    const buttons = screen.getAllByRole('button', { name: 'Submit answers', exact: true });
    const btn = buttons[0] as HTMLButtonElement;
    expect(btn.disabled).toBe(false);
    return btn;
  });
  fireEvent.click(open);
  if (flag) {
    const dialog = await waitFor(() => (
      screen.queryByRole('dialog') || screen.queryByRole('alertdialog') || (() => { throw new Error('submit dialog not open'); })()
    ));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
  } else {
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
  }
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
  delete (navigator as unknown as { onLine?: boolean }).onLine;
  window.history.replaceState(null, '', '/');
});

describe('Mục 880 Đợt 4 — Phòng Listening (saveAnswerInRoom vs saveAnswer)', () => {
  it('synthetic test passes normalizeListeningTest and covers all 13 Listening kinds', () => {
    const raw = buildSyntheticListeningTest();
    const normalized = normalizeListeningTest(raw);
    const kinds = new Set<string>();
    for (const s of normalized.sections) {
      for (const ex of s.exercises) {
        kinds.add(ex.payload?.template_kind || ex.exercise_type);
      }
    }
    kinds.delete('dictation_gap_fill');
    kinds.add('short_answer');
    expect([...kinds].sort()).toEqual([...LISTENING_QUESTION_TYPES_880].sort());
  });

  it('produces identical S1/S2/S3/S4 across all 13 kinds when submitting immediately before debounce', async () => {
    const oldServer = new ListeningFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'An' }] });
    setupListeningSession({ flag: false, server: oldServer });
    const oldView = render(<ListeningTestSession />);
    await enterListening();
    await fillAll13ListeningKinds();
    await clickSubmitAndConfirm(false);
    await waitFor(() => expect(oldServer.submits).toHaveLength(1));
    oldView.unmount();
    cleanup();

    const newServer = new ListeningFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'An' }] });
    setupListeningSession({ flag: true, server: newServer });
    render(<ListeningTestSession />);
    await enterListening();
    await fillAll13ListeningKinds();
    await clickSubmitAndConfirm(true);
    await waitFor(() => expect(newServer.submits).toHaveLength(1));

    const oldSnap = oldServer.snapshot();
    const newSnap = newServer.snapshot();
    expect(compareListeningSnapshots('13-kinds-pre-debounce', oldSnap, newSnap)).toEqual([]);
    expect(newSnap.finalAnswers[14]).toBe(' harbor’s dock ');
    expect(newSnap.finalAnswers[13]).toBe('CHANGE: North Gate');
    expect(newSnap.finalAnswers[8]).toBe('A');
    expect(newSnap.finalAnswers[9]).toBe('C');
    expect(oldSnap.attemptsCreated).toBe(0);
    expect(newSnap.attemptsCreated).toBe(0);
    expect(readLocalCopy(localStorage, { surface: LT_SURFACE, ownerKey: LT_OWNER_ID, attemptKey: LT_ATTEMPT_ID })).toBeNull();
  });

  it('converges identically under injected 503 failure and retry before submit', async () => {
    const run = async (flag: boolean) => {
      const server = new ListeningFakeServer({ fail503Times: 1, initialAnswers: [{ q_num: 1, user_answer: 'An' }] });
      setupListeningSession({ flag, server });
      const view = render(<ListeningTestSession />);
      await enterListening();
      switchPart(4);
      await screen.findByLabelText('Answer 14');
      fireEvent.change(screen.getByLabelText('Answer 14'), { target: { value: 'west pier' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      await clickSubmitAndConfirm(flag);
      await waitFor(() => expect(server.submits).toHaveLength(1));
      view.unmount();
      cleanup();
      return server.snapshot();
    };
    const oldSnap = await run(false);
    const newSnap = await run(true);
    expect(compareListeningSnapshots('503-retry', oldSnap, newSnap)).toEqual([]);
    expect(newSnap.finalAnswers[14]).toBe('west pier');
  });

  it('prevents stale out-of-order PATCH from winning in both rooms (reorder)', async () => {
    const run = async (flag: boolean) => {
      const server = new ListeningFakeServer({ reorder: true, initialAnswers: [{ q_num: 1, user_answer: 'An' }] });
      setupListeningSession({ flag, server });
      const view = render(<ListeningTestSession />);
      await enterListening();
      switchPart(4);
      await screen.findByLabelText('Answer 14');
      fireEvent.change(screen.getByLabelText('Answer 14'), { target: { value: 'OLD' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(550); });
      fireEvent.change(screen.getByLabelText('Answer 14'), { target: { value: 'NEW' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      server.releaseHeld();
      await clickSubmitAndConfirm(flag);
      await waitFor(() => expect(server.submits).toHaveLength(1));
      view.unmount();
      cleanup();
      return server.snapshot();
    };
    const oldSnap = await run(false);
    const newSnap = await run(true);
    expect(compareListeningSnapshots('reorder', oldSnap, newSnap)).toEqual([]);
    expect(oldSnap.finalAnswers[14]).toBe('NEW');
    expect(newSnap.finalAnswers[14]).toBe('NEW');
  });

  it('replays local copy when baseValue matches server and keeps copy on 401 (0070 FR-014)', async () => {
    const copyScope = { surface: LT_SURFACE, ownerKey: LT_OWNER_ID, attemptKey: LT_ATTEMPT_ID };
    writeLocalCopy(localStorage, {
      ...copyScope,
      answers: { '1': { value: 'Minh', baseValue: 'An' } },
      expiresAt: Date.now() + 3_600_000,
    });
    const replayServer = new ListeningFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'An' }] });
    setupListeningSession({ flag: true, server: replayServer });
    const v1 = render(<ListeningTestSession />);
    await enterListening();
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    await waitFor(() => expect(replayServer.canonical.get(1)).toBe('Minh'));
    await waitFor(() => expect(readLocalCopy(localStorage, copyScope)).toBeNull());
    v1.unmount();
    cleanup();

    // 401 during save -> stays in room & preserves copy
    const authServer = new ListeningFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'An' }] });
    setupListeningSession({
      flag: true,
      server: authServer,
      onPatchOverride: async () => { throw Object.assign(new Error('HTTP 401'), { status: 401 }); },
    });
    render(<ListeningTestSession />);
    await enterListening();
    switchPart(4);
    await screen.findByLabelText('Answer 14');
    fireEvent.change(screen.getByLabelText('Answer 14'), { target: { value: 'harbor’s key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
    const saved = readLocalCopy(localStorage, copyScope);
    expect(saved?.answers?.['14']).toMatchObject({ value: 'harbor’s key', baseValue: null });
    expect(localCopyKey(copyScope)).toContain('exam-room:local-copy:listening:');
  });

  it('guarded attempt (LISTENLEASE-0105) sends base_value + lease_token with identical user_answer', async () => {
    const guardedServer = new ListeningFakeServer({ guarded: true, initialAnswers: [{ q_num: 1, user_answer: 'An' }] });
    setupListeningSession({ flag: true, server: guardedServer, guarded: true });
    render(<ListeningTestSession />);
    await enterListening();
    fireEvent.change(screen.getByLabelText('Answer 1'), { target: { value: 'Binh' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    await waitFor(() => expect(guardedServer.canonical.get(1)).toBe('Binh'));
    const patch = guardedServer.patches.find((p) => p.q_num === 1);
    expect(patch).toMatchObject({
      q_num: 1,
      user_answer: 'Binh',
      base_value: 'An',
      lease_token: 'lease-tok-880',
    });
  });

  it('passes self-tests (drop_last_write, stale_wins_on_reorder, old_vs_old=0) and 20-seed CI slice', async () => {
    vi.useRealTimers();
    const st = await runListeningSelfTests880();
    expect(st.oldVsOldZeroDiff).toBe(true);
    expect(st.caughtDropLastWrite).toBe(true);
    expect(st.caughtStaleWinsOnReorder).toBe(true);
    expect(st.passed).toBe(true);

    const seeds = Array.from({ length: 20 }, (_, i) => 883000 + i);
    const fuzz = await runListeningSeededFuzz(seeds);
    expect(fuzz.mismatches).toEqual([]);
  });
});
