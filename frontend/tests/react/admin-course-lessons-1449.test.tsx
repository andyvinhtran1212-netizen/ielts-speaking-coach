// COURSELESSON-0064 FR-048 / mục 1449: "Chương trình" tab on /admin/courses/[id]
// and admin preview page /admin/courses/[id]/lessons/[lessonId]/preview.
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AdminCourseCurriculum } from '@/app/(authed-admin)/(courses)/admin/courses/[id]/admin-course-curriculum';
import { AdminCourseEdit } from '@/app/(authed-admin)/(courses)/admin/courses/[id]/admin-course-edit';
import { AdminLessonPreview } from '@/app/(authed-admin)/(courses)/admin/courses/[id]/lessons/[lessonId]/preview/admin-lesson-preview';
import type { AdminCourseLesson, AdminLessonDetail, SellCheckResponse } from '@/lib/admin-course-lessons-api';
import type { AdminCourseProduct } from '@/lib/admin-course-products-api';

const PID = '11111111-1111-4111-8111-111111111111';
const CID = 'c0000000-0000-4000-8000-000000000001';
const OTHER_CID = 'c0000000-0000-4000-8000-000000000099';
const L1 = '22222222-2222-4222-8222-222222222201';
const L2 = '22222222-2222-4222-8222-222222222202';
const L3 = '22222222-2222-4222-8222-222222222203';
const L4 = '22222222-2222-4222-8222-222222222204';

const makeProduct = (extra: Partial<AdminCourseProduct> = {}): AdminCourseProduct => ({
  id: PID,
  course_id: CID,
  slug: 'ielts-6-5-online',
  kind: 'online',
  title: 'IELTS 6.5 Online',
  short_title: 'IELTS 6.5',
  summary: 'Khoá bốn kỹ năng.',
  status: 'open',
  is_public: true,
  tuition_vnd: 3_500_000,
  access_days: 90,
  ai_credits: 60,
  credit_valid_days: null,
  features: ['speaking', 'writing'],
  review_mode: 'ai_instant',
  display_order: 1,
  expected_open_on: null,
  presentation: {},
  archived_at: null,
  updated_at: '2026-12-31T03:00:00Z',
  open_orders: 0,
  active_learners: 0,
  ...extra,
});

const makeLesson = (extra: Partial<AdminCourseLesson> = {}): AdminCourseLesson => ({
  id: L1,
  course_id: CID,
  stage_no: 1,
  stage_title: 'Nền tảng',
  lesson_no: 1,
  lesson_code: 'B01',
  title: 'Bài 1 Giới thiệu',
  summary: null,
  video_source: 'youtube',
  video_seconds: 300,
  practice_bank_id: null,
  is_published: true,
  is_preview: true,
  updated_at: '2026-12-31T03:00:00Z',
  ...extra,
});

function httpError(status: number, detail: unknown) {
  const message = detail && typeof detail === 'object' ? (detail as { message: string }).message : `HTTP ${status}`;
  return Object.assign(new Error(message), { status, detail, code: null });
}

let api: {
  getWith: ReturnType<typeof vi.fn>;
  post: ReturnType<typeof vi.fn>;
  patch: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  // jsdom has no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();

  api = {
    getWith: vi.fn(),
    post: vi.fn(),
    patch: vi.fn(),
  };
  Object.assign(window, { api });
});

afterEach(() => {
  cleanup();
});

