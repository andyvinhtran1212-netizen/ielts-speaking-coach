import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { AdminClassStudentWork } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-student-work';
import { openArtifact } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-submissions';
import { AdminSpeakingSessions } from '@/app/(authed-admin)/(speaking-sessions)/admin/speaking/sessions/admin-speaking-sessions';

const mockState = vi.hoisted(() => ({
  search: '',
  replace: vi.fn(),
  getSessions: vi.fn(),
  getDetail: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockState.replace }),
  useSearchParams: () => new URLSearchParams(mockState.search),
}));

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('@/lib/admin-speaking-sessions-api', () => ({
  getAdminSpeakingSessions: (query: URLSearchParams) => mockState.getSessions(query),
  getAdminSpeakingSessionDetail: (id: string) => mockState.getDetail(id),
  rebuildAdminSpeakingSummary: vi.fn(),
  regradeAdminSpeakingResponse: vi.fn(),
  regradeAdminSpeakingSession: vi.fn(),
}));

function makeDetail(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sess-1',
    user_id: 'u-1',
    user_email: 'student@test.local',
    user_lookup_failed: false,
    mode: 'practice',
    part: 2,
    topic: 'Describe a park',
    status: 'completed',
    started_at: '2026-12-01T08:00:00Z',
    completed_at: '2026-12-01T08:10:00Z',
    overall_band: 6.0,
    band_fc: 6.0,
    band_lr: 6.0,
    band_gra: 6.0,
    band_p: 6.0,
    error_code: null,
    error_message: null,
    failed_step: null,
    last_error_at: null,
    questions_lookup_failed: false,
    responses_lookup_failed: false,
    full_test_siblings_lookup_failed: false,
    questions: [
      { id: 'q1', question_text: 'Healthy question', order_num: 1 },
      { id: 'q2', question_text: 'Failed question', order_num: 2 },
    ],
    responses: [
      {
        id: 'r1',
        question_id: 'q1',
        transcript: 'Good answer',
        overall_band: 6.5,
        grading_status: 'completed',
        stt_status: 'completed',
        feedback: null,
      },
      {
        id: 'r2',
        question_id: 'q2',
        transcript: 'Failed answer',
        overall_band: null,
        grading_status: 'failed',
        stt_status: 'completed',
        feedback: null,
      },
    ],
    ...overrides,
  };
}

const originalWindowApiDescriptor = Object.getOwnPropertyDescriptor(window, 'api');

beforeEach(() => {
  // jsdom 26 has no HTMLDialogElement.showModal/close (AdminV2Dialog uses native <dialog>).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  mockState.search = '';
  mockState.replace.mockReset();
  mockState.getSessions.mockReset().mockResolvedValue([]);
  mockState.getDetail.mockReset().mockResolvedValue(makeDetail());
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  if (originalWindowApiDescriptor) {
    Object.defineProperty(window, 'api', originalWindowApiDescriptor);
  } else {
    delete (window as { api?: unknown }).api;
  }
});

it('(a) view=class renders class header, back-to-class link, closed repair <details>, and only repairs broken responses', async () => {
  mockState.search = 'session=sess-1&view=class&cohort=cohort-42';

  render(<AdminSpeakingSessions />);

  expect(await screen.findByRole('heading', { level: 1, name: 'Bài Speaking của lớp' })).toBeTruthy();
  const backLink = screen.getByRole('link', { name: '← Về lớp' });
  expect(backLink.getAttribute('href')).toBe('/admin/classes/cohort-42');

  const dialog = await screen.findByRole('dialog');
  const repairDetails = dialog.querySelector('details.ass-repair-details') as HTMLDetailsElement | null;
  expect(repairDetails).toBeTruthy();
  expect(repairDetails?.open).toBe(false);
  expect(within(repairDetails!).getByText('Công cụ khôi phục điểm (gọi AI, đổi điểm lớp)')).toBeTruthy();

  const healthyCard = within(dialog).getByText('Healthy question').closest('article') as HTMLElement;
  expect(within(healthyCard).queryByRole('button', { name: 'Chấm lại câu này' })).toBeNull();

  const failedCard = within(dialog).getByText('Failed question').closest('article') as HTMLElement;
  expect(within(failedCard).getByRole('button', { name: 'Chấm lại câu này' })).toBeTruthy();
});

it('(b) view=class opens repair <details> by default when the session has an errorCode', async () => {
  mockState.search = 'session=sess-1&view=class&cohort=cohort-42';
  mockState.getDetail.mockResolvedValueOnce(makeDetail({
    error_code: 'grading_failed',
    error_message: 'Model timeout',
    failed_step: 'grade',
  }));

  render(<AdminSpeakingSessions />);

  const dialog = await screen.findByRole('dialog');
  const repairDetails = dialog.querySelector('details.ass-repair-details') as HTMLDetailsElement | null;
  expect(repairDetails).toBeTruthy();
  expect(repairDetails?.open).toBe(true);
  expect(within(repairDetails!).getByRole('button', { name: 'Full regrade' })).toBeTruthy();
});

