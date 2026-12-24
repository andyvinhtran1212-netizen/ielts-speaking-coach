// Mục 880 (D-1118) — Đợt 3: Phòng Reading (`saveAnswerRoom` vs `saveAnswerTracked`).
// Purely test-only: mounts the real ReadingExamSession with flag OFF vs flag ON ('reading')
// on a small 100% synthetic test covering all 16 canonical Reading question types.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ReadingExamSession } from '@/app/(authed-reading-player)/reading/exam/session/reading-exam-session';
import { normalizeReadingBoot } from '@/lib/reading-exam-controller.mjs';
import { localCopyKey, readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import {
  buildSyntheticReadingTest,
  compareReadingSnapshots,
  READING_ATTEMPT_ID,
  READING_OWNER_ID,
  READING_QUESTION_TYPES_880,
  READING_SURFACE,
  ReadingFakeServer,
  runReadingSeededFuzz,
  runReadingSelfTests880,
} from '../helpers/room-same-answers-880.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880-reading', email: 'learner-880@example.invalid' } }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));

function makeAttempt(extra: Record<string, unknown> = {}) {
  return {
    attempt_id: READING_ATTEMPT_ID,
    started_at: new Date(Date.now() - 60_000).toISOString(),
    time_limit_minutes: 20,
    answers: [{ q_num: 1, user_answer: 'TRUE' }],
    renderer_affinity: 'next',
    ...extra,
  };
}

function setupReadingSession({
  flag,
  server,
  initialAnswers = [{ q_num: 1, user_answer: 'TRUE' }],
  extraTest = {},
  onPatchOverride,
  onSubmitOverride,
}: {
  flag: boolean;
  server: ReadingFakeServer;
  initialAnswers?: { q_num: number; user_answer: string }[];
  extraTest?: Record<string, unknown>;
  onPatchOverride?: (url: string, body: { q_num: number; user_answer: string }) => Promise<unknown>;
  onSubmitOverride?: (url: string, body: { answers: { q_num: number; user_answer: string }[] }) => Promise<unknown>;
}) {
  Object.assign(window, {
    __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flag ? ['reading'] : [] },
  });
  const testData = buildSyntheticReadingTest(extraTest);
  const api = {
    get: vi.fn(),
    getWith: vi.fn(async (url: string) => {
      if (url.includes('/boot')) {
        return { test: testData, in_progress: makeAttempt({ answers: initialAnswers }) };
      }
      if (url.endsWith('/review')) {
        return { attempt_id: READING_ATTEMPT_ID, status: server.submits.length ? 'submitted' : 'in_progress', review: [] };
      }
      if (url.includes('/flags')) return { flags: [] };
      return {};
    }),
    postWith: vi.fn(async (url: string, body: any) => {
      if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
      if (url.endsWith('/attempts')) return server.createAttempt();
      if (url.endsWith('/submit')) {
        return onSubmitOverride ? onSubmitOverride(url, body) : server.submitAttempt(url, body);
      }
      if (url.endsWith('/abandon')) {
        server.abandons += 1;
        server.closed = true;
        return { attempt_id: READING_ATTEMPT_ID, status: 'abandoned' };
      }
      if (url.includes('/flags')) return { ok: true };
      return { ok: true };
    }),
    patchWith: vi.fn(async (url: string, body: { q_num: number; user_answer: string }) => (
      onPatchOverride ? onPatchOverride(url, body) : server.patchAnswer(url, body)
    )),
  };
  Object.assign(window, { api });
  return api;
}

async function enterRoom(flag: boolean) {
  const resumeLabel = flag ? 'Continue' : 'Resume test';
  fireEvent.click(await screen.findByRole('button', { name: resumeLabel }));
  await screen.findByLabelText('Reading passage');
  await waitFor(() => expect(screen.getByLabelText('Answer 1').closest('fieldset')?.disabled ?? false).toBe(false));
}

function switchPassage(flag: boolean, part: number) {
  const pattern = flag ? new RegExp(`^Passage ${part}\\b`) : new RegExp(`^Part ${part}\\b`);
  fireEvent.click(screen.getByRole('button', { name: pattern }));
}

