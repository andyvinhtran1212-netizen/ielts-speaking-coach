// D-442 CORE-PLAYER-LEGACY-RETIRED-GUARD-1, Writing: an assignment the server
// pinned to the removed /pages/writing-dashboard.html must not be sent there
// (the old URL maps back to /writing/dashboard). The learner stays on the
// list with a notice that keeps the assignment and draft (no auto-close
// promise: the 24 h editor lease does not close the assignment); logged once.
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const searchState = vi.hoisted(() => new URLSearchParams());
vi.mock('next/navigation', () => ({ useSearchParams: () => searchState, useRouter: () => ({ push: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'u-retired-1' } }) }));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/learner/skill-hub/use-learner-v2', () => ({ useLearnerV2: () => ({ state: 'on', accountId: 'u-retired-1' }) }));

import { WritingShell } from '@/app/(authed-writing)/writing/dashboard/page-shell';
import { WritingBehavior } from '@/app/(authed-writing)/writing/dashboard/writing-behavior';
import { CORE_PLAYER_RETIRED_WRITING_MESSAGE } from '@/components/core-player-retired-notice';

let replace: ReturnType<typeof vi.fn>;
let reportError: ReturnType<typeof vi.fn>;

beforeEach(() => {
  sessionStorage.clear(); localStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(window, 'confirm', { configurable: true, value: () => true });
  Object.defineProperty(window, 'WritingSubmitReceipt', {
    configurable: true,
    value: { begin: vi.fn(), read: () => null, list: () => [], remove: vi.fn(), normalizeAck: vi.fn() },
  });
  Object.defineProperty(window, 'WC', { configurable: true, value: { escapeHtml: (value: unknown) => String(value ?? '') } });
  window.history.replaceState({}, '', '/writing/dashboard?assignment_id=a-t2');
  replace = vi.fn();
  reportError = vi.fn();
  vi.stubGlobal('location', { ...window.location, search: '?assignment_id=a-t2', replace, assign: vi.fn(), reload: vi.fn() });
  (window as any).aver = { reportError };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  for (const key of ['api', 'WritingSubmitReceipt', 'WC', 'aver']) delete (window as any)[key];
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
});

function mount(affinity: 'legacy' | 'next', dueAt: string | null = null) {
  const detail = {
    assignment: { id: 'a-t2', created_at: '2026-12-04T00:00:00Z', due_at: dueAt, writing_prompts: { id: 'pa', task_type: 'task2', title: 'Assigned T2', prompt_text: 'Assigned topic' } },
    draft: { draft_text: '' },
    // The legacy case is an untimed assignment (no timer), the one the lease expiry never closes.
    timer: affinity === 'legacy' ? null : { time_limit_minutes: 40, remaining_seconds: 2400 },
  };
  const api = {
    get: vi.fn(async (path: string) => (path === '/api/writing/my-assignments/a-t2' ? detail : {})),
    getWith: vi.fn(async (path: string) => {
      if (path === '/api/student/permissions') return { writing: true };
      if (path === '/api/writing/my-assignments') {
        return { student: { full_name: 'Học viên A' }, assignments: [{ id: 'a-t2', status: 'in_progress', created_at: '2026-12-04T00:00:00Z', due_at: dueAt, writing_prompts: { id: 'pa', task_type: 'task2', title: 'Assigned T2', prompt_text: 'Assigned topic' } }] };
      }
      if (path === '/api/writing/my-essays') return { essays: [] };
      if (path === '/api/writing/my-assignments/a-t2') return detail;
      return {};
    }),
    postWith: vi.fn(async (path: string) => (path.endsWith('/start') ? { started: true, timer: { time_limit_minutes: 40, remaining_seconds: 2400 } } : {})),
    post: vi.fn(async (path: string) => (path.endsWith('/renderer-affinity') ? { renderer_affinity: affinity } : {})),
    patch: vi.fn(async () => ({})),
  };
  Object.defineProperty(window, 'api', { configurable: true, value: api });
  render(<><WritingShell /><WritingBehavior /></>);
  return api;
}

it('an assignment pinned to the retired legacy editor shows the notice on the list and never navigates', async () => {
  const api = mount('legacy');
  await waitFor(() => expect(document.getElementById('writing-submit-notice')?.textContent).toContain(CORE_PLAYER_RETIRED_WRITING_MESSAGE));
  expect(api.post).toHaveBeenCalledWith('/api/writing/my-assignments/a-t2/renderer-affinity', { renderer_affinity: 'next' });
  expect(document.getElementById('modal-content')?.classList.contains('hidden') ?? true).toBe(true);
  expect(document.body.textContent).not.toMatch(/Bắt đầu lượt mới/);
  // An untimed assignment is not closed by the lease expiry: no promise that it closes,
  // and the notice neither starts, saves nor abandons the assignment or its draft.
  expect(document.getElementById('writing-submit-notice')?.textContent).not.toMatch(/tự đóng/);
  expect(api.postWith.mock.calls.map(([path]) => path)).toEqual([]);
  expect(api.patch).not.toHaveBeenCalled();
  expect(api.post.mock.calls.map(([path]) => path)).toEqual(['/api/writing/my-assignments/a-t2/renderer-affinity']);
  expect(replace).not.toHaveBeenCalled();
  expect(reportError).toHaveBeenCalledTimes(1);
  expect(reportError.mock.calls[0][1]).toEqual({ type: 'core_player_legacy_retired', surface: 'writing_assignment', attempt_id: 'a-t2' });
});

it('promises no reopening time when the deadline comes before the old editor session ends', async () => {
  const dueAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const api = mount('legacy', dueAt);
  await waitFor(() => expect(document.getElementById('writing-submit-notice')?.textContent).toContain(CORE_PLAYER_RETIRED_WRITING_MESSAGE));
  const text = document.getElementById('writing-submit-notice')?.textContent || '';
  expect(text).not.toMatch(/24 giờ|tự đóng/);
  expect(text).toContain('nếu bài vẫn còn nhận');
  expect(api.postWith).not.toHaveBeenCalled();
  expect(api.patch).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
});

it('a Next assignment opens the editor as before', async () => {
  mount('next');
  await waitFor(() => expect(document.getElementById('modal-prompt-title')?.textContent).toBe('Assigned T2'));
  expect(document.body.textContent).not.toContain(CORE_PLAYER_RETIRED_WRITING_MESSAGE);
  expect(replace).not.toHaveBeenCalled();
  expect(reportError).not.toHaveBeenCalled();
});
