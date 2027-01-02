// Item 965: "Start a new attempt" over a write-guarded Listening attempt. The server answers 409
// `attempt_guarded` to a plain start, so the page closes the old attempt first, or says what blocks it.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { Activity } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';
import { ListeningTestSession } from '@/app/(authed-listening-player)/listening/test/session/listening-test-session';

const auth = vi.hoisted(() => ({ id: 'learner-a' }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font-test' }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: auth.id, email: 'learner@example.test' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

const listening = { id: 'paper-a', title: 'Room Listening', test_type: 'mini', audio_url: 'https://fixture.test/audio.wav',
  sections: [{ section_num: 1, title: 'Part 1', exercises: [{ id: 'exercise-a', exercise_type: 'dictation_gap_fill', payload: {
    questions: [{ q_num: 1, prompt: 'Prompt 1' }],
    template: { heading: 'Notes', groups: [{ heading: 'Items', items: [{ q_num: 1, prefix: 'Item 1' }] }] },
  } }] }],
};
type Open = { id: string; guarded: boolean; purpose: string; classItem?: string };
type Reply = unknown | Error | 'hang';

/** What the server holds, and what it was asked, in order. */
let open: Open | null;
let calls: string[];
/** Answers queued for a request before the server's own; an Error rejects, 'hang' never settles. */
let queued: Record<'lease' | 'abandon' | 'create' | 'read', Reply[]>;
/** Whether a queued failure still did its work: the reply was lost, not the request. */
let committed: boolean;
let bodies: Record<string, unknown[]>;
const refused = (status: number, detail?: unknown) => Object.assign(new Error('refused'), { status, detail });
const offline = () => new TypeError('Failed to fetch');
const count = (name: string) => calls.filter((call) => call === name).length;

const payload = (a: Open | null) => ({ attempt: a && {
  attempt_id: a.id, started_at: new Date().toISOString(), answers: a.id === 'old' ? [{ q_num: 1, user_answer: 'dog' }] : [],
  renderer_affinity: 'next', attempt_purpose: a.purpose, write_guarded: a.guarded,
} });
async function answer(name: keyof typeof queued, work: () => unknown) {
  calls.push(name);
  const next = queued[name].shift();
  if (next === undefined) return work();
  if (committed) work();
  if (next === 'hang') return new Promise(() => {});
  if (next instanceof Error) throw next;
  return next;
}
async function read(path: string) {
  if (path.endsWith('/review-flags')) return { attempt_id: open?.id, protocol: 'question-cas-v1', review_flags: [] };
  if (!path.includes('/in-progress')) return path.includes('/attempts/') ? { attempt_id: open?.id, status: 'in_progress' } : listening;
  const item = new URLSearchParams(path.split('?')[1] || '').get('class_item');
  return answer('read', () => payload(open && (!item || open.classItem === item) ? open : null));
}
let api: Record<string, ReturnType<typeof vi.fn>>;

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  localStorage.clear(); sessionStorage.clear();
  auth.id = 'learner-a';
  open = { id: 'old', guarded: true, purpose: 'practice' };
  calls = []; committed = false; bodies = { abandon: [] };
  queued = { lease: [], abandon: [], create: [], read: [] };
  (window as any).__AVER_RUNTIME_CONFIG__ = { environment: 'staging', examRoomSurfaces: ['listening'] };
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  api = {
    get: vi.fn(read), getWith: vi.fn(read),
    post: vi.fn(async () => ({ renderer_affinity: 'next' })),
    postWith: vi.fn(async (path: string, body: any) => {
      if (path.endsWith('/write-lease')) return answer('lease', () => ({ lease_token: 'tok-1', expires_in_seconds: 60 }));
      if (path.endsWith('/abandon')) {
        bodies.abandon.push(body);
        return answer('abandon', () => { open = null; return { attempt_id: 'old', status: 'abandoned' }; });
      }
      if (path.includes('/tests/paper-a/attempts')) {
        return answer('create', () => {
          if (open?.guarded) throw refused(409, { reason: 'attempt_guarded' });
          open = { id: 'new', guarded: false, purpose: 'practice' };
          return { attempt_id: 'new' };
        });
      }
      return {};
    }),
    patchWith: vi.fn(async () => ({ attempt_id: 'new' })), putWith: vi.fn(async () => ({ ok: true })),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  Object.defineProperty(window, 'MockHook', { configurable: true, value: undefined });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); delete (window as any).__AVER_RUNTIME_CONFIG__; window.history.replaceState(null, '', '/'); });

