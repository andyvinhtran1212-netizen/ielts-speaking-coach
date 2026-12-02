import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import {
  createModalState,
  createPageState,
  keepModalLocalDraft,
  loadAssignments,
  reconcileSubmission,
  renderModal,
  renderRetainedDrafts,
  submitFromModal,
} from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { resetDraftSavers } from '@/lib/auth/draft-savers.mjs';
import { keepLocalDraft, readLocalDraft, LOCAL_DRAFT_MAX_CHARS } from '@/lib/writing-local-draft.mjs';

// H99 (follow-up to #2845): unsent Writing text must survive a submission it
// was not part of, and stay reachable (read-only) after the assignment closed.

const ACCOUNT = 'u-1';
const ASSIGNMENT = 'a-1';
const BASE = '2026-11-23T10:00:00+00:00';
const SUBMITTED = [{ id: ASSIGNMENT, status: 'submitted', name: 'Task 2 practice' }];

beforeEach(() => {
  window.sessionStorage.clear();
  resetDraftSavers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
});

function setup() {
  render(<div>
    <div id="modal-notice" className="wd-submit-notice hidden" role="status"></div>
    <textarea id="modal-essay-textarea" aria-label="Bài viết"></textarea>
    <span id="modal-save-pending" className="hidden"></span>
    <span id="modal-save-status" className="hidden"></span>
    <span id="modal-save-error" className="hidden" role="alert"></span>
    <button id="modal-btn-submit">Nộp bài</button>
    <button id="modal-btn-save">Lưu nháp</button>
    <div id="submission-notice" className="hidden"></div>
    <section><div id="assignments-list"></div></section>
  </div>);
  const ms = createModalState(createPageState());
  ms.accountId = ACCOUNT;
  ms.assignmentId = ASSIGNMENT;
  const api = {
    patchWith: vi.fn(),
    postWith: vi.fn(async () => ({})),
    get: vi.fn(async () => ({ assignments: [], essays: [] })),
    getWith: vi.fn(),
  };
  (window as any).api = api;
  return { ms, api };
}

function receiptHelper(essayText: string) {
  const helper = {
    read: () => null as any,
    begin: vi.fn(() => ({ account: ACCOUNT, assignmentId: ASSIGNMENT, essayText, requestId: 'req-1' })),
    normalizeAck: () => ({ isFlagged: false }),
    remove: vi.fn(),
  };
  (window as any).WritingSubmitReceipt = helper;
  return helper;
}

const open = (ms: any, text: string) => renderModal(
  { assignment: { id: ASSIGNMENT, writing_prompts: { task_type: 'task2' } }, draft: { draft_text: text, updated_at: BASE } },
  ms, { is_timed: false }, false,
);
const stored = () => readLocalDraft(window.sessionStorage, ACCOUNT, ASSIGNMENT);
const panel = () => document.getElementById('retained-drafts');

