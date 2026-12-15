import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminListeningTests } from '@/app/(authed-admin-listening)/admin/listening/tests/admin-listening-tests';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const makeItem = (
  id: string,
  testId: string,
  testType: 'full' | 'mini' | 'drill' | 'practice',
  extra: Record<string, unknown> = {},
) => ({
  id,
  test_id: testId,
  title: `Listening ${testId}`,
  status: 'published',
  test_type: testType,
  exam_only: false,
  is_public: true,
  section_count: 4,
  audio_ready_count: 3,
  band_target: 7,
  accent_profile: ['UK'],
  created_at: '2026-12-07T00:00:00Z',
  updated_at: '2026-12-08T00:00:00Z',
  ...extra,
});

describe('K-D52-S076 AdminListeningTests Vietnamese labels', () => {
  it('renders localized header, inventory heading, type labels, and empty-accent copy while preserving pinned selectors', async () => {
    const items = [
      makeItem('t1', 'LIS-1', 'full', { band_target: null, accent_profile: [] }),
      makeItem('t2', 'LIS-2', 'mini'),
      makeItem('t3', 'LIS-3', 'drill'),
      makeItem('t4', 'LIS-4', 'practice'),
    ];
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => ({ items, total: items.length, limit: 20, offset: 0 })),
        patch: vi.fn(),
      },
    });

    render(<AdminListeningTests />);

    expect(await screen.findByRole('heading', { name: 'Các bộ đề đã lưu' })).toBeTruthy();
    expect(screen.getByText('Listening · Quản lý kho đề')).toBeTruthy();
    expect(screen.getByText('Danh sách chính thức')).toBeTruthy();

    const table = screen.getByRole('table');
    expect(within(table).getByText('Đề đầy đủ')).toBeTruthy();
    expect(within(table).getByText('Đề ngắn')).toBeTruthy();
    expect(within(table).getByText('Luyện kỹ năng')).toBeTruthy();
    expect(within(table).getByText('Luyện nhanh')).toBeTruthy();
    expect(within(table).getByText('Chưa đặt band · Chưa đặt giọng đọc')).toBeTruthy();

    const typeSelect = screen.getByRole('combobox', { name: 'Loại test' });
    expect(within(typeSelect).getByRole('option', { name: 'Đề đầy đủ' })).toBeTruthy();
    expect(within(typeSelect).getByRole('option', { name: 'Đề ngắn' })).toBeTruthy();

    // Pinned headings, action links, buttons & clarity copy stay intact
    expect(screen.getByRole('heading', { name: 'Kho test Listening' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Import full test' }).getAttribute('href')).toBe('/admin/listening/import-fulltest');
    expect(screen.getByRole('link', { name: 'Import skill drill' }).getAttribute('href')).toBe('/admin/listening/import-drills');
    expect(screen.getAllByRole('link', { name: 'Sections' })).toHaveLength(4);
    expect(screen.getAllByRole('button', { name: 'Ẩn khỏi web' })).toHaveLength(4);
    expect(screen.getByText(/chỉ đếm các section có file riêng, không tính audio full test hoặc bản ghép/)).toBeTruthy();
    expect(screen.getByText('Vẫn có thể gán mock test hoặc giao riêng cho lớp.')).toBeTruthy();

    // Replaced English strings do not leak
    for (const replaced of [
      'Listening · Test operations',
      'Canonical inventory',
      'Test bundles đã lưu',
      'Full test',
      'Mini test',
      'Skill drill',
      'Quick practice',
      'Chưa đặt band · Chưa đặt accent',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized empty state message when no tests match filters', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { get: vi.fn(async () => ({ items: [], total: 0, limit: 20, offset: 0 })), patch: vi.fn() },
    });

    render(<AdminListeningTests />);

    expect(await screen.findByText('Thử bộ lọc khác hoặc nhập một gói đề mới.')).toBeTruthy();
    expect(screen.queryByText('Thử bộ lọc khác hoặc import một pack mới.')).toBeNull();
  });
});
