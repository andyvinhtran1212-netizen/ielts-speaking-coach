import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminListeningTrueFalse } from '@/app/(authed-admin-listening)/admin/listening/tf/admin-listening-true-false';

const CONTENT_ID = 'c1';

function stubTfApi() {
  (window as unknown as { api: unknown }).api = {
    getWith: vi.fn(async (path: string) => {
      if (path === `/admin/listening/content/${CONTENT_ID}`) {
        return {
          id: CONTENT_ID,
          title: 'Coastal transport report',
          transcript: 'The ferry departs at 8 AM.',
          audio_duration_seconds: 65,
          audio_signed_url: null,
          status: 'draft',
          source_type: 'upload_mp3',
        };
      }
      if (path === `/admin/listening/exercises?content_id=${CONTENT_ID}&exercise_type=true_false`) {
        return {
          exercises: [
            {
              id: 'ex-1',
              content_id: CONTENT_ID,
              exercise_type: 'true_false',
              order_num: 1,
              status: 'draft',
              updated_at: '2026-08-14T00:00:00+00:00',
              payload: {
                statements: [
                  { idx: 0, text: 'Ferry leaves at 8 AM.', answer: 'T' },
                  { idx: 1, text: 'Ferry leaves at 9 PM.', answer: 'F' },
                  { idx: 2, text: 'Ferry carries cars.', answer: 'NG' },
                ],
              },
            },
          ],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
    postWith: vi.fn(),
  };
}

describe('AdminListeningTrueFalse Vietnamese localization (S076)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    window.sessionStorage.clear();
    delete (window as unknown as { api?: unknown }).api;
  });

  it('localizes breadcrumb, hero, ground truth and side rail while preserving pinned scoring copy', async () => {
    stubTfApi();
    render(<AdminListeningTrueFalse contentId={CONTENT_ID} requestedExerciseId={null} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Soạn nhận định T / F / NG theo bằng chứng', level: 1 })).toBeTruthy();
    });

    expect(screen.getByRole('navigation', { name: 'Điều hướng phân cấp' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Kho nội dung Listening' })).toBeTruthy();
    expect(screen.getByText('Listening · Soạn nhận định theo bằng chứng')).toBeTruthy();
    expect(screen.getByText('Nội dung')).toBeTruthy();
    expect(screen.getByText('Khối bài')).toBeTruthy();

    expect(screen.getByRole('heading', { name: 'Audio và bản chép lời chuẩn', level: 2 })).toBeTruthy();
    expect(screen.getByText('Chưa có liên kết phát audio')).toBeTruthy();
    expect(screen.getByText('Mở bản chép lời chỉ đọc')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Đáp án chuẩn theo từng câu', level: 2 })).toBeTruthy();
    expect(screen.getAllByText('Đáp án chuẩn').length).toBe(3);

    expect(screen.getByText('Định danh khối bài')).toBeTruthy();
    expect(screen.getByLabelText('Khối đang sửa')).toBeTruthy();
    expect(screen.getByText('Mã bài tập')).toBeTruthy();
    expect(screen.getByText('Thứ tự')).toBeTruthy();
    expect(screen.getByText('Phiên bản')).toBeTruthy();
    expect(screen.getByText('Xuất bản')).toBeTruthy();

    expect(screen.getAllByText('Audio không đủ dữ kiện để xác nhận hay phủ định.').length).toBe(3);
    expect(screen.getByText(/Điểm toàn block = số câu đúng chia tổng số câu/)).toBeTruthy();
    expect(screen.getByText(/đúng 100% nhận định/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ Thêm nhận định' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thêm T/F block' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu bản nháp' })).toBeTruthy();

    for (const stale of [
      'Listening content',
      'Evidence authoring',
      'Mở transcript chỉ đọc',
      'Ground truth theo từng câu',
      'Ground truth',
      'Block identity',
      'Exercise ID',
      'Order',
      'Version',
    ]) {
      expect(screen.queryByText(stale)).toBeNull();
    }
  });
});
