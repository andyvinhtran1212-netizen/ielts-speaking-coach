// PROGRAMME-FORM-ROOM-TAB-SUBMIT-1 (item 1028): the attempt closed on the server while a tab
// still shows its form, and leaving a text box that has nothing new to save.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProgrammeFormRunner } from '@/app/(authed-listening-player)/listening/programmes/form/[testId]/programme-form-runner';
import { localCopyKey, readLocalCopy, writeLocalCopy } from '@/lib/exam-room/local-copy.mjs';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'learner-1' } as { id: string } | null }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-font' }));

const SUBMITTED = 'Bài này đã được nộp ở một thẻ khác.';
const EXPIRED = 'Lượt làm chỉ mở trong 24 giờ kể từ lúc bắt đầu nên không lưu hay nộp được nữa. Bạn chép lại câu cần giữ trước khi rời trang; mở lại bài sẽ là lượt mới.';
const ABANDONED = 'Lượt làm này đã đóng nên không nộp được nữa. Bạn chép lại câu cần giữ trước khi rời trang; mở lại bài sẽ là lượt khác.';
const NOT_SAVED = /chưa lưu được/i;
const ATTEMPT = 'attempt-t1';
const COPY = { surface: 'listening-practice', ownerKey: 'learner-1', attemptKey: ATTEMPT };
const CHOICE = { q_num: 1, source_item_id: 'item-1', prompt: 'Câu mẫu một', response_type: 'single_choice', options: { A: 'Lựa chọn A', B: 'Lựa chọn B' } };
const TEXT = { q_num: 2, source_item_id: 'item-2', prompt: 'Câu mẫu hai', response_type: 'short_answer', options: {} };
const GAPS = { q_num: 3, source_item_id: 'item-3', prompt: 'Câu mẫu ba', response_type: 'multi_gap_completion', options: {}, fields: [{ field_id: 'a', prompt: 'Chỗ một' }, { field_id: 'b', prompt: 'Chỗ hai' }] };

const refuse = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status });
let attemptStatus: string;
let saved: Array<{ q_num: number; user_answer: string }>;
let submitReply: () => Promise<unknown>;
let revealReply: () => Promise<unknown>;
let assign: ReturnType<typeof vi.fn>;

const patches = () => vi.mocked(window.api.patchWith).mock.calls.map(([, body]) => body as { q_num: number; user_answer: string });
const posts = (suffix: string) => vi.mocked(window.api.postWith).mock.calls.filter(([url]) => String(url).endsWith(suffix));
const reads = () => vi.mocked(window.api.getWith).mock.calls.filter(([url]) => /\/tests\/attempts\/[^/?]+$/.test(String(url)));
const tick = (ms = 30) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const refusePatches = (status: number) => { window.api.patchWith = vi.fn(async () => { throw refuse(status); }) as never; };
const submitButton = () => screen.getAllByRole('button', { name: /Hoàn thành và xem lại|Đang hoàn thành/ })[0] as HTMLButtonElement;
const textBox = () => screen.getByPlaceholderText('Nhập câu trả lời của bạn') as HTMLTextAreaElement;
const radio = (name: RegExp) => screen.getByRole('radio', { name }) as HTMLInputElement;

function install({ room, questions }: { room: boolean; questions: unknown[] }) {
  Object.assign(window, {
    __AVER_RUNTIME_CONFIG__: { environment: 'production', examRoomSurfaces: room ? ['listening-practice'] : [] },
    api: {
      postWith: vi.fn(async (url: string) => {
        if (url.endsWith('/submit')) return submitReply();
        if (url.endsWith('/reveal')) return revealReply();
        return { attempt_id: `attempt-${url.match(/tests\/([^/]+)\/attempts/)?.[1]}`, answers: saved };
      }),
      getWith: vi.fn(async (url: string) => {
        if (url.endsWith('/guided-state')) return { items: [] };
        const attempt = url.match(/\/tests\/attempts\/([^/?]+)$/)?.[1];
        if (attempt) return { attempt_id: attempt, status: attempt === ATTEMPT ? attemptStatus : 'in_progress', answers: saved };
        const test = url.match(/tests\/([^/?]+)/)?.[1];
        return { scoring_policy: 'report_only', title: `Bài mẫu ${test}`, programme_id: 'general-listening-practice', listening_lesson_id: 'lesson-1', replay_policy: 'allowed', audio_url: '/audio.wav', sections: [{ exercises: [{ payload: { variant: 'programme_form_v1', questions } }] }] };
      }),
      patchWith: vi.fn(async () => ({})),
    },
  });
}

