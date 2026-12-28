// "Bài viết của tôi" (552): the v2 list of Writing essays, with the two things
// only the old page did (text kept after a hand-in, unanswered submissions).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

import { WritingEssays } from '@/components/learner/writing-essays/writing-essays';
import { keepLocalDraft, readLocalDraft } from '@/lib/writing-local-draft.mjs';

const ME = 'learner-1';
const ESSAYS = '/api/writing/my-essays';
const ASSIGNMENTS = '/api/writing/my-assignments';
const DRAFTS = '/api/writing/self-practice/unfinished-drafts';
const REQUEST = '11111111-1111-4111-8111-111111111111';

const essay = (id: string, over: Record<string, unknown> = {}) => ({
  id, task_type: 'task2', prompt_preview: `Đề ${id}`, status: 'delivered', created_at: '2026-12-21T05:00:00Z',
  overall_band_score: 6, has_new_feedback: false, is_flagged: false, is_self_practice: false, ...over,
});
const httpError = (status: number, message = 'x') => Object.assign(new Error(message), { status });

type Answer = unknown | (() => unknown);
let answers: Record<string, Answer>;
const get = vi.fn(async (path: string) => {
  const key = Object.keys(answers).filter((k) => path.startsWith(k)).sort((a, b) => b.length - a.length)[0];
  const answer = answers[key];
  const value = typeof answer === 'function' ? await (answer as () => unknown)() : answer;
  if (value instanceof Error) throw value;
  return value;
});
const post = vi.fn(async () => ({}));
const calls = (path: string) => get.mock.calls.filter(([p]) => p === path).length;

function open(essays: unknown, { assignments = [] as unknown, search = '?tab=essays' } = {}) {
  window.history.replaceState(null, '', `/writing/dashboard${search}`);
  answers = {
    [ESSAYS]: Array.isArray(essays) ? { essays } : essays,
    [ASSIGNMENTS]: Array.isArray(assignments) ? { assignments } : assignments,
    [DRAFTS]: { drafts: [] },
    ...(answers ?? {}),
  };
  return render(<WritingEssays accountId={ME} />);
}
const row = (id: string) => screen.getByText(`Đề ${id}`).closest('li') as HTMLElement;
const receipts = () => (window as unknown as { WritingSubmitReceipt: {
  write: (r: unknown) => void; list: (a: string) => unknown[];
} }).WritingSubmitReceipt;
const unsure = (assignmentId: string, essayText = 'Bài đã gửi') =>
  receipts().write({ account: ME, assignmentId, requestId: REQUEST, essayText });
const kept = (assignmentId: string, text: string) =>
  keepLocalDraft(window.sessionStorage, { accountId: ME, assignmentId, text, base: null });

