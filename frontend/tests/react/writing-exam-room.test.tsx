// EXAMWRITE-0068 T002: the Writing exam room with the real controller and a
// fake API. Covers FR-002, FR-004, FR-005, FR-007..FR-010: no window.confirm,
// the short-essay box before the submit box, one submit, recovery question,
// and the close box that never promises a copy it could not read back.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createWritingRoomController, type RoomHost } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room-controller';
import { WritingExamRoom } from '@/app/(authed-writing)/writing/dashboard/writing-exam-room';
import { signOutDisplaced } from '@/lib/auth/displaced-sign-out';
import { resetDraftSavers, saveAllDrafts } from '@/lib/auth/draft-savers.mjs';
import { takeDisplaced } from '@/lib/auth/session-claim.mjs';
import { readWritingCopy, writeWritingCopy, writingRoomReturnHref } from '@/lib/writing-exam-room-model.mjs';
import { keepLocalDraft, readLocalDraft } from '@/lib/writing-local-draft.mjs';

const A = 'asg-1';
const ACCOUNT = 'user-1';
const base = (text: string, timer: Record<string, unknown> = { is_timed: false }) => ({
  assignment: { id: A, name: 'Bài thử', writing_prompts: { task_type: 'task2', title: 'Đề', prompt_text: 'Viết.' } },
  draft: { draft_text: text, updated_at: '2026-11-30T08:00:00Z' },
  timer,
});

let api: { patchWith: ReturnType<typeof vi.fn>; postWith: ReturnType<typeof vi.fn>; getWith: ReturnType<typeof vi.fn> };
let notices: string[];
const rooms: Array<{ dispose: () => void }> = [];

function setup(opts: { server?: string; storage?: Storage | null; data?: any; gate?: Promise<unknown>; runSpellCheck?: (text: string) => Promise<any[]>; returnHref?: string; onClosed?: (byLearner: boolean) => void; isDead?: () => boolean; reconcile?: RoomHost['reconcile'] } = {}) {
  const host: RoomHost = {
    api, accountId: ACCOUNT, isDead: opts.isDead ?? (() => false),
    preflight: async () => { await opts.gate; return ({ kind: 'ready', data: opts.data ?? base(opts.server ?? ''), timer: null }); },
    reconcile: opts.reconcile ?? (async () => null),
    refreshLists: async () => {},
    pageNotice: (_k, m) => { notices.push(m); },
    runSpellCheck: opts.runSpellCheck ?? (async () => []),
    storage: () => (opts.storage === undefined ? window.localStorage : opts.storage),
    tabStorage: () => window.sessionStorage,
    returnHref: () => opts.returnHref ?? null,
  };
  const controller = createWritingRoomController(host, A, opts.onClosed ?? (() => {}));
  render(<WritingExamRoom controller={controller} />);
  controller.start();
  rooms.push(controller);
  return controller;
}
const area = () => screen.getByRole('textbox') as HTMLTextAreaElement;
// The frame's one-tab guard grants the write right a moment after mount.
const writable = async () => { await screen.findByRole('textbox'); await waitFor(() => expect(area().readOnly).toBe(false)); };

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetDraftSavers();
  notices = [];
  api = {
    patchWith: vi.fn(async () => ({ assignment_id: A })),
    postWith: vi.fn(async () => ({ assignment_id: A, status: 'submitted' })),
    getWith: vi.fn(async () => ({})),
  };
  (window as any).WritingSubmitReceipt = {
    read: () => null,
    begin: (_a: string, _b: string, text: string) => ({ essayText: text, requestId: '11111111-1111-4111-8111-111111111111' }),
    normalizeAck: (raw: any) => (raw && raw.assignment_id === A ? { isFlagged: false } : null),
    remove: () => {},
  };
  vi.spyOn(window, 'confirm').mockImplementation(() => { throw new Error('confirm() must not be used'); });
  vi.spyOn(window, 'alert').mockImplementation(() => { throw new Error('alert() must not be used'); });
  // jsdom has no <dialog> modal API.
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
});
afterEach(() => { cleanup(); window.localStorage.clear(); rooms.splice(0).forEach((room) => room.dispose()); resetDraftSavers(); });

it('FR-004 / FR-002: counter uses the open Task target and keeps the legacy ids', async () => {
  setup();
  await writable();
  expect(document.getElementById('modal-essay-textarea')).toBe(area());
  expect(screen.getByText('0 từ · cần ít nhất 250')).toBeTruthy();
  expect(screen.getByText('Cảnh báo')).toBeTruthy();
  fireEvent.change(area(), { target: { value: 'one two three' } });
  expect(screen.getByText('3 từ · cần ít nhất 250')).toBeTruthy();
});

it('FR-005: short essay → short box → submit box → exactly one submit, no confirm()', async () => {
  setup();
  await writable();
  const essay = Array.from({ length: 100 }, (_, i) => `w${i}`).join(' ');
  fireEvent.change(area(), { target: { value: essay } });
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  const keepWriting = await screen.findByRole('button', { name: 'Viết tiếp' });
  expect(screen.getByRole('dialog', { name: /Nộp chấm khi bài mới có 100 từ\?/ })).toBeTruthy();
  expect(screen.getByText('Task này cần ít nhất 250 từ. Nộp ít hơn có thể bị trừ điểm.')).toBeTruthy();
  fireEvent.click(keepWriting);
  expect(api.postWith).not.toHaveBeenCalled();
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  fireEvent.click(await screen.findByRole('button', { name: 'Vẫn nộp chấm' }));
  expect(screen.getByText('Sau khi nộp bạn không sửa được bài.')).toBeTruthy();
  expect(api.postWith).not.toHaveBeenCalled();
  fireEvent.click(document.querySelector('[data-exam-room-submit-confirm]')!);
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
  const [path, body] = api.postWith.mock.calls[0];
  expect(path).toBe('/api/writing/my-assignments/asg-1/submit');
  expect(body.essay_text).toBe(essay);
  expect(api.postWith.mock.calls[0][3]).toEqual({ noRedirect: true });
});

