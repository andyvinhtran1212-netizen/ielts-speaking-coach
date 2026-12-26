import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  closeModal,
  createModalState,
  createPageState,
  keepModalLocalDraft,
  renderModal,
  saveDraft,
  submitFromModal,
} from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { writingDraftQueue } from '@/lib/writing-draft-queue.mjs';
import { readLocalDraft } from '@/lib/writing-local-draft.mjs';

// Item 703 (WRITING-DRAFT-SERIAL-1): two draft saves of one essay never overlap,
// so an older text cannot reach the server after a newer one.

const ACCOUNT = 'u-703';
const BASE = '2026-12-23T10:00:00+00:00';
const SAVED_AT = '2026-12-23T10:01:00+00:00';
let assignment = 0;
let current: string;

type Sent = { path: string; text: string; base: string | null; options: any; ack: (at?: string) => void; fail: (error: Error) => void };

beforeEach(() => {
  window.sessionStorage.clear();
  current = 'a-' + (assignment += 1); // the queue lives as long as the tab
  vi.stubGlobal('confirm', () => true);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
});

function setup() {
  render(<div>
    <div id="submit-modal"></div>
    <div id="modal-notice" className="wd-submit-notice hidden" role="status"></div>
    <textarea id="modal-essay-textarea" aria-label="Bài viết"></textarea>
    <span id="modal-save-pending" className="hidden"></span>
    <span id="modal-save-status" className="hidden"></span>
    <span id="modal-save-error" className="hidden" role="alert"></span>
    <button id="modal-btn-submit">Nộp bài</button>
    <button id="modal-btn-save">Lưu nháp</button>
  </div>);
  const ms = createModalState(createPageState());
  const sent: Sent[] = [];
  const submits: { ack: () => void; fail: (error: any) => void }[] = [];
  (window as any).api = {
    patchWith: vi.fn((path: string, body: any, _headers: any, options: any) => new Promise((resolve, reject) => {
      const id = decodeURIComponent(path.split('/').at(-2)!);
      options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
      sent.push({
        path, text: body.draft_text, base: body.base_updated_at, options, fail: reject,
        ack: (at = SAVED_AT) => resolve({ assignment_id: id, draft_text: body.draft_text, updated_at: at }),
      });
    })),
    postWith: vi.fn(() => new Promise((resolve, reject) => {
      submits.push({ ack: () => resolve({ ok: true }), fail: reject });
    })),
    get: vi.fn(async () => ({ assignments: [], essays: [] })),
  };
  (window as any).WritingSubmitReceipt = {
    read: () => null,
    begin: (_account: string, _assignment: string, essayText: string) => ({ essayText, requestId: 'submit-1' }),
    normalizeAck: (raw: any) => (raw?.ok ? { isFlagged: false } : null),
    remove: vi.fn(),
  };
  return { ms, sent, submits, texts: () => sent.map((row) => row.text) };
}
const textarea = () => document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
const visible = (id: string) => !document.getElementById(id)!.classList.contains('hidden');
const settle = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); await new Promise((r) => setTimeout(r)); };

function open(ms: any, id = current) {
  ms.accountId = ACCOUNT;
  ms.assignmentId = id;
  renderModal(
    { assignment: { id, writing_prompts: { task_type: 'task2' } }, draft: { draft_text: '', updated_at: BASE } },
    ms, { is_timed: false }, false,
  );
}
function type(ms: any, text: string) {
  textarea().value = text;
  keepModalLocalDraft(ms);
  return saveDraft(ms);
}

it('typing twice while a save is pending: two requests in all, the second with the newest text, "Đã lưu" only then', async () => {
  const { ms, sent, texts } = setup();
  open(ms);
  void type(ms, 'one');
  void type(ms, 'one two');
  void type(ms, 'one two three');
  await settle();
  expect(texts()).toEqual(['one']);

  sent[0].ack();
  await settle();
  expect(texts()).toEqual(['one', 'one two three']);
  expect(visible('modal-save-status')).toBe(false);
  expect(visible('modal-save-pending')).toBe(true);

  sent[1].ack();
  await settle();
  expect(sent).toHaveLength(2);
  expect(visible('modal-save-status')).toBe(true);
  expect(visible('modal-save-pending')).toBe(false);
  expect(readLocalDraft(window.sessionStorage, ACCOUNT, current)).toBeNull();
});