async function fillAll16ReadingTypes(flag: boolean) {
  // Passage 1: q1..q6
  fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Answer 1' })).getByRole('radio', { name: 'TRUE' }));
  fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Answer 2' })).getByRole('radio', { name: 'NO' }));
  fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Answer 3' })).getAllByRole('radio')[0]);
  const multiBoxes = within(screen.getByRole('group', { name: 'Answer 4' })).getAllByRole('checkbox');
  fireEvent.click(multiBoxes[0]);
  fireEvent.click(multiBoxes[1]);
  fireEvent.change(screen.getByLabelText('Answer 5'), { target: { value: 'i. Early lighting' } });
  fireEvent.change(screen.getByLabelText('Answer 6'), { target: { value: 'C' } });

  // Passage 2: q7..q11
  switchPassage(flag, 2);
  await screen.findByRole('radio', { name: 'Question 7: A. Polishing' });
  fireEvent.click(screen.getByRole('radio', { name: 'Question 7: A. Polishing' }));
  fireEvent.change(screen.getByLabelText('Answer 8'), { target: { value: 'A. inside a cedar box.' } });
  fireEvent.change(screen.getByLabelText('Answer 9'), { target: { value: 'polishing' } });
  fireEvent.change(screen.getByLabelText('Answer 10'), { target: { value: 'cedar' } });
  fireEvent.change(screen.getByLabelText('Answer 11'), { target: { value: 'week' } });

  // Passage 3: q12..q16 (end with curly apostrophe + surrounding whitespace right before submit!)
  switchPassage(flag, 3);
  await screen.findByLabelText('Answer 12');
  fireEvent.change(screen.getByLabelText('Answer 12'), { target: { value: 'morning' } });
  fireEvent.change(screen.getByLabelText('Answer 13'), { target: { value: 'harbor chart' } });
  fireEvent.change(screen.getByLabelText('Answer 14'), { target: { value: 'charts' } });
  fireEvent.change(screen.getByLabelText('Answer 15'), { target: { value: 'lens' } });
  // Immediate submit after last keystroke before 500ms debounce!
  fireEvent.change(screen.getByLabelText('Answer 16'), { target: { value: ' local student’s ' } });
}