// WRITING-UNDER-100-WARNING-1 (D-695): under the server's grading minimum there is one box, and it is the last.
it.each([
  ['99 words', Array.from({ length: 99 }, (_, i) => `w${i}`).join(' '), 'Bài mới có 99 từ',
    'Bài dưới 100 từ sẽ không được chấm, và nộp rồi thì không sửa được.'],
  ['101 words on screen, 99 for the server', `${Array.from({ length: 97 }, (_, i) => `w${i}`).join(' ')} city\u2014life work\u2014play`, 'Bài này dưới 100 từ',
    'Bài này dưới 100 từ theo cách đếm của máy chủ. Bài sẽ không được chấm, và nộp rồi thì không sửa được.'],
  // Past the Task minimum on screen, so only the server's count can catch it.
  ['255 words on screen, 85 for the server', Array.from({ length: 85 }, (_, i) => `a${i}\u2014b\u2014c`).join(' '), 'Bài này dưới 100 từ',
    'Bài này dưới 100 từ theo cách đếm của máy chủ. Bài sẽ không được chấm, và nộp rồi thì không sửa được.'],
])('FR-005: %s → "not graded" box; "Viết tiếp" sends nothing, "Vẫn nộp" submits at once', async (_name, essay, title, body) => {
  setup();
  await writable();
  fireEvent.change(area(), { target: { value: essay } });
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  expect(await screen.findByRole('dialog', { name: title })).toBeTruthy();
  expect(screen.getByText(body)).toBeTruthy();
  expect(screen.queryByText(/có thể bị trừ điểm/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Viết tiếp' }));
  expect(api.postWith).not.toHaveBeenCalled();
  await waitFor(() => expect(document.activeElement).toBe(area()));
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  fireEvent.click(await screen.findByRole('button', { name: 'Vẫn nộp' }));
  expect(screen.queryByText('Sau khi nộp bạn không sửa được bài.')).toBeNull();
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
  expect(api.postWith.mock.calls[0][1].essay_text).toBe(essay);
});

it('FR-005: 98 words and two lone dashes are graded, so the usual short box is shown', async () => {
  setup();
  await writable();
  fireEvent.change(area(), { target: { value: `${Array.from({ length: 98 }, (_, i) => `w${i}`).join(' ')} - -` } });
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  expect(await screen.findByRole('dialog', { name: /Nộp chấm khi bài mới có 98 từ\?/ })).toBeTruthy();
  expect(screen.queryByText(/sẽ không được chấm/)).toBeNull();
});

it('FR-005: a long enough essay skips the short box', async () => {
  setup();
  await writable();
  fireEvent.change(area(), { target: { value: Array.from({ length: 250 }, (_, i) => `w${i}`).join(' ') } });
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  await screen.findByText('Sau khi nộp bạn không sửa được bài.');
  expect(screen.queryByRole('button', { name: 'Viết tiếp' })).toBeNull();
});

it('FR-009: the server text moved on → asks, and keeps both until a choice', async () => {
  const storage = window.localStorage;
  expect(writeWritingCopy(storage, { ownerKey: ACCOUNT, assignmentId: A, text: 'local words here', baseText: 'old server' })).toBe(true);
  setup({ server: 'newer server text' });
  expect(await screen.findByText('Viết tiếp bản nháp còn trên máy này?')).toBeTruthy();
  expect(api.patchWith).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Dùng bản trên máy này' }));
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
  expect(api.patchWith.mock.calls[0][1]).toEqual({ draft_text: 'local words here', base_updated_at: '2026-11-30T08:00:00Z' });
  expect(area().value).toBe('local words here');
});

it('FR-006/FR-009: timer expired while two different texts wait for a choice → nothing submitted or deleted until the pick, then the pick is submitted', async () => {
  const copy = { ownerKey: ACCOUNT, assignmentId: A };
  expect(writeWritingCopy(window.localStorage, { ...copy, text: 'local words here', baseText: 'old server' })).toBe(true);
  const expired = { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 0, is_expired: true };
  api.postWith.mockResolvedValue({ assignment_id: A, essay_id: 'e1', status: 'submitted' });
  setup({ data: base('newer server text', expired) });
  expect(await screen.findByText('Đã hết giờ. Bạn chọn bản nào thì bản đó được nộp ngay.')).toBeTruthy();
  await new Promise((r) => setTimeout(r, 50));
  expect(api.postWith).not.toHaveBeenCalled();
  expect(readWritingCopy(window.localStorage, copy)?.text).toBe('local words here');
  fireEvent.click(screen.getByRole('button', { name: 'Dùng bản trên máy này' }));
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
  expect(api.postWith.mock.calls[0][1].essay_text).toBe('local words here');
});

it('FR-008: closing or reloading while the assignment is still loading leaves the device copy untouched', async () => {
  const copy = { ownerKey: ACCOUNT, assignmentId: A };
  expect(writeWritingCopy(window.localStorage, { ...copy, text: 'unsaved local essay', baseText: 'base' })).toBe(true);
  let release: () => void = () => {};
  const controller = setup({ server: 'base', gate: new Promise<void>((r) => { release = r; }) });
  window.dispatchEvent(new Event('pagehide'));
  expect(controller.flushCopy()).toBe(false);
  expect(readWritingCopy(window.localStorage, copy)?.text).toBe('unsaved local essay');
  expect(await controller.requestClose()).toEqual({ kind: 'closed' });
  expect(readWritingCopy(window.localStorage, copy)?.text).toBe('unsaved local essay');
  release();
});

it('FR-006: a confirmed timed submit is final; the countdown reaching zero sends no second POST', async () => {
  const timed = { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 2, is_expired: false };
  api.postWith.mockResolvedValue({ assignment_id: A, essay_id: 'e1', status: 'submitted' });
  const controller = setup({ data: base('x', timed) });
  await writable();
  fireEvent.change(area(), { target: { value: Array.from({ length: 250 }, (_, i) => `w${i}`).join(' ') } });
  await controller.submit();
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
  await new Promise((r) => setTimeout(r, 3200));
  expect(api.postWith).toHaveBeenCalledTimes(1);
});

it('FR-013/FR-009: takeover after the other tab saved newer text asks instead of uploading the older restored copy', async () => {
  expect(writeWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A, text: 'older local copy', baseText: 'base' })).toBe(true);
  // No view: this tab never holds the write right until the test grants it, like a second tab.
  const host: RoomHost = {
    api, accountId: ACCOUNT, isDead: () => false,
    preflight: async () => ({ kind: 'ready', data: base('base'), timer: null }),
    reconcile: async () => null, refreshLists: async () => {}, pageNotice: () => {}, runSpellCheck: async () => [],
    storage: () => window.localStorage,
  };
  const controller = createWritingRoomController(host, A, () => {});
  rooms.push(controller);
  controller.start();
  await waitFor(() => expect(controller.getSnapshot().phase).toBe('ready'));
  expect(controller.getText()).toBe('older local copy');
  api.getWith.mockResolvedValue({ draft: { draft_text: 'newer from other tab', updated_at: '2026-12-01T08:00:00Z' } });
  await controller.reloadFromServer();
  controller.setWriteRight(true);
  await new Promise((r) => setTimeout(r, 50));
  expect(api.patchWith).not.toHaveBeenCalled();
  expect(controller.getSnapshot().recovery?.local.text).toBe('older local copy');
  expect(controller.getSnapshot().text).toBe('newer from other tab');
  expect(readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A })?.text).toBe('older local copy');
});

function bare(data: any) {
  const host: RoomHost = {
    api, accountId: ACCOUNT, isDead: () => false,
    preflight: async () => ({ kind: 'ready', data, timer: null }),
    reconcile: async () => null, refreshLists: async () => {}, pageNotice: () => {}, runSpellCheck: async () => [],
    storage: () => window.localStorage,
  };
  const controller = createWritingRoomController(host, A, () => {});
  rooms.push(controller);
  controller.start();
  return controller;
}

it('FR-006: expired timer while offline spends no retries and resubmits once when the network returns', async () => {
  api.postWith.mockRejectedValue(new TypeError('Failed to fetch'));
  const controller = bare(base('essay text', { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 0, is_expired: true }));
  await waitFor(() => expect(controller.getSnapshot().phase).toBe('ready'));
  window.dispatchEvent(new Event('offline'));
  controller.setWriteRight(true);
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
  await new Promise((r) => setTimeout(r, 6000));
  expect(api.postWith).toHaveBeenCalledTimes(1);
  expect(controller.getSnapshot().outcome).toBe('unconfirmed');
  api.postWith.mockResolvedValue({ assignment_id: A, essay_id: 'e1', status: 'submitted' });
  window.dispatchEvent(new Event('online'));
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(controller.getSnapshot().outcome).toBe('confirmed'));
  expect(api.postWith.mock.calls[1][1].request_id).toBe(api.postWith.mock.calls[0][1].request_id);
}, 20000);

