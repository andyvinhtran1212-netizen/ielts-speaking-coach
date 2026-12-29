// 1155 (D-1512): every give and window dialog refuses a two-digit year on submit,
// says so in the dialog, sends nothing and keeps what the teacher typed.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

import { AdminWritingAssignments } from '@/app/(authed-admin-writing-assignments)/admin/writing/assignments/admin-writing-assignments';
import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';
import { ExamContentLibrary } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/exam-content-library';
import { RetakeAssignmentDialog } from '@/app/(authed-admin)/(mock-exams)/admin/mock-exams/retake-assignment-dialog';
import { DuplicateExamDialog } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/mock-exam-duplicate';
import { MockExamSetup } from '@/app/(authed-admin)/(mock-tests)/admin/mock-tests/mock-exam-setup';
import { InstructorDashboard } from '@/app/(authed-instructor)/instructor/instructor-dashboard';
import { SHORT_YEAR_ERROR } from '@/lib/due-date-year';

const auth = vi.hoisted(() => ({ status: 'signed-in', user: { id: 'inst-1' } }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => auth }));
vi.mock('@/lib/auth-api', () => ({ getAuthorizationIdentity: async () => ({ id: 'inst-1', role: 'instructor', email: 'teacher@example.com' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams('') }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-1', email: 'admin@example.com' }) }));
vi.mock('@/components/exercise-book/exercise-book-entry', () => ({ ExerciseBookAdminEntry: () => null }));
vi.mock('@/lib/admin-exam-content-api', () => ({
  getAdminExamContentPage: async () => ({
    items: [{
      id: 'paper', kind: 'reading', code: 'PAPER-1', title: 'Made-up paper', status: 'published', publish_ready: true,
      cohort_ids: ['c1'], mock_exams: [], is_public: false, public_practice_enabled: false,
      web_explanation_mode: 'disabled', web_explanation_ready: false,
    }],
    total: 1, total_complete: true, levels: [], levels_complete: true, failed_level_kinds: [], failed_kinds: [],
  }),
}));

const get = vi.fn();
const post = vi.fn();
const patch = vi.fn();

beforeAll(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
});

beforeEach(() => {
  sessionStorage.clear();
  window.history.replaceState(null, '', '/');
  Object.defineProperty(window, 'api', { configurable: true, value: { get, getWith: get, post, patch, delete: vi.fn() } });
  Object.defineProperty(window, 'WritingRenderers', { configurable: true, value: { SECTION_KEYS: {}, SECTION_RENDERERS: {} } });
});

afterEach(() => { cleanup(); get.mockReset(); post.mockReset(); patch.mockReset(); });

const routes = (table: Record<string, unknown>) => get.mockImplementation(async (path: string) => {
  const key = Object.keys(table).find((prefix) => path.startsWith(prefix));
  if (!key) throw new Error(`Unexpected GET ${path}`);
  return table[key];
});

async function expectRefused(field: HTMLInputElement, value: string) {
  expect(await screen.findByText(SHORT_YEAR_ERROR, { exact: false })).toBeTruthy();
  expect(post).not.toHaveBeenCalled();
  expect(patch).not.toHaveBeenCalled();
  expect(field.value).toBe(value);
}

const homework = () => {
  routes({
    '/admin/cohorts/cohort/assignments': { assignments: [{
      id: 'a1', title: 'Bài cũ', skill: 'listening', kind: 'daily', status: 'published', due_at: '2026-12-30T12:00:00Z',
      content_id: 'exam', content_config: {}, recipient_scope: 'class', created_at: '2026-12-01T00:00:00Z', timed_started_at: null,
      progress: { assigned: 5, submitted: 1, late: 0, missing: 0, no_account: 0, left: 0 },
    }] },
    '/admin/exam-content?kind=listening': { items: [{ id: 'other', title: 'Synthetic paper B', status: 'published', is_public: true, cohort_ids: ['cohort'], ready: true }] },
    '/': { items: [] },
  });
  render(<AdminClassHomework cohortId="cohort" members={[]} refreshKey={0} onMutation={vi.fn()} />);
};

it('class homework: give', async () => {
  homework();
  await screen.findByText('Bài cũ');
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
  fireEvent.change(screen.getByLabelText('Kỹ năng'), { target: { value: 'listening' } });
  await screen.findByRole('option', { name: /Synthetic paper B/ });
  fireEvent.change(screen.getByLabelText('Đề'), { target: { value: 'other' } });
  fireEvent.change(screen.getByLabelText('Tên bài giao'), { target: { value: 'Made-up give' } });
  const due = screen.getByRole('dialog').querySelector<HTMLInputElement>('input[type="date"]')!;
  fireEvent.change(due, { target: { value: '0026-12-30' } });
  fireEvent.click(screen.getByRole('button', { name: 'Giao cho cả lớp' }));
  await expectRefused(due, '0026-12-30');
});

it('class homework: change the due date', async () => {
  homework();
  await screen.findByText('Bài cũ');
  fireEvent.click(screen.getByRole('button', { name: /Đổi hạn/ }));
  const due = screen.getByRole('dialog').querySelector<HTMLInputElement>('input[type="date"]')!;
  fireEvent.change(due, { target: { value: '0202-12-30' } });
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /hạn/ }));
  await expectRefused(due, '0202-12-30');
});