it('a failed save does not stop the next one, and its error is not shown over it', async () => {
  const { ms, sent, texts } = setup();
  open(ms);
  void type(ms, 'one');
  void type(ms, 'one two');
  sent[0].fail(new Error('offline'));
  await settle();
  expect(texts()).toEqual(['one', 'one two']);
  expect(visible('modal-save-error')).toBe(false);
  sent[1].fail(new Error('offline'));
  await settle();
  expect(visible('modal-save-error')).toBe(true);
  expect(readLocalDraft(window.sessionStorage, ACCOUNT, current)?.text).toBe('one two');
});

it('closing during a save still sends the last text, draws nothing, and drops the device copy of that text', async () => {
  const { ms, sent, texts } = setup();
  open(ms);
  void type(ms, 'one');
  void type(ms, 'one two');
  closeModal(ms);
  expect(visible('modal-save-pending')).toBe(false);
  sent[0].ack();
  await settle();
  expect(texts()).toEqual(['one', 'one two']);
  expect(readLocalDraft(window.sessionStorage, ACCOUNT, current)?.text).toBe('one two');
  sent[1].ack();
  await settle();
  expect(readLocalDraft(window.sessionStorage, ACCOUNT, current)).toBeNull();
  expect(visible('modal-save-status')).toBe(false);
});

it('the same assignment opened again joins the queue it left', async () => {
  const { ms, sent, texts } = setup();
  open(ms);
  void type(ms, 'one');
  closeModal(ms);
  open(ms);
  void type(ms, 'one again');
  await settle();
  expect(texts()).toEqual(['one']);
  sent[0].ack();
  await settle();
  expect(texts()).toEqual(['one', 'one again']);
  sent[1].ack();
});

it('two assignments do not wait for each other and never swap text', async () => {
  const { ms, sent } = setup();
  const other = current + '-other';
  open(ms);
  void type(ms, 'first essay');
  void type(ms, 'first essay, longer');
  closeModal(ms);
  open(ms, other);
  void type(ms, 'second essay');
  await settle();
  sent[0].ack();
  await settle();
  expect(sent.map((row) => [row.path.split('/').at(-2), row.text])).toEqual([
    [current, 'first essay'], [other, 'second essay'], [current, 'first essay, longer'],
  ]);
  sent[1].ack(); sent[2].ack();
});

it('submitting during a save: nothing is saved after the submission', async () => {
  const { ms, sent, submits, texts } = setup();
  open(ms);
  void type(ms, 'one');
  void type(ms, 'one two');
  const submitting = submitFromModal(ms, false, async () => []);
  await settle();
  void type(ms, 'one two three');
  sent[0].ack();
  await settle();
  submits[0].ack();
  await submitting;
  await settle();
  expect(texts()).toEqual(['one']);
});

it('a rejected submission saves the text on screen again', async () => {
  const { ms, submits, sent, texts } = setup();
  open(ms);
  textarea().value = 'the essay on screen';
  const submitting = submitFromModal(ms, false, async () => []);
  await settle();
  expect(texts()).toEqual([]);
  submits[0].fail(Object.assign(new Error('Bài quá ngắn'), { status: 422 }));
  await submitting;
  await settle();
  expect(texts()).toEqual(['the essay on screen']);
  sent[0].ack();
});

it('an expired assignment is submitted once and what waits is not sent', async () => {
  const { ms, sent, submits, texts } = setup();
  open(ms);
  void type(ms, 'one');
  void type(ms, 'one two');
  sent[0].fail(new Error('Hết giờ làm bài'));
  await settle();
  expect(submits).toHaveLength(1);
  submits[0].fail(Object.assign(new Error('Hết giờ làm bài'), { status: 410 }));
  await settle();
  expect(texts()).toEqual(['one']);
  expect(submits).toHaveLength(1);
});

it('another account: the waiting save is dropped, and every save refuses another session', async () => {
  const { ms, sent, texts } = setup();
  open(ms);
  void type(ms, 'one');
  void type(ms, 'one two');
  expect(() => sent[0].options.assertSessionOwner(ACCOUNT)).not.toThrow();
  expect(() => sent[0].options.assertSessionOwner('someone-else')).toThrow();
  expect(() => sent[0].options.assertSessionOwner(null)).toThrow();
  writingDraftQueue.keepOnly('someone-else');
  sent[0].ack();
  await settle();
  expect(texts()).toEqual(['one']);
});