it('FR-006: a manual submit still in flight when time runs out stays locked and is retried as an automatic submit', async () => {
  let fail: (e: unknown) => void = () => {};
  api.postWith.mockImplementationOnce(() => new Promise((_res, rej) => { fail = rej; }));
  const controller = bare(base('essay text', { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 600, is_expired: false }));
  await waitFor(() => expect(controller.getSnapshot().phase).toBe('ready'));
  controller.setWriteRight(true);
  void controller.submit();
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
  void controller.expire();
  api.postWith.mockResolvedValue({ assignment_id: A, essay_id: 'e1', status: 'submitted' });
  fail(new TypeError('Failed to fetch'));
  await waitFor(() => expect(controller.getSnapshot().locked).toBe(true));
  expect(controller.getSnapshot().outcome).not.toBe('idle');
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(2), { timeout: 8000 });
}, 20000);

it('FR-006/FR-013: time runs out before takeover and the server moved on → no POST and no copy removed until the pick, then exactly one POST', async () => {
  const copy = { ownerKey: ACCOUNT, assignmentId: A };
  expect(writeWritingCopy(window.localStorage, { ...copy, text: 'older local copy', baseText: 'base' })).toBe(true);
  api.postWith.mockResolvedValue({ assignment_id: A, essay_id: 'e1', status: 'submitted' });
  const controller = bare(base('base', { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 0, is_expired: true }));
  await waitFor(() => expect(controller.getSnapshot().phase).toBe('ready'));
  await waitFor(() => expect(controller.getSnapshot().locked).toBe(true));
  api.getWith.mockResolvedValue({ draft: { draft_text: 'newer from other tab', updated_at: '2026-12-01T08:00:00Z' } });
  await controller.reloadFromServer();
  controller.setWriteRight(true);
  await new Promise((r) => setTimeout(r, 100));
  expect(controller.getSnapshot().recovery).not.toBeNull();
  expect(api.postWith).not.toHaveBeenCalled();
  expect(api.patchWith).not.toHaveBeenCalled();
  expect(readWritingCopy(window.localStorage, copy)?.text).toBe('older local copy');
  controller.chooseRecovery('local');
  await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
  expect(api.postWith.mock.calls[0][1].essay_text).toBe('older local copy');
});

it('FR-013: a failed takeover reload rejects (the guard stays stuck) and nothing is uploaded', async () => {
  expect(writeWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A, text: 'older local copy', baseText: 'base' })).toBe(true);
  const controller = bare(base('base'));
  await waitFor(() => expect(controller.getSnapshot().phase).toBe('ready'));
  api.getWith.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
  await expect(controller.reloadFromServer()).rejects.toThrow();
  await new Promise((r) => setTimeout(r, 50));
  expect(api.patchWith).not.toHaveBeenCalled();
  expect(api.postWith).not.toHaveBeenCalled();
});

it('FR-013: first write with a device copy and `draft: null` on the server is not blocked: the copy is kept and uploaded', async () => {
  expect(writeWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A, text: 'never saved text', baseText: '' })).toBe(true);
  const controller = bare({ ...base(''), draft: null });
  await waitFor(() => expect(controller.getSnapshot().phase).toBe('ready'));
  expect(controller.getText()).toBe('never saved text');
  api.getWith.mockResolvedValue({ draft: null });
  await controller.reloadFromServer();
  controller.setWriteRight(true);
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
  expect(api.patchWith.mock.calls[0][1]).toEqual({ draft_text: 'never saved text', base_updated_at: null });
  expect(controller.getSnapshot().recovery).toBeNull();
});

it('FR-009: a pending choice offers the server text read at takeover, not the one from the open', async () => {
  expect(writeWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A, text: 'older local copy', baseText: 'old server' })).toBe(true);
  const controller = bare(base('server at open'));
  await waitFor(() => expect(controller.getSnapshot().recovery).not.toBeNull());
  api.getWith.mockResolvedValue({ draft: { draft_text: 'newer server text', updated_at: '2026-12-01T08:00:00Z' } });
  await controller.reloadFromServer();
  expect(controller.getSnapshot().recovery?.server.text).toBe('newer server text');
  controller.setWriteRight(true);
  controller.chooseRecovery('server');
  expect(controller.getText()).toBe('newer server text');
});

it('FR-009: server unchanged since the copy → copy is used without asking and uploaded', async () => {
  writeWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A, text: 'typed offline', baseText: 'base' });
  api.getWith.mockResolvedValue({ draft: { draft_text: 'base' } }); // the takeover reload sees the same server text
  setup({ server: 'base' });
  await waitFor(() => expect(area().value).toBe('typed offline'));
  expect(screen.queryByText('Viết tiếp bản nháp còn trên máy này?')).toBeNull();
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
});

const tabDraft = (text: string, base: string | null, now = Date.now()) =>
  keepLocalDraft(window.sessionStorage, { accountId: ACCOUNT, assignmentId: A, text, base, now });
const tabCopy = () => readLocalDraft(window.sessionStorage, ACCOUNT, A);
const roomCopy = () => readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A });

it('a draft the old editor kept in this tab opens in the room and is uploaded', async () => {
  tabDraft('typed in the old editor', '2026-11-30T08:00:00Z');
  api.getWith.mockResolvedValue({ draft: { draft_text: 'base', updated_at: '2026-11-30T08:00:00Z' } });
  setup({ server: 'base' });
  await waitFor(() => expect(area().value).toBe('typed in the old editor'));
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
  expect(api.patchWith.mock.calls[0][1]).toEqual({ draft_text: 'typed in the old editor', base_updated_at: '2026-11-30T08:00:00Z' });
  await waitFor(() => expect(roomCopy()).toBeNull());
  expect(tabCopy()).toBeNull();
});

it('an old-editor draft typed on another server version asks, and nothing is sent before the choice', async () => {
  tabDraft('typed in the old editor', '2026-11-29T08:00:00Z');
  setup({ server: 'newer on the server' });
  await screen.findByRole('dialog', { name: 'Viết tiếp bản nháp còn trên máy này?' });
  expect(area().value).toBe('newer on the server');
  expect(api.patchWith).not.toHaveBeenCalled();
  expect(roomCopy()?.text).toBe('typed in the old editor');
});

it('when both editors left a copy, the newer is used and the other is not deleted', async () => {
  const now = Date.now();
  writeWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A, text: 'older room text', baseText: 'base', now: now - 60_000 });
  tabDraft('newer old-editor text', '2026-11-30T08:00:00Z', now - 1000);
  api.getWith.mockResolvedValue({ draft: { draft_text: 'base' } });
  setup({ server: 'base' });
  await waitFor(() => expect(area().value).toBe('newer old-editor text'));
  expect(tabCopy()?.text).toBe('older room text');
});

