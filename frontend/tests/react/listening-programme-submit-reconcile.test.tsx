// LIS-PROGRAMME-SUBMIT-RECONCILE-1 (item 438): a refused submit reads the attempt back once
// before it is shown as a failure.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { localCopyKey, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'account-a' } as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams('from=general') }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

function deferred<T = unknown>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const attemptOf = (test: string, user = auth.user?.id) => `attempt-${user}-${test}`;
const ATTEMPT = 'attempt-account-a-OLD';
const ATTEMPT_URL = `/api/listening/tests/attempts/${ATTEMPT}`;
const DRAFT_KEY = `listening-programme-draft:${ATTEMPT}`;
const UNCERTAIN = 'Chưa xác nhận được bài đã nộp hay chưa.';
const creates = () => vi.mocked(window.api.postWith).mock.calls.filter(([url]) => /\/tests\/[^/]+\/attempts\?/.test(String(url)));
const payload = (test: string) => ({ title: `${test}_TITLE`, scoring_policy: 'report_only', programme_id: 'general-listening-practice', listening_lesson_id: `${test}_LESSON`, replay_policy: 'allowed', audio_url: `/${test}.mp3`, audio_granularity: 'question', sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions: [{ q_num: 1, source_item_id: `source-${test}`, prompt: `${test}_PROMPT`, response_type: 'single_choice', options: { A: `${test}_OPTION_A`, B: `${test}_OPTION_B` } }] } }] }] });

let readBack: (url: string) => Promise<unknown>;
const navigate = vi.fn();
const submitError = () => Object.assign(new Error('timeout'), { status: 0 });
const posts = (suffix: string) => vi.mocked(window.api.postWith).mock.calls.filter(([url]) => String(url).endsWith(suffix));
const reads = () => vi.mocked(window.api.getWith).mock.calls.filter(([url]) => String(url).startsWith('/api/listening/tests/attempts/') && !String(url).endsWith('/guided-state'));
const submitButton = () => screen.getByRole('button', { name: /Hoàn thành và xem lại|Đang hoàn thành/ }) as HTMLButtonElement;

function installAPI() {
  Object.assign(window, { api: {
    postWith: vi.fn(async (url: string) => {
      if (url.endsWith('/submit')) throw submitError();
      return { attempt_id: attemptOf(url.match(/tests\/([^/]+)\/attempts/)?.[1] || 'UNKNOWN'), answers: [] };
    }),
    getWith: vi.fn(async (url: string) => {
      if (url.endsWith('/guided-state')) return { assisted: false, items: [] };
      if (url.startsWith('/api/listening/tests/attempts/')) return readBack(url);
      return payload(url.match(/tests\/([^/?]+)/)?.[1] || 'UNKNOWN');
    }),
    patchWith: vi.fn(async () => ({})),
  } });
}
async function settle() { await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); }); }

