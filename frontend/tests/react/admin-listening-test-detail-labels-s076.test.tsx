import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminListeningTestDetail } from '@/app/(authed-admin-listening)/admin/listening/tests/[testId]/admin-listening-test-detail';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const makeDetail = (withSections = true) => ({
  id: 't-s076',
  test_id: 'C19-T1',
  title: 'Cambridge 19 Test 1',
  status: 'draft',
  test_type: 'full',
  version: '1.0',
  band_target: 7.5,
  accent_profile: ['British'],
  total_transcript_words: 2100,
  exam_only: false,
  audio_assembly_mode: 'parts_auto_assembled',
  full_audio_storage_path: null,
  assembled_audio_storage_path: 'tests/t-s076/assembled.mp3',
  assembled_audio_generated_at: '2026-12-08T00:00:00Z',
  cue_points: withSections
    ? [{ type: 'section_start', section_num: 1, timestamp_seconds: 12.5 }]
    : [],
  sections: withSections
    ? [{
      id: 'c1',
      section_num: 1,
      title: 'Section 1',
      status: 'draft',
      audio_storage_path: 'tests/t-s076/section-1.mp3',
      audio_ready: true,
      exercise_count: 2,
    }]
    : [],
  plan_label_exercises: withSections
    ? [{
      id: 'e1',
      content_id: 'c1',
      section_num: 1,
      has_map_image: true,
      map_image_source: 'manual_upload',
      letter_options: ['A', 'B'],
    }]
    : [],
  created_at: '2026-12-07T00:00:00Z',
  updated_at: '2026-12-08T00:00:00Z',
});

function stubDetailApi(detail: ReturnType<typeof makeDetail>) {
  Object.defineProperty(window, 'api', {
    configurable: true,
    value: {
      get: vi.fn(async (url: string) => {
        if (url.endsWith('/audio/signed-urls')) {
          return { full: null, assembled: null, sections: [], unavailable_count: 0 };
        }
        if (url.includes('/map-image/signed-url')) {
          return { exercise_id: 'e1', signed_url: 'https://storage.test/map.png' };
        }
        return detail;
      }),
      post: vi.fn(),
      patch: vi.fn(),
      delete: vi.fn(),
      upload: vi.fn(),
    },
  });
}

describe('K-D52-S076 AdminListeningTestDetail Vietnamese labels', () => {
  it('renders localized sections, table headers, and descriptions while keeping pinned controls and Cue points region', async () => {
    stubDetailApi(makeDetail(true));
    render(<AdminListeningTestDetail testId="t-s076" />);

    expect(await screen.findByRole('heading', { name: 'Các phần và bài tập' })).toBeTruthy();
    expect(screen.getByText('Listening · Quản lý đề thi')).toBeTruthy();
    expect(screen.getByText('Thông tin chuẩn')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Cấu trúc đề thi' })).toBeTruthy();
    expect(screen.getByText('Luồng xử lý âm thanh')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Nguồn phát và ghép audio' })).toBeTruthy();
    expect(screen.getByText('Bản âm thanh đã ghép')).toBeTruthy();
    expect(screen.getByText('Quản lý nội dung')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mở chi tiết nội dung ↗' })).toBeTruthy();

    expect(screen.getByText('Dòng thời gian ghép âm')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Các mốc thời gian' })).toBeTruthy();
    const cueRegion = screen.getByRole('region', { name: 'Cue points' });
    expect(cueRegion.getAttribute('tabindex')).toBe('0');
    const cueTable = within(cueRegion).getByRole('table');
    for (const header of ['Loại', 'Phần', 'Thời điểm']) {
      expect(within(cueTable).getByRole('columnheader', { name: header })).toBeTruthy();
    }

    expect(screen.getByText('Hình minh họa sơ đồ')).toBeTruthy();
    expect(screen.getByText('Vòng đời phát hành')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Trạng thái đề tổng' })).toBeTruthy();
    expect(screen.getByText('Vùng nguy hiểm')).toBeTruthy();

    // Pinned action buttons & assertions
    expect(screen.getByRole('button', { name: 'Render & assemble' })).toBeTruthy();
    expect(screen.getByText('Manual upload')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Phát hành test' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Lưu trữ toàn bundle' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa vĩnh viễn' })).toBeTruthy();
    expect(screen.getByText('Xóa test, sections, exercises, attempts và dọn storage best-effort.')).toBeTruthy();

    // Replaced English labels do not leak
    expect(screen.queryByRole('heading', { name: 'Cue points' })).toBeNull();
    for (const replaced of [
      'Content ownership',
      'Sections và exercises',
      'Assembled timeline',
      'Publication lifecycle',
      'Danger zone',
      'Canonical metadata',
      'Audio pipeline',
      'Plan-label assets',
      'Mở content detail ↗',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized empty-sections state when no canonical sections exist', async () => {
    stubDetailApi(makeDetail(false));
    render(<AdminListeningTestDetail testId="t-s076" />);

    expect(await screen.findByText('Chưa có phần bài chuẩn')).toBeTruthy();
    expect(screen.getByText('Nhập lại bộ đề trước khi tải audio hoặc phát hành.')).toBeTruthy();
  });
});
