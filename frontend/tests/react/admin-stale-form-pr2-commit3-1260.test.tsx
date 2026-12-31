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
  getAdminCourses: vi.fn(async () => ({ courses: [] })),
}));

import { AdminClassDetail } from '@/app/(authed-admin)/(classes)/admin/classes/[cohortId]/admin-class-detail';

const CONFLICT_COPY = 'Nội dung này vừa được sửa ở nơi khác. Chép phần bạn đang viết rồi mở lại để xem bản mới.';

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

describe('1260 PR 2 Commit 3 — lesson body_md and attachments CAS UX', () => {
  it('sends expected_body_md, unlocks on 409 keeping typed text, and loads fresh version on "Xem bản mới"', async () => {
    let serverLesson = {
      id: 'lesson-1', title: 'Buổi 1', lesson_no: 1, lesson_date: '2026-12-01',
      body_md: 'Bản gốc', attachments: [{ label: 'PDF', url: 'https://example.com/1.pdf' }],
      is_published: true, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
    };
    const patch = vi.fn(async () => {
      serverLesson = { ...serverLesson, body_md: 'Bản mới từ thẻ khác' };
      const err = new Error('conflict') as Error & { status?: number };
      err.status = 409;
      throw err;
    });
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/members')) {
        return {
          cohort: { id: 'cohort-1', name: 'Lớp IELTS', code_prefix: 'IE', description: null, course_id: null, is_active: true },
          member_count: 0, members: [],
        };
      }
      if (path.endsWith('/lessons')) return { lessons: [serverLesson] };
      if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-1', window_days: 30, items: [] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post: vi.fn(), delete: vi.fn() } });

    render(<AdminClassDetail cohortId="cohort-1" />);
    fireEvent.click(await screen.findByRole('tab', { name: /Buổi học/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Nội dung'), { target: { value: 'Bản nháp đang gõ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu buổi học' }));

    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith('/admin/cohorts/cohort-1/lessons/lesson-1', {
      body_md: 'Bản nháp đang gõ',
      expected_body_md: 'Bản gốc',
    });

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain(CONFLICT_COPY);
    expect((within(dialog).getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('Bản nháp đang gõ');
    expect((within(dialog).getByRole('button', { name: 'Lưu buổi học' }) as HTMLButtonElement).disabled).toBe(false);
    expect(within(dialog).queryByRole('button', { name: /Ghi đè|Đè bản mới/i })).toBeNull();

    fireEvent.click(within(alert).getByRole('button', { name: 'Xem bản mới' }));
    await waitFor(() => expect((within(dialog).getByLabelText('Nội dung') as HTMLTextAreaElement).value).toBe('Bản mới từ thẻ khác'));
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('sends expected_attachments alongside changed attachments', async () => {
    const patch = vi.fn(async () => ({ ok: true }));
    const get = vi.fn(async (path: string) => {
      if (path.endsWith('/members')) {
        return {
          cohort: { id: 'cohort-1', name: 'Lớp IELTS', code_prefix: 'IE', description: null, course_id: null, is_active: true },
          member_count: 0, members: [],
        };
      }
      if (path.endsWith('/lessons')) {
        return {
          lessons: [{
            id: 'lesson-1', title: 'Buổi 1', lesson_no: 1, lesson_date: '2026-12-01',
            body_md: 'Bản gốc', attachments: [{ label: 'Slide', url: 'https://example.com/a.pdf' }],
            is_published: true, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z',
          }],
        };
      }
      if (path.endsWith('/repeat-errors')) return { cohort_id: 'cohort-1', window_days: 30, items: [] };
      return {};
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post: vi.fn(), delete: vi.fn() } });

    render(<AdminClassDetail cohortId="cohort-1" />);
    fireEvent.click(await screen.findByRole('tab', { name: /Buổi học/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Thêm tài liệu' }));
    fireEvent.change(within(dialog).getByLabelText('Tên tài liệu 2'), { target: { value: 'Handout' } });
    fireEvent.change(within(dialog).getByLabelText('Đường dẫn tài liệu 2'), { target: { value: 'https://example.com/b.pdf' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu buổi học' }));

    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith('/admin/cohorts/cohort-1/lessons/lesson-1', {
      attachments: [
        { label: 'Slide', url: 'https://example.com/a.pdf' },
        { label: 'Handout', url: 'https://example.com/b.pdf' },
      ],
      expected_attachments: [{ label: 'Slide', url: 'https://example.com/a.pdf' }],
    });
  });
});
