import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { InstructorGrade } from '@/app/(authed-v2-instructor-grade)/instructor/grade/instructor-grade';

const nav = vi.hoisted(() => ({ params: new URLSearchParams() }));

vi.mock('next/navigation', () => ({
  useSearchParams: () => nav.params,
}));
vi.mock('@/lib/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'signed-in', user: { id: 'admin-s076' } }),
}));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: async () => ({ id: 'admin-s076', role: 'admin', email: 'admin@example.com' }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/staff-quick-search', () => ({ QuickSearchButton: () => null }));
vi.mock('@/components/theme-toggle-button', () => ({ ThemeToggleButton: () => null }));

beforeEach(() => {
  // jsdom 26 has no HTMLDialogElement.showModal/close (AdminV2Dialog uses native <dialog>).
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  nav.params = new URLSearchParams('essay_id=essay-1&review_id=rev-1&as_instructor=gv-1');
  Object.defineProperty(window, 'WritingRenderers', {
    configurable: true,
    writable: true,
    value: { SECTION_KEYS: {}, SECTION_RENDERERS: {} },
  });
});

afterEach(() => {
  cleanup();
  delete (window as { api?: unknown }).api;
  delete (window as { WritingRenderers?: unknown }).WritingRenderers;
  vi.restoreAllMocks();
});

describe('InstructorGrade localization (K-D52-S076)', () => {
  it('localizes impersonation, workspace eyebrow, task label, AI note meta, mismatch/reconcile warnings while keeping pinned strings', async () => {
    let failReadback = false;
    const patch = vi.fn(async () => {
      failReadback = true;
      throw new Error('network timeout');
    });
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/instructor/essays/essay-1/versions')) {
        return {
          versions: [{ version: 1, source: 'ai_pro', overall_band_score: 6.5, created_at: '2026-12-08T00:00:00Z', feedback_json: {} }],
          budget: { live_count: 1, max: 3, can_compose: true },
        };
      }
      if (url.startsWith('/instructor/reviews/queue')) {
        return [{ essay_id: 'essay-1', task_type: 'task1_academic', student_email: 's@local', review: { id: 'rev-other', status: 'claimed' } }];
      }
      if (failReadback) throw new Error('503 readback unavailable');
      return {
        id: 'essay-1',
        status: 'graded',
        task_type: 'task1_academic',
        essay_text: 'Essay body.',
        instructor_note: '',
        student: { id: 'stu-1', full_name: 'Nguyễn Văn An', student_code: 'HV-01', target_band: 7 },
        feedback: { version: 1, overall_band_score: 6.5, feedback_json: {} },
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch } });

    render(<InstructorGrade />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Nguyễn Văn An' })).toBeTruthy();

    // Localized copy + mapped task label + mismatch warning
    expect(screen.getByText(/Mọi hành động đều được máy chủ ghi nhật ký kiểm soát\./)).toBeTruthy();
    expect(screen.getByText('Không gian chấm bài Writing', { exact: true })).toBeTruthy();
    expect(screen.getAllByText(/Task 1 \(Học thuật\)/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('Nhận xét AI được giữ nguyên bản', { exact: true })).toBeTruthy();
    expect(screen.getByText('Mã lượt chấm không khớp bài đang mở.', { exact: true })).toBeTruthy();
    expect(screen.getByText('Band 6.5', { exact: true })).toBeTruthy();

    // Replaced strings absent
    expect(screen.queryByText(/được backend ghi audit/)).toBeNull();
    expect(screen.queryByText('Writing review workspace', { exact: true })).toBeNull();
    expect(screen.queryByText(/task1_academic/)).toBeNull();
    expect(screen.queryByText('AI feedback không bị chỉnh sửa', { exact: true })).toBeNull();
    expect(screen.queryByText('review_id không khớp bài đang mở.', { exact: true })).toBeNull();

    // Trigger reconcile banner via save failure
    fireEvent.change(screen.getByLabelText('Nhận xét cho học viên'), { target: { value: 'Nhận xét thử' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu nhận xét' }));
    expect(await screen.findByText('Đang khóa thao tác ghi', { exact: true })).toBeTruthy();
    expect(screen.queryByText('Đang khóa mutation', { exact: true })).toBeNull();

    // Trigger reconcile readback failure (localized banner at line 487)
    fireEvent.click(screen.getByRole('button', { name: 'Đọc lại trạng thái' }));
    const reconcileBanner = await screen.findByText(/Vẫn chưa xác nhận được trạng thái; không thao tác ghi nào được gửi\./);
    expect(reconcileBanner.textContent).not.toContain('mutation');
  });

  it('localizes unpinned deliver note-failure and ACK-but-not-delivered banners', async () => {
    nav.params = new URLSearchParams('essay_id=essay-1&review_id=rev-1');
    let noteSaved = false;
    const patch = vi.fn(async () => {
      if (!noteSaved) throw new Error('patch failed');
      return { essay_id: 'essay-1', instructor_note: 'Nhận xét đã sửa', status: 'graded' };
    });
    const post = vi.fn(async () => ({ id: 'rev-1', essay_id: 'essay-1', status: 'delivered' }));
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/instructor/essays/essay-1/versions')) return { versions: [], budget: { live_count: 0, max: 3, can_compose: true } };
      if (url.startsWith('/instructor/reviews/queue')) {
        return [{ essay_id: 'essay-1', task_type: 'task2', student_email: 's@local', review: { id: 'rev-1', status: 'claimed' } }];
      }
      return {
        id: 'essay-1',
        status: 'graded',
        task_type: 'task2',
        essay_text: 'Essay body.',
        instructor_note: '',
        student: { id: 'stu-1', full_name: 'Lê Minh', student_code: 'HV-03', target_band: 7 },
        feedback: null,
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

    render(<InstructorGrade />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Lê Minh' })).toBeTruthy();

    // Case 1: deliver fails before post because note patch + readback fail to confirm note
    fireEvent.change(screen.getByLabelText('Nhận xét cho học viên'), { target: { value: 'Nhận xét đã sửa' } });
    fireEvent.click(screen.getByRole('button', { name: 'Trả bài cho học viên' }));
    const confirmBtn1 = await screen.findAllByRole('button', { name: 'Trả bài cho học viên' });
    fireEvent.click(confirmBtn1[1]);
    expect(await screen.findByText('Nhận xét chưa được lưu chính thức nên chưa trả bài. Hệ thống không tự gửi lại thao tác ghi.', { exact: true })).toBeTruthy();
    expect(post).not.toHaveBeenCalled();

    // Case 2: note patch ACKs, deliver POST ACKs, readback status still not 'delivered'
    noteSaved = true;
    fireEvent.click(screen.getByRole('button', { name: 'Trả bài cho học viên' }));
    const confirmBtn2 = await screen.findAllByRole('button', { name: 'Trả bài cho học viên' });
    fireEvent.click(confirmBtn2[1]);
    expect(await screen.findByText('Máy chủ đã xác nhận nhưng bài chưa ở trạng thái “đã trả”. Không thao tác ghi nào được gửi lại.', { exact: true })).toBeTruthy();
  });

  it('localizes empty queue warning, keeps pinned queue-error message, and localizes error back link', async () => {
    // Empty queue (no matching review)
    nav.params = new URLSearchParams('essay_id=essay-1');
    const get = vi.fn(async (url: string) => {
      if (url.startsWith('/instructor/essays/essay-1/versions')) return { versions: [], budget: { live_count: 0, max: 3, can_compose: true } };
      if (url.startsWith('/instructor/reviews/queue')) return [];
      return {
        id: 'essay-1',
        status: 'graded',
        task_type: 'task2',
        essay_text: 'Essay body.',
        instructor_note: '',
        student: { id: 'stu-1', full_name: 'Trần Bình', student_code: 'HV-02', target_band: 6.5 },
        feedback: null,
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get } });

    render(<InstructorGrade />);
    expect(await screen.findByText('Không có lượt chấm đang hoạt động để trả bài.', { exact: true })).toBeTruthy();
    expect(screen.getAllByText(/Task 2/).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText('Không có review đang hoạt động để trả bài.', { exact: true })).toBeNull();
    cleanup();

    // Queue read error keeps pinned string from instructor-grade-next.test.mjs
    const getQueueFail = vi.fn(async (url: string) => {
      if (url.startsWith('/instructor/essays/essay-1/versions')) return { versions: [], budget: { live_count: 0, max: 3, can_compose: true } };
      if (url.startsWith('/instructor/reviews/queue')) throw new Error('503');
      return {
        id: 'essay-1',
        status: 'graded',
        task_type: 'task2',
        essay_text: 'Essay body.',
        instructor_note: '',
        student: { id: 'stu-1', full_name: 'Trần Bình', student_code: 'HV-02', target_band: 6.5 },
        feedback: null,
      };
    });
    Object.defineProperty(window, 'api', { configurable: true, value: { get: getQueueFail } });
    render(<InstructorGrade />);
    expect(await screen.findByText('Chưa xác nhận được review từ hàng chờ.', { exact: true })).toBeTruthy();
    cleanup();

    // Error phase (duplicate essay_id) back link
    nav.params = new URLSearchParams('essay_id=essay-1&essay_id=essay-2');
    render(<InstructorGrade />);
    const backLink = await screen.findByRole('link', { name: 'Về trang giảng viên' });
    expect(backLink.getAttribute('href')).toBe('/instructor');
    expect(screen.queryByRole('link', { name: 'Về workspace giảng viên' })).toBeNull();
  });
});