it('(c) without view=class keeps default QA heading, workspace link, visible repair controls, and per-question buttons', async () => {
  mockState.search = 'session=sess-1';

  const { container } = render(<AdminSpeakingSessions />);

  expect(await screen.findByRole('heading', { level: 1, name: 'Sessions & grading' })).toBeTruthy();
  expect(screen.getByRole('link', { name: '← Speaking workspace' }).getAttribute('href')).toBe('/admin/speaking');

  const filterActions = container.querySelector('.ass-filter-actions');
  expect(filterActions?.closest('.ass-filters')).toBeTruthy();
  expect(Array.from(filterActions?.querySelectorAll('button') ?? []).map((b) => b.textContent?.trim())).toEqual([
    'Áp dụng',
    'Đặt lại',
  ]);

  const dialog = await screen.findByRole('dialog');
  expect(dialog.querySelector('details.ass-repair-details')).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'Full regrade' })).toBeTruthy();
  expect(within(dialog).getAllByRole('button', { name: 'Chấm lại câu này' })).toHaveLength(2);
});

it('(d) class view hides global filters/list, skips global list fetch, and sends Close back to class', async () => {
  mockState.search = 'session=sess-1&view=class&cohort=cohort-42';
  mockState.getSessions.mockResolvedValue([
    {
      id: 'sess-global',
      user_id: 'u-global',
      user_email: 'global@test.local',
      user_lookup_failed: false,
      mode: 'practice',
      part: 1,
      topic: 'Unrelated global topic',
      status: 'completed',
      started_at: '2026-12-01T08:00:00Z',
      overall_band: 7.0,
      error_code: null,
    },
  ]);

  render(<AdminSpeakingSessions />);
  const dialog = await screen.findByRole('dialog');

  expect(mockState.getSessions).not.toHaveBeenCalled();
  expect(screen.queryByRole('region', { name: 'Bộ lọc session' })).toBeNull();
  expect(screen.queryByRole('region', { name: 'Bảng Sessions Speaking' })).toBeNull();
  expect(screen.queryByText('Unrelated global topic')).toBeNull();
  expect(screen.getByRole('link', { name: 'Mở không gian chung' }).getAttribute('href')).toBe('/admin/speaking/sessions');

  fireEvent.click(within(dialog).getAllByRole('button', { name: 'Đóng' }).at(-1)!);
  expect(mockState.replace).toHaveBeenCalledWith('/admin/classes/cohort-42');
});

it('(e) two-class isolation: closing a session from class A never exposes class B sessions under class A', async () => {
  const classBSessionRow = {
    id: 'sess-b',
    user_id: 'u-b',
    user_email: 'student-b@test.local',
    user_lookup_failed: false,
    mode: 'practice',
    part: 2,
    topic: 'Class B Topic',
    status: 'completed',
    started_at: '2026-12-01T09:00:00Z',
    overall_band: 7.5,
    error_code: null,
  };
  mockState.getSessions.mockResolvedValue([classBSessionRow]);
  mockState.getDetail.mockResolvedValue(
    makeDetail({
      id: 'sess-a',
      user_id: 'u-a',
      user_email: 'student-a@test.local',
      topic: 'Class A Topic',
    }),
  );

  mockState.search = 'session=sess-a&view=class&cohort=cohort-a';
  const { rerender } = render(<AdminSpeakingSessions />);

  expect(await screen.findByRole('heading', { level: 1, name: 'Bài Speaking của lớp' })).toBeTruthy();
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('Class A Topic')).toBeTruthy();
  expect(screen.getByRole('link', { name: '← Về lớp' }).getAttribute('href')).toBe('/admin/classes/cohort-a');
  expect(screen.queryByText('Class B Topic')).toBeNull();
  expect(screen.queryByText('student-b@test.local')).toBeNull();
  expect(mockState.getSessions).not.toHaveBeenCalled();

  fireEvent.click(within(dialog).getAllByRole('button', { name: 'Đóng' }).at(-1)!);
  expect(mockState.replace).toHaveBeenCalledWith('/admin/classes/cohort-a');

  mockState.search = 'view=class&cohort=cohort-a';
  rerender(<AdminSpeakingSessions />);

  expect(screen.getByRole('heading', { level: 1, name: 'Bài Speaking của lớp' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.queryByRole('region', { name: 'Bảng Sessions Speaking' })).toBeNull();
  expect(screen.queryByText('Class B Topic')).toBeNull();
  expect(screen.queryByText('student-b@test.local')).toBeNull();
  expect(mockState.getSessions).not.toHaveBeenCalled();

  mockState.search = '';
  rerender(<AdminSpeakingSessions />);
  expect(await screen.findByRole('heading', { level: 1, name: 'Sessions & grading' })).toBeTruthy();
  expect(await screen.findByText('Class B Topic')).toBeTruthy();
});

it('class submissions and student work both emit view=class&cohort=<id> links for speaking sessions', async () => {
  expect(openArtifact({ artifact_kind: 'session', artifact_id: 'sess-9' } as any, 'cohort-77')).toBe(
    '/admin/speaking/sessions?session=sess-9&view=class&cohort=cohort-77',
  );

  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async () => ({
        student: { id: 'st-1', name: 'Lan', student_code: 'S01', activated: true },
        homework_stale: false,
        items: [
          {
            assignment_id: 'a-1',
            title: 'Speaking Part 2',
            skill: 'speaking',
            status: 'submitted',
            artifact_kind: 'session',
            artifact_id: 'sess-9',
            has_writing: false,
            bank_id: null,
          },
        ],
      })),
    },
  });

  render(
    <AdminClassStudentWork
      cohortId="cohort-77"
      subject={{ student_id: 'st-1', user_id: 'u-1', name: 'Lan', student_code: 'S01' }}
      onClose={vi.fn()}
      onOpenAssignment={vi.fn()}
    />,
  );

  const link = await screen.findByRole('link', { name: 'Nghe bài' });
  expect(link.getAttribute('href')).toBe('/admin/speaking/sessions?session=sess-9&view=class&cohort=cohort-77');
});
