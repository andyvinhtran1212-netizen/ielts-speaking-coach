// Item 156 bổ sung (AI-GRADER-1H-CARD-V2-1): "Máy chấm 1 giờ qua" on Việc cần làm (ADMIN_FRAME_V2).
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const errorLogsApi = vi.hoisted(() => ({ getAdminErrorLogStats: vi.fn() }));
const aiApi = vi.hoisted(() => ({
  getAdminAiFailures1h: vi.fn(),
  getAdminAiUsage1h: vi.fn(),
}));

vi.mock('client-only', () => ({}));
vi.mock('@/lib/admin-error-logs-api', () => errorLogsApi);
vi.mock('@/lib/admin-ai-api', () => aiApi);

import { AdminTodo } from '@/app/(authed-admin)/(overview)/admin/admin-todo';
import { QUEUE_ROWS } from '@/lib/admin-todo-model.mjs';
import { resetAttentionCache } from '@/lib/admin-attention-cache.mjs';

const attention = () => ({
  queues: Object.fromEntries(QUEUE_ROWS.map((r) => [r.key, {
    count: 0, oldest_at: null, overdue: false, error: false, unavailable: false,
  }])),
  classes_week: [], attention_learners: [],
  ops_week: { on_time_rate: { value: 0.5, lowest_cohort_id: null }, inactive_learners: 0, review_wait_median_hours: 1 },
  sources_failed: [], generated_at: '2026-12-24T03:00:00Z',
});
const ok5xx = () => ({ backend_5xx_24h: { routes_affected: 0, severity: 'none', top_routes: [], truncated: false, lookup_failed: false } });
const api = { get: vi.fn(), getWith: vi.fn() };

