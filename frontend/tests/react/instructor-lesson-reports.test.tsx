import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUseAuth = vi.fn();
const mockGetIdentity = vi.fn();

vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => mockUseAuth(),
}));

vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: () => mockGetIdentity(),
}));

vi.mock('@/components/theme-toggle-button', () => ({
  ThemeToggleButton: () => <button type="button">Theme</button>,
}));

import { InstructorLessonReports } from '@/app/(authed-instructor)/instructor/lesson-reports/instructor-lesson-reports';

const SAMPLE_LIST = [
  {
    cohort_id: 'cohort-a',
    cohort_name: 'C1 Tue-Fri',
    assignment_id: 'assign-a',
    title: 'C1 Final B01-B20',
    completion_mode: 'single_attempt',
    due_at: '2026-12-31T12:00:00Z',
  },
];

const SAMPLE_REPORT = {
  assignment: {
    id: 'assign-a',
    title: 'C1 Final B01-B20',
    completion_mode: 'mastery',
    due_at: '2026-12-31T12:00:00Z',
    sealed: false,
  },
  bank: { id: 'bank-1', code: 'C1-FINAL', title: 'Final', quiz_question_count: 20 },
  lesson_tags: 'partial',
  untagged_count: 1,
  tag_sources: { meta: 19, skill: 0, item_key: 0 },
  tag_conflicts: 1,
  excluded_sections: ['writing'],
  revision_state: 'verified',
  weak_pct: 60,
  lessons: [
    { tag: 'B01', label: 'Buổi 01', total: 10 },
    { tag: 'B02', label: 'Buổi 02', total: 10 },
  ],
  class: {
    counted: 1,
    assigned: 2,
    sample_low: true,
    lessons: [
      { tag: 'B01', correct: 5, total: 10, pct: 50.0, weak: true, weak_learners: 1 },
      { tag: 'B02', correct: 6, total: 10, pct: 60.0, weak: false, weak_learners: 0 },
    ],
    weakest: ['B01'],
  },
  learners: [
    {
      student_id: 'st-1',
      name: 'Nguyễn Minh An',
      student_code: 'C1001',
      state: 'graded',
      unreadable: false,
      moved_or_archived: false,
      score: 55,
      score_mismatch: false,
      reconciled: false,
      baseline: 'first_attempt',
      quiz_only: false,
      lessons: [
        { tag: 'B01', correct: 5, answered: 10, total: 10, pct: 50.0, weak: true },
        { tag: 'B02', correct: 6, answered: 10, total: 10, pct: 60.0, weak: false },
      ],
      weakest: ['B01'],
    },
    {
      student_id: 'st-2',
      name: 'Trần Bình',
      student_code: 'C1002',
      state: 'unreadable',
      unreadable: true,
      moved_or_archived: false,
      score: null,
      score_mismatch: false,
      reconciled: false,
      baseline: null,
      quiz_only: false,
      lessons: [],
      weakest: [],
    },
  ],
  unmatched_answers: 0,
  stale: true,
  warnings: ['Nhãn buổi được đọc từ bộ đề hiện tại.'],
};

