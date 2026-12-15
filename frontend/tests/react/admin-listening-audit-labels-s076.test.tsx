import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminListeningAudit } from '@/app/(authed-admin-listening)/admin/listening/audit/admin-listening-audit';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const makeRow = (id: string, testId: string, status: 'draft' | 'published' | 'archived') => ({
  id,
  test_id: testId,
  title: `Listening ${testId}`,
  status,
  test_type: 'full',
  exam_only: false,
  section_count: 4,
  audio_ready_count: 4,
  accent_profile: [],
  band_target: 7,
  created_at: '2026-12-07T00:00:00Z',
  updated_at: '2026-12-08T00:00:00Z',
});

describe('K-D52-S076 AdminListeningAudit Vietnamese labels', () => {
  it('renders localized eyebrows, inventory heading, status pills, and live counts while keeping pinned selectors', async () => {
    const items = [
      makeRow('t1', 'LIS-1', 'draft'),
      makeRow('t2', 'LIS-2', 'published'),
      makeRow('t3', 'LIS-3', 'archived'),
    ];
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/admin/listening/tests?')) {
        return { items, total: items.length, limit: 100, offset: 0 };
      }
      if (url === '/admin/listening/tests/t1/audit') {
        return {
          uuid: 't1',
          test_id: 'LIS-1',
          title: 'Listening LIS-1',
          status: 'draft',
          test_type: 'full',
          question_count: 40,
          section_count: 4,
          live: {
            issues: [
              { q_num: 1, dimension: 'audio', severity: 'error', code: 'err_1', message: 'e1', resolved: false },
              { q_num: 2, dimension: 'audio', severity: 'error', code: 'err_2', message: 'e2', resolved: false },
              { q_num: 3, dimension: 'audio', severity: 'warning', code: 'warn_1', message: 'w1', resolved: false },
            ],
            health: { error_count: 2, warning_count: 1, status: 'has_issues' },
          },
          saved: null,
        };
      }
      if (url === '/admin/listening/tests/t2/audit') {
        return {
          uuid: 't2',
          test_id: 'LIS-2',
          title: 'Listening LIS-2',
          status: 'published',
          test_type: 'full',
          question_count: 40,
          section_count: 4,
          live: { issues: [], health: { error_count: 0, warning_count: 0, status: 'passed' } },
          saved: null,
        };
      }
      throw new Error('503 fixture lookup');
    });

    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminListeningAudit />);

    expect(await screen.findByText('2 lỗi · 1 cảnh báo')).toBeTruthy();
    expect(screen.getByText('0 lỗi · 0 cảnh báo')).toBeTruthy();

    expect(screen.getByText('Listening · Kiểm soát chất lượng')).toBeTruthy();
    expect(screen.getByText('Ranh giới đối chiếu')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Danh sách kiểm tra chất lượng' })).toBeTruthy();

    const table = screen.getByRole('table');
    expect(within(table).getByText('Nháp')).toBeTruthy();
    expect(within(table).getByText('Đã phát hành')).toBeTruthy();
    expect(within(table).getByText('Đã lưu trữ')).toBeTruthy();

    // Localized headings, buttons, data-labels & lookup labels
    expect(screen.getByRole('heading', { name: 'Audit chất lượng toàn bộ kho test' })).toBeTruthy();
    expect(screen.getByRole('combobox', { name: 'Trạng thái trực tiếp' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại 1 mục lỗi' })).toBeTruthy();
    expect(within(table).getAllByText('Không tra được').length).toBeGreaterThanOrEqual(1);
    expect(within(table).getAllByRole('button', { name: 'Đọc lại GET' }).length).toBe(3);

    const row1 = table.querySelector('tr[data-test-id="t1"]')!;
    expect(row1.querySelector('td[data-label="Kiểm tra trực tiếp"]')).toBeTruthy();
    expect(row1.querySelector('td[data-label="Kiểm tra đã lưu"]')).toBeTruthy();

    // Replaced English strings do not leak
    for (const replaced of [
      'Listening · Quality operations',
      'Evidence boundary',
      'Test health inventory',
      'Live structural',
      'Saved full audit',
      'Live health',
      'Lookup failed',
      'Retry 1 lookup failed',
      'Draft',
      'Published',
      'Archived',
      '2 error · 1 warning',
      '0 error · 0 warning',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });
});
