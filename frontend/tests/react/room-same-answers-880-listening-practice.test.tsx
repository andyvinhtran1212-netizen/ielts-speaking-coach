// Mục 880 (D-1118) · Đợt 2: Listening Practice (ProgrammeFormRunner) dual-room parity.
// Runs REAL ProgrammeFormRunner (flag OFF vs flag ON 'listening-practice') across
// all 4 question types, first reveal, local copy, immediate submit after last keystroke,
// and 3 fault scenarios (503, reorder, offline->online). Zero product edits, < 20s runtime.

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { localCopyKey } from '@/lib/exam-room/local-copy.mjs';
import {
  buildSyntheticProgrammeTest,
  compareProgrammeSnapshots,
  LP_ATTEMPT_ID,
  LP_OWNER_ID,
  LP_TEST_ID,
  ProgrammeFakeServer,
  runProgrammeSeededFuzz,
  runProgrammeSelfTests880,
} from '../helpers/room-same-answers-880.mjs';

vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'learner-880' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font' }));

function installRuntime(server: ProgrammeFakeServer, flagOn: boolean) {
  Object.assign(window, {
    __AVER_RUNTIME_CONFIG__: {
      environment: 'production',
      examRoomSurfaces: flagOn ? ['listening-practice'] : [],
    },
    api: {
      getWith: vi.fn(async (url: string) => {
        if (url.endsWith('/guided-state')) return { attempt_id: LP_ATTEMPT_ID, items: [] };
        if (url === `/api/listening/tests/attempts/${LP_ATTEMPT_ID}`) return server.getAttempt();
        return buildSyntheticProgrammeTest();
      }),
      postWith: vi.fn(async (url: string, body: unknown) => {
        if (url.endsWith('/reveal')) {
          const m = /\/questions\/(\d+)\/reveal$/.exec(url);
          return server.revealQuestion(m ? Number(m[1]) : 1);
        }
        if (url.endsWith('/submit')) return server.submitAttempt(url, body);
        if (url.endsWith('/playback-started')) return { accepted: true };
        if (url.includes('/attempts')) return server.createOrResumeAttempt();
        return {};
      }),
      patchWith: vi.fn(async (url: string, body: unknown) => server.patchAnswer(url, body)),
    },
  });
}

async function runMountedProgramme(flagOn: boolean, { fault = 'clean' }: { fault?: 'clean' | '503' | 'reorder' | 'offline' } = {}) {
  localStorage.clear();
  const server = new ProgrammeFakeServer({
    fail503Times: fault === '503' ? 1 : 0,
    reorder: fault === 'reorder',
  });
  installRuntime(server, flagOn);
  const assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign, replace: vi.fn() });

  const { unmount } = render(<ProgrammeFormRunner testId={LP_TEST_ID} />);
  await screen.findByText('Người nói chọn địa điểm nào?');
  if (flagOn) {
    await waitFor(() => expect(screen.getByRole('radio', { name: /Thư viện/ }).matches(':disabled')).toBe(false));
    await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
  }

  // Q1: single choice
  fireEvent.click(screen.getByRole('radio', { name: /Thư viện/ }));
  // Q2: multiple choice (cap 2 — selecting 3rd must NOT add C)
  const checkboxes = screen.getAllByRole('checkbox');
  fireEvent.click(checkboxes[0]);
  fireEvent.click(checkboxes[1]);
  fireEvent.click(checkboxes[2]);

  // Q3: short_text with leading/trailing spaces & curly apostrophe (’); offline fault injected here
  if (fault === 'offline') {
    server.offline = true;
    window.dispatchEvent(new Event('offline'));
  }
  const textInputs = screen.getAllByRole('textbox');
  fireEvent.change(textInputs[0], { target: { value: ' river’s club ' } });
  // Q4: multi_gap_completion (2 sub-fields) — immediate submit without waiting 650ms debounce!
  fireEvent.change(textInputs[1], { target: { value: '9am' } });
  fireEvent.change(textInputs[2], { target: { value: '2' } });

  if (fault === 'offline') {
    server.offline = false;
    window.dispatchEvent(new Event('online'));
  }
  if (fault === 'reorder') server.releaseHeld();

  // Record whether a device copy existed right before submit
  const copyKey = localCopyKey({ surface: 'listening-practice', ownerKey: LP_OWNER_ID, attemptKey: LP_ATTEMPT_ID });
  const legacyKey = `listening-programme-draft:${LP_ATTEMPT_ID}`;
  const hadDeviceCopyBeforeSubmit = Boolean(localStorage.getItem(flagOn ? copyKey : legacyKey));

  if (fault === '503') {
    const retrySave = screen.queryByRole('button', { name: 'Thử lưu lại' });
    if (retrySave) fireEvent.click(retrySave);
  }
  // Trigger submit immediately after last keystroke
  const finishBtn = await screen.findByRole('button', { name: 'Hoàn thành và xem lại' });
  await waitFor(() => {
    const retrySave = screen.queryByRole('button', { name: 'Thử lưu lại' });
    if (retrySave && (finishBtn as HTMLButtonElement).disabled) fireEvent.click(retrySave);
    expect((finishBtn as HTMLButtonElement).disabled).toBe(false);
  }, { timeout: 3500 });
  fireEvent.click(finishBtn);
  if (flagOn) {
    // EXAMLISTENP-0069 FR-002: room opens in-page confirmation alertdialog
    const dlg = await screen.findByRole('alertdialog');
    await act(async () => {
      fireEvent.click(within(dlg).getByRole('button', { name: 'Hoàn thành và xem lại' }));
    });
  }

  server.releaseHeld();
  await waitFor(() => expect(server.submits).toHaveLength(1));
  const clearedAfterSubmit = !localStorage.getItem(copyKey) && !localStorage.getItem(legacyKey);
  const snap = server.snapshot();
  unmount();
  return { snap, hadDeviceCopyBeforeSubmit, clearedAfterSubmit };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__;
});

