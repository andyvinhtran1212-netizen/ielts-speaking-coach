// Item 396 (ADMIN-V2-5XX-CARD-1): "Lỗi máy chủ 24 giờ" on Việc cần làm (ADMIN_FRAME_V2).
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const errorLogsApi = vi.hoisted(() => ({ getAdminErrorLogStats: vi.fn() }));
vi.mock('client-only', () => ({}));
vi.mock('@/lib/admin-error-logs-api', () => errorLogsApi);
vi.mock('@/lib/admin-ai-api', () => ({
  getAdminAiFailures1h: vi.fn(async () => null),
  getAdminAiUsage1h: vi.fn(async () => null),
}));

import { AdminTodo } from '@/app/(authed-admin)/(overview)/admin/admin-todo';
import { QUEUE_ROWS } from '@/lib/admin-todo-model.mjs';
import { resetAttentionCache } from '@/lib/admin-attention-cache.mjs';

const attention = () => ({
  queues: Object.fromEntries(QUEUE_ROWS.map((r) => [r.key, {
    count: 0, oldest_at: null, overdue: false, error: false, unavailable: false,
  }])),
  classes_week: [], attention_learners: [],
  ops_week: { on_time_rate: { value: 0.5, lowest_cohort_id: null }, inactive_learners: 0, review_wait_median_hours: 1 },
  sources_failed: [], generated_at: '2026-12-21T04:00:00Z',
});
const stats = (block: Record<string, unknown>) => ({ backend_5xx_24h: block });
const api = { get: vi.fn(), getWith: vi.fn() };
const INCIDENTS = '/admin/incidents?source=errors&origin=backend&level=error';

beforeEach(() => {
  resetAttentionCache();
  api.getWith.mockReset();
  api.getWith.mockImplementation(async (path: string) => (path === '/admin/attention' ? attention() : null));
  errorLogsApi.getAdminErrorLogStats.mockReset();
  Object.assign(window, { api });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const card = () => screen.getByTestId('attn-backend-5xx-24h');

describe('item 396: backend 5xx card on Việc cần làm', () => {
  it('shows the route count, danger tone, heaviest route and links straight to the incident inbox', async () => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue(stats({
      routes_affected: 3, severity: 'danger', truncated: false,
      top_routes: [{ url: '/sessions', error_code: 'db_timeout', status_code: 503, rows: 40, minutes: 12 }],
    }));
    render(<AdminTodo />);
    await waitFor(() => expect(card().querySelector('.db-attn-card__count')?.textContent).toBe('3'));
    expect(card().getAttribute('href')).toBe(INCIDENTS);
    expect(card().getAttribute('data-severity')).toBe('danger');
    expect(card().className).toContain('is-danger');
    expect(card().textContent).toContain('Lỗi máy chủ 24 giờ');
    expect(card().textContent).toContain('/sessions · 12 phút · 503 db_timeout');
  });

  it('uses the warning tone and shows 0 only when the read succeeded with no route', async () => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValueOnce(stats({ routes_affected: 1, severity: 'warning', top_routes: [{ url: '/x', minutes: 1 }] }));
    render(<AdminTodo />);
    await waitFor(() => expect(card().getAttribute('data-severity')).toBe('warning'));
    expect(card().className).toContain('is-warning');
    cleanup();
    errorLogsApi.getAdminErrorLogStats.mockResolvedValueOnce(stats({ routes_affected: 0, severity: 'none', top_routes: [] }));
    render(<AdminTodo />);
    await waitFor(() => expect(card().querySelector('.db-attn-card__count')?.textContent).toBe('0'));
    expect(card().textContent).toContain('Không có route lỗi 5xx');
    expect(card().getAttribute('data-severity')).toBe('none');
  });

  it('a failed stats read shows "Không đọc được", never 0, and the queues still load', async () => {
    errorLogsApi.getAdminErrorLogStats.mockRejectedValue(new Error('500'));
    render(<AdminTodo />);
    await waitFor(() => expect(card().querySelector('.db-attn-card__count')?.textContent).toBe('Không đọc được'));
    expect(card().className).toContain('is-lookup-failed');
    expect(card().textContent).not.toMatch(/(^|\D)0(\D|$)/);
    await screen.findByRole('rowheader', { name: /^Bài chờ duyệt$/ });
    expect(screen.queryByText('Chưa tải được việc cần làm')).toBeNull();
  });

  it('a lookup_failed block from the backend also reads "Không đọc được"', async () => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue(stats({ lookup_failed: true, routes_affected: 0 }));
    render(<AdminTodo />);
    await waitFor(() => expect(card().querySelector('.db-attn-card__count')?.textContent).toBe('Không đọc được'));
  });

  it('keeps the card when /admin/attention fails, and Làm mới reads the stats again', async () => {
    api.getWith.mockRejectedValue(new Error('attention down'));
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue(stats({ routes_affected: 2, severity: 'warning', top_routes: [{ url: '/a', minutes: 2 }] }));
    render(<AdminTodo />);
    await screen.findByText('Chưa tải được việc cần làm');
    await waitFor(() => expect(card().querySelector('.db-attn-card__count')?.textContent).toBe('2'));
    expect(errorLogsApi.getAdminErrorLogStats).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => expect(errorLogsApi.getAdminErrorLogStats).toHaveBeenCalledTimes(2));
  });
});

describe('item 396 HOLD: an incomplete read is never "no 5xx route"', () => {
  it('a truncated zero says the read is incomplete, not "Không có route lỗi 5xx"', async () => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue(stats({
      routes_affected: 0, severity: 'none', top_routes: [], truncated: true,
    }));
    render(<AdminTodo />);
    await waitFor(() => expect(card().querySelector('.db-attn-card__count')?.textContent).toBe('Chưa đủ'));
    expect(card().textContent).toContain('Chưa đọc hết error_logs 24 giờ');
    expect(card().textContent).not.toContain('Không có route lỗi 5xx');
    expect(card().getAttribute('data-severity')).toBe('warning');
    expect(card().className).toContain('is-warning');
  });

  it('a full read with zero routes stays a plain 0 with "Không có route lỗi 5xx"', async () => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue(stats({
      routes_affected: 0, severity: 'none', top_routes: [], truncated: false,
    }));
    render(<AdminTodo />);
    await waitFor(() => expect(card().querySelector('.db-attn-card__count')?.textContent).toBe('0'));
    expect(card().textContent).toContain('Không có route lỗi 5xx');
    expect(card().textContent).not.toContain('Chưa đọc hết');
  });

  it.each([
    ['missing', {}],
    ['null', { routes_affected: null }],
    ['non-numeric', { routes_affected: 'n/a' }],
  ])('a %s count reads "Không đọc được", never 0', async (_label, block) => {
    errorLogsApi.getAdminErrorLogStats.mockResolvedValue(stats({ severity: 'none', top_routes: [], truncated: false, ...block }));
    render(<AdminTodo />);
    await waitFor(() => expect(card().querySelector('.db-attn-card__count')?.textContent).toBe('Không đọc được'));
    expect(card().textContent).not.toContain('Không có route lỗi 5xx');
  });
});
