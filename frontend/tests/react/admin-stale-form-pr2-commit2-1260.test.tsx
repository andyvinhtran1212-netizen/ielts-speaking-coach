import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

vi.mock('@/components/admin-access-gate', () => ({
  useAdminProfile: () => ({ id: 'admin-1260', email: 'admin@test.local', role: 'admin' }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>{children}</a>
  ),
}));

vi.mock('@/lib/admin-courses-api', () => ({
  getAdminCourses: vi.fn(async () => ({
    courses: [{ id: 'course-1', code: 'I65', name: 'IELTS 6.5', is_active: true }],
  })),
}));

import { AdminClassesDirectory } from '@/app/(authed-admin)/(classes)/admin/classes/admin-classes-directory';
import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';
import { AdminAccessCodesPanel } from '@/app/(authed-admin)/(users)/admin/users/admin-access-codes-panel';
import { LearnerCareNotesTab } from '@/app/(authed-admin)/(learners)/admin/learners/[ref]/learner-care-notes-tab';
import { changedCohortBody, cohortDraft } from '@/lib/admin-classes-model.mjs';
import { changedLessonBody, lessonDraft } from '@/lib/admin-class-detail-model.mjs';

beforeEach(() => {
  window.history.replaceState(null, '', '/admin/classes/cohort-1');
  if (!HTMLDialogElement.prototype.showModal) {
    HTMLDialogElement.prototype.showModal = function showModal() { this.open = true; };
  }
  if (!HTMLDialogElement.prototype.close) {
    HTMLDialogElement.prototype.close = function close() { this.open = false; };
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete (window as { api?: unknown }).api;
  window.history.replaceState(null, '', '/');
});

describe('1260 PR 2 Commit 2 — diff-only model helpers', () => {
  it('changedCohortBody returns only changed fields, clears optional fields to null, and reports unchanged', () => {
    const base = cohortDraft({
      id: 'c-1',
      name: '  Lớp A  ',
      course_id: 'course-1',
      code_prefix: 'LA',
      description: 'Ghi chú cũ',
    });
    expect(changedCohortBody(base)).toEqual({ ok: true, body: {}, changed: false });
    expect(changedCohortBody({ ...base, name: 'Lớp A' })).toEqual({ ok: true, body: {}, changed: false });
    expect(changedCohortBody({ ...base, description: '   ' })).toEqual({
      ok: true,
      body: { description: null },
      changed: true,
    });
    expect(changedCohortBody({ ...base, name: 'Lớp B', courseId: '' })).toEqual({
      ok: true,
      body: { name: 'Lớp B', course_id: null },
      changed: true,
    });
  });

  it('changedLessonBody returns only changed fields, ignores untouched attachments, and clears nullable fields to null', () => {
    const base = lessonDraft({
      id: 'l-1',
      title: 'Buổi 1',
      lesson_no: 1,
      lesson_date: '2026-12-01',
      body_md: 'Nội dung gốc',
      is_published: true,
      attachments: [{ label: 'Slide', url: 'https://example.com/a.pdf' }],
    });
    expect(changedLessonBody(base)).toEqual({ ok: true, body: {}, changed: false });
    expect(changedLessonBody({ ...base, title: 'Buổi 1 mới' })).toEqual({
      ok: true,
      body: { title: 'Buổi 1 mới' },
      changed: true,
    });
    expect(changedLessonBody({ ...base, lessonDate: '', body: '' })).toEqual({
      ok: true,
      body: { lesson_date: null, body_md: null },
      changed: true,
    });
    expect(changedLessonBody({
      ...base,
      attachments: [{ label: 'Slide', url: 'https://example.com/a.pdf' }],
      attachmentsTouched: true,
    })).toEqual({ ok: true, body: {}, changed: false });
  });
});

describe('1260 PR 2 Commit 2 — screens send only changed fields', () => {
  it('#2 cohort directory sends only changed field and skips PATCH when unchanged', async () => {
    const patch = vi.fn(async () => ({ ok: true }));
    const getWith = vi.fn(async (path: string) => {
      if (path.startsWith('/admin/cohorts')) {
        return {
          cohorts: [{
            id: 'cohort-1', name: 'Lớp IELTS', description: 'Mô tả gốc', code_prefix: 'IE',
            course_id: 'course-1', course: { id: 'course-1', code: 'I65', name: 'IELTS 6.5', is_active: true },
            is_active: true, member_count: 1, unactivated_count: 0, created_at: '2026-08-01T00:00:00Z',
          }],
          rollup_failed: false, course_lookup_failed: false,
        };
      }
      if (path.startsWith('/admin/courses')) return { courses: [{ id: 'course-1', code: 'I65', name: 'IELTS 6.5', is_active: true }] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, patch, post: vi.fn() } });

    render(<AdminClassesDirectory />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Tên lớp'), { target: { value: 'Lớp IELTS Mới' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith('/admin/cohorts/cohort-1', { name: 'Lớp IELTS Mới' });
  });

  it('#3 & #1 cohort detail and lesson editor send only changed fields', async () => {
    const patch = vi.fn(async () => ({ ok: true }));
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/members')) {
        return {
          cohort: { id: 'cohort-1', name: 'Lớp IELTS', code_prefix: 'IE', description: 'Gốc', course_id: 'course-1', is_active: true },
          member_count: 0, members: [],
        };
      }
      if (path.endsWith('/lessons')) {
        return {
          lessons: [{
            id: 'lesson-1', title: 'Buổi 1', lesson_no: 1, lesson_date: '2026-12-01',
            body_md: 'Nội dung gốc', attachments: [{ label: 'PDF', url: 'https://example.com/1.pdf' }],
            is_published: true, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
          }],
        };
      }
      if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-1', window_days: 30, items: [] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post: vi.fn(), delete: vi.fn() } });

    render(<AdminClassDetail cohortId="cohort-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa thông tin lớp' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Tiền tố mã'), { target: { value: '' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenLastCalledWith('/admin/cohorts/cohort-1', { code_prefix: null });

    patch.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: /Buổi học/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu buổi học' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Tiêu đề'), { target: { value: 'Buổi 1 sửa' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu buổi học' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenLastCalledWith('/admin/cohorts/cohort-1/lessons/lesson-1', { title: 'Buổi 1 sửa' });
  });

  it('#4 access code edit omits untouched permissions and clears session_limit to null', async () => {
    const patch = vi.fn(async () => ({ ok: true }));
    const getWith = vi.fn(async () => ([{
      id: 'code-1', code: 'AVER-2345', code_type: 'direct', cohort_id: 'cohort-1',
      cohort_name: 'Lớp IELTS', permissions: ['writing', 'speaking'], session_limit: 5,
      is_used: false, is_active: true, is_revoked: false, expires_at: null, created_at: '2026-12-01T00:00:00Z',
      assigned_users: [],
    }]));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, get: vi.fn(), patch, post: vi.fn(), delete: vi.fn() } });

    render(<AdminAccessCodesPanel profileId="admin-1260" cohorts={[]} cohortsError={null} expiringDays={7} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thao tác khác với mã AVER-2345' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sửa quyền' }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu quyền' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Thao tác khác với mã AVER-2345' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sửa quyền' }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Giới hạn lượt/), { target: { value: '' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu quyền' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith('/admin/access-codes/code-1', { session_limit: null });
  });

  it('#4 editing a redeemed code sends only the changed permission set, never redemption fields', async () => {
    const patch = vi.fn(async () => ({ ok: true }));
    const getWith = vi.fn(async () => ([{
      id: 'code-1', code: 'AVER-2345', code_type: 'direct', cohort_id: 'cohort-1',
      cohort_name: 'Lớp IELTS', permissions: ['writing', 'speaking'], session_limit: 5,
      is_used: true, used_by: 'learner-1', used_at: '2026-12-02T00:00:00Z',
      is_active: true, is_revoked: false, expires_at: null, created_at: '2026-12-01T00:00:00Z',
      assigned_users: [],
    }]));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, get: vi.fn(), patch, post: vi.fn(), delete: vi.fn() } });

    render(<AdminAccessCodesPanel profileId="admin-1260" cohorts={[]} cohortsError={null} expiringDays={7} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Thao tác khác với mã AVER-2345' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Sửa quyền' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /Writing/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu quyền' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    // toEqual ignores undefined keys, so compare the exact argument list.
    expect(patch.mock.calls[0]).toStrictEqual(['/admin/access-codes/code-1', { permissions: ['speaking'] }]);
  });

  it('#12 care note edit omits untouched fields, clears next_action to null, and skips PATCH when unchanged', async () => {
    const patch = vi.fn(async () => ({
      id: 'note-1', body: 'Nội dung gốc', next_action: null, due_on: '2026-12-30',
      done: false, is_initial: false, created_at: '2026-12-28T00:00:00Z', author_name: 'Admin',
      editable: true,
    }));
    const getWith = vi.fn(async () => ({
      items: [{
        id: 'note-1', body: 'Nội dung gốc', next_action: 'Gọi lại', due_on: '2026-12-30',
        done: false, is_initial: false, created_at: '2026-12-28T00:00:00Z', author_name: 'Admin',
        editable: true,
      }],
    }));
    Object.defineProperty(window, 'api', { configurable: true, value: { getWith, get: vi.fn(), patch, patchWith: patch, post: vi.fn(), delete: vi.fn() } });

    render(<LearnerCareNotesTab learnerRef="lrn-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Lưu thay đổi' })).toBeNull());
    expect(patch).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Sửa' }));
    const editForm = screen.getByRole('button', { name: 'Lưu thay đổi' }).closest('form')!;
    fireEvent.change(within(editForm).getByLabelText(/Việc tiếp theo/), { target: { value: '' } });
    fireEvent.click(within(editForm).getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch.mock.calls[0][1]).toEqual({ next_action: null });
  });
});
