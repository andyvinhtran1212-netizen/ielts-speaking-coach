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
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font' }));

function deferred<T = unknown>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
const attemptOf = (test: string, user = auth.user?.id) => `attempt-${user}-${test}`;
const ATTEMPT = 'attempt-account-a-OLD';
const ATTEMPT_URL = `/api/listening/tests/attempts/${ATTEMPT}`;
const DRAFT_KEY = `listening-programme-draft:${ATTEMPT}`;
const UNCERTAIN = 'Chưa xác nhận được bài đã nộp hay chưa.';
const SUBMIT_FAILED = /Chưa hoàn thành được\. Câu trả lời đã lưu, hãy bấm lại\./;
const NOT_SAVED = /Có câu chưa lưu được/;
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

  it('an attempt still in_progress says the submit failed, not the save, and lets the learner submit again', async () => {
    readBack = async () => ({ attempt_id: ATTEMPT, status: 'in_progress', answers: [] });
    await openAndAnswer(); await clickSubmit();
    await waitFor(() => expect(screen.getByText(SUBMIT_FAILED)).toBeTruthy());
    expect(screen.queryByText(NOT_SAVED)).toBeNull();
    expect(navigate).not.toHaveBeenCalled(); expect(reads()).toHaveLength(1);
    expect(screen.queryByText(UNCERTAIN, { exact: false })).toBeNull();
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
    await waitFor(() => expect(submitButton().disabled).toBe(false));
    await clickSubmit();
    await waitFor(() => expect(posts('/submit')).toHaveLength(2));
  });

  it('an edit after a failed submit clears its line; a save that then fails shows the save line', async () => {
    await openAndAnswer(); await clickSubmit();
    await screen.findByText(SUBMIT_FAILED);
    window.api.patchWith = vi.fn(async () => { throw submitError(); });
    fireEvent.click(screen.getByRole('radio', { name: /OLD_OPTION_B/ }));
    expect(screen.queryByText(SUBMIT_FAILED)).toBeNull();
    await screen.findByText(NOT_SAVED);
    expect(screen.queryByText(SUBMIT_FAILED)).toBeNull();
  });

  it('a retried submit whose save fails shows the save line, not the failed-submit line', async () => {
    await openAndAnswer(); await clickSubmit();
    await screen.findByText(SUBMIT_FAILED);
    window.api.patchWith = vi.fn(async () => { throw submitError(); });
    // Only an answer the server has not confirmed goes with the submit (654).
    fireEvent.click(screen.getByRole('radio', { name: /OLD_OPTION_B/ })); await settle();
    await clickSubmit();
    expect(window.api.patchWith).toHaveBeenCalledTimes(2);
    await screen.findByText(NOT_SAVED);
    expect(screen.queryByText(SUBMIT_FAILED)).toBeNull(); expect(posts('/submit')).toHaveLength(1);
  });

  it('an abandoned attempt is shown as closed: no retry, the draft stays', async () => {
    readBack = async () => ({ attempt_id: ATTEMPT, status: 'abandoned', answers: [] });
    await openAndAnswer(); await clickSubmit();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Lượt làm này đã đóng');
    expect(within(alert).getByRole('link', { name: 'Về bài học' })).toBeTruthy();
    expect(submitButton().disabled).toBe(true); expect(navigate).not.toHaveBeenCalled();
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
    fireEvent.click(submitButton()); await settle(); expect(posts('/submit')).toHaveLength(1);
  });

  it.each([
    ['another attempt id', { attempt_id: 'attempt-someone-else', status: 'submitted' }],
    ['no attempt id', { status: 'in_progress' }],
    ['no status', { attempt_id: ATTEMPT }],
    ['an unknown status', { attempt_id: ATTEMPT, status: 'graded' }],
  ])('a read-back with %s confirms nothing: unknown outcome, locked, draft kept', async (_label, reply) => {
    readBack = async () => reply;
    await openAndAnswer(); await clickSubmit();
    expect((await screen.findByRole('alert')).textContent).toContain(UNCERTAIN);
    // The submit button just lost the focus by being disabled: the next step takes it (654).
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Kiểm tra lại lần nộp' }));
    expect(submitButton().disabled).toBe(true); expect(navigate).not.toHaveBeenCalled();
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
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
    expect(screen.getByText(SUBMIT_FAILED)).toBeTruthy(); expect(screen.queryByText(NOT_SAVED)).toBeNull();
    expect(screen.queryByText(UNCERTAIN, { exact: false })).toBeNull(); expect(navigate).not.toHaveBeenCalled();
    expect(creates()).toHaveLength(1); expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
    await clickSubmit();
    await waitFor(() => expect(posts('/submit')).toHaveLength(2));
  });

  it.each([
    ['another attempt id', { attempt_id: 'attempt-someone-else', status: 'in_progress' }],
    ['no attempt id', { status: 'in_progress' }],
    ['no status', { attempt_id: ATTEMPT }],
  ])('a re-check answered with %s stays unconfirmed and never unlocks a retry', async (_label, reply) => {
    const answer = await uncertain();
    answer(reply);
    await recheck();
    expect((await screen.findByRole('alert')).textContent).toContain('Vẫn chưa kiểm tra được');
    expect(submitButton().disabled).toBe(true); expect(posts('/submit')).toHaveLength(1);
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me'); expect(navigate).not.toHaveBeenCalled();
  });

  it('a re-check that finds the attempt abandoned shows it as closed and keeps the draft', async () => {
    const answer = await uncertain();
    answer({ attempt_id: ATTEMPT, status: 'abandoned' });
    await recheck();
    expect((await screen.findByRole('alert')).textContent).toContain('Lượt làm này đã đóng');
    expect(screen.queryByRole('button', { name: 'Kiểm tra lại lần nộp' })).toBeNull();
    expect(submitButton().disabled).toBe(true); expect(posts('/submit')).toHaveLength(1); expect(creates()).toHaveLength(1);
    expect(localStorage.getItem(DRAFT_KEY)).toContain('keep-me');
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
    expect(screen.queryByText(SUBMIT_FAILED)).toBeNull();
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
    // Open when the room takes the write right, submitted once the POST has gone out.
    readBack = async () => ({ attempt_id: ATTEMPT, status: posts('/submit').length ? 'submitted' : 'in_progress', answers: [] });
    await confirmSubmit();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(String(assign.mock.calls[0][0])).toContain(`/listening/programmes/result/${ATTEMPT}`);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a submit refused while the attempt is open keeps the room box and never shows the standard footer line', async () => {
    readBack = async () => ({ attempt_id: ATTEMPT, status: 'in_progress', answers: [] });
    await confirmSubmit();
    expect(posts('/submit')).toHaveLength(1);
    expect(within(screen.getByRole('alertdialog')).getByRole('alert')).toBeTruthy();
    expect(screen.queryByText(SUBMIT_FAILED)).toBeNull(); expect(screen.queryByText(NOT_SAVED)).toBeNull();
  });

  it('a re-check that finds the submit landed drops the device copy and opens the result', async () => {
    let reply: unknown = null;
    readBack = async () => { if (reply === 'fail') throw submitError(); return reply ?? { attempt_id: ATTEMPT, status: 'in_progress', answers: [] }; };
    render(<ProgrammeFormRunner testId="OLD" />);
    await screen.findByText('OLD_PROMPT');
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    const copy = localCopyKey({ surface: 'listening-practice', ownerKey: 'account-a', attemptKey: ATTEMPT });
    writeLocalCopy(localStorage, { surface: 'listening-practice', ownerKey: 'account-a', attemptKey: ATTEMPT, expiresAt: Date.now() + 60_000, answers: { 9: { value: 'keep-me', baseValue: null } } });
    reply = 'fail';
    fireEvent.click(screen.getByRole('button', { name: 'Hoàn thành và xem lại' }));
    const dialog = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Hoàn thành và xem lại' })); }); await settle();
    await screen.findByRole('button', { name: 'Kiểm tra lại lần nộp' });
    expect(localStorage.getItem(copy)).not.toBeNull();
    reply = { attempt_id: ATTEMPT, status: 'submitted', answers: [] };
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại lần nộp' })); }); await settle();
    await waitFor(() => expect(assign).toHaveBeenCalledTimes(1));
    expect(localStorage.getItem(copy)).toBeNull();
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
