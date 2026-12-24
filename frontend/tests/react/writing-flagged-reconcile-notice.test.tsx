// After a lost submit answer the dashboard asks the server what happened to the
// essay. An essay the server took but will not grade must be told as such.
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => {
  const auth = { status: 'signed-in', user: { id: 'u-1' } };
  return { useAuth: () => auth };
});
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const A = 'asg-1';
const FLAGGED = 'Bài đã nộp nhưng không được chấm do bài quá ngắn. Bạn vui lòng kiểm tra lại bài viết.';
const FLAGGED_NOTICE = `${FLAGGED} Nếu bạn nghĩ đây là lỗi, vui lòng liên hệ giáo viên.`;
const OK_NOTICE = 'Đã đối chiếu: bài viết của bạn đã được nộp thành công.';
const ack = (id: string, flagged: boolean) => ({
  essay_id: `e-${id}`, assignment_id: id, status: 'submitted', is_flagged: flagged, flag_reasons: [],
  message: flagged ? FLAGGED : 'Bài viết đã được nộp. Bạn sẽ nhận kết quả sớm.', replayed: true,
});
const listed = { id: A, name: 'Bài thử', status: 'pending', writing_prompts: { task_type: 'task2', title: 'Đề', prompt_text: 'Viết.' } };
let submission: (id: string) => unknown;
let api: any;

beforeAll(async () => { await import('../../public/js/writing-submit-receipt.js' as string); });
beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, 'confirm', { configurable: true, value: () => true });
  (window as any).WC = { escapeHtml: (value: unknown) => String(value ?? '') };
  const read = async (path: string) => {
    const found = path.match(/my-assignments\/([^/]+)\/submission\?/);
    if (found) return submission(found[1]);
    if (path === '/api/student/permissions') return { writing: true };
    if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [listed] };
    if (path === '/api/writing/my-essays') return { essays: [] };
    if (path === `/api/writing/my-assignments/${A}`) {
      return { assignment: listed, draft: { draft_text: '', updated_at: '2026-11-30T08:00:00Z' }, timer: { is_timed: false } };
    }
    return {};
  };
  const write = async (path: string) => {
    if (path.endsWith('/submit')) throw new TypeError('Failed to fetch');
    return { assignment_id: A, renderer_affinity: 'next', started: true, timer: { is_timed: false }, issues: [] };
  };
  api = { get: vi.fn(read), getWith: vi.fn(read), post: vi.fn(write), postWith: vi.fn(write), patch: vi.fn(write), patchWith: vi.fn(write) };
  (window as any).api = api;
});
afterEach(() => {
  cleanup();
  for (const id of [A, 'asg-2']) (window as any).WritingSubmitReceipt.remove('u-1', id);
  window.localStorage.clear();
  window.sessionStorage.clear();
  delete (window as any).api;
  delete (window as any).WC;
  delete (window as any).__AVER_RUNTIME_CONFIG__;
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

/** The dashboard as opened from an assignment card (`assignment`) or on its own. */
const openPage = ({ assignment = false, room = false } = {}) => {
  window.history.replaceState(null, '', `/writing/dashboard${assignment ? `?assignment_id=${A}` : ''}`);
  (window as any).__AVER_RUNTIME_CONFIG__ = { examRoomSurfaces: room ? ['writing'] : [] };
  render(<><WritingShell /><WritingBehavior /></>);
};
const submits = () => api.postWith.mock.calls.filter(([path]: [string]) => path.endsWith('/submit')).length;
const notice = () => document.getElementById('writing-submit-notice')!;
const keepReceipt = (id: string) => (window as any).WritingSubmitReceipt.begin('u-1', id, 'An essay.');
const shows = async (flagged: boolean) => {
  await waitFor(() => expect(notice().firstChild?.textContent).toBe(flagged ? FLAGGED_NOTICE : OK_NOTICE));
  expect(notice().className).toContain(flagged ? 'is-warning' : 'is-success');
};

it.each([true, false])('submit answer lost, server has the essay, not graded: %s', async (flagged) => {
  submission = () => ack(A, flagged);
  openPage({ assignment: true });
  await waitFor(() => expect(document.getElementById('modal-content')!.classList.contains('hidden')).toBe(false));
  (document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value = 'My essay.';
  fireEvent.click(document.getElementById('modal-btn-submit')!);
  await shows(flagged);
  expect(submits()).toBe(1);
});

it.each([true, false])('page reopened with a submit still unconfirmed, not graded: %s', async (flagged) => {
  submission = () => ack(A, flagged);
  keepReceipt(A);
  openPage();
  await shows(flagged);
});

it.each([A, 'asg-2'])('two unconfirmed submits, only %s not graded: no plain success', async (notGraded) => {
  submission = (id) => ack(id, id === notGraded);
  keepReceipt(A);
  keepReceipt('asg-2');
  openPage();
  await shows(true);
  expect(submits()).toBe(0);
});

it.each([
  ['editor', false, true], ['editor', false, false], ['exam room', true, true], ['exam room', true, false],
])('assignment opened in the %s with a submit still unconfirmed (room %s), not graded: %s', async (_name, room, flagged) => {
  let reads = 0;
  submission = () => { reads += 1; if (reads === 1) throw new TypeError('Failed to fetch'); return ack(A, flagged); };
  keepReceipt(A);
  openPage({ assignment: true, room });
  await shows(flagged);
  expect(reads).toBe(2);
  expect(submits()).toBe(0);
});
