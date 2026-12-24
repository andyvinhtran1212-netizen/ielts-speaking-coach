import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.searchParams,
}));

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

import { AdminMockTests } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/admin-mock-tests';

afterEach(() => {
  cleanup();
  nav.searchParams = new URLSearchParams();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const draftExam = {
  id: 'draft-1',
  code: 'MOCK-DRAFT',
  title: 'Đề đang soạn',
  status: 'draft',
  is_open: false,
  active_section: 'not_started',
  exam_mode: 'sequential',
};

const installApi = (exams: unknown[] = [draftExam]) => {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => ({ exams })),
    },
  });
};

describe('K-D52-S076 AdminMockTests Vietnamese labels', () => {
  it('renders localized eyebrow, workflow steps, live-refresh indicator and tab description while keeping pinned controls', async () => {
    installApi();

    render(<AdminMockTests />);

    expect(await screen.findByText('MOCK-DRAFT')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Trung tâm vận hành Mock Test' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Tổng quan Admin' }).getAttribute('href')).toBe('/admin');

    expect(screen.getByText('Vận hành khảo thí')).toBeTruthy();
    expect(screen.getByText('Soạn, phát hành, gán lớp')).toBeTruthy();
    expect(screen.getByText('Phát hành & gán lớp')).toBeTruthy();
    expect(screen.getByText('Phòng trực tiếp')).toBeTruthy();
    expect(screen.getByText('Quét thu & đối chiếu')).toBeTruthy();
    expect(screen.getByLabelText('Tự làm mới mỗi 15 giây').textContent).toBe('TRỰC TIẾP');

    // Pinned tabs stay intact
    expect(screen.getByRole('tab', { name: /Quản lý & giao đề/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Phòng thi live/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Nhận & chấm bài/ })).toBeTruthy();
    expect(screen.getByRole('tab', { name: /Chấm Writing/ })).toBeTruthy();

    for (const replaced of [
      'Assessment operations',
      'Soạn, publish, gán lớp',
      'Publish & gán lớp',
      'Phòng live',
      'Sweep & đối chiếu',
      'LIVE',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized live-draft-blocked heading while preserving pinned Publish tab instruction', async () => {
    nav.searchParams = new URLSearchParams('tab=live&exam_id=draft-1');
    installApi([draftExam]);

    render(<AdminMockTests />);

    expect(await screen.findByText('Đề chưa được phát hành')).toBeTruthy();
    expect(screen.getByText('Publish đề trong tab Quản lý trước khi mở phòng thi trực tiếp.')).toBeTruthy();
    expect(screen.queryByText('Đề chưa được publish')).toBeNull();
  });

  it('shows localized stale-refresh banner without snapshot jargon (#138)', async () => {
    vi.useFakeTimers();
    try {
      const get = vi.fn()
        .mockResolvedValueOnce({ exams: [draftExam] })
        .mockRejectedValueOnce(new Error('503'));
      Object.defineProperty(window, 'api', { configurable: true, value: { get } });

      render(<AdminMockTests />);
      await act(async () => { await Promise.resolve(); });
      expect(screen.getByText('MOCK-DRAFT')).toBeTruthy();

      await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
      expect(screen.getByText('Không làm mới được; đang giữ dữ liệu đã tải.')).toBeTruthy();
      expect(screen.queryByText('Không làm mới được; đang giữ snapshot cũ.')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
