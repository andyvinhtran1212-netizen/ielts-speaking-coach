// Mục 880 (D-1118) — Đợt 5: Phòng Writing (`WritingExamRoom` / `createWritingRoomController` vs legacy contract).
// Purely test-only: checks verbatim essay preservation (\n, outer spaces, curly quotes, Word-pasted chars, VN),
// canonical wordCount parity, pre-debounce submit, 503 retry, single-flight reorder safety, local copy recovery,
// self-tests and 20-seed CI slice.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';
import { WritingExamRoom } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room';
import { resetDraftSavers } from '@/lib/auth/draft-savers.mjs';
import { countWords } from '@/lib/writing-word-count.mjs';
import { readWritingCopy, writeWritingCopy } from '@/lib/writing-exam-room-model.mjs';
import {
  buildWritingWordFiller,
  runWritingSeededFuzz,
  runWritingSelfTests880,
  WR_ASSIGNMENT_ID,
  WR_OWNER_ID,
  WRITING_VERBATIM_SAMPLES_880,
  WritingFakeServer,
} from '../helpers/room-same-answers-880.mjs';

const baseAssignment = (text: string, taskType = 'task2', assignmentId = WR_ASSIGNMENT_ID) => ({
  assignment: {
    id: assignmentId,
    name: 'Bài viết mẫu 880',
    writing_prompts: { task_type: taskType, title: 'Đề mẫu 880', prompt_text: 'Viết bài mẫu.' },
  },
  draft: { draft_text: text, updated_at: '2026-12-01T08:00:00Z' },
  timer: { is_timed: false },
});

const rooms: Array<{ dispose: () => void }> = [];

function mountWritingRoom({
  server,
  initialText = '',
  taskType = 'task2',
  assignmentId = WR_ASSIGNMENT_ID,
}: {
  server: WritingFakeServer;
  initialText?: string;
  taskType?: string;
  assignmentId?: string;
}) {
  const api = {
    patchWith: vi.fn(async (_path: string, body: { draft_text: string }) => server.patchDraft(body)),
    postWith: vi.fn(async (_path: string, body: { essay_text: string; request_id: string }) => server.submitEssay(body)),
    getWith: vi.fn(async () => baseAssignment(initialText, taskType, assignmentId)),
  };
  const host: RoomHost = {
    api,
    accountId: WR_OWNER_ID,
    isDead: () => false,
    preflight: async () => ({ kind: 'ready', data: baseAssignment(initialText, taskType, assignmentId), timer: null }),
    reconcile: async () => null,
    refreshLists: async () => {},
    pageNotice: () => {},
    runSpellCheck: async () => [],
    storage: () => window.localStorage,
    tabStorage: () => window.sessionStorage,
    returnHref: () => null,
  };
  const controller = createWritingRoomController(host, assignmentId, () => {});
  render(<WritingExamRoom controller={controller} />);
  controller.start();
  rooms.push(controller);
  return { api, controller };
}

const getEditor = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const waitWritable = async () => {
  await screen.findByRole('textbox');
  await waitFor(() => expect(getEditor().readOnly).toBe(false));
};

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
});

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetDraftSavers();
  (window as any).WritingSubmitReceipt = {
    read: () => null,
    begin: (_a: string, _b: string, text: string) => ({ essayText: text, requestId: 'req-880-writing-1' }),
    normalizeAck: (raw: any) => (raw && raw.assignment_id === WR_ASSIGNMENT_ID ? { isFlagged: false } : null),
    remove: () => {},
  };
  vi.spyOn(window, 'confirm').mockImplementation(() => { throw new Error('confirm() must not be used'); });
  vi.spyOn(window, 'alert').mockImplementation(() => { throw new Error('alert() must not be used'); });
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  rooms.splice(0).forEach((room) => room.dispose());
  resetDraftSavers();
  vi.restoreAllMocks();
});

