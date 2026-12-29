import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/exercise-book/exercise-book-entry', () => ({ ExerciseBookAdminEntry: () => null }));

import { AdminClassHomework } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-homework';
import type { Member } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail-types';
import { clearHomeworkContent, homeworkDraft, nextHomeworkDraft, pickHomeworkContent } from '@/lib/admin-class-homework-model.mjs';

const NEXT = 'Giao thêm bài cho lớp này';
const OTHER = 'Giao bài này cho lớp khác';
const member = (id: string, name: string): Member => ({
  student_id: id, student_code: null, name, user_id: `u-${id}`, sessions: 0, sessions_completed: 0, last_active: null, ai_cost_usd: 0,
});
const MEMBERS = [member('st-1', 'An'), member('st-2', 'Bình'), member('st-3', 'Chi')];
const ASSIGNMENT = {
  id: 'as-1', title: 'Bài cũ', skill: 'listening', kind: 'daily', status: 'published', due_at: null,
  content_id: 'old', content_config: {}, recipient_scope: 'class', created_at: null, timed_started_at: null,
  progress: { assigned: 2, submitted: 1, late: 0, missing: 0, no_account: 0, left: 0 },
};

let post: ReturnType<typeof vi.fn>;
beforeEach(() => {
  post = vi.fn(async () => ({ student_count: 2, unactivated_count: 0 }));
  Object.defineProperty(window, 'api', { configurable: true, value: {
    get: vi.fn(async (path: string) => {
      if (path.endsWith('/assignments')) return { assignments: [ASSIGNMENT], reconcile_failed: false };
      if (path === '/admin/exam-content?kind=listening') return { items: [
        { id: 'lis-1', title: 'Đề nghe số 1', status: 'published', is_public: false, cohort_ids: [] },
        { id: 'lis-2', title: 'Đề nghe số 2', status: 'published', is_public: false, cohort_ids: [] },
      ] };
      if (path.endsWith('/listening-skill-drills')) return { items: [
        { id: 'dr-1', title: 'Bản đồ 1', code: 'D1', group: 'Map', ready: true, dictation_ready: true },
        { id: 'dr-2', title: 'Bản đồ 2', code: 'D2', group: 'Map', ready: true, dictation_ready: false },
        { id: 'dr-3', title: 'Bản đồ 3', code: 'D3', group: 'Map', ready: true, dictation_ready: true },
        { id: 'dr-4', title: 'Điền từ 1', code: 'D4', group: 'Form', ready: true, dictation_ready: true },
      ] };
      if (path.includes('/speaking-topics')) return { items: [
        { id: `tp-${path.slice(-1)}`, title: `Chủ đề Part ${path.slice(-1)}`, ready: true },
      ] };
      return { items: [] };
    }),
    post,
    patch: vi.fn(async () => ({ due_at: null })),
    delete: vi.fn(),
  } });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const props = { refreshKey: 0, onMutation: () => {} };
const box = () => screen.findByRole('dialog', { name: 'Giao bài mới' });
const field = (dialog: HTMLElement, name: string) => within(dialog).getByLabelText(name) as HTMLInputElement;
const set = (dialog: HTMLElement, name: string, value: string) => fireEvent.change(field(dialog, name), { target: { value } });
const pick = async (dialog: HTMLElement, label: string, title: string, id: string) => {
  await within(dialog).findByRole('option', { name: new RegExp(title) });
  set(dialog, label, id);
};
const bodyOf = (call: number) => post.mock.calls[call][1] as Record<string, unknown>;

async function openBox() {
  await screen.findByText('Bài cũ');
  fireEvent.click(screen.getByRole('button', { name: 'Giao bài lớp' }));
  return box();
}

/** Đề Listening có kiểm soát, chép chính tả bắt buộc, giao cho An và Bình. */
// A deadline always ahead of the clock and within the years the form accepts.
const NEXT_YEAR_DUE = `${new Date().getFullYear() + 1}-01-02`;

async function giveControlledListening({ due = NEXT_YEAR_DUE } = {}) {
  const dialog = await openBox();
  set(dialog, 'Kỹ năng', 'listening');
  await pick(dialog, 'Đề', 'Đề nghe số 1', 'lis-1');
  fireEvent.click(within(dialog).getByRole('radio', { name: /Chỉ học viên được giao/ }));
  fireEvent.click(within(dialog).getByRole('radio', { name: 'Bắt buộc' }));
  fireEvent.click(within(dialog).getByRole('radio', { name: /Giáo viên mở lời giải sau/ }));
  set(dialog, 'Ngày hạn · Việt Nam', due);
  set(dialog, 'Giờ hạn · Việt Nam', '20:30');
  set(dialog, 'Dặn dò', 'Nghe hai lần');
  set(dialog, 'Giao cho', 'subset');
  fireEvent.click(within(dialog).getByLabelText('An'));
  fireEvent.click(within(dialog).getByLabelText('Bình'));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho 2 học viên' }));
}

describe('584 · D-692: giao thêm bài cho lớp này', () => {
  it('keeps how the last paper was given and takes only the new paper and its title', async () => {
    render(<AdminClassHomework cohortId="c-1" courseId={null} members={MEMBERS} {...props} />);
    await giveControlledListening();
    fireEvent.click(await screen.findByRole('button', { name: NEXT }));
    // Lớp chưa gắn khoá: không có nút sang lớp khác, nút giao thêm vẫn có.
    expect(screen.queryByRole('button', { name: OTHER })).toBeNull();

    const dialog = await box();
    expect(field(dialog, 'Tên bài giao').value).toBe('');
    expect(field(dialog, 'Dặn dò').value).toBe('');
    expect(field(dialog, 'Đề').value).toBe('');
    await pick(dialog, 'Đề', 'Đề nghe số 2', 'lis-2');
    expect(field(dialog, 'Tên bài giao').value).toBe('Đề nghe số 2');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho 2 học viên' }));
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));

    expect(bodyOf(0)).toMatchObject({ content_id: 'lis-1', title: 'Đề nghe số 1', web_explanation_mode: 'admin_release', instructions: 'Nghe hai lần' });
    expect(typeof bodyOf(0).give_request_id).toBe('string');
    expect(typeof bodyOf(1).give_request_id).toBe('string');
    expect(bodyOf(1).give_request_id).not.toBe(bodyOf(0).give_request_id);
    expect(bodyOf(1)).toEqual({
      ...bodyOf(0), content_id: 'lis-2', title: 'Đề nghe số 2', instructions: null,
      web_explanation_mode: 'disabled', post_test_capture_required: false,
      give_request_id: bodyOf(1).give_request_id,
    });
    expect(bodyOf(1)).toMatchObject({
      skill: 'listening', delivery_mode: 'assigned_practice', dictation_mode: 'required',
      due_date: NEXT_YEAR_DUE, due_time: '20:30', student_ids: ['st-1', 'st-2'],
    });
  });

  it('sits before the other-class button, also when some learners are not activated yet', async () => {
    post.mockResolvedValueOnce({ student_count: 2, unactivated_count: 1 });
    render(<AdminClassHomework cohortId="c-1" courseId="course-1" members={MEMBERS} {...props} />);
    await giveControlledListening();
    const banner = (await screen.findByText(/1 bạn chưa kích hoạt/)).closest('[role="alert"]') as HTMLElement;
    expect(within(banner).getAllByRole('button').map((button) => button.textContent)).toEqual([NEXT, OTHER]);
  });

  it('drops a learner who left and never widens an emptied group to the class', async () => {
    const view = render(<AdminClassHomework cohortId="c-1" members={MEMBERS} {...props} />);
    await giveControlledListening();
    await screen.findByRole('button', { name: NEXT });
    view.rerender(<AdminClassHomework cohortId="c-1" members={[MEMBERS[1], MEMBERS[2]]} {...props} />);
    fireEvent.click(screen.getByRole('button', { name: NEXT }));
    let dialog = await box();
    expect(within(dialog).getByRole('button', { name: 'Giao cho 1 học viên' })).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));

    view.rerender(<AdminClassHomework cohortId="c-1" members={[MEMBERS[2]]} {...props} />);
    fireEvent.click(screen.getByRole('button', { name: NEXT }));
    dialog = await box();
    expect(field(dialog, 'Giao cho').value).toBe('subset');
    await pick(dialog, 'Đề', 'Đề nghe số 2', 'lis-2');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho 0 học viên' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Chọn ít nhất một học viên nhận bài.');
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('keeps the box open with no button when the give fails', async () => {
    post.mockRejectedValueOnce(Object.assign(new Error('Đề này chưa có transcript.'), { status: 422 }));
    render(<AdminClassHomework cohortId="c-1" courseId="course-1" members={MEMBERS} {...props} />);
    await giveControlledListening();
    const dialog = await box();
    expect(await within(dialog).findByText('Đề này chưa có transcript.')).toBeTruthy();
    expect(field(dialog, 'Tên bài giao').value).toBe('Đề nghe số 1');
    expect(screen.queryByRole('button', { name: NEXT })).toBeNull();
  });

  it('goes away when the class changes', async () => {
    const view = render(<AdminClassHomework cohortId="c-1" members={MEMBERS} {...props} />);
    await giveControlledListening();
    await screen.findByRole('button', { name: NEXT });
    view.rerender(<AdminClassHomework cohortId="c-2" members={MEMBERS} {...props} />);
    await waitFor(() => expect(screen.queryByRole('button', { name: NEXT })).toBeNull());
    view.rerender(<AdminClassHomework cohortId="c-1" members={MEMBERS} {...props} />);
    await screen.findByText('Bài cũ');
    expect(screen.queryByRole('button', { name: NEXT })).toBeNull();
  });

  it.each([
    ['closing an assignment', async () => { fireEvent.click(screen.getByRole('button', { name: 'Đóng bài' })); }, /Đã đóng bài/],
    ['changing a deadline', async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Đổi hạn' })[0]);
      const dialog = await screen.findByRole('dialog', { name: 'Đổi hạn nộp' });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Đổi hạn' }));
    }, /Đã bỏ hạn nộp/],
  ])('goes away with the other-class button after %s', async (_name, act, done) => {
    render(<AdminClassHomework cohortId="c-1" courseId="course-1" members={MEMBERS} {...props} />);
    await giveControlledListening();
    await screen.findByRole('button', { name: NEXT });
    await act();
    await screen.findByText(done);
    expect(screen.queryByRole('button', { name: NEXT })).toBeNull();
    expect(screen.queryByRole('button', { name: OTHER })).toBeNull();
  });
});

