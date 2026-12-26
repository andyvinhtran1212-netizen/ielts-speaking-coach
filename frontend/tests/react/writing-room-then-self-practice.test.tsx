// WRITING-ROOM-SELF-PRACTICE-BLANK-1: with the Writing exam room on, a class
// assignment opens in the room while self practice still uses the old editor.
// Opening and closing the first must not leave the second blank.
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''), useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({ useLearnerV2: () => ({ state: 'off', accountId: 'u-1' }) }));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: '' }));

import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';

const A = 'asg-1';
const PROMPT = { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks.' };
const assignment = { id: A, name: 'Bài lớp', status: 'pending', renderer_affinity: 'next', writing_prompts: PROMPT };
let posts: string[];

beforeEach(() => {
  posts = [];
  localStorage.clear(); sessionStorage.clear();
  window.history.replaceState(null, '', `/writing/dashboard?assignment_id=${A}`);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  HTMLDialogElement.prototype.showModal = function showModal() { this.setAttribute('open', ''); };
  HTMLDialogElement.prototype.close = function close() { this.removeAttribute('open'); };
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'test', examRoomSurfaces: ['writing'] });
  vi.stubGlobal('WritingSubmitReceipt', { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() });
  vi.stubGlobal('WC', { escapeHtml: (value: unknown) => String(value ?? '') });
  const read = async (path: string) => {
    if (path === '/api/student/permissions') return { writing: true };
    if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [assignment] };
    if (path === `/api/writing/my-assignments/${A}`) return { assignment, draft: null, timer: { is_timed: false } };
    if (path === '/api/writing/my-essays') return { essays: [] };
    if (path === '/api/writing/prompt-bank') return { enabled: true, prompts: [PROMPT] };
    if (path === '/api/writing/self-practice/eligibility') return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
    return {};
  };
  const write = async (path: string) => {
    posts.push(path);
    if (path.endsWith('/renderer-affinity')) return { renderer_affinity: 'next' };
    if (path.endsWith('/start')) return { started: true, timer: { is_timed: false } };
    if (path === '/api/writing/self-practice/sessions') return { session_id: 'sp-1', prompt_id: 'p-1', draft_text: 'Nháp tự luyện', prompt: PROMPT };
    return {};
  };
  vi.stubGlobal('api', { get: read, getWith: read, post: write, postWith: write, patch: vi.fn(async () => ({})), patchWith: vi.fn(async () => ({ assignment_id: A })) });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const room = () => document.querySelector('[data-writing-exam-room-root]');
const writePrompt = () => document.querySelector<HTMLButtonElement>('[data-pb-write-id="p-1"]');

async function openRoom() {
  render(<><WritingShell /><WritingBehavior /></>);
  await waitFor(() => expect(writePrompt()).toBeTruthy());
  await waitFor(() => expect(room()?.querySelector('#modal-essay-textarea')).toBeTruthy());
}

it('"Viết đề này" opens the editor after a class assignment was opened and closed in the room', async () => {
  await openRoom();
  expect(document.querySelectorAll('#modal-essay-textarea')).toHaveLength(1);
  expect(document.querySelector('main.shell')!.hasAttribute('inert')).toBe(true);
  fireEvent.click(room()!.querySelector('#modal-close')!);
  await waitFor(() => expect(room()).toBeNull());
  expect(document.querySelector('main.shell')!.hasAttribute('inert')).toBe(false);
  fireEvent.click(writePrompt()!);
  await waitFor(() => expect(document.getElementById('modal-content')?.classList.contains('hidden')).toBe(false));
  expect(document.getElementById('submit-modal')!.classList.contains('hidden')).toBe(false);
  expect((document.getElementById('modal-essay-textarea') as HTMLTextAreaElement).value).toBe('Nháp tự luyện');
  expect(posts.filter((path) => path === '/api/writing/self-practice/sessions')).toHaveLength(1);
});

it('"Viết đề này" does not replace an assignment that is still open in the room', async () => {
  await openRoom();
  fireEvent.click(writePrompt()!);
  await waitFor(() => expect(document.body.textContent).toContain('Hãy đóng bài đang mở trước khi mở bài này.'));
  expect(room()?.querySelector('#modal-essay-textarea')).toBeTruthy();
  expect(posts).not.toContain('/api/writing/self-practice/sessions');
});

it('"Viết đề này" without an editor on the page says so and opens nothing on the server', async () => {
  await openRoom();
  fireEvent.click(room()!.querySelector('#modal-close')!);
  await waitFor(() => expect(room()).toBeNull());
  document.getElementById('submit-modal')!.removeAttribute('id');
  fireEvent.click(writePrompt()!);
  await waitFor(() => expect(document.body.textContent).toContain('Chưa mở được khung viết.'));
  expect(posts).not.toContain('/api/writing/self-practice/sessions');
});