describe('Mục 880 (D-1118) · Đợt 2 — Listening Practice (ProgrammeFormRunner)', () => {
  it('passes all Listening Practice self-tests and old-vs-old has 0 diffs', async () => {
    const self = await runProgrammeSelfTests880();
    expect(self.oldVsOldZeroDiff).toBe(true);
    expect(self.caughtDropLastPatch).toBe(true);
    expect(self.caughtStaleWinsOnReorder).toBe(true);
    expect(self.passed).toBe(true);
  });

  it.each(['clean', '503', 'reorder', 'offline'] as const)(
    'old vs new ProgrammeFormRunner match across 4 question types, immediate submit, fault=%s',
    async (fault) => {
      const oldRun = await runMountedProgramme(false, { fault });
      cleanup();
      const newRun = await runMountedProgramme(true, { fault });
      expect(compareProgrammeSnapshots(`lp/${fault}`, oldRun.snap, newRun.snap)).toEqual([]);
      expect(oldRun.snap.attemptsCreated).toBe(1);
      expect(newRun.snap.attemptsCreated).toBe(1);
      expect(oldRun.hadDeviceCopyBeforeSubmit).toBe(true);
      expect(newRun.hadDeviceCopyBeforeSubmit).toBe(true);
      expect(oldRun.clearedAfterSubmit).toBe(true);
      expect(newRun.clearedAfterSubmit).toBe(true);
      // Multiple choice cap (max 2) held in both rooms
      expect(oldRun.snap.finalAnswers[2]).toBe('A, B');
      expect(newRun.snap.finalAnswers[2]).toBe('A, B');
      // Exact short_text preserved (curly apostrophe & spaces) in both rooms
      expect(oldRun.snap.finalAnswers[3]).toBe(' river’s club ');
      expect(newRun.snap.finalAnswers[3]).toBe(' river’s club ');
    },
  );

  it('first-reveal captures identical first_answer in both rooms', async () => {
    const revealOnce = async (flagOn: boolean) => {
      localStorage.clear();
      const server = new ProgrammeFakeServer();
      installRuntime(server, flagOn);
      const { unmount } = render(<ProgrammeFormRunner testId={LP_TEST_ID} />);
      await screen.findByText('Người nói chọn địa điểm nào?');
      if (flagOn) {
        await waitFor(() => expect(screen.getByRole('radio', { name: /Thư viện/ }).matches(':disabled')).toBe(false));
        await act(async () => { await new Promise((r) => setTimeout(r, 40)); });
      }
      fireEvent.click(screen.getByRole('radio', { name: /Thư viện/ }));
      fireEvent.click(screen.getAllByRole('button', { name: 'Đối chiếu câu này' })[0]);
      await waitFor(() => expect(server.reveals).toHaveLength(1));
      unmount();
      return server.reveals;
    };

    const oldReveals = await revealOnce(false);
    cleanup();
    const newReveals = await revealOnce(true);
    expect(newReveals).toEqual(oldReveals);
    expect(newReveals[0]).toEqual({ q_num: 1, first_answer: 'A' });
  });

  it('passes 20 deterministic seeded Listening Practice scenarios across faults (<2s CI slice)', async () => {
    const seeds = Array.from({ length: 20 }, (_, i) => 881000 + i);
    const out = await runProgrammeSeededFuzz(seeds);
    expect(out.total).toBe(20);
    expect(out.mismatches).toEqual([]);
  });
});
