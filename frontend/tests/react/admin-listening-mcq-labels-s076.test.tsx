import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminListeningMcq } from '@/app/(authed-admin-listening)/admin/listening/mcq/admin-listening-mcq';

const CONTENT_ID = 'c1';

function stubMcqApi(postImpl: () => Promise<unknown> = async () => ({})) {
  (window as unknown as { api: unknown }).api = {
    getWith: vi.fn(async (path: string) => {
      if (path === `/admin/listening/content/${CONTENT_ID}`) {
        return {
          id: CONTENT_ID,
          title: 'Campus announcement',
          transcript: 'The library closes at 9 PM.',
          audio_duration_seconds: 55,
          audio_signed_url: null,
          status: 'draft',
          source_type: 'upload_mp3',
        };
      }
      if (path === `/admin/listening/exercises?content_id=${CONTENT_ID}&exercise_type=mcq`) {
        return {
          exercises: [
            {
              id: 'ex-1',
              content_id: CONTENT_ID,
              exercise_type: 'mcq',
              order_num: 1,
              status: 'draft',
              updated_at: '2026-08-14T00:00:00+00:00',
              payload: {
                questions: [
                  {
                    idx: 0,
                    stem: 'When does the library close?',
                    options: ['7 PM', '8 PM', '9 PM', '10 PM'],
                    answer_idx: 2,
                  },
                ],
              },
            },
          ],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
    postWith: vi.fn(postImpl),
  };
}

describe('AdminListeningMcq Vietnamese localization (S076)', () => {
  beforeEach(() => {
    // jsdom 26 has no HTMLDialogElement.showModal/close (AdminV2Dialog wraps native <dialog>).
    const proto = HTMLDialogElement.prototype as HTMLDialogElement & { showModal: () => void; close: () => void };
    proto.showModal = vi.fn(function (this: HTMLDialogElement) { this.setAttribute('open', ''); });
    proto.close = vi.fn(function (this: HTMLDialogElement) { this.removeAttribute('open'); });
    vi.clearAllMocks();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
    delete (window as unknown as { api?: unknown }).api;
  });

  it('localizes breadcrumb, hero, distractors and side rail while preserving pinned controls', async () => {
    stubMcqApi();
    render(<AdminListeningMcq contentId={CONTENT_ID} requestedExerciseId={null} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Soạn câu hỏi MCQ theo bằng chứng', level: 1 })).toBeTruthy();
    });

    expect(screen.getByRole('navigation', { name: 'Điều hướng phân cấp' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Kho nội dung Listening' })).toBeTruthy();
    expect(screen.getByText('Listening · Soạn câu hỏi trắc nghiệm')).toBeTruthy();
    expect(screen.getByText('Nội dung')).toBeTruthy();
    expect(screen.getByText('Khối bài')).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Audio và bản chép lời chuẩn', level: 2 })).toBeTruthy();
    expect(screen.getByText('Chưa có liên kết phát audio')).toBeTruthy();
    expect(screen.getByText('Mở bản chép lời chỉ đọc')).toBeTruthy();
    expect(screen.getAllByText('Phương án nhiễu').length).toBe(3);

    expect(screen.getByText('Định danh khối bài')).toBeTruthy();
    expect(screen.getByLabelText('Khối đang sửa')).toBeTruthy();
    expect(screen.getByText('Mã bài tập')).toBeTruthy();
    expect(screen.getByText('Thứ tự')).toBeTruthy();
    expect(screen.getByText('Phiên bản')).toBeTruthy();
    expect(screen.getByText('Xuất bản')).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Một câu, bốn lựa chọn, một answer key', level: 2 })).toBeTruthy();
    expect(screen.getByText(/Điểm toàn block = số câu đúng chia tổng số câu/)).toBeTruthy();
    expect(screen.getByText(/đúng 100% câu hỏi/)).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Chọn A làm đáp án đúng câu 1' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ Thêm câu hỏi' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm MCQ block' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu bản nháp' })).toBeTruthy();

    for (const stale of [
      'Breadcrumb',
      'Listening content',
      'Answer-key authoring',
      'Mở transcript chỉ đọc',
      'Distractor',
      'Block identity',
      'Exercise ID',
      'Order',
      'Version',
      'Publication',
      'Pending receipt',
      'Version conflict',
    ]) {
      expect(screen.queryByText(stale)).toBeNull();
    }
  });

  it('localizes pending receipt eyebrow and footer notice on ambiguous 503 save', async () => {
    stubMcqApi(async () => {
      throw Object.assign(new Error('gateway timeout'), { status: 503 });
    });
    render(<AdminListeningMcq contentId={CONTENT_ID} requestedExerciseId={null} />);

    await waitFor(() => {
      expect(screen.getByLabelText(/^Đề bài học viên sẽ thấy/)).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText(/^Đề bài học viên sẽ thấy/), {
      target: { value: 'When does the main library close?' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu bản nháp' }));

    await waitFor(() => {
      expect(screen.getByText('Biên nhận chờ đối chiếu')).toBeTruthy();
    });
    expect(screen.getByText('Đang chờ đối chiếu biên nhận')).toBeTruthy();
    expect(screen.queryByText('Pending receipt')).toBeNull();
  });

  it('localizes dirty leave dialog and 409 version conflict eyebrow and footer', async () => {
    stubMcqApi(async () => {
      throw Object.assign(new Error('version conflict'), { status: 409 });
    });
    render(<AdminListeningMcq contentId={CONTENT_ID} requestedExerciseId={null} />);

    await waitFor(() => {
      expect(screen.getByLabelText(/^Đề bài học viên sẽ thấy/)).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText(/^Đề bài học viên sẽ thấy/), {
      target: { value: 'Updated question stem?' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Về chi tiết' }));
    expect(screen.getByRole('heading', { name: 'Rời trình sửa và bỏ thay đổi?' })).toBeTruthy();
    expect(screen.queryByText('Rời editor và bỏ thay đổi?')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Tiếp tục sửa' }));

    fireEvent.click(screen.getByRole('button', { name: 'Lưu bản nháp' }));

    await waitFor(() => {
      expect(screen.getByText('Xung đột phiên bản')).toBeTruthy();
    });
    expect(screen.getByText('Phải tải phiên bản mới')).toBeTruthy();
    expect(screen.queryByText('Version conflict')).toBeNull();
  });
});
