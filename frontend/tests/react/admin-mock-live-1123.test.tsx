import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-mlv-1', email: 'admin@local', role: 'admin' }),
}));

import { AdminMockLive } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/admin-mock-live';

function livePayload({
  collectingForSeconds,
  missed = 0,
}: {
  collectingForSeconds?: number | null;
  missed?: number;
} = {}) {
  const exam: Record<string, unknown> = {
    id: 'exam-1',
    code: 'LIVE-1',
    title: 'Lớp C1',
    exam_mode: 'sequential',
    status: 'published',
    is_open: true,
    active_section: 'listening',
    collected_section: 'listening',
    collection_sweep_completed_section: null,
    section_started_at: '2026-08-16T08:00:00Z',
    section_duration_seconds: 1800,
    section_time_left_seconds: 0,
    configured_sections: ['listening', 'reading'],
    cohort_id: null,
  };
  if (collectingForSeconds !== undefined) {
    exam.collecting_for_seconds = collectingForSeconds;
  }
  return {
    exam,
    roster: { expected: null, started: 1, not_started: [], off_roster: [] },
    sections: {
      listening: { submitted: 0, working: 1, absent: 0, missed, expected: 1 },
      reading: { submitted: 0, working: 0, absent: 0, missed: 0, expected: 1 },
    },
    students: [
      {
        user_id: 's1',
        student_name: 'Nguyễn An',
        sitting_id: 'sit-1',
        status: 'lrw_in_progress',
        started: true,
        in_roster: true,
        needs_retest: false,
        sections: {
          listening: { state: missed ? 'missed' : 'working', answered: 5, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false },
          reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false },
        },
        speaking: { required: false, count: 0, completed_at: null },
        integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
      },
    ],
    server_time: '2026-08-16T08:45:00Z',
  };
}

function installApi(payload: unknown) {
  const get = vi.fn(async (u: string) => (
    u === '/admin/mock-exams'
      ? { exams: [{ id: 'exam-1', code: 'LIVE-1', title: 'Lớp C1', status: 'published', exam_mode: 'sequential', is_open: true }] }
      : payload
  ));
  const post = vi.fn(async () => ({ queued: true, section: 'listening' }));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });
  return { get, post };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('1123 · AdminMockLive stalled collection banner', () => {
  it('shows warning and Thu lại button after 60s, keeps Đóng kỳ, and posts exact section/from_section', async () => {
    const { post } = installApi(livePayload({ collectingForSeconds: 75 }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    render(<AdminMockLive initialExamId="exam-1" embedded={false} />);
    const alert = await screen.findByRole('alert');
    expect(alert.className).toContain('mlv-missed');
    expect(alert.textContent).toContain('Phần Listening thu chưa xong sau hơn 1 phút');
    expect(alert.textContent).toContain('Hệ thống đang tự thu tiếp');
    expect(screen.getByRole('button', { name: 'Đóng kỳ' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Thu lại' }));
    await waitFor(() => {
      expect(post).toHaveBeenCalledWith(
        '/admin/mock-exams/exam-1/collect?section=listening&from_section=listening',
        {},
      );
    });
  });

  it('hides stalled warning before 60s or when the field is absent (old server)', async () => {
    installApi(livePayload({ collectingForSeconds: 59 }));
    const first = render(<AdminMockLive initialExamId="exam-1" embedded={false} />);
    await screen.findByRole('button', { name: 'Đóng kỳ' });
    expect(screen.queryByText(/thu chưa xong sau hơn 1 phút/)).toBeNull();
    first.unmount();

    installApi(livePayload());
    render(<AdminMockLive initialExamId="exam-1" embedded={false} />);
    await screen.findByRole('button', { name: 'Đóng kỳ' });
    expect(screen.queryByText(/thu chưa xong sau hơn 1 phút/)).toBeNull();
  });

  it('does not show stalled warning alongside the missed-papers banner for the same section', async () => {
    installApi(livePayload({ collectingForSeconds: 90, missed: 1 }));
    render(<AdminMockLive initialExamId="exam-1" embedded={false} />);
    await screen.findByRole('button', { name: 'Thu lại Listening' });
    expect(screen.queryByText(/thu chưa xong sau hơn 1 phút/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thu lại' })).toBeNull();
  });
});