describe('584: tên bài tự điền theo đề', () => {
  it('follows the paper until it is edited by hand', async () => {
    render(<AdminClassHomework cohortId="c-1" members={MEMBERS} {...props} />);
    const dialog = await openBox();
    set(dialog, 'Kỹ năng', 'listening');
    await pick(dialog, 'Đề', 'Đề nghe số 1', 'lis-1');
    expect(field(dialog, 'Tên bài giao').value).toBe('Đề nghe số 1');
    set(dialog, 'Đề', 'lis-2');
    expect(field(dialog, 'Tên bài giao').value).toBe('Đề nghe số 2');
    set(dialog, 'Đề', '');
    expect(field(dialog, 'Tên bài giao').value).toBe('');
    set(dialog, 'Đề', 'lis-1');
    set(dialog, 'Tên bài giao', 'Bài tối thứ Hai');
    set(dialog, 'Đề', 'lis-2');
    expect(field(dialog, 'Tên bài giao').value).toBe('Bài tối thứ Hai');
    set(dialog, 'Kỹ năng', 'speaking');
    expect(field(dialog, 'Tên bài giao').value).toBe('Bài tối thứ Hai');
  });

  it.each([
    ['Part', async (dialog: HTMLElement) => { await pick(dialog, 'Chủ đề', 'Chủ đề Part 1', 'tp-1'); }, (dialog: HTMLElement) => set(dialog, 'Part', '2')],
    ['loại bài', async (dialog: HTMLElement) => { await pick(dialog, 'Chủ đề', 'Chủ đề Part 1', 'tp-1'); }, (dialog: HTMLElement) => fireEvent.click(within(dialog).getByLabelText('Bài sau buổi học'))],
    ['kỹ năng', async (dialog: HTMLElement) => { await pick(dialog, 'Chủ đề', 'Chủ đề Part 1', 'tp-1'); }, (dialog: HTMLElement) => set(dialog, 'Kỹ năng', 'reading')],
    ['kho Listening', async (dialog: HTMLElement) => {
      set(dialog, 'Kỹ năng', 'listening'); await pick(dialog, 'Đề', 'Đề nghe số 1', 'lis-1');
    }, (dialog: HTMLElement) => set(dialog, 'Kho Listening', 'drill')],
    ['dạng kỹ năng', async (dialog: HTMLElement) => {
      set(dialog, 'Kỹ năng', 'listening'); set(dialog, 'Kho Listening', 'drill'); await pick(dialog, 'Đề', 'Bản đồ 1', 'dr-1');
    }, (dialog: HTMLElement) => set(dialog, 'Dạng kỹ năng', 'Form')],
  ])('is cleared with the paper when changing %s', async (_name, choose, change) => {
    render(<AdminClassHomework cohortId="c-1" members={MEMBERS} {...props} />);
    const dialog = await openBox();
    await choose(dialog);
    expect(field(dialog, 'Tên bài giao').value).not.toBe('');
    change(dialog);
    await waitFor(() => expect(field(dialog, 'Tên bài giao').value).toBe(''));
  });
});

