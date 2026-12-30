// 779: the new Writing page asks about essays this tab handed in without ever
// getting an answer, and says what came of them.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn(), push: vi.fn() }) }));
vi.mock('@/components/learner/learner-frame', () => ({
  LearnerFrame: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

import { SkillHub } from '@/components/learner/skill-hub/skill-hub';
import { keepLocalDraft, readLocalDraft } from '@/lib/writing-local-draft.mjs';

const ME = 'learner-1';
const HUB = '/api/student/skill-hub?skill=writing';
const REQUEST = '11111111-1111-4111-8111-111111111111';
const CONFIRMED = 'Đã đối chiếu: bài viết của bạn đã được nộp thành công.';
const UNANSWERED = 'Có một bài nộp chưa nhận được xác nhận.';

const essays = (title: string) => ({
  skill: 'writing', credits: null, resume: [], starter: null, suggestions: [], catalog: [], catalog_href: null,
  history: [{ submitted_at: '2026-12-20T03:00:00Z', title, kind: 'Task 2', source: 'teacher_review', result: null, href: null }],
  history_href: null, access: { blocked: false }, degraded: [],
});
const received = (id: string, over = {}) => ({ essay_id: `bai-${id}`, assignment_id: id, status: 'submitted', ...over });
const httpError = (status: number) => Object.assign(new Error('x'), { status });

let submission: Record<string, () => unknown>;
let hubReads: number;
const get = vi.fn(async (path: string) => {
  if (path.startsWith('/api/student/skill-hub')) { hubReads += 1; return essays(`Lần đọc ${hubReads}`); }
  const id = /my-assignments\/([^/]+)\/submission\?/.exec(path)?.[1];
  if (!id) throw httpError(500);
  return submission[id]();
});
const write = vi.fn(async () => ({}));
const asked = () => get.mock.calls.map(([path]) => path).filter((path) => path.includes('/submission?'));

const loadStore = () => window.eval(readFileSync(resolve(process.cwd(), 'public/js/writing-submit-receipt.js'), 'utf8'));
const receipts = () => (window as unknown as { WritingSubmitReceipt: {
  write: (r: unknown) => void; list: (a: string) => { assignmentId: string }[]; remove: (a: string, id: string) => void;
} }).WritingSubmitReceipt;
const unsure = (assignmentId: string, account = ME) =>
  receipts().write({ account, assignmentId, requestId: REQUEST, essayText: 'Bài đã gửi' });
const open = (accountId = ME) => render(<SkillHub skill="writing" accountId={accountId} />);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 120)); });

beforeEach(() => {
  window.sessionStorage.clear();
  submission = {};
  hubReads = 0;
  get.mockClear();
  write.mockClear();
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: write, postWith: write, patch: write } });
  loadStore();
});
afterEach(() => {
  cleanup();
  delete (window as { WritingSubmitReceipt?: unknown }).WritingSubmitReceipt;
});

it('a received essay is confirmed, its local copy goes, and the page is read again', async () => {
  unsure('gui');
  keepLocalDraft(window.sessionStorage, { accountId: ME, assignmentId: 'gui', text: 'Bài đã gửi', base: null });
  submission.gui = () => received('gui');
  open();
  expect((await screen.findByText(CONFIRMED)).closest('[role="status"]')).toBeTruthy();
  expect(await screen.findByText('Lần đọc 2')).toBeTruthy();
  expect(asked()).toEqual([`/api/writing/my-assignments/gui/submission?request_id=${REQUEST}`]);
  expect(receipts().list(ME)).toHaveLength(0);
  expect(readLocalDraft(window.sessionStorage, ME, 'gui')).toBeNull();
});

it('a received essay that will not be graded is a warning with its reason, not a success', async () => {
  unsure('gui');
  submission.gui = () => received('gui', { is_flagged: true, message: 'Bài quá ngắn nên không được chấm.' });
  open();
  expect(await screen.findByText('Bài quá ngắn nên không được chấm. Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.')).toBeTruthy();
  expect(screen.queryByText(CONFIRMED)).toBeNull();
});

