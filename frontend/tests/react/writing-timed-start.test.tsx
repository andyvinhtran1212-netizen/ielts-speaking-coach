// WRITING-TIMED-START-GUARD-1 (D-951, EXAMWRITE-0068 FR-001): POST /start starts a clock that
// never stops, so a timed assignment asks first. The real page behaviour runs against a fake
// API, once for the old editor and once for the exam room: both come after the same question.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const auth = vi.hoisted(() => ({ user: { id: '11111111-1111-4111-8111-111111111111' } }));
const room = vi.hoisted(() => ({ on: false }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: auth.user }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({ useLearnerV2: () => ({ state: 'on', accountId: auth.user.id }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/lib/exam-room/flags.mjs', async (original) => ({ ...(await original<object>()), examRoomEnabled: () => room.on }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const ID = '33333333-3333-4333-8333-333333333333';
const PATH = `/api/writing/my-assignments/${ID}`;
const STARTED = '2026-12-24T01:00:00Z';
type Options = {
  listed?: Record<string, unknown>;
  detail?: Record<string, unknown>;
  timed?: boolean;
  detailError?: Error;
  detailGate?: Promise<unknown>;
  admission?: boolean;
  receipt?: boolean;
  /** Time ran out while the page was closed; the server still holds this draft. */
  expiredDraft?: string;
};

let writes: string[];
let submitted: string[];
let reads: string[];
let readsBeforeStart: string[];

function open(query: string, options: Options = {}) {
  writes = []; submitted = []; reads = []; readsBeforeStart = [];
  const timed = options.timed !== false;
  const row = { id: ID, status: 'pending', is_timed: timed, time_limit_minutes: timed ? 40 : null, started_at: null, writing_prompts: { id: 'p', task_type: 'task2', title: 'City parks', prompt_text: 'Write.' } };
  const full = { ...row, ...options.detail };
  const timer = { is_timed: timed, time_limit_minutes: row.time_limit_minutes, started_at: full.started_at, time_remaining_seconds: full.started_at ? 1800 : null, is_expired: false };
  const over = options.expiredDraft !== undefined;
  if (over) Object.assign(timer, { time_remaining_seconds: 0, is_expired: true });
  const running = over ? timer : { ...timer, started_at: STARTED, time_remaining_seconds: 2400 };
  const get = async (path: string) => {
    reads.push(path);
    if (!starts()) readsBeforeStart.push(path);
    if (path === '/api/student/permissions') return { writing: true };
    if (path === '/api/writing/my-assignments') return { student: { full_name: 'Học viên' }, assignments: [{ ...row, ...options.listed }] };
    if (path === '/api/writing/my-essays') return { essays: [] };
    if (path === PATH) {
      await options.detailGate;
      if (options.detailError) throw options.detailError;
      return { assignment: full, draft: over ? { draft_text: options.expiredDraft, updated_at: STARTED } : null, timer };
    }
    if (path === `${PATH}/entry`) return { assignment_id: ID, started: false, timer: { ...timer, status: 'pending', expires_at: null, auto_submitted: false }, kind: 'eligible' };
    if (path.startsWith(`${PATH}/submission`)) throw Object.assign(new Error('no receipt'), { status: 404 });
    return {};
  };
  const post = async (path: string, body?: any) => {
    writes.push(path);
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/start')) return { started: true, timer: running };
    if (over && path === `${PATH}/submit`) {
      submitted.push(body.essay_text);
      return { assignment_id: ID, essay_id: 'e1', status: 'submitted' };
    }
    throw new Error('stop here');
  };
  (window as any).api = { get: vi.fn(get), getWith: vi.fn(get), post: vi.fn(post), postWith: vi.fn(post), patch: vi.fn(async () => ({})), patchWith: vi.fn(async () => ({})) };
  (window as any).WritingSubmitReceipt = { begin: vi.fn((_account, _id, essayText) => ({ essayText, requestId: 'r-1' })), read: () => (options.receipt ? { account: auth.user.id, assignmentId: ID, requestId: 'r', essayText: 'x' } : null), list: () => [], remove: vi.fn(), normalizeAck: () => (over ? { isFlagged: false } : null) };
  (window as any).getSupabase = () => ({ auth: { getSession: async () => ({ data: { session: { user: auth.user, access_token: 'fixture' } } }) } });
  (window as any).__AVER_RUNTIME_CONFIG__ = { writingAdmissionEnabled: options.admission === true };
  window.history.replaceState({ kept: 1 }, '', '/writing/dashboard' + query);
  return render(<><WritingShell /><WritingBehavior key={auth.user.id} /></>);
}

const question = () => screen.findByRole('dialog', { name: 'Bắt đầu bài có giờ?' });
const noQuestion = () => expect(screen.queryByRole('dialog', { name: 'Bắt đầu bài có giờ?' })).toBeNull();
const starts = () => writes.filter((path) => path === `${PATH}/start`).length;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
const LINK = `?assignment_id=${ID}`;

beforeEach(() => {
  auth.user = { id: '11111111-1111-4111-8111-111111111111' };
  sessionStorage.clear(); localStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  (window as any).WC = { escapeHtml: (value: unknown) => String(value ?? '') };
  // jsdom has no <dialog> modal API.
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
});
afterEach(async () => {
  cleanup();
  await settle();
  vi.unstubAllGlobals();
  for (const key of ['api', 'getSupabase', 'WritingSubmitReceipt', 'WC', '__AVER_RUNTIME_CONFIG__']) delete (window as any)[key];
  window.history.replaceState(null, '', '/');
});

describe.each([['old editor', false], ['exam room', true]])('%s', (_name, on) => {
  beforeEach(() => { room.on = on; });

  it('asks before the clock starts, then starts it once, also on a double press', async () => {
    open(LINK);
    const box = await question();
    expect(box.textContent).toContain('City parks');
    expect(box.textContent).toContain('Bạn có 40 phút để viết. Đồng hồ chạy ngay khi bạn bắt đầu và không dừng khi bạn đóng bài. Hết giờ, bài tự nộp nếu bạn vẫn đang mở trang. Nếu đã đóng, bạn hãy mở lại bài để nộp.');
    // Nothing is claimed, and neither editor is on the page yet.
    expect(writes).toEqual([]);
    expect(document.querySelector('[data-writing-exam-room-root]')).toBeNull();
    expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(true);
    const start = screen.getByRole('button', { name: 'Bắt đầu làm bài' });
    fireEvent.click(start);
    fireEvent.click(start);
    await waitFor(() => expect(starts()).toBe(1));
    await settle();
    noQuestion();
    expect(writes).toEqual([`${PATH}/renderer-affinity`, `${PATH}/start`]);
    expect(new URLSearchParams(window.location.search).get('assignment_id')).toBe(ID);
  });

  it.each(['Để sau', 'Esc'])('%s writes nothing and only drops the assignment from the address', async (way) => {
    open(`?tab=tips&assignment_id=${ID}&x=1`);
    await question();
    if (way === 'Esc') fireEvent.keyDown(document, { key: 'Escape' });
    else fireEvent.click(screen.getByRole('button', { name: way }));
    await waitFor(noQuestion);
    await settle();
    expect(writes).toEqual([]);
    expect(window.location.search).toBe('?tab=tips&x=1');
    expect(window.history.state).toEqual({ kept: 1 });
    expect(document.activeElement).toBe(document.querySelector('.btn-start-assignment'));
  });

  it('an assignment whose clock already runs opens at once, also when the list is old', async () => {
    open(LINK, { detail: { started_at: STARTED, status: 'in_progress' } });
    await waitFor(() => expect(starts()).toBe(1));
    noQuestion();
  });

  // Item 1301: the question promises this for a page closed before time ran out.
  it('time ran out while the page was closed: opening the assignment hands the draft in, once', async () => {
    open(LINK, { detail: { started_at: STARTED, status: 'in_progress' }, expiredDraft: 'Parks give a city room to breathe.' });
    await waitFor(() => expect(submitted).toEqual(['Parks give a city room to breathe.']));
    noQuestion();
    // Longer than the one-second countdown step, so a second hand-in would show.
    await act(async () => { await new Promise((resolve) => { setTimeout(resolve, 2500); }); });
    expect(submitted).toHaveLength(1);
  });

  it('an assignment without a time limit opens as before, with no extra read', async () => {
    open(LINK, { timed: false });
    await waitFor(() => expect(starts()).toBe(1));
    await settle();
    noQuestion();
    expect(readsBeforeStart).not.toContain(PATH);
  });

  it('an assignment the list cannot tell about is read first', async () => {
    open(LINK, { listed: { id: 'another' } });
    await question();
    expect(writes).toEqual([]);
  });

  it('a class the old list calls archived but is open again still asks', async () => {
    open(LINK, { listed: { class_archived: true }, detail: { class_archived: false } });
    await question();
    expect(writes).toEqual([]);
  });

  it('the card says the assignment is opening until the question is there', async () => {
    let answer = () => {};
    open(LINK, { detailGate: new Promise<void>((resolve) => { answer = resolve; }) });
    const button = await screen.findByRole('button', { name: 'Đang mở bài…' });
    expect(button.getAttribute('aria-busy')).toBe('true');
    answer();
    await question();
    expect(button.textContent).toBe('Làm bài →');
    expect(button.hasAttribute('aria-busy')).toBe(false);
  });

  it('a failed read says so and starts nothing', async () => {
    open(LINK, { detailError: new Error('mạng lỗi') });
    await waitFor(() => expect(document.getElementById('writing-submit-notice')!.textContent).toContain('Không tải được bài: mạng lỗi'));
    noQuestion();
    expect(writes).toEqual([]);
  });

  it('a submit still to reconcile and an archived class go the usual way, without the question', async () => {
    const first = open(LINK, { receipt: true });
    await waitFor(() => expect(writes).toContain(`${PATH}/renderer-affinity`));
    expect(readsBeforeStart.some((path) => path.startsWith(`${PATH}/submission`))).toBe(true);
    expect(readsBeforeStart).not.toContain(PATH);
    noQuestion();
    first.unmount();
    await settle();
    open(LINK, { listed: { class_archived: true }, detail: { class_archived: true, archive_finish_allowed: false } });
    await waitFor(() => expect(reads).toContain(PATH));
    await settle();
    noQuestion();
    expect(writes).toEqual([]);
  });

  it('strict admission: the press may create the admission a bare link may not', async () => {
    open(LINK, { admission: true });
    await question();
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Bắt đầu làm bài' }));
    await waitFor(() => expect(writes).toContain(`${PATH}/admissions`));
    expect(starts()).toBe(0);
  });

  it('leaving the page or changing the account takes the question away, and a late press does nothing', async () => {
    const view = open(LINK);
    await question();
    const start = screen.getByRole('button', { name: 'Bắt đầu làm bài' });
    auth.user = { id: '22222222-2222-4222-8222-222222222222' };
    window.history.replaceState(null, '', '/writing/dashboard');
    view.rerender(<><WritingShell /><WritingBehavior key="11111111-1111-4111-8111-111111111111" /></>);
    noQuestion();
    fireEvent.click(start);
    await settle();
    expect(writes).toEqual([]);
  });

  it('a read that answers after the page is gone shows nothing', async () => {
    let answer = () => {};
    const view = open(LINK, { detailGate: new Promise<void>((resolve) => { answer = resolve; }) });
    await waitFor(() => expect(reads).toContain(PATH));
    view.unmount();
    answer();
    await settle();
    noQuestion();
    expect(document.querySelector('[data-writing-timed-start]')).toBeNull();
  });
});