async function open({ room = true, questions = [CHOICE, TEXT] as unknown[] } = {}) {
  install({ room, questions });
  const view = render(<ProgrammeFormRunner testId="t1" />);
  // The first case also loads the room's own bundle.
  await screen.findByRole('heading', { name: 'Bài mẫu t1' }, { timeout: 10_000 });
  await tick(50);
  return view;
}

async function submit(room: boolean) {
  await act(async () => { fireEvent.click(submitButton()); });
  if (room) {
    const box = await screen.findByRole('alertdialog');
    await act(async () => { fireEvent.click(within(box).getByRole('button', { name: 'Hoàn thành và xem lại' })); });
  }
  await tick();
}

/** The notice, the locks, and no way left to send an answer. */
async function expectClosed(text: string) {
  expect((await screen.findByText(text)).closest('[role="alert"]')).not.toBeNull();
  expect(screen.queryByText(NOT_SAVED)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Thử lưu lại' })).toBeNull();
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(submitButton().disabled).toBe(true);
  expect(radio(/Lựa chọn B/).disabled).toBe(true);
  // Locked but still selectable, so the learner can copy it.
  expect(textBox().readOnly).toBe(true);
  expect(textBox().disabled).toBe(false);
  const before = [patches().length, posts('/submit').length];
  fireEvent.click(radio(/Lựa chọn B/));
  fireEvent.blur(textBox(), { target: { value: 'gõ thêm' } });
  fireEvent.click(submitButton());
  act(() => { window.dispatchEvent(new Event('online')); });
  await tick(700);
  expect([patches().length, posts('/submit').length]).toEqual(before);
  expect(assign).not.toHaveBeenCalled();
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});
beforeEach(() => {
  auth.user = { id: 'learner-1' };
  attemptStatus = 'in_progress';
  saved = [];
  submitReply = async () => ({});
  revealReply = async () => ({ items: [] });
  localStorage.clear();
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
  vi.stubGlobal('crypto', { randomUUID: () => 'playback-claim' });
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { callback(0); return 1; });
  assign = vi.fn();
  vi.stubGlobal('location', { ...window.location, assign, replace: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (window as { __AVER_RUNTIME_CONFIG__?: unknown }).__AVER_RUNTIME_CONFIG__;
});

describe('the room takes the write right of an attempt that is already closed', () => {
  it.each([['submitted', SUBMITTED], ['abandoned', ABANDONED]])('%s: closes, and never sends the copy on this device', async (status, text) => {
    attemptStatus = status;
    writeLocalCopy(localStorage, { ...COPY, expiresAt: Date.now() + 60_000, answers: { 2: { value: 'chỉ có trên máy', baseValue: null } } });
    await open();
    await expectClosed(text);
    expect(patches()).toEqual([]);
  });

  it('"Xem kết quả" waits for the press, then drops the copy on this device and opens the result', async () => {
    attemptStatus = 'submitted';
    writeLocalCopy(localStorage, { ...COPY, expiresAt: Date.now() + 60_000, answers: { 2: { value: 'chỉ có trên máy', baseValue: null } } });
    await open();
    const result = await screen.findByRole('button', { name: 'Xem kết quả' });
    expect(document.activeElement).toBe(result);
    expect(assign).not.toHaveBeenCalled();
    expect(localStorage.getItem(localCopyKey(COPY))).not.toBeNull();
    fireEvent.click(result);
    expect(String(assign.mock.calls[0][0])).toContain(`/listening/programmes/result/${ATTEMPT}`);
    expect(localStorage.getItem(localCopyKey(COPY))).toBeNull();
  });
});

describe.each([['room', true], ['page without the room', false]])('%s: a command the server refuses', (_label, room) => {
  it.each([
    [422, 'submitted', SUBMITTED], [409, 'submitted', SUBMITTED], [422, 'abandoned', ABANDONED],
  ])('a save refused with %i on a %s attempt closes the form after one read', async (code, status, text) => {
    await open({ room });
    const before = reads().length;
    attemptStatus = status; refusePatches(code);
    fireEvent.click(radio(/Lựa chọn A/)); await tick();
    expect(reads().length - before).toBe(1);
    await expectClosed(text);
    expect(patches()).toHaveLength(1);
  });

  it('a save refused with 410 closes as expired without a read, though a read would say in_progress', async () => {
    await open({ room });
    const before = reads().length;
    refusePatches(410);
    fireEvent.click(radio(/Lựa chọn A/)); await tick();
    await expectClosed(EXPIRED);
    expect(reads()).toHaveLength(before);
    expect(screen.getByRole('link', { name: 'Về bài học' })).toBeTruthy();
  });

  it('a save refused with 422 on an open attempt stays a failed save the learner can send again', async () => {
    await open({ room });
    refusePatches(422);
    fireEvent.click(radio(/Lựa chọn A/)); await tick();
    expect(screen.getAllByText(NOT_SAVED).length).toBeGreaterThan(0);
    expect(submitButton().disabled).toBe(room);
    expect(textBox().readOnly).toBe(false);
    window.api.patchWith = vi.fn(async () => ({})) as never;
    fireEvent.click(radio(/Lựa chọn B/)); await tick();
    expect(patches()).toEqual([{ q_num: 1, user_answer: 'B' }]);
    expect(screen.queryByText(NOT_SAVED)).toBeNull();
  });

  it.each([[422], [500]])('a refused save whose read-back fails with %i stays a failed save', async (readCode) => {
    await open({ room });
    const get = window.api.getWith;
    window.api.getWith = vi.fn(async (url: string, ...rest: unknown[]) => { if (/\/tests\/attempts\/[^/?]+$/.test(url)) throw refuse(readCode); return (get as never as (...args: unknown[]) => unknown)(url, ...rest); }) as never;
    refusePatches(422);
    fireEvent.click(radio(/Lựa chọn A/)); await tick();
    expect(screen.getAllByText(NOT_SAVED).length).toBeGreaterThan(0);
    expect(textBox().readOnly).toBe(false);
  });

  it('three answers refused together read the attempt once', async () => {
    await open({ room, questions: [CHOICE, TEXT, { ...CHOICE, q_num: 4, source_item_id: 'item-4', options: { A: 'Đáp án thứ tư', B: 'Khác' } }] });
    const before = reads().length;
    attemptStatus = 'submitted'; refusePatches(422);
    fireEvent.change(textBox(), { target: { value: 'abc' } });
    await act(async () => { fireEvent.blur(textBox()); fireEvent.click(radio(/Lựa chọn A/)); fireEvent.click(radio(/Đáp án thứ tư/)); });
    await tick();
    expect(patches()).toHaveLength(3);
    expect(reads().length - before).toBe(1);
    await expectClosed(SUBMITTED);
  });

  it('a submit refused with 410 closes as expired and is not offered again', async () => {
    await open({ room });
    fireEvent.click(radio(/Lựa chọn A/)); await tick();
    submitReply = async () => { throw refuse(410); };
    const before = reads().length;
    await submit(room);
    await expectClosed(EXPIRED);
    expect(posts('/submit')).toHaveLength(1);
    expect(reads()).toHaveLength(before);
  });

  it('a submit refused with 422 because another tab submitted does not leave the page by itself', async () => {
    await open({ room });
    fireEvent.click(radio(/Lựa chọn A/)); await tick();
    submitReply = async () => { attemptStatus = 'submitted'; throw refuse(422); };
    await submit(room);
    await expectClosed(SUBMITTED);
  });

  it('a late refusal after the account changed touches nothing', async () => {
    const view = await open({ room });
    let land!: (error: unknown) => void;
    window.api.patchWith = vi.fn(() => new Promise((_resolve, reject) => { land = reject; })) as never;
    fireEvent.click(radio(/Lựa chọn A/)); await tick();
    auth.user = { id: 'learner-2' };
    view.rerender(<ProgrammeFormRunner testId="t2" />);
    await screen.findByRole('heading', { name: 'Bài mẫu t2' }); await tick(50);
    const before = reads().length;
    await act(async () => { land(refuse(410)); }); await tick();
    expect(reads()).toHaveLength(before);
    expect(screen.queryByText(EXPIRED)).toBeNull();
    expect(radio(/Lựa chọn A/).disabled).toBe(false);
  });
});

it('room: the save inside a submit, refused because another tab submitted, closes instead of "Chưa lưu được"', async () => {
  await open();
  fireEvent.click(radio(/Lựa chọn A/)); await tick();
  attemptStatus = 'submitted'; refusePatches(422);
  const before = reads().length;
  await submit(true);
  await expectClosed(SUBMITTED);
  expect(posts('/submit')).toHaveLength(0);
  expect(reads().length - before).toBe(1);
});

it.each([
  ['the save before the check', () => refusePatches(422)],
  ['the check itself', () => { revealReply = async () => { throw refuse(422); }; }],
])('"Đối chiếu câu này": %s refused on a submitted attempt closes the form', async (_label, break_) => {
  await open();
  fireEvent.click(radio(/Lựa chọn A/)); await tick();
  attemptStatus = 'submitted'; break_();
  await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Đối chiếu câu này' })[0]); });
  await tick();
  expect(screen.queryByText(/không còn cho phép đối chiếu/)).toBeNull();
  await expectClosed(SUBMITTED);
});

it('a read-back that never answers gives the submit button back', async () => {
  await open({ room: false });
  fireEvent.click(radio(/Lựa chọn A/)); await tick();
  refusePatches(422);
  window.api.getWith = vi.fn(() => new Promise(() => {})) as never;
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    fireEvent.click(radio(/Lựa chọn B/)); await tick();
    await act(async () => { fireEvent.click(submitButton()); });
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    await waitFor(() => expect(submitButton().disabled).toBe(false));
    expect(screen.getByText(NOT_SAVED)).toBeTruthy();
  } finally { vi.useRealTimers(); }
});

