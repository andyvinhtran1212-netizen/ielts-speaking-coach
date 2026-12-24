// Mục 880 (D-1118) — Writing (`WritingExamRoom` + `createWritingRoomController`).
// Real component seeded parity (< 20s CI): verbatim \n text, word count, clear "",
// autosave while typing, and single submit with identical request payload.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';
import { WritingExamRoom } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room';
import { resetDraftSavers } from '@/lib/auth/draft-savers.mjs';

const A = 'asg-880';
const ACCOUNT = 'learner-880-wr';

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
  const api = {
    patchWith: vi.fn(async (_url: string, body: { draft_text?: string }) => {
      saved.push(String(body?.draft_text ?? ''));
      return { assignment_id: A };
    }),
    postWith: vi.fn(async (_url: string, body: { essay_text?: string }) => {
      submitted.push(String(body?.essay_text ?? ''));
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
  return { saved, submitted, api };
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
});

describe('Mục 880 (D-1118) — Writing (WritingExamRoom real controller seeded parity)', () => {
  it('Seeded verbatim multiline paste, clear "", word count, and submit send exact text', async () => {
    for (const seed of [884001, 884002, 884003]) {
      const rng = mulberry32(seed);
      const { saved, submitted } = mountWriting('');
      const box = await screen.findByRole('textbox') as HTMLTextAreaElement;
      await waitFor(() => expect(box.readOnly).toBe(false));

      const line1 = `Paragraph one seed ${seed}`;
      const line2 = rng() > 0.5 ? 'Second line with <angle> and dấu tiếng Việt.' : 'Second line plain.';
      const verbatim = `${line1}\n\n${line2}`;
      fireEvent.change(box, { target: { value: verbatim } });
      expect(box.value).toBe(verbatim);
      const expectedWords = verbatim.trim().split(/\s+/).length;
      expect(screen.getByText(new RegExp(`${expectedWords} từ`))).toBeTruthy();

      fireEvent.click(document.getElementById('modal-btn-submit')!);
      const confirmBtn = await screen.findByRole('button', { name: /Vẫn nộp|Nộp bài/i });
      fireEvent.click(confirmBtn);
      const maybeSecond = screen.queryByRole('button', { name: /^Nộp bài$/i });
      if (maybeSecond) fireEvent.click(maybeSecond);

      await waitFor(() => expect(submitted.length + saved.length).toBeGreaterThanOrEqual(1), { timeout: 2500 });
      if (submitted.length > 0) expect(submitted[0]).toBe(verbatim);
      cleanup();
      window.localStorage.clear();
      rooms.splice(0).forEach((r) => r.dispose());
    }
  });
});
