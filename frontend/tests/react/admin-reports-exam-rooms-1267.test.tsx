// Mục 1267 · ROOM-SWITCH-DAILY-1 (D-1662): ExamRoomsDailyPanel on /admin/reports.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ExamRoomsDailyPanel } from '@/app/(authed-admin)/(reports)/admin/reports/exam-rooms-daily-panel';

const DISCLAIMER =
  'Bảng so hai khoảng thời gian (7 ngày gần nhất cạnh 7 ngày trước), không so hai phòng vì dữ liệu không ghi lượt nào làm ở phòng nào; một lớp thử đã dùng phòng mới từ 27/12.';

function samplePayload() {
  return {
    days: 28,
    timezone: 'Asia/Ho_Chi_Minh',
    generated_at: '2026-12-28T02:00:00+00:00',
    window_start: '2026-12-01',
    window_end: '2026-12-28',
    maturity_hours: 24,
    cache_ttl_seconds: 300,
    low_volume_threshold: 20,
    excluded_accounts_failed: false,
    disclaimer: DISCLAIMER,
    rooms: [
      {
        key: 'listening_full',
        label: 'Listening · Đề đủ',
        group: 'listening',
        status: 'ok',
        note: null,
        unsubmitted_label: 'Chưa nộp sau 24 giờ',
        median_includes_grading: false,
        has_restarted: true,
        has_speaking_split: false,
        last_7: {
          started: 30, mature: 25, submitted: 22, submitted_mature: 20, unsubmitted_after_24h: 3,
          open: 5, submit_rate: 0.8, median_minutes: 28.5, low_volume: false, restarted: 2,
          no_answer: null, answered_incomplete: null,
        },
        prev_7: {
          started: 12, mature: 12, submitted: 9, submitted_mature: 9, unsubmitted_after_24h: 3,
          open: 0, submit_rate: 0.75, median_minutes: 31.0, low_volume: true, restarted: 0,
          no_answer: null, answered_incomplete: null,
        },
        days: [
          {
            date: '2026-12-27', started: 6, mature: 6, submitted: 5, submitted_mature: 5,
            unsubmitted_after_24h: 1, open: 0, submit_rate: 0.8333, median_minutes: 27.0,
            low_volume: true, restarted: 1, no_answer: null, answered_incomplete: null,
          },
        ],
      },
      {
        key: 'writing_self_practice',
        label: 'Writing · Tự luyện',
        group: 'writing',
        status: 'not_open',
        note: 'Chưa mở trên môi trường này.',
        unsubmitted_label: 'Chưa nộp sau 24 giờ',
        median_includes_grading: false,
        has_restarted: false,
        has_speaking_split: false,
        last_7: null,
        prev_7: null,
        days: [],
      },
      {
        key: 'reading_full',
        label: 'Reading · Đề đủ',
        group: 'reading',
        status: 'unavailable',
        note: 'Chưa đọc được dữ liệu phòng này.',
        unsubmitted_label: 'Chưa nộp sau 24 giờ',
        median_includes_grading: false,
        has_restarted: true,
        has_speaking_split: false,
        last_7: null,
        prev_7: null,
        days: [],
      },
    ],
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('1267 · ExamRoomsDailyPanel', () => {
  it('renders room rows, counts with rates, low-volume text, disclaimer, statuses, and expandable daily rows', async () => {
    const getWith = vi.fn().mockResolvedValue(samplePayload());
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<ExamRoomsDailyPanel />);
    expect(await screen.findByText(DISCLAIMER)).toBeTruthy();
    expect(screen.getByText('80% (20/25)')).toBeTruthy();
    // Under 20 mature attempts shows "còn ít lượt" with plain uncolored text
    const lowEl = screen.getByText('75% (9/12) · còn ít lượt');
    expect(lowEl.className).toBe('');
    expect(screen.getByText(/chưa mở/)).toBeTruthy();
    expect(screen.getByText(/chưa đọc được/)).toBeTruthy();
    expect(screen.getByText(/bắt đầu lại: 2/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Xem từng ngày' }));
    expect(await screen.findByText('2026-12-27')).toBeTruthy();
    expect(screen.queryByText(/Chưa đọc được danh sách nhân viên/)).toBeNull();
  });

  it('says so when staff and test accounts could not be left out', async () => {
    const getWith = vi.fn().mockResolvedValue({ ...samplePayload(), excluded_accounts_failed: true });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });
    render(<ExamRoomsDailyPanel />);
    expect(await screen.findByText(/Chưa đọc được danh sách nhân viên và tài khoản thử/)).toBeTruthy();
  });

  it('shows a visible error alert and reload button when the API fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const getWith = vi.fn().mockRejectedValue(new Error('HTTP 503'));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith } });

    render(<ExamRoomsDailyPanel />);
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa đọc được bảng phòng thi theo ngày.');
    expect(screen.getAllByRole('button', { name: 'Tải lại' }).length).toBeGreaterThanOrEqual(1);
    warn.mockRestore();
  });
});
