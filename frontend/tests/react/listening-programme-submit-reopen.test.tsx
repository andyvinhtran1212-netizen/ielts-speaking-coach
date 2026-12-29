// LISTENING-PROGRAMME-SUBMIT-LOST-REOPEN-1 (item 963): the submit reply was lost and the page
// closed. Opening the form again reads that attempt before any new one is created.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { clearForeignLocalCopies, clearOwnerLocalCopies, localCopyKey, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-a' } as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('from=general') }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font' }));

const DONE = 'Bài trước của bạn đã nộp xong';
const UNCHECKED = 'Chưa kiểm được bài trước';
const lost = () => Object.assign(new Error('Failed to fetch'), { status: 0 });
const test = { title: 'FORM_TITLE', scoring_policy: 'report_only', programme_id: 'general-listening-practice', listening_lesson_id: 'lesson-1', replay_policy: 'allowed', audio_url: '/a.mp3', sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions: [{ q_num: 1, source_item_id: 's1', prompt: 'PROMPT', response_type: 'single_choice', options: { A: 'Option one', B: 'Option two' } }] } }] }] };

// A small server that remembers: one open attempt per account, as `standalone=true` does.
type Attempt = { id: string; owner: string; status: string };
let attempts: Attempt[];
let onSubmit: (attempt: Attempt) => unknown;
let onRead: (attempt: Attempt | undefined, id: string) => unknown;
let beforeCreate: () => void;
const calls = (method: 'getWith' | 'postWith', match: RegExp) => vi.mocked(window.api[method]).mock.calls.filter(([url]) => match.test(String(url)));
const creates = () => calls('postWith', /\/attempts\?standalone=true$/).length;
const reads = () => calls('getWith', /\/tests\/attempts\/[^/]+$/).length;
const assign = vi.fn();
beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

