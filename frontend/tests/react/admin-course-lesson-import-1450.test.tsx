// COURSELESSON-0064 FR-047 / mục 1450: .zip upload dialog in the admin "Chương trình" tab.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminCourseCurriculum } from '@/app/(authed-admin)/(courses)/admin/courses/[id]/admin-course-curriculum';
import type { CourseLessonImportResponse } from '@/lib/admin-course-lessons-api';
import type { AdminCourseProduct } from '@/lib/admin-course-products-api';

const PID = '11111111-1111-4111-8111-111111111111';
const CID = 'c0000000-0000-4000-8000-000000000001';

const product: AdminCourseProduct = {
  id: PID,
  course_id: CID,
  slug: 'ielts-6-5-online',
  kind: 'online',
  title: 'IELTS 6.5 Online',
  short_title: 'IELTS 6.5',
  summary: null,
  status: 'draft',
  is_public: false,
  tuition_vnd: 3_500_000,
  access_days: 90,
  ai_credits: 60,
  credit_valid_days: null,
  features: ['speaking'],
  review_mode: 'ai_instant',
  display_order: 1,
  expected_open_on: null,
  presentation: {},
  archived_at: null,
  updated_at: '2026-12-31T03:00:00Z',
  open_orders: 0,
  active_learners: 0,
};

function httpError(status: number, detail: unknown) {
  const message = detail && typeof detail === 'object' ? (detail as { message: string }).message : `HTTP ${status}`;
  return Object.assign(new Error(message), { status, detail, code: null });
}

let api: {
  getWith: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
  patch: ReturnType<typeof vi.fn>;
  upload: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  api = {
    getWith: vi.fn((path: string) => {
      if (path.endsWith('/lessons')) return Promise.resolve({ lessons: [] });
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: false, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    }),
    post: vi.fn(),
    patch: vi.fn(),
    upload: vi.fn(),
  };
  Object.assign(window, { api });
});

afterEach(() => {
  cleanup();
});

describe('AdminCourseCurriculum ZIP import dialog (mục 1450)', () => {
  it('opens from empty state, checks zip first, gates commit on published-updates checkbox, then reloads', async () => {
    const dryRun: CourseLessonImportResponse = {
      committed: false,
      insert_count: 1,
      update_count: 1,
      unchanged_count: 0,
      warnings: ['Còn 1 bài trong DB không có trong tệp.'],
      problems: [],
      published_updates: [{ id: 'l-1', lesson_code: 'B01', title: 'Listening & Reading' }],
      plan_hash: 'hash-123',
      audit_logged: false,
    };
    const committed: CourseLessonImportResponse = {
      ...dryRun,
      committed: true,
      audit_logged: true,
    };
    api.upload
      .mockResolvedValueOnce(dryRun)
      .mockResolvedValueOnce(committed);

    render(<AdminCourseCurriculum product={product} />);
    await screen.findByText('Khoá chưa có bài học nào.');
    fireEvent.click(screen.getByRole('button', { name: 'Nạp bài học' }));

    const dialog = await screen.findByRole('dialog', { name: 'Nạp bài học từ tệp .zip' });
    const file = new File(['zipdata'], 'course.zip', { type: 'application/zip' });
    fireEvent.change(within(dialog).getByLabelText('Chọn tệp .zip bài học'), { target: { files: [file] } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kiểm tệp' }));

    expect(await within(dialog).findByText('Thêm 1 · Sửa 1 · Không đổi 0')).toBeTruthy();
    const commitBtn = within(dialog).getByRole('button', { name: 'Ghi 2 bài' }) as HTMLButtonElement;
    expect(commitBtn.disabled).toBe(true);

    const ack = within(dialog).getByLabelText('Tôi hiểu học viên sẽ thấy 1 bài này đổi ngay');
    fireEvent.click(ack);
    expect(commitBtn.disabled).toBe(false);

    fireEvent.click(commitBtn);
    await waitFor(() => expect(api.upload).toHaveBeenCalledTimes(2));
    const secondForm = api.upload.mock.calls[1][1] as FormData;
    expect(secondForm.get('plan_hash')).toBe('hash-123');
    expect(await screen.findByText(/Đã nạp bài học: thêm 1, sửa 1, không đổi 0\./)).toBeTruthy();
  });

  it('shows 409 plan drift message and clears plan_hash so admin must re-check', async () => {
    const dryRun: CourseLessonImportResponse = {
      committed: false,
      insert_count: 1,
      update_count: 0,
      unchanged_count: 0,
      warnings: [],
      problems: [],
      published_updates: [],
      plan_hash: 'hash-old',
      audit_logged: false,
    };
    api.upload
      .mockResolvedValueOnce(dryRun)
      .mockRejectedValueOnce(httpError(409, {
        code: 'plan_changed',
        message: 'Bài học vừa đổi ở nơi khác. Kiểm lại trước khi ghi.',
      }));

    render(<AdminCourseCurriculum product={product} />);
    await screen.findByText('Khoá chưa có bài học nào.');
    fireEvent.click(screen.getByRole('button', { name: 'Nạp bài học' }));

    const dialog = await screen.findByRole('dialog');
    const file = new File(['zipdata'], 'course.zip', { type: 'application/zip' });
    fireEvent.change(within(dialog).getByLabelText('Chọn tệp .zip bài học'), { target: { files: [file] } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Kiểm tệp' }));
    const commitBtn = await within(dialog).findByRole('button', { name: 'Ghi 1 bài' }) as HTMLButtonElement;
    fireEvent.click(commitBtn);

    expect(await within(dialog).findByText('Bài học vừa đổi ở nơi khác. Kiểm lại trước khi ghi.')).toBeTruthy();
    expect(commitBtn.disabled).toBe(true);
  });
});