describe('InstructorLessonReports (712 PR 4)', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/instructor/lesson-reports');
    mockUseAuth.mockReturnValue({ status: 'signed-in', user: { id: 'ins-a' } });
    mockGetIdentity.mockResolvedValue({ id: 'ins-a', role: 'instructor', is_active: true });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    delete (window as unknown as { api?: unknown }).api;
  });

  it('shows empty state when instructor has no Course assignments', async () => {
    (window as unknown as { api: { get: ReturnType<typeof vi.fn> } }).api = {
      get: vi.fn().mockResolvedValue([]),
    };
    render(<InstructorLessonReports />);
    expect(await screen.findByText('Lớp của thầy/cô chưa có bài theo buổi nào có nhãn buổi.')).toBeTruthy();
  });

  it('renders class table, 60% non-weak rule, mastery baseline, unreadable row, and no Inspect action', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === '/instructor/lesson-reports') return SAMPLE_LIST;
      return SAMPLE_REPORT;
    });
    (window as unknown as { api: { get: typeof get } }).api = { get };

    render(<InstructorLessonReports />);

    expect(await screen.findByText('1/2')).toBeTruthy();
    expect(screen.getByText('Một phần dữ liệu chưa đọc được — tải lại')).toBeTruthy();
    expect(screen.getByText('Chưa tới hạn — số liệu còn đổi')).toBeTruthy();
    expect(screen.getByText('Mốc lần làm đầu, không đối chiếu điểm chính thức')).toBeTruthy();
    expect(screen.getByText('Còn 1 câu chưa gắn nhãn buổi, được gom ở dòng Chưa gắn nhãn.')).toBeTruthy();
    expect(screen.getByText('Có 1 câu lệch nhãn giữa các nguồn (ưu tiên theo meta → skill → item_key).')).toBeTruthy();
    expect(screen.getByText('Chỉ tính phần trắc nghiệm; không gồm phần: Writing.')).toBeTruthy();
    expect(screen.getByText('3 buổi thấp nhất:')).toBeTruthy();

    const classRegion = screen.getByLabelText('Bảng kết quả theo buổi của cả lớp');
    const b01Row = within(classRegion).getByRole('row', { name: /Buổi 01/ });
    const b02Row = within(classRegion).getByRole('row', { name: /Buổi 02/ });
    expect(within(b01Row).getByText('Cần ôn')).toBeTruthy();
    expect(within(b02Row).queryByText('Cần ôn')).toBeNull();

    const matrixRegion = screen.getByLabelText('Ma trận kết quả theo buổi của từng học viên');
    const badRow = within(matrixRegion).getByRole('row', { name: /Trần Bình/ });
    expect(within(badRow).getAllByText('Không đọc được').length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole('link', { name: /Inspect/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /Inspect/i })).toBeNull();
  });

  it('blocks numbers on 409 revision drift', async () => {
    const get = vi.fn(async (path: string) => {
      if (path === '/instructor/lesson-reports') return SAMPLE_LIST;
      throw Object.assign(new Error('drift'), { status: 409, detail: { code: 'lesson_report_revision_drift' } });
    });
    (window as unknown as { api: { get: typeof get } }).api = { get };

    render(<InstructorLessonReports />);
    expect(await screen.findByText('Đề đã bị sửa sau khi giao — báo cáo tạm khoá và không hiển thị số liệu.')).toBeTruthy();
    expect(screen.queryByLabelText('Bảng kết quả theo buổi của cả lớp')).toBeNull();
  });

  it('shows uniform 404 message and retries network errors', async () => {
    let calls = 0;
    const get = vi.fn(async (path: string) => {
      if (path === '/instructor/lesson-reports') return SAMPLE_LIST;
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('boom'), { status: 500 });
      throw Object.assign(new Error('missing'), { status: 404, detail: 'Không tìm thấy.' });
    });
    (window as unknown as { api: { get: typeof get } }).api = { get };

    render(<InstructorLessonReports />);
    expect(await screen.findByText('Không đọc được báo cáo theo buổi. Vui lòng thử lại.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(screen.getByText('Không tìm thấy.')).toBeTruthy());
  });

  it('shows "Cần ôn" text on every weak learner cell (even outside weakest top-3) and surfaces mismatch/unmatched banners', async () => {
    const fourWeakLessons = ['B01', 'B02', 'B03', 'B04'].map((tag, i) => ({
      tag, label: `Buổi 0${i + 1}`, total: 10,
    }));
    const report = {
      ...SAMPLE_REPORT,
      lessons: fourWeakLessons,
      unmatched_answers: 3,
      class: {
        counted: 1,
        assigned: 1,
        sample_low: true,
        lessons: fourWeakLessons.map((l) => ({
          tag: l.tag, correct: 4, total: 10, pct: 40.0, weak: true, weak_learners: 1,
        })),
        weakest: ['B01', 'B02', 'B03'],
      },
      learners: [
        {
          ...SAMPLE_REPORT.learners[0],
          score_mismatch: true,
          lessons: fourWeakLessons.map((l) => ({
            tag: l.tag, correct: 4, answered: 10, total: 10, pct: 40.0, weak: true,
          })),
          weakest: ['B01', 'B02', 'B03'],
        },
      ],
    };
    const get = vi.fn(async (path: string) => {
      if (path === '/instructor/lesson-reports') return SAMPLE_LIST;
      return report;
    });
    (window as unknown as { api: { get: typeof get } }).api = { get };

    render(<InstructorLessonReports />);
    const matrixRegion = await screen.findByLabelText('Ma trận kết quả theo buổi của từng học viên');
    const learnerRow = within(matrixRegion).getByRole('row', { name: /Nguyễn Minh An/ });
    // All 4 weak cells (including B04 outside weakest top-3) must carry text label "Cần ôn"
    expect(within(learnerRow).getAllByText('Cần ôn')).toHaveLength(4);
    expect(within(learnerRow).getByText('Đã chốt')).toBeTruthy();
    expect(screen.getByText(/lệch với điểm đã lưu/)).toBeTruthy();
    expect(screen.getByText(/Có 3 câu trả lời không khớp/)).toBeTruthy();
  });

  it('renders a 14-lesson matrix inside a scrollable region without escaping its container', async () => {
    const fourteen = Array.from({ length: 14 }, (_, i) => {
      const n = String(i + 1).padStart(2, '0');
      return { tag: `B${n}`, label: `Buổi ${n}`, total: 5 };
    });
    const report = {
      ...SAMPLE_REPORT,
      lessons: fourteen,
      class: {
        counted: 1,
        assigned: 1,
        sample_low: true,
        lessons: fourteen.map((l) => ({
          tag: l.tag, correct: 4, total: 5, pct: 80.0, weak: false, weak_learners: 0,
        })),
        weakest: [],
      },
      learners: [
        {
          ...SAMPLE_REPORT.learners[0],
          lessons: fourteen.map((l) => ({
            tag: l.tag, correct: 4, answered: 5, total: 5, pct: 80.0, weak: false,
          })),
          weakest: [],
        },
      ],
    };
    const get = vi.fn(async (path: string) => {
      if (path === '/instructor/lesson-reports') return SAMPLE_LIST;
      return report;
    });
    (window as unknown as { api: { get: typeof get } }).api = { get };

    render(<InstructorLessonReports />);
    const matrixRegion = await screen.findByLabelText('Ma trận kết quả theo buổi của từng học viên');
    expect(matrixRegion.getAttribute('tabindex')).toBe('0');
    expect(within(matrixRegion).getAllByRole('columnheader')).toHaveLength(16); // Học viên + Trạng thái + 14 buổi
  });
});
