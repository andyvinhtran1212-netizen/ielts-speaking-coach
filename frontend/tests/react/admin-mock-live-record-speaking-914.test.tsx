import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('@/components/admin/mock-workflow', () => ({
  MockWorkflow: () => null,
}));

import { AdminMockLive } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/admin-mock-live';

const EXAMS_WIRE = {
  exams: [{ id: 'exam-1', code: 'M1', title: 'Mock 1', status: 'published', exam_mode: 'sequential', is_open: true }],
};

function makeSnapshot(opts: { speakingRequired?: boolean; status?: string; completedAt?: string | null } = {}) {
  return {
    exam: {
      id: 'exam-1',
      code: 'M1',
      title: 'Mock 1',
      exam_mode: 'sequential',
      status: 'published',
      is_open: true,
      active_section: 'done',
      collected_section: null,
      collection_sweep_completed_section: null,
      section_time_left_seconds: null,
      configured_sections: ['listening'],
    },
    roster: { expected: 1, started: 1, not_started: [], off_roster: [] },
    sections: { listening: { submitted: 1, working: 0, absent: 0, missed: 0, expected: 1 } },
    students: [
      {
        user_id: 'u1',
        student_name: 'Nguyễn An',
        sitting_id: 'sit-1',
        status: opts.status ?? 'speaking_pending',
        started: true,
        in_roster: true,
        needs_retest: false,
        sections: {
          listening: { state: 'submitted', answered: 40, total: 40, submitted_at: '2026-12-25T10:00:00Z', last_activity_at: null, live: false, stalled: false },
        },
        speaking: { required: opts.speakingRequired ?? true, count: 2, completed_at: opts.completedAt ?? null },
        integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
      },
    ],
    server_time: '2026-12-25T10:05:00Z',
  };
}

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

describe('AdminMockLive — Ghi nhận bài Speaking (Mục 914)', () => {
  afterEach(() => {
    cleanup();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState(null, '', '/admin/mock-live?exam_id=exam-1');
  });

  it('hides the button when the exam has no Speaking', async () => {
    (window as any).api = {
      get: vi.fn(async (url: string) => (url === '/admin/mock-exams' ? EXAMS_WIRE : makeSnapshot({ speakingRequired: false, status: 'all_submitted' }))),
      post: vi.fn(),
    };
    render(<AdminMockLive initialExamId="exam-1" embedded />);
    await screen.findByText('Nguyễn An');
    expect(screen.queryByRole('button', { name: 'Ghi nhận bài Speaking' })).toBeNull();
  });

  it('runs the full two-step dialog flow on 409 speaking_incomplete and re-reads snapshot', async () => {
    const postMock = vi.fn()
      .mockRejectedValueOnce({
        status: 409,
        detail: {
          error_code: 'speaking_incomplete',
          message: 'Mới có Part 1, Part 2. Còn thiếu Part 3.',
          missing_parts: [3],
          in_progress_parts: [],
        },
      })
      .mockResolvedValueOnce({ status: 'all_submitted' });

    let loadCount = 0;
    const getMock = vi.fn(async (url: string) => {
      if (url === '/admin/mock-exams') {
        return EXAMS_WIRE;
      }
      loadCount += 1;
      return loadCount >= 2
        ? makeSnapshot({ status: 'all_submitted', completedAt: '2026-12-25T10:06:00Z' })
        : makeSnapshot({ status: 'speaking_pending' });
    });

    (window as any).api = { get: getMock, post: postMock };
    render(<AdminMockLive initialExamId="exam-1" embedded />);
    const openBtn = await screen.findByRole('button', { name: 'Ghi nhận bài Speaking' });
    fireEvent.click(openBtn);

    // Step 1 dialog
    expect(await screen.findByText('Ghi nhận bài Speaking của Nguyễn An?')).toBeTruthy();
    const dialog1 = screen.getByRole('dialog');
    fireEvent.click(within(dialog1).getByRole('button', { name: 'Ghi nhận bài Speaking' }));

    // Step 2 dialog after 409 speaking_incomplete
    expect(await screen.findByText(/Mới có Part 1, Part 2\. Còn thiếu Part 3\. Vẫn ghi nhận\?/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Vẫn ghi nhận' }));

    await waitFor(() => {
      expect(postMock).toHaveBeenCalledTimes(2);
    });
    expect(postMock).toHaveBeenLastCalledWith('/admin/mock-exams/sittings/sit-1/record-speaking', { allow_partial: true });
    expect(await screen.findByText('Đã ghi nhận bài Speaking của Nguyễn An.')).toBeTruthy();
  });

  it('shows active in-progress Part notice and cancels without re-POST', async () => {
    const postMock = vi.fn().mockRejectedValueOnce({
      status: 409,
      detail: {
        error_code: 'speaking_incomplete',
        message: 'Học viên đang làm Part 2.',
        missing_parts: [2, 3],
        in_progress_parts: [2],
      },
    });
    (window as any).api = {
      get: vi.fn(async (url: string) => (url === '/admin/mock-exams' ? EXAMS_WIRE : makeSnapshot())),
      post: postMock,
    };
    render(<AdminMockLive initialExamId="exam-1" embedded />);
    fireEvent.click(await screen.findByRole('button', { name: 'Ghi nhận bài Speaking' }));
    const dialog1 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog1).getByRole('button', { name: 'Ghi nhận bài Speaking' }));

    // One sentence, said once; the Part being spoken is not also listed as missing.
    expect(await screen.findAllByText(/Học viên đang làm Part 2\./)).toHaveLength(1);
    expect(screen.getByText('Học viên đang làm Part 2. Còn thiếu Part 3. Vẫn ghi nhận?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Để học viên làm tiếp' }));
    expect(postMock).toHaveBeenCalledTimes(1);
  });
});
