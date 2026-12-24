// CREDITS-EMPTY-WIRE-ONLINE-1 (D-324, backlog 295): a Writing submit refused for
// credits or entitlement says which case it is and where to go next. Both
// submit paths run for real here (exam-room controller + room view, and the
// self-practice modal of the dashboard) against a fake API.
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = { status: 'signed-in', user: { id: 'u-credit-1' } };
const searchState = vi.hoisted(() => new URLSearchParams('tab=prompt-bank'));
const hiddenRoutes = vi.hoisted(() => new Set<string>());

vi.mock('next/navigation', () => ({ useSearchParams: () => searchState, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'on', accountId: 'u-credit-1' }),
}));
// The route registry decides which links exist; a test can take one route away.
vi.mock('@/components/ui/shell/learner-sections', async (original) => {
  const actual = await original<typeof import('@/components/ui/shell/learner-sections')>();
  return {
    ...actual,
    liveHref: (link: { href: string; today: string | null }) => (hiddenRoutes.has(link.href) ? null : actual.liveHref(link)),
  };
});

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { WritingExamRoom } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room';
import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';
import { resetDraftSavers } from '@/lib/auth/draft-savers.mjs';

const CLASS_TEXT = 'Bạn đã hết lượt chấm AI. Liên hệ giáo viên để được cấp thêm. Bài và bản nháp của bạn vẫn được giữ.';
const ONLINE_TEXT = 'Bạn đã hết lượt chấm AI. Bài và bản nháp của bạn vẫn được giữ.';
const NO_ENTITLEMENT_TEXT = 'Khoá của bạn chưa gồm chấm Writing.';
const ONLINE_LINKS = [['Xem khoá học và lượt AI', '/account'], ['Liên hệ Aver', '/contact']];

function apiError(status: number, detail?: Record<string, unknown>, message = 'Backend message') {
  const err: any = new Error(message);
  err.status = status;
  if (detail) err.detail = detail;
  return err;
}
const linksIn = (root: Element) => Array.from(root.querySelectorAll('a')).map((a) => [a.textContent, a.getAttribute('href')]);