it('584: a skill drill is pre-ticked for dictation only when that drill is ready for it', async () => {
  render(<AdminClassHomework cohortId="c-1" members={MEMBERS} {...props} />);
  let dialog = await openBox();
  set(dialog, 'Kỹ năng', 'listening');
  set(dialog, 'Kho Listening', 'drill');
  await pick(dialog, 'Đề', 'Bản đồ 1', 'dr-1');
  set(dialog, 'Dạng kỹ năng', 'Map');
  set(dialog, 'Đề', 'dr-1');
  fireEvent.click(within(dialog).getByLabelText(/Bắt buộc chép chính tả/));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));
  fireEvent.click(await screen.findByRole('button', { name: NEXT }));

  dialog = await box();
  const tick = () => field(dialog, 'Bắt buộc chép chính tả');
  await within(dialog).findByRole('option', { name: /Bản đồ 2/ });
  expect(field(dialog, 'Dạng kỹ năng').value).toBe('Map');
  expect(tick().checked).toBe(false);
  set(dialog, 'Đề', 'dr-2');
  expect(tick().checked).toBe(false);
  set(dialog, 'Đề', 'dr-3');
  expect(tick().checked).toBe(true);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Giao cho cả lớp' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
  expect(bodyOf(1)).toMatchObject({ content_id: 'dr-3', listening_skill_drill: true, dictation_required: true });

  fireEvent.click(await screen.findByRole('button', { name: NEXT }));
  dialog = await box();
  await within(dialog).findByRole('option', { name: /Bản đồ 3/ });
  set(dialog, 'Dạng kỹ năng', 'Form');
  set(dialog, 'Đề', 'dr-4');
  expect(tick().checked).toBe(false);
});

