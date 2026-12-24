// ACCOUNT-SECTION-RETRY-1 (item 694, D-816): each block of /account that failed
// to load has its own "Thử lại" and only that block is read again.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => state.auth }));
vi.mock('@/components/learner/learner-frame', () => ({ useLearnerMe: () => ({ status: 'ready', me: { role: 'user' } }) }));

type Reply = unknown | (() => unknown);
const DELETION = '/api/account/deletion-request';
const COURSES = '/api/me/courses';
const CLASSES = '/api/class/me?summary=true';
const CREDITS = '/api/me/credits?limit=20';

const state = vi.hoisted(() => ({
  auth: { status: 'signed-in', user: { id: 'A', email: 'a@x.test' } } as { status: string; user: { id: string; email: string } | null },
}));
let replies: Record<string, Reply>;
let calls: Array<{ path: string; signal?: AbortSignal }>;

const httpError = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
const fail = (status: number) => () => { throw httpError(status); };
const paths = () => calls.map((c) => c.path);

/** A reply the test settles by hand. */
function deferred() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((r) => { resolve = r; });
  return { reply: () => promise, resolve };
}

const getWith = vi.fn(async (path: string, _headers?: unknown, options?: { signal?: AbortSignal }) => {
  calls.push({ path, signal: options?.signal });
  if (!(path in replies)) throw new Error(`unexpected ${path}`);
  const reply = replies[path];
  return typeof reply === 'function' ? (reply as () => unknown)() : reply;
});

import { AccountPage } from '@/app/(authed-v2-account)/account/account-page';

const COURSE_LIST = {
  items: [{
    course_code: 'W6', product_slug: 'writing-6', title: 'Writing 6.5', short_title: null, kind: 'online', source: 'enrollment_order',
    state: 'active', starts_at: '2026-11-01T00:00:00Z', expires_at: '2026-12-31T00:00:00Z', days_left: 8, review_mode: null,
    can_renew: false, renew_order_code: null,
    credits: { balance: 11, usable_from: null, usable_until: null, carry_balance: 0, carry_expires_at: null },
  }],
  credits: { total: 11, by_kind: { online: 11, class: 0 } },
  content_visible_until: null,
  content_days_after_expiry: null,
};
const HISTORY = {
  balance: 11,
  items: [{ at: '2026-11-20T03:00:00Z', delta: -1, reason: 'reserve', balance_after: 11, course_code: 'W6', feature: 'writing', label_vi: 'Chấm bài', note: null }],
  next_cursor: null,
};
const CLASS = { has_class: true, classes: [{ id: 'k1', name: 'Lớp tối 2-4-6' }] };
const PENDING = { status: 'pending', requested_at: '2026-12-20T05:00:00Z', erase_after: '2027-01-19T05:00:00Z' };

async function settle() {
  await act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0)); });
}
async function mount() {
  const view = render(<AccountPage />);
  await settle();
  calls = [];
  return view;
}
const noticeOf = (text: string) => screen.getByText(text).closest('[role="alert"]') as HTMLElement;
const retryIn = (text: string) => within(noticeOf(text)).getByRole('button');
async function press(button: HTMLElement) {
  button.focus();
  await act(async () => { fireEvent.click(button); });
}

const COURSES_FAILED = 'Chưa tải được thông tin khoá.';
const CLASSES_FAILED = 'Chưa tải đủ thông tin lớp của bạn.';
const HISTORY_FAILED = 'Chưa tải được lịch sử lượt.';
const DATA_FAILED = 'Chưa tải được phần dữ liệu và xoá tài khoản.';

beforeEach(() => {
  state.auth = { status: 'signed-in', user: { id: 'A', email: 'a@x.test' } };
  calls = [];
  replies = {
    [DELETION]: { status: 'none', requested_at: null, erase_after: null },
    '/api/account/data-export': { status: 'none' },
    '/api/enrollment-orders/me?limit=50': { items: [], next_cursor: null },
    [COURSES]: COURSE_LIST,
    [CLASSES]: { has_class: false },
    [CREDITS]: HISTORY,
  };
  (window as any).api = { getWith, get: getWith };
});
afterEach(() => { cleanup(); delete (window as any).api; });