it('an old-editor draft stays where it is when this device cannot keep the room copy', async () => {
  tabDraft('typed in the old editor', null);
  setup({ server: 'base', storage: null });
  await screen.findByRole('dialog', { name: 'Viết tiếp bản nháp còn trên máy này?' });
  expect(tabCopy()?.text).toBe('typed in the old editor');
});

it('FR-010: saved → closes at once; unsaved with a readable copy → keep button; unwritable copy → only stay', async () => {
  api.patchWith.mockRejectedValue(Object.assign(new Error('net'), { status: 500 }));
  const c = setup();
  await writable();
  fireEvent.change(area(), { target: { value: 'unsaved words' } });
  fireEvent.click(document.getElementById('modal-close')!);
  // The PATCH retries with backoff; the close flow waits for it, so wait until the dialog is actually open (showModal ran).
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'Bài còn phần chưa lưu' })).toBeTruthy(), { timeout: 20000 });
  expect(screen.getByRole('button', { name: 'Đóng, giữ bản trên máy này' })).toBeTruthy();
  expect(screen.getByText('Bản trên máy này chỉ mở lại được trên trình duyệt này.')).toBeTruthy();
  c.dispose();
}, 30000);

it('FR-010: no copy could be written → no keep button, says what is lost', async () => {
  api.patchWith.mockRejectedValue(Object.assign(new Error('net'), { status: 500 }));
  const c = setup({ storage: null });
  await writable();
  fireEvent.change(area(), { target: { value: 'unsaved words' } });
  fireEvent.click(document.getElementById('modal-close')!);
  await waitFor(() => expect(screen.getByRole('dialog', { name: 'Bài còn phần chưa lưu' })).toBeTruthy(), { timeout: 20000 });
  expect(screen.queryByRole('button', { name: 'Đóng, giữ bản trên máy này' })).toBeNull();
  expect(screen.getByText(/chưa được lưu ở đâu cả/)).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Thử lưu lại' }).length).toBeGreaterThan(0);
  c.dispose();
}, 30000);

it('FR-007: typing during a running save sends only one PATCH at a time', async () => {
  const releases: Array<() => void> = [];
  api.patchWith.mockImplementation(() => new Promise((resolve) => { releases.push(() => resolve({ assignment_id: A })); }));
  const c = setup();
  await writable();
  fireEvent.change(area(), { target: { value: 'one' } });
  act(() => c.saveNow());
  fireEvent.change(area(), { target: { value: 'one two' } });
  act(() => c.saveNow());
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(1));
  await act(async () => { releases[0](); });
  await waitFor(() => expect(api.patchWith).toHaveBeenCalledTimes(2));
  expect(api.patchWith.mock.calls[1][1]).toEqual({ draft_text: 'one two', base_updated_at: '2026-11-30T08:00:00Z' });
  await act(async () => { releases[1](); });
});

it('FR-008 / FR-011 / ENROLL-0060: registered draft saver flushes last keystrokes inside 1s coalesce window before displaced redirect', async () => {
  const scope = { ownerKey: ACCOUNT, assignmentId: A };
  const c = setup({ server: 'First para.' });
  await writable();

  // Type and immediately displace before the 1s coalesce timer or 3s autosave fires.
  fireEvent.change(area(), { target: { value: 'First para. Final words inside 1s window.' } });
  expect(readWritingCopy(window.localStorage, scope)).toBeNull();

  let copiedAtRedirect: ReturnType<typeof readWritingCopy> = null;
  let memoAtRedirect: ReturnType<typeof takeDisplaced> | null = null;
  const navigate = vi.fn(() => {
    copiedAtRedirect = readWritingCopy(window.localStorage, scope);
    memoAtRedirect = takeDisplaced(window);
  });

  await signOutDisplaced({
    client: { auth: { signOut: vi.fn(async () => undefined) } },
    email: 'learner@example.com',
    displacedAt: '2026-12-06T00:00:00Z',
    navigate,
  });

  expect(navigate).toHaveBeenCalledWith('/login?notice=displaced');
  expect(copiedAtRedirect).toMatchObject({
    text: 'First para. Final words inside 1s window.',
    baseText: 'First para.',
    ownerKey: ACCOUNT,
    attemptKey: A,
  });
  expect(memoAtRedirect).toMatchObject({ email: 'learner@example.com', draftsSaved: true });

  // Closing/disposing the room unregisters its saver cleanly.
  c.dispose();
  expect(await saveAllDrafts()).toBe(0);
});

it('FR-008 / FR-011: registered draft saver returns 0 and leaves storage untouched when clean, read-only, pending recovery, confirmed, or storage refuses writes', async () => {
  const scope = { ownerKey: ACCOUNT, assignmentId: A };

  // 1) Clean room (no unsaved edits): does not write a redundant copy or claim saved.
  const cleanRoom = setup({ server: 'Saved on server.' });
  await writable();
  expect(await saveAllDrafts()).toBe(0);
  expect(readWritingCopy(window.localStorage, scope)).toBeNull();
  cleanRoom.dispose();

  // 2) Pending recovery choice: does not overwrite the unchosen local copy.
  expect(writeWritingCopy(window.localStorage, { ...scope, text: 'older local copy', baseText: 'old server' })).toBe(true);
  const recoveryRoom = setup({ server: 'newer server text' });
  await screen.findByText('Viết tiếp bản nháp còn trên máy này?');
  expect(await saveAllDrafts()).toBe(0);
  expect(readWritingCopy(window.localStorage, scope)?.text).toBe('older local copy');
  recoveryRoom.dispose();
  window.localStorage.clear();

  // 3) Read-only archived room: stays silent.
  const archivedHost: RoomHost = {
    api, accountId: ACCOUNT, isDead: () => false,
    preflight: async () => ({ kind: 'archived', data: base('Archived essay.') }),
    reconcile: async () => null, refreshLists: async () => {}, pageNotice: () => {}, runSpellCheck: async () => [],
    storage: () => window.localStorage,
  };
  const archivedRoom = createWritingRoomController(archivedHost, A, () => {});
  rooms.push(archivedRoom);
  archivedRoom.start();
  await waitFor(() => expect(archivedRoom.getSnapshot().phase).toBe('ready'));
  expect(await saveAllDrafts()).toBe(0);
  expect(readWritingCopy(window.localStorage, scope)).toBeNull();
  archivedRoom.dispose();

  // 4) Timed room after confirmed submit: does not recreate a cleared local copy.
  const timed = { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 600, is_expired: false };
  const timedRoom = bare(base('Initial.', timed));
  await waitFor(() => expect(timedRoom.getSnapshot().phase).toBe('ready'));
  timedRoom.setWriteRight(true);
  timedRoom.setText('Final submitted essay.');
  await timedRoom.submit();
  await waitFor(() => expect(timedRoom.getSnapshot().outcome).toBe('confirmed'));
  expect(await saveAllDrafts()).toBe(0);
  expect(readWritingCopy(window.localStorage, scope)).toBeNull();
  timedRoom.dispose();

  // 5) Unwritable storage when dirty: reports 0 saved rather than claiming success.
  const noStorageRoom = setup({ server: 'Base.', storage: null });
  await writable();
  fireEvent.change(area(), { target: { value: 'Base. Unsaved edit.' } });
  expect(await saveAllDrafts()).toBe(0);
  noStorageRoom.dispose();
});