describe('584: hạn của hộp kế tiếp, theo giờ Việt Nam', () => {
  const given = { ...homeworkDraft(), dueDate: '2026-12-23', dueTime: '11:30', dueDays: '3' };
  const at = (iso: string) => new Date(iso);

  it.each([
    ['one minute before the deadline', '2026-12-23T11:29:00+07:00', '2026-12-23', '11:30'],
    ['at the deadline', '2026-12-23T11:30:00+07:00', '2026-12-23', '19:00'],
    ['after 19:00 the same day', '2026-12-23T19:10:00+07:00', '2026-12-24', '19:00'],
  ])('%s', (_name, now, dueDate, dueTime) => {
    expect(nextHomeworkDraft(given, [], at(now))).toMatchObject({ dueDate, dueTime });
  });

  it('leaves an empty deadline empty and reads a missing hour as 19:00, like the server', () => {
    expect(nextHomeworkDraft({ ...given, dueDate: '' }, [], at('2026-12-23T12:00:00+07:00')).dueDate).toBe('');
    expect(nextHomeworkDraft({ ...given, dueTime: '' }, [], at('2026-12-23T18:00:00+07:00'))).toMatchObject({ dueDate: '2026-12-23', dueTime: '' });
  });

  it('keeps the number of days and the hour of an after-lesson assignment', () => {
    const next = nextHomeworkDraft({ ...given, kind: 'lesson', questionMode: 'manual', questionIds: ['q1'] }, [], at('2027-01-01T08:00:00+07:00'));
    expect(next).toMatchObject({ kind: 'lesson', dueDays: '3', dueTime: '11:30', questionMode: 'manual', questionIds: [] });
  });
});

it('584: course thresholds return to default and a long paper title is cut at 300 characters', () => {
  const given = { ...homeworkDraft(), skill: 'course', passPct: '75', retakeSize: '10', completionMode: 'single_attempt', timeLimitMinutes: '30' };
  expect(nextHomeworkDraft(given, [])).toMatchObject({ skill: 'course', passPct: '', retakeSize: '', completionMode: 'mastery', timeLimitMinutes: '' });
  const picked = pickHomeworkContent(homeworkDraft(), { id: 'x', title: 'a'.repeat(350) });
  expect(picked.title).toHaveLength(300);
  expect(clearHomeworkContent(picked)).toMatchObject({ title: '', contentId: '', questionIds: [] });
});
