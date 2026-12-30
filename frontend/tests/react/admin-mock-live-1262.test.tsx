// Mục 1262 · MOCK-LIVE-ASSIGNED-SKILLS-1 (D-1656): malformed row banner & duplicate full-page error.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-mlv-1262', email: 'admin@local', role: 'admin' }),
}));

import { AdminMockLive } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/admin-mock-live';

function makeStudent(idx: number, extra: Record<string, unknown> = {}) {
  return {
    user_id: `u-${idx}`,
    student_name: `Học viên ${idx}`,
    sitting_id: `sit-${idx}`,
    status: 'lrw_in_progress',
    started: true,
    in_roster: true,
    needs_retest: false,
    assigned_skills: ['listening', 'reading'],
    sections: {
      listening: { state: 'working', answered: 5, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false },
      reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false },
    },
    speaking: { required: false, count: 0, completed_at: null },
    integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
    ...extra,
  };
}

function makePayload(students: unknown[]) {
  return {
    exam: {
      id: 'exam-1262',
      code: 'MOCK-1262',
      title: 'Lớp kiểm thử 1262',
      exam_mode: 'sequential',
      status: 'published',
      is_open: true,
      active_section: 'listening',
      collected_section: null,
      collection_sweep_completed_section: null,
      section_started_at: '2026-08-16T08:00:00Z',
      section_duration_seconds: 1800,
      section_time_left_seconds: 900,
      configured_sections: ['listening', 'reading'],
      cohort_id: null,
    },
    roster: { expected: 3, started: 3, not_started: [], off_roster: [] },
    sections: {
      listening: { submitted: 0, working: 3, absent: 0, missed: 0, expected: 3 },
      reading: { submitted: 0, working: 0, absent: 0, missed: 0, expected: 3 },
    },
    students,
    server_time: '2026-08-16T08:15:00Z',
  };
}

function installApi(payload: unknown) {
  const get = vi.fn(async (url: string) => (
    url === '/admin/mock-exams'
      ? { exams: [{ id: 'exam-1262', code: 'MOCK-1262', title: 'Lớp kiểm thử 1262', status: 'published', exam_mode: 'sequential', is_open: true }] }
      : payload
  ));
  Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('1262 · AdminMockLive malformed student row handling', () => {
  it('drops one malformed student among three, keeps the other two, shows persistent warning, and preserves server working count on Thu bài', async () => {
    const broken = makeStudent(2, {
      sections: {
        listening: { state: 'not_a_real_state', answered: 5, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false },
        reading: { state: 'waiting', answered: null, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false },
      },
    });
    installApi(makePayload([makeStudent(1), broken, makeStudent(3)]));

    render(<AdminMockLive initialExamId="exam-1262" embedded={false} />);
    await screen.findByText('Học viên 1');
    expect(screen.getByText('Học viên 3')).toBeTruthy();
    expect(screen.queryByText('Học viên 2')).toBeNull();

    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(
      '1 học viên chưa đọc được dữ liệu nên không có trong bảng. Tải lại trang; vẫn còn thì nhắn kỹ thuật.',
    );
    expect(screen.getByRole('button', { name: 'Thu bài (3 đang làm)' })).toBeTruthy();
  });

  it('still fails the entire room on duplicate user_id', async () => {
    installApi(makePayload([makeStudent(1), makeStudent(2, { user_id: 'u-1' })]));

    render(<AdminMockLive initialExamId="exam-1262" embedded={false} />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được phòng thi.');
    expect(screen.queryByText('Học viên 1')).toBeNull();
  });
});
