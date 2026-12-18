import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AdminListeningDrillImport } from '@/app/(authed-admin-listening)/admin/listening/import-drills/admin-listening-drill-import';
import { metadata as drillImportMetadata } from '@/app/(authed-admin-listening)/admin/listening/import-drills/page';
import {
  buildDrillImportReceipt,
  drillImportReceiptKey,
} from '@/lib/admin-listening-drill-import-model.mjs';

vi.mock('@/components/admin-access-gate', () => ({ useAdminProfile: () => ({ id: 'admin-s076' }) }));

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
});

const canonicalDetail = {
  id: 'drill-uuid-1',
  test_id: 'DRILL-01',
  title: 'MCQ Drill 01',
  status: 'draft',
  test_type: 'drill',
  metadata: { drill_type: 'mcq', level: 'L2' },
  full_audio_storage_path: 'drills/drill-uuid-1/full.mp3',
  full_audio_duration_seconds: 84,
  full_audio_size_bytes: 4096,
  sections: [{
    id: 'sec-1',
    section_num: 1,
    exercise_count: 2,
    audio_ready: false,
  }],
  plan_label_exercises: [],
};

describe('K-D52-S076 AdminListeningDrillImport Vietnamese labels', () => {
  it('renders localized breadcrumb, hero, steps, inventory section, and side rail while preserving pinned controls', () => {
    Object.defineProperty(window, 'api', {
      configurable: true,
      value: { get: vi.fn(), post: vi.fn(), upload: vi.fn() },
    });

    render(<AdminListeningDrillImport />);

    const nav = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(drillImportMetadata.title).toBe('Nhập bài luyện kỹ năng · Admin Listening');
    expect(within(nav).getByText('Nhập bài luyện kỹ năng')).toBeTruthy();
    expect(screen.getByText('Listening · Nhập hàng loạt')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Mỗi drill đúng file, đúng bằng chứng' })).toBeTruthy();

    const stepList = screen.getByRole('list', { name: 'Tiến trình import' });
    for (const title of ['Kiểm kê tệp', 'Kiểm tra thử', 'Hàng đợi ghi', 'Xác nhận chuẩn']) {
      expect(within(stepList).getByText(title)).toBeTruthy();
    }

    expect(screen.getByText('01 · Kiểm kê tệp')).toBeTruthy();
    expect(screen.getByText('Điều kiện sẵn sàng')).toBeTruthy();
    expect(screen.getByText('Thống kê hàng đợi')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Chưa có danh sách tệp' })).toBeTruthy();

    // Pinned labels & actions stay intact
    expect(screen.getByText('0 bundle')).toBeTruthy();
    expect(screen.getByText('Không đoán quan hệ file')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Dry-run tất cả' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Ghi 0 Draft đã chọn…' })).toBeTruthy();
    expect(screen.getByText('Bản nháp chỉ có metadata')).toBeTruthy();
    expect(screen.getByText('Sẵn sàng audio')).toBeTruthy();
    expect(screen.getByText('Chỉ có metadata')).toBeTruthy();

    for (const replaced of [
      'Import skill drills',
      'Import skill drills · Admin Listening',
      'Listening · Batch ingestion',
      'Inventory',
      'Dry-run',
      'Commit queue',
      'Canonical',
      '01 · File inventory',
      'Readiness gate',
      'Queue truth',
      'Draft metadata-only',
      'Audio-ready',
      'Metadata-only',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });

  it('renders localized receipt banner and canonical result labels after GET reconciliation', async () => {
    const key = drillImportReceiptKey('admin-s076');
    const receipt = {
      ...buildDrillImportReceipt({
        account: 'admin-s076',
        testId: 'DRILL-01',
        fingerprint: 'a'.repeat(64),
        drillType: 'mcq',
        level: 'L2',
        hasAudio: true,
        baselineIds: [],
      }),
      acknowledgedId: 'drill-uuid-1',
    };
    localStorage.setItem(key, JSON.stringify(receipt));

    Object.defineProperty(window, 'api', {
      configurable: true,
      value: {
        get: vi.fn(async () => canonicalDetail),
        post: vi.fn(),
        upload: vi.fn(),
      },
    });

    render(<AdminListeningDrillImport />);

    expect(await screen.findByText('Biên nhận chờ đối chiếu')).toBeTruthy();
    expect(screen.queryByText('Pending write receipt')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Đối chiếu canonical' }));

    expect(await screen.findByText('04 · Kết quả xác nhận')).toBeTruthy();
    expect(screen.getByText('1 đã xác nhận')).toBeTruthy();
    expect(screen.getByText('Khối bài tập')).toBeTruthy();
    expect(screen.getByText('Âm thanh & tệp')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Mở trang quản lý' }).getAttribute('href')).toBe('/admin/listening/tests/drill-uuid-1');
    expect(screen.getByRole('button', { name: 'Nhập lô khác' })).toBeTruthy();
    expect(screen.getAllByText('Sẵn sàng audio').length).toBeGreaterThanOrEqual(1);
    expect(screen.queryByText('Audio-ready')).toBeNull();

    for (const replaced of [
      '04 · Canonical results',
      '1 confirmed',
      'Exercise blocks',
      'Media',
      'Mở workspace',
      'Import batch khác',
    ]) {
      expect(screen.queryByText(replaced)).toBeNull();
    }
  });
});
