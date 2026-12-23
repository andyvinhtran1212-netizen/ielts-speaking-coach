import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminClassSubmissions } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-submissions';
import {
  classifyLessonReportError,
  formatLessonPct,
  normalizeLessonReport,
} from '@/lib/course-lesson-report-model.mjs';

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  vi.restoreAllMocks();
});

const COURSE_ASSIGNMENT = {
  id: 'asg-course-1',
  title: 'Course Review Unit 1',
  skill: 'course' as const,
  status: 'published' as const,
  due_at: '2026-12-20T12:00:00+00:00',
  content_id: 'bank-1',
  content_config: { completion_mode: 'pass_threshold' },
};

function makeTallyPayload() {
  return {
    assignment: {
      id: 'asg-course-1',
      title: 'Course Review Unit 1',
      skill: 'course',
      due_at: '2026-12-20T12:00:00+00:00',
    },
    sealed: true,
    homework_stale: false,
    sections_shape_unknown: false,
    writing_total: 0,
    students: [
      {
        student_id: 's1',
        name: 'An Nguyễn',
        student_code: 'HV01',
        status: 'submitted',
        course_state: 'passed',
        submitted_at: '2026-12-19T08:00:00+00:00',
        score: 75,
        flags: [],
        flag_level: null,
        has_writing: false,
      },
      {
        student_id: 's2',
        name: 'Bình Trần',
        student_code: 'HV02',
        status: 'pending',
        course_state: 'untouched',
        submitted_at: null,
        score: null,
        flags: [],
        flag_level: null,
        has_writing: false,
      },
    ],
    counts: {
      total: 2,
      submitted: 1,
      late: 0,
      missing: 0,
      no_account: 0,
      left: 0,
      flagged: 0,
      passed: 1,
      completed: 0,
      timed_out: 0,
      near_pass: 0,
      retry_full: 0,
      in_progress: 0,
      untouched: 1,
    },
  };
}