beforeEach(() => {
  hiddenRoutes.clear();
  vi.stubEnv('AVER_PUBLIC_COMMERCE', '1');
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe('exam room submit', () => {
  const A = 'asg-credit';
  const ACCOUNT = 'u-credit-1';
  const rooms: Array<{ dispose: () => void }> = [];
  let pageNotices: string[];
  let reconcile: ReturnType<typeof vi.fn>;
  let refreshLists: ReturnType<typeof vi.fn>;
  let postWith: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetDraftSavers();
    pageNotices = [];
    reconcile = vi.fn(async () => null);
    refreshLists = vi.fn(async () => {});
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
    rooms.splice(0).forEach((room) => room.dispose());
    resetDraftSavers();
    delete (window as any).WritingSubmitReceipt;
  });

  /** Opens the room, writes a long essay and submits it; the POST fails with `err`. */
  async function submitFailingWith(err: unknown) {
    postWith = vi.fn(async () => { throw err; });
    const host: RoomHost = {
      api: { patchWith: vi.fn(async () => ({ assignment_id: A })), postWith, getWith: vi.fn(async () => ({})) },
      accountId: ACCOUNT, isDead: () => false,
      preflight: async () => ({
        kind: 'ready',
        data: {
          assignment: { id: A, name: 'Bài thử', writing_prompts: { task_type: 'task2', title: 'Đề', prompt_text: 'Viết.' } },
          draft: { draft_text: '', updated_at: '2026-11-30T08:00:00Z' },
          timer: { is_timed: false },
        },
        timer: null,
      }),
      reconcile,
      refreshLists,
      pageNotice: (_k, m) => { pageNotices.push(m); },
      runSpellCheck: async () => [],
      storage: () => window.localStorage,
      tabStorage: () => window.sessionStorage,
    };
    const controller = createWritingRoomController(host, A, () => {});
    render(<WritingExamRoom controller={controller} />);
    controller.start();
    rooms.push(controller);
    const area = () => screen.getByRole('textbox') as HTMLTextAreaElement;
    await screen.findByRole('textbox');
    await waitFor(() => expect(area().readOnly).toBe(false));
    fireEvent.change(area(), { target: { value: Array.from({ length: 250 }, (_, i) => `w${i}`).join(' ') } });
    fireEvent.click(document.getElementById('modal-btn-submit')!);
    await screen.findByText('Sau khi nộp bạn không sửa được bài.');
    fireEvent.click(document.querySelector('[data-exam-room-submit-confirm]')!);
    await waitFor(() => expect(postWith).toHaveBeenCalledTimes(1));
    return controller;
  }
  /** The room notice once it shows `text`. */
  async function noticeWith(text: string) {
    const node = await screen.findByText(text, { exact: false });
    return node.closest('[role="alert"]') as HTMLElement;
  }

  it('insufficient_credits from a class: tells the learner to ask the teacher, no links', async () => {
    const controller = await submitFailingWith(apiError(402, { error_code: 'insufficient_credits', credit_source: 'class' }));
    const notice = await noticeWith(CLASS_TEXT);
    expect(linksIn(notice)).toEqual([]);
    expect(controller.getSnapshot().notice).toEqual({ kind: 'error', text: CLASS_TEXT });
    expect(controller.getSnapshot().locked).toBe(false);
  });

  it.each([
    ['online', { error_code: 'insufficient_credits', credit_source: 'online' }],
    ['no credit_source', { error_code: 'insufficient_credits' }],
  ])('insufficient_credits, %s: keep-draft sentence plus /account and /contact links', async (_name, detail) => {
    const controller = await submitFailingWith(apiError(402, detail));
    const notice = await noticeWith(ONLINE_TEXT);
    expect(notice.textContent).not.toContain('Liên hệ giáo viên');
    expect(linksIn(notice)).toEqual(ONLINE_LINKS);
    expect(controller.getSnapshot().notice?.text).toBe(ONLINE_TEXT);
  });

  it('insufficient_credits is recognised by error_code even when the status is not 402', async () => {
    await submitFailingWith(apiError(403, { error_code: 'insufficient_credits', credit_source: 'online' }));
    expect(linksIn(await noticeWith(ONLINE_TEXT))).toEqual(ONLINE_LINKS);
  });

  it('no /contact route: only the /account link is offered', async () => {
    hiddenRoutes.add('/contact');
    await submitFailingWith(apiError(402, { error_code: 'insufficient_credits', credit_source: 'online' }));
    expect(linksIn(await noticeWith(ONLINE_TEXT))).toEqual([ONLINE_LINKS[0]]);
  });

  it('403 no_entitlement: says the course has no Writing grading and links to /courses', async () => {
    await submitFailingWith(apiError(403, { error_code: 'no_entitlement' }));
    expect(linksIn(await noticeWith(NO_ENTITLEMENT_TEXT))).toEqual([['Xem các khoá', '/courses']]);
  });

  it('402 with another error_code keeps the old copy and has no links', async () => {
    const controller = await submitFailingWith(apiError(402, { error_code: 'payment_required' }));
    const notice = await noticeWith('Bạn đã hết lượt chấm. Bài và bản nháp của bạn vẫn được giữ.');
    expect(linksIn(notice)).toEqual([]);
    expect(controller.getSnapshot().notice).toEqual({ kind: 'error', text: 'Bạn đã hết lượt chấm. Bài và bản nháp của bạn vẫn được giữ.' });
  });

  it('403 with another error_code keeps the old generic copy and has no links', async () => {
    await submitFailingWith(apiError(403, { error_code: 'forbidden' }));
    const notice = await noticeWith('Chưa nộp được bài. Bài và bản nháp của bạn vẫn được giữ; hãy thử lại sau ít phút.');
    expect(linksIn(notice)).toEqual([]);
  });

  it('409 still reconciles, closes the room and refreshes the lists', async () => {
    const controller = await submitFailingWith(apiError(409, { error_code: 'insufficient_credits', credit_source: 'online' }));
    await waitFor(() => expect(controller.getSnapshot().phase).toBe('closed'));
    expect(reconcile).toHaveBeenCalledTimes(1);
    expect(pageNotices).toEqual(['Bài đã đổi trạng thái hoặc được nộp ở tab khác. Danh sách đã được đồng bộ lại. '
      + 'Bản bạn vừa viết chưa được nộp; bạn có thể sao chép lại ở mục Bản viết dở chưa được nộp.']);
    await waitFor(() => expect(refreshLists).toHaveBeenCalledTimes(1));
  });
});