beforeEach(() => {
  resetAttentionCache();
  api.getWith.mockReset();
  api.getWith.mockImplementation(async (path: string) => (path === '/admin/attention' ? attention() : null));
  errorLogsApi.getAdminErrorLogStats.mockReset();
  errorLogsApi.getAdminErrorLogStats.mockResolvedValue(ok5xx());
  aiApi.getAdminAiFailures1h.mockReset();
  aiApi.getAdminAiUsage1h.mockReset();
  Object.assign(window, { api });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const aiCard = () => screen.getByTestId('attn-ai-grader-1h');
const b5xxCard = () => screen.getByTestId('attn-backend-5xx-24h');

describe('item 156 (AI-GRADER-1H-CARD-V2-1): AI grader 1h card on Việc cần làm', () => {
  it('shows green ok status beside the 5xx card with optional call count context', async () => {
    aiApi.getAdminAiFailures1h.mockResolvedValue({ store_status: 'ok', by_provider_feature: [] });
    aiApi.getAdminAiUsage1h.mockResolvedValue({ totals: { calls: 15 } });

    render(<AdminTodo />);
    await waitFor(() => expect(aiCard().getAttribute('data-severity')).toBe('ok'));
    expect(aiCard().className).toContain('is-ok');
    expect(aiCard().getAttribute('href')).toBe('/admin/ai-models');
    expect(within(aiCard()).getByText('Ổn')).toBeTruthy();
    expect(within(aiCard()).getByText('Máy chấm 1 giờ qua')).toBeTruthy();
    expect(within(aiCard()).getByText(/Máy chấm ổn trong 1 giờ qua · 15 lần gọi/)).toBeTruthy();
    expect(b5xxCard().parentElement).toBe(aiCard().parentElement);
  });

  it('shows yellow warning on 3 fallbacks (tolerating usage error) and red danger on 2 finals', async () => {
    aiApi.getAdminAiFailures1h.mockResolvedValueOnce({
      store_status: 'ok',
      by_provider_feature: [
        { provider: 'anthropic', feature: 'speaking_grading', retry: 0, fallback: 2, final: 0 },
        { provider: 'gemini', feature: 'speaking_grading', retry: 0, fallback: 1, final: 0 },
      ],
    });
    aiApi.getAdminAiUsage1h.mockRejectedValueOnce(new Error('usage down'));

    render(<AdminTodo />);
    await waitFor(() => expect(aiCard().getAttribute('data-severity')).toBe('warning'));
    expect(aiCard().className).toContain('is-warning');
    expect(within(aiCard()).getByText('3')).toBeTruthy();
    expect(within(aiCard()).getByText(/Speaking: 3 lần phải chuyển máy chấm trong 1 giờ qua/)).toBeTruthy();

    cleanup();
    aiApi.getAdminAiFailures1h.mockResolvedValueOnce({
      store_status: 'ok',
      by_provider_feature: [
        { provider: 'anthropic', feature: 'speaking_grading', retry: 0, fallback: 3, final: 2 },
      ],
    });
    aiApi.getAdminAiUsage1h.mockResolvedValueOnce({ totals: { calls: 9 } });

    render(<AdminTodo />);
    await waitFor(() => expect(aiCard().getAttribute('data-severity')).toBe('danger'));
    expect(aiCard().className).toContain('is-danger');
    expect(within(aiCard()).getByText('2')).toBeTruthy();
    expect(within(aiCard()).getByText(/Speaking: 2 bài hỏng hẳn trong 1 giờ qua · 9 lần gọi/)).toBeTruthy();
  });

  it('a failed failures read (or non-ok store_status) affects only this card, never shows 0 or "ổn", and leaves 5xx + queues intact', async () => {
    aiApi.getAdminAiFailures1h.mockRejectedValueOnce(new Error('network down'));
    aiApi.getAdminAiUsage1h.mockResolvedValueOnce({ totals: { calls: 5 } });

    render(<AdminTodo />);
    await waitFor(() => expect(aiCard().getAttribute('data-severity')).toBe('warning'));
    expect(aiCard().className).toContain('is-lookup-failed');
    expect(within(aiCard()).getByText('⚠')).toBeTruthy();
    expect(aiCard().textContent).not.toMatch(/ổn/i);
    expect(aiCard().textContent).not.toMatch(/(^|\D)0(\D|$)/);
    await waitFor(() => expect(b5xxCard().querySelector('.db-attn-card__count')?.textContent).toBe('0'));
    await screen.findByRole('rowheader', { name: /^Bài chờ duyệt$/ });
    expect(screen.queryByText('Chưa tải được việc cần làm')).toBeNull();

    cleanup();
    aiApi.getAdminAiFailures1h.mockResolvedValueOnce({ store_status: 'not_migrated', by_provider_feature: [] });
    aiApi.getAdminAiUsage1h.mockResolvedValueOnce({ totals: { calls: 0 } });

    render(<AdminTodo />);
    await waitFor(() => expect(aiCard().getAttribute('data-severity')).toBe('warning'));
    expect(within(aiCard()).getByText('⚠')).toBeTruthy();
    expect(aiCard().textContent).not.toMatch(/ổn/i);
    expect(aiCard().textContent).not.toMatch(/(^|\D)0(\D|$)/);
  });

  it('keeps the card when /admin/attention fails, and clicking "Làm mới" reads failures and usage again', async () => {
    api.getWith.mockRejectedValue(new Error('attention down'));
    aiApi.getAdminAiFailures1h
      .mockResolvedValueOnce({ store_status: 'ok', by_provider_feature: [] })
      .mockResolvedValueOnce({
        store_status: 'ok',
        by_provider_feature: [{ provider: 'anthropic', feature: 'writing_grading', retry: 0, fallback: 0, final: 2 }],
      });
    aiApi.getAdminAiUsage1h
      .mockResolvedValueOnce({ totals: { calls: 4 } })
      .mockResolvedValueOnce({ totals: { calls: 11 } });

    render(<AdminTodo />);
    await screen.findByText('Chưa tải được việc cần làm');
    await waitFor(() => expect(aiCard().getAttribute('data-severity')).toBe('ok'));
    expect(aiApi.getAdminAiFailures1h).toHaveBeenCalledTimes(1);
    expect(aiApi.getAdminAiUsage1h).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect(aiApi.getAdminAiFailures1h).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(aiApi.getAdminAiUsage1h).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(aiCard().getAttribute('data-severity')).toBe('danger'));
    expect(within(aiCard()).getByText(/Writing: 2 bài hỏng hẳn trong 1 giờ qua · 11 lần gọi/)).toBeTruthy();
  });
});
