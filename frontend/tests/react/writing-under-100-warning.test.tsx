// WRITING-UNDER-100-WARNING-1 (D-694): what the two old submit flows ask before an
// essay the server will not grade, and what a timed submit says afterwards.
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = { status: 'signed-in', user: { id: 'u-1' } };
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import {
  WritingBehavior, createModalState, createPageState, submitFromModal,
} from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
const DASHES_GRADED = `${words(98)} - -`;
const GLUED_UNGRADED = `${words(97)} city\u2014life work\u2014play`;

const SHORT_99 = 'Bài mới có 99 từ. Bài dưới 100 từ sẽ không được chấm, và nộp rồi thì không sửa được.\nBạn vẫn muốn nộp?';
const SHORT_NO_NUMBER = 'Bài này dưới 100 từ theo cách đếm của máy chủ. Bài sẽ không được chấm, và nộp rồi thì không sửa được.\nBạn vẫn muốn nộp?';
const FINAL_ASSIGNMENT = 'Sau khi nộp bạn không thể chỉnh sửa. Bạn chắc muốn nộp bài?';
const FINAL_SELF = 'Sau khi nộp bạn không thể chỉnh sửa và bài sẽ dùng 1 lượt tự luyện hôm nay. Tiếp tục?';
const TIME_UP = 'Hết giờ. Bài của bạn đã được nộp.';

