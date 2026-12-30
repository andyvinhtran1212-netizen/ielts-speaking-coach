// Item 557: Back can now swap the Writing page for a new screen, and the editor
// saves 3 s after the last key. What was typed in between must still be sent.
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/font/google', () => ({
  Source_Sans_3: () => ({ variable: '--font-sans', className: 'font-sans' }),
  Source_Serif_4: () => ({ variable: '--font-serif', className: 'font-serif' }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  usePathname: () => '/writing/dashboard',
}));
vi.mock('@/components/learner/lazy-page', () => ({ lazyPage: () => function LazyHub() { return <p>the hub</p>; } }));
const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'u-1', email: null } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/auth/auth-me-single-flight.mjs', () => ({
  getAuthMeProfile: (id: string) => ({ id, learner_v2_enabled: true }),
  subscribeAuthMeProfile: () => () => {},
  sharedAuthMe: vi.fn(),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));

import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { SkillHubSwitch } from '@/components/learner/skill-hub/skill-hub-switch';

const PROMPT = { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks.' };
const DRAFT = '/api/writing/self-practice/sessions/sp-1/draft';
let patch: ReturnType<typeof vi.fn>;
let patchWith: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('WritingSubmitReceipt', { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() });
  vi.stubGlobal('WC', { escapeHtml: (value: unknown) => String(value ?? '') });
  patch = vi.fn(async () => ({ session_id: 'sp-1' }));
  patchWith = vi.fn(async () => ({ session_id: 'sp-1' }));
  const read = async (path: string) => {
    if (path === '/api/student/permissions') return { writing: true };
    if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
    if (path === '/api/writing/my-essays') return { essays: [] };
    if (path === '/api/writing/prompt-bank') return { enabled: true, prompts: [PROMPT] };
    if (path === '/api/writing/self-practice/eligibility') return { enabled: true, eligible: true, limit: 3, used: 0, remaining: 3, active_sessions: [] };
    return {};
  };
  const post = async (path: string) => (path === '/api/writing/self-practice/sessions'
    ? { session_id: 'sp-1', prompt_id: 'p-1', draft_text: 'Nháp cũ', prompt: PROMPT } : {});
  vi.stubGlobal('api', { get: read, getWith: read, post, postWith: post, patch, patchWith });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

async function openAndType(text: string) {
  window.history.replaceState(null, '', '/writing/dashboard?self_practice_prompt_id=p-1');
  render(<SkillHubSwitch skill="writing"><WritingShell /><WritingBehavior /></SkillHubSwitch>);
  const area = () => document.getElementById('modal-essay-textarea') as HTMLTextAreaElement;
  await waitFor(() => expect(area()?.value).toBe('Nháp cũ'));
  fireEvent.input(area(), { target: { value: text } });
}

it('Back to a new screen sends the text typed since the last save, once', async () => {
  await openAndType('Nháp cũ và chữ vừa gõ');
  expect(patch).not.toHaveBeenCalled();
  window.history.replaceState(null, '', '/writing/dashboard');
  act(() => { window.dispatchEvent(new PopStateEvent('popstate')); });
  expect(screen.getByText('the hub')).toBeTruthy();
  expect(document.getElementById('modal-essay-textarea')).toBeNull();
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch.mock.calls[0]).toEqual([DRAFT, expect.objectContaining({ draft_text: 'Nháp cũ và chữ vừa gõ' })]);
});

it('leaving the document sends it with keepalive', async () => {
  await openAndType('Chữ cuối cùng');
  window.dispatchEvent(new Event('pagehide'));
  expect(patchWith).toHaveBeenCalledTimes(1);
  expect(patchWith.mock.calls[0]).toEqual([
    DRAFT, expect.objectContaining({ draft_text: 'Chữ cuối cùng' }), undefined, expect.objectContaining({ keepalive: true }),
  ]);
});

it('nothing typed: leaving sends nothing', async () => {
  window.history.replaceState(null, '', '/writing/dashboard?self_practice_prompt_id=p-1');
  render(<SkillHubSwitch skill="writing"><WritingShell /><WritingBehavior /></SkillHubSwitch>);
  await waitFor(() => expect((document.getElementById('modal-essay-textarea') as HTMLTextAreaElement)?.value).toBe('Nháp cũ'));
  window.dispatchEvent(new Event('pagehide'));
  window.dispatchEvent(new PopStateEvent('popstate'));
  expect(patch).not.toHaveBeenCalled();
  expect(patchWith).not.toHaveBeenCalled();
});

it.each([[true, 1, []], [false, 0, []], [true, 1, ['writing']]])('closing the editor: draft saved %s, goes to the new prompt bank %i time, rooms on: %j', async (ok, times, examRoomSurfaces) => {
  vi.stubGlobal('__AVER_RUNTIME_CONFIG__', { environment: 'test', examRoomSurfaces });
  const assign = vi.fn();
  if (!ok) patch.mockRejectedValue(new Error('down'));
  await openAndType('Đã gõ xong');
  vi.stubGlobal('location', { assign, href: window.location.href, origin: window.location.origin, pathname: '/writing/dashboard', search: '', hash: '' });
  fireEvent.click(document.getElementById('modal-close')!);
  await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
  await act(async () => { await new Promise((done) => setTimeout(done, 20)); });
  expect(assign.mock.calls).toEqual(times ? [['/writing/dashboard?tab=prompt-bank']] : []);
});