beforeEach(() => {
  window.sessionStorage.clear();
  answers = undefined as unknown as Record<string, Answer>;
  get.mockClear();
  post.mockClear();
  Object.defineProperty(window, 'api', { configurable: true, value: { base: 'https://api.test', get, post } });
  Object.defineProperty(window, 'getSupabase', {
    configurable: true,
    value: () => ({ auth: { getSession: async () => ({ data: { session: { access_token: 'token-1' } } }) } }),
  });
  // The real receipt store, as the page's layout loads it.
  window.eval(readFileSync(resolve(process.cwd(), 'public/js/writing-submit-receipt.js'), 'utf8'));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('each essay says where it stands and offers only what can be opened', async () => {
  open([
    essay('phieu', { has_new_feedback: true, is_self_practice: true }),
    essay('duyet', { status: 'reviewed', overall_band_score: 5 }),
    essay('cho', { status: 'grading' }),
    essay('co', { is_flagged: true }),
    essay('niem-phong', { overall_band_score: null, result_sealed: true }),
    essay('loi', { status: 'failed', is_self_practice: true }),
  ]);
  await screen.findByText('Đề phieu');
  const names = (id: string) => within(row(id)).queryAllByRole('link').concat(within(row(id)).queryAllByRole('button'))
    .map((el) => el.textContent);
  expect(row('phieu').textContent).toContain('Band 6.0 · Mới');
  expect(row('phieu').textContent).toContain('Task 2 · 21/12/2026 · Tự luyện');
  expect(names('phieu')).toEqual(['Xem phiếu', 'Tải .docx']);
  expect(within(row('phieu')).getByRole('link').getAttribute('href')).toBe('/writing/result?essay_id=phieu');
  expect(row('duyet').textContent).toContain('Đang duyệt');
  expect(names('duyet')).toEqual(['Xem bài']);
  expect(names('cho')).toEqual([]);
  expect(names('co')).toEqual(['Xem bài']);
  expect(names('niem-phong')).toEqual([]);
  expect(row('niem-phong').textContent).toContain('Chờ công bố');
  expect(names('loi')).toEqual(['Về Kho đề']);
  for (const id of ['duyet', 'cho', 'co', 'niem-phong', 'loi']) expect(row(id).textContent).not.toContain('Band');
  expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
});

it('the filter comes from the address, goes back to it, and keeps every other parameter', async () => {
  open([essay('a'), essay('b', { status: 'pending' })], { search: '?tab=essays&filter=pending' });
  const waiting = await screen.findByRole('button', { name: 'Chờ chấm 1' });
  expect(waiting.getAttribute('aria-pressed')).toBe('true');
  expect(screen.queryByText('Đề a')).toBeNull();
  expect(screen.queryByRole('button', { name: /Bị đánh dấu/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Đã chấm 1' }));
  expect(window.location.search).toBe('?tab=essays&filter=delivered');
  expect(screen.getByText('Đề a')).toBeTruthy();
  expect(screen.queryByText('Đề b')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Tất cả 2' }));
  expect(window.location.search).toBe('?tab=essays');
  expect(calls(ESSAYS)).toBe(1);
});

it('"Bị đánh dấu" shows when an essay has it or the address asks for it', async () => {
  const view = open([essay('a'), essay('b', { is_flagged: true })]);
  expect(await screen.findByRole('button', { name: 'Bị đánh dấu 1' })).toBeTruthy();
  view.unmount();
  answers = {};
  open([essay('a')], { search: '?tab=essays&filter=flagged' });
  expect(await screen.findByRole('button', { name: 'Bị đánh dấu 0' })).toBeTruthy();
});

it('a filter with nothing in it says so and keeps the choices', async () => {
  open([essay('a')], { search: '?tab=essays&filter=pending' });
  expect(await screen.findByText('Không có bài nào trong nhóm này.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Tất cả 1' })).toBeTruthy();
});

it('a long list is shown whole', async () => {
  open(Array.from({ length: 60 }, (_, i) => essay(`so-${i}`)));
  await screen.findByText('Đề so-0');
  expect(screen.getAllByText(/^Đề so-/)).toHaveLength(60);
});

it('an empty list claims nothing about what was handed in', async () => {
  open([]);
  expect(await screen.findByRole('heading', { name: 'Chưa có bài viết nào để xem.' })).toBeTruthy();
  // The prompt bank can be switched off, so the way on is the Writing page.
  expect(screen.getByRole('link', { name: 'Về trang Writing' }).getAttribute('href')).toBe('/writing/dashboard');
  expect(screen.queryByRole('link', { name: 'Mở Kho đề' })).toBeNull();
});

it('a failed read is an error, not an empty list; "Thử lại" reads again and the title takes focus', async () => {
  open(httpError(500, 'relation does not exist'));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Chưa tải được bài viết của bạn.');
  expect(alert.textContent).not.toContain('relation');
  expect(screen.queryByText('Chưa có bài viết nào để xem.')).toBeNull();
  answers[ESSAYS] = { essays: [essay('a')] };
  const retry = screen.getByRole('button', { name: 'Thử lại' });
  retry.focus();
  fireEvent.click(retry);
  expect(await screen.findByText('Đề a')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
});

it('an account with no Writing profile is told it has no essays yet, and an archived one the reason', async () => {
  const view = open(httpError(403, 'Bạn chưa được xếp lớp, Writing sẽ mở khi giáo viên giao bài'));
  expect(await screen.findByRole('heading', { name: 'Bạn chưa có bài Writing nào' })).toBeTruthy();
  expect(screen.getByText(/^Bài giáo viên giao và bài bạn đã nộp sẽ hiện ở đây\./)).toBeTruthy();
  expect(screen.queryByText(/chưa được xếp lớp|Chưa mở/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Về Hôm nay' })).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
  view.unmount();
  answers[ESSAYS] = httpError(403, 'Hồ sơ học viên của bạn đã được lưu trữ. Vui lòng liên hệ giáo viên.');
  render(<WritingEssays accountId={ME} />);
  expect((await screen.findByRole('alert')).textContent).toContain('đã được lưu trữ');
});

it('text kept after a hand-in can be copied and dropped; an open assignment is never called handed in', async () => {
  kept('nop', 'Đoạn chữ còn giữ');
  kept('mo', 'Bài còn đang viết');
  kept('__library_compose__', 'Giấy trắng');
  open([essay('a')], { assignments: [
    { id: 'nop', status: 'submitted', name: 'Bài tuần 3' },
    { id: 'mo', status: 'in_progress', name: 'Bài tuần 4' },
  ] });
  const block = await screen.findByRole('region', { name: 'Bản viết dở chưa được nộp' });
  expect((within(block).getByLabelText('Bài tuần 3') as HTMLTextAreaElement).value).toBe('Đoạn chữ còn giữ');
  expect(within(block).getAllByRole('textbox')).toHaveLength(1);
  const writeText = vi.fn(async () => {});
  vi.stubGlobal('navigator', Object.assign(Object.create(window.navigator), { clipboard: { writeText } }));
  fireEvent.click(within(block).getByRole('button', { name: 'Sao chép' }));
  expect(await within(block).findByText('Đã sao chép.')).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith('Đoạn chữ còn giữ');
  fireEvent.click(within(block).getByRole('button', { name: 'Đã sao chép, bỏ bản này' }));
  expect(screen.queryByRole('region', { name: 'Bản viết dở chưa được nộp' })).toBeNull();
  expect(readLocalDraft(window.sessionStorage, ME, 'nop')).toBeNull();
  expect(readLocalDraft(window.sessionStorage, ME, 'mo')).toBeTruthy();
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
});

it('when the assignments cannot be read, the kept text is not called handed in and the list still shows', async () => {
  kept('nop', 'Đoạn chữ còn giữ');
  open([essay('a')], { assignments: httpError(500) });
  await screen.findByText('Đề a');
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(screen.queryByRole('region', { name: 'Bản viết dở chưa được nộp' })).toBeNull();
  expect(readLocalDraft(window.sessionStorage, ME, 'nop')).toBeTruthy();
});

it('a submission the server did receive is confirmed and both lists are read again', async () => {
  unsure('gui');
  answers = { [`${ASSIGNMENTS}/gui/submission`]: { essay_id: 'moi', assignment_id: 'gui', status: 'submitted' } };
  open([essay('a')]);
  expect(await screen.findByText('Đã đối chiếu: bài viết của bạn đã được nộp thành công.')).toBeTruthy();
  expect(get.mock.calls.some(([p]) => String(p).endsWith(`/gui/submission?request_id=${REQUEST}`))).toBe(true);
  expect(receipts().list(ME)).toHaveLength(0);
  expect([calls(ESSAYS), calls(ASSIGNMENTS)]).toEqual([2, 2]);
});

it.each([
  ['alone, with its reason', ['co'], 'Bài lạc đề nên không được chấm.', 'Bài lạc đề nên không được chấm.'],
  ['among ordinary ones, whatever the order', ['co', 'thuong'], 'Bài lạc đề nên không được chấm.', 'Bài lạc đề nên không được chấm.'],
  ['with no reason given', ['thuong', 'co'], '', 'Bài đã nộp nhưng không được chấm.'],
])('a received submission that will not be graded is a warning, not a success: %s', async (_name, order, message, shown) => {
  order.forEach((id) => unsure(id));
  answers = Object.fromEntries(order.map((id) => [`${ASSIGNMENTS}/${id}/submission`, {
    essay_id: `bai-${id}`, assignment_id: id, status: 'submitted', ...(id === 'co' ? { is_flagged: true, message } : {}),
  }]));
  open([essay('a')]);
  const notice = await screen.findByText(`${shown} Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.`);
  expect(notice.closest('[role="status"]')).toBeTruthy();
  expect(screen.queryByText(/nộp thành công/)).toBeNull();
  expect(receipts().list(ME)).toHaveLength(0);
  expect(calls(ESSAYS)).toBe(2);
});

it('a submission still unanswered is kept, with a link to that very assignment', async () => {
  unsure('gui');
  kept('gui', 'Gõ thêm sau khi gửi');
  answers = { [`${ASSIGNMENTS}/gui/submission`]: httpError(404) };
  open([essay('a')], { assignments: [{ id: 'gui', status: 'submitted', name: 'Bài tuần 5' }] });
  expect(await screen.findByText('Bài “Bài tuần 5” chưa nhận được xác nhận đã nộp.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Mở lại bài' }).getAttribute('href')).toBe('/writing/dashboard?assignment_id=gui');
  expect(receipts().list(ME)).toHaveLength(1);
  expect(calls(ESSAYS)).toBe(1);
  expect(screen.queryByRole('region', { name: 'Bản viết dở chưa được nộp' })).toBeNull();
});

it('a submission replaced from another tab is dropped, its text is offered for copying and the lists are read again', async () => {
  unsure('gui');
  answers = { [`${ASSIGNMENTS}/gui/submission`]: httpError(409) };
  open([essay('a')]);
  expect(await screen.findByText('Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại. '
    + 'Bản bạn vừa viết chưa được nộp; bạn có thể sao chép lại ở mục Bản viết dở chưa được nộp.')).toBeTruthy();
  const block = await screen.findByRole('region', { name: 'Bản viết dở chưa được nộp' });
  expect(block.querySelector('textarea')!.value).toBe('Bài đã gửi');
  expect(receipts().list(ME)).toHaveLength(0);
  expect(calls(ESSAYS)).toBe(2);
});

it('text of an assignment whose class was archived before it was handed in is shown as not submitted', async () => {
  unsure('gui');
  kept('gui', 'Chưa kịp nộp');
  answers = { [`${ASSIGNMENTS}/gui/submission`]: httpError(404) };
  open([essay('a')], { assignments: [{ id: 'gui', status: 'in_progress', name: 'Bài tuần 5', class_archived: true, archive_finish_allowed: false }] });
  const block = await screen.findByRole('region', { name: 'Bản viết dở chưa được nộp' });
  expect(block.querySelector('textarea')!.value).toBe('Chưa kịp nộp');
  expect(block.textContent).not.toContain('Bài đã được nộp');
});

it('another account stops the check halfway and never sees the previous essays', async () => {
  unsure('gui');
  let answer!: (body: unknown) => void;
  answers = { [`${ASSIGNMENTS}/gui/submission`]: () => new Promise((r) => { answer = r; }) };
  const view = open([essay('a')]);
  await screen.findByText('Đề a');
  await waitFor(() => expect(answer).toBeTruthy());
  answers[ESSAYS] = { essays: [essay('b')] };
  view.rerender(<WritingEssays accountId="learner-2" />);
  expect(screen.queryByText('Đề a')).toBeNull();
  await screen.findByText('Đề b');
  await act(async () => { answer({ essay_id: 'moi', assignment_id: 'gui', status: 'submitted' }); });
  expect(receipts().list(ME)).toHaveLength(1);
  expect(screen.queryByText(/Đã đối chiếu/)).toBeNull();
});

it('a failed .docx download says why in that row and can be pressed again', async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ detail: 'x' }), { status: 404 }));
  vi.stubGlobal('fetch', fetchMock);
  open([essay('a'), essay('b')]);
  await screen.findByText('Đề a');
  const button = within(row('a')).getByRole('button', { name: 'Tải .docx' });
  fireEvent.click(button);
  fireEvent.click(button);
  expect((await within(row('a')).findByRole('alert')).textContent).toContain('Không tìm thấy bài viết này.');
  expect(within(row('b')).queryByRole('alert')).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock).toHaveBeenCalledWith('https://api.test/api/writing/my-essays/a/export.docx', { headers: { Authorization: 'Bearer token-1' } });
  fireEvent.click(button);
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
});