const softBase = (text: string, allowSoftCheck: boolean, taskType: 'task1_academic' | 'task2' = 'task2') => ({
  assignment: {
    id: A,
    name: 'Bài thử',
    allow_soft_check: allowSoftCheck,
    writing_prompts: { task_type: taskType, title: 'Đề', prompt_text: 'Viết.' },
  },
  draft: { draft_text: text, updated_at: '2026-11-30T08:00:00Z' },
  timer: { is_timed: false },
});

it('D-125: allowSoftCheck long single-paragraph essay opens structure box with neutral self-check -> Vẫn nộp chấm -> confirm -> 1 submit and 1 spell check', async () => {
  const spellSpy = vi.fn(async () => []);
  const postSpy = vi.fn(async () => ({}));
  (window as any).api = { postWith: postSpy };
  try {
    setup({ data: softBase('', true), runSpellCheck: spellSpy });
    await writable();
    const longOnePara = Array.from({ length: 250 }, (_, i) => `word${i}`).join(' ');
    fireEvent.change(area(), { target: { value: longOnePara } });
    fireEvent.click(document.getElementById('modal-btn-submit')!);

    expect(await screen.findByRole('dialog', { name: 'Soát nhanh bố cục trước khi nộp' })).toBeTruthy();
    expect(screen.getByText(/Bài có 1 đoạn/)).toBeTruthy();
    expect(screen.getByText(/Tự kiểm kết bài:/)).toBeTruthy();
    expect(screen.queryByText(/Chưa thấy/)).toBeNull();
    expect(spellSpy).toHaveBeenCalledTimes(1);
    expect(postSpy).toHaveBeenCalledWith(
      '/api/analytics/events',
      expect.objectContaining({ event_name: 'exam_room_structure_hint' }),
      undefined,
      { noRedirect: true },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Vẫn nộp chấm' }));
    expect(await screen.findByText('Sau khi nộp bạn không sửa được bài.')).toBeTruthy();
    expect(spellSpy).toHaveBeenCalledTimes(1);
    expect(api.postWith).not.toHaveBeenCalled();

    fireEvent.click(document.querySelector('[data-exam-room-submit-confirm]')!);
    await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
    expect(spellSpy).toHaveBeenCalledTimes(1);
  } finally {
    delete (window as any).api;
  }
});

it('D-125: Sửa tiếp returns to editor, short essay skips structure box, and allowSoftCheck=false skips structure box and self-check', async () => {
  setup({ data: softBase('', true) });
  await writable();
  const longOnePara = Array.from({ length: 250 }, (_, i) => `w${i}`).join(' ');
  fireEvent.change(area(), { target: { value: longOnePara } });
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  expect(await screen.findByRole('dialog', { name: 'Soát nhanh bố cục trước khi nộp' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Sửa tiếp' }));
  await waitFor(() => expect(screen.queryByText('Soát nhanh bố cục trước khi nộp')).toBeNull());

  // Short 1-paragraph essay shows only short box, never structure box.
  fireEvent.change(area(), { target: { value: Array.from({ length: 120 }, (_, i) => `w${i}`).join(' ') } });
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  expect(await screen.findByRole('dialog', { name: /Nộp chấm khi bài mới có 120 từ\?/ })).toBeTruthy();
  expect(screen.queryByText('Soát nhanh bố cục trước khi nộp')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Vẫn nộp chấm' }));
  expect(await screen.findByText('Sau khi nộp bạn không sửa được bài.')).toBeTruthy();
  expect(screen.queryByText('Soát nhanh bố cục trước khi nộp')).toBeNull();

  cleanup();
  rooms.splice(0).forEach((room) => room.dispose());

  // allowSoftCheck = false skips structure box and neutral self-check even on 1-paragraph 250-word essay.
  setup({ data: softBase(longOnePara, false) });
  await writable();
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  await screen.findByText('Sau khi nộp bạn không sửa được bài.');
  expect(screen.queryByText('Soát nhanh bố cục trước khi nộp')).toBeNull();
  expect(document.querySelector('[data-exam-room-self-check]')).toBeNull();
});

it('D-125 paired fixtures: Task 1 Academic & Task 2 treat essays with and without template keywords symmetrically with neutral self-check and allow bypass', async () => {
  const padWords = (prefix: string, count: number) =>
    `${prefix} ${Array.from({ length: count }, (_, i) => `item${i}`).join(' ')}.`;

  const task1StrongNoKeyword = [
    'The bar chart compares transport choices in four cities between 2010 and 2020.',
    'Across the period, rail journeys expanded markedly while private vehicle usage fell in every city.',
    padWords('In detail, commuter rail rose steadily from twenty percent to forty percent', 140),
  ].join('\n');
  const task1WeakWithKeyword = [
    'Overall, the chart displays various figures across years.',
    padWords('Number one was ten and number two was twenty', 150),
  ].join('\n');

  for (const essay of [task1StrongNoKeyword, task1WeakWithKeyword]) {
    setup({ data: softBase(essay, true, 'task1_academic') });
    await writable();
    fireEvent.click(document.getElementById('modal-btn-submit')!);
    expect(await screen.findByText('Sau khi nộp bạn không sửa được bài.')).toBeTruthy();
    expect(screen.queryByText('Soát nhanh bố cục trước khi nộp')).toBeNull();
    expect(screen.getByText(/Tự kiểm tổng quan \(overview\):/)).toBeTruthy();
    expect(screen.queryByText(/Chưa thấy/)).toBeNull();
    fireEvent.click(document.querySelector('[data-exam-room-submit-confirm]')!);
    await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
    api.postWith.mockClear();
    cleanup();
    rooms.splice(0).forEach((room) => room.dispose());
  }

  const task2StrongNoKeyword = [
    padWords('Cities face rising pressure on commuter networks', 65),
    padWords('Expanding rail capacity eases highway congestion', 65),
    padWords('Cleaner transit also lowers urban emissions', 65),
    padWords('While road widening helps briefly, sustained rail investment determines mobility', 65),
  ].join('\n\n');
  const task2WeakWithKeyword = [
    padWords('Transport is discussed by many people today', 65),
    padWords('Buses and trains carry passengers each day', 65),
    padWords('Some citizens drive cars to work', 65),
    padWords('In conclusion, transport has many aspects in modern society', 65),
  ].join('\n\n');

  for (const essay of [task2StrongNoKeyword, task2WeakWithKeyword]) {
    setup({ data: softBase(essay, true, 'task2') });
    await writable();
    fireEvent.click(document.getElementById('modal-btn-submit')!);
    expect(await screen.findByText('Sau khi nộp bạn không sửa được bài.')).toBeTruthy();
    expect(screen.queryByText('Soát nhanh bố cục trước khi nộp')).toBeNull();
    expect(screen.getByText(/Tự kiểm kết bài:/)).toBeTruthy();
    expect(screen.queryByText(/Chưa thấy/)).toBeNull();
    fireEvent.click(document.querySelector('[data-exam-room-submit-confirm]')!);
    await waitFor(() => expect(api.postWith).toHaveBeenCalledTimes(1));
    api.postWith.mockClear();
    cleanup();
    rooms.splice(0).forEach((room) => room.dispose());
  }
});

it('WR-T1-MAP-WIKI-1 (#157): shows Task 1 grammar links only for untimed task1_academic assignments', async () => {
  const cases = [
    { taskType: 'task1_academic', isTimed: false, visible: true },
    { taskType: 'task1_academic', isTimed: true, visible: false },
    { taskType: 'task2', isTimed: false, visible: false },
    { taskType: 'task1_general', isTimed: false, visible: false },
  ];
  for (const c of cases) {
    setup({
      data: {
        assignment: {
          id: A,
          name: 'Bài thử',
          writing_prompts: { task_type: c.taskType, title: 'Đề', prompt_text: 'Viết.' },
        },
        draft: { draft_text: '', updated_at: '2026-11-30T08:00:00Z' },
        timer: c.isTimed
          ? { is_timed: true, time_limit_minutes: 20, time_remaining_seconds: 900, is_expired: false }
          : { is_timed: false },
      },
    });
    await writable();
    const block = screen.queryByLabelText('Ngôn ngữ cho Task 1');
    if (c.visible) {
      expect(block).toBeTruthy();
      const hrefs = Array.from(block!.querySelectorAll('a')).map((a) => a.getAttribute('href'));
      expect(hrefs).toEqual([
        '/grammar/grammar-for-writing/grammar-in-task1',
        '/grammar/grammar-for-writing/task1-trend-grammar',
        '/grammar/grammar-for-writing/task1-map-grammar',
      ]);
      for (const a of Array.from(block!.querySelectorAll('a'))) {
        expect(a.getAttribute('target')).toBe('_blank');
      }
    } else {
      expect(block).toBeNull();
    }
    cleanup();
    rooms.splice(0).forEach((room) => room.dispose());
  }
});

// Item 551: with the new learner UI on, the page under the room is the old one.
it('551: the way back is the class screens when the page was opened from there, else Writing', () => {
  const origin = 'https://app.test';
  expect(writingRoomReturnHref(origin + '/course/assigned?tab=1', origin)).toBe('/course/assigned');
  expect(writingRoomReturnHref(origin + '/course', origin)).toBe('/course/assigned');
  expect(writingRoomReturnHref(origin + '/courses', origin)).toBe('/writing/dashboard');
  expect(writingRoomReturnHref(origin + '/home', origin)).toBe('/writing/dashboard');
  expect(writingRoomReturnHref('https://other.test/course/assigned', origin)).toBe('/writing/dashboard');
  expect(writingRoomReturnHref('', origin)).toBe('/writing/dashboard');
});

it('551: a submit is confirmed inside the room, and its own close then leaves', async () => {
  const onClosed = vi.fn();
  const controller = setup({ server: 'Bài đã viết xong.', returnHref: '/course/assigned', onClosed });
  await writable();
  await act(async () => { await controller.submit(); });
  expect(onClosed).not.toHaveBeenCalled();
  expect(document.querySelector('[data-outcome="confirmed"]')?.textContent).toContain('đã được lưu và nộp');
  expect(document.body.textContent).toContain('Giáo viên sẽ duyệt và trả bài');
  expect(area().readOnly).toBe(true);
  fireEvent.click(document.getElementById('modal-close')!);
  await waitFor(() => expect(onClosed).toHaveBeenCalledWith(true));
  expect(api.postWith).toHaveBeenCalledTimes(1);
});

it('551: a flagged essay still closes the room onto the page that carries the warning', async () => {
  (window as any).WritingSubmitReceipt.normalizeAck = () => ({ isFlagged: true, message: 'Bài bị đánh dấu.' });
  const onClosed = vi.fn();
  const controller = setup({ server: 'Bài đã viết xong.', returnHref: '/course/assigned', onClosed });
  await writable();
  await act(async () => { await controller.submit(); });
  expect(onClosed).toHaveBeenCalledWith(false);
  expect(notices.join(' ')).toContain('Bài bị đánh dấu.');
});

it.each([['a new screen to go to', '/course/assigned'], ['no new screen', undefined]])(
  '503: a flagged timed essay says so inside the room (%s)', async (_name, returnHref) => {
    (window as any).WritingSubmitReceipt.normalizeAck = () => ({ isFlagged: true, message: 'Bài bị đánh dấu.' });
    const timed = { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 600, is_expired: false };
    const onClosed = vi.fn();
    const controller = setup({ data: base('Bài viết ngắn.', timed), returnHref, onClosed });
    await writable();
    await act(async () => { await controller.submit(); });
    expect(onClosed).not.toHaveBeenCalled();
    const text = 'Bài bị đánh dấu. Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.';
    const box = await screen.findByRole('dialog', { name: 'Bài đã nộp nhưng không được chấm' });
    expect(box.textContent).toContain(text);
    fireEvent.click(screen.getByRole('button', { name: 'Đã hiểu' }));
    expect(screen.queryByRole('button', { name: 'Đã hiểu' })).toBeNull();
    expect(document.getElementById('submit-modal')!.textContent).toContain(text);
    expect(notices.join(' ')).toContain('Bài bị đánh dấu.');
  });

it('503: an earlier warning does not turn a normal timed submit into "not marked"', async () => {
  (window as any).WritingSubmitReceipt.begin = () => ({ essayText: 'Bản nộp lần trước.', requestId: '11111111-1111-4111-8111-111111111111' });
  const timed = { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 600, is_expired: false };
  const controller = setup({ data: base('Bài viết đủ.', timed) });
  await writable();
  await act(async () => { await controller.submit(); });
  expect(controller.getSnapshot()).toMatchObject({ outcome: 'confirmed', notice: null });
  expect(screen.queryByRole('button', { name: 'Đã hiểu' })).toBeNull();
});

it('503: a flagged essay found by reconciling is not reported as a plain success', async () => {
  const timed = { is_timed: true, time_limit_minutes: 40, time_remaining_seconds: 600, is_expired: false };
  api.postWith.mockRejectedValue(new Error('network'));
  const controller = setup({ data: base('Bài viết ngắn.', timed), reconcile: async () => ({ isFlagged: true, message: 'Bài bị đánh dấu.' }) });
  await writable();
  await act(async () => { await controller.submit(); });
  expect(document.getElementById('submit-modal')!.textContent).toContain('Bài bị đánh dấu.');
  expect(notices.join(' ')).not.toContain('nộp thành công');
});

it('551: without a new screen the submit closes the room as before', async () => {
  const onClosed = vi.fn();
  const controller = setup({ server: 'Bài đã viết xong.', onClosed });
  await writable();
  await act(async () => { await controller.submit(); });
  expect(onClosed).toHaveBeenCalledWith(false);
});

it('551: Back out of the page right after typing keeps that text on this machine', async () => {
  let pageGone = false;
  const controller = setup({ server: 'Bản đã lưu.', isDead: () => pageGone });
  await writable();
  fireEvent.change(area(), { target: { value: 'Bản đã lưu. Chữ vừa gõ.' } });
  pageGone = true;
  controller.dispose();
  expect(readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A })?.text).toBe('Bản đã lưu. Chữ vừa gõ.');
});

// WRITING-ROOM-DRAFT-REVISION-1 (item 745): the fake server keeps one draft and
// applies a save only over the revision it names, as PATCH /draft does
// (backend/tests/test_writing_draft_revision.py).
describe('745: a draft save names the revision it is written over', () => {
  const FIRST = '2026-12-23T10:00:00.123456+00:00';
  const refusal = (code: string | null, detail: unknown) => Object.assign(new Error('refused'), { status: 409, code, detail });

  function server(start: { text: string; updated_at: string } | null) {
    let count = 0;
    const db = { draft: start, moves: 0 };
    const move = () => { count += 1; return `2026-12-23T11:00:00.${String(count).padStart(6, '0')}+00:00`; };
    const save = (body: any) => {
      // Another writer got in between the read and this save.
      if (db.moves > 0) { db.moves -= 1; db.draft = { text: db.draft?.text ?? '', updated_at: move() }; }
      if ((db.draft?.updated_at ?? null) !== body.base_updated_at) {
        const updated_at = db.draft?.updated_at ?? null;
        throw refusal('draft_changed', { code: 'draft_changed', updated_at });
      }
      db.draft = { text: body.draft_text, updated_at: move() };
      return { assignment_id: A, updated_at: db.draft.updated_at };
    };
    return { db, save };
  }
  async function room(draft: { text: string; updated_at: string } | null) {
    const controller = bare({
      assignment: { id: A, name: 'Bài thử', writing_prompts: { task_type: 'task2' } },
      draft: draft && { draft_text: draft.text, updated_at: draft.updated_at }, timer: { is_timed: false },
    });
    await vi.waitFor(() => expect(controller.getSnapshot().phase).toBe('ready'));
    controller.setWriteRight(true);
    return controller;
  }
  afterEach(() => { vi.useRealTimers(); });

  it('an older save the server finishes late cannot replace the newer text', async () => {
    vi.useFakeTimers();
    const start = { text: 'one', updated_at: FIRST };
    const { db, save } = server(start);
    const controller = await room(start);
    api.patchWith.mockImplementationOnce(async () => { throw new Error('connection lost'); });
    api.patchWith.mockImplementation(async (_path: string, body: any) => save(body));
    controller.setText('one two');
    controller.saveNow();
    await vi.advanceTimersByTimeAsync(10);
    const older = api.patchWith.mock.calls[0][1];
    expect(older).toEqual({ draft_text: 'one two', base_updated_at: FIRST });
    controller.setText('one two three');
    controller.saveNow();
    await vi.advanceTimersByTimeAsync(10);
    expect(db.draft?.text).toBe('one two three');
    expect(() => save(older)).toThrow('refused');
    expect(db.draft?.text).toBe('one two three');
    expect(controller.isDirty()).toBe(false);
  });

  it('with no draft yet the first save says so, and the next one follows the revision it got', async () => {
    const { db, save } = server(null);
    api.patchWith.mockImplementation(async (_path: string, body: any) => save(body));
    const controller = await room(null);
    for (const value of ['one', 'one two']) {
      controller.setText(value);
      controller.saveNow();
      await vi.waitFor(() => expect(controller.isDirty()).toBe(false));
    }
    expect(api.patchWith).toHaveBeenCalledTimes(2);
    expect(api.patchWith.mock.calls[0][1].base_updated_at).toBeNull();
    expect(db.draft?.text).toBe('one two');
  });

  it('after a reload from the server the save is written over the draft just read', async () => {
    const start = { text: 'one', updated_at: FIRST };
    const { db, save } = server(start);
    api.patchWith.mockImplementation(async (_path: string, body: any) => save(body));
    const controller = await room(start);
    db.draft = { text: 'from the other tab', updated_at: '2026-12-23T10:30:00.000001+00:00' };
    api.getWith.mockResolvedValue({ draft: { draft_text: db.draft.text, updated_at: db.draft.updated_at } });
    await controller.reloadFromServer();
    controller.setText('from the other tab, continued');
    controller.saveNow();
    await vi.waitFor(() => expect(controller.isDirty()).toBe(false));
    expect(api.patchWith).toHaveBeenCalledTimes(1);
    expect(db.draft?.text).toBe('from the other tab, continued');
  });

  it('a revision moved by a paste log is followed without a word', async () => {
    const start = { text: 'one', updated_at: FIRST };
    const { db, save } = server(start);
    api.patchWith.mockImplementation(async (_path: string, body: any) => save(body));
    const controller = await room(start);
    db.moves = 1;
    controller.setText('one two');
    controller.saveNow();
    await vi.waitFor(() => expect(controller.isDirty()).toBe(false));
    expect(db.draft?.text).toBe('one two');
    expect(controller.getSnapshot().notice).toBeNull();
  });

  it('when the revision never holds still, the save is only not done yet: it is tried again and the text stays on this device', async () => {
    vi.useFakeTimers();
    const start = { text: 'one', updated_at: FIRST };
    const { db, save } = server(start);
    api.patchWith.mockImplementation(async (_path: string, body: any) => save(body));
    const controller = await room(start);
    db.moves = 4;
    controller.setText('one two');
    controller.saveNow();
    await vi.advanceTimersByTimeAsync(10);
    expect(api.patchWith).toHaveBeenCalledTimes(4);
    expect(controller.getSnapshot().save).toBe('retrying');
    expect(controller.getSnapshot().notice).toBeNull();
    expect(controller.flushCopy()).toBe(true);
    expect(readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A })?.text).toBe('one two');
    await vi.advanceTimersByTimeAsync(3000);
    expect(db.draft?.text).toBe('one two');
    expect(controller.isDirty()).toBe(false);
  });

  // WR-ROOM-SAVE-TIMEOUT-1 (item 758): as fetch does, the request ends only when it is answered or aborted.
  describe('758: a save that never gets an answer', () => {
    const start = { text: 'one', updated_at: FIRST };
    const hang = (reply?: unknown, answerAfter?: number) => async (_path: string, _body: any, _headers: unknown, options: any) => {
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        if (answerAfter) setTimeout(() => resolve(reply), answerAfter);
      });
    };
    async function typing(first: ReturnType<typeof hang>) {
      vi.useFakeTimers();
      const { db, save } = server(start);
      api.patchWith.mockImplementation(async (_path: string, body: any) => save(body));
      api.patchWith.mockImplementationOnce(first);
      const controller = await room(start);
      controller.setText('one two');
      controller.saveNow();
      await vi.advanceTimersByTimeAsync(10);
      return { db, save, controller };
    }

    it('is given up on after 30 seconds, and the next one carries the newest text', async () => {
      const { db, controller } = await typing(hang());
      controller.setText('one two three');
      await vi.advanceTimersByTimeAsync(29_000);
      expect(api.patchWith).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(controller.getSnapshot().save).toBe('retrying');
      await vi.advanceTimersByTimeAsync(2000);
      expect(db.draft?.text).toBe('one two three');
      expect(controller.isDirty()).toBe(false);
    });

    it('does not hold the room open: closing answers "not saved", with the text kept on this device', async () => {
      const { controller } = await typing(hang());
      api.patchWith.mockImplementation(hang());
      const closing = controller.requestClose();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await closing).toMatchObject({ kind: 'unsaved', copyKept: true });
      expect(readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A })?.text).toBe('one two');
      const flushing = controller.flush();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await flushing).toEqual({ secured: true, unsaved: 1 });
      expect(controller.closeKeepingCopy()).toBe(true);
    });

    it('may have reached the server: the next one goes over it, without a choice to make or a locked room', async () => {
      const { db, save, controller } = await typing(hang());
      save(api.patchWith.mock.calls[0][1]);
      controller.setText('one two three');
      await vi.advanceTimersByTimeAsync(32_010);
      expect(db.draft?.text).toBe('one two three');
      expect(controller.isDirty()).toBe(false);
      expect(controller.getSnapshot()).toMatchObject({ recovery: null, notice: null, locked: false, save: 'saved' });
    });

    it('an answer at second 29 still counts as saved', async () => {
      const { controller } = await typing(hang({ assignment_id: A, updated_at: FIRST }, 28_900));
      await vi.advanceTimersByTimeAsync(29_000);
      expect(controller.getSnapshot().save).toBe('saved');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(api.patchWith).toHaveBeenCalledTimes(1);
    });
  });

  it('a 409 because the assignment was handed in elsewhere still stops the saving and says so', async () => {
    vi.useFakeTimers();
    api.patchWith.mockImplementation(async () => { throw refusal(null, 'Bài đã nộp.'); });
    const controller = await room({ text: 'one', updated_at: FIRST });
    controller.setText('one two');
    controller.saveNow();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(api.patchWith).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().notice?.text).toContain('Bài đã đổi trạng thái hoặc đã được nộp ở nơi khác.');
  });
});

