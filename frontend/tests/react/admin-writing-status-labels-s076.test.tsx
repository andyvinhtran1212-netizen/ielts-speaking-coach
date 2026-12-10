import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const navState = vi.hoisted(() => ({
  search: 'essay_id=essay-12345678',
}));

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(navState.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-status-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminWritingStatus } from '@/app/(authed-admin-writing-status)/admin/writing/status/admin-writing-status';

let prevApiDescriptor: PropertyDescriptor | undefined;
let getMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  navState.search = 'essay_id=essay-12345678';
  prevApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api');
  getMock = vi.fn();
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: getMock,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (prevApiDescriptor) {
    Object.defineProperty(window, 'api', prevApiDescriptor);
  } else {
    delete (window as { api?: unknown }).api;
  }
});

describe('AdminWritingStatus S-076 localized labels', () => {
  it('localizes monitor header, snapshot metadata labels, and terminal copy while preserving pinned contracts', async () => {
    getMock.mockResolvedValue({
      essay_id: 'essay-12345678',
      status: 'graded',
      error_message: null,
      eta_seconds: 120,
      grading_tier: 'deep',
      created_at: '2026-12-08T01:00:00Z',
      attempt_count: 1,
      max_attempts: 3,
      attempt_failures: 0,
      last_failure: null,
    });

    render(<AdminWritingStatus />);

    expect(await screen.findByRole('heading', { name: 'Bản chấm đã sẵn sàng' })).toBeTruthy();
    expect(screen.getByText('Writing · Theo dõi tác vụ')).toBeTruthy();
    expect(screen.getByText('Bản ghi chuẩn')).toBeTruthy();
    expect(screen.getByText('Mã bài viết')).toBeTruthy();
    expect(screen.getByText('Mức chấm')).toBeTruthy();
    expect(screen.getByText('Lượt xử lý')).toBeTruthy();
    expect(screen.getByText(/Trạng thái cuối · đọc lại lúc/)).toBeTruthy();
    expect(screen.getByText('Nhận xét đã sẵn sàng trong không gian chấm.')).toBeTruthy();

    // Pinned contract labels remain untouched
    expect(screen.getByText('Reliability ledger')).toBeTruthy();
    expect(screen.getByText('Đã dừng polling')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mở workspace chấm →' }).getAttribute('href')).toBe('/admin/writing/grade?essay_id=essay-12345678');
    expect(screen.getByRole('link', { name: '← Quay lại Queue' }).getAttribute('href')).toBe('/admin/writing/queue?status=grading');

    // Old English labels removed
    expect(screen.queryByText('Writing · Job monitor')).toBeNull();
    expect(screen.queryByText('Canonical snapshot')).toBeNull();
    expect(screen.queryByText('Essay ID')).toBeNull();
    expect(screen.queryByText('Grading tier')).toBeNull();
    expect(screen.queryByText('Attempt')).toBeNull();
    expect(screen.queryByText(/Snapshot terminal/)).toBeNull();
    expect(screen.queryByText('Feedback đã có thể mở trong workspace.')).toBeNull();
  });

  it('localizes failed alert eyebrow while keeping Mở Queue and retry copy intact', async () => {
    getMock.mockResolvedValue({
      essay_id: 'essay-12345678',
      status: 'failed',
      error_message: 'Timeout worker',
      eta_seconds: 120,
      grading_tier: 'standard',
      created_at: '2026-12-08T01:00:00Z',
      attempt_count: 1,
      max_attempts: 3,
      attempt_failures: 1,
      last_failure: {
        attempt: 1,
        kind: 'timeout',
        model: 'gpt',
        message: 'Timeout worker',
        at: '2026-12-08T01:01:00Z',
      },
    });

    render(<AdminWritingStatus />);

    expect(await screen.findByRole('heading', { name: 'Lượt chấm đã thất bại' })).toBeTruthy();
    expect(screen.getByText('Cần xử lý')).toBeTruthy();
    expect(screen.getByText('Lỗi gần nhất · attempt 1')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mở Queue' }).getAttribute('href')).toBe('/admin/writing/queue?status=grading');
    expect(screen.queryByText('Action required')).toBeNull();
  });

  it('localizes missing essay_id error state without leaving MISSING ESSAY ID behind', () => {
    navState.search = '';
    render(<AdminWritingStatus />);

    expect(screen.getByRole('heading', { name: 'Không biết cần theo dõi bài nào' })).toBeTruthy();
    expect(screen.getByText('THIẾU MÃ BÀI VIẾT')).toBeTruthy();
    expect(screen.queryByText('MISSING ESSAY ID')).toBeNull();
  });

  it('localizes load-failure state without leaving STATUS UNAVAILABLE behind', async () => {
    getMock.mockRejectedValueOnce(new Error('403'));
    render(<AdminWritingStatus />);

    expect(await screen.findByText('KHÔNG CÓ DỮ LIỆU TRẠNG THÁI')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Chưa có snapshot để hiển thị' })).toBeTruthy();
    expect(screen.queryByText('STATUS UNAVAILABLE')).toBeNull();
  });
});
