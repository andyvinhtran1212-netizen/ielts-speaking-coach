import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { InstructorGrade } from '@/app/(authed-v2-instructor-grade)/instructor/grade/instructor-grade';

const nav = vi.hoisted(() => ({ params: new URLSearchParams() }));

vi.mock('next/navigation', () => ({ useSearchParams: () => nav.params }));
vi.mock('@/lib/auth/auth-provider', () => ({ useAuth: () => ({ status: 'signed-in', user: { id: 'admin-680' } }) }));
vi.mock('@/lib/auth-api', () => ({
  getAuthorizationIdentity: async () => ({ id: 'admin-680', role: 'admin', email: 'admin@example.com' }),
}));
vi.mock('@/lib/when-global-ready.mjs', () => ({ whenGlobalReady: async () => true }));
vi.mock('@/components/staff-quick-search', () => ({ QuickSearchButton: () => null }));
vi.mock('@/components/theme-toggle-button', () => ({ ThemeToggleButton: () => null }));

beforeEach(() => {
  const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
  proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
  proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
  nav.params = new URLSearchParams('essay_id=e-680&review_id=r-680&as_instructor=gv-680');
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

it('renders inside av2-root, preserves block order (Bước 1→2→3), and keeps exact write contracts', async () => {
  let status = 'graded';
  let noteText = '';
  const patch = vi.fn(async (_url: string, body: { instructor_note: string }) => {
    noteText = body.instructor_note;
    if (status === 'graded') status = 'reviewed';
    return { essay_id: 'e-680', instructor_note: noteText, status };
  });
  const post = vi.fn(async (url: string, body: Record<string, unknown>) => {
    if (url.includes('/deliver')) {
      status = 'delivered';
      noteText = String(body.instructor_note ?? '');
      return { id: 'r-680', essay_id: 'e-680', status: 'delivered' };
    }
    if (url.includes('/revoke-delivery')) {
      status = 'reviewed';
      return { essay_id: 'e-680', status: 'reviewed' };
    }
    if (url.includes('/regrade')) {
      status = 'grading';
      return { essay_id: 'e-680', status: 'grading' };
    }
    return {};
  });
  const feedbackJson = {
    criteriaFeedback: {
      mainCriterion: { bandScore: 6.5 },
      coherenceCohesion: { bandScore: 6.5 },
      lexicalResource: { bandScore: 7.0 },
      grammaticalRange: { bandScore: 6.5 },
    },
  };
  const get = vi.fn(async (url: string) => {
    if (url.includes('/versions')) {
      return {
        versions: [
          { version: 2, source: 'ai_pro', overall_band_score: 7.0, created_at: '2026-12-09T00:00:00Z', feedback_json: feedbackJson },
          { version: 1, source: 'ai_pro', overall_band_score: 6.5, created_at: '2026-12-08T00:00:00Z', feedback_json: feedbackJson },
        ],
        budget: { live_count: 2, max: 3, can_compose: true },
      };
    }
    if (url.includes('/reviews/queue')) {
      return status === 'delivered'
        ? []
        : [{ essay_id: 'e-680', task_type: 'task2', student_email: 's@local', review: { id: 'r-680', status: 'claimed' } }];
    }
    return {
      id: 'e-680',
      status,
      task_type: 'task2',
      essay_text: 'Sample essay body.',
      instructor_note: noteText,
      is_flagged: false,
      student: { id: 'st-1', full_name: 'Minh Anh', student_code: 'HV-680', target_band: 7 },
      feedback: { version: 2, overall_band_score: 7.0, feedback_json: {} },
    };
  });
  Object.defineProperty(window, 'api', { configurable: true, value: { get, patch, post } });

  const { container } = render(<InstructorGrade />);
  expect(await screen.findByRole('heading', { level: 1, name: 'Minh Anh' })).toBeTruthy();
  expect(container.querySelector('.av2-root')).not.toBeNull();

  // Verify block order: Bước 1 (note) -> Bước 2 (essay) -> Bước 3 (AI)
  const h2s = screen.getAllByRole('heading', { level: 2 }).map((el) => el.textContent?.trim());
  expect(h2s).toEqual([
    'Nhận xét giảng viên',
    'Phiên bản và trạng thái',
    'Bài viết của học viên',
    'Phân tích AI',
  ]);

  // 1. Save note (PATCH)
  const comment = screen.getByLabelText('Nhận xét cho học viên');
  fireEvent.change(comment, { target: { value: 'Rất tốt ở đoạn mở bài.' } });
  fireEvent.click(screen.getByRole('button', { name: 'Lưu nhận xét' }));
  await screen.findByText('Đã lưu và xác nhận nhận xét từ dữ liệu canonical.');
  expect(patch).toHaveBeenCalledWith(
    '/instructor/essays/e-680/instructor-note?as_instructor=gv-680',
    { instructor_note: 'Rất tốt ở đoạn mở bài.' },
  );

  // 2. Deliver (PATCH note + POST deliver)
  fireEvent.click(screen.getByRole('button', { name: 'Trả bài cho học viên' }));
  const deliverDialog = await screen.findByRole('dialog', { name: 'Trả bài cho học viên?' });
  fireEvent.click(within(deliverDialog).getByRole('button', { name: 'Trả bài cho học viên' }));
  await screen.findByText('Đã trả bài và xác nhận trạng thái học viên nhìn thấy từ dữ liệu canonical.');
  expect(post).toHaveBeenCalledWith(
    '/instructor/reviews/r-680/deliver?as_instructor=gv-680',
    { essay_id: 'e-680', instructor_note: 'Rất tốt ở đoạn mở bài.' },
  );

  // 3. Revoke (POST revoke-delivery)
  fireEvent.click(screen.getByRole('button', { name: 'Thu hồi bài đã trả' }));
  const revokeDialog = await screen.findByRole('dialog', { name: 'Thu hồi bài đã trả?' });
  fireEvent.click(within(revokeDialog).getByRole('button', { name: 'Thu hồi bài' }));
  await screen.findByText('Đã thu hồi và xác nhận bài không còn hiển thị cho học viên.');
  expect(post).toHaveBeenCalledWith(
    '/instructor/essays/e-680/revoke-delivery?as_instructor=gv-680',
    {},
  );

  // 4. Regrade (POST regrade)
  fireEvent.click(screen.getByRole('button', { name: 'Chấm lại bằng AI' }));
  const regradeDialog = await screen.findByRole('dialog', { name: 'Tạo thêm một phiên bản chấm AI?' });
  fireEvent.click(within(regradeDialog).getByRole('button', { name: 'Chấm lại bằng AI' }));
  await screen.findByText('Đã xác nhận tác vụ chấm lại. AI đang tạo phiên bản mới; các phiên bản cũ được giữ nguyên.');
  expect(post).toHaveBeenCalledWith(
    '/instructor/essays/e-680/regrade?as_instructor=gv-680',
    {},
  );
});
