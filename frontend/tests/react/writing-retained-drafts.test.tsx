import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const authState: { status: string; user: { id: string } | null } = {
  status: 'signed-in',
  user: { id: 'u-1' },
};
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));

import {
  WritingBehavior,
  createModalState,
  createPageState,
  keepModalLocalDraft,
  loadAssignments,
  reconcileSubmission,
  renderModal,
  renderRetainedDrafts,
  saveDraft,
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
  authState.status = 'signed-in';
  authState.user = { id: ACCOUNT };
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
  const api: {
    patchWith: ReturnType<typeof vi.fn>;
    postWith: ReturnType<typeof vi.fn>;
    get: ReturnType<typeof vi.fn>;
    getWith: ReturnType<typeof vi.fn>;
  } = {
    patchWith: vi.fn(),
    postWith: vi.fn(async () => ackBody()),
    get: vi.fn(async () => ({ assignments: [], essays: [] })),
    getWith: vi.fn(async (path: string) => api.get(path)),
  };
  (window as any).api = api;
  return { ms, api };
}

const TERMINAL_RECEIPT_STATUS = new Set(['submitted', 'grading', 'graded', 'reviewed', 'delivered', 'failed']);
const ackBody = (status = 'submitted') => ({ essay_id: 'e-1', assignment_id: ASSIGNMENT, status });

