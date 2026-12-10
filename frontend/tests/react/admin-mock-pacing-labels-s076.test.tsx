import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminMockPacing } from '@/app/(authed-admin)/(mock-live)/admin/mock-pacing/admin-mock-pacing';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-qa-s076' }),
}));

function pacingPayload(status: string) {
  return {
    sitting_id: 'sitting-1',
    exam_id: 'exam-1',
    student_name: 'Nguyễn An',
    exam_code: 'MOCK-01',
    status,
    caveats: {
      answered_at_is_last_touch: true,
      gap_is_time_since_previous_answer: true,
    },
    sections: {
      listening: {
        started_at: '2026-10-10T08:00:00Z',
        ended_at: '2026-10-10T08:30:00Z',
        answered: 1,
        total: 40,
        timeline: [
          { q_num: '1', at: '2026-10-10T08:01:00Z', gap_seconds: 12, is_answered: true },
          { q_num: '2', at: '2026-10-10T08:03:00Z', gap_seconds: 120, is_answered: false },
        ],
        answers_in_final_minutes: 1,
        idle_tail_seconds: 60,
        worked_in_paper_order: true,
      },
      writing: {
        started_at: '2026-10-10T09:00:00Z',
        ended_at: '2026-10-10T10:00:00Z',
        tasks: [
          { task: 'task1', word_count: 165, last_saved_at: '2026-10-10T09:20:00Z' },
        ],
      },
    },
  };
}

let get: ReturnType<typeof vi.fn>;

beforeEach(() => {
  get = vi.fn(async () => pacingPayload('released'));
  Object.defineProperty(window, 'api', { configurable: true, value: { get } });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

describe('AdminMockPacing localization (K-D52-S076)', () => {
  it('renders localized eyebrows and Vietnamese sitting status while keeping pinned UI strings intact', async () => {
    const { container } = render(<AdminMockPacing sittingId="sitting-1" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Nguyễn An' })).toBeTruthy();

    expect(screen.getByText('Mock Test · Phục dựng nhịp làm bài', { exact: true })).toBeTruthy();
    expect(screen.getByText('Dòng thời gian làm bài', { exact: true })).toBeTruthy();
    expect(screen.getByText('Bản nháp tự lưu', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Mock Test · Pacing reconstruction', { exact: true })).toBeNull();
    expect(screen.queryByText('Answer timeline', { exact: true })).toBeNull();
    expect(screen.queryByText('Autosave snapshot', { exact: true })).toBeNull();

    expect(container.querySelector('.mpn-pill')?.textContent).toBe('Đã trả kết quả');
    expect(screen.queryByText('released', { exact: true })).toBeNull();

    expect(screen.getByText(/lần sửa cuối cùng/)).toBeTruthy();
    expect(container.querySelectorAll('.mpn-bar.is-cleared')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Về đúng phòng thi' }).getAttribute('href')).toBe('/admin/mock-live?exam_id=exam-1');
  });

  it.each([
    ['lrw_in_progress', 'Đang làm LRW'],
    ['unknown_future_state', 'Không rõ trạng thái'],
    ['', '—'],
  ])('formats sitting status %j via mockSittingStatusLabel with empty fallback', async (rawStatus, expectedLabel) => {
    get.mockResolvedValueOnce(pacingPayload(rawStatus));
    const { container } = render(<AdminMockPacing sittingId="sitting-1" />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Nguyễn An' })).toBeTruthy();
    expect(container.querySelector('.mpn-pill')?.textContent).toBe(expectedLabel);
  });
});