it('a request that never answers gives way to the next save after 30 seconds', async () => {
  vi.useFakeTimers();
  const { ms, texts } = setup();
  open(ms);
  void type(ms, 'one');
  void type(ms, 'one two');
  await vi.advanceTimersByTimeAsync(29_000);
  expect(texts()).toEqual(['one']);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(texts()).toEqual(['one', 'one two']);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(document.getElementById('modal-save-error')!.textContent).toContain('máy chủ chưa trả lời');
});

// The server below keeps one draft and applies a save only over the revision it
// names, as PATCH /draft does (backend/tests/test_writing_draft_revision.py).
function server(sent: Sent[]) {
  let revision = 0;
  const stamp = () => `2026-12-23T10:00:00.${String(revision).padStart(6, '0')}+00:00`;
  const state = { text: '', updated_at: BASE as string | null };
  return {
    state,
    /** The request reaches the database now, whether or not the browser still waits. */
    commit(index: number) {
      const save = sent[index];
      if (save.base !== state.updated_at) {
        save.fail(Object.assign(new Error('Bản nháp vừa được lưu ở nơi khác.'), {
          status: 409, code: 'draft_changed', detail: { code: 'draft_changed', updated_at: state.updated_at },
        }));
        return false;
      }
      revision += 1;
      Object.assign(state, { text: save.text, updated_at: stamp() });
      save.ack(state.updated_at!);
      return true;
    },
    pasteLogged() { revision += 1; state.updated_at = stamp(); },
  };
}

it('an older save that the server finishes after the timeout cannot replace the newer text', async () => {
  vi.useFakeTimers();
  const { ms, sent } = setup();
  const db = server(sent);
  open(ms);
  void type(ms, 'older');
  void type(ms, 'newest');
  await vi.advanceTimersByTimeAsync(30_500);
  expect(sent.map((row) => row.text)).toEqual(['older', 'newest']);
  // Outcome of the older save unknown: the device copy stays until the newer one is confirmed.
  expect(readLocalDraft(window.sessionStorage, ACCOUNT, current)?.text).toBe('newest');

  expect(db.commit(1)).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(visible('modal-save-status')).toBe(true);
  expect(readLocalDraft(window.sessionStorage, ACCOUNT, current)).toBeNull();

  expect(db.commit(0)).toBe(false);
  await vi.advanceTimersByTimeAsync(100);
  expect(db.state.text).toBe('newest');
  expect(sent).toHaveLength(2);
});

it('when the older save lands first after all, the newer one follows its revision', async () => {
  vi.useFakeTimers();
  const { ms, sent } = setup();
  const db = server(sent);
  open(ms);
  void type(ms, 'older');
  void type(ms, 'newest');
  await vi.advanceTimersByTimeAsync(30_500);
  expect(db.commit(0)).toBe(true);
  expect(db.commit(1)).toBe(false);
  await vi.advanceTimersByTimeAsync(100);
  expect(db.commit(2)).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(db.state.text).toBe('newest');
  expect(visible('modal-save-error')).toBe(false);
  expect(visible('modal-save-status')).toBe(true);
});

it('a paste logged between two saves moves the revision; the next save goes through without a word', async () => {
  const { ms, sent } = setup();
  const db = server(sent);
  open(ms);
  void type(ms, 'one');
  db.commit(0);
  await settle();
  db.pasteLogged();
  void type(ms, 'one two');
  expect(db.commit(1)).toBe(false);
  await settle();
  expect(visible('modal-save-error')).toBe(false);
  expect(db.commit(2)).toBe(true);
  await settle();
  expect(db.state.text).toBe('one two');
});

it('a save with no answer and nothing after it: an error, and the device copy stays', async () => {
  vi.useFakeTimers();
  const { ms } = setup();
  open(ms);
  void type(ms, 'only text');
  await vi.advanceTimersByTimeAsync(30_500);
  expect(visible('modal-save-error')).toBe(true);
  expect(readLocalDraft(window.sessionStorage, ACCOUNT, current)?.text).toBe('only text');
});