it('paper library: give to a class', async () => {
  render(<ExamContentLibrary accountId="admin-1" cohorts={[{ id: 'c1', name: 'Lớp A' }]} />);
  await screen.findByText('PAPER-1');
  fireEvent.click(screen.getByRole('button', { name: 'Giao cho lớp', hidden: true }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.change(within(dialog).getByLabelText('Lớp'), { target: { value: 'c1' } });
  const due = within(dialog).getByLabelText('Hạn nộp') as HTMLInputElement;
  fireEvent.change(due, { target: { value: '0026-12-30' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));
  await expectRefused(due, '0026-12-30');
  expect(within(dialog).getByText(SHORT_YEAR_ERROR)).toBeTruthy();
});

const writing = async () => {
  routes({
    '/admin/writing/assignments': { capped: false, assignments: [{
      id: 'w1', prompt_id: 'p1', student_id: 's1', status: 'pending', assignment_group_id: 'g1', cohort_id: null, name: null,
      deadline: '2026-12-30T12:00:00Z', created_at: '2026-12-20T09:00:00Z', started_at: null, essay_id: null,
      writing_prompts: { title: 'Made-up prompt', task_type: 'task2', difficulty: null }, students: { full_name: 'Nguyễn An', student_code: 'HV01' },
    }] },
    '/admin/writing/prompts': { prompts: [{ id: 'p1', title: 'Made-up prompt', task_type: 'task2' }] },
    '/admin/writing/cohorts': [],
    '/admin/students': [{ id: 's1', full_name: 'Nguyễn An', student_code: 'HV01' }],
  });
  render(<AdminWritingAssignments />);
  await screen.findAllByText('Nguyễn An');
};

it('Writing: change the due date', async () => {
  await writing();
  fireEvent.click(screen.getByRole('button', { name: 'Đổi hạn' }));
  const due = screen.getByLabelText('Ngày hạn mới') as HTMLInputElement;
  fireEvent.change(due, { target: { value: '0026-12-30' } });
  fireEvent.click(screen.getByRole('button', { name: 'Lưu hạn mới' }));
  await expectRefused(due, '0026-12-30');
});

it('Writing: give', async () => {
  await writing();
  post.mockResolvedValue({ student_count: 1, duplicate_student_ids: [] });
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài mới' }));
  const dialog = screen.getByRole('dialog');
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Nguyễn An/ }));
  fireEvent.click(await within(dialog).findByRole('checkbox', { name: /Made-up prompt/ }));
  fireEvent.change(within(dialog).getByLabelText(/Hạn nộp/), { target: { value: '0026-12-30T19:00' } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Rà lại trước khi giao' }));
  const confirm = await within(dialog).findByRole('button', { name: 'Xác nhận giao 1 bài' }) as HTMLButtonElement;
  await waitFor(() => expect(confirm.disabled).toBe(false));
  expect(post.mock.calls.map(([path]) => path)).toEqual(['/admin/writing/assignments/duplicates-preview']); // reads only
  post.mockClear();
  fireEvent.click(confirm);
  await within(dialog).findByText(SHORT_YEAR_ERROR);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Quay lại chỉnh' }));
  await expectRefused(within(dialog).getByLabelText(/Hạn nộp/) as HTMLInputElement, '0026-12-30T19:00');
});

const exam = {
  id: 'e1', code: 'KT1', title: 'Made-up exam', status: 'draft', exam_mode: 'sequential', exam_mode_v2: 'live', is_open: false,
  active_section: 'not_started', created_at: '2026-11-20T01:00:00Z', review_eligible: false, display_state: 'draft', audience_count: 0,
  skills: ['reading'],
};

it.each([
  ['live', ['Ngày giờ bắt đầu']],
  ['self_paced', ['Mở từ', 'Đến']],
] as const)('mock exam: set up, %s', async (mode, labels) => {
  routes({
    '/admin/mock-exams/e1/audience': { items: [], practice_overlap: null },
    '/admin/mock-exams/picker': { items: [], total: 0, limit: 25, offset: 0 },
    '/admin/mock-exams': { exams: [{ ...exam, exam_mode_v2: mode, draft_state: { step: 'mode' } }] },
  });
  window.history.replaceState(null, '', '/admin/mock-tests/e1/setup?step=mode');
  render(<MockExamSetup examId="e1" />);
  for (const label of labels) {
    const field = await screen.findByLabelText(new RegExp(label), { selector: 'input[type="datetime-local"]' }) as HTMLInputElement;
    fireEvent.change(field, { target: { value: '0026-12-30T19:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await expectRefused(field, '0026-12-30T19:00');
    fireEvent.change(field, { target: { value: '' } });
  }
});

it('mock exam: duplicate', async () => {
  routes({ '/admin/mock-exams/e1/audience': { items: [], practice_overlap: null }, '/admin/mock-exams': { exams: [exam] } });
  render(<DuplicateExamDialog source={exam} onClose={vi.fn()} onCreated={vi.fn()} />);
  const field = await screen.findByLabelText(/Giờ bắt đầu/) as HTMLInputElement;
  fireEvent.change(field, { target: { value: '0026-12-30T19:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Tạo bản sao' }));
  await expectRefused(field, '0026-12-30T19:00');
});

it('mock exam: retake window', async () => {
  routes({ '/admin/mock-exams/source/retest-summary': { students: [{ user_id: 'u1', student_name: 'Nguyễn An', skills: ['reading'] }] }, '/': { assignments: [] } });
  const row = { id: 'r1', code: 'R1', title: 'Retake', status: 'draft', cohortId: null, listeningTestId: null, readingTestId: 'read-1' };
  const source = { ...row, id: 'source', code: 'SOURCE', title: 'Source', status: 'published' };
  render(<RetakeAssignmentDialog exam={row} exams={[row, source]} cohorts={[]} onClose={vi.fn()} onChanged={vi.fn()} />);
  fireEvent.change(screen.getByLabelText('Đề gốc'), { target: { value: 'source' } });
  await screen.findByText('Nguyễn An');
  for (const label of [/Đóng lúc/, /Mở từ/]) {
    const field = screen.getByLabelText(label) as HTMLInputElement;
    const before = field.value;
    fireEvent.change(field, { target: { value: '0026-12-30T19:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gán assignment đã chọn' }));
    await expectRefused(field, '0026-12-30T19:00');
    fireEvent.change(field, { target: { value: before } });
  }
});

it('instructor: give', async () => {
  routes({
    '/instructor/cohorts': [{ id: 'c1', name: 'Lớp A', created_at: null }],
    '/instructor/students': [{ id: 's1', full_name: 'Nguyễn An', student_code: 'HV01', cohort_id: 'c1', user_id: 'u1' }],
    '/instructor/prompts': [{ id: 'p1', title: 'Made-up prompt', task_type: 'task2' }],
    '/instructor/': [],
  });
  render(<InstructorDashboard />);
  await screen.findByText('Nguyễn An');
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài' }));
  const form = screen.getByRole('heading', { name: 'Giao một đề bài' }).closest('article')!.querySelector('form')!;
  fireEvent.change(within(form).getByLabelText('Đề bài'), { target: { value: 'p1' } });
  fireEvent.change(within(form).getByLabelText('Lớp'), { target: { value: 'c1' } });
  const due = within(form).getByLabelText(/Hạn nộp/) as HTMLInputElement;
  fireEvent.change(due, { target: { value: '0026-12-30T19:00' } });
  fireEvent.submit(form);
  await expectRefused(due, '0026-12-30T19:00');
});