function receiptHelper(essayText?: string) {
  const rows = new Map<string, any>();
  const key = (acc: string, asg: string) => `${acc}:${asg}`;
  const helper = {
    read: (acc?: string, asg?: string) => (acc && asg ? (rows.get(key(acc, asg)) ?? null) : ([...rows.values()][0] ?? null)),
    begin: vi.fn((acc: string, asg: string, text: string) => {
      const existing = rows.get(key(acc, asg));
      if (existing && existing.essayText.trim() === text.trim()) return existing;
      const next = {
        account: acc,
        assignmentId: asg,
        essayText: essayText !== undefined ? essayText : text,
        requestId: '11111111-1111-4111-8111-111111111111',
      };
      rows.set(key(acc, asg), next);
      return next;
    }),
    normalizeAck: (raw: any, assignmentId: string) => {
      if (!raw || typeof raw !== 'object') return null;
      if (typeof raw.essay_id !== 'string' || !raw.essay_id) return null;
      if (raw.assignment_id !== assignmentId || !TERMINAL_RECEIPT_STATUS.has(raw.status)) return null;
      return { isFlagged: raw.is_flagged === true, message: typeof raw.message === 'string' ? raw.message : '' };
    },
    remove: vi.fn((acc?: string, asg?: string) => {
      if (acc && asg) rows.delete(key(acc, asg));
      else rows.clear();
    }),
    list: vi.fn(() => [...rows.values()]),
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

it('P1: submitting again after an unanswered submission sends the text in the editor and keeps no copy of it (D-902)', async () => {
  const { ms, api } = setup();
  open(ms, 'Old.');
  receiptHelper().begin(ACCOUNT, ASSIGNMENT, 'Old.');
  (document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value = 'Old. And more typed after the ambiguous submit.';
  keepModalLocalDraft(ms);

  await submitFromModal(ms, true);

  expect(api.postWith.mock.calls[0][1].essay_text).toBe('Old. And more typed after the ambiguous submit.');
  expect(stored()).toBeNull();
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
  (api as any).get.mockResolvedValue(ackBody());
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Old. Newer.', base: BASE });
  const receipt = { account: ACCOUNT, assignmentId: ASSIGNMENT, essayText: 'Old.', requestId: '11111111-1111-4111-8111-111111111111' };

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
  api.get.mockResolvedValue(ackBody());

  await submitFromModal(ms, true);

  expect(stored()?.text).toBe('Old. Typed while the reply was lost.');
});

it('autosave ack while a pending submit receipt holds older text keeps the newer text for retained drafts', async () => {
  const { ms, api } = setup();
  open(ms, 'Old.');
  receiptHelper('Old.');
  let rejectPost: (err: Error) => void = () => {};
  api.postWith.mockImplementationOnce(() => new Promise((_res, rej) => { rejectPost = rej; }));
  api.patchWith.mockResolvedValue({ assignment_id: ASSIGNMENT, updated_at: '2026-11-23T10:05:00+00:00' });
  api.get.mockImplementation(async (path: string) => (path.includes('/submission?') ? ackBody() : { assignments: SUBMITTED, essays: [] }));

  const area = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
  area.value = 'Old.';
  const submitDone = submitFromModal(ms, true);

  area.value = 'Old. Typed while submit POST is in flight.';
  keepModalLocalDraft(ms);
  await saveDraft(ms);
  expect(stored()?.text).toBe('Old. Typed while submit POST is in flight.');

  rejectPost(new Error('lost reply'));
  await submitDone;

  expect(ms.assignmentId).toBeNull();
  expect(stored()?.text).toBe('Old. Typed while submit POST is in flight.');
  expect((screen.getByLabelText('Task 2 practice') as HTMLTextAreaElement).value).toBe('Old. Typed while submit POST is in flight.');
});

it('account switch and sign-out remove the retained-drafts panel synchronously before paint', async () => {
  const originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, search: '', replace: vi.fn() },
  });
  try {
    keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Account one unsent.', base: BASE });
    receiptHelper('x');
    (window as any).WritingSubmitReceipt.remove();
    const pendingRead = new Promise(() => {});
    (window as any).api = {
      get: vi.fn((path: string) => {
        if (authState.user?.id === 'u-2') return pendingRead;
        if (path.includes('/assignments')) return Promise.resolve({ assignments: SUBMITTED });
        if (path.includes('/essays')) return Promise.resolve({ essays: [] });
        if (path.includes('/permissions')) return Promise.resolve({ has_permission: true });
        return Promise.resolve({ prompts: [] });
      }),
    };

    const view = render(<div>
      <div id="content" />
      <section><div id="assignments-list" /></section>
      <div id="essays-list" />
      <div id="tip-modal" className="hidden"><h2 id="tip-modal-title" /><div id="tip-modal-meta" /><div id="tip-modal-body" /></div>
      <WritingBehavior />
    </div>);
    await vi.waitFor(() => expect(panel()).not.toBeNull());

    authState.user = { id: 'u-2' };
    act(() => { view.rerender(<div><div id="content" /><section><div id="assignments-list" /></section><div id="essays-list" /><div id="tip-modal" className="hidden"><h2 id="tip-modal-title" /><div id="tip-modal-meta" /><div id="tip-modal-body" /></div><WritingBehavior /></div>); });
    expect(panel()).toBeNull();

    // Re-attach panel for signed-out transition check.
    const list = document.getElementById('assignments-list')!;
    const p = document.createElement('div');
    p.id = 'retained-drafts';
    list.parentElement!.insertBefore(p, list);
    expect(panel()).not.toBeNull();

    authState.status = 'signed-out';
    authState.user = null;
    act(() => { view.rerender(<div><div id="content" /><section><div id="assignments-list" /></section><div id="essays-list" /><div id="tip-modal" className="hidden"><h2 id="tip-modal-title" /><div id="tip-modal-meta" /><div id="tip-modal-body" /></div><WritingBehavior /></div>); });
    expect(panel()).toBeNull();
  } finally {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  }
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

it('edits and autosave ack during pending spellcheck are never dropped before helper.begin', async () => {
  const { ms, api } = setup();
  open(ms, 'Initial.');
  ms.allowSoftCheck = true;
  receiptHelper();
  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
  api.patchWith.mockResolvedValue({ assignment_id: ASSIGNMENT, updated_at: '2026-11-23T10:05:00+00:00' });

  let resolveSpell: (issues: any[]) => void = () => {};
  let spellCalls = 0;
  const softCheck = vi.fn(() => {
    spellCalls += 1;
    if (spellCalls === 1) return new Promise<any[]>((res) => { resolveSpell = res; });
    return Promise.resolve([]);
  });

  try {
    const area = document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
    area.value = 'Initial.';
    const submitDone = submitFromModal(ms, false, softCheck);
    expect(softCheck).toHaveBeenCalledWith('Initial.');

    area.value = 'Initial. Edited during spellcheck.';
    keepModalLocalDraft(ms);
    await saveDraft(ms);
    expect(stored()).toBeNull();

    resolveSpell([]);
    await submitDone;

    expect(softCheck).toHaveBeenCalledWith('Initial. Edited during spellcheck.');
    expect(api.postWith).toHaveBeenCalledWith(
      '/api/writing/my-assignments/' + ASSIGNMENT + '/submit',
      expect.objectContaining({ essay_text: 'Initial. Edited during spellcheck.' }),
      expect.anything(),
    );
  } finally {
    confirmSpy.mockRestore();
  }
});

it('in-flight loadAssignments resolving after useLayoutEffect cleanup does not re-insert retained-drafts', async () => {
  const originalLocation = window.location;
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...originalLocation, search: '', replace: vi.fn() },
  });
  try {
    keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: ASSIGNMENT, text: 'Account one unsent.', base: BASE });
    receiptHelper('x');
    (window as any).WritingSubmitReceipt.remove();

    const makeDeferred = () => {
      let resolve: (val: any) => void = () => {};
      const promise = new Promise((res) => { resolve = res; });
      return { promise, resolve };
    };
    let u1Assignments = makeDeferred();
    const pendingRead = new Promise(() => {});
    (window as any).api = {
      get: vi.fn((path: string) => {
        if (authState.user?.id === 'u-2') return pendingRead;
        if (path.includes('/assignments')) return u1Assignments.promise;
        if (path.includes('/essays')) return Promise.resolve({ essays: [] });
        if (path.includes('/permissions')) return Promise.resolve({ has_permission: true });
        return Promise.resolve({ prompts: [] });
      }),
    };

    const view = render(<div>
      <div id="content" />
      <section><div id="assignments-list" /></section>
      <div id="essays-list" />
      <div id="tip-modal" className="hidden"><h2 id="tip-modal-title" /><div id="tip-modal-meta" /><div id="tip-modal-body" /></div>
      <WritingBehavior />
    </div>);

    const list = document.getElementById('assignments-list')!;
    const placeholder = document.createElement('div');
    placeholder.id = 'retained-drafts';
    const origRemove = placeholder.remove.bind(placeholder);
    let removed1 = 0;
    placeholder.remove = () => {
      removed1 += 1;
      origRemove();
      // Simulate u-1's assignments GET resolving in the window between useLayoutEffect cleanup and passive useEffect.
      u1Assignments.resolve({ assignments: SUBMITTED });
    };
    list.parentElement!.insertBefore(placeholder, list);

    authState.user = { id: 'u-2' };
    await act(async () => {
      view.rerender(<div><div id="content" /><section><div id="assignments-list" /></section><div id="essays-list" /><div id="tip-modal" className="hidden"><h2 id="tip-modal-title" /><div id="tip-modal-meta" /><div id="tip-modal-body" /></div><WritingBehavior /></div>);
      await Promise.resolve();
    });
    expect(removed1).toBe(1);
    expect(panel()).toBeNull();

    // Verify the same guard for signed-out transition (fresh mount so u-1 has an active in-flight GET).
    cleanup();
    u1Assignments = makeDeferred();
    authState.status = 'signed-in';
    authState.user = { id: ACCOUNT };
    const view2 = render(<div>
      <div id="content" />
      <section><div id="assignments-list" /></section>
      <div id="essays-list" />
      <div id="tip-modal" className="hidden"><h2 id="tip-modal-title" /><div id="tip-modal-meta" /><div id="tip-modal-body" /></div>
      <WritingBehavior />
    </div>);
    const list2 = document.getElementById('assignments-list')!;
    const placeholder2 = document.createElement('div');
    placeholder2.id = 'retained-drafts';
    const origRemove2 = placeholder2.remove.bind(placeholder2);
    let removed2 = 0;
    placeholder2.remove = () => {
      removed2 += 1;
      origRemove2();
      u1Assignments.resolve({ assignments: SUBMITTED });
    };
    list2.parentElement!.insertBefore(placeholder2, list2);

    authState.status = 'signed-out';
    authState.user = null;
    await act(async () => {
      view2.rerender(<div><div id="content" /><section><div id="assignments-list" /></section><div id="essays-list" /><div id="tip-modal" className="hidden"><h2 id="tip-modal-title" /><div id="tip-modal-meta" /><div id="tip-modal-body" /></div><WritingBehavior /></div>);
      await Promise.resolve();
    });
    expect(removed2).toBe(1);
    expect(panel()).toBeNull();
  } finally {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  }
});