// Item 844: the frame's one-tab guard needs a moment, and that is not "another tab has it".
describe('the submit reason while the one-tab guard decides', () => {
  const OTHER_TAB = 'Bài này đang mở ở tab khác';
  const submit = () => screen.getByRole('button', { name: 'Nộp chấm' }) as HTMLButtonElement;
  /** Web Locks where another tab holds the lock at first; a queued request is granted once it lets go. */
  function stubLocks(heldElsewhere: boolean) {
    const request = vi.fn((_name: string, opts: { ifAvailable?: boolean }, cb: (lock: unknown) => unknown) => {
      if (heldElsewhere && opts?.ifAvailable) return Promise.resolve(cb(null));
      cb({ name: 'lock' });
      return new Promise(() => {});
    });
    vi.stubGlobal('navigator', { ...navigator, onLine: true, locks: { request } });
  }
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('one tab, a slow start: locked with no other-tab claim, then "Đang mở bài…" after three seconds', async () => {
    vi.useFakeTimers();
    stubLocks(false);
    let loaded = (_: unknown) => {};
    api.getWith.mockImplementation(() => new Promise((resolve) => { loaded = resolve; }));
    let open = (_: unknown) => {};
    setup({ server: 'bài', gate: new Promise((resolve) => { open = resolve; }) });
    // A slow assignment is not a slow guard: its time does not count.
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    await act(async () => { open(null); await vi.advanceTimersByTimeAsync(2900); });
    expect(submit().disabled).toBe(true);
    expect(screen.queryByText(OTHER_TAB)).toBeNull();
    expect(screen.queryByText('Đang mở bài…')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByText('Đang mở bài…').id).toBe(submit().getAttribute('aria-describedby'));
    expect(submit().disabled).toBe(true);
    await act(async () => { loaded({ draft: { draft_text: 'bài', updated_at: '2026-11-30T08:00:00Z' } }); await vi.advanceTimersByTimeAsync(0); });
    expect(screen.queryByText('Đang mở bài…')).toBeNull();
    expect(submit().disabled).toBe(false);
  });

  it('a second tab does say so, until it takes the right over', async () => {
    stubLocks(true);
    api.getWith.mockResolvedValue({ draft: { draft_text: 'bài', updated_at: '2026-11-30T08:00:00Z' } });
    setup({ server: 'bài' });
    expect(await screen.findByText(OTHER_TAB)).toBeTruthy();
    expect(submit().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /tab này/ }));
    await waitFor(() => expect(submit().disabled).toBe(false));
    expect(screen.queryByText(OTHER_TAB)).toBeNull();
  });
});