describe('AdminCourseCurriculum (mục 1449)', () => {
  it('renders summary line, stage tables, empty state, and jumps from sell-check issue', async () => {
    const lessons: AdminCourseLesson[] = [
      makeLesson({ id: L1, stage_no: 1, stage_title: 'Nền tảng', lesson_no: 1, lesson_code: 'B01', title: 'Bài Một', is_published: true, is_preview: true, video_source: 'youtube' }),
      makeLesson({ id: L2, stage_no: 1, stage_title: 'Nền tảng', lesson_no: 2, lesson_code: 'B02', title: 'Bài Hai', is_published: false, is_preview: false, video_source: null, practice_bank_id: null }),
      makeLesson({ id: L3, stage_no: 2, stage_title: 'Luyện tập', lesson_no: 3, lesson_code: 'B03', title: 'Bài Ba', is_published: true, is_preview: false, video_source: null, practice_bank_id: 'bank-1' }),
      makeLesson({ id: L4, stage_no: 2, stage_title: 'Luyện tập', lesson_no: 4, lesson_code: 'B04', title: 'Bài Bốn', is_published: false, is_preview: false, video_source: 'private_host' }),
    ];
    const sellCheck: SellCheckResponse = {
      can_sell: true,
      blockers: [],
      warnings: [
        { code: 'private_host_video', lesson_id: L4, lesson_code: 'B04', message: 'Bài B04 dùng video private_host.' },
      ],
    };
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) return Promise.resolve({ lessons });
      if (path.endsWith('/sell-check')) return Promise.resolve(sellCheck);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    expect(await screen.findByText('2 chương · 4 bài · 2 bài đã xuất bản · 1 bài học thử')).toBeTruthy();
    expect(screen.getAllByText('Video').length).toBe(2);
    // Draft lesson preview toggle is locked.
    const draftToggle = screen.getByLabelText('Bài học thử: Bài Hai') as HTMLInputElement;
    expect(draftToggle.disabled).toBe(true);
    // Clicking sell-check warning jumps to the exact lesson row and focuses an enabled control.
    const issueBtn = screen.getByRole('button', { name: 'Bài B04 dùng video private_host.' });
    fireEvent.click(issueBtn);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    const rowB04 = document.getElementById(`lesson-${L4}`);
    expect(rowB04?.contains(document.activeElement)).toBe(true);
    expect((document.activeElement as HTMLButtonElement | HTMLInputElement).disabled).toBeFalsy();

    // Preview link carries product id (PID), not course id (CID).
    const previewLinks = screen.getAllByRole('link', { name: 'Xem trước' });
    expect(previewLinks[0].getAttribute('href')).toBe(`/admin/courses/${PID}/lessons/${L1}/preview`);
  });

  it('publishes an entire stage with exact count and reloads from server (no optimistic flip)', async () => {
    let lessons: AdminCourseLesson[] = [
      makeLesson({ id: L1, lesson_no: 1, title: 'Bài 1', is_published: false, is_preview: false }),
      makeLesson({ id: L2, lesson_no: 2, title: 'Bài 2', is_published: false, is_preview: false }),
    ];
    let resolvePost!: (val: unknown) => void;
    api.post.mockImplementation(() => new Promise((resolve) => { resolvePost = resolve; }));
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) return Promise.resolve({ lessons: lessons.map((l) => ({ ...l })) });
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: lessons.some((l) => l.is_published), blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    await screen.findByText('1 chương · 2 bài · 0 bài đã xuất bản · 0 bài học thử');

    fireEvent.click(screen.getByRole('button', { name: 'Xuất bản cả chương' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Xuất bản 2 bài trong chương?' })).toBeTruthy();
    expect(within(dialog).getByText(/Học viên đang có khoá sẽ thấy ngay\./)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    // Still unpublished before server reply (no optimistic mutation).
    expect(screen.getByText('1 chương · 2 bài · 0 bài đã xuất bản · 0 bài học thử')).toBeTruthy();
    expect(api.post).toHaveBeenCalledWith(`/admin/courses/${CID}/lessons/publish`, {
      is_published: true,
      items: [
        { lesson_id: L1, expected_is_published: false, expected_is_preview: false },
        { lesson_id: L2, expected_is_published: false, expected_is_preview: false },
      ],
    });

    lessons = lessons.map((l) => ({ ...l, is_published: true }));
    resolvePost({ lessons, changed_count: 2, unchanged_count: 0 });
    expect(await screen.findByText('1 chương · 2 bài · 2 bài đã xuất bản · 0 bài học thử')).toBeTruthy();
  });

  it('warns when unpublishing the last lesson of an open online course', async () => {
    const lessons: AdminCourseLesson[] = [
      makeLesson({ id: L1, title: 'Bài duy nhất', is_published: true, is_preview: false }),
    ];
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) return Promise.resolve({ lessons });
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: true, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.post.mockResolvedValue({ lessons: [], changed_count: 1, unchanged_count: 0 });

    render(<AdminCourseCurriculum product={makeProduct({ kind: 'online', status: 'open' })} />);
    await screen.findByText('Bài duy nhất');

    fireEvent.click(screen.getByRole('button', { name: 'Gỡ xuất bản' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Học viên sẽ không mở được bài này. Tiến độ đã học vẫn giữ.')).toBeTruthy();
    expect(within(dialog).getByText('Khoá đang mở đăng ký sẽ không còn bài nào.')).toBeTruthy();
  });

  it('toggles preview flag on published lesson with public-visibility confirmation', async () => {
    let lessons: AdminCourseLesson[] = [
      makeLesson({ id: L1, title: 'Bài mở', is_published: true, is_preview: false }),
    ];
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) return Promise.resolve({ lessons: lessons.map((l) => ({ ...l })) });
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: true, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.patch.mockImplementation(() => {
      lessons = [{ ...lessons[0], is_preview: true }];
      return Promise.resolve({ ...lessons[0], changed: true, audit_logged: true });
    });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    const toggle = await screen.findByLabelText('Bài học thử: Bài mở') as HTMLInputElement;
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Ai cũng xem được bài này, không cần tài khoản.')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(api.patch).toHaveBeenCalledWith(`/admin/course-lessons/${L1}`, { is_preview: true }));
    expect(await screen.findByText('1 chương · 1 bài · 1 bài đã xuất bản · 1 bài học thử')).toBeTruthy();
  });

  it('handles 409 lesson_changed by showing message and re-reading server', async () => {
    let reads = 0;
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) {
        reads += 1;
        return Promise.resolve({
          lessons: [makeLesson({ id: L1, is_published: reads > 1, is_preview: false })],
        });
      }
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: true, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.post.mockRejectedValue(httpError(409, {
      code: 'lesson_changed',
      message: 'Trạng thái một số bài đã thay đổi ở nơi khác. Hãy tải lại rồi thử lại.',
      lesson_ids: [L1],
    }));

    render(<AdminCourseCurriculum product={makeProduct()} />);
    await screen.findByRole('button', { name: 'Xuất bản' });
    fireEvent.click(screen.getByRole('button', { name: 'Xuất bản' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

    expect(await screen.findByText(/Trạng thái một số bài đã thay đổi ở nơi khác/)).toBeTruthy();
    await waitFor(() => expect(reads).toBe(2));
  });

  it('handles 409 preview_requires_published by closing dialog, showing banner, and re-reading server', async () => {
    let reads = 0;
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) {
        reads += 1;
        return Promise.resolve({
          lessons: [makeLesson({ id: L1, title: 'Bài mở', is_published: reads === 1, is_preview: false })],
        });
      }
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: true, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.patch.mockRejectedValue(httpError(409, {
      code: 'preview_requires_published',
      message: 'Chỉ bài đã xuất bản mới được bật xem thử.',
    }));

    render(<AdminCourseCurriculum product={makeProduct()} />);
    fireEvent.click(await screen.findByLabelText('Bài học thử: Bài mở'));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

    expect(await screen.findByText('Chỉ bài đã xuất bản mới được bật xem thử.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(reads).toBe(2));
  });

  it('locks controls on unknown write outcome until fresh server read succeeds', async () => {
    let failRead = false;
    api.getWith.mockImplementation((path: string) => {
      if (failRead && path.endsWith('/lessons')) return Promise.reject(new Error('network down'));
      if (path.endsWith('/lessons')) {
        return Promise.resolve({ lessons: [makeLesson({ id: L1, is_published: false, is_preview: false })] });
      }
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: false, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.post.mockImplementation(() => {
      failRead = true;
      return Promise.reject(new TypeError('Failed to fetch'));
    });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    const publishBtn = await screen.findByRole('button', { name: 'Xuất bản' });
    fireEvent.click(publishBtn);
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

    expect(await screen.findByText(/Chưa rõ đã lưu chưa/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Xuất bản' }) as HTMLButtonElement).disabled).toBe(true);

    // Once the read succeeds again, controls unlock and the stale retry banner clears.
    failRead = false;
    fireEvent.click(screen.getAllByRole('button', { name: 'Tải lại' })[0]);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Xuất bản' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.queryByText(/Bấm Tải lại để kiểm tra/)).toBeNull();
  });

  it('reports failed sell-check honestly instead of showing ok, and renders empty state', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) return Promise.resolve({ lessons: [] });
      if (path.endsWith('/sell-check')) return Promise.reject(httpError(503, { code: 'admin_unavailable', message: 'Chưa tải được.' }));
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    expect(await screen.findByText('Chưa kiểm được điều kiện mở bán. Vui lòng thử lại.')).toBeTruthy();
    expect(screen.queryByText(/chưa thấy vấn đề/)).toBeNull();
    expect(screen.getByText('Khoá chưa có bài học nào.')).toBeTruthy();
  });

  it('shows loadError above table and locks all write controls (incl. preview toggle) when reload after 409 fails', async () => {
    let failLessons = false;
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) {
        if (failLessons) return Promise.reject(new Error('read down'));
        return Promise.resolve({
          lessons: [
            makeLesson({ id: L1, lesson_no: 1, title: 'Bài đã xuất bản', is_published: true, is_preview: false }),
            makeLesson({ id: L2, lesson_no: 2, title: 'Bài nháp', is_published: false, is_preview: false }),
          ],
        });
      }
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: true, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.post.mockImplementation(() => {
      failLessons = true;
      return Promise.reject(httpError(409, {
        code: 'lesson_changed',
        message: 'Trạng thái đã thay đổi.',
        lesson_ids: [L2],
      }));
    });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    await screen.findByText('Bài đã xuất bản');
    fireEvent.click(screen.getByRole('button', { name: 'Xuất bản' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

    expect(await screen.findByText(/Chưa tải lại được danh sách bài học:/)).toBeTruthy();
    expect((screen.getByLabelText('Bài học thử: Bài đã xuất bản') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Xuất bản' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Gỡ xuất bản' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Xuất bản cả chương' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('locks controls when manual reload fails and unlocks once reload succeeds again', async () => {
    let failLessons = false;
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) {
        if (failLessons) return Promise.reject(new Error('read down'));
        return Promise.resolve({
          lessons: [makeLesson({ id: L1, lesson_no: 1, title: 'Bài 1', is_published: true, is_preview: false })],
        });
      }
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: true, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    await screen.findByText('Bài 1');
    expect((screen.getByLabelText('Bài học thử: Bài 1') as HTMLInputElement).disabled).toBe(false);

    failLessons = true;
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    expect(await screen.findByText(/Chưa tải lại được danh sách bài học:/)).toBeTruthy();
    expect((screen.getByLabelText('Bài học thử: Bài 1') as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Gỡ xuất bản' }) as HTMLButtonElement).disabled).toBe(true);

    failLessons = false;
    fireEvent.click(screen.getAllByRole('button', { name: 'Tải lại' })[0]);
    await waitFor(() => expect(screen.queryByText(/Chưa tải lại được danh sách bài học:/)).toBeNull());
    expect((screen.getByLabelText('Bài học thử: Bài 1') as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Gỡ xuất bản' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows "Đã lưu, nhưng chưa tải lại được." (never "Chưa rõ đã lưu chưa") when write succeeds but reload fails', async () => {
    let failLessons = false;
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) {
        if (failLessons) return Promise.reject(new Error('read down'));
        return Promise.resolve({
          lessons: [makeLesson({ id: L1, lesson_no: 1, title: 'Bài 1', is_published: false, is_preview: false })],
        });
      }
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: false, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.post.mockImplementation(() => {
      failLessons = true;
      return Promise.resolve({ lessons: [], changed_count: 1, unchanged_count: 0 });
    });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    await screen.findByText('Bài 1');
    fireEvent.click(screen.getByRole('button', { name: 'Xuất bản' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Xác nhận' }));

    expect(await screen.findByText('Đã lưu, nhưng chưa tải lại được.')).toBeTruthy();
    expect(screen.queryByText(/Chưa rõ đã lưu chưa/)).toBeNull();
    expect((screen.getByRole('button', { name: 'Xuất bản' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('caps stage bulk publish to 200 drafts per request and says "200 trên 201 bài" in dialog', async () => {
    const manyDrafts: AdminCourseLesson[] = Array.from({ length: 201 }, (_, idx) => makeLesson({
      id: `22222222-2222-4222-8222-${String(idx + 1).padStart(12, '0')}`,
      stage_no: 1,
      stage_title: 'Chương lớn',
      lesson_no: idx + 1,
      lesson_code: `B${String(idx + 1).padStart(3, '0')}`,
      title: `Bài ${idx + 1}`,
      is_published: false,
      is_preview: false,
    }));
    api.getWith.mockImplementation((path: string) => {
      if (path.endsWith('/lessons')) return Promise.resolve({ lessons: manyDrafts });
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: false, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });
    api.post.mockResolvedValue({ lessons: [], changed_count: 200, unchanged_count: 0 });

    render(<AdminCourseCurriculum product={makeProduct()} />);
    await screen.findByText('1 chương · 201 bài · 0 bài đã xuất bản · 0 bài học thử');

    fireEvent.click(screen.getByRole('button', { name: 'Xuất bản cả chương' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('heading', { name: 'Xuất bản 200 trên 201 bài trong chương?' })).toBeTruthy();
    expect(within(dialog).getByText('200 trên 201 bài')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(1));
    const payload = api.post.mock.calls[0][1] as { is_published: boolean; items: Array<{ lesson_id: string }> };
    expect(payload.is_published).toBe(true);
    expect(payload.items).toHaveLength(200);
    expect(payload.items[0].lesson_id).toBe(manyDrafts[0].id);
    expect(payload.items[199].lesson_id).toBe(manyDrafts[199].id);
  });
});

describe('AdminCourseEdit tab switching guard', () => {
  it('asks before leaving "Thông tin và học phí" when form is dirty', async () => {
    api.getWith.mockImplementation((path: string) => {
      if (path.includes('/admin/course-products')) return Promise.resolve({ items: [makeProduct()] });
      if (path.endsWith('/lessons')) return Promise.resolve({ lessons: [] });
      if (path.endsWith('/sell-check')) return Promise.resolve({ can_sell: false, blockers: [], warnings: [] });
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<AdminCourseEdit productId={PID} />);
    await screen.findByRole('heading', { name: 'IELTS 6.5 Online' });

    const summaryInput = screen.getByLabelText('Mô tả ngắn', { exact: false }) as HTMLTextAreaElement;
    fireEvent.change(summaryInput, { target: { value: 'Đang sửa dở' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Chương trình' }));

    const dialog = await screen.findByRole('dialog', { name: 'Rời thẻ Thông tin và học phí?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ở lại sửa tiếp' }));
    expect(summaryInput.value).toBe('Đang sửa dở');

    fireEvent.click(screen.getByRole('tab', { name: 'Chương trình' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Chuyển thẻ và bỏ thay đổi' }));
    expect(await screen.findByText('Khoá chưa có bài học nào.')).toBeTruthy();
  });
});

describe('AdminLessonPreview', () => {
  it('shows draft banner, hides private_host video, marks unopenable bank, and sends zero progress requests', async () => {
    const detail: AdminLessonDetail = {
      id: L1,
      course_id: CID,
      stage_no: 1,
      stage_title: 'Chương 1',
      lesson_no: 1,
      lesson_code: 'B01',
      title: 'Bài nháp kiểm thử',
      summary: null,
      body_md: '## Tiêu đề bài\n\nNội dung bài học mẫu.',
      video: { source: 'private_host', ref: null, seconds: 120, available: false },
      practice: { bank_id: 'bank-1', code: 'NP-01', title: 'Ngữ pháp 1', openable: false },
      is_published: false,
      is_preview: false,
      updated_at: '2026-12-31T03:00:00Z',
    };
    api.getWith.mockImplementation((path: string) => {
      if (path.includes('/admin/course-products')) return Promise.resolve({ items: [makeProduct()] });
      if (path.endsWith(`/admin/course-lessons/${L1}`)) return Promise.resolve(detail);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    const { container } = render(<AdminLessonPreview productId={PID} lessonId={L1} />);
    expect(await screen.findByText('Bản nháp, học viên chưa thấy')).toBeTruthy();
    expect(screen.getByText('Video chưa sẵn sàng')).toBeTruthy();
    expect(container.querySelector('video')).toBeNull();
    expect(await screen.findByText(/Nội dung bài học mẫu\./)).toBeTruthy();
    expect(screen.getByText('Bộ câu này chưa mở được cho học viên tự học.')).toBeTruthy();
    expect(api.post).not.toHaveBeenCalled();
    expect(api.patch).not.toHaveBeenCalled();
    const calledPaths = api.getWith.mock.calls.map((c) => String(c[0]));
    expect(calledPaths.some((p) => p.includes('progress') || p.includes('quiz'))).toBe(false);
  });

  it('refuses mismatched lesson.course_id vs product.course_id', async () => {
    const wrongCourseLesson: AdminLessonDetail = {
      id: L2,
      course_id: OTHER_CID,
      stage_no: 1,
      stage_title: 'Chương khác',
      lesson_no: 1,
      lesson_code: 'X01',
      title: 'Bài của khoá khác',
      summary: null,
      body_md: 'Không được hiện.',
      video: null,
      practice: null,
      is_published: false,
      is_preview: false,
      updated_at: null,
    };
    api.getWith.mockImplementation((path: string) => {
      if (path.includes('/admin/course-products')) return Promise.resolve({ items: [makeProduct()] });
      if (path.endsWith(`/admin/course-lessons/${L2}`)) return Promise.resolve(wrongCourseLesson);
      return Promise.reject(new Error(`unexpected GET ${path}`));
    });

    render(<AdminLessonPreview productId={PID} lessonId={L2} />);
    expect(await screen.findByText('Không tìm thấy bài học trong khoá này.')).toBeTruthy();
    expect(screen.queryByText('Không được hiện.')).toBeNull();
    expect(screen.getByRole('link', { name: 'Về khoá học' }).getAttribute('href')).toBe(`/admin/courses/${PID}`);
  });
});
