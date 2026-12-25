import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MOCK_WORKFLOW_STEPS } from '@/components/admin/mock-workflow';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-mlv-1', email: 'admin@local', role: 'admin' }),
}));

import { AdminMockLive } from '@/app/(authed-admin)/(mock-live)/admin/mock-live/admin-mock-live';

function livePayload() {
  return {
    exam: {
      id: 'exam-1',
      code: 'LIVE-1',
      title: 'Lớp C1',
      exam_mode: 'sequential',
      status: 'published',
      is_open: true,
      active_section: 'reading',
      collected_section: null,
      collection_sweep_completed_section: null,
      section_started_at: '2026-08-16T08:00:00Z',
      section_duration_seconds: 1800,
      section_time_left_seconds: 400,
      configured_sections: ['listening', 'reading'],
      cohort_id: null,
    },
    roster: { expected: null, started: 1, not_started: [], off_roster: [] },
    sections: {
      listening: { submitted: 0, working: 0, absent: 0, missed: 1, expected: 1 },
      reading: { submitted: 0, working: 1, absent: 0, missed: 0, expected: 1 },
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
          listening: { state: 'missed', answered: 0, total: 40, submitted_at: null, last_activity_at: null, live: true, stalled: false },
          reading: { state: 'working', answered: 5, total: 40, submitted_at: null, last_activity_at: '2026-08-16T08:40:00Z', live: true, stalled: false },
        },
        speaking: { required: false, count: 0, completed_at: null },
        integrity: { blur_count: 0, blur_seconds: 0, offline_events: 0, resumes: 0 },
      },
    ],
    server_time: '2026-08-16T08:45:00Z',
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
});

describe('K-D52-S076-MOCK-LIVE-LABELS — localized AdminMockLive copy', () => {
  it('renders localized workflow, missed-sweep warning, legend, and preserves Phòng thi live heading', async () => {
    let resolveLive!: (value: unknown) => void;
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/mock-exams') {
        return { exams: [{ id: 'exam-1', code: 'LIVE-1', title: 'Lớp C1', status: 'published', exam_mode: 'sequential', is_open: true }] };
      }
      if (url === '/admin/mock-exams/exam-1/live') {
        return new Promise((resolve) => { resolveLive = resolve; });
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminMockLive initialExamId="exam-1" embedded={false} />);

    expect(screen.getByRole('heading', { name: 'Phòng thi live' })).toBeTruthy();
    expect(screen.getByText('Nhìn nhanh ai đang làm, ai cần hỗ trợ; chỉ chuyển phần khi hệ thống đã xác nhận thu đủ bài.')).toBeTruthy();
    expect(screen.getByText('Phát hành & gán lớp')).toBeTruthy();
    expect(screen.getByText('Phòng trực tiếp')).toBeTruthy();
    expect(screen.getByText('Quét thu & đối chiếu')).toBeTruthy();
    expect(screen.getByText('Công bố kết quả đã duyệt')).toBeTruthy();

    const workflow = screen.getByRole('navigation', { name: 'Quy trình vận hành đề thi' });
    for (const [number, label, description] of MOCK_WORKFLOW_STEPS) {
      expect(within(workflow).getByText(number)).toBeTruthy();
      expect(within(workflow).getByText(label)).toBeTruthy();
      expect(within(workflow).getByText(description)).toBeTruthy();
    }
    const currentSteps = Array.from(workflow.querySelectorAll('.aop-workflow__step.is-current b')).map((el) => el.textContent);
    expect(currentSteps).toEqual(['03', '04']);

    expect(await screen.findByText('Đang tải dữ liệu phòng thi…')).toBeTruthy();
    expect(screen.queryByText('Đang tải snapshot phòng thi…')).toBeNull();

    resolveLive(livePayload());

    expect(await screen.findByText(/lượt thu bài bị gián đoạn\./)).toBeTruthy();
    expect(screen.getByText('danh sách chưa xác định')).toBeTruthy();
    expect(screen.getByText(/^Cập nhật máy chủ: /)).toBeTruthy();

    expect(screen.queryByText(/Publish & gán lớp|Phòng live|Sweep & đối chiếu|Công bố canonical|Công bố kết quả chuẩn|máy chủ xác nhận đã thu đủ|backend xác nhận|Claim hồ sơ|chưa có tín hiệu live|roster chưa xác định|sweep bị gián đoạn|Snapshot máy chủ:/)).toBeNull();
  });

  it('shows localized empty published and invalid contract notices', async () => {
    const get = vi.fn()
      .mockResolvedValueOnce({ exams: [] })
      .mockResolvedValueOnce({ bad: true });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    const view = render(<AdminMockLive initialExamId="" embedded={false} />);
    expect(await screen.findByText('Chưa có đề đã phát hành để theo dõi.')).toBeTruthy();
    expect(screen.queryByText(/đề published/)).toBeNull();

    view.rerender(<AdminMockLive initialExamId="exam-2" embedded={false} />);
    expect(await screen.findByText('Không tải được danh sách đề: Danh sách đề đã phát hành không đúng định dạng.')).toBeTruthy();
    expect(screen.queryByText(/sai contract/)).toBeNull();
  });

  it('shows localized stale-refresh notice without snapshot jargon (#138)', async () => {
    let failLive = false;
    const get = vi.fn(async (url: string) => {
      if (url === '/admin/mock-exams') {
        return { exams: [{ id: 'exam-1', code: 'LIVE-1', title: 'Lớp C1', status: 'published', exam_mode: 'sequential', is_open: true }] };
      }
      if (url === '/admin/mock-exams/exam-1/live') {
        if (failLive) throw new Error('503');
        return livePayload();
      }
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<AdminMockLive initialExamId="exam-1" embedded={false} />);
    expect(await screen.findByText('LIVE-1')).toBeTruthy();

    failLive = true;
    fireEvent.click(screen.getByRole('button', { name: 'Cập nhật ngay' }));
    expect(await screen.findByText(/Không làm mới được; đang giữ dữ liệu đã tải\./)).toBeTruthy();
    expect(screen.queryByText(/đang giữ snapshot cũ/)).toBeNull();
  });
});
