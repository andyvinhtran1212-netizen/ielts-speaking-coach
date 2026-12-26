import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// WR-PROMPT-LINK-ACTIONS-1 (D-343): a prompt opened from a link or F5 renders
// before self-practice eligibility arrives; when it lands, the open dialog must
// get its "Viết đề này" / "Tiếp tục nháp" button, once, for the prompt still on
// screen only.

const authState = { status: 'signed-in', user: { id: 'u-link-1' } };
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => authState }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({
  useLearnerV2: () => ({ state: 'on', accountId: 'u-link-1' }),
}));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';

const PROMPTS = [
  { id: 'p-1', task_type: 'task2', title: 'Urban Parks', prompt_text: 'Discuss parks in cities.' },
  { id: 'p-2', task_type: 'task2', title: 'Remote Work', prompt_text: 'Discuss remote work.' },
];

function eligibility(over: Record<string, unknown> = {}) {
  return {
    enabled: true, eligible: true, reason: null, limit: 3, used: 1, remaining: 2,
    quota_date: '2026-12-19', timezone: 'Asia/Saigon', reset_at: '2026-12-20T00:00:00+07:00',
    active_sessions: [], ...over,
  };
}

function setup(elig: () => Promise<unknown>) {
  const getWith = vi.fn(async (path: string) => {
    if (path === '/api/student/permissions') return { writing: true };
    if (path === '/api/writing/my-assignments') return { student: { full_name: 'A' }, assignments: [] };
    if (path === '/api/writing/my-essays') return { essays: [] };
    if (path === '/api/writing/prompt-bank') return { enabled: true, prompts: PROMPTS };
    if (path === '/api/writing/self-practice/eligibility') return elig();
    return {};
  });
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: { get: vi.fn(async () => ({})), getWith, post: vi.fn(async () => ({})), patch: vi.fn(async () => ({})) },
  });
  render(<><WritingShell /><WritingBehavior /></>);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const modal = () => document.getElementById('tip-modal')!;
const footerButtons = () => Array.from(document.querySelectorAll<HTMLButtonElement>('#tip-modal-footer button'));

async function promptReady(id: string) {
  await waitFor(() => {
    expect(modal().classList.contains('hidden')).toBe(false);
    expect(modal().dataset.contentKind).toBe('prompt');
    expect(modal().dataset.contentId).toBe(id);
    expect(modal().dataset.contentState).toBe('ready');
  });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/writing?tab=prompt-bank&prompt=p-1');
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, 'confirm', { configurable: true, value: () => true });
  Object.defineProperty(window, 'WritingSubmitReceipt', {
    configurable: true,
    value: { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() },
  });
  Object.defineProperty(window, 'WC', {
    configurable: true,
    value: { escapeHtml: (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as any).api;
  delete (window as any).WritingSubmitReceipt;
  delete (window as any).WC;
  window.history.replaceState(null, '', '/');
  vi.restoreAllMocks();
});

describe('WR-PROMPT-LINK-ACTIONS-1 — prompt dialog opened by link / reload', () => {
  it('adds "Viết đề này" when eligibility resolves after the dialog is ready', async () => {
    const gate = deferred<unknown>();
    setup(() => gate.promise);
    await promptReady('p-1');
    expect(footerButtons()).toHaveLength(0);

    await act(async () => { gate.resolve(eligibility()); });

    await waitFor(() => expect(footerButtons().map((b) => b.textContent)).toEqual(['Viết đề này']));
    expect(document.getElementById('tip-modal-close')).toBeTruthy();
  });

  it('shows "Tiếp tục nháp" when the prompt has a draft session', async () => {
    const gate = deferred<unknown>();
    setup(() => gate.promise);
    await promptReady('p-1');

    await act(async () => {
      gate.resolve(eligibility({ active_sessions: [{ session_id: 's-1', prompt_id: 'p-1', status: 'in_progress', word_count: 10 }] }));
    });

    await waitFor(() => expect(footerButtons().map((b) => b.textContent)).toEqual(['Tiếp tục nháp']));
  });

  it('keeps only "Đóng" when not eligible', async () => {
    const gate = deferred<unknown>();
    setup(() => gate.promise);
    await promptReady('p-1');

    await act(async () => { gate.resolve(eligibility({ eligible: false, reason: 'no_access' })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(footerButtons()).toHaveLength(0);
    expect(document.getElementById('tip-modal-close')).toBeTruthy();
  });

  it('keeps only "Đóng" when the eligibility read fails', async () => {
    const gate = deferred<unknown>();
    setup(() => gate.promise);
    await promptReady('p-1');

    await act(async () => { gate.reject(Object.assign(new Error('HTTP 500'), { status: 500 })); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(footerButtons()).toHaveLength(0);
  });

  it('closing the dialog before eligibility lands attaches nothing', async () => {
    const gate = deferred<unknown>();
    setup(() => gate.promise);
    await promptReady('p-1');

    fireEvent.click(document.getElementById('tip-modal-close')!);
    await waitFor(() => expect(modal().classList.contains('hidden')).toBe(true));
    await act(async () => { gate.resolve(eligibility()); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(footerButtons()).toHaveLength(0);
  });

  it('switching to another prompt before eligibility lands gives the button of the prompt on screen, not the old one', async () => {
    const gate = deferred<unknown>();
    setup(() => gate.promise);
    await promptReady('p-1');

    await act(async () => {
      window.history.pushState(window.history.state, '', '/writing?tab=prompt-bank&prompt=p-2');
      window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
    });
    await promptReady('p-2');
    // p-1 has a draft; p-2 has none. A button built for the old prompt would read "Tiếp tục nháp".
    await act(async () => {
      gate.resolve(eligibility({ active_sessions: [{ session_id: 's-1', prompt_id: 'p-1', status: 'in_progress', word_count: 10 }] }));
    });

    await waitFor(() => expect(footerButtons().map((b) => b.textContent)).toEqual(['Viết đề này']));
    expect(modal().dataset.contentId).toBe('p-2');
  });

  it('eligibility landing twice leaves exactly one button', async () => {
    const gate = deferred<unknown>();
    let calls = 0;
    setup(() => { calls += 1; return calls === 1 ? gate.promise : Promise.resolve(eligibility()); });
    await promptReady('p-1');

    await act(async () => { gate.resolve(eligibility()); });
    await waitFor(() => expect(footerButtons()).toHaveLength(1));
    // A second landing (tab re-selected) must replace, not stack.
    await act(async () => { fireEvent.click(document.getElementById('tab-prompt-bank')!); });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });

    expect(footerButtons()).toHaveLength(1);
    expect(footerButtons()[0].textContent).toBe('Viết đề này');
  });
});
