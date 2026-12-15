import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminListeningContentDetail } from '@/app/(authed-admin-listening)/admin/listening/content/[contentId]/admin-listening-content-detail';

const CONTENT_ID = 'c1';

function stubDetailApi() {
  (window as unknown as { api: unknown }).api = {
    get: vi.fn(async (path: string) => {
      if (path === `/admin/listening/content/${CONTENT_ID}`) {
        return {
          id: CONTENT_ID,
          title: 'Airport announcement',
          status: 'draft',
          source_type: 'upload_mp3',
          test_id: 't1',
          accent_tag: 'uk_rp',
          cefr_level: 'B2',
          ielts_section: 2,
          audio_duration_seconds: 95,
          audio_storage_path: null,
          audio_signed_url: null,
          transcript: 'Passengers on flight 204...',
          topic_tags: ['travel'],
          is_premium: false,
          external_license: 'CC BY 4.0',
          external_source_url: 'https://example.test/source',
          updated_at: '2026-08-14T00:00:00Z',
        };
      }
      if (path === '/admin/listening/tests/t1') {
        return {
          id: 't1',
          test_id: 'IELTS-1',
          audio_assembly_mode: 'full_premixed',
          full_audio_storage_path: 'tests/t1.mp3',
        };
      }
      if (path === `/admin/listening/exercises?content_id=${CONTENT_ID}`) {
        return {
          exercises: [
            { id: 'e1', content_id: CONTENT_ID, exercise_type: 'dictation', status: 'published' },
            { id: 'e2', content_id: CONTENT_ID, exercise_type: 'gist', status: 'draft' },
            { id: 'e3', content_id: CONTENT_ID, exercise_type: 'mcq', status: 'published' },
            { id: 'e4', content_id: CONTENT_ID, exercise_type: 'mcq', status: 'draft' },
          ],
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
    patch: vi.fn(),
  };
}

describe('AdminListeningContentDetail Vietnamese localization (S076)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('localizes detail labels and exercise statuses while keeping pinned controls', async () => {
    stubDetailApi();
    render(<AdminListeningContentDetail contentId={CONTENT_ID} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Airport announcement', level: 1 })).toBeTruthy();
    });

    await waitFor(() => {
      expect(screen.getByText('Audio nằm ở test bundle')).toBeTruthy();
      expect(screen.getByText(/3\/4 loại · 4 khối · 1\/4 đã phát hành/)).toBeTruthy();
    });
    expect(screen.getAllByText(/khối ·/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/\bblock\b/)).toBeNull();

    expect(screen.getByRole('navigation', { name: 'Điều hướng phân cấp' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Kho nội dung Listening' })).toBeTruthy();
    expect(screen.getByText('Listening · Chi tiết nội dung')).toBeTruthy();
    expect(screen.getByText('Thông tin chuẩn hóa')).toBeTruthy();
    expect(screen.getByText('Accent / CEFR')).toBeTruthy();
    expect(screen.getByText('Phần IELTS')).toBeTruthy();
    expect(screen.getByText('Thẻ chủ đề')).toBeTruthy();
    expect(screen.getByText('Nội dung trả phí')).toBeTruthy();
    expect(screen.getByText('Giấy phép')).toBeTruthy();
    expect(screen.getByText('Liên kết nguồn')).toBeTruthy();
    expect(screen.getByText('Nguồn âm thanh')).toBeTruthy();
    expect(screen.getByText('Xuất bản')).toBeTruthy();
    expect(screen.getByText(/Đã phát hành mở nội dung cho học viên; Bản nháp và Đã lưu trữ ẩn khỏi thư viện\./)).toBeTruthy();
    expect(screen.getByText('Độ phủ bài tập')).toBeTruthy();
    expect(screen.getByText('Bản chép lời')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sửa metadata' }).getAttribute('href')).toBe('/admin/listening/content/c1/edit');

    expect(screen.getByText('Nhiều trạng thái')).toBeTruthy();
    expect(screen.getByText('Chưa có')).toBeTruthy();
    expect(screen.getAllByRole('link', { name: /Mở trình sửa/ }).length).toBe(3);
    expect(screen.getByRole('link', { name: /Tạo bài/ })).toBeTruthy();

    for (const stale of ['Listening content', 'Content detail', 'Canonical metadata', 'IELTS section', 'Topic tags', 'Audio truth', 'Exercise coverage', 'Mở editor']) {
      expect(screen.queryByText(stale)).toBeNull();
    }
  });
});
