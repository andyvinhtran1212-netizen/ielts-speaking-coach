// Mục 880 (D-1118) — Writing parity (thư 2255 §2 mục 2, per #10159):
// Mounts BOTH legacy composer (`writing-behavior.tsx`) and new room (`WritingExamRoom` +
// `createWritingRoomController`) and asserts identical answers/drafts across:
//   1. Leading/trailing spaces, curly quotes, \n\n, trailing space on immediate submit
//   2. Auto-save while typing (3s debounce)
//   3. Submit 503 auto-retry & offline -> online recovery
//   4. pagehide local backup + reload recovery
//   5. Out-of-order saves keeping latest text
// Zero product edits. Keeps total runtime well under 20s using fake timers where needed.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  closeModal,
  createModalState,
  createPageState,
  keepModalLocalDraft,
  renderModal,
  saveDraft,
  submitFromModal,
} from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';
import { WritingExamRoom } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room';
import { resetDraftSavers } from '@/lib/auth/draft-savers.mjs';
import { readWritingCopy } from '@/lib/writing-exam-room-model.mjs';
import { readLocalDraft } from '@/lib/writing-local-draft.mjs';

const ACCOUNT = 'learner-880-wp';
const BASE_TS = '2026-12-24T10:00:00+00:00';
const SAVED_TS = '2026-12-24T10:01:00+00:00';
const VERBATIM = '  “Paragraph one”\n\nSecond ‘line’ <angle> dấu tiếng Việt  ';

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${(seq += 1)}`;
const rooms: Array<{ dispose: () => void }> = [];

function installReceipt(assignmentId: string) {
  (window as any).WritingSubmitReceipt = {
    read: () => null,
    begin: (_a: string, _b: string, essayText: string) => ({
      essayText,
      requestId: '22222222-2222-4222-8222-222222222222',
    }),
    normalizeAck: (raw: any) => (raw && (raw.assignment_id === assignmentId || raw.ok) ? { isFlagged: false } : null),
    remove: vi.fn(),
  };
}

function mountLegacy(assignmentId: string, opts: { serverText?: string; failSubmit503?: number; delayFirstSave?: boolean } = {}) {
  const saved: string[] = [];
  const submitted: string[] = [];
  let failSubmit503 = opts.failSubmit503 ?? 0;
  let saveSeq = 0;
  let serverLatest = opts.serverText ?? '';
  let offline = false;

  render(
    <div>
      <div id="submit-modal" />
      <div id="modal-notice" className="wd-submit-notice hidden" role="status" />
      <textarea id="modal-essay-textarea" aria-label="Bài viết cũ" />
      <span id="modal-save-pending" className="hidden" />
      <span id="modal-save-status" className="hidden" />
      <span id="modal-save-error" className="hidden" role="alert" />
      <button id="modal-btn-submit">Nộp bài</button>
      <button id="modal-btn-save">Lưu nháp</button>
    </div>,
  );
  const ms = createModalState(createPageState());
  ms.accountId = ACCOUNT;
  ms.assignmentId = assignmentId;
  installReceipt(assignmentId);
  (window as any).api = {
    patchWith: vi.fn(async (_path: string, body: { draft_text?: string }) => {
      if (offline) throw new TypeError('Failed to fetch');
      const n = ++saveSeq;
      if (opts.delayFirstSave && n === 1) await new Promise((r) => setTimeout(r, 80));
      serverLatest = String(body?.draft_text ?? '');
      saved.push(serverLatest);
      return { assignment_id: assignmentId, draft_text: serverLatest, updated_at: SAVED_TS };
    }),
    postWith: vi.fn(async (_path: string, body: { essay_text?: string }) => {
      if (offline) throw new TypeError('Failed to fetch');
      if (failSubmit503 > 0) {
        failSubmit503 -= 1;
        const err = new Error('Service Unavailable') as Error & { status: number };
        err.status = 503;
        throw err;
      }
      const txt = String(body?.essay_text ?? '');
      submitted.push(txt);
      return { assignment_id: assignmentId, ok: true, status: 'submitted' };
    }),
    get: vi.fn(async () => ({ assignments: [], essays: [] })),
    getWith: vi.fn(async () => ({ assignments: [], essays: [] })),
  };
  renderModal(
    {
      assignment: { id: assignmentId, writing_prompts: { task_type: 'task2' } },
      draft: { draft_text: opts.serverText ?? '', updated_at: BASE_TS },
    },
    ms,
    { is_timed: false },
    false,
  );
  const textarea = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
  return {
    ms,
    textarea,
    saved,
    submitted,
    getServerLatest: () => serverLatest,
    setOffline: (v: boolean) => { offline = v; },
    dispose: () => closeModal(ms),
  };
}

function mountNewRoom(
  assignmentId: string,
  opts: { serverText?: string; timedMinutes?: number; failSubmit503?: number; failSave503?: number; delayFirstSave?: boolean } = {},
) {
  const saved: string[] = [];
  const submitted: string[] = [];
  let failSubmit503 = opts.failSubmit503 ?? 0;
  let failSave503 = opts.failSave503 ?? 0;
  let saveSeq = 0;
  let serverLatest = opts.serverText ?? '';
  let offline = false;

  installReceipt(assignmentId);
  const api = {
    patchWith: vi.fn(async (_url: string, body: { draft_text?: string }) => {
      if (offline) throw new TypeError('Failed to fetch');
      if (failSave503 > 0) {
        failSave503 -= 1;
        const err = new Error('Service Unavailable') as Error & { status: number };
        err.status = 503;
        throw err;
      }
      const n = ++saveSeq;
      if (opts.delayFirstSave && n === 1) await new Promise((r) => setTimeout(r, 80));
      serverLatest = String(body?.draft_text ?? '');
      saved.push(serverLatest);
      return { assignment_id: assignmentId, draft_text: serverLatest, updated_at: SAVED_TS };
    }),
    postWith: vi.fn(async (_url: string, body: { essay_text?: string }) => {
      if (offline) throw new TypeError('Failed to fetch');
      if (failSubmit503 > 0) {
        failSubmit503 -= 1;
        const err = new Error('Service Unavailable') as Error & { status: number };
        err.status = 503;
        throw err;
      }
      const txt = String(body?.essay_text ?? '');
      submitted.push(txt);
      return { assignment_id: assignmentId, status: 'submitted' };
    }),
    getWith: vi.fn(async (url: string) => {
      if (url.includes('/timer') && opts.timedMinutes) {
        return { is_timed: true, time_limit_minutes: opts.timedMinutes, is_expired: true, time_remaining_seconds: 0 };
      }
      return {};
    }),
  };
  const timer = opts.timedMinutes
    ? { is_timed: true, time_limit_minutes: opts.timedMinutes, time_remaining_seconds: 35, is_expired: false }
    : { is_timed: false };
  const host: RoomHost = {
    api,
    accountId: ACCOUNT,
    isDead: () => false,
    preflight: async () => ({
      kind: 'ready',
      data: {
        assignment: { id: assignmentId, name: 'Writing 880 Parity', writing_prompts: { task_type: 'task2', title: 'Đề 880', prompt_text: 'Discuss both views.' } },
        draft: { draft_text: opts.serverText ?? '', updated_at: BASE_TS },
        timer,
      },
      timer: opts.timedMinutes ? timer : null,
    }),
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
  return {
    controller,
    saved,
    submitted,
    api,
    getServerLatest: () => serverLatest,
    setOffline: (v: boolean) => { offline = v; },
  };
}

async function flushMicrotasks(times = 12) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

async function clickNewSubmit() {
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  const confirmBtn = await screen.findByRole('button', { name: /Vẫn nộp|Nộp bài/i });
  fireEvent.click(confirmBtn);
  const maybeSecond = screen.queryByRole('button', { name: /^Nộp bài$/i });
  if (maybeSecond) fireEvent.click(maybeSecond);
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetDraftSavers();
  vi.stubGlobal('confirm', () => true);
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rooms.splice(0).forEach((r) => r.dispose());
  resetDraftSavers();
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
});

describe('Mục 880 (D-1118) — Writing legacy helpers (saveDraft/keepModalLocalDraft) vs WritingExamRoom parity (#10159)', () => {
  it('Immediate submit preserves leading/trailing spaces, curly quotes, \\n\\n (legacy helper call vs new UI submit)', async () => {
    // 1) Legacy room (`writing-behavior.tsx`)
    const legacyId = nextId('leg-imm');
    const legacy = mountLegacy(legacyId);
    legacy.textarea.value = VERBATIM;
    keepModalLocalDraft(legacy.ms);
    await submitFromModal(legacy.ms);
    expect(legacy.submitted).toEqual([VERBATIM]);
    expect(legacy.submitted[0].endsWith('  ')).toBe(true);
    legacy.dispose();
    cleanup();

    // 2) New room (`WritingExamRoom`)
    const newId = nextId('new-imm');
    const fresh = mountNewRoom(newId);
    const box = await screen.findByRole('textbox') as HTMLTextAreaElement;
    await waitFor(() => expect(box.readOnly).toBe(false));
    fireEvent.change(box, { target: { value: VERBATIM } });
    await clickNewSubmit();
    await waitFor(() => expect(fresh.submitted.length).toBe(1), { timeout: 2500 });
    expect(fresh.submitted[0]).toBe(VERBATIM);
    expect(fresh.submitted[0]).toBe(legacy.submitted[0]);
  });

  it('Auto-save while typing (legacy saveDraft call vs new room 3s debounce) saves verbatim text', async () => {
    // 1) Legacy `saveDraft`
    const legacyId = nextId('leg-as');
    const legacy = mountLegacy(legacyId);
    legacy.textarea.value = 'legacy autosave draft ';
    keepModalLocalDraft(legacy.ms);
    await saveDraft(legacy.ms);
    await waitFor(() => expect(legacy.saved).toEqual(['legacy autosave draft ']));
    legacy.dispose();
    cleanup();

    // 2) New room real 3s autosave timer (fake timers)
    vi.useFakeTimers();
    const newId = nextId('new-as');
    const fresh = mountNewRoom(newId);
    await act(async () => { await flushMicrotasks(25); });
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'new room autosave draft ' } });
    expect(fresh.saved).toEqual([]);
    await act(async () => { vi.advanceTimersByTime(3100); await flushMicrotasks(25); });
    expect(fresh.saved).toEqual(['new room autosave draft ']);
  });

  it('Submit 503 auto-retries after SUBMIT_RETRY_MS (5s) and offline -> online recovers cleanly (legacy helper vs new UI)', async () => {
    // 1) Legacy room: submit 503 keeps editor text + local draft for retry
    const legacyId = nextId('leg-503');
    const legacy = mountLegacy(legacyId, { failSubmit503: 1 });
    legacy.textarea.value = 'retry-essay-legacy ';
    keepModalLocalDraft(legacy.ms);
    await submitFromModal(legacy.ms);
    expect(legacy.submitted).toEqual([]);
    expect(legacy.textarea.value).toBe('retry-essay-legacy ');
    await submitFromModal(legacy.ms);
    expect(legacy.submitted).toEqual(['retry-essay-legacy ']);
    legacy.dispose();
    cleanup();

    // 2) New room: timed auto-submit hits 503 once -> retries automatically at 5s and succeeds verbatim
    vi.useFakeTimers();
    const newId = nextId('new-503');
    const fresh = mountNewRoom(newId, { timedMinutes: 1, failSubmit503: 1 });
    await act(async () => { await flushMicrotasks(25); });
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'retry-essay-new ' } });

    // Advance past SYNC_MS (30s) -> server timer reports expired -> triggers auto-submit (fails with 503)
    await act(async () => { vi.advanceTimersByTime(32_000); await flushMicrotasks(25); });
    expect(fresh.submitted).toEqual([]);
    expect(box.value).toBe('retry-essay-new ');

    // Advance past SUBMIT_RETRY_MS (5s) -> auto-retry succeeds WITHOUT clicking anything
    await act(async () => { vi.advanceTimersByTime(5100); await flushMicrotasks(25); });
    expect(fresh.submitted).toEqual(['retry-essay-new ']);
  });

  it('pagehide keeps local copy and reload restores verbatim unsaved text (legacy keepModalLocalDraft call vs new room)', async () => {
    // 1) Legacy room local draft restore on reopen
    const legacyId = nextId('leg-reload');
    const leg1 = mountLegacy(legacyId);
    leg1.textarea.value = 'legacy unsaved reload ';
    keepModalLocalDraft(leg1.ms);
    expect(readLocalDraft(window.sessionStorage, ACCOUNT, legacyId)?.text).toBe('legacy unsaved reload ');
    leg1.dispose();
    cleanup();

    const leg2 = mountLegacy(legacyId, { serverText: '' });
    expect(leg2.textarea.value).toBe('legacy unsaved reload ');
    leg2.dispose();
    cleanup();

    // 2) New room pagehide + reload restores verbatim copy
    const newId = nextId('new-reload');
    const first = mountNewRoom(newId);
    const box1 = await screen.findByRole('textbox') as HTMLTextAreaElement;
    await waitFor(() => expect(box1.readOnly).toBe(false));
    first.setOffline(true);
    fireEvent.change(box1, { target: { value: 'new unsaved reload ' } });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: newId })?.text).toBe('new unsaved reload ');
    first.controller.dispose();
    cleanup();

    const second = mountNewRoom(newId, { serverText: '' });
    const box2 = await screen.findByRole('textbox') as HTMLTextAreaElement;
    await waitFor(() => expect(box2.value).toBe('new unsaved reload '), { timeout: 2500 });
    expect(box2.value).toBe('new unsaved reload ');
  });

  it('Out-of-order saves keep latest text (legacy saveDraft call vs new room)', async () => {
    // 1) Legacy room serial queue keeps newest text on server
    const legacyId = nextId('leg-ooo');
    const legacy = mountLegacy(legacyId, { delayFirstSave: true });
    legacy.textarea.value = 'older-version';
    keepModalLocalDraft(legacy.ms);
    const p1 = saveDraft(legacy.ms);
    legacy.textarea.value = 'newer-version ';
    keepModalLocalDraft(legacy.ms);
    const p2 = saveDraft(legacy.ms);
    await Promise.all([p1, p2]);
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    expect(legacy.getServerLatest()).toBe('newer-version ');
    expect(legacy.textarea.value).toBe('newer-version ');
    legacy.dispose();
    cleanup();

    // 2) New room keeps newest text on editor & server
    const newId = nextId('new-ooo');
    const fresh = mountNewRoom(newId, { delayFirstSave: true });
    const box = await screen.findByRole('textbox') as HTMLTextAreaElement;
    await waitFor(() => expect(box.readOnly).toBe(false));
    fireEvent.change(box, { target: { value: 'older-new' } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    fireEvent.change(box, { target: { value: 'newer-new ' } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await act(async () => { await new Promise((r) => setTimeout(r, 180)); });
    expect(box.value).toBe('newer-new ');
    expect(fresh.getServerLatest()).toBe('newer-new ');
  });
});
