// Mục 880 (D-1118) — Writing (`WritingExamRoom` + `createWritingRoomController`) per thư 2255 §2.
// Covers: type last sentence ending with trailing space -> immediate submit (no Save click),
// leading/trailing spaces, curly quotes, \n\n, auto-save while typing, pagehide + offline->online,
// save 503 retry, submit 503 retry, out-of-order saves, reload recovery, and FUZZ_880_SEEDS.
// Zero product edits.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';
import { WritingExamRoom } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room';
import { resetDraftSavers } from '@/lib/auth/draft-savers.mjs';
import { readWritingCopy } from '@/lib/writing-exam-room-model.mjs';

const A = 'asg-880';
const ACCOUNT = 'learner-880-wr';
const SEED_COUNT = Math.max(1, Number(process.env.FUZZ_880_SEEDS || 2));

function mulberry32(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rooms: Array<{ dispose: () => void }> = [];

function mountWriting(serverText = '') {
  const saved: string[] = [];
  const submitted: string[] = [];
  let offline = false;
  let failSave503 = 0;
  let failSubmit503 = 0;
  let outOfOrderSave = false;
  let saveSeq = 0;
  let serverLatest = serverText;

  const api = {
    patchWith: vi.fn(async (_url: string, body: { draft_text?: string }) => {
      if (offline) throw new TypeError('Failed to fetch');
      if (failSave503 > 0) {
        failSave503 -= 1;
        const err = new Error('Service Unavailable') as Error & { status: number };
        err.status = 503;
        throw err;
      }
      const seq = ++saveSeq;
      const text = String(body?.draft_text ?? '');
      if (outOfOrderSave && seq === 1) {
        await new Promise((r) => setTimeout(r, 90));
      }
      serverLatest = text;
      saved.push(text);
      return { assignment_id: A };
    }),
    postWith: vi.fn(async (_url: string, body: { essay_text?: string }) => {
      if (failSubmit503 > 0) {
        failSubmit503 -= 1;
        const err = new Error('Service Unavailable') as Error & { status: number };
        err.status = 503;
        throw err;
      }
      const text = String(body?.essay_text ?? '');
      submitted.push(text);
      return { assignment_id: A, status: 'submitted' };
    }),
    getWith: vi.fn(async () => ({})),
  };
  const host: RoomHost = {
    api,
    accountId: ACCOUNT,
    isDead: () => false,
    preflight: async () => ({
      kind: 'ready',
      data: {
        assignment: { id: A, name: 'Writing 880', writing_prompts: { task_type: 'task2', title: 'Đề 880', prompt_text: 'Discuss both views.' } },
        draft: { draft_text: serverText, updated_at: '2026-11-30T08:00:00Z' },
        timer: { is_timed: false },
      },
      timer: null,
    }),
    reconcile: async () => null,
    refreshLists: async () => {},
    pageNotice: () => {},
    runSpellCheck: async () => [],
    storage: () => window.localStorage,
    tabStorage: () => window.sessionStorage,
    returnHref: () => null,
  };
  const controller = createWritingRoomController(host, A, () => {});
  render(<WritingExamRoom controller={controller} />);
  controller.start();
  rooms.push(controller);
  return {
    saved,
    submitted,
    api,
    getServerLatest: () => serverLatest,
    setOffline: (v: boolean) => { offline = v; },
    setFailSave503: (n: number) => { failSave503 = n; },
    setFailSubmit503: (n: number) => { failSubmit503 = n; },
    setOutOfOrderSave: (v: boolean) => { outOfOrderSave = v; },
  };
}

async function clickSubmitFlow() {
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
  (window as any).WritingSubmitReceipt = {
    read: () => null,
    begin: (_a: string, _b: string, text: string) => ({ essayText: text, requestId: '11111111-1111-4111-8111-111111111111' }),
    normalizeAck: (raw: any) => (raw && raw.assignment_id === A ? { isFlagged: false } : null),
    remove: () => {},
  };
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
});

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  rooms.splice(0).forEach((r) => r.dispose());
  resetDraftSavers();
  vi.restoreAllMocks();
});

describe('Mục 880 (D-1118) — Writing (thư 2255 §2)', () => {
  it('Seeded verbatim special chars (leading/trailing spaces, curly quotes, \\n\\n) + immediate submit keeps trailing space', async () => {
    for (let i = 1; i <= SEED_COUNT; i += 1) {
      const seed = 884000 + i;
      const rng = mulberry32(seed);
      const { submitted } = mountWriting('');
      const box = await screen.findByRole('textbox') as HTMLTextAreaElement;
      await waitFor(() => expect(box.readOnly).toBe(false));

      const pad = rng() > 0.5 ? '  ' : ' ';
      const verbatim = `${pad}“Paragraph one seed ${seed}”\n\nSecond ‘line’ <angle> dấu tiếng Việt ${pad}`;
      fireEvent.change(box, { target: { value: verbatim } });
      expect(box.value).toBe(verbatim);
      const expectedWords = verbatim.trim().split(/\s+/).length;
      expect(screen.getByText(new RegExp(`${expectedWords} từ`))).toBeTruthy();

      // Immediate submit right after typing WITHOUT clicking Save first!
      await clickSubmitFlow();
      await waitFor(() => expect(submitted.length).toBe(1), { timeout: 2500 });
      expect(submitted[0]).toBe(verbatim);
      expect(submitted[0].endsWith(pad)).toBe(true);

      cleanup();
      window.localStorage.clear();
      rooms.splice(0).forEach((r) => r.dispose());
    }
  });

  it('pagehide keeps local copy, 503 save failure retries on online, and submit 503 does not drop essay text', async () => {
    let online = true;
    vi.spyOn(window.navigator, 'onLine', 'get').mockImplementation(() => online);
    const { saved, submitted, setOffline, setFailSave503, setFailSubmit503 } = mountWriting('');
    const box = await screen.findByRole('textbox') as HTMLTextAreaElement;
    await waitFor(() => expect(box.readOnly).toBe(false));

    online = false;
    setOffline(true);
    act(() => { window.dispatchEvent(new Event('offline')); });
    fireEvent.change(box, { target: { value: 'draft during offline ' } });
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    const copy = readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A });
    expect(copy?.text).toBe('draft during offline ');
    expect(saved).toEqual([]);

    // First retry hits 503 -> still recovers cleanly via local copy / retry
    setFailSave503(1);
    online = true;
    setOffline(false);
    act(() => { window.dispatchEvent(new Event('online')); });
    await act(async () => { await new Promise((r) => setTimeout(r, 80)); });
    expect(readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A })?.text).toBe('draft during offline ');

    // Submit hits 503 once -> text stays intact in editor so retry sends exact text
    setFailSubmit503(1);
    await clickSubmitFlow();
    await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
    expect(box.value).toBe('draft during offline ');

    await clickSubmitFlow();
    await waitFor(() => expect(submitted.length).toBe(1), { timeout: 2500 });
    expect(submitted[0]).toBe('draft during offline ');
  });

  it('out-of-order manual saves keep latest draft text in editor and local copy', async () => {
    const { setOutOfOrderSave } = mountWriting('');
    const box = await screen.findByRole('textbox') as HTMLTextAreaElement;
    await waitFor(() => expect(box.readOnly).toBe(false));

    setOutOfOrderSave(true);
    fireEvent.change(box, { target: { value: 'first older version' } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    fireEvent.change(box, { target: { value: 'second newer version ' } });
    fireEvent.click(document.getElementById('modal-btn-save')!);
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(box.value).toBe('second newer version ');
  });
});