const ACK = { essay_id: 'e-1', assignment_id: 'a-1', status: 'submitted' };
let confirmMock: ReturnType<typeof vi.fn>;
const el = (id: string) => document.getElementById(id)!;
const hidden = (id: string) => el(id).classList.contains('hidden');
const area = () => el('modal-essay-textarea') as HTMLTextAreaElement;
const deferred = <T,>() => {
  let resolve!: (value: T) => void; let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

beforeEach(() => {
  window.history.replaceState(null, '', '/writing');
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  confirmMock = vi.fn(() => true);
  Object.defineProperty(window, 'confirm', { configurable: true, value: confirmMock });
  Object.defineProperty(window, 'WC', {
    configurable: true,
    value: { escapeHtml: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;') },
  });
  Object.defineProperty(window, 'WritingSubmitReceipt', {
    configurable: true,
    value: {
      begin: vi.fn((account: string, assignmentId: string, essayText: string) => ({
        account, assignmentId, essayText, requestId: '11111111-1111-4111-8111-111111111111',
      })),
      normalizeAck: (raw: any) => (raw?.essay_id ? { isFlagged: raw.is_flagged === true, message: raw.message ?? '' } : null),
      read: () => null, list: () => [], remove: vi.fn(),
    },
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
  delete (window as any).WC;
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

/** The editor on its own: the module function with a workspace that is already open. */
function openEditor(postWith: (...args: any[]) => Promise<any> = async () => ACK) {
  render(<><WritingShell /><div id="submission-notice" className="hidden" /></>);
  const ms = createModalState(createPageState());
  ms.accountId = 'u-1';
  ms.assignmentId = 'a-1';
  ms.workspaceReady = true;
  const api = {
    postWith: vi.fn(postWith),
    post: vi.fn(async () => ({ essay_id: 'e-1', status: 'submitted' })),
    patch: vi.fn(async () => ({ session_id: 's-1' })),
    get: vi.fn(async () => ({ assignments: [], essays: [] })),
    getWith: vi.fn(async () => ({ assignments: [], essays: [] })),
  };
  (window as any).api = api;
  return { ms, api };
}
const asked = () => confirmMock.mock.calls.map(([text]) => text);

describe('class assignment', () => {
  it.each([
    ['99 words', words(99), SHORT_99],
    ['100 words', words(100), FINAL_ASSIGNMENT],
    ['98 words and two lone dashes', DASHES_GRADED, FINAL_ASSIGNMENT],
    ['words glued by em dashes', GLUED_UNGRADED, SHORT_NO_NUMBER],
  ])('%s: one question, then one submit', async (_name, text, question) => {
    const { ms, api } = openEditor();
    area().value = text;
    await submitFromModal(ms, false);
    expect(asked()).toEqual([question]);
    expect(asked().join()).not.toContain('Task 2');
    expect(api.postWith).toHaveBeenCalledTimes(1);
  });

  it('declining the question sends nothing and keeps the text', async () => {
    const { ms, api } = openEditor();
    confirmMock.mockReturnValue(false);
    area().value = words(99);
    await submitFromModal(ms, false);
    expect(api.postWith).not.toHaveBeenCalled();
    expect(area().value).toBe(words(99));
  });
});

describe('time is up', () => {
  it('asks nothing, hides an open spelling panel, submits once and confirms only after the server does', async () => {
    const reply = deferred<any>();
    const { ms, api } = openEditor(() => reply.promise);
    area().value = words(180);
    el('spell-panel').classList.remove('hidden');
    const done = submitFromModal(ms, true);
    expect(hidden('spell-panel')).toBe(true);
    expect(document.body.textContent).not.toContain(TIME_UP);
    reply.resolve(ACK);
    await done;
    expect(confirmMock).not.toHaveBeenCalled();
    expect(api.postWith).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain(TIME_UP);
  });

  it('an ungraded essay keeps the server message instead', async () => {
    const { ms } = openEditor(async () => ({ ...ACK, is_flagged: true, message: 'Bài đã nộp nhưng không được chấm.' }));
    area().value = words(20);
    await submitFromModal(ms, true);
    expect(document.body.textContent).toContain('Bài đã nộp nhưng không được chấm.');
    expect(document.body.textContent).not.toContain(TIME_UP);
  });

  it('a submit nobody confirmed never says the essay was submitted', async () => {
    const { ms, api } = openEditor(async () => { throw new Error('offline'); });
    api.get.mockRejectedValue(new Error('offline'));
    api.getWith.mockRejectedValue(new Error('offline'));
    area().value = words(180);
    await submitFromModal(ms, true);
    expect(document.body.textContent).not.toContain(TIME_UP);
    expect(document.body.textContent).toContain('Chưa nhận được xác nhận nộp bài');
  });

  it('a spelling check still running when time runs out neither asks nor submits again', async () => {
    const reply = deferred<any>(); const spelling = deferred<any[]>();
    const { ms, api } = openEditor(() => reply.promise);
    ms.allowSoftCheck = true;
    area().value = words(99);
    const pressed = submitFromModal(ms, false, () => spelling.promise);
    const timed = submitFromModal(ms, true);
    spelling.resolve([{ word: 'word1', suggestions: [] }]);
    await pressed;
    expect(hidden('spell-panel')).toBe(true);
    reply.resolve(ACK);
    await timed;
    expect(confirmMock).not.toHaveBeenCalled();
    expect(api.postWith).toHaveBeenCalledTimes(1);
  });
});

describe('spelling panel', () => {
  async function openPageWithPanel(text: string) {
    const postWith = vi.fn(async (path: string) => (path.endsWith('/submit')
      ? ACK
      : { started: true, assignment_id: 'a-1', timer: { is_timed: false } }));
    (window as any).api = {
      post: vi.fn(async () => ({ renderer_affinity: 'next' })),
      postWith,
      patchWith: vi.fn(async () => ({ assignment_id: 'a-1' })),
      get: vi.fn(async (path: string) => (path === '/api/writing/my-assignments/a-1'
        ? { assignment: { id: 'a-1', allow_soft_check: true, writing_prompts: { task_type: 'task1_academic' } }, draft: { draft_text: text } }
        : { assignments: [], essays: [] })),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') {
          return { student: { full_name: 'Minh Thư' }, assignments: [{ id: 'a-1', status: 'pending', writing_prompts: { title: 'Chart', task_type: 'task1_academic' } }] };
        }
        return { essays: [], assignments: [] };
      }),
    };
    window.history.replaceState(null, '', '/writing?assignment_id=a-1');
    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(area().value).toBe(text));
    // The dictionary itself is a browser asset; the panel is put on screen as it leaves it.
    el('spell-panel').classList.remove('hidden');
    return () => postWith.mock.calls.filter(([path]) => String(path).endsWith('/submit'));
  }

  it('"Vẫn nộp" on 99 words still asks, and declining sends nothing', async () => {
    const submits = await openPageWithPanel(words(99));
    confirmMock.mockReturnValue(false);
    expect(el('spell-btn-submit').textContent).toBe('Vẫn nộp');
    await act(async () => { fireEvent.click(el('spell-btn-submit')); });
    await waitFor(() => expect(asked()).toEqual([SHORT_99]));
    expect(hidden('spell-panel')).toBe(true);
    expect(submits()).toHaveLength(0);
  });

  it('"Vẫn nộp" on 180 words asks the usual question, submits once and says so', async () => {
    const submits = await openPageWithPanel(words(180));
    await act(async () => { fireEvent.click(el('spell-btn-submit')); });
    await waitFor(() => expect(submits()).toHaveLength(1));
    expect(asked()).toEqual([FINAL_ASSIGNMENT]);
    await waitFor(() => expect(document.body.textContent).toContain('Đã gửi bài thành công!'));
    expect(document.body.textContent).not.toContain(TIME_UP);
  });
});

describe('self practice', () => {
  it.each([
    ['99 words', words(99), SHORT_99],
    ['100 words', words(100), FINAL_SELF],
    ['98 words and two lone dashes', DASHES_GRADED, FINAL_SELF],
    ['words glued by em dashes', GLUED_UNGRADED, SHORT_NO_NUMBER],
  ])('%s: one question; declining sends nothing', async (_name, text, question) => {
    const { ms, api } = openEditor();
    ms.selfPractice = { sessionId: 's-1', promptId: 'p-1', pendingRequestId: null, pendingText: null } as any;
    confirmMock.mockReturnValue(false);
    area().value = text;
    await submitFromModal(ms, false);
    expect(asked()).toEqual([question]);
    expect(api.post).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
  });
});
