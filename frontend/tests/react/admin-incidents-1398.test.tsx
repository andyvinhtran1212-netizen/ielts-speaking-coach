import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let searchValue = '';
const pushMock = vi.fn((href: string) => {
  const idx = href.indexOf('?');
  searchValue = idx >= 0 ? href.slice(idx + 1) : '';
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: pushMock }),
  usePathname: () => '/admin/incidents',
  useSearchParams: () => new URLSearchParams(searchValue),
}));

const fetchIncidentGroupsMock = vi.fn();
const postIncidentBulkMock = vi.fn();

vi.mock('@/lib/admin-incidents-api', () => ({
  fetchIncidentGroups: (...args: unknown[]) => fetchIncidentGroupsMock(...args),
  postIncidentBulk: (...args: unknown[]) => postIncidentBulkMock(...args),
}));

import { AdminIncidents } from '@/app/(authed-admin)/(incidents)/admin/incidents/admin-incidents';

const WEB_SHA = 'b'.repeat(40);
const FP_A = '1'.repeat(40);
const FP_B = '2'.repeat(40);

const GROUP_A = {
  source: 'errors' as const,
  fingerprint: FP_A,
  title: 'Lỗi tải trang',
  area: 'Lỗi giao diện · /dashboard',
  level: 'error' as const,
  count: 90,
  learners: 40,
  count_24h: 12,
  learners_24h: 5,
  count_7d: 12,
  learners_7d: 5,
  window_count: 12,
  window_learners: 5,
  is_at_least: false,
  on_current_release: 3,
  first_at: '2026-12-10T00:00:00Z',
  last_at: '2026-12-30T10:00:00Z',
  status: 'new' as const,
  claimed_by_name: null,
  overdue: false,
};

const GROUP_B = {
  ...GROUP_A,
  fingerprint: FP_B,
  title: 'Lỗi cũ bản trước',
  count: 50,
  window_count: 4,
  count_7d: 4,
  on_current_release: 0,
};

beforeEach(() => {
  searchValue = '';
  pushMock.mockClear();
  fetchIncidentGroupsMock.mockReset();
  postIncidentBulkMock.mockReset();
});

afterEach(() => {
  cleanup();
});

it('shows total and 7-day sub-line in all view, release badges, and passes web_release', async () => {
  fetchIncidentGroupsMock.mockResolvedValue({
    items: [GROUP_A, GROUP_B],
    total: 2,
    page: 1,
    page_size: 25,
    counts: { errors: 2, grading: 0, feedback: 0 },
    review_items_open: 0,
    sources_failed: [],
    truncated: false,
    sources_truncated: [],
    window: 'all',
    at_least_sources: [],
    generated_at: '2026-12-30T12:00:00Z',
  });

  render(<AdminIncidents webRelease={WEB_SHA} />);
  expect(await screen.findByText('7 ngày qua: 12')).toBeTruthy();
  expect(screen.getByText('Có trên bản hiện tại')).toBeTruthy();
  expect(screen.getByText('Chưa thấy trên bản hiện tại')).toBeTruthy();
  expect(document.body.textContent).not.toContain('đã hết lỗi');

  const apiQuery = fetchIncidentGroupsMock.mock.calls[0][0] as URLSearchParams;
  expect(apiQuery.get('web_release')).toBe(WEB_SHA);
});

it('shows empty state for filtered window with Xem tất cả button', async () => {
  searchValue = 'window=7d';
  fetchIncidentGroupsMock.mockResolvedValue({
    items: [],
    total: 0,
    page: 1,
    page_size: 25,
    counts: { errors: 0, grading: 0, feedback: 0 },
    review_items_open: 0,
    sources_failed: [],
    truncated: false,
    sources_truncated: [],
    window: '7d',
    at_least_sources: [],
    generated_at: '2026-12-30T12:00:00Z',
  });

  render(<AdminIncidents webRelease={WEB_SHA} />);
  expect(await screen.findByText(/Không có sự cố trong 7 ngày qua/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Xem tất cả' }));
  expect(pushMock).toHaveBeenCalledWith('/admin/incidents');
});

it('sends total expected_count=90 (not window_count=12) for resolve, undo, and bulk select while filtered 7d', async () => {
  searchValue = 'window=7d';
  fetchIncidentGroupsMock.mockResolvedValue({
    items: [GROUP_A, GROUP_B],
    total: 2,
    page: 1,
    page_size: 25,
    counts: { errors: 2, grading: 0, feedback: 0 },
    review_items_open: 0,
    sources_failed: [],
    truncated: false,
    sources_truncated: [],
    window: '7d',
    at_least_sources: [],
    generated_at: '2026-12-30T12:00:00Z',
  });
  postIncidentBulkMock.mockResolvedValue({ changed: 1, conflicts: [], dismiss_failed: [] });

  render(<AdminIncidents webRelease={WEB_SHA} />);
  expect(await screen.findByText('tổng 90')).toBeTruthy();

  // 1) Resolve single group while filtered 7d -> expected_count MUST be 90.
  fireEvent.click(screen.getByLabelText('Chọn nhóm Lỗi tải trang'));
  fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu đã xử lý' }));
  fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
  await waitFor(() => expect(postIncidentBulkMock).toHaveBeenCalledTimes(1));
  expect(postIncidentBulkMock.mock.calls[0][0]).toBe('resolve');
  expect(postIncidentBulkMock.mock.calls[0][1][0].expected_count).toBe(90);

  // 2) Undo (Hoàn tác) -> expected_count MUST be 90.
  fireEvent.click(await screen.findByRole('button', { name: 'Hoàn tác' }));
  await waitFor(() => expect(postIncidentBulkMock).toHaveBeenCalledTimes(2));
  expect(postIncidentBulkMock.mock.calls[1][0]).toBe('reopen');
  expect(postIncidentBulkMock.mock.calls[1][1][0].expected_count).toBe(90);

  // 3) Bulk select all (both groups) & ignore -> expected_count MUST be 90 and 50.
  fireEvent.click(screen.getByLabelText('Chọn tất cả nhóm trên trang'));
  fireEvent.click(screen.getByRole('button', { name: 'Bỏ qua' }));
  fireEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
  await waitFor(() => expect(postIncidentBulkMock).toHaveBeenCalledTimes(3));
  expect(postIncidentBulkMock.mock.calls[2][0]).toBe('ignore');
  expect(postIncidentBulkMock.mock.calls[2][1].map((r: { expected_count: number }) => r.expected_count)).toEqual([90, 50]);
});

it.each([
  ['', '7 ngày qua: ít nhất 12'],
  ['window=24h', 'tổng ít nhất 90'],
])('says "ít nhất" on the small line when that range was cut (%s)', async (query, line) => {
  searchValue = query;
  fetchIncidentGroupsMock.mockResolvedValue({
    items: [{ ...GROUP_A, is_at_least_7d: true, is_at_least_total: true }],
    total: 1,
    page: 1,
    page_size: 25,
    counts: { errors: 1, grading: 0, feedback: 0 },
    review_items_open: 0,
    sources_failed: [],
    truncated: true,
    sources_truncated: ['errors'],
    window: query ? '24h' : 'all',
    at_least_sources: [],
    generated_at: '2026-12-30T12:00:00Z',
  });
  render(<AdminIncidents webRelease={WEB_SHA} />);
  expect(await screen.findByText(line)).toBeTruthy();
});