describe.each([['page without the room', []], ['exam room', ['listening-practice']]])('%s', (_name, examRoomSurfaces) => {
  beforeEach(() => {
    localStorage.clear(); assign.mockReset(); attempts = [];
    auth.user = { id: 'learner-a' };
    onSubmit = (attempt) => { attempt.status = 'submitted'; throw lost(); };
    onRead = (attempt, id) => { if (!attempt) throw Object.assign(new Error('missing'), { status: 404 }); return { attempt_id: id, status: attempt.status, answers: [] }; };
    beforeCreate = () => {};
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.stubGlobal('location', { ...window.location, assign, replace: vi.fn() });
    Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces }, api: {
      postWith: vi.fn(async (url: string) => {
        if (url.endsWith('/submit')) return onSubmit(attempts.find((a) => url.includes(a.id))!);
        beforeCreate();
        const owner = auth.user!.id;
        let open = attempts.find((a) => a.owner === owner && a.status === 'in_progress');
        if (!open) attempts.push(open = { id: `attempt-${attempts.length + 1}`, owner, status: 'in_progress' });
        return { attempt_id: open.id, answers: [] };
      }),
      getWith: vi.fn(async (url: string) => {
        if (url.endsWith('/guided-state')) return { items: [] };
        const id = url.match(/\/tests\/attempts\/([^/]+)$/)?.[1];
        return id ? onRead(attempts.find((a) => a.id === id), id) : test;
      }),
      patchWith: vi.fn(async () => ({})),
    } });
  });
  afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__; });

  const open = () => render(<ProgrammeFormRunner testId="form-1" />);
  const formShown = () => screen.findByText('PROMPT');
  /** Submits; the page is then closed before anything could be read back. */
  async function submitAndLeave() {
    const readBack = onRead;
    const view = open();
    await formShown();
    await waitFor(() => expect(screen.getByRole('radio', { name: /Option one/ }).matches(':disabled')).toBe(false));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    onRead = () => { throw lost(); };
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    if (examRoomSurfaces.length) {
      const dialog = await screen.findByRole('alertdialog');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' }));
    }
    await waitFor(() => expect(calls('postWith', /\/submit$/)).toHaveLength(1));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    view.unmount();
    onRead = readBack;
    vi.mocked(window.api.postWith).mockClear(); vi.mocked(window.api.getWith).mockClear();
  }

  it('a submit that landed: says so, opens nothing new, and drops the answers kept for it', async () => {
    await submitAndLeave();
    localStorage.setItem('listening-programme-draft:attempt-1', JSON.stringify({ 1: 'A' }));
    const copy = { surface: 'listening-practice', ownerKey: 'learner-a', attemptKey: 'attempt-1' };
    writeLocalCopy(localStorage, { ...copy, expiresAt: Date.now() + 60_000, answers: { 1: { value: 'A', baseValue: null } } });
    open();
    expect(await screen.findByRole('heading', { level: 1, name: DONE })).toBeTruthy();
    const result = screen.getByRole('link', { name: 'Xem kết quả' });
    expect(result.getAttribute('href')).toBe('/listening/programmes/result/attempt-1?from=general');
    expect(creates()).toBe(0);
    expect(localStorage.getItem('listening-programme-draft:attempt-1')).toBeNull();
    expect(localStorage.getItem(localCopyKey(copy))).toBeNull();
    // Opened again without choosing (a second tab too): the same screen.
    cleanup(); open();
    fireEvent.click(await screen.findByRole('link', { name: 'Xem kết quả' }));
    cleanup(); open();
    await formShown();
    expect(creates()).toBe(1);
  });

  it('"Làm lượt mới" is what creates the new attempt, once', async () => {
    await submitAndLeave();
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Làm lượt mới' }));
    await formShown();
    expect(creates()).toBe(1); expect(reads()).toBeLessThanOrEqual(2);
    expect(attempts.map((a) => a.status)).toEqual(['submitted', 'in_progress']);
    cleanup(); open();
    await formShown();
    expect(screen.queryByText(DONE)).toBeNull();
  });

  it('a submit that had not landed: the form opens on the same attempt, and the note still catches a late arrival', async () => {
    onSubmit = () => { throw lost(); };
    await submitAndLeave();
    open();
    await formShown();
    expect(attempts).toHaveLength(1); expect(screen.queryByText(DONE)).toBeNull();
    cleanup();
    attempts[0].status = 'submitted';
    open();
    expect(await screen.findByText(DONE)).toBeTruthy();
    expect(attempts).toHaveLength(1);
  });

  it('"Thử lại" after a failed open reads the noted attempt again and takes the focus to what it found', async () => {
    onSubmit = () => { throw lost(); };
    await submitAndLeave();
    beforeCreate = () => { throw Object.assign(new Error('boom'), { status: 500 }); };
    open();
    const retry = await screen.findByRole('button', { name: 'Thử lại' });
    attempts[0].status = 'submitted';
    retry.focus();
    fireEvent.click(retry);
    const heading = await screen.findByRole('heading', { level: 1, name: DONE });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(attempts).toHaveLength(1);
  });

  it('a submit landing between the read and the create is still reported', async () => {
    onSubmit = () => { throw lost(); };
    await submitAndLeave();
    beforeCreate = () => { attempts[0].status = 'submitted'; };
    open();
    expect(await screen.findByText(DONE)).toBeTruthy();
    expect(screen.queryByText('PROMPT')).toBeNull();
  });

  it.each([
    ['a lost connection', () => { throw lost(); }],
    ['another attempt', () => ({ attempt_id: 'attempt-x', status: 'submitted' })],
    ['an unknown status', () => ({ attempt_id: 'attempt-1', status: 'graded' })],
    ['a server error', () => { throw Object.assign(new Error('down'), { status: 503 }); }],
  ])('a read answered with %s creates nothing and offers another check', async (_label, reply) => {
    await submitAndLeave();
    const readBack = onRead; onRead = reply;
    open();
    expect(await screen.findByRole('heading', { level: 1, name: UNCHECKED })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' }));
    await waitFor(() => expect(reads()).toBe(2));
    const heading = await screen.findByRole('heading', { name: UNCHECKED });
    await waitFor(() => expect(document.activeElement).toBe(heading));
    expect(creates()).toBe(0);
    onRead = readBack;
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' }));
    expect(await screen.findByText(DONE)).toBeTruthy();
    expect(creates()).toBe(0);
  });

  it('a read that never answers stops after ten seconds', async () => {
    await submitAndLeave();
    onRead = () => new Promise(() => {});
    vi.useFakeTimers();
    open();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_900); });
    expect(screen.queryByText(UNCHECKED)).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText(UNCHECKED)).toBeTruthy();
    expect(creates()).toBe(0);
  });

  it.each([
    ['abandoned', () => { attempts[0].status = 'abandoned'; }],
    ['gone (404)', () => { attempts = []; }],
  ])('an attempt that is %s: the form opens as usual and the note is dropped', async (_label, change) => {
    await submitAndLeave();
    change();
    open();
    await formShown();
    expect(creates()).toBe(1);
    vi.mocked(window.api.getWith).mockClear();
    cleanup(); open();
    await formShown();
    expect(calls('getWith', /\/tests\/attempts\/attempt-1$/).length).toBeLessThanOrEqual(attempts.some((a) => a.id === 'attempt-1' && a.status === 'in_progress') ? 1 : 0);
  });

  it('another account, a sign-out, or a day later: no note is read', async () => {
    await submitAndLeave();
    const kept = { ...localStorage };
    auth.user = { id: 'learner-b' };
    open();
    await formShown();
    expect(calls('getWith', /attempt-1$/)).toHaveLength(0);
    cleanup();
    auth.user = { id: 'learner-a' };
    for (const clear of [
      () => clearForeignLocalCopies(localStorage, 'learner-b'),
      () => clearOwnerLocalCopies(localStorage, 'learner-a'),
      () => { vi.spyOn(Date, 'now').mockReturnValue(new Date().getTime() + 24 * 60 * 60 * 1000 + 1000); },
    ]) {
      localStorage.clear();
      Object.entries(kept).forEach(([key, value]) => localStorage.setItem(key, value));
      clear();
      vi.mocked(window.api.getWith).mockClear();
      open();
      await formShown();
      expect(screen.queryByText(DONE)).toBeNull();
      expect(calls('getWith', /attempt-1$/)).toHaveLength(0);
      cleanup();
    }
  });

  it('a submit that answers leaves no note', async () => {
    onSubmit = (attempt) => { attempt.status = 'submitted'; return {}; };
    await submitAndLeave();
    expect(assign).toHaveBeenCalledTimes(1);
    open();
    await formShown();
    expect(screen.queryByText(DONE)).toBeNull();
    expect(calls('getWith', /attempt-1$/)).toHaveLength(0);
  });

  it('storage refused: submitting and opening work as before', async () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('refused', 'QuotaExceededError'); });
    await submitAndLeave();
    open();
    await formShown();
    expect(creates()).toBe(1);
  });
});