async function clickSubmitAndConfirm(flag: boolean) {
  const submitBtn = screen.getByRole('button', { name: 'Submit' });
  await waitFor(() => expect((submitBtn as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(submitBtn);
  if (flag) {
    const dialog = await waitFor(() => (
      screen.queryByRole('dialog') || screen.queryByRole('alertdialog') || (() => { throw new Error('submit dialog not open'); })()
    ));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit' }));
  } else {
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit answers' }));
  }
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  Object.assign(window, { renderMarkdown: (text: string) => `<p>${text}</p>` });
  window.history.replaceState(null, '', '/reading/exam/session?test_id=reading-test-880');
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.spyOn(window, 'prompt').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
  delete (window as unknown as Record<string, unknown>).__AVER_RUNTIME_CONFIG__;
});

describe('Mục 880 Đợt 3 — Phòng Reading (saveAnswerRoom vs saveAnswerTracked)', () => {
  it('synthetic test passes normalizeReadingBoot and covers all 16 canonical Reading types', () => {
    const raw = buildSyntheticReadingTest();
    const normalized = normalizeReadingBoot({ test: raw, in_progress: makeAttempt() });
    const types = new Set(normalized.test.questions.map((q: { question_type: string }) => q.question_type));
    expect(normalized.test.total_questions).toBe(16);
    expect([...types].sort()).toEqual([...READING_QUESTION_TYPES_880].sort());
  });

  it('produces identical S1/S2/S3/S4 across all 16 types on manual submit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const oldServer = new ReadingFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
    setupReadingSession({ flag: false, server: oldServer });
    const oldView = render(<ReadingExamSession />);
    await enterRoom(false);
    await fillAll16ReadingTypes(false);
    // Do NOT advance 500ms debounce before submit — verify submit flush captures q16!
    await clickSubmitAndConfirm(false);
    await waitFor(() => expect(oldServer.submits).toHaveLength(1));
    oldView.unmount();

    const newServer = new ReadingFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
    setupReadingSession({ flag: true, server: newServer });
    render(<ReadingExamSession />);
    await enterRoom(true);
    await fillAll16ReadingTypes(true);
    await clickSubmitAndConfirm(true);
    await waitFor(() => expect(newServer.submits).toHaveLength(1));

    const oldSnap = oldServer.snapshot();
    const newSnap = newServer.snapshot();
    expect(compareReadingSnapshots('16-types-pre-debounce', oldSnap, newSnap)).toEqual([]);
    expect(newSnap.finalAnswers[16]).toBe(' local student’s ');
    expect(newSnap.finalAnswers[4]).toBe('A. Brass lanterns,B. Glass roof');
    expect(oldSnap.attemptsCreated).toBe(0);
    expect(newSnap.attemptsCreated).toBe(0);
    expect(localStorage.getItem(localCopyKey({ surface: READING_SURFACE, ownerKey: READING_OWNER_ID, attemptKey: READING_ATTEMPT_ID }))).toBeNull();
  });

  it('converges identically under injected 503 failure and retry before submit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const oldServer = new ReadingFakeServer({ fail503Times: 1, initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
    setupReadingSession({ flag: false, server: oldServer });
    const oldView = render(<ReadingExamSession />);
    await enterRoom(false);
    switchPassage(false, 3);
    await screen.findByLabelText('Answer 16');
    fireEvent.change(screen.getByLabelText('Answer 16'), { target: { value: 'keeper’s desk' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await clickSubmitAndConfirm(false);
    await waitFor(() => expect(oldServer.submits).toHaveLength(1));
    oldView.unmount();

    const newServer = new ReadingFakeServer({ fail503Times: 1, initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
    setupReadingSession({ flag: true, server: newServer });
    render(<ReadingExamSession />);
    await enterRoom(true);
    switchPassage(true, 3);
    await screen.findByLabelText('Answer 16');
    fireEvent.change(screen.getByLabelText('Answer 16'), { target: { value: 'keeper’s desk' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    await clickSubmitAndConfirm(true);
    await waitFor(() => expect(newServer.submits).toHaveLength(1));

    expect(compareReadingSnapshots('503-retry', oldServer.snapshot(), newServer.snapshot())).toEqual([]);
    expect(newServer.canonical.get(16)).toBe('keeper’s desk');
  });

  it('prevents stale out-of-order PATCH from winning in both rooms (reorder)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runRoom = async (flag: boolean) => {
      const server = new ReadingFakeServer({ reorder: true, initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
      setupReadingSession({ flag, server });
      const view = render(<ReadingExamSession />);
      await enterRoom(flag);
      switchPassage(flag, 3);
      await screen.findByLabelText('Answer 16');
      fireEvent.change(screen.getByLabelText('Answer 16'), { target: { value: 'OLD' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(550); });
      fireEvent.change(screen.getByLabelText('Answer 16'), { target: { value: 'NEW' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      server.releaseHeld();
      await clickSubmitAndConfirm(flag);
      await waitFor(() => expect(server.submits).toHaveLength(1));
      view.unmount();
      cleanup();
      return server.snapshot();
    };

    const oldSnap = await runRoom(false);
    const newSnap = await runRoom(true);
    expect(compareReadingSnapshots('reorder', oldSnap, newSnap)).toEqual([]);
    expect(oldSnap.finalAnswers[16]).toBe('NEW');
    expect(newSnap.finalAnswers[16]).toBe('NEW');
  });

  it('replays local copy when baseValue matches server, drops diverged copy, and asks when baseValue unknown', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const copyScope = { surface: READING_SURFACE, ownerKey: READING_OWNER_ID, attemptKey: READING_ATTEMPT_ID };
    writeLocalCopy(localStorage, {
      ...copyScope,
      answers: { '1': { value: 'FALSE', baseValue: 'TRUE' } },
      expiresAt: Date.now() + 3_600_000,
    });
    const replayServer = new ReadingFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
    setupReadingSession({ flag: true, server: replayServer, initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
    const v1 = render(<ReadingExamSession />);
    await enterRoom(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    await waitFor(() => expect(replayServer.canonical.get(1)).toBe('FALSE'));
    await waitFor(() => expect(readLocalCopy(localStorage, copyScope)).toBeNull());
    v1.unmount();
    cleanup();

    // Diverged case (local-copy.mjs FR-035): server changed 'TRUE' -> 'NOT GIVEN' while offline -> keep server & drop copy!
    writeLocalCopy(localStorage, {
      ...copyScope,
      answers: { '1': { value: 'FALSE', baseValue: 'TRUE' } },
      expiresAt: Date.now() + 3_600_000,
    });
    const conflictServer = new ReadingFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'NOT GIVEN' }] });
    setupReadingSession({ flag: true, server: conflictServer, initialAnswers: [{ q_num: 1, user_answer: 'NOT GIVEN' }] });
    const v2 = render(<ReadingExamSession />);
    await enterRoom(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    await waitFor(() => expect(readLocalCopy(localStorage, copyScope)).toBeNull());
    expect(conflictServer.canonical.get(1)).toBe('NOT GIVEN');
    v2.unmount();
    cleanup();

    // Unknown baseValue (legacy copy without baseValue) -> ask learner, never auto-overwrite!
    localStorage.setItem(localCopyKey(copyScope), JSON.stringify({
      v: 1,
      surface: READING_SURFACE,
      ownerKey: READING_OWNER_ID,
      attemptKey: READING_ATTEMPT_ID,
      answers: { '1': { value: 'FALSE' } },
      expiresAt: Date.now() + 3_600_000,
    }));
    const askServer = new ReadingFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'NOT GIVEN' }] });
    setupReadingSession({ flag: true, server: askServer, initialAnswers: [{ q_num: 1, user_answer: 'NOT GIVEN' }] });
    render(<ReadingExamSession />);
    await enterRoom(true);
    expect(await screen.findByText('Some answers on this device differ from the saved ones')).toBeTruthy();
    expect(askServer.canonical.get(1)).toBe('NOT GIVEN');
  });

  it('captures pre-debounce last keystroke on auto-submit at timer expiry in both rooms', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const runAuto = async (flag: boolean) => {
      const server = new ReadingFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
      Object.assign(window, {
        __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: flag ? ['reading'] : [] },
      });
      const testData = buildSyntheticReadingTest();
      const soonExpired = new Date(Date.now() - (20 * 60_000 - 1500)).toISOString();
      const api = {
        get: vi.fn(),
        getWith: vi.fn(async (url: string) => {
          if (url.includes('/boot')) {
            return { test: testData, in_progress: makeAttempt({ started_at: soonExpired, time_limit_minutes: 20 }) };
          }
          if (url.endsWith('/review')) return { attempt_id: READING_ATTEMPT_ID, status: server.submits.length ? 'submitted' : 'in_progress', review: [] };
          if (url.includes('/flags')) return { flags: [] };
          return {};
        }),
        postWith: vi.fn(async (url: string, body: any) => {
          if (url.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
          if (url.endsWith('/submit')) return server.submitAttempt(url, body);
          return { ok: true };
        }),
        patchWith: vi.fn(async (url: string, body: { q_num: number; user_answer: string }) => server.patchAnswer(url, body)),
      };
      Object.assign(window, { api });
      const view = render(<ReadingExamSession />);
      await enterRoom(flag);
      switchPassage(flag, 3);
      await screen.findByLabelText('Answer 16');
      // Type right before expiry (0ms before timer fires, well before 500ms debounce!)
      fireEvent.change(screen.getByLabelText('Answer 16'), { target: { value: 'dozen pie’s' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      await waitFor(() => expect(server.submits).toHaveLength(1));
      view.unmount();
      cleanup();
      return server.snapshot();
    };
    const oldSnap = await runAuto(false);
    const newSnap = await runAuto(true);
    expect(compareReadingSnapshots('auto-submit-pre-debounce', oldSnap, newSnap)).toEqual([]);
    expect(oldSnap.finalAnswers[16]).toBe('dozen pie’s');
    expect(newSnap.finalAnswers[16]).toBe('dozen pie’s');
  });

  it('keeps local copy and stays in room on 401 in new room (FR-014 intentional difference)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const copyScope = { surface: READING_SURFACE, ownerKey: READING_OWNER_ID, attemptKey: READING_ATTEMPT_ID };
    const server = new ReadingFakeServer({ initialAnswers: [{ q_num: 1, user_answer: 'TRUE' }] });
    setupReadingSession({
      flag: true,
      server,
      onPatchOverride: async () => { throw Object.assign(new Error('HTTP 401'), { status: 401 }); },
    });
    render(<ReadingExamSession />);
    await enterRoom(true);
    switchPassage(true, 3);
    await screen.findByLabelText('Answer 16');
    fireEvent.change(screen.getByLabelText('Answer 16'), { target: { value: 'harbor’s key' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    await waitFor(() => {
      const saved = readLocalCopy(localStorage, copyScope);
      expect(saved?.answers?.['16']).toMatchObject({ value: 'harbor’s key', baseValue: '' });
    });
  });

  it('passes self-tests (drop_last_write, stale_wins_on_reorder, old_vs_old=0) and 20-seed CI slice', async () => {
    const st = await runReadingSelfTests880();
    expect(st.oldVsOldZeroDiff).toBe(true);
    expect(st.caughtDropLastWrite).toBe(true);
    expect(st.caughtStaleWinsOnReorder).toBe(true);
    expect(st.passed).toBe(true);

    const seeds = Array.from({ length: 20 }, (_, i) => 882000 + i);
    const fuzz = await runReadingSeededFuzz(seeds);
    expect(fuzz.mismatches).toEqual([]);
  });
});