describe('self-practice submit (dashboard modal)', () => {
  const SESSION = 'sp-credit';
  let reconcileCalls: number;
  let draftSaves: string[];

  beforeEach(() => {
    reconcileCalls = 0;
    draftSaves = [];
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    Object.defineProperty(window, 'confirm', { configurable: true, value: () => true });
    Object.defineProperty(window, 'WritingSubmitReceipt', {
      configurable: true,
      value: { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() },
    });
    Object.defineProperty(window, 'WC', {
      configurable: true,
      value: { escapeHtml: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') },
    });
  });
  afterEach(() => {
    delete (window as any).api;
    delete (window as any).WritingSubmitReceipt;
    delete (window as any).WC;
  });

  /** Opens a self-practice prompt, types an essay and submits; the POST fails with `err`. */
  async function submitFailingWith(err: unknown, opts: { committedOnReconcile?: boolean; flagged?: string } = {}) {
    const api = {
      get: vi.fn(async (path: string) => {
        if (path.includes('/submission?request_id=')) {
          reconcileCalls += 1;
          if (opts.committedOnReconcile) {
            return { session_id: SESSION, essay_id: 'e-1', status: opts.flagged ? 'delivered' : 'submitted', is_flagged: Boolean(opts.flagged), flag_reasons: [], message: opts.flagged ?? 'OK', replayed: true };
          }
          throw apiError(404);
        }
        return {};
      }),
      getWith: vi.fn(async (path: string) => {
        if (path === '/api/student/permissions') return { writing: true };
        if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
        if (path === '/api/writing/my-essays') return { essays: [] };
        if (path === '/api/writing/prompt-bank') {
          return { enabled: true, prompts: [{ id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' }] };
        }
        if (path === '/api/writing/self-practice/eligibility') {
          return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
        }
        return {};
      }),
      post: vi.fn(async (path: string) => {
        if (path === '/api/writing/self-practice/sessions') {
          return {
            session_id: SESSION, prompt_id: 'p-1', status: 'in_progress', draft_text: '', word_count: 0,
            elapsed_seconds: 5, paste_events: [],
            prompt: { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Prompt body' },
          };
        }
        if (path === `/api/writing/self-practice/sessions/${SESSION}/submit`) throw err;
        return {};
      }),
      patch: vi.fn(async (_path: string, body: any) => {
        draftSaves.push(body?.draft_text);
        return { session_id: SESSION, word_count: 4, elapsed_seconds: 6 };
      }),
    };
    Object.defineProperty(window, 'api', { configurable: true, value: api });

    render(<><WritingShell /><WritingBehavior /></>);
    await waitFor(() => expect(document.querySelector('[data-pb-write-id="p-1"]')).toBeTruthy());
    fireEvent.click(document.querySelector('[data-pb-write-id="p-1"]')!);
    await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
    (document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value = 'My self practice essay';
    fireEvent.click(document.getElementById('modal-btn-submit')!);
    const submitPath = `/api/writing/self-practice/sessions/${SESSION}/submit`;
    await waitFor(() => expect(api.post.mock.calls.some(([path]) => path === submitPath)).toBe(true));
    return api;
  }
  const modalNotice = () => document.getElementById('modal-notice')!;
  /** The modal notice once visible; `text` is its message without the link labels. */
  async function shownNotice() {
    await waitFor(() => expect(modalNotice().classList.contains('hidden')).toBe(false));
    await waitFor(() => expect(modalNotice().classList.contains('is-error')).toBe(true));
    const notice = modalNotice();
    return { notice, text: notice.firstChild?.textContent, links: linksIn(notice) };
  }

  it('insufficient_credits from a class: tells the learner to ask the teacher, no links, draft saved', async () => {
    await submitFailingWith(apiError(402, { error_code: 'insufficient_credits', credit_source: 'class', message: 'Hết lượt' }));
    const shown = await shownNotice();
    expect(shown.notice.textContent).toBe(CLASS_TEXT);
    expect(shown.links).toEqual([]);
    expect(shown.notice.children.length).toBe(0);
    expect(draftSaves.filter((text) => text === 'My self practice essay').length).toBeGreaterThanOrEqual(2);
    expect(reconcileCalls).toBe(0);
  });

  it.each([
    ['online', { error_code: 'insufficient_credits', credit_source: 'online', message: 'Hết lượt' }],
    ['no credit_source', { error_code: 'insufficient_credits', message: 'Hết lượt' }],
  ])('insufficient_credits, %s: keep-draft sentence plus /account and /contact links', async (_name, detail) => {
    await submitFailingWith(apiError(402, detail));
    const shown = await shownNotice();
    expect(shown.text).toBe(ONLINE_TEXT);
    expect(shown.links).toEqual(ONLINE_LINKS);
    expect(modalNotice().getAttribute('role')).toBe('alert');
    await waitFor(() => expect((document.getElementById('modal-btn-submit') as HTMLButtonElement).disabled).toBe(false));
  });

  it('no /contact route: only the /account link is offered', async () => {
    hiddenRoutes.add('/contact');
    await submitFailingWith(apiError(402, { error_code: 'insufficient_credits', credit_source: 'online' }));
    expect((await shownNotice()).links).toEqual([ONLINE_LINKS[0]]);
  });

  it('403 no_entitlement: says the course has no Writing grading and links to /courses', async () => {
    await submitFailingWith(apiError(403, { error_code: 'no_entitlement', message: 'Không có quyền' }));
    const shown = await shownNotice();
    expect(shown.text).toBe(NO_ENTITLEMENT_TEXT);
    expect(shown.links).toEqual([['Xem các khoá', '/courses']]);
  });

  it('403 no_entitlement while /courses is closed: the sentence alone, no dead link', async () => {
    vi.stubEnv('AVER_PUBLIC_COMMERCE', '0');
    await submitFailingWith(apiError(403, { error_code: 'no_entitlement' }));
    const shown = await shownNotice();
    expect(shown.notice.textContent).toBe(NO_ENTITLEMENT_TEXT);
    expect(shown.links).toEqual([]);
  });

  it.each([402, 403])('%i with another error_code keeps the backend message and has no links', async (status) => {
    await submitFailingWith(apiError(status, { error_code: 'something_else', message: 'Thông điệp cũ từ máy chủ.' }));
    const shown = await shownNotice();
    expect(shown.notice.textContent).toBe('Thông điệp cũ từ máy chủ.');
    expect(shown.notice.children.length).toBe(0);
    expect(reconcileCalls).toBe(0);
  });

  it('409 still reconciles: a committed receipt closes the modal as submitted', async () => {
    await submitFailingWith(
      apiError(409, { error_code: 'insufficient_credits', credit_source: 'online', message: 'Conflict' }),
      { committedOnReconcile: true },
    );
    await waitFor(() => expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true));
    expect(reconcileCalls).toBe(1);
    expect(document.getElementById('writing-submit-notice')!.textContent).toContain('đã được nộp thành công');
  });

  it('answer lost, the server has the essay but will not grade it: no plain success', async () => {
    const message = 'Bài đã nộp nhưng không được chấm do vi phạm kiểm tra nội dung.';
    await submitFailingWith(new TypeError('Failed to fetch'), { committedOnReconcile: true, flagged: message });
    await waitFor(() => expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true));
    const notice = document.getElementById('writing-submit-notice')!;
    expect(notice.textContent).toBe(message);
    expect(notice.className).toContain('is-warning');
  });

  it('409 that does not reconcile keeps the backend message, without credit links', async () => {
    await submitFailingWith(apiError(409, { error_code: 'session_not_editable', message: 'Bài viết đã nộp hoặc đang được gửi.' }));
    const shown = await shownNotice();
    expect(shown.notice.textContent).toBe('Bài viết đã nộp hoặc đang được gửi.');
    expect(shown.links).toEqual([]);
    expect(reconcileCalls).toBe(1);
  });
});