describe('Mục 880 Đợt 5 — Phòng Writing (verbatim, wordCount, queue, recovery)', () => {
  it('preserves newlines, outer spaces, curly quotes, Word-pasted chars & Vietnamese verbatim on immediate submit before debounce', async () => {
    const server = new WritingFakeServer();
    const { api } = mountWritingRoom({ server, taskType: 'task2' });
    await waitWritable();

    const essay = `${WRITING_VERBATIM_SAMPLES_880.newlines}\n\n${WRITING_VERBATIM_SAMPLES_880.curlyAndWord}\n\n${WRITING_VERBATIM_SAMPLES_880.vietnamese}\n\n${buildWritingWordFiller(250)}`;
    const expectedWords = countWords(essay);
    fireEvent.change(getEditor(), { target: { value: essay } });

    expect(screen.getByText(`${expectedWords} từ · cần ít nhất 250`)).toBeTruthy();

    // Submit immediately before 3s autosave debounce fires!
    fireEvent.click(document.getElementById('modal-btn-submit')!);
    const confirmBtn = await waitFor(() => {
      const el = document.querySelector('[data-exam-room-submit-confirm]') as HTMLElement | null;
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
    expect(server.submittedText).toBe(essay);
    expect(countWords(server.submittedText)).toBe(expectedWords);
    expect(api.postWith.mock.calls[0][3]).toEqual({ noRedirect: true });
    expect(readWritingCopy(window.localStorage, { ownerKey: WR_OWNER_ID, assignmentId: WR_ASSIGNMENT_ID })).toBeNull();
  });

  it('recovers verbatim local copy when server updated_at moved (paste-log) but draft_text matches baseText', async () => {
    const id = 'asg-880-recover';
    const serverText = 'Base\u00a0draft.\nLine 1.';
    const localText = `${serverText}\n\n  Added “paragraph’s” line—end.  `;
    writeWritingCopy(
      window.localStorage,
      { ownerKey: WR_OWNER_ID, assignmentId: id, text: localText, baseText: serverText, baseSavedAt: '08:00', now: Date.now() },
    );
    const server = new WritingFakeServer({ assignmentId: id, initialDraft: serverText });
    mountWritingRoom({ server, initialText: serverText, assignmentId: id });
    await waitWritable();

    expect(getEditor().value).toBe(localText);
    await waitFor(() => expect(server.canonicalDraft).toBe(localText));
  });

  it('asks instead of overwriting when server draft_text diverged from baseText', async () => {
    const id = 'asg-880-ask';
    writeWritingCopy(
      window.localStorage,
      { ownerKey: WR_OWNER_ID, assignmentId: id, text: 'Local\nedit.', baseText: 'Old base.', baseSavedAt: '08:00', now: Date.now() },
    );
    const server = new WritingFakeServer({ assignmentId: id, initialDraft: 'Remote\nnewer edit.' });
    mountWritingRoom({ server, initialText: 'Remote\nnewer edit.', assignmentId: id });
    expect(await screen.findByText(/Viết tiếp bản nháp còn trên máy này\?/)).toBeTruthy();
    expect(server.canonicalDraft).toBe('Remote\nnewer edit.');
  });

  it('single-flight save queue prevents stale reorder overwrite and preserves newest verbatim essay', async () => {
    const id = 'asg-880-reorder';
    const server = new WritingFakeServer({ assignmentId: id, reorder: true, initialDraft: 'Start.' });
    const { api } = mountWritingRoom({ server, initialText: 'Start.', assignmentId: id });
    await waitWritable();

    fireEvent.change(getEditor(), { target: { value: 'OLD\nversion.' } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    fireEvent.change(getEditor(), { target: { value: 'NEW\n“version’s” final. ' } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    server.releaseHeld();

    await waitFor(() => expect(server.canonicalDraft).toBe('NEW\n“version’s” final. '));
    expect(api.patchWith.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it('passes self-tests (drop_last_write, stale_wins_on_reorder, verify_mismatch, old_vs_old=0) and 20-seed CI slice', async () => {
    const st = await runWritingSelfTests880();
    expect(st.oldVsOldZeroDiff).toBe(true);
    expect(st.caughtDropLastWrite).toBe(true);
    expect(st.caughtStaleWinsOnReorder).toBe(true);
    expect(st.caughtVerifyMismatch).toBe(true);
    expect(st.passed).toBe(true);

    const seeds = Array.from({ length: 20 }, (_, i) => 884000 + i);
    const fuzz = await runWritingSeededFuzz(seeds);
    expect(fuzz.mismatches).toEqual([]);
  });
});
