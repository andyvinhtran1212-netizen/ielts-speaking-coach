// "Bài tự luyện viết dở" (1294): the learner can still copy out self-practice
// text after its prompt was withdrawn or the Writing access ended.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

const WITHDRAWN = 'Đề này không còn mở để tự luyện, nên không nộp được. Bạn vẫn sao chép được chữ đã viết.';
const ENDED = 'Tài khoản hiện không có quyền Writing, nên chưa viết tiếp được. Bạn vẫn sao chép được chữ đã viết.';
const FAILED = 'Chưa tải được bài viết dở.';
const BLOCK = { name: 'Bài tự luyện viết dở' };

const draft = (id: string, over: Record<string, unknown> = {}) => ({
  session_id: id, draft_text: `Chữ của ${id}`, word_count: 120, updated_at: '2026-12-21T05:00:00Z',
  reason: 'prompt_withdrawn', prompt_title: null, ...over,
});
const httpError = (status: number, message = 'x') => Object.assign(new Error(message), { status });

let onDrafts: () => unknown;
let onEssays: () => unknown;
const get = vi.fn(async (path: string) => {
  if (path === '/api/writing/self-practice/unfinished-drafts') return onDrafts();
  if (path === '/api/writing/my-essays') return onEssays();
  if (path === '/api/writing/my-assignments') return { assignments: [] };
  throw new Error(`unexpected ${path}`);
});
const ESSAYS = { essays: [{ id: 'a', task_type: 'task2', prompt_preview: 'Đề a', status: 'delivered', created_at: '2026-12-21T05:00:00Z', overall_band_score: 6 }] };
const open = () => render(<WritingEssays accountId="learner-1" />);
const block = () => screen.findByRole('region', BLOCK);

beforeEach(() => {
  window.history.replaceState(null, '', '/writing/dashboard?tab=essays');
  onDrafts = () => ({ drafts: [] });
  onEssays = () => ESSAYS;
  Object.defineProperty(window, 'api', { configurable: true, value: { base: 'https://api.test', get, post: vi.fn(async () => ({})) } });
  Object.defineProperty(window, 'WritingSubmitReceipt', { configurable: true, value: { list: () => [], read: () => null } });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('a withdrawn prompt: says why, names the text by date and length, and offers no way to drop it', async () => {
  onDrafts = () => ({ drafts: [draft('mot'), draft('hai', { word_count: 45, updated_at: '2026-12-20T05:00:00Z' })] });
  open();
  const box = within(await block());
  expect(box.getAllByText(WITHDRAWN)).toHaveLength(1);
  expect(box.queryByText(ENDED)).toBeNull();
  const text = box.getByRole('textbox', { name: 'Sửa lần cuối 21/12/2026, 120 từ' }) as HTMLTextAreaElement;
  expect(text.value).toBe('Chữ của mot');
  expect(text.readOnly).toBe(true);
  expect((box.getByRole('textbox', { name: 'Sửa lần cuối 20/12/2026, 45 từ' }) as HTMLTextAreaElement).value).toBe('Chữ của hai');
  expect(box.getAllByRole('button').map((b) => b.textContent)).toEqual(['Sao chép', 'Sao chép']);
});

it('ended access: its own reason, with the title of a prompt that is still public', async () => {
  onDrafts = () => ({ drafts: [draft('mot', { reason: 'access_ended', prompt_title: 'Đi học xa nhà' }), draft('hai', { reason: 'access_ended', updated_at: null })] });
  open();
  const box = within(await block());
  expect(box.getAllByText(ENDED)).toHaveLength(1);
  expect(box.queryByText(WITHDRAWN)).toBeNull();
  expect(box.getByRole('textbox', { name: 'Đi học xa nhà' })).toBeTruthy();
  expect(box.getByRole('textbox', { name: 'Bài viết dở, 120 từ' })).toBeTruthy();
});

it('"Sao chép" copies that text; when the browser refuses, the text is selected', async () => {
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal('navigator', { ...window.navigator, clipboard: { writeText } });
  onDrafts = () => ({ drafts: [draft('mot'), draft('hai', { prompt_title: 'Đề hai' })] });
  open();
  const box = within(await block());
  fireEvent.click(box.getAllByRole('button', { name: 'Sao chép' })[1]);
  expect(await box.findByText('Đã sao chép.')).toBeTruthy();
  expect(writeText).toHaveBeenCalledWith('Chữ của hai');
  writeText.mockRejectedValueOnce(new Error('denied'));
  fireEvent.click(box.getAllByRole('button', { name: 'Sao chép' })[0]);
  expect(await box.findByText(/Không sao chép tự động được/)).toBeTruthy();
  const text = box.getByRole('textbox', { name: /21\/12\/2026/ }) as HTMLTextAreaElement;
  expect(document.activeElement).toBe(text);
  expect(text.selectionEnd - text.selectionStart).toBe('Chữ của mot'.length);
});

it('nothing unfinished: no block and no notice', async () => {
  open();
  await screen.findByText('Đề a');
  expect(screen.queryByRole('region', BLOCK)).toBeNull();
  expect(screen.queryByText(FAILED)).toBeNull();
});

it.each([
  ['an error', () => { throw httpError(503); }],
  ['an answer without the list', () => ({})],
])('%s: says so, keeps the essays, and "Thử lại" brings the block with the focus', async (_name, broken) => {
  onDrafts = broken;
  open();
  expect(await screen.findByText(FAILED)).toBeTruthy();
  expect(await screen.findByText('Đề a')).toBeTruthy();
  const retry = screen.getByRole('button', { name: 'Thử lại' });
  retry.focus();
  fireEvent.click(retry);
  await waitFor(() => expect(retry.getAttribute('aria-disabled')).toBeNull());
  expect(screen.getByText(FAILED)).toBeTruthy();
  expect(document.activeElement).toBe(retry);

  onDrafts = () => ({ drafts: [draft('mot')] });
  fireEvent.click(retry);
  const box = await block();
  expect(document.activeElement).toBe(box);
  expect(screen.queryByText(FAILED)).toBeNull();
});

it('"Thử lại" that finds nothing leaves the focus on the page heading', async () => {
  onDrafts = () => { throw httpError(500); };
  open();
  const retry = await screen.findByRole('button', { name: 'Thử lại' });
  onDrafts = () => ({ drafts: [] });
  retry.focus();
  fireEvent.click(retry);
  await waitFor(() => expect(screen.queryByText(FAILED)).toBeNull());
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
});

it('the essay list failing does not take the unfinished text away', async () => {
  onDrafts = () => ({ drafts: [draft('mot')] });
  onEssays = () => { throw httpError(500); };
  open();
  expect(await block()).toBeTruthy();
  expect(await screen.findByText('Chưa tải được bài viết của bạn.')).toBeTruthy();
});

it('a refused account gets one message, from the essay list', async () => {
  const refuse = () => { throw httpError(403, 'Hồ sơ đã được lưu trữ.'); };
  onDrafts = refuse;
  onEssays = refuse;
  open();
  expect(await screen.findByText(/Hồ sơ đã được lưu trữ\./)).toBeTruthy();
  expect(screen.queryByText(FAILED)).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Thử lại' })).toHaveLength(1);
});