it('room: leaving a closed form asks nothing and sends nothing', async () => {
  await open();
  refusePatches(410);
  fireEvent.click(radio(/Lựa chọn A/)); await tick();
  await screen.findByText(EXPIRED);
  const before = patches().length;
  fireEvent.click(screen.getByRole('button', { name: /Thoát/ })); await tick();
  expect(patches()).toHaveLength(before);
  expect(screen.queryByText(NOT_SAVED)).toBeNull();
});

it('answers are locked while a submit is running', async () => {
  await open({ room: false });
  submitReply = () => new Promise(() => {});
  await act(async () => { fireEvent.click(submitButton()); });
  expect(radio(/Lựa chọn A/).disabled).toBe(true);
  expect(textBox().disabled).toBe(true);
});

describe.each([['room', true], ['page without the room', false]])('%s: leaving a text box', (_label, room) => {
  it('sends nothing for a box never answered, nor for a value the server holds', async () => {
    saved = [];
    await open({ room });
    fireEvent.blur(textBox()); await tick();
    expect(patches()).toEqual([]);
    fireEvent.change(textBox(), { target: { value: 'abc' } }); fireEvent.blur(textBox()); await tick();
    fireEvent.blur(textBox()); await tick();
    expect(patches()).toEqual([{ q_num: 2, user_answer: 'abc' }]);
    expect(submitButton().disabled).toBe(false);
  });

  it('sends nothing for the answer that came with the attempt, and clears it when emptied', async () => {
    saved = [{ q_num: 2, user_answer: 'cũ' }];
    await open({ room });
    fireEvent.blur(textBox()); await tick();
    expect(patches()).toEqual([]);
    fireEvent.change(textBox(), { target: { value: '' } }); fireEvent.blur(textBox()); await tick();
    expect(patches()).toEqual([{ q_num: 2, user_answer: '' }]);
  });

  it('does not queue a second send of the value already on its way, but does send a newer one', async () => {
    await open({ room });
    const land: Array<() => void> = [];
    window.api.patchWith = vi.fn(() => new Promise((resolve) => { land.push(() => resolve({})); })) as never;
    fireEvent.change(textBox(), { target: { value: 'abc' } }); await tick(700);
    expect(land).toHaveLength(1);
    fireEvent.blur(textBox());
    fireEvent.change(textBox(), { target: { value: 'abcd' } }); fireEvent.blur(textBox());
    fireEvent.blur(textBox());
    await act(async () => { land[0](); }); await tick();
    await act(async () => { land[1](); }); await tick();
    expect(patches().map((body) => body.user_answer)).toEqual(['abc', 'abcd']);
  });

  it.each([['abc', 'cũ'], ['', 'cũ'], ['', undefined]])('sends %j again after its save failed (saved before: %j)', async (value, before) => {
    saved = before === undefined ? [] : [{ q_num: 2, user_answer: before }];
    await open({ room });
    refusePatches(422);
    if (before === undefined) { fireEvent.change(textBox(), { target: { value: 'x' } }); fireEvent.blur(textBox()); await tick(); }
    fireEvent.change(textBox(), { target: { value } }); fireEvent.blur(textBox()); await tick();
    const failed = patches().length;
    fireEvent.blur(textBox()); await tick();
    expect(patches()).toHaveLength(failed + 1);
    expect(patches().at(-1)).toEqual({ q_num: 2, user_answer: value });
  });

  it('typed and changed back before the delay: nothing to send, and no stale copy stays on this device', async () => {
    saved = [{ q_num: 2, user_answer: 'cũ' }];
    await open({ room });
    fireEvent.change(textBox(), { target: { value: 'mới' } });
    fireEvent.change(textBox(), { target: { value: 'cũ' } }); fireEvent.blur(textBox()); await tick(700);
    expect(patches()).toEqual([]);
    expect(localStorage.getItem(`listening-programme-draft:${ATTEMPT}`)).toBeNull();
    expect(readLocalCopy(localStorage, COPY)?.answers['2']).toBeUndefined();
  });

  it('a box with several gaps follows the same rule', async () => {
    await open({ room, questions: [CHOICE, GAPS] });
    const gap = screen.getByLabelText('Chỗ một');
    fireEvent.blur(gap); await tick();
    expect(patches()).toEqual([]);
    fireEvent.change(gap, { target: { value: 'mẫu' } }); fireEvent.blur(gap); await tick();
    fireEvent.blur(gap); fireEvent.blur(screen.getByLabelText('Chỗ hai')); await tick();
    expect(patches()).toHaveLength(1);
  });
});

it('room: after another tab changed an answer, typing the old value back is sent', async () => {
  saved = [{ q_num: 2, user_answer: 'thẻ một' }];
  const get = { first: true };
  install({ room: true, questions: [CHOICE, TEXT] });
  const read = window.api.getWith;
  window.api.getWith = vi.fn(async (url: string, ...rest: unknown[]) => {
    // Between the page's own load and the write right, the other tab saved a new value.
    if (/\/tests\/attempts\/[^/?]+$/.test(url) && get.first) { get.first = false; saved = [{ q_num: 2, user_answer: 'thẻ hai' }]; }
    return (read as never as (...args: unknown[]) => unknown)(url, ...rest);
  }) as never;
  render(<ProgrammeFormRunner testId="t1" />);
  await waitFor(() => expect(textBox().value).toBe('thẻ hai')); await tick(50);
  fireEvent.blur(textBox()); await tick();
  expect(patches()).toEqual([]);
  fireEvent.change(textBox(), { target: { value: 'thẻ một' } }); fireEvent.blur(textBox()); await tick();
  expect(patches()).toEqual([{ q_num: 2, user_answer: 'thẻ một' }]);
});
