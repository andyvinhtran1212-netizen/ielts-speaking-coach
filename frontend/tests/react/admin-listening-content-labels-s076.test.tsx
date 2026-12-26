import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, refresh: vi.fn() }),
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

import { AdminListeningContent } from '@/app/(authed-admin-listening)/admin/listening/admin-listening-content';

afterEach(() => {
  cleanup();
  nav.push.mockReset();
  nav.replace.mockReset();
  nav.searchParams = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const contentRow = {
  id: 'c1',
  test_id: 't1',
  title: 'Coastal lecture',
  status: 'published',
  source_type: 'test_section',
  accent_tag: 'au',
  cefr_level: 'C1',
  ielts_section: null,
  section_num: 3,
  audio_duration_seconds: 0,
  audio_storage_path: null,
  topic_tags: [],
  is_premium: false,
  created_at: '2026-08-13T00:00:00Z',
};

const installApi = (list: () => Promise<unknown>) => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.startsWith('/admin/listening/content?')) return list();
        if (url.startsWith('/admin/listening/tests/')) {
          return { id: 't1', audio_assembly_mode: 'full_premixed', full_audio_storage_path: 'tests/t1/full.mp3', assembled_audio_storage_path: null };
        }
        if (url.startsWith('/admin/listening/exercises')) return { exercises: [] };
        throw new Error(`unexpected ${url}`);
      }),
    },
  });
};

describe('K-D52-S076 AdminListeningContent Vietnamese labels', () => {
  it('renders localized hero, authoring map, inventory header, table headers and row copy while keeping pinned controls', async () => {
    installApi(async () => ({ items: [contentRow], total: 1, limit: 20, offset: 0 }));

    const { container } = render(<AdminListeningContent />);

    expect(await screen.findByRole('heading', { name: 'Kho nội dung Listening' })).toBeTruthy();
    const table = await screen.findByRole('region', { name: 'Bảng nội dung Listening' });

    expect(screen.getByText('Listening · Vận hành nội dung')).toBeTruthy();
    expect(screen.getByText('Bản đồ biên soạn')).toBeTruthy();
    expect(screen.getByText('Kho dữ liệu chuẩn')).toBeTruthy();
    expect(screen.getByText('giọng, CEFR, phần')).toBeTruthy();
    expect(screen.getByText('bản nháp → thư viện học viên')).toBeTruthy();
    expect(screen.getByText('Xuất bản')).toBeTruthy();
    expect(screen.getAllByText('Âm thanh').length).toBe(2);
    expect(screen.getAllByText('Bài tập').length).toBe(2);

    expect(within(table).getByRole('columnheader', { name: 'Âm thanh' })).toBeTruthy();
    expect(within(table).getByRole('columnheader', { name: 'Bài tập' })).toBeTruthy();
    expect(container.querySelector('td[data-label="Âm thanh"]')).toBeTruthy();
    expect(container.querySelector('td[data-label="Bài tập"]')).toBeTruthy();

    expect(within(table).getByText('Chưa có thẻ chủ đề')).toBeTruthy();
    expect(within(table).getByText('Phần 3 của đề')).toBeTruthy();
    expect(within(table).getByText('Ở test bundle')).toBeTruthy();
    expect(await within(table).findByText(/0\/4 loại · 0 khối · 0\/4 đã phát hành/)).toBeTruthy();
    expect(within(table).queryByText(/0\/4 published|0 block/)).toBeNull();
    expect(within(table).getByRole('link', { name: 'Chính tả' }).getAttribute('href')).toBe('/admin/listening/segments?content_id=c1');

    // Pinned controls and copy remain intact
    expect(within(table).getByRole('link', { name: 'Chi tiết' }).getAttribute('href')).toBe('/admin/listening/content/c1');
    expect(within(table).getByRole('link', { name: 'MCQ' }).getAttribute('href')).toBe('/admin/listening/mcq?content_id=c1');
    expect(within(table).getByRole('link', { name: 'Gist' })).toBeTruthy();
    expect(within(table).getByRole('link', { name: 'T/F' })).toBeTruthy();
    expect(screen.getByRole('link', { name: /Cambridge tests/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đã phát hành' })).toBeTruthy();

    for (const replaced of [
      'Listening · Content operations',
      'Authoring map',
      'Canonical inventory',
      'accent, CEFR, section',
      'draft → learner library',
      'Publish',
      'Audio',
      'Exercises',
      'Chưa có topic tags',
      'Test section 3',
      'Dict',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('shows the parent test id with the localized label when audio is not ready and a localized load error', async () => {
    installApi(async () => ({ items: [{ ...contentRow, test_id: 't1', section_num: null, ielts_section: 4 }], total: 1, limit: 20, offset: 0 }));

    const first = render(<AdminListeningContent />);
    const table = await first.findByRole('region', { name: 'Bảng nội dung Listening' });
    expect(await within(table).findByText('đề t1')).toBeTruthy();
    expect(within(table).queryByText('test t1')).toBeNull();
    first.unmount();

    installApi(async () => {
      throw new Error('boom');
    });
    render(<AdminListeningContent />);
    expect(await screen.findByText('Không tải được kho nội dung.')).toBeTruthy();
    expect(screen.queryByText('Không tải được inventory.')).toBeNull();
  });
});