describe('1119: a confirmed essay is never reported as unsaved', () => {
  const timed = (seconds: number) => ({ is_timed: true, time_limit_minutes: 40, time_remaining_seconds: seconds, is_expired: false });
  const unsavedWords = () => /Chưa lưu được/.test(document.body.textContent || '');
  const settle = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
  const saved = () => readWritingCopy(window.localStorage, { ownerKey: ACCOUNT, assignmentId: A });
  const fail503 = () => Object.assign(new Error('x'), { status: 503 });

  async function typeWithSavesFailing() {
    api.patchWith.mockRejectedValue(fail503());
    const controller = setup({ data: base('Bài cũ.', timed(600)) });
    await writable();
    fireEvent.change(area(), { target: { value: 'Bài vừa sửa.' } });
    await act(async () => { controller.saveNow(); });
    await waitFor(() => expect(unsavedWords()).toBe(true));
    return controller;
  }
  async function submitAfterFailedSave() {
    const controller = await typeWithSavesFailing();
    await act(async () => { await controller.submit(); });
    await waitFor(() => expect(controller.getSnapshot().outcome).toBe('confirmed'));
    return controller;
  }

  it('the warning of an earlier failed save goes away', async () => {
    const controller = await submitAfterFailedSave();
    await settle(300);
    expect(controller.getSnapshot().save).toBe('idle');
    expect(unsavedWords()).toBe(false);
  });

  it('it does not come back when the network blinks', async () => {
    const controller = await submitAfterFailedSave();
    const calls = api.patchWith.mock.calls.length;
    await act(async () => { window.dispatchEvent(new Event('offline')); });
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await settle(300);
    expect(controller.getSnapshot().save).toBe('idle');
    expect(unsavedWords()).toBe(false);
    expect(api.patchWith.mock.calls.length).toBe(calls);
  });

  it('leaving the page keeps no copy of it', async () => {
    await submitAfterFailedSave();
    expect(saved()).toBeNull();
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(saved()).toBeNull();
  });

  it.each([['fails', true], ['succeeds', false]])('a save still on its way when time ran out %s after the confirm: nothing shown', async (_name, fails) => {
    let answer: () => void = () => {};
    api.patchWith.mockImplementation(() => new Promise((resolve, reject) => {
      answer = () => { if (fails) reject(fail503()); else resolve({ assignment_id: A }); };
    }));
    const controller = setup({ data: base('Bài cũ.', timed(2)) });
    await writable();
    fireEvent.change(area(), { target: { value: 'Bài vừa sửa.' } });
    await act(async () => { controller.saveNow(); });
    await waitFor(() => expect(controller.getSnapshot().outcome).toBe('confirmed'), { timeout: 8000 });
    await act(async () => { answer(); });
    await settle(300);
    expect(document.body.textContent).not.toMatch(/Đang lưu|Chưa lưu được/);
  }, 15000);

  it('an essay the server has not confirmed keeps the warning, the retry and the copy', async () => {
    api.postWith.mockRejectedValue(new Error('network'));
    const controller = await typeWithSavesFailing();
    await act(async () => { await controller.submit(); });
    expect(controller.getSnapshot().outcome).not.toBe('confirmed');
    const calls = api.patchWith.mock.calls.length;
    await act(async () => { window.dispatchEvent(new Event('online')); });
    await waitFor(() => expect(api.patchWith.mock.calls.length).toBeGreaterThan(calls));
    await waitFor(() => expect(unsavedWords()).toBe(true));
    await act(async () => { window.dispatchEvent(new Event('pagehide')); });
    expect(saved()?.text).toBe('Bài vừa sửa.');
  });
});
