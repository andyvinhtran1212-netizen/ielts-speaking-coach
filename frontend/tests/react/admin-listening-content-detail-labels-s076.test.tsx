import type { ReactNode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/admin-access-gate', () => ({
  AdminAccessGate: ({ children }: { children: ReactNode }) => <>{children}</>,
  useAdminProfile: () => ({ id: 'admin-1', email: 'admin@test.local', role: 'admin' }),
}));

import { AdminListeningContentDetail } from '@/app/(authed-admin-listening)/admin/listening/content/[contentId]/admin-listening-content-detail';
import { AdminListeningContentEditor } from '@/app/(authed-admin-listening)/admin/listening/content/[contentId]/edit/admin-listening-content-editor';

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

function stubEditorApi() {
  (window as unknown as { api: unknown }).api = {
    get: vi.fn(async (path: string) => {
      if (path === `/admin/listening/content/${CONTENT_ID}`) {
        return {
          id: CONTENT_ID,
          title: 'Airport announcement',
          transcript: 'Passengers on flight 204...',
          accent_tag: 'uk_rp',
          cefr_level: 'B2',
          ielts_section: 2,
          topic_tags: ['travel'],
          is_premium: false,
          external_license: 'CC BY 4.0',
          external_source_url: 'https://example.test/source',
          status: 'draft',
          source_type: 'upload_mp3',
          audio_storage_path: 'content/audio.mp3',
          updated_at: '2026-08-14T01:00:00+00:00',
        };
      }
      throw new Error(`Unexpected GET ${path}`);
    }),
    patch: vi.fn(),
  };
}

describe('AdminListeningContentDetail & Editor Vietnamese localization (S076)', () => {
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
      expect(screen.getByText(/1\/4 đã phát hành/)).toBeTruthy();
    });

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

  it('localizes metadata editor headings, fields and read-only panel while keeping pinned labels', async () => {
    stubEditorApi();
    render(<AdminListeningContentEditor contentId={CONTENT_ID} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Sửa metadata', level: 1 })).toBeTruthy();
    });

    expect(screen.getByRole('navigation', { name: 'Điều hướng phân cấp' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Kho nội dung Listening' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Chi tiết' }).getAttribute('href')).toBe('/admin/listening/content/c1');
    expect(screen.getByText('Listening · Sửa thông tin chuẩn hóa')).toBeTruthy();
    expect(screen.getAllByText('Đã đồng bộ canonical').length).toBe(2);
    expect(screen.getByText('Tên và bản chép lời')).toBeTruthy();
    expect(screen.getByLabelText(/^Bản chép lời/)).toBeTruthy();
    expect(screen.getByText('Giọng đọc và độ khó')).toBeTruthy();
    expect(screen.getByLabelText('Giọng đọc')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Anh - Anh (UK RP)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Anh - Mỹ (US General)' })).toBeTruthy();
    expect(screen.getByLabelText('Phần IELTS')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Phần 2' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Thẻ chủ đề', level: 2 })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Giấy phép và gói trả phí', level: 2 })).toBeTruthy();
    expect(screen.getByText('Quy tắc ghi nguồn')).toBeTruthy();
    expect(screen.getByText('Nội dung trả phí (Premium)')).toBeTruthy();
    expect(screen.getByLabelText('Giấy phép bên ngoài')).toBeTruthy();
    expect(screen.getByLabelText('Liên kết nguồn ngoài')).toBeTruthy();
    expect(screen.getByText('Dữ liệu chỉ đọc')).toBeTruthy();
    expect(screen.getByText('Loại nguồn')).toBeTruthy();
    expect(screen.getByText('Âm thanh')).toBeTruthy();
    expect(screen.getByText('Đã có đường dẫn lưu trữ')).toBeTruthy();
    expect(screen.getByText('Phiên bản')).toBeTruthy();
    expect(screen.getByText('Xem trước thay đổi')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Không có thay đổi', level: 2 })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hoàn tác biểu mẫu' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu thay đổi' })).toBeTruthy();

    for (const stale of ['Listening content', 'Canonical editor', 'Attribution rule', 'External license', 'External source URL', 'Read-only truth', 'Delta preview', 'Source type']) {
      expect(screen.queryByText(stale)).toBeNull();
    }
  });
});