describe('standard runner', () => {
  beforeEach(() => {
    auth.status = 'signed-in'; auth.user = { id: 'account-a' }; navigate.mockReset(); localStorage.clear();
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {}); vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const actualWindow = window;
    vi.stubGlobal('window', new Proxy(actualWindow, { get(target, key) { if (key === 'location') return { assign: navigate, replace: vi.fn() }; return Reflect.get(target, key, target); } }));
    readBack = async () => ({ attempt_id: ATTEMPT, status: 'in_progress', answers: [] });
    installAPI();
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  async function openAndAnswer() {
    const view = render(<ProgrammeFormRunner testId="OLD" />);
    await screen.findByRole('heading', { name: 'OLD_TITLE' });
    fireEvent.click(screen.getByRole('radio', { name: /OLD_OPTION_A/ }));
    await waitFor(() => expect(window.api.patchWith).toHaveBeenCalled());
    await settle();
    // An entry the server never acked: it must survive anything but a confirmed submit.
    localStorage.setItem(DRAFT_KEY, JSON.stringify({ 7: 'keep-me' }));
    return view;
  }
  async function clickSubmit() { await act(async () => { fireEvent.click(submitButton()); }); await settle(); }

  it('a lost reply for a submit that landed goes to the result, clears the draft and shows no error', async () => {
    readBack = async () => ({ attempt_id: ATTEMPT, status: 'submitted', answers: [] });
    await openAndAnswer(); await clickSubmit();
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(navigate.mock.calls[0][0]).toContain(`/listening/programmes/result/${ATTEMPT}`);
    expect(reads()).toHaveLength(1); expect(reads()[0][0]).toBe(ATTEMPT_URL);
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull(); expect(screen.queryByText(/chưa lưu được/)).toBeNull();
    expect(submitButton().disabled).toBe(true);
  });

  it.each(['in_progress', 'abandoned'])('an attempt still %s keeps the old error and lets the learner submit again', async (status) => {
    readBack = async () => ({ attempt_id: ATTEMPT, status, answers: [] });
    await openAndAnswer(); await clickSubmit();
    await waitFor(() => expect(screen.getByText(/Có câu chưa lưu được/)).toBeTruthy());
    expect(navigate).not.toHaveBeenCalled(); expect(reads()).toHaveLength(1);
    expect(screen.queryByText(UNCERTAIN, { exact: false })).toBeNull();
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
    await waitFor(() => expect(submitButton().disabled).toBe(false));
    await clickSubmit();
    await waitFor(() => expect(posts('/submit')).toHaveLength(2));
  });

  it('a submitted status for another attempt id is not taken as this submit', async () => {
    readBack = async () => ({ attempt_id: 'attempt-someone-else', status: 'submitted', answers: [] });
    await openAndAnswer(); await clickSubmit();
    await waitFor(() => expect(screen.getByText(/Có câu chưa lưu được/)).toBeTruthy());
    expect(navigate).not.toHaveBeenCalled();
    await waitFor(() => expect(submitButton().disabled).toBe(false));
  });

  it.each([['network', submitError()], ['403', Object.assign(new Error('sealed'), { status: 403 })], ['404', Object.assign(new Error('missing'), { status: 404 })]])('a failed read-back (%s) says the outcome is unknown, keeps the button locked and the draft', async (_label, failure) => {
    readBack = async () => { throw failure; };
    await openAndAnswer(); await clickSubmit();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(UNCERTAIN);
    // The advice is a re-read of this attempt, never "reload the page" (which opens a new attempt).
    expect(alert.textContent).not.toMatch(/Tải lại/);
    expect(within(alert).getByRole('button', { name: 'Kiểm tra lại lần nộp' })).toBeTruthy();
    expect(submitButton().disabled).toBe(true);
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
    expect(navigate).not.toHaveBeenCalled(); expect(reads()).toHaveLength(1); expect(posts('/submit')).toHaveLength(1);
    expect(screen.queryByText(/Có câu chưa lưu được/)).toBeNull();
    // No polling: nothing else is read later.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
    expect(reads()).toHaveLength(1);
  });

  async function uncertain() {
    let fail = true; let next: unknown = null;
    readBack = async () => { if (fail) throw submitError(); return next; };
    await openAndAnswer(); await clickSubmit();
    await screen.findByRole('button', { name: 'Kiểm tra lại lần nộp' });
    return (value: unknown) => { fail = value === null; next = value; };
  }
  const recheck = async () => { await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại lần nộp' })); }); await settle(); };

  it('"Kiểm tra lại lần nộp" reads the same attempt once more and opens the result when it was submitted, with no new attempt', async () => {
    const answer = await uncertain();
    answer({ attempt_id: ATTEMPT, status: 'submitted', answers: [] });
    await recheck();
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(1));
    expect(navigate.mock.calls[0][0]).toContain(`/listening/programmes/result/${ATTEMPT}`);
    expect(reads().map(([url]) => url)).toEqual([ATTEMPT_URL, ATTEMPT_URL]);
    expect(creates()).toHaveLength(1); expect(posts('/submit')).toHaveLength(1);
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it('a re-check that finds the attempt still open unlocks a retry of the submit', async () => {
    const answer = await uncertain();
    answer({ attempt_id: ATTEMPT, status: 'in_progress', answers: [] });
    await recheck();
    await waitFor(() => expect(submitButton().disabled).toBe(false));
    expect(screen.queryByText(UNCERTAIN, { exact: false })).toBeNull(); expect(navigate).not.toHaveBeenCalled();
    expect(creates()).toHaveLength(1); expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
    await clickSubmit();
    await waitFor(() => expect(posts('/submit')).toHaveLength(2));
  });

  it('a re-check that still cannot read says so and keeps the lock and the draft', async () => {
    await uncertain();
    await recheck();
    expect((await screen.findByRole('alert')).textContent).toContain('Vẫn chưa kiểm tra được');
    expect(submitButton().disabled).toBe(true); expect(reads()).toHaveLength(2);
    expect(creates()).toHaveLength(1); expect(posts('/submit')).toHaveLength(1);
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me'); expect(navigate).not.toHaveBeenCalled();
  });

  it('a failed flush never reaches the submit POST or the read-back', async () => {
    const view = render(<ProgrammeFormRunner testId="OLD" />);
    await screen.findByRole('heading', { name: 'OLD_TITLE' });
    window.api.patchWith = vi.fn(async () => { throw submitError(); });
    fireEvent.click(screen.getByRole('radio', { name: /OLD_OPTION_A/ }));
    await waitFor(() => expect(window.api.patchWith).toHaveBeenCalled());
    await settle(); await clickSubmit();
    await waitFor(() => expect(screen.getByText(/Có câu chưa lưu được/)).toBeTruthy());
    expect(posts('/submit')).toHaveLength(0); expect(reads()).toHaveLength(0); expect(navigate).not.toHaveBeenCalled();
    view.unmount();
  });

  it('an account change while the read-back is in flight neither navigates nor changes the new form', async () => {
    const pending = deferred();
    readBack = () => pending.promise;
    const view = await openAndAnswer(); await clickSubmit();
    await waitFor(() => expect(reads()).toHaveLength(1));
    auth.user = { id: 'account-b' }; view.rerender(<ProgrammeFormRunner testId="CURRENT" />);
    await screen.findByRole('heading', { name: 'CURRENT_TITLE' });
    await act(async () => { pending.resolve({ attempt_id: ATTEMPT, status: 'submitted', answers: [] }); }); await settle();
    expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull(); expect(screen.queryByText(/Có câu chưa lưu được/)).toBeNull();
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
  });

  it('an account change while the submit POST is in flight sends no read-back', async () => {
    const pending = deferred();
    const post = window.api.postWith;
    window.api.postWith = vi.fn((url: string, ...rest: unknown[]) => url.endsWith('/submit') ? pending.promise : post(url, ...rest));
    const view = await openAndAnswer(); await clickSubmit();
    await waitFor(() => expect(posts('/submit')).toHaveLength(1));
    auth.user = { id: 'account-b' }; view.rerender(<ProgrammeFormRunner testId="CURRENT" />);
    await screen.findByRole('heading', { name: 'CURRENT_TITLE' });
    await act(async () => { pending.reject(submitError()); }); await settle();
    expect(reads()).toHaveLength(0); expect(navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('exam room', () => {
  let assign: ReturnType<typeof vi.fn>;
  beforeAll(() => {
    const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
    proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  });
  beforeEach(() => {
    auth.status = 'signed-in'; auth.user = { id: 'account-a' }; localStorage.clear();
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
    vi.stubGlobal('crypto', { randomUUID: () => 'playback-claim' });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
    assign = vi.fn();
    vi.stubGlobal('location', { ...window.location, assign, replace: vi.fn() });
    Object.assign(window, { __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: ['listening-practice'] } });
    installAPI();
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); delete (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__; });

  async function confirmSubmit() {
    render(<ProgrammeFormRunner testId="OLD" />);
    await screen.findByText('OLD_PROMPT');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' })); });
    await settle();
  }

  it('a submit that landed navigates to the result without the error box', async () => {
    readBack = async (url) => url === ATTEMPT_URL ? { attempt_id: ATTEMPT, status: 'submitted', answers: [] } : { attempt_id: ATTEMPT, answers: [] };
    await confirmSubmit();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0][0])).toContain(`/listening/programmes/result/${ATTEMPT}`);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('an unknown outcome offers a re-check of the same attempt and sends no second submit', async () => {
    let lockRead = false;
    readBack = async () => { if (lockRead) throw submitError(); return { attempt_id: ATTEMPT, answers: [] }; };
    render(<ProgrammeFormRunner testId="OLD" />);
    await screen.findByText('OLD_PROMPT');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    fireEvent.click(screen.getByRole('radio', { name: /OLD_OPTION_A/ }));
    await waitFor(() => expect(window.api.patchWith).toHaveBeenCalled()); await settle();
    const copy = localCopyKey({ surface: 'listening-practice', ownerKey: 'account-a', attemptKey: ATTEMPT });
    // An answer kept only on this device (not acked): it must outlive an unconfirmed submit.
    writeLocalCopy(localStorage, { surface: 'listening-practice', ownerKey: 'account-a', attemptKey: ATTEMPT, expiresAt: Date.now() + 60_000, answers: { 9: { value: 'keep-me', baseValue: null } } });
    const kept = localStorage.getItem(copy);
    lockRead = true;
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' })); });
    await settle();
    const advice = (await screen.findByText(UNCERTAIN, { exact: false })).closest('[role="alert"]') as HTMLElement;
    expect(advice.textContent).not.toMatch(/Tải lại/);
    expect(within(advice).getByRole('button', { name: 'Kiểm tra lại lần nộp' })).toBeTruthy();
    expect(assign).not.toHaveBeenCalled();
    // The submit box closes instead of showing a plain failure that contradicts the advice.
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(kept).not.toBeNull(); expect(localStorage.getItem(copy)).toBe(kept);
    // A second confirm cannot send another submit while the outcome is unknown.
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const box = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(box).getByRole('button', { name: 'Hoàn thành và xem lại' })); }); await settle();
    expect(posts('/submit')).toHaveLength(1); expect(creates()).toHaveLength(1);
  });
});
