import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(''),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-alerts-1', email: 'admin@local', role: 'admin' }),
}));

import { AdminAlerts } from '@/app/(authed-admin-system)/admin/system/alerts/admin-alerts';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('K-D52-S076-SYSTEM-ALERTS-LABELS — localized system alerts copy', () => {
  it('renders localized labels while preserving verify-admin-alerts-flow selectors and strings', async () => {
    const get = vi.fn().mockResolvedValue({
      session_errors: [
        {
          id: 'session-123456789',
          user_id: 'user-1',
          user_email: '',
          mode: 'full_test',
          part: '2',
          error_code: 'grading_failed',
          error_message: 'Sample error',
          failed_step: 'admin_regrade_session',
          last_error_at: '2026-08-12T02:00:00Z',
          status: 'grading_failed',
        },
        { missing: 'id' },
      ],
      grading_failures: [
        {
          id: 'response-123456789',
          session_id: 'session-2',
          user_email: 'learner@example.com',
          grading_status: 'failed',
          stt_status: 'done',
        },
      ],
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminAlerts />);

    expect(await screen.findByText('Sample error')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Sự cố chấm bài' })).toBeTruthy();
    expect(screen.getByText('Cấp phiên làm bài')).toBeTruthy();
    expect(screen.getByText('Cấp câu trả lời')).toBeTruthy();
    expect(screen.getByText('Lỗi phiên')).toBeTruthy();
    expect(screen.getByText('Câu trả lời lỗi')).toBeTruthy();
    expect(screen.getByText('Mã câu trả lời')).toBeTruthy();
    expect(screen.getByText('Trạng thái chấm')).toBeTruthy();
    expect(screen.getByText('Nhận dạng giọng nói (STT)')).toBeTruthy();
    expect(screen.getAllByText('Mã phiên').length).toBe(2);
    expect(screen.getAllByRole('link', { name: 'Mở phiên' }).map((el) => el.getAttribute('href'))).toEqual([
      '/admin/speaking/sessions?session=session-123456789',
      '/admin/speaking/sessions?session=session-2',
    ]);
    expect(screen.queryByText(/Session-level|Response-level|Mở session/)).toBeNull();

    // Preserved verify-admin-alerts-flow.mjs selectors & copy
    expect(screen.getByText(/1 bản ghi không đúng định dạng/)).toBeTruthy();
    expect(screen.getAllByText('Response chưa chấm được').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('button', { name: 'Response' }));
    expect(screen.queryByText('Sample error')).toBeNull();
    expect(screen.getAllByText('Response chưa chấm được').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await waitFor(() => {
      expect(get).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByText(/Cập nhật/)).toBeTruthy();
  });

  it('renders localized empty state without raw Backend term', async () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { get: vi.fn().mockResolvedValue({ session_errors: [], grading_failures: [] }) },
    });

    render(<AdminAlerts />);

    expect(await screen.findByText('Không có sự cố gần đây')).toBeTruthy();
    expect(screen.getByText('Hệ thống chưa ghi nhận phiên hoặc câu trả lời lỗi trong giới hạn hiện tại.')).toBeTruthy();
  });
});