it('P1: retrying an old receipt keeps text typed after it, because only the receipt text was acknowledged', async () => {
  const { ms } = setup();
  open(ms, 'Old.');
  receiptHelper('Old.');
  (document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value = 'Old. And more typed after the ambiguous submit.';
  keepModalLocalDraft(ms);

  await submitFromModal(ms, true);

  expect(stored()?.text).toBe('Old. And more typed after the ambiguous submit.');
});

it('control: a copy that is exactly the acknowledged text is dropped', async () => {
  const { ms } = setup();
  open(ms, 'Same.');
  receiptHelper('Same.');
  (document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value = 'Same.';
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Same.', base: BASE });

  await submitFromModal(ms, true);

  expect(stored()).toBeNull();
});

it('P1: reconciling an older receipt after reload keeps a newer copy and drops an identical one', async () => {
  const { ms, api } = setup();
  const helper = receiptHelper('Old.');
  (api as any).get.mockResolvedValue({ submitted: true });
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Old. Newer.', base: BASE });
  const receipt = { account: ACCOUNT, assignmentId: ASSIGNMENT, essayText: 'Old.', requestId: 'req-1' };

  expect(await reconcileSubmission(receipt, api)).toBeTruthy();
  expect(helper.remove).toHaveBeenCalledWith(ACCOUNT, ASSIGNMENT);
  expect(stored()?.text).toBe('Old. Newer.');

  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Old.', base: BASE });
  await reconcileSubmission(receipt, api);
  expect(stored()).toBeNull();
});

it('P2: a retained copy of a submitted assignment is shown read-only, can be copied and then discarded', async () => {
  const { ms, api } = setup();
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Unchosen <img src=x onerror=alert(1)> text.', base: BASE });
  const writeText = vi.fn(async () => undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

  renderRetainedDrafts(ms, SUBMITTED);

  const area = screen.getByLabelText('Task 2 practice') as HTMLTextAreaElement;
  expect(area.readOnly).toBe(true);
  expect(area.value).toBe('Unchosen <img src=x onerror=alert(1)> text.');
  expect(panel()?.querySelector('img')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Sao chép' }));
  await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith('Unchosen <img src=x onerror=alert(1)> text.'));

  fireEvent.click(screen.getByRole('button', { name: 'Đã sao chép, bỏ bản này' }));
  expect(panel()).toBeNull();
  expect(stored()).toBeNull();
  expect(api.postWith).not.toHaveBeenCalled();
  expect(api.get).not.toHaveBeenCalled();
});

it('P2: nothing is listed for an open assignment, a pending receipt, another account, or an expired copy', () => {
  const { ms } = setup();
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Mine.', base: BASE });

  renderRetainedDrafts(ms, [{ id: ASSIGNMENT, status: 'in_progress' }]);
  expect(panel()).toBeNull();

  (window as any).WritingSubmitReceipt = { read: () => ({ essayText: 'x' }) };
  renderRetainedDrafts(ms, SUBMITTED);
  expect(panel()).toBeNull();
  delete (window as any).WritingSubmitReceipt;

  window.sessionStorage.clear();
  keepLocalDraft(window.sessionStorage, { accountId: 'u-1x', assignmentId: ASSIGNMENT, text: 'Other account.', base: BASE });
  keepLocalDraft(window.sessionStorage, { accountId: 'u-2', assignmentId: ASSIGNMENT, text: 'Other account.', base: BASE });
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Too old.', base: BASE, now: Date.now() - 25 * 3600 * 1000 });
  renderRetainedDrafts(ms, SUBMITTED);
  expect(panel()).toBeNull();
});

it('switching account clears the list at once and shows only the new account copies', () => {
  const { ms } = setup();
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Account one.', base: BASE });
  renderRetainedDrafts(ms, SUBMITTED);
  expect(panel()).not.toBeNull();

  ms.accountId = 'u-2';
  renderRetainedDrafts(ms, SUBMITTED);
  expect(panel()).toBeNull();
});

it('a refused write keeps the previous copy readable and does not report the new text as kept', () => {
  const { ms } = setup();
  open(ms, 'Server.');
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Last good copy.', base: BASE });
  const area = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;

  area.value = 'x'.repeat(LOCAL_DRAFT_MAX_CHARS + 1);
  expect(keepModalLocalDraft(ms)).toBe(false);
  expect(stored()?.text).toBe('Last good copy.');

  const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('quota', 'QuotaExceededError'); });
  area.value = 'Newer text the quota refused.';
  expect(keepModalLocalDraft(ms)).toBe(false);
  setItem.mockRestore();
  expect(stored()?.text).toBe('Last good copy.');
});

it('P1: a submit whose reply was lost and is then reconciled keeps text typed after the receipt', async () => {
  const { ms, api } = setup();
  open(ms, 'Old.');
  receiptHelper('Old.');
  (document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value = 'Old. Typed while the reply was lost.';
  keepModalLocalDraft(ms);
  api.postWith.mockRejectedValueOnce(new Error('lost reply'));
  api.get.mockResolvedValue({ submitted: true });

  await submitFromModal(ms, true);

  expect(stored()?.text).toBe('Old. Typed while the reply was lost.');
});

it('a failed assignment list read removes the retained-drafts block instead of leaving a stale one', async () => {
  const { ms, api } = setup();
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Unsent.', base: BASE });
  renderRetainedDrafts(ms, SUBMITTED);
  expect(panel()).not.toBeNull();

  api.get.mockRejectedValue(Object.assign(new Error('boom'), { status: 500 }));
  await loadAssignments(api, ms);

  expect(panel()).toBeNull();
  expect(stored()?.text).toBe('Unsent.');
});

it('after discarding the last copy keyboard focus moves to the assignment list', () => {
  const { ms } = setup();
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Unsent.', base: BASE });
  renderRetainedDrafts(ms, SUBMITTED);
  fireEvent.click(screen.getByRole('button', { name: 'Đã sao chép, bỏ bản này' }));
  expect(document.activeElement).toBe(document.getElementById('assignments-list'));
});
