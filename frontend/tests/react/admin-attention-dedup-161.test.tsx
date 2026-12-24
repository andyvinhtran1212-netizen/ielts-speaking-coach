// Item 161 (ADMIN-ATTENTION-DEDUP-1, D-471): opening /admin (frame sidebar +
// Việc cần làm) makes ONE GET /admin/attention, also under StrictMode; Làm mới
// makes exactly one new one.
import { StrictMode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('client-only', () => ({}));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin',
  useSearchParams: () => new URLSearchParams(''),
}));
vi.mock('@/styles/av2/fonts', () => ({ av2FontClass: 'av2-fonts' }));
vi.mock('@/lib/auth/shell-sign-out', () => ({ signOutFromShell: vi.fn(() => Promise.resolve()) }));
// Item 156: the AI grader 1h card reads /admin/ai/*?window=1h on its own; keep it off the /admin/attention count here.
vi.mock('@/lib/admin-ai-api', () => ({
  getAdminAiFailures1h: vi.fn(async () => null),
  getAdminAiUsage1h: vi.fn(async () => null),
}));
vi.mock('@/lib/admin-error-logs-api', () => ({ getAdminErrorLogStats: vi.fn(async () => null) }));
const auth = vi.hoisted(() => ({ id: 'admin-a' }));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: auth.id, email: `${auth.id}@example.test` }, signOut: vi.fn() }),
}));

import { AdminTodo } from '@/app/(authed-admin)/(overview)/admin/admin-todo';
import { AdminFrame } from '@/components/admin/admin-frame';
import { resetAttentionCache } from '@/lib/admin-attention-cache.mjs';
import { QUEUE_ROWS } from '@/lib/admin-todo-model.mjs';

const ok = (count: number | null) => ({ count, oldest_at: null, overdue: false, error: false, unavailable: false });
const body = (regrade: number) => ({
  queues: { ...Object.fromEntries(QUEUE_ROWS.map((r) => [r.key, ok(0)])), regrade_new: ok(regrade) },
  classes_week: [], attention_learners: [], sources_failed: [], generated_at: '2026-12-21T10:00:00Z',
  ops_week: { on_time_rate: null, inactive_learners: 0, review_wait_median_hours: null },
});
const api = { get: vi.fn(), getWith: vi.fn(), post: vi.fn() };
const attentionCalls = () => api.getWith.mock.calls.filter(([path]) => path === '/admin/attention').length;

beforeEach(() => {
  resetAttentionCache();
  auth.id = 'admin-a';
  let n = 0;
  api.getWith.mockReset().mockImplementation(async (path: string) => {
    if (path === '/admin/settings/thresholds') return { items: [] };
    n += 1;
    return body(n === 1 ? 2 : 6);
  });
  api.post.mockReset().mockResolvedValue({ ok: true });
  Object.assign(window, { api, __AVER_RUNTIME_CONFIG__: { environment: 'staging' } });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('one /admin/attention per page open (item 161)', () => {
  it('frame sidebar and Việc cần làm share one request, under StrictMode too; Làm mới reads once more', async () => {
    render(<StrictMode><AdminFrame><AdminTodo /></AdminFrame></StrictMode>);
    const regrade = await screen.findByRole('rowheader', { name: 'Yêu cầu chấm lại' });
    await waitFor(() => expect(within(regrade.closest('tr') as HTMLElement).queryByText('2')).toBeTruthy());
    // Give the frame's deferred read time to run; it must reuse the shared answer.
    await new Promise((r) => setTimeout(r, 50));
    expect(attentionCalls()).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect(within(screen.getByRole('rowheader', { name: 'Yêu cầu chấm lại' }).closest('tr') as HTMLElement).queryByText('6')).toBeTruthy());
    expect(attentionCalls()).toBe(2);
  });

  it('a slow answer of the previous account is never shown to, or kept for, the next one', async () => {
    let finishA: (v: unknown) => void = () => {};
    const sent: string[] = [];
    api.getWith.mockReset().mockImplementation((path: string) => {
      if (path === '/admin/settings/thresholds') return Promise.resolve({ items: [] });
      sent.push(auth.id);
      if (auth.id === 'admin-a') return new Promise((r) => { finishA = r; });
      return Promise.resolve(body(4));
    });
    const view = () => <StrictMode><AdminFrame><AdminTodo key={auth.id} /></AdminFrame></StrictMode>;
    const { rerender } = render(view());
    await waitFor(() => expect(sent).toEqual(['admin-a']));
    auth.id = 'admin-b';                       // the session changes while A's read waits
    rerender(view());
    const regrade = await screen.findByRole('rowheader', { name: 'Yêu cầu chấm lại' });
    await waitFor(() => expect(within(regrade.closest('tr') as HTMLElement).queryByText('4')).toBeTruthy());
    finishA(body(99));                         // A's answer lands late
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText('99')).toBeNull();
    // B opens the page again within 30 s: B's own answer, never A's.
    cleanup();
    render(view());
    const again = await screen.findByRole('rowheader', { name: 'Yêu cầu chấm lại' });
    await waitFor(() => expect(within(again.closest('tr') as HTMLElement).queryByText('4')).toBeTruthy());
    expect(screen.queryByText('99')).toBeNull();
    expect(sent).toEqual(['admin-a', 'admin-b']);
  });
});