const later = (ms = 100) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function openPage(query = '') {
  window.history.replaceState(null, '', `/listening/test/session?id=paper-a${query}`);
  const view = render(<ListeningTestSession />);
  await screen.findByRole('button', { name: /Resume test|Start test/ });
  calls.length = 0;
  return view;
}
async function confirmNew(presses = 1) {
  fireEvent.click(screen.getByRole('button', { name: 'Start a new attempt' }));
  const dialog = await screen.findByRole('alertdialog');
  const confirm = within(dialog).getByRole('button', { name: 'Start new attempt' });
  act(() => { for (let i = 0; i < presses; i += 1) confirm.click(); });
}
const writes = () => calls.filter((call) => call !== 'read');
const keepCopy = () => writeLocalCopy(window.localStorage, { surface: 'listening', ownerKey: 'learner-a', attemptKey: 'old', answers: { 1: { value: 'cat', baseValue: 'dog' } }, expiresAt: Date.now() + 3600_000 });
const copy = () => readLocalCopy(window.localStorage, { surface: 'listening', ownerKey: 'learner-a', attemptKey: 'old' });

it('takes the lease, abandons with its token, then creates: once each, and only then drops the copy', async () => {
  keepCopy();
  await openPage();
  fireEvent.click(screen.getByRole('button', { name: 'Start a new attempt' }));
  expect(within(await screen.findByRole('alertdialog')).getByText('Your current attempt will be discarded. It may be open in another tab.')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Keep current attempt' }));
  expect(writes()).toEqual([]);
  await confirmNew(2);
  expect(await screen.findByLabelText('Answer 1')).toBeTruthy();
  expect(writes().slice(0, 3)).toEqual(['lease', 'abandon', 'create']);
  expect(count('abandon')).toBe(1); expect(count('create')).toBe(1);
  expect(bodies.abandon).toEqual([{ lease_token: 'tok-1' }]);
  expect(copy()).toBeNull();
});

it('an attempt that is not guarded keeps the old way: one create, no lease and no abandon', async () => {
  open = { id: 'old', guarded: false, purpose: 'practice' };
  await openPage();
  await confirmNew(2);
  await waitFor(() => expect(open?.id).toBe('new'));
  expect(writes()[0]).toBe('create');
  expect(count('create')).toBe(1); expect(count('abandon')).toBe(0);
});

it.each([
  ['no answer', offline()], ['500', refused(500)], ['404', refused(404)], ['no token', {}],
])('a failed lease (%s) stops before the abandon and says nothing changed', async (_name, reply) => {
  keepCopy(); queued.lease = [reply];
  await openPage(); await confirmNew();
  const notice = await screen.findByText('The current attempt was not changed. Try again.');
  await later();
  expect(document.activeElement).toBe(notice);
  expect(writes()).toEqual(['lease']);
  expect(copy()).not.toBeNull();
  expect(screen.getByRole('button', { name: 'Resume test' })).toBeTruthy();
  await confirmNew();
  await waitFor(() => expect(open?.id).toBe('new'));
});

it('a lease request that never answers stops by itself', async () => {
  queued.lease = ['hang'];
  await openPage(); await confirmNew();
  await later(20_500);
  expect(await screen.findByText('The current attempt was not changed. Try again.')).toBeTruthy();
  expect(writes()).toEqual(['lease']);
});

it('lease_lost at the abandon stops: another tab holds the attempt, nothing is created', async () => {
  keepCopy(); queued.abandon = [refused(409, { reason: 'lease_lost' })];
  await openPage(); await confirmNew();
  expect(await screen.findByText('Another tab is editing this test. The current attempt was not changed. Try again.')).toBeTruthy();
  expect(writes()).toEqual(['lease', 'abandon']);
  expect(copy()).not.toBeNull();
});

it('an abandon whose answer was lost is asked again, then the new attempt starts', async () => {
  committed = true; queued.abandon = [offline()];
  await openPage(); await confirmNew();
  await waitFor(() => expect(open?.id).toBe('new'));
  expect(writes().slice(0, 4)).toEqual(['lease', 'abandon', 'abandon', 'create']);
});

it('an abandon that never gets an answer is not called "not changed"; the next press finds it closed', async () => {
  committed = true; queued.abandon = [offline(), refused(503)];
  await openPage(); await confirmNew();
  expect(await screen.findByText('We could not confirm whether your previous attempt was discarded. Try again.')).toBeTruthy();
  expect(screen.queryByText(/was not changed/)).toBeNull();
  expect(count('create')).toBe(0);
  // The server refuses the lease of a closed attempt with 422 and repeats the 200 of its abandon.
  queued.lease = [refused(422, 'closed')];
  await confirmNew();
  await waitFor(() => expect(open?.id).toBe('new'));
  expect(bodies.abandon.at(-1)).toBeUndefined();
  expect(count('create')).toBe(1);
});

it('a create that fails after the abandon says the old attempt is gone, and the next press only creates', async () => {
  queued.create = [offline(), 'hang'];
  await openPage(); await confirmNew();
  const lost = 'Your previous attempt was discarded. The new attempt could not start. Try again.';
  expect(await screen.findByText(lost)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Resume test' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  await later(20_500);
  expect(await screen.findByText(lost)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  await waitFor(() => expect(open?.id).toBe('new'));
  expect(writes().slice(0, 5)).toEqual(['lease', 'abandon', 'create', 'create', 'create']);
});

it('an attempt already submitted in another tab opens its result and no new attempt', async () => {
  const assign = vi.fn(); const location = Object.getOwnPropertyDescriptor(window, 'location')!;
  queued.abandon = [refused(409, { reason: 'already_submitted' })];
  await openPage();
  Object.defineProperty(window, 'location', { configurable: true, value: { ...window.location, assign } });
  try {
    await confirmNew();
    await waitFor(() => expect(assign).toHaveBeenCalledWith('/listening/review?attempt_id=old&from=full'));
  } finally { Object.defineProperty(window, 'location', location); }
  expect(count('create')).toBe(0);
});

it.each([['at the lease', 'lease', refused(410)], ['at the abandon', 'abandon', refused(409, { reason: 'resume_expired' })]] as const)(
  'an attempt whose time to resume has passed (%s) no longer blocks a new one', async (_name, step, reply) => {
    queued[step] = [reply];
    await openPage();
    open = null;
    await confirmNew();
    await waitFor(() => expect(open?.id).toBe('new'));
  });

it('changing the account in the middle stops the chain', async () => {
  let settle: (value: unknown) => void = () => {};
  queued.lease = [new Promise((done) => { settle = done; })];
  const view = await openPage(); await confirmNew();
  await waitFor(() => expect(count('lease')).toBe(1));
  auth.id = 'learner-b'; open = null;
  view.rerender(<ListeningTestSession />);
  settle({ lease_token: 'tok-1', expires_in_seconds: 60 });
  await later(500);
  expect(count('abandon')).toBe(0); expect(count('create')).toBe(0);
  expect(await screen.findByRole('button', { name: 'Start test' })).toBeTruthy();
});

it.each([
  ['the page of the class item', '&class_item=ci-1', true, false],
  ['the free page', '', true, false],
  ['the page of the class item, not guarded', '&class_item=ci-1', false, true],
])('a class attempt on %s: "Start a new attempt" shows only when it is not guarded', async (_name, query, guarded, shown) => {
  open = { id: 'old', guarded, purpose: 'assigned_practice', classItem: 'ci-1' };
  await openPage(query);
  expect(screen.getByRole('button', { name: 'Resume test' })).toBeTruthy();
  expect(Boolean(screen.queryByRole('button', { name: 'Start a new attempt' }))).toBe(shown);
});

it('leaving the page while the lease is being asked for stops the chain: nothing is closed or created', async () => {
  let settle: (value: unknown) => void = () => {};
  queued.lease = [new Promise((resolve) => { settle = resolve; })];
  keepCopy();
  const view = await openPage();
  await confirmNew();
  await waitFor(() => expect(count('lease')).toBe(1));
  view.unmount();
  await act(async () => { settle({ lease_token: 'tok-1', expires_in_seconds: 60 }); });
  await later();
  expect(writes()).toEqual(['lease']);
  expect(open?.id).toBe('old');
  expect(copy()).not.toBeNull();
});

it('hidden while the lease is being asked for, the page shown again reads its attempt and can resume it', async () => {
  window.history.replaceState(null, '', '/listening/test/session?id=paper-a');
  const page = (mode: 'visible' | 'hidden') => <Activity mode={mode}><ListeningTestSession /></Activity>;
  const view = render(page('visible'));
  await screen.findByRole('button', { name: 'Resume test' });
  queued.lease = ['hang'];
  await confirmNew();
  await waitFor(() => expect(count('lease')).toBe(1));
  await act(async () => { view.rerender(page('hidden')); });
  await act(async () => { view.rerender(page('visible')); });
  await later();
  expect(await screen.findByRole('button', { name: 'Resume test' })).toBeTruthy();
  expect(count('abandon')).toBe(0); expect(count('create')).toBe(0);
});

it('an attempt the server says is not self-selected can only be resumed', async () => {
  queued.abandon = [refused(409, { reason: 'not_self_selected' })];
  await openPage(); await confirmNew();
  expect(await screen.findByText(/belongs to an assignment or a test session/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Start a new attempt' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Resume test' })).toBeTruthy();
});

it.each([['room on', ['listening']], ['room off', []]])('409 attempt_guarded with the attempt in this page\'s reach offers "Resume test" (%s)', async (_name, surfaces) => {
  (window as any).__AVER_RUNTIME_CONFIG__.examRoomSurfaces = surfaces;
  open = null;
  await openPage();
  open = { id: 'old', guarded: true, purpose: 'practice' };
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  expect(await screen.findByRole('button', { name: 'Resume test' })).toBeTruthy();
  expect(screen.queryByText(/kết nối/)).toBeNull();
});

it.each([['room on', ['listening']], ['room off', []]])('409 attempt_guarded from an attempt outside the class item links to it (%s)', async (_name, surfaces) => {
  (window as any).__AVER_RUNTIME_CONFIG__.examRoomSurfaces = surfaces;
  await openPage('&class_item=ci-1&from=my-class');
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  expect(await screen.findByText('You have an unfinished attempt at this test in your own practice (1 question answered). Submit or discard it first, then start the class work.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Open that attempt' }).getAttribute('href')).toBe('/listening/test/session?id=paper-a');
  expect(screen.getByRole('link', { name: '← Back' }).getAttribute('href')).toBe('/course/assigned');
  expect(screen.queryByText(/kết nối/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('409 attempt_guarded with no attempt to be found says another attempt is open', async () => {
  open = null; queued.create = [refused(409, { reason: 'attempt_guarded' })];
  await openPage('&class_item=ci-1');
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  expect(await screen.findByText('This test is open in another attempt. Finish it first.')).toBeTruthy();
  expect(screen.getByRole('link', { name: '← Back' })).toBeTruthy();
  expect(screen.queryByText(/kết nối/)).toBeNull();
});

it('any other failure of a plain start keeps the old sentence', async () => {
  open = null; queued.create = [refused(500)];
  await openPage();
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  expect(await screen.findByText('Không thể bắt đầu bài Listening. Kiểm tra kết nối và thử lại.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
});

it('a start whose answer was lost is sent again with the same path, body and request id; replacing an attempt gets a new id', async () => {
  auth.id = '00000000-0000-4000-8000-00000000000a';
  (window as any).__AVER_RUNTIME_CONFIG__.coreOperationCorrelationEnabled = true;
  open = null; queued.create = [offline()];
  await openPage('&class_item=ci-1');
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Start test' }));
  await waitFor(() => expect(count('create')).toBe(2));
  await later();
  const creates = () => api.postWith.mock.calls.filter(([path]) => String(path).includes('/tests/paper-a/attempts'));
  expect(creates()[1]).toEqual(creates()[0]);
  expect(creates()[0].slice(0, 2)).toEqual(['/api/listening/tests/paper-a/attempts?class_item=ci-1', { renderer_affinity_protocol: 'claim-v1', purpose: 'assigned_practice', agreed_to_close: [] }]);
  const first = creates()[0][2]['X-Core-Operation-ID'];
  expect(first).toBeTruthy();
  cleanup();
  open = { id: 'old', guarded: false, purpose: 'assigned_practice', classItem: 'ci-1' };
  await openPage('&class_item=ci-1');
  await confirmNew();
  await waitFor(() => expect(creates()).toHaveLength(3));
  expect(creates()[2][2]['X-Core-Operation-ID']).toBeTruthy();
  expect(creates()[2][2]['X-Core-Operation-ID']).not.toBe(first);
});

// Item 960, point 6.
const OVERDUE = 'Đã quá hạn nộp — bài tập này không còn nhận bài.';
it.each([['room on', ['listening']], ['room off', []]])('a class item past its deadline says so and leads back to the assigned work (%s)', async (_name, surfaces) => {
  (window as any).__AVER_RUNTIME_CONFIG__.examRoomSurfaces = surfaces;
  open = null; queued.create = [refused(409, OVERDUE)];
  await openPage('&class_item=ci-1&from=my-class');
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  expect(await screen.findByText(OVERDUE)).toBeTruthy();
  expect(screen.getByRole('link', { name: '← Về Bài được giao' }).getAttribute('href')).toBe('/course/assigned');
  expect(screen.queryByText(/kết nối/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it.each([
  ['an archived class', '&class_item=ci-1', refused(409, { code: 'cohort_archived', message: 'Lớp đã lưu trữ' })],
  ['another status', '&class_item=ci-1', refused(400, 'Bài tập chưa mở hoặc đã đóng')],
  ['a page without a class item', '', refused(409, OVERDUE)],
])('%s is not told as a missed deadline', async (_name, query, reply) => {
  open = null; queued.create = [reply];
  await openPage(query);
  fireEvent.click(screen.getByRole('button', { name: 'Start test' }));
  expect(await screen.findByText('Không thể bắt đầu bài Listening. Kiểm tra kết nối và thử lại.')).toBeTruthy();
  expect(screen.queryByText(/quá hạn/)).toBeNull();
});

// The real api.js answers the abandon with a 401: the session ran out between the two requests.
it('401 at the abandon keeps the old attempt and its local copy', async () => {
  keepCopy();
  const mocked = window.api as any;
  const claim = (e: Event) => { e.preventDefault(); (window as any).__averSessionExpiredOpen = true; };
  window.addEventListener('aver:session-expired', claim);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: 'expired' }), { status: 401 })));
  Object.defineProperty(window, 'api', { configurable: true, writable: true, value: undefined });
  (0, eval)(readFileSync(resolve(process.cwd(), 'public/js/api.js'), 'utf8'));
  const real = window.api as any;
  const old = mocked.postWith;
  mocked.postWith = vi.fn((path: string, ...rest: any[]) => { if (path.endsWith('/abandon')) { calls.push('abandon'); return real.postWith(path, ...rest); } return old(path, ...rest); });
  Object.defineProperty(window, 'api', { configurable: true, value: mocked });
  try {
    await openPage(); await confirmNew(); await later(500);
    expect(copy()).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Resume test' })).toBeTruthy();
    expect(writes()).toEqual(['lease', 'abandon']);
  } finally { window.removeEventListener('aver:session-expired', claim); vi.unstubAllGlobals(); delete (window as any).__averSessionExpiredOpen; }
});