function makeReportPayload(overrides: Record<string, unknown> = {}) {
  return {
    assignment: {
      id: 'asg-course-1',
      title: 'Course Review Unit 1',
      completion_mode: 'pass_threshold',
      due_at: '2026-12-20T12:00:00+00:00',
      sealed: true,
    },
    bank: {
      id: 'bank-1',
      code: 'CB01',
      title: 'Course Bank 01',
      quiz_question_count: 10,
    },
    lesson_tags: 'complete',
    untagged_count: 0,
    tag_sources: { meta: 10, skill: 0, item_key: 0 },
    tag_conflicts: 0,
    excluded_sections: [],
    revision_state: 'verified',
    weak_pct: 60,
    lessons: [
      { tag: 'B01', label: 'Buổi 1', total: 5 },
      { tag: 'B02', label: 'Buổi 2', total: 5 },
    ],
    class: {
      counted: 2,
      assigned: 3,
      sample_low: false,
      lessons: [
        { tag: 'B01', correct: 4, total: 10, pct: 40.0, weak: true, weak_learners: 2 },
        { tag: 'B02', correct: 6, total: 10, pct: 60.0, weak: false, weak_learners: 0 },
      ],
      weakest: ['B01'],
    },
    learners: [
      {
        student_id: 's1',
        name: 'An Nguyễn',
        student_code: 'HV01',
        state: 'graded',
        unreadable: false,
        moved_or_archived: false,
        score: 50,
        score_mismatch: false,
        reconciled: true,
        baseline: null,
        quiz_only: true,
        lessons: [
          { tag: 'B01', correct: 2, answered: 5, total: 5, pct: 40.0, weak: true },
          { tag: 'B02', correct: 3, answered: 5, total: 5, pct: 60.0, weak: false },
        ],
        weakest: ['B01'],
      },
      {
        student_id: 's2',
        name: 'Bình Trần',
        student_code: 'HV02',
        state: 'untouched',
        unreadable: false,
        moved_or_archived: false,
        score: null,
        score_mismatch: false,
        reconciled: false,
        baseline: null,
        quiz_only: true,
        lessons: [],
        weakest: [],
      },
    ],
    unmatched_answers: 0,
    stale: false,
    warnings: [],
    ...overrides,
  };
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeApiError(status: number, code?: string, detail?: string) {
  const err = new Error(detail || `HTTP ${status}`) as Error & {
    status: number;
    code: string | null;
    detail: unknown;
  };
  err.status = status;
  err.code = code ?? null;
  err.detail = code ? { code, detail: detail || '' } : detail || null;
  return err;
}

function renderWorkspace(assignment = COURSE_ASSIGNMENT) {
  return render(
    <AdminClassSubmissions
      cohortId="co-1"
      assignment={assignment}
      memberNames={{ s1: 'An Nguyễn', s2: 'Bình Trần' }}
      memberUserIds={{ s1: 'u1', s2: 'u2' }}
      memberNamesAvailable
      onBack={vi.fn()}
      onMutation={vi.fn(async () => {})}
    />,
  );
}

describe('course-lesson-report-model', () => {
  it('returns null for malformed payloads and formats missing percentages safely', () => {
    expect(normalizeLessonReport(null)).toBeNull();
    expect(normalizeLessonReport({ assignment: {}, bank: {}, class: {} })).toBeNull();
    expect(normalizeLessonReport(makeReportPayload({ lesson_tags: 'invalid' }))).toBeNull();
    expect(normalizeLessonReport(makeReportPayload({ class: { counted: '2', assigned: 3, lessons: [] } }))).toBeNull();
    expect(formatLessonPct(60)).toBe('60.0%');
    expect(formatLessonPct(null)).toBe('—');
    expect(classifyLessonReportError(makeApiError(409, 'lesson_report_revision_drift', '12 câu bị lệch')).kind).toBe('revision_drift');
    expect(classifyLessonReportError(makeApiError(409, 'lesson_report_revision_drift', '12 câu bị lệch')).message).not.toMatch(/\d/);
  });
});

describe('AdminClassSubmissions "Theo buổi" tab (712 PR 3)', () => {
  it('hides the tab when lesson_tags is "none"', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) {
        return makeReportPayload({ lesson_tags: 'none', lessons: [], class: { counted: 0, assigned: 2, sample_low: true, lessons: [], weakest: [] } });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    await screen.findByRole('tab', { name: 'Tổng kết' });
    await waitFor(() => {
      expect(get).toHaveBeenCalledWith('/admin/cohorts/co-1/assignments/asg-course-1/lesson-report');
    });
    expect(screen.queryByRole('tab', { name: 'Theo buổi' })).toBeNull();
  });

  it('hides the tab on 422 lesson_report_not_applicable', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) {
        throw makeApiError(422, 'lesson_report_not_applicable', 'Không áp dụng');
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    await screen.findByRole('tab', { name: 'Tổng kết' });
    await waitFor(() => {
      expect(get).toHaveBeenCalledWith('/admin/cohorts/co-1/assignments/asg-course-1/lesson-report');
    });
    expect(screen.queryByRole('tab', { name: 'Theo buổi' })).toBeNull();
  });

  it('does not probe lesson-report for advanced_vocab assignments', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace({
      ...COURSE_ASSIGNMENT,
      content_config: { runtime: { kind: 'advanced_vocab' } },
    });
    await screen.findByRole('tab', { name: 'Tổng kết' });
    expect(get.mock.calls.some(([p]) => String(p).endsWith('/lesson-report'))).toBe(false);
    expect(screen.queryByRole('tab', { name: 'Theo buổi' })).toBeNull();
  });

  it('renders class summary, weak labels with icon text, matrix, and treats 60.0% as non-weak', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) return makeReportPayload();
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    const tab = await screen.findByRole('tab', { name: 'Theo buổi' });
    fireEvent.click(tab);

    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });
    expect(panel.textContent).toContain('2/3');
    expect(panel.textContent).toContain('3 buổi thấp nhất:');
    expect(panel.textContent).not.toContain('3 buổi yếu nhất:');

    const classRegion = within(panel).getByRole('region', { name: 'Bảng tổng hợp cả lớp theo buổi' });
    const classTable = within(classRegion).getByRole('table');
    expect(classTable.querySelector('caption')).toBeTruthy();

    const rows = within(classTable).getAllByRole('row');
    // Header + Buổi 1 (40.0% weak) + Buổi 2 (60.0% not weak)
    expect(rows[1].textContent).toContain('Buổi 1');
    expect(rows[1].textContent).toContain('4/10');
    expect(rows[1].textContent).toContain('40.0%');
    expect(rows[1].textContent).toContain('Cần ôn');
    expect(rows[1].querySelector('svg')).toBeTruthy();

    expect(rows[2].textContent).toContain('Buổi 2');
    expect(rows[2].textContent).toContain('6/10');
    expect(rows[2].textContent).toContain('60.0%');
    expect(rows[2].textContent).toContain('Đạt ngưỡng');
    expect(rows[2].textContent).not.toContain('Cần ôn');

    const matrixRegion = within(panel).getByRole('region', { name: 'Bảng học viên theo buổi' });
    expect(matrixRegion.getAttribute('tabindex')).toBe('0');
    expect(matrixRegion.textContent).toContain('An Nguyễn');
    expect(matrixRegion.textContent).toContain('Chưa mở');
  });

  it('shows empty state when counted === 0 while still listing learner states', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) {
        return makeReportPayload({
          class: { counted: 0, assigned: 2, sample_low: true, lessons: [], weakest: [] },
          learners: [
            {
              student_id: 's1', name: 'An Nguyễn', student_code: 'HV01', state: 'in_progress',
              unreadable: false, moved_or_archived: false, score: null, score_mismatch: false,
              reconciled: false, baseline: null, quiz_only: true, lessons: [], weakest: [],
            },
            {
              student_id: 's2', name: 'Bình Trần', student_code: 'HV02', state: 'no_account',
              unreadable: false, moved_or_archived: false, score: null, score_mismatch: false,
              reconciled: false, baseline: null, quiz_only: true, lessons: [], weakest: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Theo buổi' }));

    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });
    expect(panel.textContent).toContain('Chưa có học viên nào chốt bài — số liệu theo buổi sẽ hiện khi có bài đã chốt.');
    expect(panel.textContent).toContain('An Nguyễn');
    expect(panel.textContent).toContain('Đang làm');
    expect(panel.textContent).toContain('Bình Trần');
    expect(panel.textContent).toContain('Chưa kích hoạt');
  });

  it('shows warnings, baseline label, unreadable marker (never 0), and unsealed banner', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) {
        return makeReportPayload({
          assignment: {
            id: 'asg-course-1',
            title: 'Course Review Unit 1',
            completion_mode: 'mastery',
            due_at: '2026-12-20T12:00:00+00:00',
            sealed: false,
          },
          lesson_tags: 'partial',
          untagged_count: 3,
          tag_conflicts: 1,
          excluded_sections: ['writing'],
          revision_state: 'keys_verified',
          unmatched_answers: 2,
          stale: true,
          class: {
            counted: 1,
            assigned: 2,
            sample_low: true,
            lessons: [
              { tag: 'B01', correct: 2, total: 5, pct: 40, weak: true, weak_learners: 1 },
              { tag: 'B02', correct: 4, total: 5, pct: 80, weak: false, weak_learners: 0 },
            ],
            weakest: ['B01'],
          },
          learners: [
            {
              student_id: 's1', name: 'An Nguyễn', student_code: 'HV01', state: 'graded',
              unreadable: false, moved_or_archived: false, score: 60, score_mismatch: true,
              reconciled: false, baseline: 'first_attempt', quiz_only: false,
              lessons: [
                { tag: 'B01', correct: 2, answered: 5, total: 5, pct: 40, weak: true },
                { tag: 'B02', correct: 4, answered: 5, total: 5, pct: 80, weak: false },
              ],
              weakest: ['B01'],
            },
            {
              student_id: 's2', name: 'Chi Lê', student_code: 'HV03', state: 'unreadable',
              unreadable: true, moved_or_archived: true, score: null, score_mismatch: false,
              reconciled: false, baseline: null, quiz_only: true, lessons: [], weakest: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Theo buổi' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });

    expect(panel.textContent).toContain('Chưa tới hạn — số liệu còn đổi.');
    expect(panel.textContent).toContain('Còn 3 câu chưa gắn nhãn buổi, được gom ở dòng Chưa gắn nhãn.');
    expect(panel.textContent).not.toContain('nên chưa tính vào bảng theo buổi');
    expect(panel.textContent).toContain('Có 1 câu lệch nhãn buổi');
    expect(panel.textContent).toContain('Chỉ đối chiếu được khóa câu hỏi của bộ đề');
    expect(panel.textContent).toContain('Mẫu còn nhỏ');
    expect(panel.textContent).toContain('Chỉ tính phần trắc nghiệm; không gồm phần: Writing.');
    expect(panel.textContent).toContain('Mốc lần làm đầu, không đối chiếu điểm chính thức');
    expect(panel.textContent).toContain('lệch với điểm đã lưu');
    expect(panel.textContent).toContain('Có 2 câu trả lời không khớp');
    const staleBanner = within(panel).getAllByRole('alert').find((el) => el.textContent?.includes('Một phần dữ liệu chưa đọc được'));
    expect(staleBanner).toBeTruthy();
    const staleRetryBtn = within(staleBanner as HTMLElement).getByRole('button', { name: 'Tải lại' });
    const callsBeforeRetry = get.mock.calls.filter(([p]) => String(p).endsWith('/lesson-report')).length;
    fireEvent.click(staleRetryBtn);
    await waitFor(() => {
      expect(get.mock.calls.filter(([p]) => String(p).endsWith('/lesson-report')).length).toBe(callsBeforeRetry + 1);
    });

    const matrix = within(panel).getByRole('region', { name: 'Bảng học viên theo buổi' });
    const chiRow = within(matrix).getAllByRole('row').find((row) => row.textContent?.includes('Chi Lê'));
    expect(chiRow).toBeTruthy();
    expect(chiRow?.textContent).toContain('Không đọc được');
    expect(chiRow?.textContent).toContain('Đã rời lớp / lưu trữ');
    expect(chiRow?.textContent).not.toContain('0/5');
    expect(chiRow?.textContent).not.toContain('0.0%');
  });

  it('renders 409 revision drift blocking explanation with zero numbers', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) {
        throw makeApiError(409, 'lesson_report_revision_drift', 'Đã đổi 4/10 câu hỏi.');
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Theo buổi' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });

    expect(panel.textContent).toContain('Bộ đề đã bị sửa sau khi giao bài nên báo cáo theo buổi không hiển thị số liệu.');
    expect(panel.textContent).not.toMatch(/\d/);
  });

  it('renders 404 copy cleanly', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) {
        throw makeApiError(404, undefined, 'Not found');
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Theo buổi' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });

    expect(panel.textContent).toContain('Không tìm thấy bài giao trong lớp này');
  });

  it('shows inline error with Thử lại and recovers on refetch, with aria-busy loading state', async () => {
    let calls = 0;
    const retryDeferred = makeDeferred<unknown>();
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) {
        calls += 1;
        if (calls === 1) throw makeApiError(500, undefined, 'Lỗi máy chủ');
        return retryDeferred.promise;
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Theo buổi' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });
    expect(panel.textContent).toContain('Không đọc được báo cáo theo buổi');

    fireEvent.click(within(panel).getByRole('button', { name: 'Thử lại' }));
    expect(panel.getAttribute('aria-busy')).toBe('true');
    expect(panel.textContent).toContain('Đang tổng hợp theo buổi…');
    // Other tabs stay usable while lesson report loads.
    expect((screen.getByRole('tab', { name: 'Tổng kết' }) as HTMLButtonElement).disabled).toBe(false);

    retryDeferred.resolve(makeReportPayload());
    await waitFor(() => {
      expect(panel.getAttribute('aria-busy')).toBeNull();
      expect(panel.textContent).toContain('An Nguyễn');
    });
  });

  it('supports keyboard arrow navigation and Inspect focus-return roundtrip', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) return makeReportPayload();
      if (path.includes('/attempt-report')) {
        return {
          stale: false, advanced_vocab: false, score_policy: null, stages_total: 1, writing_total: 0,
          students: [{ student_id: 's1', user_id: 'u1', state: 'done', wrote: false, stages_done: 1, minutes: 5, questions: 10, correct: 5, accuracy: 0.5, median_sec: 10, idle_sec: 0, last_at: null, attempts: 1, combined_pct: 50, next_action: 'passed', pass_pct: 60, near_pass_pct: 50, sections_done: 1, sections_total: 1, section_results: [], missing_sections: [], flags: [], attempt_minutes: 5, current_attempt_minutes: 5 }],
          axes: [],
        };
      }
      if (path.includes('/students/u1/report')) {
        return {
          stale: false, locked: false, threshold: null,
          totals: { answered: 10, correct: 5, median_sec: 10, active_sec: 60, idle_sec: 0, bank_title: 'Bank', scope: 'first' },
          summary: { completion_mode: 'pass_threshold', pass_pct: 60, near_pass_pct: 50, latest_pct: 50, latest_action: 'retake', latest_attempt_number: 1, baseline_quiz_pct: 50, baseline_correct: 5, baseline_answered: 10, baseline_total: 10, latest_sections: [] },
          history: [], questions: [],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    const lessonsTab = await screen.findByRole('tab', { name: 'Theo buổi' });
    const effortTab = screen.getByRole('tab', { name: 'Tiến độ lớp' });
    fireEvent.keyDown(effortTab, { key: 'ArrowRight' });
    expect(lessonsTab.getAttribute('aria-selected')).toBe('true');

    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });
    const anButton = within(panel).getByRole('button', { name: 'An Nguyễn' });
    fireEvent.click(anButton);

    const heading = await screen.findByRole('heading', { name: 'An Nguyễn' });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    await waitFor(() => {
      const restored = document.querySelector('[data-lesson-learner="s1"]');
      expect(restored).toBeTruthy();
      expect(document.activeElement).toBe(restored);
    });
  });

  it('ignores stale lesson-report responses after switching assignments', async () => {
    const staleA = makeDeferred<unknown>();
    const freshB = makeDeferred<unknown>();

    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.includes('asg-course-1/lesson-report')) return staleA.promise;
      if (path.includes('asg-course-2/lesson-report')) return freshB.promise;
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    const { rerender } = renderWorkspace(COURSE_ASSIGNMENT);
    await waitFor(() => {
      expect(get).toHaveBeenCalledWith('/admin/cohorts/co-1/assignments/asg-course-1/lesson-report');
    });

    rerender(
      <AdminClassSubmissions
        cohortId="co-1"
        assignment={{ ...COURSE_ASSIGNMENT, id: 'asg-course-2', title: 'Course Review Unit 2' }}
        memberNames={{ s1: 'An Nguyễn', s2: 'Bình Trần' }}
        memberUserIds={{ s1: 'u1', s2: 'u2' }}
        memberNamesAvailable
        onBack={vi.fn()}
        onMutation={vi.fn(async () => {})}
      />,
    );

    await waitFor(() => {
      expect(get).toHaveBeenCalledWith('/admin/cohorts/co-1/assignments/asg-course-2/lesson-report');
    });

    freshB.resolve(
      makeReportPayload({
        assignment: { id: 'asg-course-2', title: 'Course Review Unit 2', completion_mode: 'pass_threshold', due_at: null, sealed: true },
        lessons: [{ tag: 'B05', label: 'FRESH-LESSON', total: 2 }],
        class: { counted: 1, assigned: 1, sample_low: false, lessons: [{ tag: 'B05', correct: 2, total: 2, pct: 100, weak: false, weak_learners: 0 }], weakest: [] },
        learners: [],
      }),
    );

    const tab = await screen.findByRole('tab', { name: 'Theo buổi' });
    fireEvent.click(tab);
    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });
    expect(panel.textContent).toContain('FRESH-LESSON');

    // Now let the older assignment A response resolve late — it must be ignored.
    staleA.resolve(
      makeReportPayload({
        lessons: [{ tag: 'B99', label: 'STALE-LESSON', total: 1 }],
        class: { counted: 1, assigned: 1, sample_low: false, lessons: [{ tag: 'B99', correct: 0, total: 1, pct: 0, weak: true, weak_learners: 1 }], weakest: ['B99'] },
        learners: [],
      }),
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(panel.textContent).toContain('FRESH-LESSON');
    expect(panel.textContent).not.toContain('STALE-LESSON');
  });

  it('uses neutral chip without warning icon for non-weak entries in "3 buổi thấp nhất"', async () => {
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) return makeTallyPayload();
      if (path.endsWith('/lesson-report')) {
        return makeReportPayload({
          class: {
            counted: 2,
            assigned: 2,
            sample_low: false,
            lessons: [
              { tag: 'B01', correct: 4, total: 10, pct: 40.0, weak: true, weak_learners: 2 },
              { tag: 'B02', correct: 6, total: 10, pct: 60.0, weak: false, weak_learners: 0 },
            ],
            weakest: ['B01', 'B02'],
          },
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post: vi.fn() } });

    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Theo buổi' }));
    const panel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });
    const summaryLine = panel.textContent?.includes('3 buổi thấp nhất:')
      ? within(panel).getByText('3 buổi thấp nhất:').closest('p')
      : null;
    expect(summaryLine).toBeTruthy();
    const b01Chip = within(summaryLine as HTMLElement).getByText('Buổi 1');
    const b02Chip = within(summaryLine as HTMLElement).getByText('Buổi 2');
    expect(b01Chip.querySelector('svg')).toBeTruthy();
    expect(b02Chip.querySelector('svg')).toBeNull();
    expect(b01Chip.className).not.toBe(b02Chip.className);
  });

  it('clears and reloads lesson report after returning work (Theo buổi -> Tổng kết -> Trả bài -> Theo buổi)', async () => {
    let lessonCalls = 0;
    const futureDue = new Date(Date.now() + 86_400_000).toISOString();
    const assignment = { ...COURSE_ASSIGNMENT, due_at: futureDue };
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/tally')) {
        return {
          ...makeTallyPayload(),
          sealed: false,
          students: [
            { ...makeTallyPayload().students[0], has_writing: true },
            makeTallyPayload().students[1],
          ],
        };
      }
      if (path.endsWith('/lesson-report')) {
        lessonCalls += 1;
        if (lessonCalls === 1) {
          return makeReportPayload({
            learners: [
              {
                student_id: 's1', name: 'An Nguyễn', student_code: 'HV01', state: 'graded',
                unreadable: false, moved_or_archived: false, score: 50, score_mismatch: false,
                reconciled: true, baseline: null, quiz_only: true,
                lessons: [
                  { tag: 'B01', correct: 2, answered: 5, total: 5, pct: 40.0, weak: true },
                  { tag: 'B02', correct: 3, answered: 5, total: 5, pct: 60.0, weak: false },
                ],
                weakest: ['B01'],
              },
            ],
          });
        }
        return makeReportPayload({
          class: {
            counted: 0,
            assigned: 2,
            sample_low: true,
            lessons: [],
            weakest: [],
          },
          learners: [
            {
              student_id: 's1', name: 'An Nguyễn', student_code: 'HV01', state: 'in_progress',
              unreadable: false, moved_or_archived: false, score: null, score_mismatch: false,
              reconciled: false, baseline: null, quiz_only: true, lessons: [], weakest: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected GET ${path}`);
    });
    const post = vi.fn(async () => ({ draft_restored: 2, audit_logged: true }));
    Object.defineProperty(window, 'api', { configurable: true, value: { get, post } });

    renderWorkspace(assignment);
    fireEvent.click(await screen.findByRole('tab', { name: 'Theo buổi' }));
    const firstPanel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });
    expect(firstPanel.textContent).toContain('40.0%');
    expect(lessonCalls).toBe(1);

    fireEvent.click(screen.getByRole('tab', { name: 'Tổng kết' }));
    const returnBtn = await screen.findByRole('button', { name: 'Trả bài' });
    fireEvent.click(returnBtn);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Trả bài' }));

    await waitFor(() => {
      expect(post).toHaveBeenCalledTimes(1);
      expect(lessonCalls).toBe(2);
    });

    fireEvent.click(await screen.findByRole('tab', { name: 'Theo buổi' }));
    const refreshedPanel = await screen.findByRole('tabpanel', { name: 'Theo buổi' });
    expect(refreshedPanel.textContent).toContain('Chưa có học viên nào chốt bài');
    expect(refreshedPanel.textContent).toContain('Đang làm');
    expect(refreshedPanel.textContent).not.toContain('40.0%');
  });
});