it('an essay handed in from another tab says so, keeps these words with a way to them, and the page is read again', async () => {
  unsure('gui');
  submission.gui = () => { throw httpError(409); };
  open();
  expect(await screen.findByText('Bài đã được nộp ở một tab khác. Danh sách đã được đồng bộ lại. '
    + 'Bản bạn vừa viết chưa được nộp; bạn có thể sao chép lại ở mục Bản viết dở chưa được nộp.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Mở Bài viết của tôi' }).getAttribute('href')).toBe('/writing/dashboard?tab=essays');
  expect(readLocalDraft(window.sessionStorage, ME, 'gui')?.text).toBe('Bài đã gửi');
  expect(await screen.findByText('Lần đọc 2')).toBeTruthy();
  expect(receipts().list(ME)).toHaveLength(0);
});

it('still unanswered (404 or no network): one link per essay, nothing is sent again, the page stays', async () => {
  unsure('mot');
  unsure('hai');
  submission.mot = () => { throw httpError(404); };
  submission.hai = () => { throw new TypeError('Failed to fetch'); };
  open();
  expect(await screen.findAllByText(UNANSWERED)).toHaveLength(2);
  expect(screen.getAllByRole('link', { name: 'Mở lại bài' }).map((a) => a.getAttribute('href')).sort())
    .toEqual(['/writing/dashboard?assignment_id=hai', '/writing/dashboard?assignment_id=mot']);
  expect(await screen.findByText('Lần đọc 1')).toBeTruthy();
  expect(receipts().list(ME)).toHaveLength(2);
  expect(hubReads).toBe(1);
  expect(write).not.toHaveBeenCalled();
});

it.each([['no receipt', null], ['only another account’s receipt', 'learner-2']])('%s: no extra request, no notice', async (_name, owner) => {
  if (owner) unsure('gui', owner);
  open();
  await screen.findByText('Lần đọc 1');
  await settle();
  expect(get.mock.calls.map(([path]) => path)).toEqual([HUB]);
  expect(screen.queryByRole('status')).toBeNull();
  if (owner) expect(receipts().list(owner)).toHaveLength(1);
});

it('waits for the receipt script; the page shows meanwhile', async () => {
  unsure('gui');
  delete (window as { WritingSubmitReceipt?: unknown }).WritingSubmitReceipt;
  submission.gui = () => received('gui');
  open();
  expect(await screen.findByText('Lần đọc 1')).toBeTruthy();
  expect(asked()).toHaveLength(0);
  loadStore();
  expect(await screen.findByText(CONFIRMED)).toBeTruthy();
});

it('another account halfway: the first learner’s answer is neither shown nor acted on', async () => {
  unsure('gui');
  let answer!: (body: unknown) => void;
  submission.gui = () => new Promise((r) => { answer = r; });
  const view = open();
  await waitFor(() => expect(answer).toBeTruthy());
  view.rerender(<SkillHub skill="writing" accountId="learner-2" />);
  await screen.findByText('Lần đọc 2');
  await act(async () => { answer(received('gui')); });
  await settle();
  expect(screen.queryByText(CONFIRMED)).toBeNull();
  expect(hubReads).toBe(2);
  expect(receipts().list(ME)).toHaveLength(1);
});

it('Back from the editor, with the page kept in memory, checks again', async () => {
  open();
  await screen.findByText('Lần đọc 1');
  await settle();
  const show = (persisted: boolean) => act(async () => {
    window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted }));
  });
  unsure('gui');
  submission.gui = () => { throw httpError(404); };
  await show(false);
  await settle();
  expect(asked()).toHaveLength(0);
  await show(true);
  expect(await screen.findByText(UNANSWERED)).toBeTruthy();
  receipts().remove(ME, 'gui');
  await show(true);
  await waitFor(() => expect(screen.queryByText(UNANSWERED)).toBeNull());
});

it('the other skill pages ask nothing', async () => {
  unsure('gui');
  submission.gui = () => received('gui');
  render(<SkillHub skill="listening" accountId={ME} />);
  await settle();
  expect(asked()).toHaveLength(0);
});