describe('/account: "Thử lại" reads one block again', () => {
  it('no notice tells the learner to reload the page', async () => {
    replies[DELETION] = fail(503);
    replies[COURSES] = fail(503);
    replies[CLASSES] = fail(503);
    await mount();
    for (const text of [COURSES_FAILED, CLASSES_FAILED, DATA_FAILED]) {
      expect(retryIn(text).textContent).toContain('Thử lại');
    }
    expect(document.body.textContent).not.toContain('Tải lại trang');
  });

  it('history: only the credit history is read; the notice and the busy button stay until the reply', async () => {
    replies[CREDITS] = fail(503);
    await mount();
    const wait = deferred();
    replies[CREDITS] = wait.reply;
    const button = retryIn(HISTORY_FAILED);
    await press(button);
    expect(button.isConnected).toBe(true);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(screen.getByText(HISTORY_FAILED)).toBeTruthy();
    fireEvent.click(button);
    wait.resolve(HISTORY);
    await settle();
    expect(paths()).toEqual([CREDITS]);
    expect(screen.queryByText(HISTORY_FAILED)).toBeNull();
    expect(within(screen.getByRole('table')).getByText('Chấm bài')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Lịch sử lượt' }));
  });

  it('two clicks before the page draws again send one request', async () => {
    replies[CREDITS] = fail(503);
    await mount();
    const button = retryIn(HISTORY_FAILED);
    await act(async () => { button.click(); button.click(); });
    await settle();
    expect(paths()).toEqual([CREDITS]);
  });

  it('a retry that fails again keeps the notice, frees the button and leaves the focus on it', async () => {
    replies[CREDITS] = fail(503);
    await mount();
    const button = retryIn(HISTORY_FAILED);
    await press(button);
    await settle();
    expect(button.isConnected).toBe(true);
    expect(button.getAttribute('aria-busy')).toBeNull();
    expect(document.activeElement).toBe(button);
    replies[CREDITS] = HISTORY;
    await press(button);
    await settle();
    expect(screen.getByRole('table')).toBeTruthy();
  });

  it('courses: the course list comes back, then its history; nothing else is read and the class notice goes too', async () => {
    replies[COURSES] = fail(503);
    replies[CLASSES] = fail(503);
    await mount();
    replies[COURSES] = COURSE_LIST;
    await press(retryIn(COURSES_FAILED));
    await settle();
    expect(paths()).toEqual([COURSES, CREDITS]);
    expect(screen.getByText('Writing 6.5')).toBeTruthy();
    expect(screen.getByRole('table')).toBeTruthy();
    expect(screen.queryByText(COURSES_FAILED)).toBeNull();
    expect(screen.queryByText(CLASSES_FAILED)).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Khoá online' }));
  });

  it('classes: courses still fail, so the class list is read again and only that notice goes', async () => {
    replies[COURSES] = fail(503);
    replies[CLASSES] = fail(503);
    await mount();
    replies[CLASSES] = CLASS;
    await press(retryIn(CLASSES_FAILED));
    await settle();
    expect(paths()).toEqual([COURSES, CLASSES]);
    expect(screen.getByText('Lớp tối 2-4-6')).toBeTruthy();
    expect(screen.queryByText(CLASSES_FAILED)).toBeNull();
    expect(screen.getByText(COURSES_FAILED)).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Khoá của lớp' }));
  });

  it('a class list already on screen survives a retry whose class read fails', async () => {
    replies[COURSES] = fail(503);
    replies[CLASSES] = CLASS;
    await mount();
    replies[CLASSES] = fail(503);
    await press(retryIn(COURSES_FAILED));
    await settle();
    expect(paths()).toEqual([COURSES, CLASSES]);
    expect(screen.getByText('Lớp tối 2-4-6')).toBeTruthy();
    expect(screen.queryByText(CLASSES_FAILED)).toBeNull();
    expect(screen.getByText(COURSES_FAILED)).toBeTruthy();
  });

  it('the email half typed in the danger zone and the focus there survive a courses retry', async () => {
    replies[COURSES] = fail(503);
    await mount();
    const wait = deferred();
    replies[COURSES] = wait.reply;
    await press(retryIn(COURSES_FAILED));
    const field = screen.getByLabelText(/Gõ email đăng nhập/) as HTMLInputElement;
    field.focus();
    fireEvent.change(field, { target: { value: 'a@x' } });
    wait.resolve(COURSE_LIST);
    await settle();
    expect(screen.getByText('Writing 6.5')).toBeTruthy();
    expect(field.isConnected).toBe(true);
    expect(field.value).toBe('a@x');
    expect(document.activeElement).toBe(field);
  });

  it('data and deletion: the request state is read again and both blocks appear', async () => {
    replies[DELETION] = fail(503);
    await mount();
    replies[DELETION] = { status: 'none', requested_at: null, erase_after: null };
    await press(retryIn(DATA_FAILED));
    // The focus is moved before the new blocks' own reads come back.
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Dữ liệu của tôi' }));
    await settle();
    expect(paths()[0]).toBe(DELETION);
    expect(paths()).not.toContain(CREDITS);
    expect(paths()).not.toContain(CLASSES);
    expect(screen.queryByText(DATA_FAILED)).toBeNull();
    expect(screen.getByRole('region', { name: 'Yêu cầu xoá tài khoản và dữ liệu' })).toBeTruthy();
    expect(screen.getByText('Writing 6.5')).toBeTruthy();
  });

  it('FR-003: a pending account drops the reads still running, then shows only the pending screen', async () => {
    replies[DELETION] = fail(503);
    replies[COURSES] = fail(503);
    await mount();
    const wait = deferred();
    replies[COURSES] = wait.reply;
    await press(retryIn(COURSES_FAILED));
    const running = calls[0];
    expect(running.path).toBe(COURSES);
    replies[DELETION] = PENDING;
    await press(retryIn(DATA_FAILED));
    await settle();
    expect(running.signal?.aborted).toBe(true);
    expect(screen.getByText('Tài khoản sẽ bị xoá ngày 19/01/2027.')).toBeTruthy();
    wait.resolve(COURSE_LIST);
    await settle();
    expect(paths().filter((p) => !p.startsWith('/api/account/'))).toEqual([COURSES]);
    expect(screen.queryByText('Writing 6.5')).toBeNull();
    expect(screen.getByText('Tài khoản sẽ bị xoá ngày 19/01/2027.')).toBeTruthy();
  });

  it("an account change drops the previous account's late retry", async () => {
    replies[COURSES] = fail(503);
    const view = await mount();
    const wait = deferred();
    replies[COURSES] = wait.reply;
    await press(retryIn(COURSES_FAILED));
    replies[COURSES] = { ...COURSE_LIST, items: [] };
    state.auth = { status: 'signed-in', user: { id: 'B', email: 'b@x.test' } };
    view.rerender(<AccountPage />);
    await settle();
    calls = [];
    wait.resolve(COURSE_LIST);
    await settle();
    expect(calls).toEqual([]);
    expect(screen.queryByText('Writing 6.5')).toBeNull();
    expect(screen.getByText('Bạn đang đăng nhập bằng b@x.test.')).toBeTruthy();
  });

  it('works under Strict Mode, where the first load is aborted and started again', async () => {
    replies[CREDITS] = fail(503);
    render(<StrictMode><AccountPage /></StrictMode>);
    await settle();
    calls = [];
    replies[CREDITS] = HISTORY;
    await press(retryIn(HISTORY_FAILED));
    await settle();
    expect(paths()).toEqual([CREDITS]);
    expect(screen.getByRole('table')).toBeTruthy();
  });
});
