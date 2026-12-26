// Item 434A ADMIN-WRITING-RATING-SUMMARY-CARD-1: Báo cáo › Chi phí AI shows the
// average admin star rating per Writing grading model, read independently of
// /admin/ai-usage (D-488, D-498).
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({ search: 'tab=chi-phi-ai&range=30', push: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/admin/reports',
  useSearchParams: () => new URLSearchParams(nav.search),
  useRouter: () => ({ push: nav.push }),
}));

import { AdminReports } from '@/app/(authed-admin)/(reports)/admin/reports/admin-reports';

const RATINGS = '/admin/writing/grade-ratings/summary';
const usage = {
  overall: {
    calls: 10, priced_calls: 8, unpriced_calls: 2, failed_calls: 1, cost_usd: 1.5,
    by_service: { claude: { calls: 8, priced_calls: 8, unpriced_calls: 0, cost_usd: 1.2 } },
  },
  per_user: [],
  meta: { query_limit: 10000, returned_rows: 10, total_matching_rows: 10, truncated: false },
};
const unavailable = () => Object.assign(new Error('Service Unavailable'), { status: 503 });

const api = { getWith: vi.fn() };
let ratings: () => unknown;
let aiUsage: () => unknown;

async function settle() {
  await act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
}

function ratingsSection() {
  return screen.getByRole('region', { name: 'Sao trung bình theo model chấm Writing' });
}

beforeEach(() => {
  nav.search = 'tab=chi-phi-ai&range=30';
  ratings = () => [];
  aiUsage = () => usage;
  api.getWith.mockReset().mockImplementation(async (path: string) => {
    if (path === RATINGS) return ratings();
    if (path.startsWith('/admin/ai-usage')) return aiUsage();
    if (path === '/admin/overview') throw new Error('overview not stubbed');
    throw new Error(`unexpected ${path}`);
  });
  Object.assign(window, { api });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Báo cáo › Chi phí AI · sao trung bình theo model chấm Writing', () => {
  it('reads the summary with no range and says honestly that an empty list may also be an unreadable table', async () => {
    render(<AdminReports />);
    await settle();
    expect(api.getWith).toHaveBeenCalledWith(RATINGS, undefined, { signal: expect.any(AbortSignal) });
    const section = ratingsSection();
    expect(within(section).getByText('Chưa có đánh giá nào, hoặc chưa đọc được bảng đánh giá.')).toBeTruthy();
    expect(within(section).queryByRole('table')).toBeNull();
    // The route reads one unpaged response, so the table must not claim full coverage.
    expect(within(section).queryByText(/toàn thời gian/)).toBeNull();
    expect(within(section).getByText(/^Chưa xác nhận đủ dữ liệu/)).toBeTruthy();
  });

  it('a 503 says the ratings could not be read, offers Thử lại, and retrying reads again', async () => {
    let calls = 0;
    ratings = () => { calls += 1; if (calls === 1) throw unavailable(); return [{ grading_model: 'claude-sonnet-5-5', n: 14, avg_rating: 4.25 }]; };
    render(<AdminReports />);
    await settle();
    const alert = within(ratingsSection()).getByRole('alert');
    expect(alert.textContent).toContain('Chưa đọc được bảng đánh giá');
    expect(within(ratingsSection()).queryByText(/Chưa có đánh giá nào/)).toBeNull();
    // The cost part of the tab is unaffected.
    expect(screen.queryByText('Chưa tải được chi phí AI')).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    await settle();
    expect(calls).toBe(2);
    const row = within(within(ratingsSection()).getByRole('table')).getByRole('row', { name: /claude-sonnet-5-5/ });
    expect(row.textContent).toContain('14');
    expect(row.textContent).toContain('4,3');
  });

  it('counts rated grading runs, marks only models under 10 as "ít mẫu", and never presents the table as fit for comparing models', async () => {
    ratings = () => [
      { grading_model: 'gemini-2.5-pro', n: 3, avg_rating: 2 },
      { grading_model: 'claude-sonnet-5-5', n: 12, avg_rating: 4.5 },
    ];
    render(<AdminReports />);
    await settle();
    const table = within(ratingsSection()).getByRole('table');
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows.map((r) => within(r).getByRole('rowheader').textContent)).toEqual(['claude-sonnet-5-5', 'gemini-2.5-pro']);
    expect(rows[0].textContent).toContain('12');
    expect(rows[0].textContent).toContain('4,5');
    expect(rows[0].textContent).not.toContain('ít mẫu');
    expect(rows[1].textContent).toContain('3');
    expect(rows[1].textContent).toContain('2,0');
    expect(rows[1].textContent).toContain('ít mẫu');
    const section = ratingsSection();
    expect(within(table).getByRole('columnheader', { name: 'Lượt chấm được đánh giá' })).toBeTruthy();
    expect(within(section).queryByText(/Số bài/)).toBeNull();
    // A regraded essay is rated once per feedback version, so the count is runs, not essays.
    expect(within(section).queryByText(/lần đánh giá cuối/)).toBeNull();
    expect(within(section).getByText(/bài chấm lại có thể được tính nhiều lượt/)).toBeTruthy();
    // Even with n >= 10 the coverage warning stays: the read is not paged yet.
    expect(within(section).getByText(/Chưa dùng bảng này để so model\./)).toBeTruthy();
    expect(within(section).getByText(/lượt cũ thiếu tên model được ghi là gemini-2.5-pro/)).toBeTruthy();
  });

  it('an ai-usage failure leaves the ratings table on screen', async () => {
    aiUsage = () => { throw new Error('ai-usage down'); };
    ratings = () => [{ grading_model: 'claude-sonnet-5-5', n: 12, avg_rating: 4 }];
    render(<AdminReports />);
    await settle();
    expect(screen.getByText('Chưa tải được chi phí AI')).toBeTruthy();
    expect(within(within(ratingsSection()).getByRole('table')).getByRole('row', { name: /claude-sonnet-5-5/ })).toBeTruthy();
  });

  it('a foreign ratings answer is an error, not an empty table', async () => {
    ratings = () => ({ rows: [] });
    render(<AdminReports />);
    await settle();
    expect(within(ratingsSection()).getByRole('alert').textContent).toContain('Chưa đọc được bảng đánh giá');
  });

  it('other tabs never read the ratings', async () => {
    nav.search = 'tab=luu-luong&range=7';
    api.getWith.mockImplementation(async (path: string) => {
      if (path === RATINGS) throw new Error('should not be read');
      throw new Error('not stubbed');
    });
    render(<AdminReports />);
    await settle();
    expect(api.getWith).not.toHaveBeenCalledWith(RATINGS, expect.anything(), expect.anything());
    expect(screen.queryByRole('region', { name: 'Sao trung bình theo model chấm Writing' })).toBeNull();
  });
});
